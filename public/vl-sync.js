// Client for the VirtualLooper backend. It looks like the small "db" the app already uses
// (doc(path).get / set / onSnapshot) plus a few extras for scorer access.
(function () {
  var KEYS = 'vl.keys';
  function loadKeys() { try { return JSON.parse(localStorage.getItem(KEYS) || '{}'); } catch (e) { return {}; } }
  function saveKey(code, key) { var k = loadKeys(); k[code] = key; try { localStorage.setItem(KEYS, JSON.stringify(k)); } catch (e) { /* storage blocked */ } }
  function keyFor(code) { return loadKeys()[code] || ''; }
  function codeOf(path) { return String(path).split('/')[1].toUpperCase(); }
  function api(method, url, body, key) {
    var headers = { 'Content-Type': 'application/json' };
    if (key) headers['x-vl-key'] = key;
    return fetch(url, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || ('HTTP ' + r.status)); e.status = r.status; throw e; }
        return j;
      });
    });
  }
  function snapOf(game) {
    return { exists: !!game, data: function () { return { json: JSON.stringify(game) }; } };
  }
  var CLAIMS = 'vl.claims';
  function loadClaims() { try { return JSON.parse(localStorage.getItem(CLAIMS) || '{}'); } catch (e) { return {}; } }
  function saveClaim(code, id) { var k = loadClaims(); k[code] = id; try { localStorage.setItem(CLAIMS, JSON.stringify(k)); } catch (e) { /* storage blocked */ } }
  var SESS = 'vl.session';
  function sessTok() { try { return localStorage.getItem(SESS) || ''; } catch (e) { return ''; } }
  function setSess(t) { try { if (t) localStorage.setItem(SESS, t); else localStorage.removeItem(SESS); } catch (e) { /* storage blocked */ } }
  function aapi(method, url, body) {
    var headers = { 'Content-Type': 'application/json' };
    if (sessTok()) headers['x-vl-session'] = sessTok();
    return fetch(url, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { if (r.status === 401 && sessTok()) setSess(''); var e = new Error(j.error || ('HTTP ' + r.status)); e.status = r.status; throw e; }
        return j;
      });
    });
  }
  var account = {
    signedIn: function () { return !!sessTok(); },
    signup: function (email, password, name) { return aapi('POST', '/api/auth/signup', { email: email, password: password, name: name }).then(function (j) { setSess(j.session); return j.user; }); },
    login: function (email, password) { return aapi('POST', '/api/auth/login', { email: email, password: password }).then(function (j) { setSess(j.session); return j.user; }); },
    logout: function () { return aapi('POST', '/api/auth/logout', {}).then(function () { setSess(''); }, function () { setSess(''); }); },
    me: function () { return aapi('GET', '/api/me').then(function (j) { return j.user; }); },
    setSettings: function (s) { return aapi('POST', '/api/me/settings', s).then(function (j) { return j.user; }); },
    search: function (q) { return aapi('GET', '/api/friends/search?q=' + encodeURIComponent(q)).then(function (j) { return j.results; }); },
    suggest: function (names) { return aapi('POST', '/api/friends/suggest', { names: names }).then(function (j) { return j.suggestions; }); },
    friends: function () { return aapi('GET', '/api/friends'); },
    request: function (id) { return aapi('POST', '/api/friends/request', { userId: id }); },
    respond: function (id, accept) { return aapi('POST', '/api/friends/respond', { userId: id, accept: !!accept }); },
    remove: function (id) { return aapi('POST', '/api/friends/remove', { userId: id }); },
    doc: function () {
      return {
        get: function () { return aapi('GET', '/api/me/data').then(function (j) { return { exists: !!j.json, data: function () { return { json: j.json }; } }; }); },
        set: function (data) { return aapi('PUT', '/api/me/data', { json: data.json }); }
      };
    }
  };
  window.VLBackend = {
    account: account,
    kind: 'vl-backend',
    supportsScorers: true,
    doc: function (path) {
      var code = codeOf(path);
      return {
        get: function () {
          return api('GET', '/api/games/' + code, null, keyFor(code)).then(function (j) { return snapOf(j.game); }, function (e) {
            if (e.status === 404) return snapOf(null);
            throw e;
          });
        },
        set: function (data) {
          var game = JSON.parse(data.json);
          return api('PUT', '/api/games/' + code, { game: game }, keyFor(code)).then(function (j) {
            if (j.hostKey) saveKey(code, j.hostKey);
            return j;
          });
        },
        onSnapshot: function (cb, errCb) {
          var es = new EventSource('/api/games/' + code + '/stream');
          es.onmessage = function (ev) {
            try { cb(snapOf(JSON.parse(ev.data).game)); } catch (e) { /* ignore a bad frame */ }
          };
          es.onerror = function () { /* EventSource reconnects by itself */ if (errCb && es.readyState === 2) errCb(new Error('stream closed')); };
          return function () { es.close(); };
        }
      };
    },
    // host: make a scorer link token for one player
    grantScorer: function (code, playerId, label, group) {
      return api('POST', '/api/games/' + code.toUpperCase() + '/scorers', { playerId: playerId, label: label, group: group == null ? null : group }, keyFor(code.toUpperCase())).then(function (j) { return j.token; });
    },
    revokeScorer: function (code, tok) {
      return api('DELETE', '/api/games/' + code.toUpperCase() + '/scorers/' + tok, null, keyFor(code.toUpperCase()));
    },
    // host: remove a game from the server
    removeGame: function (code) {
      code = String(code).toUpperCase();
      return api('DELETE', '/api/games/' + code, null, keyFor(code));
    },
    // joiner: ask the host for scoring access as a player already in the game
    requestScoring: function (code, playerId, label) {
      code = code.toUpperCase();
      return api('POST', '/api/games/' + code + '/claims', { playerId: playerId, label: label }).then(function (j) { saveClaim(code, j.claimId); return j; });
    },
    claimStatus: function (code) {
      code = code.toUpperCase();
      var id = loadClaims()[code];
      if (!id) return Promise.resolve({ status: 'waiting' }); // claim id not saved yet (request still in flight)
      return api('GET', '/api/games/' + code + '/claims/' + id).then(function (j) {
        if (j.status === 'approved' && j.token) saveKey(code, j.token);
        return j;
      }, function (e) { if (e.status === 404) return { status: 'none' }; throw e; });
    },
    // host: see and answer requests
    listClaims: function (code) { code = code.toUpperCase(); return api('GET', '/api/games/' + code + '/claims', null, keyFor(code)); },
    approveClaim: function (code, id) { code = code.toUpperCase(); return api('POST', '/api/games/' + code + '/claims/' + id + '/approve', {}, keyFor(code)); },
    denyClaim: function (code, id) { code = code.toUpperCase(); return api('POST', '/api/games/' + code + '/claims/' + id + '/deny', {}, keyFor(code)); },
    useKey: function (code, tok) { saveKey(code.toUpperCase(), tok); },
    hasKey: function (code) { return !!keyFor(code.toUpperCase()); },
    origin: location.origin
  };
})();
