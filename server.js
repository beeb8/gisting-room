'use strict';
// Gist Room: a small chat server with no dependencies. Needs Node 18 or newer.
// Run:  node server.js
// Optional environment variables:
//   PORT       port to listen on (default 3000)
//   ROOM_CODE  if set, visitors must enter this code to join
//   DATA_DIR   folder for messages.json and the uploads folder (default: next to this file)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOM_CODE = process.env.ROOM_CODE || '';
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'messages.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PAGE_FILE = path.join(__dirname, 'public', 'index.html');
const MAX_KEEP = 500;
const MAX_TEXT = 1000;
const MAX_NAME = 24;
const RATE_LIMIT = 20;        // text messages per IP per minute
const UPLOAD_LIMIT = 10;      // photos / voice notes per IP per minute
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_VOICE_BYTES = 3 * 1024 * 1024;
const MAX_VOICE_SECONDS = 120;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

let messages = [];
try {
  const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (Array.isArray(saved)) messages = saved.slice(-MAX_KEEP);
} catch (e) { /* first run: no file yet */ }

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(messages), (err) => {
      if (err) return console.error('Could not save messages:', err.message);
      fs.rename(tmp, DATA_FILE, () => {});
    });
  }, 500);
}

// ---------- Media files ----------
const MEDIA_RE = /^[0-9a-f-]{36}\.(jpg|png|gif|webp|webm|ogg|m4a|wav)$/;
const MIME_BY_EXT = {
  jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4', wav: 'audio/wav',
};

// Decide what a file really is from its first bytes. The browser's claim is never trusted,
// and only these formats are allowed (no SVG or HTML, which could carry scripts).
function sniff(b) {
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
  if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return { kind: 'voice', ext: 'webm' };
  if (h4 === 'OggS') return { kind: 'voice', ext: 'ogg' };
  if (b.toString('latin1', 4, 8) === 'ftyp') return { kind: 'voice', ext: 'm4a' };
  return null;
}

function dropMedia(m) {
  if (m && m.media && MEDIA_RE.test(m.media.file)) {
    fs.unlink(path.join(UPLOAD_DIR, m.media.file), () => {});
  }
}

// On startup, remove uploaded files that no message points to (left over from a crash).
function sweepUploads() {
  const used = new Set(messages.filter((m) => m.media).map((m) => m.media.file));
  fs.readdir(UPLOAD_DIR, (err, files) => {
    if (err) return;
    for (const f of files) {
      if (used.has(f)) continue;
      const full = path.join(UPLOAD_DIR, f);
      fs.stat(full, (e, st) => {
        if (!e && st.isFile() && Date.now() - st.mtimeMs > 10 * 60 * 1000) fs.unlink(full, () => {});
      });
    }
  });
}
sweepUploads();

function serveMedia(req, res, file) {
  if (!MEDIA_RE.test(file)) { res.writeHead(404); return res.end('Not found'); }
  const full = path.join(UPLOAD_DIR, file);
  fs.stat(full, (err, st) => {
    if (err || !st.isFile() || st.size === 0) { res.writeHead(404); return res.end('Not found'); }
    const type = MIME_BY_EXT[path.extname(file).slice(1)];
    let start = 0, end = st.size - 1, status = 200;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); }
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(end, Number(m[2])); }
        if (start > end || start >= st.size) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
          return res.end();
        }
        status = 206;
      }
    }
    const headers = {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=31536000, immutable',
    };
    if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
    res.writeHead(status, headers);
    const stream = fs.createReadStream(full, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });
}

// ---------- Live connections ----------
const clients = new Set();
function sse(res, event, data) {
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}
function broadcast(event, data) {
  for (const res of clients) sse(res, event, data);
}

// The owner field is a hash of a secret kept in the sender's browser. It proves who may
// delete a message and is never sent to other people.
function pub(m) {
  const { owner, ...rest } = m;
  return rest;
}
function hashToken(t) {
  return crypto.createHash('sha256').update('gist:' + t).digest('hex');
}

function codeOk(code) {
  if (!ROOM_CODE) return true;
  const a = crypto.createHash('sha256').update(String(code || '')).digest();
  const b = crypto.createHash('sha256').update(ROOM_CODE).digest();
  return crypto.timingSafeEqual(a, b);
}

const hits = new Map();
function limited(key, max) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < 60000);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now);
  hits.set(key, list);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [key, list] of hits) {
    if (!list.some((t) => now - t < 60000)) hits.delete(key);
  }
}, 60000).unref();

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function clean(s, max) {
  return String(s || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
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

function header(req, name, max) {
  let v = String(req.headers[name] || '');
  try { v = decodeURIComponent(v); } catch (e) { v = ''; }
  return clean(v, max);
}

function intIn(v, min, max) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : 0;
}

// Builds the small quoted preview that goes with a reply. Deleted messages can't be replied to.
function replyFor(replyId) {
  if (!replyId) return null;
  const original = messages.find((m) => m.id === replyId);
  if (!original || original.deleted) return null;
  const label = original.text || (original.media ? (original.media.kind === 'image' ? 'Photo' : 'Voice note') : '');
  return { id: original.id, name: original.name, text: label.slice(0, 140) };
}

function addMessage(msg) {
  messages.push(msg);
  if (messages.length > MAX_KEEP) {
    messages.slice(0, messages.length - MAX_KEEP).forEach(dropMedia);
    messages = messages.slice(-MAX_KEEP);
  }
  save();
  broadcast('message', pub(msg));
}

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self'; base-uri 'none'; form-action 'self'",
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  for (const k of Object.keys(SECURITY)) res.setHeader(k, SECURITY[k]);

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    fs.readFile(PAGE_FILE, (err, html) => {
      if (err) { res.writeHead(500); return res.end('Page missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
    });
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
    // File names are long random IDs, so only people who were in the room can know them.
    return serveMedia(req, res, url.pathname.slice(7));
  }

  if (req.method === 'GET' && url.pathname === '/config') {
    return json(res, 200, { needsCode: !!ROOM_CODE, maxVoiceSeconds: MAX_VOICE_SECONDS });
  }

  if (req.method === 'GET' && url.pathname === '/check') {
    return codeOk(url.searchParams.get('code')) ? json(res, 200, { ok: true }) : json(res, 403, { error: 'wrong_code' });
  }

  if (req.method === 'GET' && url.pathname === '/events') {
    if (!codeOk(url.searchParams.get('code'))) return json(res, 403, { error: 'wrong_code' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    sse(res, 'history', messages.map(pub));
    clients.add(res);
    broadcast('online', { count: clients.size });
    const beat = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(beat);
      clients.delete(res);
      broadcast('online', { count: clients.size });
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/send') {
    let data;
    try { data = JSON.parse((await readBody(req, 4096)).toString('utf8')); } catch (e) { return json(res, 400, { error: 'bad_request' }); }
    if (!data || typeof data !== 'object') return json(res, 400, { error: 'bad_request' });
    if (!codeOk(data.code)) return json(res, 403, { error: 'wrong_code' });
    const name = clean(data.name, MAX_NAME);
    const text = clean(data.text, MAX_TEXT);
    const cid = clean(data.cid, 64);
    const token = clean(data.token, 128);
    if (!name || !text || !cid) return json(res, 400, { error: 'bad_request' });
    if (limited(clientIp(req), RATE_LIMIT)) return json(res, 429, { error: 'slow_down' });
    const msg = { id: crypto.randomUUID(), cid, name, text, ts: Date.now() };
    if (token.length >= 16) msg.owner = hashToken(token);
    const reply = replyFor(clean(data.replyTo, 64));
    if (reply) msg.reply = reply;
    addMessage(msg);
    return json(res, 200, { ok: true });
  }

  // Photos and voice notes. The file itself is the request body; the details travel in headers.
  if (req.method === 'POST' && url.pathname === '/upload') {
    if (!codeOk(header(req, 'x-room-code', 100))) return json(res, 403, { error: 'wrong_code' });
    const declared = Number(req.headers['content-length']);
    if (!declared || declared > Math.max(MAX_IMAGE_BYTES, MAX_VOICE_BYTES)) {
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
      return res.end('{"error":"too_large"}');
    }
    if (limited('up:' + clientIp(req), UPLOAD_LIMIT)) { req.resume(); return json(res, 429, { error: 'slow_down' }); }
    let body;
    try { body = await readBody(req, Math.max(MAX_IMAGE_BYTES, MAX_VOICE_BYTES)); } catch (e) { return; }
    const name = header(req, 'x-name', MAX_NAME);
    const cid = header(req, 'x-cid', 64);
    const token = header(req, 'x-token', 128);
    if (!name || !cid) return json(res, 400, { error: 'bad_request' });
    const type = sniff(body);
    if (!type) return json(res, 415, { error: 'unsupported_type' });
    if (body.length > (type.kind === 'image' ? MAX_IMAGE_BYTES : MAX_VOICE_BYTES)) return json(res, 413, { error: 'too_large' });
    const file = crypto.randomUUID() + '.' + type.ext;
    try { await fs.promises.writeFile(path.join(UPLOAD_DIR, file), body); } catch (e) { return json(res, 500, { error: 'save_failed' }); }
    const msg = { id: crypto.randomUUID(), cid, name, text: header(req, 'x-caption', MAX_TEXT), ts: Date.now() };
    msg.media = { kind: type.kind, file, size: body.length };
    if (type.kind === 'image') {
      msg.media.w = intIn(req.headers['x-width'], 0, 10000);
      msg.media.h = intIn(req.headers['x-height'], 0, 10000);
    } else {
      msg.media.dur = intIn(req.headers['x-duration'], 0, MAX_VOICE_SECONDS + 5);
      msg.text = ''; // voice notes carry no caption
    }
    if (token.length >= 16) msg.owner = hashToken(token);
    const reply = replyFor(header(req, 'x-reply-to', 64));
    if (reply) msg.reply = reply;
    addMessage(msg);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/delete') {
    let data;
    try { data = JSON.parse((await readBody(req, 2048)).toString('utf8')); } catch (e) { return json(res, 400, { error: 'bad_request' }); }
    if (!data || typeof data !== 'object') return json(res, 400, { error: 'bad_request' });
    if (!codeOk(data.code)) return json(res, 403, { error: 'wrong_code' });
    if (limited('del:' + clientIp(req), RATE_LIMIT)) return json(res, 429, { error: 'slow_down' });
    const id = clean(data.id, 64);
    const token = clean(data.token, 128);
    const m = messages.find((x) => x.id === id);
    if (!m) return json(res, 404, { error: 'not_found' });
    if (m.deleted) return json(res, 200, { ok: true });
    const given = Buffer.from(hashToken(token));
    const owner = Buffer.from(m.owner || '');
    if (token.length < 16 || given.length !== owner.length || !crypto.timingSafeEqual(given, owner)) {
      return json(res, 403, { error: 'not_yours' });
    }
    dropMedia(m);
    // Keep a small "deleted" marker so replies and ordering still make sense, but erase the content.
    const tomb = { id: m.id, cid: m.cid, name: m.name, ts: m.ts, deleted: true };
    messages[messages.indexOf(m)] = tomb;
    // Quoted previews of this message inside other messages are blanked too.
    for (const other of messages) {
      if (other.reply && other.reply.id === id) other.reply = { id, name: other.reply.name, text: '', deleted: true };
    }
    save();
    broadcast('delete', { id });
    return json(res, 200, { ok: true });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log('Gist Room is running on port ' + PORT + (ROOM_CODE ? ' (room code required)' : ''));
});

function shutdown() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(messages)); } catch (e) { /* ignore */ }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
