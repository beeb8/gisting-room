'use strict';
// Gist Room: a small chat server. Needs Node 18 or newer and one package: "pg".
// Run:  node server.js
// Environment variables:
//   DATABASE_URL  (required) your Neon Postgres connection string
//   ROOM_CODE     (optional) if set, people must enter this code when they sign up
//   PORT          (optional) port to listen on (default 3000)
//   MAX_VIDEO_MB  (optional) biggest video allowed, in MB (default 15)
//   MEDIA_BUDGET_MB (optional) total space for photos, voice notes and videos, in MB (default 250).
//                 When it is full, the oldest photos / videos are removed to make room.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { Pool, types } = require('pg');

const scrypt = promisify(crypto.scrypt);

const PORT = Number(process.env.PORT) || 3000;
const ROOM_CODE = process.env.ROOM_CODE || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const COOKIE_INSECURE = process.env.COOKIE_INSECURE === '1'; // only for testing over plain http
const PAGE_FILE = path.join(__dirname, 'public', 'index.html');

const MAX_KEEP = 500;
const MAX_TEXT = 1000;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const COOKIE_NAME = 'gist_session';
const RATE_LIMIT = 20;          // text messages per user per minute
const UPLOAD_LIMIT = 10;        // photos / voice notes per user per minute
const AUTH_MAX = 10;            // sign-up / failed log-in attempts per IP ...
const AUTH_WINDOW = 15 * 60 * 1000; // ... per 15 minutes
const USER_FAIL_MAX = 20;       // failed log-ins per username per 15 minutes (backstop if IPs are faked)
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_VOICE_BYTES = 3 * 1024 * 1024;
const MAX_VIDEO_MB = Number(process.env.MAX_VIDEO_MB) > 0 ? Number(process.env.MAX_VIDEO_MB) : 15;
const MAX_VIDEO_BYTES = Math.round(MAX_VIDEO_MB * 1024 * 1024);
const MEDIA_BUDGET = Math.round((Number(process.env.MEDIA_BUDGET_MB) > 0 ? Number(process.env.MEDIA_BUDGET_MB) : 250) * 1024 * 1024);
const MAX_UPLOAD_BYTES = Math.max(MAX_IMAGE_BYTES, MAX_VOICE_BYTES, MAX_VIDEO_BYTES);
const RANGE_CHUNK = 2 * 1024 * 1024; // videos are sent to the player in pieces of at most this size
const MAX_VOICE_SECONDS = 120;
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏']; // the reactions people can use

if (!DATABASE_URL) {
  console.error('DATABASE_URL is not set. Add your Neon connection string as an environment variable and restart.');
  process.exit(1);
}

// ---------- Database ----------
types.setTypeParser(20, (v) => Number(v)); // pg returns BIGINT as text; we want numbers

const poolConfig = {
  connectionString: DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30000,       // let go of idle connections before Neon closes them
  connectionTimeoutMillis: 10000, // Neon can take a few seconds to wake up
  keepAlive: true,
};
if (!/sslmode=/.test(DATABASE_URL) && !/@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL)) {
  poolConfig.ssl = { rejectUnauthorized: true };
}
const pool = new Pool(poolConfig);
pool.on('error', (err) => console.error('Idle database connection error:', err.code || err.message));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Errors that mean "the query itself is wrong or was refused" are not retried.
function retryable(err) {
  if (!err || err instanceof TypeError) return false;
  const c = err.code;
  if (typeof c === 'string' && /^[0-9A-Z]{5}$/.test(c) && !/^(08|53|57|58)/.test(c)) return false;
  return true;
}

// Runs a query; if the database was asleep or the connection dropped, waits a second and tries once more.
async function q(text, params) {
  try {
    return await pool.query(text, params);
  } catch (err) {
    if (!retryable(err)) throw err;
    console.error('Database query failed, retrying once:', err.code || err.message);
    await sleep(1000);
    return pool.query(text, params);
  }
}

// Runs several queries as one all-or-nothing step.
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn((text, params) => client.query(text, params));
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
     id BIGSERIAL PRIMARY KEY,
     username TEXT NOT NULL,
     username_lower TEXT NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     created_at BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     token_hash TEXT PRIMARY KEY,
     user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     created_at BIGINT NOT NULL,
     expires_at BIGINT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id)`,
  `CREATE TABLE IF NOT EXISTS messages (
     seq BIGSERIAL PRIMARY KEY,
     id TEXT NOT NULL UNIQUE,
     user_id BIGINT NOT NULL,
     name TEXT NOT NULL,
     text TEXT NOT NULL DEFAULT '',
     created_at BIGINT NOT NULL,
     deleted SMALLINT NOT NULL DEFAULT 0,
     reply_id TEXT,
     reply_name TEXT,
     reply_text TEXT,
     reply_deleted SMALLINT NOT NULL DEFAULT 0,
     media_kind TEXT,
     media_file TEXT,
     media_w INTEGER,
     media_h INTEGER,
     media_dur INTEGER,
     media_size INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS reactions (
     message_id TEXT NOT NULL,
     user_id BIGINT NOT NULL,
     emoji TEXT NOT NULL,
     created_at BIGINT NOT NULL,
     PRIMARY KEY (message_id, user_id, emoji)
   )`,
  `CREATE INDEX IF NOT EXISTS reactions_user_idx ON reactions (user_id)`,
  `CREATE TABLE IF NOT EXISTS media (
     file TEXT PRIMARY KEY,
     data BYTEA NOT NULL,
     size INTEGER NOT NULL,
     created_at BIGINT NOT NULL
   )`,
];

let dbReady = false;
let DUMMY_HASH = '';

async function initDb() {
  for (let attempt = 1; ; attempt++) {
    try {
      for (const sql of SCHEMA) await q(sql);
      DUMMY_HASH = await hashPassword(crypto.randomBytes(12).toString('hex'));
      await cleanup();
      dbReady = true;
      console.log('Database ready.');
      return;
    } catch (err) {
      console.error('Database not ready (attempt ' + attempt + '):', err.code || err.message);
      if (attempt >= 8) { console.error('Giving up. Check DATABASE_URL.'); process.exit(1); }
      await sleep(3000);
    }
  }
}

async function cleanup() {
  await q('DELETE FROM sessions WHERE expires_at < $1', [Date.now()]);
  await q('DELETE FROM media WHERE created_at < $1 AND file NOT IN (SELECT media_file FROM messages WHERE media_file IS NOT NULL)', [Date.now() - 10 * 60 * 1000]);
}
setInterval(() => { if (dbReady) cleanup().catch((e) => console.error('Cleanup failed:', e.code || e.message)); }, 60 * 60 * 1000).unref();

// ---------- Passwords ----------
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 256 * SCRYPT.N * SCRYPT.r });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  if (!(N >= 2 && N <= 1048576) || !(r >= 1 && r <= 32) || !(p >= 1 && p <= 16)) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  const got = await scrypt(password, salt, expected.length, { N, r, p, maxmem: 256 * N * r });
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// ---------- Sessions ----------
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function getCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function cookieHeader(token, maxAgeSeconds) {
  return COOKIE_NAME + '=' + token + '; HttpOnly; ' + (COOKIE_INSECURE ? '' : 'Secure; ') + 'SameSite=Lax; Path=/; Max-Age=' + maxAgeSeconds;
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  // Only a hash of the token is stored, so a leaked database does not leak working logins.
  await q('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)', [sha(token), userId, now, now + SESSION_MS]);
  return token;
}

const sessionCache = new Map(); // short-lived memory of valid sessions, so every image doesn't hit the database
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessionCache) if (v.until <= now) sessionCache.delete(k);
}, 60000).unref();

// Returns { user: {id, username}, hash } for a valid login cookie, otherwise null.
async function authUser(req) {
  const token = getCookie(req, COOKIE_NAME);
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const hash = sha(token);
  const now = Date.now();
  const cached = sessionCache.get(hash);
  if (cached && cached.until > now) return { user: cached.user, hash };
  const r = await q('SELECT u.id, u.username, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1', [hash]);
  const row = r.rows[0];
  if (!row || row.expires_at <= now) { sessionCache.delete(hash); return null; }
  const user = { id: row.id, username: row.username };
  sessionCache.set(hash, { user, until: now + 60000 });
  return { user, hash };
}

// ---------- Rate limits ----------
const hits = new Map();
function countHits(key, windowMs) {
  const list = hits.get(key);
  if (!list) return 0;
  const now = Date.now();
  const fresh = list.filter((t) => now - t < windowMs);
  if (fresh.length) hits.set(key, fresh); else hits.delete(key);
  return fresh.length;
}
function addHit(key) {
  const list = hits.get(key) || [];
  list.push(Date.now());
  hits.set(key, list);
}
function limited(key, max, windowMs) {
  if (countHits(key, windowMs) >= max) return true;
  addHit(key);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [key, list] of hits) {
    if (!list.length || now - list[list.length - 1] > AUTH_WINDOW) hits.delete(key);
  }
}, 60000).unref();

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// ---------- Small helpers ----------
function clean(s, max) {
  return String(s || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function json(res, status, body, extraHeaders) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, extraHeaders || {}));
  res.end(JSON.stringify(body));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  try {
    const data = JSON.parse((await readBody(req, limit)).toString('utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch (e) { return null; }
}

function header(req, name, max) {
  let v = String(req.headers[name] || '');
  try { v = decodeURIComponent(v); } catch (e) { v = ''; }
  return clean(v, max);
}

function intIn(v, min, max) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : 0;
}

function codeOk(code) {
  if (!ROOM_CODE) return true;
  const a = crypto.createHash('sha256').update(String(code || '')).digest();
  const b = crypto.createHash('sha256').update(ROOM_CODE).digest();
  return crypto.timingSafeEqual(a, b);
}

// Blocks other websites from making a logged-in browser post here.
function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
}

// ---------- Media (photos, voice notes and videos live in the database) ----------
const MEDIA_RE = /^[0-9a-f-]{36}\.(jpg|png|gif|webp|webm|ogg|m4a|wav|mp4|vwebm)$/;
const MIME_BY_EXT = {
  jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4', wav: 'audio/wav',
  mp4: 'video/mp4', vwebm: 'video/webm',
};

// Decide what a file really is from its first bytes. The browser's claim is never trusted,
// and only these formats are allowed (no SVG or HTML, which could carry scripts).
// MP4 and WebM can hold either sound or video, so the browser says which one it is sending;
// that only decides how the file is played back, and a wrong claim can't do any harm.
function sniff(b, wantVideo) {
  if (b.length < 12) return null;
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return { kind: 'image', ext: 'jpg' };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return { kind: 'image', ext: 'png' };
  const h4 = b.toString('latin1', 0, 4);
  if (h4 === 'GIF8') return { kind: 'image', ext: 'gif' };
  if (h4 === 'RIFF') {
    const t = b.toString('latin1', 8, 12);
    if (t === 'WEBP') return { kind: 'image', ext: 'webp' };
    if (t === 'WAVE') return { kind: 'voice', ext: 'wav' };
  }
  if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return wantVideo ? { kind: 'video', ext: 'vwebm' } : { kind: 'voice', ext: 'webm' };
  if (h4 === 'OggS') return { kind: 'voice', ext: 'ogg' };
  if (b.toString('latin1', 4, 8) === 'ftyp') return wantVideo ? { kind: 'video', ext: 'mp4' } : { kind: 'voice', ext: 'm4a' };
  return null;
}

async function serveMedia(req, res, file) {
  const auth = await authUser(req);
  if (!auth) return json(res, 401, { error: 'login_required' });
  if (!MEDIA_RE.test(file)) { res.writeHead(404); return res.end('Not found'); }
  const meta = await q('SELECT size FROM media WHERE file = $1', [file]);
  if (!meta.rows.length) { res.writeHead(404); return res.end('Not found'); }
  const size = Number(meta.rows[0].size);
  const type = MIME_BY_EXT[path.extname(file).slice(1)];
  let start = 0, end = size - 1, status = 200;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') { start = Math.max(0, size - Number(m[2])); }
      else { start = Number(m[1]); if (m[2] !== '') end = Math.min(end, Number(m[2])); }
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size });
        return res.end();
      }
      status = 206;
      // Never load more than one piece from the database at a time; the player asks for the next piece.
      if (end - start + 1 > RANGE_CHUNK) end = start + RANGE_CHUNK - 1;
    }
  }
  const whole = start === 0 && end === size - 1;
  const r = whole
    ? await q('SELECT data FROM media WHERE file = $1', [file])
    : await q('SELECT substr(data, $2, $3) AS data FROM media WHERE file = $1', [file, start + 1, end - start + 1]);
  const raw = r.rows[0] && r.rows[0].data;
  const buf = raw ? (Buffer.isBuffer(raw) ? raw : Buffer.from(raw)) : null;
  if (!buf || buf.length !== end - start + 1) { res.writeHead(404); return res.end('Not found'); } // removed while we were reading
  const headers = {
    'Content-Type': type,
    'Content-Length': buf.length,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=31536000, immutable',
  };
  if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  res.writeHead(status, headers);
  res.end(buf);
}

// ---------- Messages ----------
function rowToMsg(r) {
  const m = { id: r.id, uid: r.user_id, name: r.name, ts: r.created_at };
  if (r.deleted) { m.deleted = true; return m; }
  m.text = r.text || '';
  if (r.reply_id) {
    m.reply = { id: r.reply_id, name: r.reply_name || '', text: r.reply_text || '' };
    if (r.reply_deleted) m.reply.deleted = true;
  }
  if (r.media_file) {
    m.media = { kind: r.media_kind, file: r.media_file, size: r.media_size || 0 };
    if (r.media_kind === 'image' || r.media_kind === 'video') { m.media.w = r.media_w || 0; m.media.h = r.media_h || 0; }
    if (r.media_kind === 'voice' || r.media_kind === 'video') m.media.dur = r.media_dur || 0;
  }
  return m;
}

// Reactions are sent as { "👍": [[userId, name], ...], ... }
function addReaction(map, row) {
  (map[row.emoji] = map[row.emoji] || []).push([row.user_id, row.username]);
}

async function getReactions(messageId) {
  const r = await q('SELECT r.emoji, r.user_id, u.username FROM reactions r JOIN users u ON u.id = r.user_id WHERE r.message_id = $1 ORDER BY r.created_at, r.emoji', [messageId]);
  const map = {};
  r.rows.forEach((x) => addReaction(map, x));
  return map;
}

async function getHistory() {
  const r = await q('SELECT * FROM messages ORDER BY seq DESC LIMIT $1', [MAX_KEEP]);
  const msgs = r.rows.reverse().map(rowToMsg);
  const rr = await q('SELECT r.message_id, r.emoji, r.user_id, u.username FROM reactions r JOIN users u ON u.id = r.user_id ORDER BY r.created_at, r.emoji');
  const byMsg = new Map();
  for (const x of rr.rows) {
    if (!byMsg.has(x.message_id)) byMsg.set(x.message_id, {});
    addReaction(byMsg.get(x.message_id), x);
  }
  for (const m of msgs) if (!m.deleted && byMsg.has(m.id)) m.reactions = byMsg.get(m.id);
  return msgs;
}

// Builds the small quoted preview that goes with a reply. Deleted messages can't be replied to.
async function replyFor(replyId) {
  if (!replyId) return null;
  const r = await q('SELECT id, name, text, deleted, media_kind FROM messages WHERE id = $1', [replyId]);
  const o = r.rows[0];
  if (!o || o.deleted) return null;
  const label = o.text || (o.media_kind ? (o.media_kind === 'image' ? 'Photo' : o.media_kind === 'video' ? 'Video' : 'Voice note') : '');
  return { id: o.id, name: o.name, text: label.slice(0, 140) };
}

async function addMessage(msg) {
  const md = msg.media || {};
  await q(
    'INSERT INTO messages (id, user_id, name, text, created_at, reply_id, reply_name, reply_text, media_kind, media_file, media_w, media_h, media_dur, media_size) ' +
    'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)',
    [msg.id, msg.uid, msg.name, msg.text, msg.ts,
      msg.reply ? msg.reply.id : null, msg.reply ? msg.reply.name : null, msg.reply ? msg.reply.text : null,
      md.kind || null, md.file || null, md.w == null ? null : md.w, md.h == null ? null : md.h, md.dur == null ? null : md.dur, md.size == null ? null : md.size]
  );
  broadcast('message', msg);
  // Keep only the newest MAX_KEEP messages (and their photos / voice notes).
  try {
    const r = await q('SELECT seq FROM messages ORDER BY seq DESC LIMIT 1 OFFSET $1', [MAX_KEEP]);
    if (r.rows.length) {
      const cut = r.rows[0].seq;
      await q('DELETE FROM media WHERE file IN (SELECT media_file FROM messages WHERE seq <= $1 AND media_file IS NOT NULL)', [cut]);
      await q('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE seq <= $1)', [cut]);
      await q('DELETE FROM messages WHERE seq <= $1', [cut]);
    }
  } catch (err) { console.error('Could not trim old messages:', err.code || err.message); }
}

// Removes a message's content for everyone but leaves a small "deleted" marker, so ordering and replies still make sense.
async function eraseMessage(id, mediaFile) {
  await q("UPDATE messages SET deleted = 1, text = '', reply_id = NULL, reply_name = NULL, reply_text = NULL, media_kind = NULL, media_file = NULL, media_w = NULL, media_h = NULL, media_dur = NULL, media_size = NULL WHERE id = $1", [id]);
  if (mediaFile) await q('DELETE FROM media WHERE file = $1', [mediaFile]);
  await q('DELETE FROM reactions WHERE message_id = $1', [id]);
  // Quoted previews of this message inside other messages are blanked too.
  await q("UPDATE messages SET reply_text = '', reply_deleted = 1 WHERE reply_id = $1", [id]);
  broadcast('delete', { id });
}

// Keeps the total size of photos, voice notes and videos under MEDIA_BUDGET so the database never fills up.
// If it is over, the oldest media messages are removed first.
async function enforceMediaBudget() {
  try {
    for (let i = 0; i < 50; i++) {
      const t = await q('SELECT COALESCE(SUM(size), 0) AS total FROM media');
      if (Number(t.rows[0].total) <= MEDIA_BUDGET) return;
      const o = await q('SELECT id, media_file FROM messages WHERE media_file IS NOT NULL AND deleted = 0 ORDER BY seq ASC LIMIT 1');
      if (!o.rows.length) return;
      console.log('Media storage is full: removing the oldest photo / voice note / video.');
      await eraseMessage(o.rows[0].id, o.rows[0].media_file);
    }
  } catch (err) { console.error('Could not enforce the media limit:', err.code || err.message); }
}

// ---------- Live connections ----------
const clients = new Set(); // { res, userId, hash, ready, queue }
function sse(res, event, data) {
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}
function broadcast(event, data) {
  for (const c of clients) {
    if (c.ready) sse(c.res, event, data);
    else if (c.queue.length < 200) c.queue.push([event, data]); // sent right after this person's history
  }
}
// Everyone currently connected, one entry per person even if they have several tabs open.
function onlineUsers() {
  const byId = new Map();
  for (const c of clients) byId.set(c.userId, c.name);
  return Array.from(byId, ([id, name]) => ({ id, name })).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}
function broadcastOnline() {
  const users = onlineUsers();
  broadcast('online', { count: users.length, users });
}
// For short-lived signals such as "is typing": sent to everyone else, never queued.
function broadcastExcept(userId, event, data) {
  for (const c of clients) if (c.ready && c.userId !== userId) sse(c.res, event, data);
}
function closeClients(test) {
  let any = false;
  for (const c of Array.from(clients)) {
    if (test(c)) { clients.delete(c); any = true; try { c.res.end(); } catch (e) { /* ignore */ } }
  }
  return any;
}

// ---------- Server ----------
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self'; base-uri 'none'; form-action 'self'",
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = req.method + ' ' + url.pathname;
  for (const k of Object.keys(SECURITY)) res.setHeader(k, SECURITY[k]);

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return fs.readFile(PAGE_FILE, (err, html) => {
      if (err) { res.writeHead(500); return res.end('Page missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
    });
  }

  if (route === 'GET /config') {
    return json(res, 200, { needsCode: !!ROOM_CODE, maxVoiceSeconds: MAX_VOICE_SECONDS, maxVideoMB: MAX_VIDEO_MB });
  }

  const known = ['GET /me', 'GET /events', 'POST /signup', 'POST /login', 'POST /logout', 'POST /send', 'POST /upload', 'POST /delete', 'POST /react', 'POST /typing', 'POST /account/password', 'POST /account/delete'];
  const isMedia = req.method === 'GET' && url.pathname.startsWith('/media/');
  if (!known.includes(route) && !isMedia) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  if (!dbReady) return json(res, 503, { error: 'starting' });
  if (req.method === 'POST' && !originOk(req)) return json(res, 403, { error: 'bad_origin' });

  if (isMedia) return serveMedia(req, res, url.pathname.slice(7));

  // ----- Sign up -----
  if (route === 'POST /signup') {
    if (limited('auth:' + clientIp(req), AUTH_MAX, AUTH_WINDOW)) return json(res, 429, { error: 'too_many' });
    const data = await readJson(req, 4096);
    if (!data) return json(res, 400, { error: 'bad_request' });
    if (!codeOk(data.code)) return json(res, 403, { error: 'wrong_code' });
    const username = String(data.username || '').trim();
    const password = typeof data.password === 'string' ? data.password : '';
    if (!USERNAME_RE.test(username)) return json(res, 400, { error: 'bad_username' });
    if (password.length < 8) return json(res, 400, { error: 'short_password' });
    if (password.length > 200) return json(res, 400, { error: 'long_password' });
    const lower = username.toLowerCase();
    const hash = await hashPassword(password);
    let id;
    try {
      const r = await q('INSERT INTO users (username, username_lower, password_hash, created_at) VALUES ($1, $2, $3, $4) RETURNING id', [username, lower, hash, Date.now()]);
      id = r.rows[0].id;
    } catch (err) {
      if (err && err.code === '23505') return json(res, 409, { error: 'username_taken' });
      throw err;
    }
    const token = await createSession(id);
    return json(res, 200, { user: { id, username } }, { 'Set-Cookie': cookieHeader(token, SESSION_MS / 1000) });
  }

  // ----- Log in -----
  if (route === 'POST /login') {
    const ip = clientIp(req);
    const data = await readJson(req, 4096);
    if (!data) return json(res, 400, { error: 'bad_request' });
    const username = String(data.username || '').trim();
    const password = typeof data.password === 'string' ? data.password.slice(0, 200) : '';
    const lower = username.toLowerCase().slice(0, 40);
    if (countHits('auth:' + ip, AUTH_WINDOW) >= AUTH_MAX || countHits('authu:' + lower, AUTH_WINDOW) >= USER_FAIL_MAX) {
      return json(res, 429, { error: 'too_many' });
    }
    const r = await q('SELECT id, username, password_hash FROM users WHERE username_lower = $1', [lower]);
    const row = r.rows[0];
    // Always do the same amount of hashing work, so timing doesn't reveal which usernames exist.
    const ok = await verifyPassword(password, row ? row.password_hash : DUMMY_HASH);
    if (!row || !ok) {
      addHit('auth:' + ip);
      addHit('authu:' + lower);
      return json(res, 401, { error: 'bad_credentials' });
    }
    hits.delete('authu:' + lower);
    const token = await createSession(row.id);
    return json(res, 200, { user: { id: row.id, username: row.username } }, { 'Set-Cookie': cookieHeader(token, SESSION_MS / 1000) });
  }

  // ----- Log out -----
  if (route === 'POST /logout') {
    const token = getCookie(req, COOKIE_NAME);
    if (/^[0-9a-f]{64}$/.test(token)) {
      const hash = sha(token);
      sessionCache.delete(hash);
      await q('DELETE FROM sessions WHERE token_hash = $1', [hash]);
      closeClients((c) => c.hash === hash);
      broadcastOnline();
    }
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0) });
  }

  // Everything below needs a valid login.
  const auth = await authUser(req);
  if (!auth) return json(res, 401, { error: 'login_required' });
  const me = auth.user;

  if (route === 'GET /me') return json(res, 200, { user: me });

  if (route === 'GET /events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const c = { res, userId: me.id, name: me.username, hash: auth.hash, ready: false, queue: [] };
    clients.add(c);
    const beat = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(beat);
      if (clients.delete(c)) broadcastOnline();
    });
    broadcastOnline();
    let history;
    try { history = await getHistory(); } catch (err) {
      clients.delete(c); clearInterval(beat); res.end();
      throw err;
    }
    if (!clients.has(c)) return; // they left while we were loading
    sse(res, 'history', history);
    c.ready = true;
    for (const [ev, d] of c.queue) sse(res, ev, d);
    c.queue = [];
    return;
  }

  if (route === 'POST /send') {
    const data = await readJson(req, 4096);
    if (!data) return json(res, 400, { error: 'bad_request' });
    const text = clean(data.text, MAX_TEXT);
    if (!text) return json(res, 400, { error: 'bad_request' });
    if (limited('msg:' + me.id, RATE_LIMIT, 60000) || limited('msgip:' + clientIp(req), RATE_LIMIT * 3, 60000)) return json(res, 429, { error: 'slow_down' });
    // The name always comes from the logged-in account, never from the browser.
    const msg = { id: crypto.randomUUID(), uid: me.id, name: me.username, text, ts: Date.now() };
    const reply = await replyFor(clean(data.replyTo, 64));
    if (reply) msg.reply = reply;
    await addMessage(msg);
    return json(res, 200, { ok: true });
  }

  // Photos, voice notes and videos. The file itself is the request body; the details travel in headers.
  if (route === 'POST /upload') {
    const declared = Number(req.headers['content-length']);
    if (!declared || declared > MAX_UPLOAD_BYTES) {
      // Let the browser finish sending (the data is thrown away) so it can actually read our answer.
      // Only hang up on absurdly large requests.
      const drain = declared > 0 && declared <= 100 * 1024 * 1024;
      if (drain) req.resume();
      res.writeHead(413, drain ? { 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json', Connection: 'close' });
      return res.end('{"error":"too_large"}');
    }
    if (limited('up:' + me.id, UPLOAD_LIMIT, 60000)) { req.resume(); return json(res, 429, { error: 'slow_down' }); }
    let body;
    try { body = await readBody(req, MAX_UPLOAD_BYTES); } catch (e) { return; }
    const type = sniff(body, header(req, 'x-kind', 10) === 'video');
    if (!type) return json(res, 415, { error: 'unsupported_type' });
    const cap = type.kind === 'image' ? MAX_IMAGE_BYTES : type.kind === 'video' ? MAX_VIDEO_BYTES : MAX_VOICE_BYTES;
    if (body.length > cap) return json(res, 413, { error: 'too_large' });
    const file = crypto.randomUUID() + '.' + type.ext;
    const msg = { id: crypto.randomUUID(), uid: me.id, name: me.username, text: header(req, 'x-caption', MAX_TEXT), ts: Date.now() };
    msg.media = { kind: type.kind, file, size: body.length };
    if (type.kind === 'image' || type.kind === 'video') {
      msg.media.w = intIn(req.headers['x-width'], 0, 10000);
      msg.media.h = intIn(req.headers['x-height'], 0, 10000);
      if (type.kind === 'video') msg.media.dur = intIn(req.headers['x-duration'], 0, 7200);
    } else {
      msg.media.dur = intIn(req.headers['x-duration'], 0, MAX_VOICE_SECONDS + 5);
      msg.text = ''; // voice notes carry no caption
    }
    const reply = await replyFor(header(req, 'x-reply-to', 64));
    if (reply) msg.reply = reply;
    await q('INSERT INTO media (file, data, size, created_at) VALUES ($1, $2, $3, $4)', [file, body, body.length, Date.now()]);
    try {
      await addMessage(msg);
    } catch (err) {
      await q('DELETE FROM media WHERE file = $1', [file]).catch(() => {});
      throw err;
    }
    await enforceMediaBudget();
    return json(res, 200, { ok: true });
  }

  if (route === 'POST /delete') {
    const data = await readJson(req, 2048);
    if (!data) return json(res, 400, { error: 'bad_request' });
    if (limited('del:' + me.id, RATE_LIMIT, 60000)) return json(res, 429, { error: 'slow_down' });
    const id = clean(data.id, 64);
    const r = await q('SELECT user_id, deleted, media_file FROM messages WHERE id = $1', [id]);
    const m = r.rows[0];
    if (!m) return json(res, 404, { error: 'not_found' });
    if (m.user_id !== me.id) return json(res, 403, { error: 'not_yours' });
    if (m.deleted) return json(res, 200, { ok: true });
    await eraseMessage(id, m.media_file);
    return json(res, 200, { ok: true });
  }

  // Tap an emoji to react; tap the same one again to take it back.
  if (route === 'POST /react') {
    const data = await readJson(req, 1024);
    if (!data) return json(res, 400, { error: 'bad_request' });
    const emoji = String(data.emoji || '');
    if (!EMOJIS.includes(emoji)) return json(res, 400, { error: 'bad_request' });
    if (limited('react:' + me.id, 60, 60000)) return json(res, 429, { error: 'slow_down' });
    const id = clean(data.id, 64);
    const r = await q('SELECT deleted FROM messages WHERE id = $1', [id]);
    if (!r.rows[0] || r.rows[0].deleted) return json(res, 404, { error: 'not_found' });
    const removed = await q('DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3', [id, me.id, emoji]);
    if (!removed.rowCount) {
      try {
        await q('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES ($1, $2, $3, $4)', [id, me.id, emoji, Date.now()]);
      } catch (err) {
        if (!(err && err.code === '23505')) throw err; // a double tap: already added
      }
    }
    broadcast('reactions', { id, reactions: await getReactions(id) });
    return json(res, 200, { ok: true });
  }

  // "Someone is typing": passed on to everyone else and never stored.
  if (route === 'POST /typing') {
    req.resume();
    if (limited('typ:' + me.id, 40, 60000)) return json(res, 429, { error: 'slow_down' });
    broadcastExcept(me.id, 'typing', { id: me.id, name: me.username });
    res.writeHead(204);
    return res.end();
  }

  // Change password. Every other device is logged out; this one stays logged in.
  if (route === 'POST /account/password') {
    const data = await readJson(req, 4096);
    if (!data) return json(res, 400, { error: 'bad_request' });
    const current = typeof data.current === 'string' ? data.current.slice(0, 200) : '';
    const next = typeof data.next === 'string' ? data.next : '';
    if (countHits('pw:' + me.id, AUTH_WINDOW) >= 5) return json(res, 429, { error: 'too_many' });
    if (next.length < 8) return json(res, 400, { error: 'short_password' });
    if (next.length > 200) return json(res, 400, { error: 'long_password' });
    const r = await q('SELECT password_hash FROM users WHERE id = $1', [me.id]);
    const good = r.rows[0] ? await verifyPassword(current, r.rows[0].password_hash) : false;
    if (!good) { addHit('pw:' + me.id); return json(res, 403, { error: 'wrong_password' }); }
    hits.delete('pw:' + me.id);
    const hash = await hashPassword(next);
    await q('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, me.id]);
    const others = await q('SELECT token_hash FROM sessions WHERE user_id = $1 AND token_hash <> $2', [me.id, auth.hash]);
    await q('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [me.id, auth.hash]);
    const gone = new Set(others.rows.map((x) => x.token_hash));
    gone.forEach((h) => sessionCache.delete(h));
    if (closeClients((c) => gone.has(c.hash))) broadcastOnline();
    return json(res, 200, { ok: true });
  }

  // Delete the account. Their messages, photos, voice notes and reactions are erased for everyone.
  if (route === 'POST /account/delete') {
    const data = await readJson(req, 2048);
    if (!data) return json(res, 400, { error: 'bad_request' });
    const password = typeof data.password === 'string' ? data.password.slice(0, 200) : '';
    if (countHits('pw:' + me.id, AUTH_WINDOW) >= 5) return json(res, 429, { error: 'too_many' });
    const r = await q('SELECT password_hash FROM users WHERE id = $1', [me.id]);
    const good = r.rows[0] ? await verifyPassword(password, r.rows[0].password_hash) : false;
    if (!good) { addHit('pw:' + me.id); return json(res, 403, { error: 'wrong_password' }); }
    hits.delete('pw:' + me.id);
    const sessions = await q('SELECT token_hash FROM sessions WHERE user_id = $1', [me.id]);
    const own = await q('SELECT id FROM messages WHERE user_id = $1 AND deleted = 0', [me.id]);
    const reacted = await q('SELECT DISTINCT message_id FROM reactions WHERE user_id = $1', [me.id]);
    await withTx(async (t) => {
      await t('DELETE FROM media WHERE file IN (SELECT media_file FROM messages WHERE user_id = $1 AND media_file IS NOT NULL)', [me.id]);
      await t('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE user_id = $1)', [me.id]);
      await t('UPDATE messages SET reply_name = \'Deleted user\', reply_text = \'\', reply_deleted = 1 WHERE reply_id IN (SELECT id FROM messages WHERE user_id = $1)', [me.id]);
      await t('UPDATE messages SET name = \'Deleted user\', deleted = 1, text = \'\', reply_id = NULL, reply_name = NULL, reply_text = NULL, media_kind = NULL, media_file = NULL, media_w = NULL, media_h = NULL, media_dur = NULL, media_size = NULL WHERE user_id = $1', [me.id]);
      await t('DELETE FROM reactions WHERE user_id = $1', [me.id]);
      await t('DELETE FROM users WHERE id = $1', [me.id]); // their login sessions are removed with it
    });
    sessions.rows.forEach((x) => sessionCache.delete(x.token_hash));
    closeClients((c) => c.userId === me.id);
    own.rows.forEach((x) => broadcast('delete', { id: x.id }));
    for (const x of reacted.rows) {
      try { broadcast('reactions', { id: x.message_id, reactions: await getReactions(x.message_id) }); } catch (e) { /* ignore */ }
    }
    broadcastOnline();
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0) });
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    // Never log request bodies: they can contain passwords.
    console.error('Request failed (' + req.method + ' ' + String(req.url).split('?')[0] + '):', err && (err.code || err.message));
    if (!res.headersSent) json(res, 503, { error: 'server_busy' });
    else res.end();
  });
});

server.listen(PORT, () => {
  console.log('Gist Room is running on port ' + PORT + (ROOM_CODE ? ' (room code required to sign up)' : ''));
  initDb();
});

function shutdown() {
  server.close();
  for (const c of clients) { try { c.res.end(); } catch (e) { /* ignore */ } }
  const done = () => process.exit(0);
  pool.end().then(done, done);
  setTimeout(done, 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
