import { randomToken } from './util.js';

// 所有建表语句都是幂等的：不需要手动执行 SQL 或访问初始化接口。
const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mailboxes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    prefix TEXT NOT NULL COLLATE NOCASE UNIQUE,
    user_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mailboxes_user ON mailboxes(user_id)`,
  `CREATE TABLE IF NOT EXISTS emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mailbox_id INTEGER NOT NULL,
    to_addr TEXT NOT NULL,
    from_addr TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    text_body TEXT NOT NULL DEFAULT '',
    html_body TEXT NOT NULL DEFAULT '',
    is_read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_emails_mailbox_created ON emails(mailbox_id, created_at DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS qq_bindings (
    user_id INTEGER PRIMARY KEY,
    openid TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS qq_bind_codes (
    code TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_qq_bind_codes_user ON qq_bind_codes(user_id)`,
  `CREATE TABLE IF NOT EXISTS translations (
    email_id INTEGER NOT NULL,
    target_lang TEXT NOT NULL,
    translated_subject TEXT NOT NULL DEFAULT '',
    translated_body TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    PRIMARY KEY (email_id, target_lang)
  )`,
];

let readyPromise = null;

export async function ensureSchema(env) {
  const db = env?.DB;
  if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
    throw new Error('D1 数据库未绑定，请检查 wrangler.toml 中的 [[d1_databases]] 配置');
  }
  if (!readyPromise) {
    readyPromise = initDb(db).catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

async function initDb(db) {
  await db.batch([
    ...SCHEMA_SQL.map((sql) => db.prepare(sql)),
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('registration_open', '1')"),
  ]);

  let row = await db
    .prepare("SELECT value FROM settings WHERE key = 'session_secret'")
    .first();
  if (!row?.value) {
    const secret = randomToken(32);
    await db
      .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('session_secret', ?)")
      .bind(secret)
      .run();
    row = await db
      .prepare("SELECT value FROM settings WHERE key = 'session_secret'")
      .first();
  }
  if (!row?.value) throw new Error('初始化会话密钥失败');
  return row.value;
}

export async function getSessionSecret(env) {
  return ensureSchema(env);
}

export async function getSetting(env, key, fallback = '') {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row?.value ?? fallback;
}

export async function setSetting(env, key, value) {
  await env.DB
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .bind(key, String(value))
    .run();
}
