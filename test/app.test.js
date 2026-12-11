const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io: ioClient } = require('socket.io-client');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { sendDueReminders } = require('../src/reminders');
const { backupDb } = require('../src/backup');
const { normalizePhone } = require('../src/util');

// ---------- test harness ----------
const envs = [];

// Starts a fresh app on a random port with an in-memory database.
async function startEnv(opts = {}) {
  const { limits, ...rest } = opts;
  const db = openDb(':memory:');
  const mails = [];
  const mailer = { send: async (m) => { mails.push(m); } };
  const { server } = createApp({
    db,
    jwtSecret: 'test-secret',
    mailer,
    baseUrl: 'http://study.test',
    limits: { enabled: false, ...(limits || {}) },
    ...rest,
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const env = {
    db, mails, server,
    base: `http://127.0.0.1:${server.address().port}`,
    // Pulls the one-time token out of the most recent verify/reset email.
    // The 6-digit code from the most recent verification email sent to this address.
    lastOtp: (email) => {
      const m = [...mails].reverse().filter((x) => x.to === email).map((x) => /code is: (\d{6})/.exec(x.text)).find(Boolean);
      return m && m[1];
    },
    lastToken: (kind) => {
      const m = [...mails].reverse().map((x) => new RegExp(`#${kind}=([a-f0-9]+)`).exec(x.text)).find(Boolean);
      return m && m[1];
    },
  };
  envs.push(env);
  return env;
}

let main;
before(async () => { main = await startEnv(); });
after(() => {
  for (const e of envs) { e.server.closeAllConnections?.(); e.server.close(); }
});

// A tiny HTTP client that remembers its own cookie, like a browser tab.
function client(base) {
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie();
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
  };
  call.cookie = () => cookie;
  return call;
}

let counter = 0;
// Registers a new student. Verified by default so most tests can get on with it.
async function signedUpUser(extra = {}, env = main) {
  const { verified = true, ...fields } = extra;
  const c = client(env.base);
  const n = ++counter;
  const r = await c('POST', '/api/register', {
    name: `Student ${n}`,
    email: `student${n}@example.com`,
    password: 'password123',
    accept_terms: true,
    ...fields,
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.needs_verification, true);
  assert.equal(c.cookie(), '', 'no session before the email is verified');
  const row = env.db.prepare('SELECT id, email FROM users WHERE email = ?').get(r.data.email);
  if (!verified) return { c, user: { id: row.id, email: row.email, email_verified: false }, env };
  env.db.prepare("UPDATE users SET email_verified = 1, email_verified_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
  const l = await c('POST', '/api/login', { email: row.email, password: fields.password || 'password123' });
  assert.equal(l.status, 200, JSON.stringify(l.data));
  return { c, user: l.data.user, env };
}

const inMinutes = (m) => new Date(Date.now() + m * 60000).toISOString();
const newRoom = async (u, extra = {}) => {
  const r = await u.c('POST', '/api/rooms', { title: 'Study room', starts_at: inMinutes(60), ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.room;
};

function connectSocket(env, c) {
  return new Promise((resolve, reject) => {
    const s = ioClient(env.base, { extraHeaders: { cookie: c.cookie() }, forceNew: true, transports: ['websocket'] });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}
const emitAck = (s, ev, ...args) => new Promise((resolve) => s.emit(ev, ...args, resolve));
const once = (s, ev) => new Promise((resolve) => s.once(ev, resolve));

// ---------- accounts ----------
test('register, log out, log back in, and read own profile', async () => {
  const { c, user } = await signedUpUser({ course: 'BSc IT', level: '300' });
  assert.equal((await c('GET', '/api/me')).data.user.level, '300');
  assert.equal((await c('POST', '/api/logout')).status, 200);

  const fresh = client(main.base);
  const wrong = await fresh('POST', '/api/login', { email: user.email, password: 'wrong-password' });
  assert.equal(wrong.status, 401);
  const ok = await fresh('POST', '/api/login', { email: user.email, password: 'password123' });
  assert.equal(ok.status, 200);
  assert.equal((await fresh('GET', '/api/me')).status, 200);
});

test('registration rejects weak passwords, bad phones, missing consent and duplicate emails', async () => {
  const c = client(main.base);
  const base = { name: 'Ama Mensah', email: 'ama@example.com', password: 'password123', accept_terms: true };
  assert.equal((await c('POST', '/api/register', { ...base, password: 'short' })).status, 400);
  assert.equal((await c('POST', '/api/register', { ...base, phone: '12345' })).status, 400);
  const noConsent = await c('POST', '/api/register', { ...base, accept_terms: false });
  assert.equal(noConsent.status, 400);
  assert.match(noConsent.data.error, /privacy/i);

  assert.equal((await c('POST', '/api/register', base)).status, 201);
  const dup = await client(main.base)('POST', '/api/register', { ...base, email: 'AMA@example.com' });
  assert.equal(dup.status, 409);
});

test('API requires login', async () => {
  const anon = client(main.base);
  assert.equal((await anon('GET', '/api/rooms')).status, 401);
  assert.equal((await anon('POST', '/api/rooms', { title: 'x' })).status, 401);
  assert.equal((await anon('GET', '/api/admin/stats')).status, 401);
});

test('phone numbers are normalised to international format', () => {
  assert.equal(normalizePhone('024 123 4567'), '+233241234567');
  assert.equal(normalizePhone('233241234567'), '+233241234567');
  assert.equal(normalizePhone('+233241234567'), '+233241234567');
  assert.equal(normalizePhone('abc'), null);
});

test('email OTP: register gives no session, login is blocked until the emailed code is entered', async () => {
  const email = 'otp-flow@example.com';
  const c = client(main.base);
  const reg = await c('POST', '/api/register', { name: 'Otto Pin', email, password: 'password123', accept_terms: true });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.needs_verification, true);
  assert.equal(c.cookie(), '', 'registration must not log anyone in');

  const mail = main.mails.filter((m) => m.to === email).at(-1);
  assert.match(mail.subject, /verification code/i);
  const code = main.lastOtp(email);
  assert.match(code, /^\d{6}$/);

  // The right password is not enough while the email is unverified.
  const blocked = await c('POST', '/api/login', { email, password: 'password123' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, 'email_unverified');
  assert.equal(c.cookie(), '', 'blocked login must not set a cookie');
  assert.equal((await c('GET', '/api/me')).status, 401);

  // Wrong format and wrong code are refused; the right one unlocks login.
  assert.equal((await c('POST', '/api/verify-otp', { email, otp: '12ab56' })).status, 400);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await c('POST', '/api/verify-otp', { email, otp: wrong })).status, 400);
  assert.equal((await c('POST', '/api/verify-otp', { email, otp: code })).status, 200);

  const row = main.db.prepare('SELECT email_verified, email_verified_at FROM users WHERE email = ?').get(email);
  assert.equal(row.email_verified, 1);
  assert.ok(row.email_verified_at);
  assert.equal((await c('POST', '/api/login', { email, password: 'password123' })).status, 200);
  assert.equal((await c('GET', '/api/me')).data.user.email_verified, true);

  // A used code cannot be used again (and an unknown email gets the same plain refusal).
  const again = await client(main.base)('POST', '/api/verify-otp', { email: 'nobody@example.com', otp: code });
  assert.equal(again.status, 400);
});

test('email OTP: only a keyed hash is stored, and the code expires after 10 minutes', async () => {
  const u = await signedUpUser({ verified: false });
  const code = main.lastOtp(u.user.email);
  const row = main.db.prepare('SELECT * FROM email_otps WHERE user_id = ?').get(u.user.id);
  assert.notEqual(row.otp_hash, code);
  assert.match(row.otp_hash, /^[a-f0-9]{64}$/);
  assert.equal(row.attempts, 0);
  const ttl = Date.parse(row.expires_at) - Date.parse(row.created_at);
  assert.ok(ttl > 9 * 60000 && ttl <= 10 * 60000 + 1000, `ttl ${ttl}`);

  main.db.prepare("UPDATE email_otps SET expires_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").run(u.user.id);
  const r = await u.c('POST', '/api/verify-otp', { email: u.user.email, otp: code });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, 'otp_expired');
  assert.equal(main.db.prepare('SELECT email_verified FROM users WHERE id = ?').get(u.user.id).email_verified, 0);
});

test('email OTP: five wrong tries lock the code, even if the right one is sent afterwards', async () => {
  const u = await signedUpUser({ verified: false });
  const code = main.lastOtp(u.user.email);
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i++) assert.equal((await u.c('POST', '/api/verify-otp', { email: u.user.email, otp: wrong })).status, 400);
  const fifth = await u.c('POST', '/api/verify-otp', { email: u.user.email, otp: wrong });
  assert.equal(fifth.status, 429);
  assert.equal(fifth.data.code, 'otp_locked');
  assert.equal(main.db.prepare('SELECT attempts FROM email_otps WHERE user_id = ?').get(u.user.id).attempts, 5);

  const late = await u.c('POST', '/api/verify-otp', { email: u.user.email, otp: code });
  assert.equal(late.status, 429);
  assert.equal(main.db.prepare('SELECT email_verified FROM users WHERE id = ?').get(u.user.id).email_verified, 0);
});

test('email OTP: resend is rate limited, invalidates the old code and sends a fresh one', async () => {
  const u = await signedUpUser({ verified: false });
  const oldCode = main.lastOtp(u.user.email);
  // Registration just sent one, so an immediate resend is refused.
  assert.equal((await u.c('POST', '/api/resend-otp', { email: u.user.email })).status, 429);

  main.db.prepare("UPDATE email_otps SET created_at = '2020-01-01T00:00:00.000Z' WHERE user_id = ?").run(u.user.id);
  const before = main.mails.length;
  assert.equal((await u.c('POST', '/api/resend-otp', { email: u.user.email })).status, 200);
  assert.equal(main.mails.length, before + 1);

  const newCode = main.lastOtp(u.user.email);
  assert.equal(main.db.prepare('SELECT COUNT(*) AS n FROM email_otps WHERE user_id = ? AND used_at IS NULL').get(u.user.id).n, 1);
  if (newCode !== oldCode) {
    assert.equal((await u.c('POST', '/api/verify-otp', { email: u.user.email, otp: oldCode })).status, 400);
  }
  assert.equal((await u.c('POST', '/api/verify-otp', { email: u.user.email, otp: newCode })).status, 200);

  // Unknown and already-verified addresses get the same quiet answer and no email.
  const sent = main.mails.length;
  assert.equal((await u.c('POST', '/api/resend-otp', { email: 'ghost@example.com' })).status, 200);
  assert.equal((await u.c('POST', '/api/resend-otp', { email: u.user.email })).status, 200);
  assert.equal(main.mails.length, sent);
});

test('a front end on another site (Vercel) is only trusted when listed in FRONTEND_ORIGINS', async () => {
  const env = await startEnv({ frontendOrigins: ['https://campus.vercel.app'] });
  const c = client(env.base);
  const login = (origin) => c('POST', '/api/login', { email: 'x@example.com', password: 'password123' }, { Origin: origin });
  assert.equal((await login('https://campus.vercel.app')).status, 401, 'listed origin reaches the login check');
  assert.equal((await login('https://evil.example')).status, 403, 'unlisted origin is blocked');
  const plain = client(main.base);
  assert.equal((await plain('POST', '/api/login', { email: 'x@example.com', password: 'p' }, { Origin: 'https://campus.vercel.app' })).status, 403);
});

test('password reset: emailed link sets a new password, signs out old sessions, and never reveals who has an account', async () => {
  const u = await signedUpUser();
  const mailsBefore = main.mails.length;

  const unknown = await client(main.base)('POST', '/api/forgot-password', { email: 'nobody@example.com' });
  assert.equal(unknown.status, 200);
  assert.equal(main.mails.length, mailsBefore, 'no email for unknown address');

  assert.equal((await client(main.base)('POST', '/api/forgot-password', { email: u.user.email })).status, 200);
  const token = main.lastToken('reset');
  assert.ok(token);

  const short = await client(main.base)('POST', '/api/reset-password', { token, password: 'short' });
  assert.equal(short.status, 400);
  const done = await client(main.base)('POST', '/api/reset-password', { token, password: 'brand-new-pass' });
  assert.equal(done.status, 200);
  assert.equal((await client(main.base)('POST', '/api/reset-password', { token, password: 'another-pass-1' })).status, 400);

  assert.equal((await u.c('GET', '/api/me')).status, 401, 'old session is signed out');
  const fresh = client(main.base);
  assert.equal((await fresh('POST', '/api/login', { email: u.user.email, password: 'password123' })).status, 401);
  assert.equal((await fresh('POST', '/api/login', { email: u.user.email, password: 'brand-new-pass' })).status, 200);
});

test('registration can be limited to school email addresses', async () => {
  const env = await startEnv({ allowedEmailDomains: ['aamusted.edu.gh'] });
  const c = client(env.base);
  const body = { name: 'Kofi Boateng', password: 'password123', accept_terms: true };
  const gmail = await c('POST', '/api/register', { ...body, email: 'kofi@gmail.com' });
  assert.equal(gmail.status, 400);
  assert.match(gmail.data.error, /school email/i);
  assert.equal((await c('POST', '/api/register', { ...body, email: 'kofi@aamusted.edu.gh' })).status, 201);
  assert.equal((await client(env.base)('POST', '/api/register', { ...body, email: 'ama@it.aamusted.edu.gh' })).status, 201);
  assert.equal((await client(env.base)('POST', '/api/register', { ...body, email: 'x@evilaamusted.edu.gh' })).status, 400);
});

test('settings: students can update their profile and reminder choices', async () => {
  const u = await signedUpUser();
  const r = await u.c('PUT', '/api/me', { phone: '0241234567', notify_email: false, course: 'BSc IT' });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.phone, '+233241234567');
  assert.equal(r.data.user.notify_email, false);
  assert.equal(r.data.user.notify_sms, true);
  assert.equal((await u.c('PUT', '/api/me', { phone: 'nope' })).status, 400);
  assert.equal((await u.c('PUT', '/api/me', { phone: '' })).data.user.phone, null);
});

// ---------- rooms ----------
test('a full room cannot be joined; members can leave and others can then join', async () => {
  const owner = await signedUpUser();
  const room = await newRoom(owner, { title: 'DSA revision', course_code: 'ite 301', capacity: 2 });
  assert.equal(room.course_code, 'ITE 301');
  const id = room.id;

  const b = await signedUpUser();
  const c = await signedUpUser();
  assert.equal((await b.c('POST', `/api/rooms/${id}/join`)).status, 200);
  const full = await c.c('POST', `/api/rooms/${id}/join`);
  assert.equal(full.status, 409);
  assert.match(full.data.error, /full/i);

  assert.equal((await b.c('POST', `/api/rooms/${id}/join`)).status, 200); // joining twice is harmless
  assert.equal((await b.c('POST', `/api/rooms/${id}/leave`)).status, 200);
  assert.equal((await c.c('POST', `/api/rooms/${id}/join`)).status, 200);
  assert.equal((await owner.c('POST', `/api/rooms/${id}/leave`)).status, 400);
});

test('one student cannot flood the lobby with rooms', async () => {
  const u = await signedUpUser();
  for (let i = 0; i < 10; i++) await newRoom(u, { title: `Room ${i}` });
  const eleventh = await u.c('POST', '/api/rooms', { title: 'One too many', starts_at: inMinutes(60) });
  assert.equal(eleventh.status, 429);
});

test('non-members cannot see the video room, chat, notes or resources', async () => {
  const owner = await signedUpUser();
  const outsider = await signedUpUser();
  const room = await newRoom(owner, { title: 'Private study' });
  assert.ok(room.jitsi_room, 'owner sees the video room name');

  const view = await outsider.c('GET', `/api/rooms/${room.id}`);
  assert.equal(view.status, 200);
  assert.equal(view.data.room.jitsi_room, undefined);
  assert.equal(view.data.room.members, undefined);

  for (const p of ['messages', 'notes', 'resources']) {
    assert.equal((await outsider.c('GET', `/api/rooms/${room.id}/${p}`)).status, 403, p);
  }
  assert.equal(
    (await outsider.c('POST', `/api/rooms/${room.id}/resources`, { title: 'x', url: 'https://example.com' })).status,
    403
  );
  assert.equal((await outsider.c('DELETE', `/api/rooms/${room.id}`)).status, 403);
});

test('resources accept web links only', async () => {
  const u = await signedUpUser();
  const room = await newRoom(u);
  const evil = await u.c('POST', `/api/rooms/${room.id}/resources`, { title: 'Click me', url: 'javascript:alert(1)' });
  assert.equal(evil.status, 400);
  const good = await u.c('POST', `/api/rooms/${room.id}/resources`, { title: 'Past questions', url: 'https://example.com/pq.pdf' });
  assert.equal(good.status, 201);
  assert.equal((await u.c('GET', `/api/rooms/${room.id}/resources`)).data.resources.length, 1);
});

test('shared notes save and load', async () => {
  const u = await signedUpUser();
  const room = await newRoom(u);
  assert.equal((await u.c('PUT', `/api/rooms/${room.id}/notes`, { body: 'Big-O: O(n log n)' })).status, 200);
  assert.equal((await u.c('GET', `/api/rooms/${room.id}/notes`)).data.notes.body, 'Big-O: O(n log n)');
});

test('rooms list hides finished sessions and supports search', async () => {
  const u = await signedUpUser();
  await newRoom(u, { title: 'Networking Essentials Q&A', course_code: 'NET', starts_at: inMinutes(45) });
  main.db.prepare(
    `INSERT INTO rooms (owner_id, title, starts_at, ends_at, duration_min, capacity, jitsi_slug)
     VALUES (?, 'Old session', '2020-01-01T10:00:00.000Z', '2020-01-01T11:00:00.000Z', 60, 5, 'abc')`
  ).run(u.user.id);

  const all = await u.c('GET', '/api/rooms');
  assert.ok(!all.data.rooms.some((r) => r.title === 'Old session'));
  assert.ok((await u.c('GET', '/api/rooms?q=networking')).data.rooms.some((r) => r.title.startsWith('Networking')));
  assert.equal((await u.c('GET', '/api/rooms?course=ZZZ')).data.rooms.length, 0);
});

test('room owners can lock a room and remove people, who then cannot rejoin', async () => {
  const owner = await signedUpUser();
  const guest = await signedUpUser();
  const late = await signedUpUser();
  const room = await newRoom(owner);
  await guest.c('POST', `/api/rooms/${room.id}/join`);

  assert.equal((await guest.c('POST', `/api/rooms/${room.id}/lock`, { locked: true })).status, 403);
  assert.equal((await owner.c('POST', `/api/rooms/${room.id}/lock`, { locked: true })).status, 200);
  const locked = await late.c('POST', `/api/rooms/${room.id}/join`);
  assert.equal(locked.status, 403);
  assert.match(locked.data.error, /locked/i);
  assert.equal((await late.c('GET', '/api/rooms')).data.rooms.find((r) => r.id === room.id).locked, true);
  await owner.c('POST', `/api/rooms/${room.id}/lock`, { locked: false });
  assert.equal((await late.c('POST', `/api/rooms/${room.id}/join`)).status, 200);

  assert.equal((await guest.c('POST', `/api/rooms/${room.id}/members/${late.user.id}/remove`)).status, 403);
  assert.equal((await owner.c('POST', `/api/rooms/${room.id}/members/${owner.user.id}/remove`)).status, 400);
  assert.equal((await owner.c('POST', `/api/rooms/${room.id}/members/${late.user.id}/remove`)).status, 200);
  assert.equal((await late.c('GET', `/api/rooms/${room.id}/messages`)).status, 403);
  assert.equal((await late.c('POST', `/api/rooms/${room.id}/join`)).status, 403);
});

// ---------- reminders ----------
test('reminders go to every member by their chosen channel, once, and retry failures', async () => {
  const owner = await signedUpUser({ phone: '0241112222' });
  const withPhone = await signedUpUser({ phone: '0551113333' });
  const quiet = await signedUpUser(); // no phone, switches email reminders off
  await quiet.c('PUT', '/api/me', { notify_email: false });

  const room = await newRoom(owner, { title: 'Reminder room', starts_at: inMinutes(10) });
  await withPhone.c('POST', `/api/rooms/${room.id}/join`);
  await quiet.c('POST', `/api/rooms/${room.id}/join`);

  const sms = [], emails = [];
  const notifier = { send: async (m) => { sms.push(m); } };
  const mailer = { send: async (m) => { emails.push(m); } };

  const first = await sendDueReminders({ db: main.db, notifier, mailer, baseUrl: 'http://study.test' });
  assert.deepEqual(first, { sent: 2, failed: 0, skipped: 1 });
  assert.deepEqual(sms.map((m) => m.to).sort(), ['+233241112222', '+233551113333']);
  assert.deepEqual(emails.map((m) => m.to).sort(), [owner.user.email, withPhone.user.email].sort());
  assert.match(sms[0].message, /Reminder room/);
  assert.match(emails[0].subject, /Reminder room/);

  // Running again must not message anyone twice.
  assert.deepEqual(await sendDueReminders({ db: main.db, notifier, mailer }), { sent: 0, failed: 0, skipped: 0 });
  assert.equal(sms.length + emails.length, 4);

  // If every channel fails, retry up to 3 times, then give up.
  const late = await signedUpUser({ phone: '0201234567' });
  const r2 = await newRoom(late, { title: 'Flaky room', starts_at: inMinutes(5) });
  let calls = 0;
  const failing = { send: async () => { calls++; throw new Error('provider down'); } };
  for (let i = 0; i < 5; i++) await sendDueReminders({ db: main.db, notifier: failing, mailer: failing });
  assert.equal(calls, 6); // 3 attempts x 2 channels
  const row = main.db.prepare('SELECT status, attempts FROM reminders WHERE room_id = ?').get(r2.id);
  assert.deepEqual({ ...row }, { status: 'failed', attempts: 3 });
});

test('reminders ignore sessions that are not about to start and members who are banned', async () => {
  const u = await signedUpUser({ phone: '0244445555' });
  await newRoom(u, { title: 'Next week', starts_at: inMinutes(60 * 24 * 7) });
  const sent = [];
  const notifier = { send: async (m) => sent.push(m) };
  const res = await sendDueReminders({
    db: main.db, notifier, now: new Date(Date.now() - 3 * 60 * 60 * 1000), // no session starts in this window
  });
  assert.equal(res.sent, 0);

  const banned = await signedUpUser({ phone: '0201119999' });
  await newRoom(banned, { title: 'Banned soon', starts_at: inMinutes(5) });
  main.db.prepare('UPDATE users SET banned = 1 WHERE id = ?').run(banned.user.id);
  await sendDueReminders({ db: main.db, notifier });
  assert.ok(!sent.some((m) => m.to === '+233201119999'));
});

// ---------- realtime ----------
test('live chat reaches everyone in the room, is saved, and keeps outsiders out', async () => {
  const a = await signedUpUser();
  const b = await signedUpUser();
  const outsider = await signedUpUser();
  const room = await newRoom(a, { title: 'Chat room' });
  await b.c('POST', `/api/rooms/${room.id}/join`);

  const sa = await connectSocket(main, a.c);
  const sb = await connectSocket(main, b.c);
  const so = await connectSocket(main, outsider.c);
  try {
    assert.equal((await emitAck(sa, 'room:enter', room.id)).ok, true);
    assert.equal((await emitAck(sb, 'room:enter', room.id)).ok, true);
    assert.equal((await emitAck(so, 'room:enter', room.id)).ok, false);

    const heard = once(sb, 'chat:new');
    assert.equal((await emitAck(sa, 'chat:send', 'Hello team')).ok, true);
    const msg = await heard;
    assert.equal(msg.body, 'Hello team');
    assert.equal(msg.name, a.user.name);

    assert.equal((await emitAck(so, 'chat:send', 'let me in')).ok, false);
    const history = await b.c('GET', `/api/rooms/${room.id}/messages`);
    assert.equal(history.data.messages.length, 1);

    const noteHeard = once(sb, 'notes:update');
    await emitAck(sa, 'notes:update', 'Chapter 4 summary');
    assert.equal((await noteHeard).body, 'Chapter 4 summary');
  } finally {
    sa.close(); sb.close(); so.close();
  }
});

test('people already in a room are told when someone new joins', async () => {
  const a = await signedUpUser();
  const b = await signedUpUser();
  const room = await newRoom(a, { title: 'Join alerts' });
  const sa = await connectSocket(main, a.c);
  try {
    await emitAck(sa, 'room:enter', room.id);
    const heard = once(sa, 'members:changed');
    await b.c('POST', `/api/rooms/${room.id}/join`);
    await heard;
    assert.equal((await a.c('GET', `/api/rooms/${room.id}`)).data.room.members.length, 2);
  } finally {
    sa.close();
  }
});

test('a removed member stops receiving live chat', async () => {
  const owner = await signedUpUser();
  const guest = await signedUpUser();
  const room = await newRoom(owner);
  await guest.c('POST', `/api/rooms/${room.id}/join`);
  const so = await connectSocket(main, owner.c);
  const sg = await connectSocket(main, guest.c);
  try {
    await emitAck(so, 'room:enter', room.id);
    await emitAck(sg, 'room:enter', room.id);
    const removed = once(sg, 'room:removed');
    await owner.c('POST', `/api/rooms/${room.id}/members/${guest.user.id}/remove`);
    await removed;

    let heard = false;
    sg.on('chat:new', () => { heard = true; });
    await emitAck(so, 'chat:send', 'after removal');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(heard, false);
    assert.equal((await emitAck(sg, 'chat:send', 'still here?')).ok, false);
  } finally {
    so.close(); sg.close();
  }
});

test('sockets without a valid login are refused', async () => {
  await assert.rejects(connectSocket(main, client(main.base)));
});

// ---------- moderation and admin ----------
test('only verified admin emails can use the admin tools', async () => {
  const env = await startEnv({ adminEmails: ['boss@example.com', 'second@example.com'] });
  const boss = await signedUpUser({ email: 'boss@example.com' }, env);
  const student = await signedUpUser({}, env);
  const fakeBoss = await signedUpUser({ email: 'second@example.com', verified: false }, env);

  assert.equal((await boss.c('GET', '/api/me')).data.user.is_admin, true);
  assert.equal((await boss.c('GET', '/api/admin/stats')).status, 200);
  assert.equal((await student.c('GET', '/api/admin/stats')).status, 403);
  assert.equal((await fakeBoss.c('GET', '/api/admin/stats')).status, 401, 'an unverified address cannot even log in');
  const tryLogin = await fakeBoss.c('POST', '/api/login', { email: 'second@example.com', password: 'password123' });
  assert.equal(tryLogin.status, 403);
});

test('reports: members flag bad messages, an admin removes them and can ban the sender', async () => {
  const env = await startEnv({ adminEmails: ['boss@example.com'] });
  const boss = await signedUpUser({ email: 'boss@example.com' }, env);
  const host = await signedUpUser({}, env);
  const troll = await signedUpUser({}, env);
  const reporter = await signedUpUser({}, env);
  const room = await newRoom(host);
  await troll.c('POST', `/api/rooms/${room.id}/join`);
  await reporter.c('POST', `/api/rooms/${room.id}/join`);

  const say = (u, body) =>
    Number(env.db.prepare('INSERT INTO messages (room_id, user_id, body) VALUES (?, ?, ?)').run(room.id, u.user.id, body).lastInsertRowid);
  const rude1 = say(troll, 'rude message one');
  const rude2 = say(troll, 'rude message two');
  const mine = say(reporter, 'my own message');

  const report = (id, reason = 'abusive') => reporter.c('POST', `/api/rooms/${room.id}/messages/${id}/report`, { reason });
  assert.equal((await report(mine)).status, 400, 'cannot report yourself');
  assert.equal((await report(rude1, '')).status, 400, 'needs a reason');
  assert.equal((await report(rude1)).status, 201);
  assert.equal((await report(rude1)).status, 409, 'no duplicate reports');
  assert.equal((await report(rude2)).status, 201);
  const outsider = await signedUpUser({}, env);
  assert.equal((await outsider.c('POST', `/api/rooms/${room.id}/messages/${rude1}/report`, { reason: 'x y z' })).status, 403);

  const queue = await boss.c('GET', '/api/admin/reports');
  assert.equal(queue.data.reports.length, 2);
  const first = queue.data.reports.find((r) => r.ref_id === rude1);
  assert.match(first.snapshot, /rude message one/);
  assert.equal((await boss.c('GET', '/api/admin/stats')).data.open_reports, 2);

  // Remove the first message.
  assert.equal((await boss.c('POST', `/api/admin/reports/${first.id}/resolve`, { action: 'remove_content' })).status, 200);
  const history = await reporter.c('GET', `/api/rooms/${room.id}/messages`);
  assert.ok(!history.data.messages.some((m) => m.id === rude1));
  assert.equal((await boss.c('POST', `/api/admin/reports/${first.id}/resolve`, { action: 'dismiss' })).status, 409);

  // Ban the sender over the second.
  const second = queue.data.reports.find((r) => r.ref_id === rude2);
  assert.equal((await boss.c('POST', `/api/admin/reports/${second.id}/resolve`, { action: 'ban_user' })).status, 200);
  assert.equal((await troll.c('GET', '/api/me')).status, 401, 'banned users are signed out');
  const login = await client(env.base)('POST', '/api/login', { email: troll.user.email, password: 'password123' });
  assert.equal(login.status, 403);
  assert.match(login.data.error, /suspended/i);

  // Admins can reverse a ban, but cannot ban themselves.
  assert.equal((await boss.c('POST', `/api/admin/users/${troll.user.id}/ban`, { banned: false })).status, 200);
  assert.equal((await client(env.base)('POST', '/api/login', { email: troll.user.email, password: 'password123' })).status, 200);
  assert.equal((await boss.c('POST', `/api/admin/users/${boss.user.id}/ban`, { banned: true })).status, 400);

  const users = await boss.c('GET', '/api/admin/users?q=student');
  assert.ok(users.data.users.length >= 3);
  assert.equal(users.data.users[0].password_hash, undefined);
});

test('rooms can be reported and an admin can delete them', async () => {
  const env = await startEnv({ adminEmails: ['boss@example.com'] });
  const boss = await signedUpUser({ email: 'boss@example.com' }, env);
  const host = await signedUpUser({}, env);
  const other = await signedUpUser({}, env);
  const room = await newRoom(host, { title: 'Totally legit exam answers' });

  assert.equal((await host.c('POST', `/api/rooms/${room.id}/report`, { reason: 'my own' })).status, 400);
  assert.equal((await other.c('POST', `/api/rooms/${room.id}/report`, { reason: 'selling exam answers' })).status, 201);
  const [rep] = (await boss.c('GET', '/api/admin/reports')).data.reports;
  assert.equal(rep.kind, 'room');
  await boss.c('POST', `/api/admin/reports/${rep.id}/resolve`, { action: 'remove_content' });
  assert.equal((await other.c('GET', `/api/rooms/${room.id}`)).status, 404);
});

// ---------- privacy ----------
test('students can download their data and delete their account', async () => {
  const u = await signedUpUser({ phone: '0241234567' });
  const room = await newRoom(u, { title: 'To be deleted' });
  main.db.prepare('INSERT INTO messages (room_id, user_id, body) VALUES (?, ?, ?)').run(room.id, u.user.id, 'hello');

  const exp = await fetch(main.base + '/api/me/export', { headers: { cookie: u.c.cookie() } });
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get('content-type'), /application\/pdf/);
  assert.match(exp.headers.get('content-disposition'), /\.pdf/);
  const pdf = Buffer.from(await exp.arrayBuffer());
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.length > 1000);
  assert.equal((await client(main.base)('GET', '/api/me/export')).status, 401);

  assert.equal((await u.c('DELETE', '/api/me', { password: 'wrong' })).status, 403);
  assert.equal((await u.c('DELETE', '/api/me', { password: 'password123' })).status, 200);

  assert.equal(main.db.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(u.user.id).n, 0);
  assert.equal(main.db.prepare('SELECT COUNT(*) AS n FROM rooms WHERE id = ?').get(room.id).n, 0);
  assert.equal(main.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ?').get(u.user.id).n, 0);
  assert.equal((await client(main.base)('POST', '/api/login', { email: u.user.email, password: 'password123' })).status, 401);
});

// ---------- abuse protection and headers ----------
test('an account is temporarily locked after repeated wrong passwords, even from different places', async () => {
  const env = await startEnv({ limits: { loginFailures: 3 } });
  const u = await signedUpUser({}, env);
  for (let i = 0; i < 3; i++) {
    assert.equal((await client(env.base)('POST', '/api/login', { email: u.user.email, password: `wrong-${i}` })).status, 401);
  }
  const locked = await client(env.base)('POST', '/api/login', { email: u.user.email, password: 'password123' });
  assert.equal(locked.status, 429);
  // Other accounts are unaffected.
  const other = await signedUpUser({}, env);
  assert.equal((await client(env.base)('POST', '/api/login', { email: other.user.email, password: 'password123' })).status, 200);
});

test('too many sign-in requests from one address are slowed down', async () => {
  const env = await startEnv({ limits: { enabled: true, authIp: 3 } });
  const c = client(env.base);
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await c('POST', '/api/login', { email: 'a@example.com', password: 'x' })).status);
  assert.deepEqual(codes, [401, 401, 401, 429, 429]);
});

test('requests made from another website are refused', async () => {
  const u = await signedUpUser();
  const evil = await u.c('POST', '/api/logout', null, { Origin: 'http://evil.example' });
  assert.equal(evil.status, 403);
  const fine = await u.c('POST', '/api/logout', null, { Origin: main.base });
  assert.equal(fine.status, 200);
});

test('pages are served with security headers that allow only the video service', async () => {
  const res = await fetch(main.base + '/');
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self' https:\/\/meet\.jit\.si/);
  assert.match(csp, /frame-src https:\/\/meet\.jit\.si/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);
});

test('health check reports ok', async () => {
  const r = await client(main.base)('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
});

// ---------- backups and migrations ----------
test('backups contain the data and old ones are pruned', async () => {
  await signedUpUser();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-backup-'));
  let last;
  for (let i = 0; i < 4; i++) {
    last = backupDb(main.db, dir, 2);
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(fs.readdirSync(dir).length, 2);
  const copy = openDb(last);
  assert.ok(copy.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0);
  copy.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('opening an existing database file keeps its data and does not re-run migrations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-db-'));
  const file = path.join(dir, 'x.db');
  const first = openDb(file);
  first.prepare("INSERT INTO users (name, email, password_hash) VALUES ('A', 'a@example.com', 'x')").run();
  first.close();
  const again = openDb(file);
  assert.equal(again.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
  assert.equal(again.prepare('PRAGMA user_version').get().user_version, 3);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
