// Usage: npm run backup   (uses DB_PATH and BACKUP_DIR from the environment)
const path = require('path');
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* no .env */ }
const { openDb } = require('../src/db');
const { backupDb } = require('../src/backup');

const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'campuslink.db');
const dir = process.env.BACKUP_DIR || path.join(path.dirname(dbPath), 'backups');
const db = openDb(dbPath);
console.log('Backup written to', backupDb(db, dir, Number(process.env.BACKUP_KEEP) || 14));
db.close();
