require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const API_KEY = process.env.JUICEPOS_API_KEY || '';
const DB_PATH = path.resolve(process.env.DB_PATH || './data/juicepos-server.db');

if (API_KEY.length < 32) {
  console.error('Set JUICEPOS_API_KEY to a random secret of at least 32 characters.');
  process.exit(1);
}
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

const app = express();
app.disable('x-powered-by');
app.use(helmet());
const origins = (process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
app.use(cors({
  origin(origin, cb) {
    if (!origin || origins.includes('*') || origins.includes(origin)) return cb(null, true);
    return cb(new Error('Origin is not allowed by CORS'));
  }
}));
app.use(express.json({ limit: '10mb', strict: true }));
app.use('/api/', rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

const now = () => new Date().toISOString();
const fail = (res, status, error, extra = {}) => res.status(status).json({ ok: false, error, ...extra });
function requireKey(req, res, next) {
  const supplied = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(API_KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return fail(res, 401, 'unauthorized');
  next();
}
const state = () => db.prepare('SELECT snapshot_json, revision, updated_at FROM app_state WHERE id=1').get() || null;
const log = db.prepare('INSERT INTO sync_log(device_id, action, revision, created_at) VALUES(?,?,?,?)');

app.get('/health', (_req, res) => res.json({ ok: true, service: 'JuicePOS API', time: now() }));
app.get('/api/v1/ping', requireKey, (_req, res) => res.json({ ok: true, service: 'JuicePOS API', database: 'sqlite' }));

app.get('/api/v1/snapshot', requireKey, (req, res) => {
  const row = state();
  if (!row) return res.json({ ok: true, exists: false, revision: 0, snapshot: null });
  log.run(String(req.get('x-device-id') || 'unknown').slice(0, 100), 'download', row.revision, now());
  res.json({ ok: true, exists: true, revision: row.revision, updatedAt: row.updated_at, snapshot: JSON.parse(row.snapshot_json) });
});

app.put('/api/v1/snapshot', requireKey, (req, res) => {
  const { snapshot, expectedRevision, deviceId } = req.body || {};
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return fail(res, 400, 'snapshot_must_be_an_object');
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) return fail(res, 400, 'expectedRevision_must_be_a_nonnegative_integer');
  const json = JSON.stringify(snapshot);
  if (Buffer.byteLength(json, 'utf8') > 8 * 1024 * 1024) return fail(res, 413, 'snapshot_too_large');
  const id = String(deviceId || req.get('x-device-id') || 'unknown').slice(0, 100);
  const timestamp = now();

  const result = db.transaction(() => {
    const current = state();
    const revision = current ? current.revision : 0;
    if (revision !== expectedRevision) return { conflict: true, revision };
    if (current) {
      db.prepare('INSERT INTO backups(snapshot_json, reason, revision, created_at) VALUES(?,?,?,?)')
        .run(current.snapshot_json, 'before-sync-write', current.revision, timestamp);
    }
    const next = revision + 1;
    db.prepare(`INSERT INTO app_state(id, snapshot_json, revision, updated_at) VALUES(1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json, revision=excluded.revision, updated_at=excluded.updated_at`)
      .run(json, next, timestamp);
    log.run(id, 'upload', next, timestamp);
    return { conflict: false, revision: next };
  })();

  if (result.conflict) return fail(res, 409, 'revision_conflict', { currentRevision: result.revision });
  res.json({ ok: true, revision: result.revision, updatedAt: timestamp });
});

app.post('/api/v1/backups', requireKey, (req, res) => {
  const row = state();
  if (!row) return fail(res, 404, 'no_snapshot_to_backup');
  const reason = String((req.body || {}).reason || 'manual-backup').slice(0, 120);
  const info = db.prepare('INSERT INTO backups(snapshot_json, reason, revision, created_at) VALUES(?,?,?,?)')
    .run(row.snapshot_json, reason, row.revision, now());
  res.status(201).json({ ok: true, backupId: Number(info.lastInsertRowid), revision: row.revision });
});

app.get('/api/v1/backups', requireKey, (_req, res) => {
  const rows = db.prepare('SELECT id, reason, revision, created_at AS createdAt FROM backups ORDER BY id DESC LIMIT 50').all();
  res.json({ ok: true, backups: rows });
});

app.use((err, _req, res, _next) => {
  if (err && err.message === 'Origin is not allowed by CORS') return fail(res, 403, 'origin_not_allowed');
  console.error(err);
  fail(res, 500, 'internal_server_error');
});

const server = app.listen(PORT, HOST, () => {
  console.log(`JuicePOS API listening on http://${HOST}:${PORT}`);
  console.log(`SQLite database: ${DB_PATH}`);
});
function shutdown() {
  server.close(() => { db.close(); process.exit(0); });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);