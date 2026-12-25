// Smoke test: node scripts/test.js  (starts the server on a random port, checks roles + live stream)
process.env.ADMIN_KEY = 'k123';
process.env.DATA_DIR = require('os').tmpdir() + '/vl-test-' + Date.now();
const { server } = require('../server.js');
const assert = require('assert');
server.listen(0, async () => {
  const base = 'http://127.0.0.1:' + server.address().port;
  const j = async (m, p, b, k) => { const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json', ...(k ? { 'x-vl-key': k } : {}) }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json() }; };
  const game = { id: 'g1', joinCode: 'ABC123', players: [{ id: 'p1' }, { id: 'p2' }], scores: { p1: { 1: 4 }, p2: { 1: 5 } }, type: 'matchplay' };
  let r = await j('PUT', '/api/games/ABC123', { game });
  assert.equal(r.s, 200); const hostKey = r.j.hostKey; assert(hostKey);
  r = await j('GET', '/api/games/ABC123'); assert.equal(r.s, 200); assert.equal(r.j.role, 'viewer');
  r = await j('PUT', '/api/games/ABC123', { game }); assert.equal(r.s, 403, 'viewer cannot write');
  r = await j('POST', '/api/games/ABC123/scorers', { playerId: 'p2' }); assert.equal(r.s, 403, 'only host grants');
  r = await j('POST', '/api/games/ABC123/scorers', { playerId: 'p2', label: 'Sam' }, hostKey); assert.equal(r.s, 200); const tok = r.j.token;
  // open a stream and watch for updates
  const events = []; const ctl = new AbortController();
  fetch(base + '/api/games/ABC123/stream', { signal: ctl.signal }).then(async (res) => { const rd = res.body.getReader(); const dec = new TextDecoder(); for (;;) { const { value, done } = await rd.read(); if (done) break; dec.decode(value).split('\n').filter((l) => l.startsWith('data:')).forEach((l) => events.push(JSON.parse(l.slice(5)))); } }).catch(() => {});
  await new Promise((s) => setTimeout(s, 200));
  // scorer writes hole 2 and tries to change the course name (must be ignored)
  r = await j('PUT', '/api/games/ABC123', { game: { ...game, courseName: 'HACK', scores: { p1: { 2: 3 }, p2: { 2: 4 } } } }, tok);
  assert.equal(r.s, 200); assert.equal(r.j.role, 'scorer');
  r = await j('GET', '/api/games/ABC123');
  assert.deepEqual(r.j.game.scores, { p1: { 1: 4, 2: 3 }, p2: { 1: 5, 2: 4 } }); assert.equal(r.j.game.courseName, undefined);
  // host clears hole 1 with nulls and edits settings
  r = await j('PUT', '/api/games/ABC123', { game: { ...game, courseName: 'Pebble', scores: { p1: { 1: null }, p2: { 1: null } } } }, hostKey);
  assert.equal(r.s, 200);
  r = await j('GET', '/api/games/ABC123'); assert.equal(r.j.game.courseName, 'Pebble'); assert.equal(r.j.game.scores.p1[1], null); assert.equal(r.j.game.scores.p1[2], 3);
  // revoked scorer is read only
  await j('DELETE', '/api/games/ABC123/scorers/' + tok, null, hostKey);
  r = await j('PUT', '/api/games/ABC123', { game }, tok); assert.equal(r.s, 403);
  await new Promise((s) => setTimeout(s, 200));
  assert(events.length >= 3, 'stream delivered updates: ' + events.length);
  assert.equal((await j('GET', '/api/games/NOPE99')).s, 404);
  // admin upload replaces the served app
  const up = (key, body) => fetch(base + '/admin/app', { method: 'POST', headers: { 'x-admin-key': key }, body }).then(async (x) => ({ s: x.status, j: await x.json() }));
  assert.equal((await up('wrong', '<x>')).s, 403);
  assert.equal((await up('k123', '<html>not the app</html>')).s, 400);
  assert.equal((await up('k123', '<html><script type="text/plain" id="app-src">const APP_URL = \'https://a\';</script></html>')).s, 200);
  const page = await (await fetch(base + '/')).text();
  assert(page.includes('/vl-sync.js') && page.includes('window.location.origin'), 'served page was patched');
  // --- tournament: groups, rounds, delete ---
  const tg = { id: 'g2', joinCode: 'TRN001', tournament: true, round: 1, players: [{ id: 'a', group: 1 }, { id: 'b', group: 1 }, { id: 'c', group: 2 }], scores: { a: { 1: 4 }, b: { 1: 5 }, c: { 1: 6 } }, type: 'stableford' };
  r = await j('PUT', '/api/games/TRN001', { game: tg }); const hk2 = r.j.hostKey;
  r = await j('POST', '/api/games/TRN001/scorers', { playerId: 'a', label: 'A', group: 1 }, hk2); const g1tok = r.j.token;
  r = await j('PUT', '/api/games/TRN001', { game: { ...tg, scores: { a: { 2: 3 }, c: { 2: 1 } } } }, g1tok); assert.equal(r.s, 200);
  r = await j('GET', '/api/games/TRN001');
  assert.equal(r.j.game.scores.a[2], 3, 'group scorer writes own group'); assert.equal(r.j.game.scores.c[2], undefined, 'group scorer cannot write other group');
  // host starts round 2 (scores cleared), then a stale phone pushes round 1 scores
  r = await j('PUT', '/api/games/TRN001', { game: { ...tg, round: 2, scores: { a: { 1: null, 2: null }, b: { 1: null }, c: { 1: null } } } }, hk2); assert.equal(r.s, 200);
  r = await j('PUT', '/api/games/TRN001', { game: { ...tg, round: 1, scores: { a: { 1: 4 } } } }, g1tok); assert.equal(r.s, 409, 'stale scorer rejected');
  r = await j('GET', '/api/games/TRN001'); assert.equal(r.j.game.round, 2); assert.equal(r.j.game.scores.a[1], null);
  r = await j('PUT', '/api/games/TRN001', { game: { ...tg, round: 2, scores: { a: { 1: 5 } } } }, g1tok); assert.equal(r.s, 200);
  r = await j('GET', '/api/games/TRN001'); assert.equal(r.j.game.scores.a[1], 5);
  assert.equal((await j('DELETE', '/api/games/TRN001', null, g1tok)).s, 403, 'scorer cannot delete');
  assert.equal((await j('DELETE', '/api/games/TRN001', null, hk2)).s, 200);
  assert.equal((await j('GET', '/api/games/TRN001')).s, 404, 'deleted game is gone');
  // --- join requests ---
  const cg = { id: 'g3', joinCode: 'CLM001', tournament: true, round: 1, players: [{ id: 'a', group: 1 }, { id: 'b', group: 2 }], scores: { a: {}, b: {} }, type: 'stableford' };
  r = await j('PUT', '/api/games/CLM001', { game: cg }); const hk3 = r.j.hostKey;
  r = await j('POST', '/api/games/CLM001/claims', { playerId: 'zzz' }); assert.equal(r.s, 400, 'unknown player');
  r = await j('POST', '/api/games/CLM001/claims', { playerId: 'b', label: 'Bea' }); assert.equal(r.s, 200); const claimId = r.j.claimId;
  assert.equal((await j('GET', '/api/games/CLM001/claims')).s, 403, 'only host lists requests');
  r = await j('GET', '/api/games/CLM001/claims', null, hk3); assert.equal(r.j.claims.length, 1); assert.equal(r.j.claims[0].status, 'pending');
  r = await j('GET', '/api/games/CLM001/claims/' + claimId); assert.equal(r.j.status, 'pending'); assert.equal(r.j.token, undefined);
  assert.equal((await j('POST', '/api/games/CLM001/claims/' + claimId + '/approve', {})).s, 403, 'viewer cannot approve');
  assert.equal((await j('POST', '/api/games/CLM001/claims/' + claimId + '/approve', {}, hk3)).s, 200);
  r = await j('GET', '/api/games/CLM001/claims/' + claimId); assert.equal(r.j.status, 'approved'); assert(r.j.token); assert.equal(r.j.group, 2);
  const btok = r.j.token;
  r = await j('PUT', '/api/games/CLM001', { game: { ...cg, scores: { a: { 1: 3 }, b: { 1: 4 } } } }, btok); assert.equal(r.s, 200);
  r = await j('GET', '/api/games/CLM001'); assert.equal(r.j.game.scores.b[1], 4); assert.equal(r.j.game.scores.a[1], undefined, 'approved scorer limited to their group');
  r = await j('POST', '/api/games/CLM001/claims', { playerId: 'a', label: 'Al' }); const c2 = r.j.claimId;
  await j('POST', '/api/games/CLM001/claims/' + c2 + '/deny', {}, hk3);
  r = await j('GET', '/api/games/CLM001/claims/' + c2); assert.equal(r.j.status, 'denied'); assert.equal(r.j.token, undefined);
  // --- accounts + friends ---
  const sj = async (m, p, b, s) => { const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json', ...(s ? { 'x-vl-session': s } : {}) }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json() }; };
  assert.equal((await sj('POST', '/api/auth/signup', { email: 'bad', password: 'longenough', name: 'X' })).s, 400);
  assert.equal((await sj('POST', '/api/auth/signup', { email: 'a@x.com', password: 'short', name: 'X' })).s, 400);
  let a = await sj('POST', '/api/auth/signup', { email: 'Ann@Example.com', password: 'password1', name: 'Ann Lee' }); assert.equal(a.s, 200); const annS = a.j.session; const annId = a.j.user.id;
  assert.equal((await sj('POST', '/api/auth/signup', { email: 'ann@example.com', password: 'password1', name: 'Dup' })).s, 409);
  let b2 = await sj('POST', '/api/auth/signup', { email: 'bob@example.com', password: 'password2', name: 'Bob Ray' }); const bobS = b2.j.session; const bobId = b2.j.user.id;
  assert.equal((await sj('POST', '/api/auth/login', { email: 'ann@example.com', password: 'nope' })).s, 401);
  a = await sj('POST', '/api/auth/login', { email: 'ann@example.com', password: 'password1' }); assert.equal(a.s, 200);
  assert.equal((await sj('GET', '/api/me')).s, 401);
  assert.equal((await sj('GET', '/api/me', null, annS)).j.user.email, 'ann@example.com');
  // data follows the account
  await sj('PUT', '/api/me/data', { json: JSON.stringify({ profile: { name: 'Ann Lee', avatar: 'x', handicap: '7.2' }, bag: 1 }) }, annS);
  assert.equal(JSON.parse((await sj('GET', '/api/me/data', null, a.j.session)).j.json).bag, 1, 'data loads on another device');
  // search
  let sr = await sj('GET', '/api/friends/search?q=bob', null, annS); assert.equal(sr.j.results.length, 1); assert.equal(sr.j.results[0].email, undefined);
  sr = await sj('GET', '/api/friends/search?q=BOB@example.com', null, annS); assert.equal(sr.j.results.length, 1, 'exact email finds');
  assert.equal((await sj('GET', '/api/friends/search?q=bob%40exam', null, annS)).j.results.length, 0, 'partial email does not');
  assert.equal((await sj('GET', '/api/friends/search?q=ann', null, annS)).j.results.length, 0, 'not yourself');
  await sj('POST', '/api/me/settings', { discoverable: false }, bobS);
  assert.equal((await sj('GET', '/api/friends/search?q=bob', null, annS)).j.results.length, 0, 'hidden when not discoverable');
  await sj('POST', '/api/me/settings', { discoverable: true }, bobS);
  // suggestions by co-player name
  assert.equal((await sj('POST', '/api/friends/suggest', { names: ['bob ray', 'Nobody'] }, annS)).j.suggestions[0].id, bobId);
  // request, accept
  assert.equal((await sj('POST', '/api/friends/request', { userId: bobId }, annS)).j.status, 'sent');
  assert.equal((await sj('GET', '/api/friends', null, bobS)).j.incoming[0].id, annId);
  assert.equal((await sj('POST', '/api/friends/respond', { userId: annId, accept: true }, bobS)).j.status, 'friend');
  const fl = (await sj('GET', '/api/friends', null, annS)).j; assert.equal(fl.friends[0].id, bobId); assert.equal(fl.friends[0].name, 'Bob Ray');
  assert.equal((await sj('GET', '/api/friends', null, bobS)).j.friends[0].handicap, '7.2', 'friends see each other\'s handicap');
  await sj('POST', '/api/friends/remove', { userId: bobId }, annS);
  assert.equal((await sj('GET', '/api/friends', null, bobS)).j.friends.length, 0, 'removed both ways');
  await sj('POST', '/api/auth/logout', {}, annS);
  assert.equal((await sj('GET', '/api/me', null, annS)).s, 401, 'logged out');
  ctl.abort(); console.log('all backend checks passed, stream events:', events.length); process.exit(0);
});
