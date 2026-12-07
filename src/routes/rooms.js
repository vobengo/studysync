const express = require('express');
const crypto = require('crypto');
const { intIn, isHttpUrl } = require('../util');

module.exports = (ctx) => {
  const {
    db, io, bad, str, requireAuth, requireVerified, isMember, getRoomRow, roomView,
    kickFromRoom, saveNotes,
  } = ctx;
  const router = express.Router();

  function loadRoom(req, res, next) {
    const id = Number(req.params.id);
    const room = Number.isInteger(id) ? getRoomRow(id) : null;
    if (!room) return bad(res, 'Room not found', 404);
    req.room = room;
    next();
  }
  function requireMember(req, res, next) {
    if (!isMember(req.room.id, req.user.id)) return bad(res, 'Join this room first', 403);
    next();
  }
  function requireOwner(req, res, next) {
    if (req.room.owner_id !== req.user.id) return bad(res, 'Only the room owner can do that', 403);
    next();
  }

  // ---------- browse, create, join, leave ----------
  router.get('/rooms', requireAuth, (req, res) => {
    const course = str(req.query.course, 20).toUpperCase() || null;
    const q = str(req.query.q, 60);
    const like = q ? `%${q}%` : null;
    const rows = db
      .prepare(
        `SELECT r.*, u.name AS owner_name,
                (SELECT COUNT(*) FROM members m WHERE m.room_id = r.id) AS member_count,
                EXISTS (SELECT 1 FROM members m WHERE m.room_id = r.id AND m.user_id = ?) AS joined
           FROM rooms r JOIN users u ON u.id = r.owner_id
          WHERE r.ends_at > ?
            AND (? IS NULL OR r.course_code = ?)
            AND (? IS NULL OR r.title LIKE ? OR r.topic LIKE ? OR r.course_code LIKE ?)
          ORDER BY r.starts_at
          LIMIT 100`
      )
      .all(req.user.id, new Date().toISOString(), course, course, like, like, like, like);
    res.json({ rooms: rows.map((r) => roomView(r, req.user, r.joined)) });
  });

  router.post('/rooms', requireAuth, requireVerified, (req, res) => {
    const b = req.body || {};
    const title = str(b.title, 100);
    if (title.length < 3) return bad(res, 'Give the room a title (at least 3 characters)');

    const starts = new Date(b.starts_at);
    if (Number.isNaN(starts.getTime())) return bad(res, 'Choose a valid start time');

    const duration = intIn(b.duration_min, 15, 240, 60);
    if (duration === null) return bad(res, 'Duration must be between 15 and 240 minutes');
    const capacity = intIn(b.capacity, 2, 30, 8);
    if (capacity === null) return bad(res, 'Capacity must be between 2 and 30');

    const ends = new Date(starts.getTime() + duration * 60000);
    if (ends.getTime() <= Date.now()) return bad(res, 'The session must end in the future');

    // Stop one account from flooding the lobby.
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ? AND ends_at > ?').get(req.user.id, new Date().toISOString());
    if (n >= 10) return bad(res, 'You already have 10 active rooms. Delete one before creating another.', 429);

    const create = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO rooms (owner_id, title, course_code, topic, starts_at, ends_at,
                              duration_min, capacity, audio_only, jitsi_slug)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          req.user.id, title,
          str(b.course_code, 20).toUpperCase() || null,
          str(b.topic, 200) || null,
          starts.toISOString(), ends.toISOString(),
          duration, capacity, b.audio_only ? 1 : 0,
          crypto.randomBytes(8).toString('hex')
        );
      db.prepare('INSERT INTO members (room_id, user_id) VALUES (?, ?)').run(info.lastInsertRowid, req.user.id);
      db.prepare('INSERT INTO notes (room_id, body) VALUES (?, ?)').run(info.lastInsertRowid, '');
      return info.lastInsertRowid;
    });

    res.status(201).json({ room: roomView(getRoomRow(create()), req.user, true) });
  });

  router.get('/rooms/:id', requireAuth, loadRoom, (req, res) => {
    const joined = isMember(req.room.id, req.user.id);
    const room = roomView(req.room, req.user, joined);
    if (joined) {
      room.members = db
        .prepare(
          `SELECT u.id, u.name, u.course, u.level
             FROM members m JOIN users u ON u.id = m.user_id
            WHERE m.room_id = ? ORDER BY m.joined_at`
        )
        .all(req.room.id);
    }
    res.json({ room });
  });

  router.post('/rooms/:id/join', requireAuth, requireVerified, loadRoom, (req, res) => {
    const join = db.transaction(() => {
      if (isMember(req.room.id, req.user.id)) return { ok: true };
      if (new Date(req.room.ends_at).getTime() <= Date.now())
        return { status: 410, error: 'This session has already ended' };
      if (db.prepare('SELECT 1 FROM room_blocks WHERE room_id = ? AND user_id = ?').get(req.room.id, req.user.id))
        return { status: 403, error: 'You cannot join this room' };
      if (req.room.locked) return { status: 403, error: 'This room is locked by its host' };
      const { n } = db.prepare('SELECT COUNT(*) AS n FROM members WHERE room_id = ?').get(req.room.id);
      if (n >= req.room.capacity) return { status: 409, error: 'This room is full' };
      db.prepare('INSERT INTO members (room_id, user_id) VALUES (?, ?)').run(req.room.id, req.user.id);
      return { ok: true };
    });
    const out = join();
    if (out.error) return bad(res, out.error, out.status);
    io.to(`room:${req.room.id}`).emit('members:changed');
    res.json({ room: roomView(getRoomRow(req.room.id), req.user, true) });
  });

  router.post('/rooms/:id/leave', requireAuth, loadRoom, async (req, res, next) => {
    try {
      if (req.room.owner_id === req.user.id)
        return bad(res, 'The room owner cannot leave. Delete the room instead.');
      db.prepare('DELETE FROM members WHERE room_id = ? AND user_id = ?').run(req.room.id, req.user.id);
      await kickFromRoom(req.room.id, req.user.id);
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  router.delete('/rooms/:id', requireAuth, loadRoom, requireOwner, (req, res) => {
    db.prepare('DELETE FROM rooms WHERE id = ?').run(req.room.id);
    io.to(`room:${req.room.id}`).emit('room:deleted');
    res.json({ ok: true });
  });

  // ---------- owner controls ----------
  router.post('/rooms/:id/lock', requireAuth, loadRoom, requireOwner, (req, res) => {
    const locked = req.body?.locked ? 1 : 0;
    db.prepare('UPDATE rooms SET locked = ? WHERE id = ?').run(locked, req.room.id);
    res.json({ locked: !!locked });
  });

  router.post('/rooms/:id/members/:uid/remove', requireAuth, loadRoom, requireOwner, async (req, res, next) => {
    try {
      const uid = Number(req.params.uid);
      if (uid === req.user.id) return bad(res, 'You cannot remove yourself');
      if (!Number.isInteger(uid) || !isMember(req.room.id, uid)) return bad(res, 'That person is not in this room', 404);
      db.prepare('DELETE FROM members WHERE room_id = ? AND user_id = ?').run(req.room.id, uid);
      db.prepare('INSERT OR IGNORE INTO room_blocks (room_id, user_id) VALUES (?, ?)').run(req.room.id, uid);
      io.in(`user:${uid}`).emit('room:removed', { room_id: req.room.id });
      await kickFromRoom(req.room.id, uid);
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  // ---------- chat history, notes, resources ----------
  router.get('/rooms/:id/messages', requireAuth, loadRoom, requireMember, (req, res) => {
    const rows = db
      .prepare(
        `SELECT * FROM (
           SELECT m.id, m.user_id, u.name, m.body, m.created_at
             FROM messages m JOIN users u ON u.id = m.user_id
            WHERE m.room_id = ? ORDER BY m.id DESC LIMIT 100
         ) ORDER BY id`
      )
      .all(req.room.id);
    res.json({ messages: rows });
  });

  router.get('/rooms/:id/notes', requireAuth, loadRoom, requireMember, (req, res) => {
    const n = db
      .prepare(
        `SELECT n.body, n.updated_at, u.name AS updated_by
           FROM notes n LEFT JOIN users u ON u.id = n.updated_by WHERE n.room_id = ?`
      )
      .get(req.room.id);
    res.json({ notes: n || { body: '', updated_at: null, updated_by: null } });
  });

  router.put('/rooms/:id/notes', requireAuth, loadRoom, requireMember, (req, res) => {
    const body = req.body?.body;
    if (typeof body !== 'string' || body.length > 20000) return bad(res, 'Notes must be text under 20,000 characters');
    saveNotes(req.room.id, req.user.id, body);
    res.json({ ok: true });
  });

  router.get('/rooms/:id/resources', requireAuth, loadRoom, requireMember, (req, res) => {
    const rows = db
      .prepare(
        `SELECT r.id, r.title, r.url, r.created_at, u.name AS added_by
           FROM resources r JOIN users u ON u.id = r.user_id
          WHERE r.room_id = ? ORDER BY r.id DESC`
      )
      .all(req.room.id);
    res.json({ resources: rows });
  });

  router.post('/rooms/:id/resources', requireAuth, loadRoom, requireMember, (req, res) => {
    const title = str(req.body?.title, 120);
    const url = str(req.body?.url, 500);
    if (title.length < 2) return bad(res, 'Give the resource a title');
    if (!isHttpUrl(url)) return bad(res, 'Link must start with http:// or https://');
    const info = db
      .prepare('INSERT INTO resources (room_id, user_id, title, url) VALUES (?, ?, ?, ?)')
      .run(req.room.id, req.user.id, title, url);
    const resource = db
      .prepare(
        `SELECT r.id, r.title, r.url, r.created_at, u.name AS added_by
           FROM resources r JOIN users u ON u.id = r.user_id WHERE r.id = ?`
      )
      .get(info.lastInsertRowid);
    io.to(`room:${req.room.id}`).emit('resource:new', resource);
    res.status(201).json({ resource });
  });

  // ---------- reporting ----------
  function fileReport(res, { reporter, kind, refId, roomId, targetId, snapshot, reason }) {
    const text = str(reason, 300);
    if (text.length < 3) return bad(res, 'Please say briefly what is wrong');
    const dup = db
      .prepare("SELECT 1 FROM reports WHERE reporter_id = ? AND kind = ? AND ref_id = ? AND status = 'open'")
      .get(reporter, kind, refId);
    if (dup) return bad(res, 'You already reported this. Our team will look at it.', 409);
    db.prepare(
      `INSERT INTO reports (reporter_id, kind, ref_id, room_id, target_user_id, snapshot, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(reporter, kind, refId, roomId, targetId, snapshot.slice(0, 500), text);
    res.status(201).json({ ok: true });
  }

  router.post('/rooms/:id/messages/:mid/report', requireAuth, loadRoom, requireMember, (req, res) => {
    const msg = db
      .prepare(
        `SELECT m.id, m.user_id, m.body, u.name FROM messages m JOIN users u ON u.id = m.user_id
          WHERE m.id = ? AND m.room_id = ?`
      )
      .get(Number(req.params.mid), req.room.id);
    if (!msg) return bad(res, 'Message not found', 404);
    if (msg.user_id === req.user.id) return bad(res, 'You cannot report your own message');
    fileReport(res, {
      reporter: req.user.id, kind: 'message', refId: msg.id, roomId: req.room.id,
      targetId: msg.user_id, snapshot: `${msg.name}: ${msg.body}`, reason: req.body?.reason,
    });
  });

  router.post('/rooms/:id/report', requireAuth, loadRoom, (req, res) => {
    if (req.room.owner_id === req.user.id) return bad(res, 'You cannot report your own room');
    fileReport(res, {
      reporter: req.user.id, kind: 'room', refId: req.room.id, roomId: req.room.id,
      targetId: req.room.owner_id,
      snapshot: `${req.room.title}${req.room.topic ? ' - ' + req.room.topic : ''}`,
      reason: req.body?.reason,
    });
  });

  return router;
};
