const path = require('path');
const fs = require('fs');

// Load .env if present (Node 20.12+). Silently skipped otherwise.
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* no .env file */ }

const { openDb } = require('./db');
const { createApp } = require('./app');
const { createNotifier } = require('./notifier');
const { createMailer } = require('./mailer');
const { startReminderScheduler } = require('./reminders');
const { startBackupScheduler } = require('./backup');

const env = process.env;
const isProduction = env.NODE_ENV === 'production';
const PORT = Number(env.PORT) || 3000;
const BASE_URL = (env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const DB_PATH = env.DB_PATH || path.join(__dirname, '..', 'data', 'campuslink.db');
const list = (v) => (v || '').split(',').map((x) => x.trim()).filter(Boolean);

let jwtSecret = env.JWT_SECRET;
if (!jwtSecret) {
  if (isProduction) {
    console.error('JWT_SECRET must be set in production.');
    process.exit(1);
  }
  jwtSecret = 'dev-only-secret-change-me';
  console.warn('JWT_SECRET not set: using an insecure development secret.');
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = openDb(DB_PATH);
const notifier = createNotifier(env);
const mailer = createMailer(env);

if (isProduction) {
  if (mailer.provider === 'console')
    console.warn('WARNING: SMTP_HOST is not set. Verification and reset emails will NOT reach students.');
  if (!/^https:\/\//.test(BASE_URL))
    console.warn('WARNING: BASE_URL should be your public https:// address, or email links will be wrong.');
  if (!list(env.ADMIN_EMAILS).length)
    console.warn('WARNING: ADMIN_EMAILS is empty, so nobody can use the admin page.');
}

const { server, io } = createApp({
  db,
  jwtSecret,
  mailer,
  baseUrl: BASE_URL,
  jitsiDomain: env.JITSI_DOMAIN || 'meet.jit.si',
  adminEmails: list(env.ADMIN_EMAILS),
  allowedEmailDomains: list(env.ALLOWED_EMAIL_DOMAINS),
  isProduction,
  // Behind a hosting proxy the real visitor IP is in a header. Set TRUST_PROXY=1 there.
  frontendOrigins: list(env.FRONTEND_ORIGINS).map((o) => o.replace(/\/$/, '')),
  trustProxy: env.TRUST_PROXY ? Number(env.TRUST_PROXY) || env.TRUST_PROXY : isProduction ? 1 : false,
  logRequests: true,
});

const reminderTimer = startReminderScheduler({ db, notifier, mailer, baseUrl: BASE_URL });

const backupDir = env.BACKUP_DIR || path.join(path.dirname(DB_PATH), 'backups');
const backupHours = Number(env.BACKUP_EVERY_HOURS ?? (isProduction ? 24 : 0));
const backupTimer =
  backupHours > 0 ? startBackupScheduler(db, backupDir, backupHours, Number(env.BACKUP_KEEP) || 14) : null;

server.listen(PORT, () => {
  console.log(
    `CampusLink running at ${BASE_URL} (port ${PORT}) | SMS: ${notifier.provider} | email: ${mailer.provider} | ` +
      `backups: ${backupTimer ? `every ${backupHours}h` : 'off'}`
  );
});

// Shut down cleanly when the host restarts or redeploys us, so the database is closed properly.
function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  clearInterval(reminderTimer);
  if (backupTimer) clearInterval(backupTimer);
  io.close();
  server.close(() => {
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
