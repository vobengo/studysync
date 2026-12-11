// Uses Node's built-in SQLite (no native packages to compile). Node 22.13+.
const { DatabaseSync } = require('node:sqlite');

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  phone         TEXT,
  password_hash TEXT NOT NULL,
  course        TEXT,
  level         TEXT,
  created_at    TEXT NOT NULL DEFAULT (${NOW})
);

CREATE TABLE IF NOT EXISTS rooms (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  course_code  TEXT,
  topic        TEXT,
  starts_at    TEXT NOT NULL,
  ends_at      TEXT NOT NULL,
  duration_min INTEGER NOT NULL,
  capacity     INTEGER NOT NULL,
  audio_only   INTEGER NOT NULL DEFAULT 0,
  jitsi_slug   TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (${NOW})
);
CREATE INDEX IF NOT EXISTS idx_rooms_ends ON rooms(ends_at);
CREATE INDEX IF NOT EXISTS idx_rooms_starts ON rooms(starts_at);

CREATE TABLE IF NOT EXISTS members (
  room_id   INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL DEFAULT (${NOW}),
  PRIMARY KEY (room_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (${NOW})
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);

CREATE TABLE IF NOT EXISTS resources (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  url        TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (${NOW})
);
CREATE INDEX IF NOT EXISTS idx_resources_room ON resources(room_id);

CREATE TABLE IF NOT EXISTS notes (
  room_id    INTEGER PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  body       TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (${NOW}),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS reminders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,              -- sent | failed | skipped
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  sent_at    TEXT,
  UNIQUE (room_id, user_id)
);
`;


// Each entry upgrades the database by one version. Never edit an old entry:
// add a new one at the end. SCHEMA above is version 1.
const MIGRATIONS = [
  // version 2: accounts, moderation and room controls
  `
  ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN banned        INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN notify_email  INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE users ADD COLUMN notify_sms    INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE users ADD COLUMN consented_at  TEXT;
  ALTER TABLE rooms ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE tokens (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,               -- verify | reset
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (${NOW}),
    expires_at TEXT NOT NULL,
    used_at    TEXT
  );

  CREATE TABLE reports (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    reporter_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind           TEXT NOT NULL,           -- message | room
    ref_id         INTEGER NOT NULL,
    room_id        INTEGER,
    target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    snapshot       TEXT NOT NULL,
    reason         TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'open',   -- open | resolved
    resolution     TEXT,
    resolved_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    resolved_at    TEXT,
    created_at     TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_reports_status ON reports(status, id);

  CREATE TABLE room_blocks (
    room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (room_id, user_id)
  );
  `,
  // version 3: email OTP verification. users.email_verified (added in v2) is the
  // "is_email_verified" flag; this adds when it happened and the OTP table.
  `
  ALTER TABLE users ADD COLUMN email_verified_at TEXT;
  UPDATE users SET email_verified_at = created_at WHERE email_verified = 1;

  CREATE TABLE email_otps (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    otp_hash   TEXT NOT NULL,                 -- HMAC-SHA256, never the code itself
    expires_at TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    used_at    TEXT,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_email_otps_user ON email_otps(user_id, id);
  `,
];

function migrate(db) {
  // Databases created before versioning have user_version 0 but the v1 schema.
  const current = Math.max(1, db.prepare('PRAGMA user_version').get().user_version);
  for (let v = current; v < 1 + MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v - 1]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

function openDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  migrate(db);

  // db.transaction(fn) returns a function that runs fn atomically.
  db.transaction = (fn) => (...args) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(...args);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  return db;
}

module.exports = { openDb };
