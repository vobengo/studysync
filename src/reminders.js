// Sends a reminder to every member of a room that starts within `leadMinutes`,
// by email and/or SMS depending on what the person has switched on. Each
// (room, user) pair is recorded once in the `reminders` table so nobody is
// messaged twice; if every channel fails the send is retried up to 3 times.

async function sendDueReminders({
  db,
  notifier,
  mailer,
  now = new Date(),
  leadMinutes = 15,
  baseUrl = '',
}) {
  const from = now.toISOString();
  const to = new Date(now.getTime() + leadMinutes * 60000).toISOString();

  const due = await db.all(
      `SELECT r.id AS room_id, r.title, r.starts_at,
              u.id AS user_id, u.name, u.email, u.email_verified, u.phone,
              u.notify_email, u.notify_sms, rem.attempts AS attempts
         FROM rooms r
         JOIN members m ON m.room_id = r.id
         JOIN users u ON u.id = m.user_id
         LEFT JOIN reminders rem ON rem.room_id = r.id AND rem.user_id = u.id
        WHERE r.starts_at > ? AND r.starts_at <= ?
          AND u.banned = 0
          AND (rem.id IS NULL OR (rem.status = 'failed' AND rem.attempts < 3))`,
    from, to);

  const recordSql =
    `INSERT INTO reminders (room_id, user_id, status, attempts, last_error, sent_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (room_id, user_id) DO UPDATE SET
       status = excluded.status, attempts = excluded.attempts,
       last_error = excluded.last_error, sent_at = excluded.sent_at`;
  const record = { run: (...args) => db.run(recordSql, ...args) };

  const result = { sent: 0, failed: 0, skipped: 0 };

  for (const d of due) {
    const attempts = (d.attempts || 0) + 1;

    const channels = [];
    if (notifier && d.phone && d.notify_sms) channels.push('sms');
    if (mailer && d.email_verified && d.notify_email) channels.push('email');

    if (!channels.length) {
      await record.run(d.room_id, d.user_id, 'skipped', attempts, 'no reminder channel', null);
      result.skipped++;
      continue;
    }

    const mins = Math.max(1, Math.round((new Date(d.starts_at) - now) / 60000));
    let delivered = 0;
    let lastError = null;

    for (const channel of channels) {
      try {
        if (channel === 'sms') {
          await notifier.send({
            to: d.phone,
            message: `CampusLink: "${d.title}" starts in about ${mins} min.` + (baseUrl ? ` Join: ${baseUrl}` : ''),
          });
        } else {
          await mailer.send({
            to: d.email,
            subject: `Starting soon: ${d.title}`,
            text:
              `Hi ${d.name},\n\n"${d.title}" starts in about ${mins} minutes.\n` +
              (baseUrl ? `Open CampusLink: ${baseUrl}\n` : '') +
              `\nYou can turn these reminders off in Settings.\n`,
          });
        }
        delivered++;
      } catch (err) {
        lastError = err;
      }
    }

    if (delivered > 0) {
      await record.run(d.room_id, d.user_id, 'sent', attempts, null, new Date().toISOString());
      result.sent++;
    } else {
      await record.run(d.room_id, d.user_id, 'failed', attempts, String(lastError.message).slice(0, 200), null);
      result.failed++;
    }
  }

  return result;
}

function startReminderScheduler(opts, everyMs = 60000) {
  const timer = setInterval(() => {
    sendDueReminders(opts).catch((e) => console.error('reminder run failed:', e.message));
  }, everyMs);
  timer.unref();
  return timer;
}

module.exports = { sendDueReminders, startReminderScheduler };
