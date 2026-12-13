const express = require('express');
const bcrypt = require('bcryptjs');
const { normalizePhone } = require('../util');

const { buildDataPdf } = require('../exportPdf');

module.exports = (ctx) => {
  const { db, io, h, bad, str, requireAuth, getUserRow, userView } = ctx;
  const router = express.Router();

  router.get('/me', requireAuth, (req, res) => res.json({ user: req.user }));

  router.put('/me', requireAuth, h(async (req, res) => {
    const b = req.body || {};
    const cur = await getUserRow(req.user.id);

    const name = b.name === undefined ? cur.name : str(b.name, 80);
    if (name.length < 2) return bad(res, 'Please enter your full name');

    let phone = cur.phone;
    if (b.phone !== undefined) {
      if (!String(b.phone).trim()) phone = null;
      else {
        phone = normalizePhone(b.phone);
        if (!phone) return bad(res, 'Enter a valid phone number, e.g. 0241234567');
      }
    }
    const course = b.course === undefined ? cur.course : str(b.course, 80) || null;
    const level = b.level === undefined ? cur.level : str(b.level, 20) || null;
    const flag = (v, old) => (v === undefined ? old : v ? 1 : 0);

    await db.run(
      'UPDATE users SET name = ?, phone = ?, course = ?, level = ?, notify_email = ?, notify_sms = ? WHERE id = ?',
      name, phone, course, level, flag(b.notify_email, cur.notify_email), flag(b.notify_sms, cur.notify_sms), cur.id
    );

    res.json({ user: userView(await getUserRow(cur.id)) });
  }));

  // A copy of everything we hold about the signed-in person.
  router.get('/me/export', requireAuth, h(async (req, res) => {
    const id = req.user.id;
    const data = {
      exported_at: new Date().toISOString(),
      profile: await db.get('SELECT name, email, phone, course, level, email_verified, created_at, consented_at FROM users WHERE id = ?', id),
      rooms_owned: await db.all('SELECT id, title, course_code, topic, starts_at, duration_min FROM rooms WHERE owner_id = ?', id),
      rooms_joined: await db.all(
        'SELECT r.id, r.title, m.joined_at FROM members m JOIN rooms r ON r.id = m.room_id WHERE m.user_id = ?', id),
      messages: await db.all('SELECT room_id, body, created_at FROM messages WHERE user_id = ? ORDER BY id', id),
      resources_shared: await db.all('SELECT room_id, title, url, created_at FROM resources WHERE user_id = ?', id),
    };
    const pdf = await buildDataPdf(data);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="campuslink-my-data.pdf"');
    res.send(pdf);
  }));

  // Permanently deletes the account and everything it owns. Needs the password.
  router.delete('/me', requireAuth, h(async (req, res) => {
    const full = await db.get('SELECT id, password_hash FROM users WHERE id = ?', req.user.id);
    const ok = await bcrypt.compare(String(req.body?.password ?? ''), full.password_hash);
    if (!ok) return bad(res, 'Incorrect password', 403);

    const owned = (await db.all('SELECT id FROM rooms WHERE owner_id = ?', full.id)).map((r) => r.id);
    const joined = (await db.all('SELECT room_id FROM members WHERE user_id = ?', full.id))
      .map((r) => r.room_id)
      .filter((id) => !owned.includes(id));

    await db.run('DELETE FROM users WHERE id = ?', full.id); // cascades to their rooms, messages, notes' author, etc.

    for (const id of owned) io.to(`room:${id}`).emit('room:deleted');
    for (const id of joined) io.to(`room:${id}`).emit('members:changed');
    io.in(`user:${full.id}`).disconnectSockets(true);

    res.clearCookie('token');
    res.json({ ok: true });
  }));

  return router;
};
