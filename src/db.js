// PostgreSQL access. In production this is Supabase (or any Postgres) through DATABASE_URL.
// For tests and offline development, an in-process Postgres (PGlite, a dev dependency) is used instead,
// so no database server has to be installed.
//
// The small API below keeps the SQL in the routes short:
//   await db.get(sql, ...params)   one row or undefined
//   await db.all(sql, ...params)   array of rows
//   await db.run(sql, ...params)   { changes, lastInsertRowid }
//   await db.transaction(async (tx) => { ... tx.get / tx.all / tx.run ... })
// Write placeholders as ? (they are turned into $1, $2, ...). INSERTs into tables that have an
// "id" column automatically return it as lastInsertRowid.

const NOW = `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };
const HAS_ID = /^\s*INSERT\s+INTO\s+(users|rooms|messages|resources|reminders|tokens|reports|email_otps)\b/i;

// Wraps a function `exec(text, params) -> { rows, rowCount }` in the API above.
function wrap(exec) {
  const rows = async (sql, params) => (await exec(toPg(sql), params)).rows;
  const api = {
    get: async (sql, ...params) => (await rows(sql, params))[0],
    all: (sql, ...params) => rows(sql, params),
    run: async (sql, ...params) => {
      let text = toPg(sql);
      if (HAS_ID.test(text) && !/\bRETURNING\b/i.test(text)) text += ' RETURNING id';
      const res = await exec(text, params);
      return { changes: res.rowCount, lastInsertRowid: res.rows?.[0]?.id };
    },
  };
  // db.prepare(sql).get(...) style, so call sites stay readable.
  api.prepare = (sql) => ({
    get: (...p) => api.get(sql, ...p),
    all: (...p) => api.all(sql, ...p),
    run: (...p) => api.run(sql, ...p),
  });
  return api;
}

// Each entry upgrades the database by one version. Never edit an old entry: add a new one at the end.
const TABLES = ['users', 'rooms', 'members', 'messages', 'resources', 'notes', 'reminders', 'tokens', 'reports', 'room_blocks', 'email_otps'];
const MIGRATIONS = [
  // version 1: the whole schema
  `
  CREATE TABLE users (
    id                SERIAL PRIMARY KEY,
    name              TEXT NOT NULL,
    email             TEXT NOT NULL UNIQUE,
    phone             TEXT,
    password_hash     TEXT NOT NULL,
    course            TEXT,
    level             TEXT,
    email_verified    INTEGER NOT NULL DEFAULT 0,
    email_verified_at TEXT,
    banned            INTEGER NOT NULL DEFAULT 0,
    token_version     INTEGER NOT NULL DEFAULT 0,
    notify_email      INTEGER NOT NULL DEFAULT 1,
    notify_sms        INTEGER NOT NULL DEFAULT 1,
    consented_at      TEXT,
    created_at        TEXT NOT NULL DEFAULT (${NOW})
  );

  CREATE TABLE rooms (
    id           SERIAL PRIMARY KEY,
    owner_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title        TEXT NOT NULL,
    course_code  TEXT,
    topic        TEXT,
    starts_at    TEXT NOT NULL,
    ends_at      TEXT NOT NULL,
    duration_min INTEGER NOT NULL,
    capacity     INTEGER NOT NULL,
    audio_only   INTEGER NOT NULL DEFAULT 0,
    locked       INTEGER NOT NULL DEFAULT 0,
    jitsi_slug   TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_rooms_ends ON rooms(ends_at);
  CREATE INDEX idx_rooms_starts ON rooms(starts_at);
  CREATE INDEX idx_rooms_owner ON rooms(owner_id);

  CREATE TABLE members (
    room_id   INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TEXT NOT NULL DEFAULT (${NOW}),
    PRIMARY KEY (room_id, user_id)
  );
  CREATE INDEX idx_members_user ON members(user_id);

  CREATE TABLE messages (
    id         SERIAL PRIMARY KEY,
    room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_messages_room ON messages(room_id, id);
  CREATE INDEX idx_messages_user ON messages(user_id);

  CREATE TABLE resources (
    id         SERIAL PRIMARY KEY,
    room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    url        TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_resources_room ON resources(room_id);
  CREATE INDEX idx_resources_user ON resources(user_id);

  CREATE TABLE notes (
    room_id    INTEGER PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
    body       TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (${NOW}),
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE INDEX idx_notes_updated_by ON notes(updated_by);

  CREATE TABLE reminders (
    id         SERIAL PRIMARY KEY,
    room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status     TEXT NOT NULL,              -- sent | failed | skipped
    attempts   INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    sent_at    TEXT,
    UNIQUE (room_id, user_id)
  );
  CREATE INDEX idx_reminders_user ON reminders(user_id);

  CREATE TABLE tokens (
    id         SERIAL PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,               -- reset
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (${NOW}),
    expires_at TEXT NOT NULL,
    used_at    TEXT
  );
  CREATE INDEX idx_tokens_user ON tokens(user_id);

  CREATE TABLE reports (
    id             SERIAL PRIMARY KEY,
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
  CREATE INDEX idx_reports_reporter ON reports(reporter_id);
  CREATE INDEX idx_reports_target ON reports(target_user_id);
  CREATE INDEX idx_reports_resolver ON reports(resolved_by);

  CREATE TABLE room_blocks (
    room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (room_id, user_id)
  );
  CREATE INDEX idx_room_blocks_user ON room_blocks(user_id);

  CREATE TABLE email_otps (
    id         SERIAL PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    otp_hash   TEXT NOT NULL,                 -- HMAC-SHA256, never the code itself
    expires_at TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    used_at    TEXT,
    created_at TEXT NOT NULL DEFAULT (${NOW})
  );
  CREATE INDEX idx_email_otps_user ON email_otps(user_id, id);
  `,
  // version 2: Supabase exposes every table in "public" through its web API. Switching on row level
  // security with no policies blocks that route completely; this server connects as the table owner,
  // which is not affected.
  TABLES.map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`).join('\n'),
];

async function migrate(exec) {
  await exec('SELECT pg_advisory_lock(727274)'); // two servers starting at once must not both migrate
  try {
    await exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)');
    await exec('ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY');
    const done = new Set((await exec('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    for (let v = 1; v <= MIGRATIONS.length; v++) {
      if (done.has(v)) continue;
      await exec('BEGIN');
      try {
        await exec(MIGRATIONS[v - 1]);
        await exec('INSERT INTO schema_migrations (version) VALUES (' + v + ')');
        await exec('COMMIT');
      } catch (err) {
        await exec('ROLLBACK');
        throw err;
      }
    }
  } finally {
    await exec('SELECT pg_advisory_unlock(727274)');
  }
}

// target: a postgres:// URL, "memory://" (tests) or "pglite:<folder>" (offline development).
async function openDb(target) {
  if (/^postgres(ql)?:\/\//.test(target)) {
    const { Pool, types } = require('pg');
    types.setTypeParser(20, (v) => parseInt(v, 10)); // COUNT(*) and friends come back as numbers
    const pool = new Pool({
      connectionString: target,
      ssl: /localhost|127\.0\.0\.1/.test(target) ? false : { rejectUnauthorized: false },
      max: Number(process.env.DB_POOL_MAX) || 8,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    });
    pool.on('error', (err) => console.error('database connection error:', err.message));

    // Migrations need one connection for the whole run (the advisory lock belongs to it).
    const client = await pool.connect();
    try { await migrate((text) => client.query(text)); } finally { client.release(); }

    const db = wrap((text, params) => pool.query(text, params));
    db.transaction = async (fn) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn(wrap((text, params) => c.query(text, params)));
        await c.query('COMMIT');
        return out;
      } catch (err) {
        try { await c.query('ROLLBACK'); } catch { /* connection already gone */ }
        throw err;
      } finally {
        c.release();
      }
    };
    db.close = () => pool.end();
    return db;
  }

  const { PGlite } = require('@electric-sql/pglite'); // dev dependency: tests and offline development
  const dir = target.replace(/^pglite:/, '');
  const lite = new PGlite(target === 'memory://' ? undefined : dir, { parsers: { 20: (v) => parseInt(v, 10) } });
  await lite.waitReady;
  await migrate(async (text) => {
    const res = await lite.exec(text);
    const last = res[res.length - 1];
    return { rows: last ? last.rows : [], rowCount: last ? last.affectedRows : 0 };
  });
  const run = (q) => (text, params) => q.query(text, params).then((r) => ({ rows: r.rows, rowCount: r.affectedRows }));
  const db = wrap(run(lite));
  db.transaction = (fn) => lite.transaction((tx) => fn(wrap(run(tx))));
  db.close = () => lite.close();
  return db;
}

module.exports = { openDb };
