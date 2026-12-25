// Email accounts + friends for the VirtualLooper backend (no dependencies).
// - sign up / sign in with email + password (scrypt hashes), session token kept on the phone
// - the app's saved data (profile, bag, friends, games) follows the account to any device
// - friend search by name or exact email, suggestions, friend requests
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');
const scrypt = util.promisify(crypto.scrypt);

module.exports = function makeAccounts({ DATA_DIR, send, readBody }) {
  const FILE = path.join(DATA_DIR, 'accounts.json');
  let db = { users: {}, sessions: {} };
  try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* first run */ }
  db.users = db.users || {}; db.sessions = db.sessions || {};
  let timer = null;
  function saveSoon() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      const tmp = FILE + '.tmp';
      try { fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, FILE); } catch (e) { console.error('accounts save failed', e.message); }
    }, 300);
  }

  const rnd = (n) => crypto.randomBytes(n).toString('hex');
  const hashPw = async (pw, salt) => (await scrypt(pw, salt, 32)).toString('hex');
  const eq = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const SESSION_MS = 90 * 24 * 3600 * 1000;

  const hits = {};
  function limited(key, max, winMs) {
    const now = Date.now();
    const a = (hits[key] = (hits[key] || []).filter((t) => now - t < winMs));
    if (a.length >= max) return true;
    a.push(now); return false;
  }
  setInterval(() => { Object.keys(hits).forEach((k) => { if (!hits[k].length) delete hits[k]; }); }, 3600 * 1000).unref();

  const pub = (u) => ({ id: u.id, name: u.name, avatar: u.avatar || '', handicap: u.handicap || '' });
  const me = (u) => ({ id: u.id, email: u.email, name: u.name, avatar: u.avatar || '', handicap: u.handicap || '', discoverable: u.discoverable !== false });
  const uid = () => 'u' + rnd(8);

  function userFor(req) {
    const t = req.headers['x-vl-session'];
    if (!t) return null;
    const s = db.sessions[t];
    if (!s) return null;
    if (s.exp < Date.now()) { delete db.sessions[t]; saveSoon(); return null; }
    return db.users[s.uid] || null;
  }
  function newSession(u) {
    const mine = Object.keys(db.sessions).filter((t) => db.sessions[t].uid === u.id).sort((a, b) => db.sessions[a].created - db.sessions[b].created);
    while (mine.length >= 10) delete db.sessions[mine.shift()];
    const t = rnd(24);
    db.sessions[t] = { uid: u.id, created: Date.now(), exp: Date.now() + SESSION_MS };
    saveSoon();
    return t;
  }
  function statusOf(u, other) {
    if (u.friends[other.id]) return 'friend';
    if (u.outgoing[other.id]) return 'sent';
    if (u.incoming[other.id]) return 'received';
    return 'none';
  }
  const clampName = (s) => String(s || '').trim().slice(0, 40);

  async function handle(req, res, url) {
    const p = url.pathname.replace(/\/+$/, '');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    let body = {};
    if (req.method === 'POST' || req.method === 'PUT') {
      try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
    }

    if (p === '/api/auth/signup' && req.method === 'POST') {
      if (limited('su:' + ip, 20, 3600 * 1000)) return send(res, 429, { error: 'Too many attempts. Try again later.' });
      const email = String(body.email || '').trim().toLowerCase();
      const pw = String(body.password || '');
      const name = clampName(body.name);
      if (!EMAIL_RE.test(email) || email.length > 120) return send(res, 400, { error: 'Enter a valid email address.' });
      if (pw.length < 8 || pw.length > 100) return send(res, 400, { error: 'Use a password with at least 8 characters.' });
      if (!name) return send(res, 400, { error: 'Enter your name.' });
      if (Object.keys(db.users).some((k) => db.users[k].email === email)) return send(res, 409, { error: 'That email already has an account. Try signing in.' });
      if (Object.keys(db.users).length >= 20000) return send(res, 503, { error: 'Sign-ups are closed.' });
      const salt = rnd(16);
      const u = { id: uid(), email, name, salt, hash: await hashPw(pw, salt), discoverable: true, avatar: '', handicap: '', created: Date.now(), data: '', friends: {}, incoming: {}, outgoing: {} };
      db.users[u.id] = u;
      const token = newSession(u);
      saveSoon();
      return send(res, 200, { session: token, user: me(u) });
    }

    if (p === '/api/auth/login' && req.method === 'POST') {
      const email = String(body.email || '').trim().toLowerCase();
      if (limited('li:' + ip, 40, 600 * 1000) || limited('le:' + email, 8, 600 * 1000)) return send(res, 429, { error: 'Too many attempts. Wait a few minutes and try again.' });
      const u = Object.keys(db.users).map((k) => db.users[k]).find((x) => x.email === email);
      const ok = u && eq(await hashPw(String(body.password || ''), u.salt), u.hash);
      if (!ok) return send(res, 401, { error: 'Wrong email or password.' });
      return send(res, 200, { session: newSession(u), user: me(u) });
    }

    const u = userFor(req);

    if (p === '/api/auth/logout' && req.method === 'POST') {
      const t = req.headers['x-vl-session'];
      if (t && db.sessions[t]) { delete db.sessions[t]; saveSoon(); }
      return send(res, 200, { ok: true });
    }
    if (!u) return send(res, 401, { error: 'Sign in first.' });

    if (p === '/api/me' && req.method === 'GET') return send(res, 200, { user: me(u) });
    if (p === '/api/me/settings' && req.method === 'POST') {
      if (typeof body.discoverable === 'boolean') u.discoverable = body.discoverable;
      if (body.name != null && clampName(body.name)) u.name = clampName(body.name);
      saveSoon();
      return send(res, 200, { user: me(u) });
    }
    if (p === '/api/me/data' && req.method === 'GET') return send(res, 200, { json: u.data || '' });
    if (p === '/api/me/data' && req.method === 'PUT') {
      const json = String(body.json || '');
      u.data = json;
      try {
        const d = JSON.parse(json);
        if (d && d.profile) {
          if (clampName(d.profile.name)) u.name = clampName(d.profile.name);
          u.avatar = String(d.profile.avatar || '').slice(0, 8);
          u.handicap = String(d.profile.handicap || '').slice(0, 8);
        }
      } catch (e) { /* keep the raw data anyway */ }
      saveSoon();
      return send(res, 200, { ok: true });
    }

    if (p === '/api/friends' && req.method === 'GET') {
      const list = (m) => Object.keys(m).map((k) => db.users[k]).filter(Boolean).map(pub);
      return send(res, 200, { friends: list(u.friends), incoming: list(u.incoming), outgoing: list(u.outgoing) });
    }
    if (p === '/api/friends/search' && req.method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      if (q.length < 2) return send(res, 200, { results: [] });
      const rows = Object.keys(db.users).map((k) => db.users[k]).filter((x) => x.id !== u.id && x.discoverable !== false && (x.email === q || x.name.toLowerCase().includes(q)));
      rows.sort((a, b) => (b.name.toLowerCase().startsWith(q) ? 1 : 0) - (a.name.toLowerCase().startsWith(q) ? 1 : 0) || a.name.localeCompare(b.name));
      return send(res, 200, { results: rows.slice(0, 10).map((x) => ({ ...pub(x), status: statusOf(u, x) })) });
    }
    if (p === '/api/friends/suggest' && req.method === 'POST') {
      const names = new Set((Array.isArray(body.names) ? body.names : []).slice(0, 80).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      const out = {};
      const ok = (x) => x && x.id !== u.id && x.discoverable !== false && !u.friends[x.id] && !u.outgoing[x.id] && !u.incoming[x.id];
      Object.keys(db.users).forEach((k) => { const x = db.users[k]; if (ok(x) && names.has(x.name.toLowerCase())) out[x.id] = { ...pub(x), reason: 'Plays in your games' }; });
      Object.keys(u.friends).forEach((fid) => {
        const f = db.users[fid]; if (!f) return;
        Object.keys(f.friends).forEach((k) => { const x = db.users[k]; if (ok(x) && !out[x.id]) out[x.id] = { ...pub(x), reason: 'Friend of ' + f.name }; });
      });
      return send(res, 200, { suggestions: Object.keys(out).map((k) => out[k]).slice(0, 12) });
    }
    if (p === '/api/friends/request' && req.method === 'POST') {
      const t = db.users[String(body.userId || '')];
      if (!t || t.id === u.id || t.discoverable === false) return send(res, 404, { error: 'No such person.' });
      if (u.friends[t.id]) return send(res, 200, { status: 'friend' });
      if (u.incoming[t.id]) { delete u.incoming[t.id]; delete t.outgoing[u.id]; u.friends[t.id] = Date.now(); t.friends[u.id] = Date.now(); saveSoon(); return send(res, 200, { status: 'friend' }); }
      if (Object.keys(u.outgoing).length >= 50) return send(res, 400, { error: 'Too many pending requests.' });
      u.outgoing[t.id] = Date.now(); t.incoming[u.id] = Date.now();
      saveSoon();
      return send(res, 200, { status: 'sent' });
    }
    if (p === '/api/friends/respond' && req.method === 'POST') {
      const t = db.users[String(body.userId || '')];
      if (!t || !u.incoming[t.id]) return send(res, 404, { error: 'No such request.' });
      delete u.incoming[t.id]; delete t.outgoing[u.id];
      if (body.accept) { u.friends[t.id] = Date.now(); t.friends[u.id] = Date.now(); }
      saveSoon();
      return send(res, 200, { status: body.accept ? 'friend' : 'none' });
    }
    if (p === '/api/friends/remove' && req.method === 'POST') {
      const id = String(body.userId || '');
      const t = db.users[id];
      delete u.friends[id]; delete u.outgoing[id]; delete u.incoming[id];
      if (t) { delete t.friends[u.id]; delete t.outgoing[u.id]; delete t.incoming[u.id]; }
      saveSoon();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'not found' });
  }

  return { handle };
};
