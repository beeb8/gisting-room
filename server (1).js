'use strict';
// Gist Room: a small chat server with no dependencies. Needs Node 18 or newer.
// Run:  node server.js
// Optional environment variables:
//   PORT       port to listen on (default 3000)
//   ROOM_CODE  if set, visitors must enter this code to join
//   DATA_DIR   folder for messages.json (default: next to this file)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOM_CODE = process.env.ROOM_CODE || '';
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, 'messages.json');
const PAGE_FILE = path.join(__dirname, 'public', 'index.html');
const MAX_KEEP = 500;
const MAX_TEXT = 1000;
const MAX_NAME = 24;
const RATE_LIMIT = 20; // messages per IP per minute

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

const clients = new Set();
function sse(res, event, data) {
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}
function broadcast(event, data) {
  for (const res of clients) sse(res, event, data);
}

function codeOk(code) {
  if (!ROOM_CODE) return true;
  const a = crypto.createHash('sha256').update(String(code || '')).digest();
  const b = crypto.createHash('sha256').update(ROOM_CODE).digest();
  return crypto.timingSafeEqual(a, b);
}

const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (list.length >= RATE_LIMIT) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) {
    if (!list.some((t) => now - t < 60000)) hits.delete(ip);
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
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'",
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

  if (req.method === 'GET' && url.pathname === '/config') {
    return json(res, 200, { needsCode: !!ROOM_CODE });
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
    sse(res, 'history', messages);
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
    try { data = JSON.parse(await readBody(req, 4096)); } catch (e) { return json(res, 400, { error: 'bad_request' }); }
    if (!data || typeof data !== 'object') return json(res, 400, { error: 'bad_request' });
    if (!codeOk(data.code)) return json(res, 403, { error: 'wrong_code' });
    const name = clean(data.name, MAX_NAME);
    const text = clean(data.text, MAX_TEXT);
    const cid = clean(data.cid, 64);
    if (!name || !text || !cid) return json(res, 400, { error: 'bad_request' });
    if (limited(clientIp(req))) return json(res, 429, { error: 'slow_down' });
    const msg = { id: crypto.randomUUID(), cid, name, text, ts: Date.now() };
    const replyId = clean(data.replyTo, 64);
    if (replyId) {
      const original = messages.find((m) => m.id === replyId);
      if (original) msg.reply = { id: original.id, name: original.name, text: original.text.slice(0, 140) };
    }
    messages.push(msg);
    if (messages.length > MAX_KEEP) messages = messages.slice(-MAX_KEEP);
    save();
    broadcast('message', msg);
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
