const express = require('express');

module.exports = (ctx) => {
  const { db, io, h, bad, str, adminSet, requireAuth, requireAdmin } = ctx;
  const router = express.Router();
  router.use(requireAuth, requireAdmin);

  const isAdminRow = (u) => !!u.email_verified && adminSet.has(u.email);

  async function setBanned(userId, banned, actor) {
    const target = await db.get('SELECT id, email, email_verified FROM users WHERE id = ?', userId);
    if (!target) return { status: 404, error: 'User not found' };
    if (target.id === actor.id) return { status: 400, error: 'You cannot ban yourself' };
    if (isAdminRow(target)) return { status: 403, error: 'Admins cannot be banned' };
    await db.run('UPDATE users SET banned = ? WHERE id = ?', banned ? 1 : 0, userId);
    if (banned) io.in(`user:${userId}`).disconnectSockets(true);
    console.log(`[admin] ${actor.email} ${banned ? 'banned' : 'unbanned'} user ${userId}`);
    return { ok: true };
  }

  router.get('/stats', h(async (req, res) => {
    const now = new Date().toISOString();
    const one = async (sql, ...args) => (await db.get(sql, ...args)).n;
    res.json({
      users: await one('SELECT COUNT(*) AS n FROM users'),
      verified_users: await one('SELECT COUNT(*) AS n FROM users WHERE email_verified = 1'),
      banned_users: await one('SELECT COUNT(*) AS n FROM users WHERE banned = 1'),
      active_rooms: await one('SELECT COUNT(*) AS n FROM rooms WHERE ends_at > ?', now),
      messages_total: await one('SELECT COUNT(*) AS n FROM messages'),
      open_reports: await one("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'"),
    });
  }));

  router.get('/reports', h(async (req, res) => {
    const status = req.query.status === 'resolved' ? 'resolved' : 'open';
    const reports = await db.all(
        `SELECT r.id, r.kind, r.ref_id, r.room_id, r.snapshot, r.reason, r.status, r.resolution, r.created_at,
                r.target_user_id, t.name AS target_name, t.banned AS target_banned,
                p.name AS reporter_name
           FROM reports r
           LEFT JOIN users t ON t.id = r.target_user_id
           LEFT JOIN users p ON p.id = r.reporter_id
          WHERE r.status = ? ORDER BY r.id DESC LIMIT 100`,
      status);
    res.json({ reports });
  }));

  router.post('/reports/:id/resolve', h(async (req, res) => {
    const id = Number(req.params.id);
    const report = Number.isInteger(id) ? await db.get('SELECT * FROM reports WHERE id = ?', id) : null;
    if (!report) return bad(res, 'Report not found', 404);
    if (report.status !== 'open') return bad(res, 'This report is already resolved', 409);

    const action = req.body?.action;
    if (!['dismiss', 'remove_content', 'ban_user'].includes(action)) return bad(res, 'Choose an action');

    if (action === 'ban_user') {
      if (!report.target_user_id) return bad(res, 'The reported user no longer exists');
      const out = await setBanned(report.target_user_id, true, req.user);
      if (out.error) return bad(res, out.error, out.status);
    }
    if (action === 'remove_content') {
      if (report.kind === 'message') {
        await db.run('DELETE FROM messages WHERE id = ?', report.ref_id);
        if (report.room_id) io.to(`room:${report.room_id}`).emit('chat:removed', { id: report.ref_id });
      } else {
        await db.run('DELETE FROM rooms WHERE id = ?', report.ref_id);
        io.to(`room:${report.ref_id}`).emit('room:deleted');
      }
    }

    await db.run("UPDATE reports SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? WHERE id = ?",
      action, req.user.id, new Date().toISOString(), id);
    console.log(`[admin] ${req.user.email} resolved report ${id}: ${action}`);
    res.json({ ok: true });
  }));

  router.get('/users', h(async (req, res) => {
    const q = str(req.query.q, 60);
    const like = q ? `%${q}%` : null;
    const users = await db.all(
        `SELECT id, name, email, course, level, email_verified, banned, created_at
           FROM users WHERE (?::text IS NULL OR name ILIKE ? OR email ILIKE ?)
          ORDER BY id DESC LIMIT 50`,
      like, like, like);
    res.json({ users: users.map((u) => ({ ...u, email_verified: !!u.email_verified, banned: !!u.banned })) });
  }));

  router.post('/users/:id/ban', h(async (req, res) => {
    const out = await setBanned(Number(req.params.id), !!req.body?.banned, req.user);
    if (out.error) return bad(res, out.error, out.status);
    res.json({ ok: true });
  }));

  return router;
};
