// Consistent database backups using SQLite's VACUUM INTO (safe while the app runs).
// Backups on the same disk protect against mistakes, not disk loss: copy the
// backup folder somewhere else regularly (see DEPLOY.md).
const fs = require('fs');
const path = require('path');

function backupDb(db, dir, keep = 14) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `campuslink-${stamp}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);

  const old = fs
    .readdirSync(dir)
    .filter((f) => /^(campuslink|studysync)-.*\.db$/.test(f))
    .sort()
    .slice(0, -keep);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return file;
}

function startBackupScheduler(db, dir, everyHours = 24, keep = 14) {
  const run = () => {
    try {
      const file = backupDb(db, dir, keep);
      console.log(`[backup] wrote ${file}`);
    } catch (err) {
      console.error('[backup] failed:', err.message);
    }
  };
  const timer = setInterval(run, everyHours * 3600 * 1000);
  timer.unref();
  return timer;
}

module.exports = { backupDb, startBackupScheduler };
