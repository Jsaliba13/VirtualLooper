// VirtualLooper backend: zero-dependency Node server.
// - serves the app from ./public
// - stores games (JSON file on disk) and pushes live updates over Server-Sent Events
// - host key: full control. scorer tokens: may only write scores. everyone with the join code can watch.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const patchHtml = require('./lib-patch.js');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'games.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const APP_FILE = path.join(DATA_DIR, 'app.html'); // latest uploaded app (survives redeploys)
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const MAX_BODY = 2 * 1024 * 1024;
const MAX_GAMES = 5000;
const CODE_RE = /^[A-Z0-9]{4,12}$/;

fs.mkdirSync(DATA_DIR, { recursive: true });
let games = {};
try { games = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { games = {}; }

let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = DATA_FILE + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(games)); fs.renameSync(tmp, DATA_FILE); } catch (e) { console.error('save failed', e.message); }
  }, 300);
}

const streams = {}; // code -> Set(res)
function publish(code) {
  const g = games[code];
  if (!g || !streams[code]) return;
  const msg = 'data: ' + JSON.stringify({ rev: g.rev, game: g.game }) + '\n\n';
  streams[code].forEach((res) => { try { res.write(msg); } catch (e) { /* closed */ } });
}

const token = () => crypto.randomBytes(16).toString('hex');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// union of two score tables; `incoming` wins where both have a value (null means "cleared")
function mergeScores(existing, incoming) {
  const out = {};
  Object.keys(existing || {}).forEach((pid) => { out[pid] = { ...existing[pid] }; });
  Object.keys(incoming || {}).forEach((pid) => {
    out[pid] = { ...(out[pid] || {}), ...incoming[pid] };
  });
  return out;
}

// keep only the score rows a scorer may write: a group scorer only touches players of their own group
function allowedScores(rec, key, incoming) {
  const sc = rec.scorers && rec.scorers[key];
  if (!sc || sc.group == null) return incoming || {};
  const out = {};
  const players = (rec.game && rec.game.players) || [];
  Object.keys(incoming || {}).forEach((pid) => {
    const p = players.find((x) => x.id === pid);
    if (p && Number(p.group) === Number(sc.group)) out[pid] = incoming[pid];
  });
  return out;
}

// a phone that has not yet seen the next round must not write old-round scores over the cleared table
function staleRound(rec, game) {
  return (Number(game.round) || 1) < (Number(rec.game.round) || 1);
}

function roleOf(rec, key) {
  if (!key) return 'viewer';
  if (safeEq(key, rec.hostKey)) return 'host';
  if (rec.scorers && rec.scorers[key]) return 'scorer';
  return 'viewer';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function serveStatic(req, res, pathname) {
  if ((pathname === '/' || pathname === '/index.html') && fs.existsSync(APP_FILE)) {
    return fs.readFile(APP_FILE, (e, b) => { if (e) { res.writeHead(500); return res.end(); } res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' }); res.end(b); });
  }
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // single page app: unknown paths fall back to the app
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, b2) => {
        if (e2) { res.writeHead(404); return res.end('Not found. Put the app at public/index.html (see README).'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'] }); res.end(b2);
      });
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // api games CODE [sub] [id]
  if (parts[0] !== 'api' || parts[1] !== 'games') return send(res, 404, { error: 'not found' });
  const code = String(parts[2] || '').toUpperCase();
  if (!CODE_RE.test(code)) return send(res, 400, { error: 'bad code' });
  const key = req.headers['x-vl-key'] || '';
  const rec = games[code];
  const sub = parts[3];

  if (req.method === 'GET' && !sub) {
    if (!rec) return send(res, 404, { error: 'no such game' });
    return send(res, 200, { rev: rec.rev, game: rec.game, role: roleOf(rec, key) });
  }

  if (req.method === 'GET' && sub === 'stream') {
    if (!rec) return send(res, 404, { error: 'no such game' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    res.write('data: ' + JSON.stringify({ rev: rec.rev, game: rec.game }) + '\n\n');
    (streams[code] = streams[code] || new Set()).add(res);
    const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (e) { /* closed */ } }, 25000);
    req.on('close', () => { clearInterval(ka); streams[code] && streams[code].delete(res); });
    return undefined;
  }

  if (req.method === 'DELETE' && !sub) {
    if (!rec) return send(res, 200, { ok: true });
    if (roleOf(rec, key) !== 'host') return send(res, 403, { error: 'host only' });
    delete games[code];
    if (streams[code]) { streams[code].forEach((r) => { try { r.end(); } catch (e) { /* closed */ } }); delete streams[code]; }
    saveSoon();
    return send(res, 200, { ok: true });
  }

  if (req.method === 'PUT' && !sub) {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    const game = body.game;
    if (!game || typeof game !== 'object' || !Array.isArray(game.players) || !game.scores) return send(res, 400, { error: 'bad game' });
    if (!rec) {
      if (Object.keys(games).length >= MAX_GAMES) return send(res, 503, { error: 'server full' });
      const hostKey = token();
      games[code] = { hostKey, scorers: {}, rev: 1, game, updated: Date.now() };
      saveSoon(); publish(code);
      return send(res, 200, { rev: 1, role: 'host', hostKey });
    }
    const role = roleOf(rec, key);
    if (role === 'host') {
      const keep = staleRound(rec, game) ? rec.game.scores : mergeScores(rec.game.scores, game.scores);
      const nextRound = (Number(game.round) || 1) >= (Number(rec.game.round) || 1);
      rec.game = nextRound ? { ...game, scores: keep } : { ...rec.game };
    } else if (role === 'scorer') {
      if (staleRound(rec, game)) return send(res, 409, { error: 'a new round has started, refresh the game', rev: rec.rev });
      rec.game = { ...rec.game, scores: mergeScores(rec.game.scores, allowedScores(rec, key, game.scores)) };
    } else {
      return send(res, 403, { error: 'read only' });
    }
    rec.rev += 1; rec.updated = Date.now();
    saveSoon(); publish(code);
    return send(res, 200, { rev: rec.rev, role });
  }

  if (sub === 'claims') {
    if (!rec) return send(res, 404, { error: 'no such game' });
    rec.claims = rec.claims || {};
    const cid = parts[4]; const action = parts[5];
    const isHost = roleOf(rec, key) === 'host';
    if (req.method === 'POST' && !cid) {
      let body = {};
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      const pid = String(body.playerId || '');
      if (!((rec.game.players || []).some((p) => p.id === pid))) return send(res, 400, { error: 'no such player' });
      if (Object.keys(rec.claims).length >= 200) return send(res, 400, { error: 'too many requests' });
      Object.keys(rec.claims).forEach((c) => { if (rec.claims[c].playerId === pid && rec.claims[c].status === 'pending') delete rec.claims[c]; });
      const id = token();
      rec.claims[id] = { playerId: pid, label: String(body.label || '').slice(0, 40), status: 'pending', created: Date.now() };
      saveSoon();
      return send(res, 200, { claimId: id });
    }
    if (req.method === 'GET' && !cid) {
      if (!isHost) return send(res, 403, { error: 'host only' });
      return send(res, 200, { claims: Object.keys(rec.claims).map((c) => ({ id: c, playerId: rec.claims[c].playerId, label: rec.claims[c].label, status: rec.claims[c].status, created: rec.claims[c].created })) });
    }
    if (req.method === 'GET' && cid) {
      const c = rec.claims[cid];
      if (!c) return send(res, 404, { error: 'no such request' });
      return send(res, 200, { status: c.status, token: c.status === 'approved' ? c.token : undefined, group: c.group == null ? null : c.group });
    }
    if (req.method === 'POST' && cid && (action === 'approve' || action === 'deny')) {
      if (!isHost) return send(res, 403, { error: 'host only' });
      const c = rec.claims[cid];
      if (!c) return send(res, 404, { error: 'no such request' });
      if (action === 'deny') { c.status = 'denied'; saveSoon(); return send(res, 200, { ok: true }); }
      if (c.status !== 'approved') {
        if (Object.keys(rec.scorers).length >= 100) return send(res, 400, { error: 'too many scorers' });
        const p = (rec.game.players || []).find((x) => x.id === c.playerId);
        const group = rec.game.tournament && p && p.group != null ? Number(p.group) : null;
        const t = token();
        rec.scorers[t] = { playerId: c.playerId, label: c.label, group, created: Date.now() };
        c.status = 'approved'; c.token = t; c.group = group;
        saveSoon();
      }
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'method not allowed' });
  }

  if (sub === 'scorers') {
    if (!rec) return send(res, 404, { error: 'no such game' });
    if (roleOf(rec, key) !== 'host') return send(res, 403, { error: 'host only' });
    if (req.method === 'POST') {
      let body = {};
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
      if (Object.keys(rec.scorers).length >= 100) return send(res, 400, { error: 'too many scorers' });
      const t = token();
      rec.scorers[t] = { playerId: String(body.playerId || ''), label: String(body.label || '').slice(0, 40), group: body.group == null || body.group === '' ? null : Number(body.group), created: Date.now() };
      saveSoon();
      return send(res, 200, { token: t });
    }
    if (req.method === 'GET') {
      return send(res, 200, { scorers: Object.keys(rec.scorers).map((t) => ({ token: t, ...rec.scorers[t] })) });
    }
    if (req.method === 'DELETE') {
      const t = parts[4];
      if (t && rec.scorers[t]) { delete rec.scorers[t]; saveSoon(); }
      return send(res, 200, { ok: true });
    }
  }

  return send(res, 405, { error: 'method not allowed' });
}

// forget finished/idle games after 60 days
setInterval(() => {
  const cutoff = Date.now() - 60 * 24 * 3600 * 1000;
  let changed = false;
  Object.keys(games).forEach((c) => { if ((games[c].updated || 0) < cutoff) { delete games[c]; changed = true; } });
  if (changed) saveSoon();
}, 6 * 3600 * 1000).unref();


const ADMIN_PAGE = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>VirtualLooper update</title>
<body style="font-family:system-ui;background:#0b0f0a;color:#e8efe6;max-width:420px;margin:40px auto;padding:0 16px">
<h2>Update the app</h2><p style="color:#9aa69c">Pick the latest VirtualLooper HTML file you downloaded and upload it. No redeploy needed.</p>
<input id=k type=password placeholder="Admin key" style="width:100%;padding:10px;margin:6px 0"><input id=f type=file accept=".html,text/html" style="width:100%;margin:6px 0">
<button id=b style="padding:12px;width:100%;background:#22c58b;border:0;border-radius:10px;font-weight:600">Upload and publish</button><p id=m></p>
<script>b.onclick=async()=>{const file=f.files[0];if(!file){m.textContent='Choose the HTML file first.';return}
m.textContent='Uploading...';try{const r=await fetch('/admin/app',{method:'POST',headers:{'x-admin-key':k.value,'Content-Type':'text/html'},body:await file.text()});const j=await r.json();m.textContent=r.ok?'Done. Phones get the new version next time they open or refresh the app.':(j.error||'Failed')}catch(e){m.textContent='Failed: '+e.message}}</script>`;

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleAdmin(req, res, url) {
  if (url.pathname === '/admin' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': MIME['.html'] }); return res.end(ADMIN_PAGE); }
  if (url.pathname === '/admin/app' && req.method === 'POST') {
    if (!ADMIN_KEY || !safeEq(req.headers['x-admin-key'], ADMIN_KEY)) return send(res, 403, { error: ADMIN_KEY ? 'Wrong admin key' : 'Set the ADMIN_KEY environment variable on the server first' });
    try {
      const html = patchHtml(await readRaw(req, 8 * 1024 * 1024));
      const tmp = APP_FILE + '.tmp';
      fs.writeFileSync(tmp, html); fs.renameSync(tmp, APP_FILE);
      return send(res, 200, { ok: true, bytes: html.length });
    } catch (e) { return send(res, 400, { error: e.message }); }
  }
  return send(res, 404, { error: 'not found' });
}

const accounts = require('./accounts.js')({ DATA_DIR, send, readBody });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, games: Object.keys(games).length });
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return await handleAdmin(req, res, url);
    if (/^\/api\/(auth|me|friends)(\/|$)/.test(url.pathname)) return await accounts.handle(req, res, url);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, decodeURIComponent(url.pathname));
  } catch (e) {
    console.error(e);
    try { send(res, 500, { error: 'server error' }); } catch (e2) { /* ignore */ }
  }
});
if (require.main === module) server.listen(PORT, () => console.log('VirtualLooper backend on :' + PORT));
module.exports = { server, games };
