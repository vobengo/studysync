const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { Server } = require('socket.io');
const { str } = require('./util');
const { createOtps } = require('./otp');

const DAY_MS = 24 * 60 * 60 * 1000;
const USER_COLS =
  'id, name, email, phone, course, level, email_verified, banned, token_version, notify_email, notify_sms';

function createApp(options) {
  const {
    db,
    jwtSecret,
    jitsiDomain = 'meet.jit.si',
    mailer = { send: async () => {} },
    baseUrl = 'http://localhost:3000',
    adminEmails = [],
    allowedEmailDomains = [],
    isProduction = false,
    trustProxy = false,
    frontendOrigins = [],
    logRequests = false,
    limits = {},
  } = options;
  if (!jwtSecret) throw new Error('jwtSecret is required');

  const config = {
    enabled: true, // rate limiting on/off (tests switch it off)
    authIp: 300, // register/login/reset requests per IP per 15 min (campus Wi-Fi shares IPs, so be generous)
    api: 240, // API requests per signed-in user per minute
    apiAnon: 1000, // API requests per IP per minute when not signed in
    loginFailures: 8, // wrong passwords per account per 15 min before a temporary lock
    ...limits,
  };
  const adminSet = new Set(adminEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const domains = allowedEmailDomains.map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);

  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', trustProxy);
  const server = http.createServer(app);
  const io = new Server(server);

  // ---------- small helpers ----------
  const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const bad = (res, msg, status = 400, extra = {}) => res.status(status).json({ error: msg, ...extra });
  const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

  // ---------- security headers ----------
  const jitsiOrigin = `https://${jitsiDomain}`;
  const csp = {
    'script-src': ["'self'", jitsiOrigin],
    'frame-src': [jitsiOrigin],
    'connect-src': ["'self'", 'ws:', 'wss:', jitsiOrigin],
    'img-src': ["'self'", 'data:', jitsiOrigin],
    'style-src': ["'self'", "'unsafe-inline'"],
  };
  if (!isProduction) csp['upgrade-insecure-requests'] = null; // would break http://localhost
  app.use(helmet({ contentSecurityPolicy: { useDefaults: true, directives: csp }, crossOriginEmbedderPolicy: false }));

  // Refuse state-changing API calls that come from another website.
  app.use('/api', (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin');
    if (origin) {
      let same = false;
      try { same = new URL(origin).host === req.get('host'); } catch { /* malformed */ }
      // A front end hosted elsewhere (e.g. Vercel) that forwards /api calls to this server.
      if (!same && frontendOrigins.includes(origin)) same = true;
      if (!same) return bad(res, 'Cross-site request blocked', 403);
    }
    next();
  });

  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  if (logRequests) {
    app.use('/api', (req, res, next) => {
      const t = Date.now();
      res.on('finish', () => console.log(`${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${Date.now() - t}ms`));
      next();
    });
  }

  app.get('/api/health', async (req, res) => {
    try {
      await db.get('SELECT 1');
      res.json({ ok: true, uptime_s: Math.round(process.uptime()) });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  // ---------- rate limits ----------
  const noop = (req, res, next) => next();
  const tooMany = { error: 'Too many requests. Please wait a few minutes and try again.' };
  const authLimiter = config.enabled
    ? rateLimit({ windowMs: 15 * 60000, limit: config.authIp, standardHeaders: true, legacyHeaders: false, message: tooMany })
    : noop;
  // Per signed-in user (not per IP) so a whole hostel sharing one Wi-Fi isn't throttled together.
  const apiLimiter = config.enabled
    ? rateLimit({
        windowMs: 60000,
        limit: (req) => (req.cookies?.token ? config.api : config.apiAnon),
        keyGenerator: (req) =>
          req.cookies?.token ? 'u:' + sha(req.cookies.token) : ipKeyGenerator(req.ip),
        standardHeaders: true,
        legacyHeaders: false,
        message: tooMany,
      })
    : noop;
  app.use('/api', apiLimiter);

  // ---------- users and sessions ----------
  const getUserRow = (id) => db.get(`SELECT ${USER_COLS} FROM users WHERE id = ?`, id);

  function userView(row) {
    const verified = !!row.email_verified;
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone,
      course: row.course,
      level: row.level,
      email_verified: verified,
      is_admin: verified && adminSet.has(row.email),
      notify_email: !!row.notify_email,
      notify_sms: !!row.notify_sms,
    };
  }

  async function userFromToken(token) {
    if (!token) return null;
    let p;
    try { p = jwt.verify(token, jwtSecret); } catch { return null; }
    const row = await getUserRow(p.uid); // a database error here must not look like "logged out"
    if (!row || row.banned || row.token_version !== p.tv) return null;
    return userView(row);
  }

  function issueToken(res, row) {
    const token = jwt.sign({ uid: row.id, tv: row.token_version }, jwtSecret, { expiresIn: '7d' });
    res.cookie('token', token, { httpOnly: true, sameSite: 'lax', secure: isProduction, maxAge: 7 * DAY_MS });
  }

  async function requireAuth(req, res, next) {
    let user;
    try { user = await userFromToken(req.cookies.token); } catch (err) { return next(err); }
    if (!user) return bad(res, 'Please log in', 401);
    req.user = user;
    next();
  }
  function requireVerified(req, res, next) {
    if (!req.user.email_verified)
      return bad(res, 'Please verify your email first.', 403, { code: 'email_unverified' });
    next();
  }
  function requireAdmin(req, res, next) {
    if (!req.user.is_admin) return bad(res, 'Admins only', 403);
    next();
  }

  // ---------- one-time email tokens ----------
  async function createToken(userId, kind, ttlMs) {
    await db.run('DELETE FROM tokens WHERE user_id = ? AND kind = ? AND used_at IS NULL', userId, kind);
    const raw = crypto.randomBytes(32).toString('hex');
    await db.run('INSERT INTO tokens (user_id, kind, token_hash, expires_at) VALUES (?, ?, ?, ?)',
      userId, kind, sha(raw), new Date(Date.now() + ttlMs).toISOString());
    return raw;
  }
  async function consumeToken(raw, kind) {
    if (typeof raw !== 'string' || raw.length > 200) return null;
    // One atomic statement: two people can't both use the same link.
    const row = await db.get(
      'UPDATE tokens SET used_at = ? WHERE token_hash = ? AND kind = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id',
      new Date().toISOString(), sha(raw), kind, new Date().toISOString());
    return row ? row.user_id : null;
  }
  const recentToken = async (userId, kind, withinMs) =>
    !!(await db.get('SELECT 1 FROM tokens WHERE user_id = ? AND kind = ? AND created_at > ?',
      userId, kind, new Date(Date.now() - withinMs).toISOString()));

  // ---------- email OTP verification ----------
  const otps = createOtps(db, jwtSecret);
  async function sendOtpEmail(row) {
    const code = await otps.issue(row.id);
    try {
      await mailer.send({
        to: row.email,
        subject: 'Your CampusLink verification code',
        text:
          `Hi ${row.name},\n\nYour CampusLink verification code is: ${code}\n\n` +
          `It works for 10 minutes. Never share it with anyone. ` +
          `If you did not create a CampusLink account, ignore this email.\n`,
      });
    } catch (err) {
      console.error('verification email failed:', err.message);
    }
  }

  // ---------- rooms ----------
  const isMember = async (roomId, userId) =>
    !!(await db.get('SELECT 1 FROM members WHERE room_id = ? AND user_id = ?', roomId, userId));

  function getRoomRow(id) {
    return db.get(
      `SELECT r.*, u.name AS owner_name,
              (SELECT COUNT(*) FROM members m WHERE m.room_id = r.id) AS member_count
         FROM rooms r JOIN users u ON u.id = r.owner_id
        WHERE r.id = ?`,
      id
    );
  }

  function roomView(r, user, joined) {
    const v = {
      id: r.id,
      title: r.title,
      course_code: r.course_code,
      topic: r.topic,
      starts_at: r.starts_at,
      ends_at: r.ends_at,
      duration_min: r.duration_min,
      capacity: r.capacity,
      audio_only: !!r.audio_only,
      locked: !!r.locked,
      owner_id: r.owner_id,
      owner_name: r.owner_name,
      member_count: r.member_count,
      is_owner: r.owner_id === user.id,
      joined: !!joined,
    };
    // The video room name is only revealed to members.
    if (joined) {
      v.jitsi_domain = jitsiDomain;
      v.jitsi_room = `campuslink-${r.jitsi_slug}`;
    }
    return v;
  }

  async function broadcastPresence(roomId) {
    const sockets = await io.in(`room:${roomId}`).fetchSockets();
    const ids = [...new Set(sockets.map((s) => s.data.user.id))];
    io.to(`room:${roomId}`).emit('presence', { ids });
  }

  // Stop live updates for one user in one room (they left or were removed).
  async function kickFromRoom(roomId, userId) {
    for (const s of await io.in(`room:${roomId}`).fetchSockets()) {
      if (s.data.user.id === userId) {
        s.leave(`room:${roomId}`);
        if (s.data.roomId === roomId) s.data.roomId = null;
      }
    }
    io.to(`room:${roomId}`).emit('members:changed');
    await broadcastPresence(roomId);
  }

  function saveNotes(roomId, userId, body) {
    return db.run(
      `INSERT INTO notes (room_id, body, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT (room_id) DO UPDATE SET body = excluded.body,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      roomId, body, new Date().toISOString(), userId
    );
  }

  // ---------- routes ----------
  const ctx = {
    db, io, config, mailer, baseUrl, adminSet, domains,
    h, bad, str, sha,
    authLimiter, requireAuth, requireVerified, requireAdmin,
    getUserRow, userView, issueToken,
    createToken, consumeToken, recentToken, sendOtpEmail, otps,
    isMember, getRoomRow, roomView, broadcastPresence, kickFromRoom, saveNotes,
  };
  app.use('/api', require('./routes/auth')(ctx));
  app.use('/api', require('./routes/me')(ctx));
  app.use('/api', require('./routes/rooms')(ctx));
  app.use('/api/admin', require('./routes/admin')(ctx));

  // ---------- errors ----------
  app.use('/api', (req, res) => bad(res, 'Not found', 404));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return bad(res, 'Invalid JSON');
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on our side' });
  });

  // ---------- realtime (chat, notes, presence) ----------
  io.use(async (socket, next) => {
    try {
      const m = /(?:^|;\s*)token=([^;]+)/.exec(socket.handshake.headers.cookie || '');
      const user = await userFromToken(m ? decodeURIComponent(m[1]) : null);
      if (!user) return next(new Error('unauthorized'));
      socket.data.user = user;
      socket.data.sent = [];
      next();
    } catch {
      next(new Error('unavailable'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    socket.join(`user:${user.id}`); // lets us disconnect a user everywhere (ban, delete account)

    // Database errors inside an event must not crash the server or leave the client waiting.
    const on = (event, fn) =>
      socket.on(event, async (arg, ack = () => {}) => {
        if (typeof ack !== 'function') ack = () => {};
        try { await fn(arg, ack); } catch (err) {
          console.error(`socket ${event} failed:`, err.message);
          ack({ ok: false, error: 'Something went wrong on our side' });
        }
      });

    on('room:enter', async (roomId, ack) => {
      const id = Number(roomId);
      if (!Number.isInteger(id) || !(await getRoomRow(id))) return ack({ ok: false, error: 'Room not found' });
      if (!(await isMember(id, user.id))) return ack({ ok: false, error: 'Join this room first' });
      if (socket.data.roomId && socket.data.roomId !== id) {
        socket.leave(`room:${socket.data.roomId}`);
        broadcastPresence(socket.data.roomId);
      }
      socket.data.roomId = id;
      socket.join(`room:${id}`);
      await broadcastPresence(id);
      ack({ ok: true });
    });

    on('chat:send', async (text, ack) => {
      const roomId = socket.data.roomId;
      if (!roomId || !(await isMember(roomId, user.id))) return ack({ ok: false, error: 'Not in a room' });
      const body = str(text, 1000);
      if (!body) return ack({ ok: false, error: 'Message is empty' });

      // Simple flood guard: at most 20 messages per 10 seconds per connection.
      const now = Date.now();
      socket.data.sent = socket.data.sent.filter((t) => now - t < 10000);
      if (socket.data.sent.length >= 20) return ack({ ok: false, error: 'Slow down a little' });
      socket.data.sent.push(now);

      const info = await db.run('INSERT INTO messages (room_id, user_id, body) VALUES (?, ?, ?)', roomId, user.id, body);
      const msg = await db.get(
        `SELECT m.id, m.user_id, u.name, m.body, m.created_at
           FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?`,
        info.lastInsertRowid
      );
      io.to(`room:${roomId}`).emit('chat:new', msg);
      ack({ ok: true });
    });

    on('notes:update', async (body, ack) => {
      const roomId = socket.data.roomId;
      if (!roomId || !(await isMember(roomId, user.id))) return ack({ ok: false, error: 'Not in a room' });
      if (typeof body !== 'string' || body.length > 20000) return ack({ ok: false, error: 'Notes too long' });
      await saveNotes(roomId, user.id, body);
      socket.to(`room:${roomId}`).emit('notes:update', { body, by: user.name });
      ack({ ok: true });
    });

    socket.on('disconnect', () => {
      if (socket.data.roomId) broadcastPresence(socket.data.roomId);
    });
  });

  return { app, server, io };
}

module.exports = { createApp };
