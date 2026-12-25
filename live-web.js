/*
 * live-web.js  -  the website version of LiveSync.java (BD Grid Map app).
 * Same Firebase project, same database layout, same rules, so the app and the website see each other:
 *   shares/<secret>                      live-location link
 *   devices/<uid>/<deviceId>             "My devices"
 *   trails/<uid>/<deviceId>/<yyyymmdd>/<t>   timeline
 *   invites/<code>, grants/<owner>/<uid>, watching/<uid>/<owner>
 * It offers the same calls the Android bridge offers (liveState / liveCall / liveShareText) and answers through
 * window.liveResult(op, ok, payload), exactly like the app.
 * A browser can only send positions while this page stays open (screen on).
 */
(function () {
  'use strict';

  var API_KEY = 'AIzaSyAiW8lsp4S6W15IGSqF5PE4c7CeNtWigqk';                  // Firebase console > Project settings > General > Web API Key (not a secret)
  var DB_URL = 'https://bdgridmappro-default-rtdb.asia-southeast1.firebasedatabase.app';
  // Address of YOUR token server (Google Apps Script web app, see docs/STEP1_SETUP_SIMPLE.txt). Empty = payments OFF, everything free.
  var PAY_API_URL = 'https://script.google.com/macros/s/AKfycbyeZf9OS2FVrV0gHZtniKM3EOgX1gwVhABxJNPZ4tUc1eQniTxF3K9z3QBdBBgm7B0p/exec';
  var TRAIL_KEEP_DAYS = 30;
  var SHARE_EVERY_MS = 10000, DEVICE_EVERY_MS = 60000, MAX_SHARE_MS = 24 * 3600 * 1000;
  var AUTH = 'https://identitytoolkit.googleapis.com/v1/accounts:';
  var REFRESH = 'https://securetoken.googleapis.com/v1/token';
  var PKEY = 'bdweb_live_v1';

  // ---------------------------------------------------------------- tiny storage ("SharedPreferences")
  var P = {};
  try { P = JSON.parse(localStorage.getItem(PKEY) || '{}') || {}; } catch (e) { P = {}; }
  function save() { try { localStorage.setItem(PKEY, JSON.stringify(P)); } catch (e) { } }
  function pget(k, d) { return P[k] === undefined ? d : P[k]; }
  function pset(k, v) { P[k] = v; save(); }
  function pdel() { for (var i = 0; i < arguments.length; i++) delete P[arguments[i]]; save(); }

  // ---------------------------------------------------------------- http
  function HttpEx(code, body) { this.code = code; this.body = body; this.isHttp = true; }
  function UserEx(msg) { this.msg = msg; this.isUser = true; }

  function http(method, url, body, contentType) {
    var opt = { method: method, headers: {}, cache: 'no-store' };
    if (body != null) { opt.body = body; opt.headers['Content-Type'] = contentType; }
    return fetch(url, opt).then(function (r) {
      return r.text().then(function (text) {
        if (r.status >= 400) throw new HttpEx(r.status, text);
        return text;
      });
    });
  }

  function friendly(e) {
    if (e && e.isUser) return e.msg;
    if (e && e.isHttp) {
      var m = '';
      try { m = JSON.parse(e.body).error.message || ''; } catch (x) { }
      if (m.indexOf('EMAIL_EXISTS') === 0) return 'This email already has an account - use Sign in.';
      if (/^(INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND)/.test(m)) return 'Wrong email or password.';
      if (m.indexOf('WEAK_PASSWORD') === 0) return 'Password must be at least 6 characters.';
      if (/^(INVALID_EMAIL|MISSING_EMAIL)/.test(m)) return 'Please type a valid email address.';
      if (m.indexOf('MISSING_PASSWORD') === 0) return 'Please type your password.';
      if (m.indexOf('TOO_MANY_ATTEMPTS') === 0) return 'Too many tries - wait a few minutes and try again.';
      if (/^(OPERATION_NOT_ALLOWED|CONFIGURATION_NOT_FOUND)/.test(m)) return 'Sign-in method is not turned on in Firebase (Authentication > Sign-in method).';
      if (m.indexOf('API key not valid') === 0 || m.indexOf('API_KEY') >= 0) return 'The Firebase API key is wrong.';
      if (/referer|referrer/i.test(m)) return 'This website address is not allowed for the Firebase API key (Google Cloud Console > Credentials > add this website).';
      if (e.code === 401 || e.code === 403) return 'The server refused this (check the database rules in Firebase).';
      if (e.code === 404) return 'Database address is wrong.';
      return 'Server error ' + e.code + (m ? ' (' + m + ')' : '');
    }
    return 'No internet connection, or the server could not be reached.';
  }

  function enc(s) { return encodeURIComponent(s); }
  function newToken(bytes) {
    var a = new Uint8Array(bytes);
    crypto.getRandomValues(a);
    var s = '';
    for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function r6(v) { return Math.round(v * 1e6) / 1e6; }

  // ---------------------------------------------------------------- auth sessions: "s" = share (hidden anonymous), "u<uid>" = accounts
  function saveSession(ns, j, email) {
    var expIn = parseInt(j.expiresIn || j.expires_in || '3600', 10) || 3600;
    var rt = j.refreshToken || j.refresh_token || '', idt = j.idToken || j.id_token || '', uid = j.localId || j.user_id || '';
    if (rt) P[ns + '_rt'] = rt;
    P[ns + '_idt'] = idt;
    P[ns + '_idexp'] = Date.now() + expIn * 1000 - 60000;
    if (uid) P[ns + '_uid'] = uid;
    if (email != null) P[ns + '_email'] = email;
    save();
  }
  function clearSession(ns) { pdel(ns + '_rt', ns + '_idt', ns + '_idexp', ns + '_uid', ns + '_email', ns + '_name', ns + '_mon', 'pro_' + ns.slice(1) + '_until', 'pro_' + ns.slice(1) + '_plan'); }

  function authPost(op, body) {
    return http('POST', AUTH + op + '?key=' + enc(API_KEY), JSON.stringify(body), 'application/json').then(JSON.parse);
  }

  var refreshing = {};
  function idToken(ns) {
    var idt = pget(ns + '_idt', '');
    if (idt && Date.now() < pget(ns + '_idexp', 0)) return Promise.resolve(idt);
    var rt = pget(ns + '_rt', '');
    if (!rt) return Promise.resolve(null);
    if (refreshing[ns]) return refreshing[ns];
    refreshing[ns] = http('POST', REFRESH + '?key=' + enc(API_KEY), 'grant_type=refresh_token&refresh_token=' + enc(rt), 'application/x-www-form-urlencoded')
      .then(function (res) { saveSession(ns, JSON.parse(res), null); delete refreshing[ns]; return pget(ns + '_idt', ''); })
      .catch(function (h) {
        delete refreshing[ns];
        if (h && h.isHttp && (h.code === 400 || h.code === 401)) clearSession(ns);
        throw h;
      });
    return refreshing[ns];
  }

  function shareToken() {
    return idToken('s').then(function (t) {
      if (t) return t;
      return authPost('signUp', { returnSecureToken: true }).then(function (j) { saveSession('s', j, ''); return pget('s_idt', ''); });
    });
  }

  // ---- several accounts
  function nsOf(uid) { return 'u' + uid; }
  function accList() { return String(pget('acc_list', '')).split(',').filter(function (x) { return x; }); }
  function setAccList(l) { pset('acc_list', l.join(',')); }
  // "mon" accounts = the e-mail + password of a device I MONITOR (not my own sign-in); used only to read that device
  function isMon(uid) { return !!pget(nsOf(uid) + '_mon', false); }
  function ownList() { return accList().filter(function (u) { return !isMon(u); }); }
  function proUntil() { var m = 0; ownList().forEach(function (u) { m = Math.max(m, pget('pro_' + u + '_until', 0)); }); return m; }
  function activeUid() { var l = ownList(), a = pget('active_uid', ''); if (l.indexOf(a) >= 0) return a; return l.length ? l[0] : ''; }
  function emailOf(uid) { return uid ? pget(nsOf(uid) + '_email', '') : ''; }
  function needActive() { var a = activeUid(); if (!a) throw new UserEx('Please sign in first.'); return a; }

  function removeAccount(uid) {
    var reps = repList().filter(function (x) { return x !== uid; });
    var l = accList().filter(function (x) { return x !== uid; });
    setAccList(l);
    setRepList(reps);
    clearSession(nsOf(uid));
    if (uid === pget('active_uid', '')) P.active_uid = l.length ? l[0] : '';
    save();
  }
  function tokenFor(uid) {
    return idToken(nsOf(uid)).then(function (t) {
      if (!t) { removeAccount(uid); throw new UserEx('An account was signed out (its session ended). Please sign in again.'); }
      return t;
    });
  }
  function addAccount(uid, session, email, mon) {
    saveSession(nsOf(uid), session, email);
    var l = accList();
    if (l.indexOf(uid) < 0) { l.push(uid); setAccList(l); }
    if (mon) pset(nsOf(uid) + '_mon', true);                         // a monitored device: never becomes "my" account
    else { pdel(nsOf(uid) + '_mon'); pset('active_uid', uid); }
  }

  // ---------------------------------------------------------------- database (Realtime Database REST)
  function dbq(method, path, query, json, idt) {
    return http(method, DB_URL + '/' + path + '.json?auth=' + enc(idt) + query, json, 'application/json');
  }
  function db(method, path, json, idt) { return dbq(method, path, '', json, idt); }
  function mapToArray(raw, keyName) {
    var out = [];
    if (!raw || !raw.trim() || raw.trim() === 'null') return out;
    var all = JSON.parse(raw);
    Object.keys(all).forEach(function (k) {
      var d = all[k];
      if (d && typeof d === 'object') { d[keyName] = k; out.push(d); }
    });
    return out;
  }

  // ---------------------------------------------------------------- track lines (timeline)
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  function dayKey(t) { var d = new Date(t); return '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()); }
  function meters(la1, lo1, la2, lo2) {
    var dx = (lo2 - lo1) * 111320.0 * Math.cos(((la1 + la2) / 2) * Math.PI / 180), dy = (la2 - la1) * 110540.0;
    return Math.sqrt(dx * dx + dy * dy);
  }
  var lastTrailLat = 0, lastTrailLon = 0, lastTrailT = 0, lastCleanDay = {}, lastTrailUids = {};

  // standing still = 1 point per 5 minutes; decided ONCE per fix so every account gets the same points
  function trailDue(lat, lon) { return !(lastTrailT !== 0 && meters(lastTrailLat, lastTrailLon, lat, lon) < 15 && Date.now() - lastTrailT < 300000); }
  function trailMark(lat, lon) { lastTrailLat = lat; lastTrailLon = lon; lastTrailT = Date.now(); }
  function trailPoint(idt, uid, lat, lon, t) {
    return db('PUT', 'trails/' + uid + '/' + deviceId() + '/' + dayKey(t) + '/' + t, JSON.stringify({ a: r6(lat), o: r6(lon), t: t }), idt);
  }
  function trailCleanup(idt, uid) {
    if (TRAIL_KEEP_DAYS <= 0) return Promise.resolve();
    var today = dayKey(Date.now());
    if (lastCleanDay[uid] === today) return Promise.resolve();
    lastCleanDay[uid] = today;
    var c = new Date(); c.setDate(c.getDate() - TRAIL_KEEP_DAYS);
    var cutoff = dayKey(c.getTime());
    return dbq('GET', 'trails/' + uid + '/' + deviceId(), '&shallow=true', null, idt).then(function (raw) {
      if (!raw || raw.trim() === 'null') return;
      var days = Object.keys(JSON.parse(raw)), jobs = [];
      days.forEach(function (d) { if (d < cutoff) jobs.push(db('DELETE', 'trails/' + uid + '/' + deviceId() + '/' + d, null, idt)); });
      return Promise.all(jobs);
    });
  }
  function newCode(len) {
    len = len || 10;
    var alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', a = new Uint8Array(len), s = '';
    crypto.getRandomValues(a);
    for (var i = 0; i < len; i++) s += alphabet.charAt(a[i] % alphabet.length);
    return s;
  }

  // ---------------------------------------------------------------- this browser as a "device"
  function deviceId() {
    var id = pget('dev_id', '');
    if (!id) { id = newToken(9); pset('dev_id', id); }
    return id;
  }
  function defaultName() {
    var ua = navigator.userAgent || '', m = ua.match(/\(([^)]+)\)/), what = 'Web browser';
    if (/Android/i.test(ua)) { var b = ua.match(/Android[^;]*;\s*([^;)]+)/); what = b ? b[1].trim() : 'Android (web)'; }
    else if (/iPhone|iPad/i.test(ua)) what = 'iPhone (web)';
    else if (/Windows/i.test(ua)) what = 'Windows (web)';
    else if (/Mac/i.test(ua)) what = 'Mac (web)';
    else if (/Linux/i.test(ua)) what = 'Linux (web)';
    return what + ' - web';
  }
  var batteryPct = -1;
  try { if (navigator.getBattery) navigator.getBattery().then(function (b) { batteryPct = Math.round(b.level * 100); b.addEventListener('levelchange', function () { batteryPct = Math.round(b.level * 100); }); }); } catch (e) { }

  // ---------------------------------------------------------------- position upload (called from the page on every GPS fix)
  var lastFix = null, lastShareUp = 0, lastDeviceUp = 0, uploading = false;

  function isSharing() { return !!pget('share_tok', '') && Date.now() < pget('share_exp', 0); }
  // The accounts this browser reports to: one phone / browser can report to SEVERAL accounts at the same time.
  function repList() {
    var accs = accList(), out = [];
    String(pget('rep_uids', '')).split(',').forEach(function (x) { if (x && accs.indexOf(x) >= 0 && out.indexOf(x) < 0) out.push(x); });
    var old = pget('rep_uid', '');                       // saved by an older version: one account
    if (!out.length && pget('dev_on', false) && old && accs.indexOf(old) >= 0) out.push(old);
    return out;
  }
  function setRepList(l) { P.rep_uids = l.join(','); P.dev_on = l.length > 0; delete P.rep_uid; save(); }
  function isSelf() { return !!pget('self_on', false); }
  function isReporting() { return repList().length > 0 || isSelf(); }

  function onFix(lat, lon, acc, speed, bearing, fixTime) {
    try {
      lat = +lat; lon = +lon; acc = +acc || 0; speed = (speed == null || isNaN(speed)) ? 0 : +speed;
      bearing = (bearing == null || isNaN(bearing)) ? -1 : +bearing;
      fixTime = fixTime ? +fixTime : Date.now();
      lastFix = { lat: lat, lon: lon, acc: acc, speed: speed, bearing: bearing, t: fixTime };
      if (acc > 200) return;
      var now = Date.now(), tok = pget('share_tok', ''), doShare = false;
      if (tok) {
        if (now > pget('share_exp', 0)) { stopShare(null); }
        else if (now - lastShareUp >= SHARE_EVERY_MS) doShare = true;
      }
      var doDev = isReporting() && now - lastDeviceUp >= DEVICE_EVERY_MS;
      if (!doShare && !doDev) return;
      if (uploading) return;
      uploading = true;
      var job = Promise.resolve();
      if (doShare) {
        lastShareUp = Date.now();
        job = job.then(function () {
          return shareToken().then(function (idt) {
            var o = {
              owner: pget('s_uid', ''), name: pget('share_name', ''), lat: r6(lat), lon: r6(lon),
              acc: Math.round(acc), spd: Math.round(speed * 10) / 10, brg: bearing >= 0 ? Math.round(bearing) : -1,
              t: fixTime, exp: pget('share_exp', 0)
            };
            return db('PUT', 'shares/' + tok, JSON.stringify(o), idt);
          });
        }).catch(function () { });
      }
      if (doDev) {
        lastDeviceUp = Date.now();
        job = job.then(function () {
          var due = trailDue(lat, lon), targets = repList().map(function (u) { return { uid: u, self: false }; });
          if (isSelf() && pget('s_uid', '')) targets.push({ uid: pget('s_uid', ''), self: true });      // this browser's own identity (tracked phone, no account)
          if (due) lastTrailUids = {};
          return targets.reduce(function (chain, tg) {
            var uid = tg.uid;
            return chain.then(function () {
              return (tg.self ? shareToken() : idToken(nsOf(uid))).then(function (idt) {
                if (!idt) return;
                var o = { name: tg.self ? pget('self_name', defaultName()) : pget('dev_name', defaultName()), model: defaultName(), lat: r6(lat), lon: r6(lon), acc: Math.round(acc), t: fixTime, bat: batteryPct };
                return db('PUT', 'devices/' + uid + '/' + deviceId(), JSON.stringify(o), idt)
                  .then(function () { if (due || !lastTrailUids[uid]) return trailPoint(idt, uid, lat, lon, fixTime).then(function () { lastTrailUids[uid] = true; }); })
                  .then(function () { return trailCleanup(idt, uid); });
              }).catch(function () { });                     // one account failing must not stop the others
            });
          }, Promise.resolve()).then(function () { if (due) trailMark(lat, lon); });
        }).catch(function () { });
      }
      job.then(function () { uploading = false; }, function () { uploading = false; });
    } catch (e) { uploading = false; }
  }
  function kick() {
    lastShareUp = 0; lastDeviceUp = 0;
    if (lastFix) onFix(lastFix.lat, lastFix.lon, lastFix.acc, lastFix.speed, lastFix.bearing, lastFix.t);
  }

  // keep the screen on while sharing / reporting (a browser cannot send positions with the screen off)
  var wake = null;
  function wakeUpdate() {
    try {
      var need = isSharing() || isReporting();
      if (need && !wake && navigator.wakeLock) {
        navigator.wakeLock.request('screen').then(function (w) { wake = w; w.addEventListener('release', function () { wake = null; }); }).catch(function () { });
      } else if (!need && wake) { wake.release(); wake = null; }
    } catch (e) { }
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') wakeUpdate(); });
  setInterval(wakeUpdate, 20000);

  // ---------------------------------------------------------------- share start / stop
  function siteUrl() { return location.href.replace(/[?#].*$/, '').replace(/[^\/]*$/, ''); }
  function viewerBase() { return siteUrl() + 'view.html'; }

  var expiryTimer = null;
  function scheduleExpiry() {                     // the link removes itself when its time is reached (server record deleted)
    clearTimeout(expiryTimer);
    if (!pget('share_tok', '')) return;
    expiryTimer = setTimeout(function () {
      if (pget('share_tok', '') && Date.now() >= pget('share_exp', 0)) stopShare(function () { deliver('stopshare', true, stateSafe()); });
      else scheduleExpiry();
    }, Math.max(0, pget('share_exp', 0) - Date.now()) + 500);
  }

  function startShare(name, minutes) {
    var ms = Math.max(1, Math.min(minutes, MAX_SHARE_MS / 60000)) * 60000;
    var before = isSharing() ? new Promise(function (res) { stopShare(function () { res(); }); }) : Promise.resolve();
    return before.then(shareToken).then(function (idt) {
      var tok = newToken(18), exp = Date.now() + ms, nm = (name || '').trim();
      var o = { owner: pget('s_uid', ''), name: nm, t: Date.now(), exp: exp };
      return db('PUT', 'shares/' + tok, JSON.stringify(o), idt).then(function () {
        P.share_tok = tok; P.share_exp = exp; P.share_name = nm; save();
        scheduleExpiry(); kick(); wakeUpdate();
        return stateJson();
      });
    });
  }
  function stopShare(cb) {
    var tok = pget('share_tok', '');
    pdel('share_tok', 'share_exp', 'share_name');
    scheduleExpiry(); wakeUpdate();
    if (!tok) { if (cb) cb(true, stateSafe()); return; }
    shareToken().then(function (idt) { return db('DELETE', 'shares/' + tok, null, idt); }).catch(function () { }).then(function () { if (cb) cb(true, stateSafe()); });
  }

  // ---------------------------------------------------------------- state for the page
  function stateJson() {
    var act = activeUid(), reps = repList(), accs = accList().map(function (uid) {
      return { uid: uid, email: emailOf(uid), name: pget(nsOf(uid) + '_name', ''), mon: isMon(uid), active: uid === act, rep: reps.indexOf(uid) >= 0 };
    });
    var o = {
      configured: API_KEY.indexOf('PASTE_') !== 0, accounts: accs, activeUid: act, signedIn: accList().length > 0, email: emailOf(act),
      repEmail: reps.map(emailOf).join(', '), deviceId: deviceId(), deviceName: pget('dev_name', defaultName()),
      devOn: reps.length > 0, sharing: isSharing(),
      selfOn: isSelf(), selfName: pget('self_name', defaultName()), siteUrl: siteUrl(), payConfigured: !!PAY_API_URL, proUntil: proUntil()
    };
    if (pget('pend_email', '') && pget('p_rt', '')) o.pending = { email: pget('pend_email', ''), name: pget('pend_name', '') };
    o.signupDone = pget('signup_done', '');
    if (isSelf() && pget('self_code_exp', 0) > Date.now()) { o.selfCode = pget('self_code', ''); o.selfCodeExp = pget('self_code_exp', 0); }
    if (o.sharing) {
      o.shareExp = pget('share_exp', 0); o.shareName = pget('share_name', '');
      o.shareUrl = viewerBase() + '?s=' + pget('share_tok', '');
    }
    var watching = false; try { watching = (typeof gpsWatchId !== 'undefined' && gpsWatchId !== null); } catch (e) { }
    o.tracking = watching; o.hasFix = !!lastFix;
    return JSON.stringify(o);
  }
  function stateSafe() { try { return stateJson(); } catch (e) { return '{}'; } }

  // ---------------------------------------------------------------- operations
  function devicesOf(viaUid, ownerUid, own) {
    return tokenFor(viaUid).then(function (idt) { return db('GET', 'devices/' + ownerUid, null, idt); }).then(function (raw) {
      var arr = mapToArray(raw, 'id');
      arr.forEach(function (d) { d.me = own && d.id === deviceId(); });
      return arr;
    });
  }

  // pairing code of a tracked phone: 8 characters, valid 10 minutes; whoever types it becomes a monitor of this phone
  function createPairingCode() {
    return shareToken().then(function (idt) {
      var uid = pget('s_uid', ''), old = pget('self_code', '');
      var del = old ? db('DELETE', 'invites/' + old, null, idt).catch(function () { }) : Promise.resolve();
      return del.then(function () {
        var code = newCode(8), exp = Date.now() + 10 * 60000;
        return db('PUT', 'invites/' + code, JSON.stringify({ owner: uid, email: pget('self_name', defaultName()), exp: exp }), idt)
          .then(function () { P.self_code = code; P.self_code_exp = exp; save(); });
      });
    });
  }

  function joinWithCode(me, rawCode) {
    var c = String(rawCode || '').trim().toUpperCase().replace(/ /g, '').replace(/-/g, '');
    if (c.length < 6 || !/^[A-Z0-9]+$/.test(c)) throw new UserEx('Please type the code you were given.');
    return tokenFor(me).then(function (idt) {
      return db('GET', 'invites/' + c, null, idt).then(function (raw) {
        if (!raw || raw.trim() === 'null') throw new UserEx('Code not found or expired.');
        var inv = JSON.parse(raw), now = Date.now();
        if ((inv.exp || 0) < now) throw new UserEx('This code has expired. Ask for a new one.');
        var owner = inv.owner || '';
        if (!owner || owner === me) throw new UserEx('That is your own code.');
        var label = emailOf(me) || ('Code monitor - ' + defaultName());
        return db('PUT', 'grants/' + owner + '/' + me, JSON.stringify({ t: now, email: label, code: c }), idt)
          .then(function () { return db('PUT', 'watching/' + me + '/' + owner, JSON.stringify({ t: now, email: inv.email || '' }), idt); })
          .then(function () { return 'Added. You can now see ' + (inv.email || 'this phone') + '.'; });
      });
    });
  }

  // ---- token server (Google Apps Script). The server checks the Firebase sign-in; this page never decides who is paid.
  function payFetch(method, body) {
    var opt = method === 'GET' ? { cache: 'no-store' } : { method: 'POST', body: JSON.stringify(body) };   // text/plain on purpose: no CORS pre-check
    return fetch(method === 'GET' ? PAY_API_URL + (PAY_API_URL.indexOf('?') < 0 ? '?' : '&') + 'action=config' : PAY_API_URL, opt)
      .then(function (r) { return r.text(); })
      .then(function (t) {
        try { return JSON.parse(t); }
        catch (e) { throw new UserEx('The payment server did not answer correctly. Check PAY_API_URL in live-web.js and that the web app is deployed for "Anyone".'); }
      });
  }
  function payCall(action, extra) {
    if (!PAY_API_URL) throw new UserEx('Payments are not set up yet.');
    if (!ownList().length) throw new UserEx('Please sign in with your email first (Sign in row).');
    var uid = activeUid();
    return tokenFor(uid).then(function (idt) {
      var b = {}; Object.keys(extra || {}).forEach(function (k) { b[k] = extra[k]; });
      b.action = action; b.idToken = idt;
      return payFetch('POST', b);
    }).then(function (r) {
      if (!r.ok) throw new UserEx(r.error || 'Server error.');
      if (r.until !== undefined) { P['pro_' + uid + '_until'] = r.until; P['pro_' + uid + '_plan'] = r.plan || ''; save(); }
      return JSON.stringify(r);
    });
  }

  function execOp(op, a) {
    switch (op) {
      case 'startshare':
        return startShare(a.name || '', a.minutes || 60);

      case 'signup': {                     // (older versions) plain sign-up without verification
        var em0 = (a.email || '').trim();
        return authPost('signUp', { email: em0, password: a.pw || '', returnSecureToken: true })
          .then(function (r) { addAccount(r.localId, r, r.email || em0); return stateJson(); });
      }
      case 'register': {                   // sign up: first name, last name, email, password -> a verification link is e-mailed
        var fn = (a.first || '').trim(), ln = (a.last || '').trim(), rem = (a.email || '').trim(), rpw = a.pw || '';
        if (!fn || !ln) throw new UserEx('Please type your first name and last name.');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(rem)) throw new UserEx('Please type a valid email address.');
        if (rpw.length < 6) throw new UserEx('Password must be at least 6 characters.');
        var full = fn + ' ' + ln;
        return authPost('signUp', { email: rem, password: rpw, returnSecureToken: true }).then(function (r) {
          return authPost('update', { idToken: r.idToken, displayName: full, returnSecureToken: true })
            .then(function (r2) { return r2.idToken ? r2 : r; }, function () { return r; });
        }).then(function (r) {
          saveSession('p', r, rem);                     // "p" = the sign-up that waits for the e-mail to be confirmed
          P.pend_email = rem; P.pend_name = full; delete P.signup_done; save();
          return authPost('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken: r.idToken }).then(function () { return stateJson(); }, function (e) {
            throw new UserEx('Account created, but the verification email could not be sent: ' + friendly(e) + ' Press Resend link.');
          });
        });
      }
      case 'monitoremail': {                // e-mail + password OF THE DEVICE I WANT TO MONITOR (not my own sign-in)
        var mem = (a.email || '').trim(), mpw = a.pw || '';
        if (!mem || !mpw) throw new UserEx('Please type the email and the password of the device you want to monitor.');
        return authPost('signInWithPassword', { email: mem, password: mpw, returnSecureToken: true }).then(function (r) {
          var muid = r.localId;
          if (accList().indexOf(muid) >= 0) throw new UserEx(isMon(muid) ? 'This device is already in your monitoring list.' : 'That is your own account, not another device.');
          addAccount(muid, r, r.email || mem, true);
          return db('GET', 'devices/' + muid, null, r.idToken).then(function (raw) {
            var n = mapToArray(raw, 'id').length;
            return JSON.stringify({ msg: 'Added ' + mem + ': ' + (n === 0 ? 'no device has reported yet.' : n + (n === 1 ? ' device.' : ' devices.')), uid: muid });
          });
        });
      }
      case 'payconfig':                    // prices, payment numbers and "is the paywall on" from YOUR token server
        if (!PAY_API_URL) throw new UserEx('Payments are not set up yet.');
        return payFetch('GET', null).then(function (r) { return JSON.stringify(r); });
      case 'paystatus': return payCall('status', {});          // am I Pro? + my payment requests
      case 'payrequest': return payCall('request', a);         // "I have paid" (plan, method, trxid, phone)
      case 'redeem': return payCall('redeem', a);              // a token (made by you) unlocks Pro
      case 'updateprofile': {              // edit profile (pen): the name is kept in the sign-in account
        var pu = a.uid || needActive(), pnm = (a.name || '').trim();
        if (accList().indexOf(pu) < 0) throw new UserEx('Unknown account.');
        if (!pnm || pnm.length > 60) throw new UserEx('Please type your first name and last name.');
        return tokenFor(pu).then(function (idt) { return authPost('update', { idToken: idt, displayName: pnm, returnSecureToken: true }); })
          .then(function (r) { saveSession(nsOf(pu), r, emailOf(pu)); P[nsOf(pu) + '_name'] = pnm; save(); return stateJson(); });
      }
      case 'resendverify':
        return idToken('p').then(function (idt) {
          if (!idt) throw new UserEx('Please sign in again to get a new verification link.');
          return authPost('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken: idt });
        }).then(function () { return 'A new verification link was sent. Check your inbox (and spam).'; });
      case 'confirmverify':                // "Confirm sign up": is the e-mail address verified now?
        return idToken('p').then(function (idt) {
          if (!idt) throw new UserEx('Please sign in again.');
          return authPost('lookup', { idToken: idt });
        }).then(function (lu) {
          var u = (lu.users && lu.users[0]) || {};
          if (!u.emailVerified) throw new UserEx('Not verified yet. Open the email we sent (check spam), tap the link, then press Confirm sign up again.');
          var pe = pget('pend_email', '');
          clearSession('p'); delete P.pend_email; delete P.pend_name; P.signup_done = pe; save();
          return stateJson();
        });
      case 'cancelsignup':
        clearSession('p'); delete P.pend_email; delete P.pend_name; save();
        return stateJson();
      case 'signin': {                     // only a VERIFIED e-mail can sign in
        var em = (a.email || '').trim();
        if (!em) throw new UserEx('Please type your email.');
        return authPost('signInWithPassword', { email: em, password: a.pw || '', returnSecureToken: true }).then(function (r) {
          return authPost('lookup', { idToken: r.idToken }).then(function (lu) {
            var u = (lu.users && lu.users[0]) || {};
            if (!u.emailVerified) {
              saveSession('p', r, em); P.pend_email = em; P.pend_name = u.displayName || ''; save();
              throw new UserEx('Please verify your email first. We sent you a link - open it (check spam), then press Confirm sign up below.');
            }
            addAccount(r.localId, r, r.email || em);
            P[nsOf(r.localId) + '_name'] = u.displayName || ''; delete P.signup_done;
            var rr = repList(); if (rr.indexOf(r.localId) < 0) { rr.push(r.localId); setRepList(rr); }       // signed in on this phone = findable with this email + password (like Find Hub)
            kick(); wakeUpdate();
            if (em.toLowerCase() === String(pget('pend_email', '')).toLowerCase()) { clearSession('p'); delete P.pend_email; delete P.pend_name; }
            save();
            return stateJson();
          });
        });
      }
      case 'reset':
        return authPost('sendOobCode', { requestType: 'PASSWORD_RESET', email: (a.email || '').trim() })
          .then(function () { return 'Password reset email sent. Check your inbox (and spam).'; });

      case 'setactive': {
        var uid = a.uid || '';
        if (accList().indexOf(uid) < 0) throw new UserEx('Unknown account.');
        pset('active_uid', uid);
        return stateJson();
      }
      case 'signout': {
        var u = a.uid || activeUid();
        if (accList().indexOf(u) < 0) return stateJson();
        var step = Promise.resolve();
        if (repList().indexOf(u) >= 0) step = tokenFor(u).then(function (idt) { return db('DELETE', 'devices/' + u + '/' + deviceId(), null, idt); }).catch(function () { });
        return step.then(function () { removeAccount(u); wakeUpdate(); return stateJson(); });
      }
      case 'delete': {
        var du = a.uid || activeUid();
        if (accList().indexOf(du) < 0) throw new UserEx('Unknown account.');
        return tokenFor(du).then(function (idt) {
          var ig = function (p) { return p.catch(function () { }); };
          return ig(db('DELETE', 'devices/' + du, null, idt))
            .then(function () { return ig(db('DELETE', 'trails/' + du, null, idt)); })
            .then(function () {
              return ig(dbq('GET', 'grants/' + du, '&shallow=true', null, idt).then(function (gr) {
                if (!gr || gr.trim() === 'null') return;
                return Promise.all(Object.keys(JSON.parse(gr)).map(function (k) { return db('DELETE', 'grants/' + du + '/' + k, null, idt); }));
              }));
            })
            .then(function () { return ig(db('DELETE', 'watching/' + du, null, idt)); })
            .then(function () { return authPost('delete', { idToken: idt }); })
            .then(function () { removeAccount(du); wakeUpdate(); return stateJson(); });
        });
      }
      case 'setdevice': {                  // "Report this phone" on / off for ONE account (uid) or for ALL ("*"); the others stay as they are
        var nm = (a.name || '').trim(), on = !!a.on, target = a.uid || '', accs0 = ownList(), reps = repList(), targets = [];
        if (target === '*') targets = accs0.slice(); else targets = [target || needActive()];
        targets.forEach(function (t) { if (accs0.indexOf(t) < 0) throw new UserEx('Unknown account.'); });
        P.dev_name = nm || defaultName();
        if (on) targets.forEach(function (t) { if (reps.indexOf(t) < 0) reps.push(t); });
        else reps = reps.filter(function (x) { return targets.indexOf(x) < 0; });
        setRepList(reps);
        if (on) kick();
        wakeUpdate();
        return stateJson();
      }
      case 'devices': {
        var accs = accList();
        return Promise.all(accs.map(function (uid) {
          var mon = isMon(uid);
          return devicesOf(uid, uid, !mon).then(function (devs) { return { owner: uid, via: uid, own: !mon, mon: mon, email: emailOf(uid), devices: devs }; })
            .catch(function (e) { return { owner: uid, via: uid, own: !mon, mon: mon, email: emailOf(uid), devices: [], err: friendly(e) }; });   // show the other accounts anyway
        })).then(function (g) { return JSON.stringify(g); });
      }
      case 'shared': {
        var seen = accList().slice(), out = [];
        return ownList().reduce(function (chain, me) {
          return chain.then(function () {
            return tokenFor(me).then(function (idt) {
              return db('GET', 'watching/' + me, null, idt).then(function (raw) {
                var owners = mapToArray(raw, 'uid');
                return owners.reduce(function (c2, w) {
                  return c2.then(function () {
                    if (seen.indexOf(w.uid) >= 0) return;
                    return devicesOf(me, w.uid, false).then(function (devs) {
                      out.push({ owner: w.uid, via: me, own: false, email: w.email || '', devices: devs });
                      seen.push(w.uid);
                    }).catch(function (h) {
                      if (h && h.isHttp && (h.code === 401 || h.code === 403)) return db('DELETE', 'watching/' + me + '/' + w.uid, null, idt).catch(function () { });
                      throw h;
                    });
                  });
                }, Promise.resolve());
              });
            });
          });
        }, Promise.resolve()).then(function () { return JSON.stringify(out); });
      }
      case 'removedev': {
        var via = a.via || activeUid(), id = a.id || '';
        if (!via || !id) throw new UserEx('Please sign in first.');
        return tokenFor(via).then(function (idt) {
          return db('DELETE', 'devices/' + via + '/' + id, null, idt)
            .then(function () { return db('DELETE', 'trails/' + via + '/' + id, null, idt).catch(function () { }); })
            .then(function () { return 'ok'; });
        });
      }
      case 'invite': {
        var ia = needActive(), code = newCode(), exp = Date.now() + 24 * 3600 * 1000 - 60000;
        return tokenFor(ia).then(function (idt) {
          return db('PUT', 'invites/' + code, JSON.stringify({ owner: ia, email: emailOf(ia), exp: exp }), idt);
        }).then(function () { return JSON.stringify({ code: code, exp: exp }); });
      }
      case 'viewers': {
        var va = needActive();
        return tokenFor(va).then(function (idt) { return db('GET', 'grants/' + va, null, idt); }).then(function (raw) { return JSON.stringify(mapToArray(raw, 'uid')); });
      }
      case 'rmviewer': {
        var ra = needActive();
        return tokenFor(ra).then(function (idt) { return db('DELETE', 'grants/' + ra + '/' + (a.uid || 'x'), null, idt); }).then(function () { return 'ok'; });
      }
      case 'join': {
        var jw = a.uid || needActive();
        if (accList().indexOf(jw) < 0) throw new UserEx('Unknown account.');
        return joinWithCode(jw, a.code);
      }
      case 'leave': {
        var lme = a.via || activeUid(), owner2 = a.owner || 'x';
        if (!lme) throw new UserEx('Please sign in first.');
        return tokenFor(lme).then(function (idt) {
          return db('DELETE', 'grants/' + owner2 + '/' + lme, null, idt).catch(function () { })
            .then(function () { return db('DELETE', 'watching/' + lme + '/' + owner2, null, idt); })
            .then(function () { return 'ok'; });
        });
      }
      case 'days': {
        if (!a.via || !a.owner || !a.dev) throw new UserEx('Missing phone.');
        return tokenFor(a.via).then(function (idt) { return dbq('GET', 'trails/' + a.owner + '/' + a.dev, '&shallow=true', null, idt); }).then(function (raw) {
          var days = (raw && raw.trim() !== 'null') ? Object.keys(JSON.parse(raw)) : [];
          days.sort().reverse();
          return JSON.stringify(days);
        });
      }
      case 'trail': {
        if (!a.via || !a.owner || !a.dev || !/^[0-9]{8}$/.test(a.day || '')) throw new UserEx('Missing phone or day.');
        return tokenFor(a.via).then(function (idt) { return db('GET', 'trails/' + a.owner + '/' + a.dev + '/' + a.day, null, idt); }).then(function (raw) {
          var pts = mapToArray(raw, 'k');
          pts.sort(function (x, y) { return (x.t || 0) - (y.t || 0); });
          return JSON.stringify(pts.map(function (o) { return { a: o.a, o: o.o, t: o.t }; }));
        });
      }
      case 'alldays': {                    // days with a saved track for ANY of the phones: { "yyyymmdd": [deviceIds] }
        var devs = a.devs;
        if (!devs) throw new UserEx('Missing phones.');
        var out = {};
        return Promise.all(devs.map(function (d) {
          return tokenFor(d.via).then(function (idt) { return dbq('GET', 'trails/' + d.owner + '/' + d.dev, '&shallow=true', null, idt); }).then(function (raw) {
            if (!raw || raw.trim() === 'null') return;
            Object.keys(JSON.parse(raw)).forEach(function (day) { (out[day] = out[day] || []).push(d.dev); });
          }).catch(function () { });       // a phone I cannot read is skipped, the others still show
        })).then(function () { return JSON.stringify(out); });
      }
      case 'alltrail': {                   // all points of one day for several phones: [ { dev, pts:[{a,o,t}] } ]
        if (!a.devs || !/^[0-9]{8}$/.test(a.day || '')) throw new UserEx('Missing phones or day.');
        return Promise.all(a.devs.map(function (d) {
          return tokenFor(d.via).then(function (idt) { return db('GET', 'trails/' + d.owner + '/' + d.dev + '/' + a.day, null, idt); }).then(function (raw) {
            var pts = mapToArray(raw, 'k');
            if (!pts.length) return null;
            pts.sort(function (x, y) { return (x.t || 0) - (y.t || 0); });
            return { dev: d.dev, pts: pts.map(function (o) { return { a: o.a, o: o.o, t: o.t }; }) };
          }).catch(function () { return null; });
        })).then(function (r) { return JSON.stringify(r.filter(function (x) { return x; })); });
      }
      case 'joincode': {                   // a monitor enters a code; without an account a hidden anonymous one is made
        var pre = ownList().length ? Promise.resolve() : authPost('signUp', { returnSecureToken: true }).then(function (r) { addAccount(r.localId, r, ''); });
        return pre.then(function () {
          var who = a.uid || needActive();
          if (accList().indexOf(who) < 0) throw new UserEx('Unknown account.');
          return joinWithCode(who, a.code);
        });
      }
      case 'linkemail': {                  // a code-only monitor adds email + password so the access is never lost
        var lu = a.uid || needActive(), lem = (a.email || '').trim();
        if (accList().indexOf(lu) < 0) throw new UserEx('Unknown account.');
        if (!lem) throw new UserEx('Please type your email.');
        return tokenFor(lu).then(function (idt) { return authPost('update', { idToken: idt, email: lem, password: a.pw || '', returnSecureToken: true }); })
          .then(function (r) {
            saveSession(nsOf(lu), r, lem);
            authPost('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken: r.idToken }).catch(function () { });
            return stateJson();
          });
      }
      case 'selfstart': {                  // THIS browser becomes a tracked phone: only the person holding it can do this
        var snm = (a.name || '').trim().slice(0, 30);
        return shareToken().then(function () {
          P.self_on = true; P.self_name = snm || defaultName(); save();
          return createPairingCode();
        }).then(function () { kick(); wakeUpdate(); return stateJson(); });
      }
      case 'selfcode': {
        if (!isSelf()) throw new UserEx('Start sharing on this phone first.');
        return createPairingCode().then(function () { return stateJson(); });
      }
      case 'selfmonitors':
        return shareToken().then(function (idt) { return db('GET', 'grants/' + (pget('s_uid', '') || 'x'), null, idt); }).then(function (raw) { return JSON.stringify(mapToArray(raw, 'uid')); });
      case 'selfremove':
        return shareToken().then(function (idt) { return db('DELETE', 'grants/' + (pget('s_uid', '') || 'x') + '/' + (a.uid || 'x'), null, idt); }).then(function () { return 'ok'; });
      case 'selfstop': {                   // stop sending; revoke = also remove every monitor and the saved track lines
        var su = pget('s_uid', ''), scode = pget('self_code', '');
        P.self_on = false; delete P.self_code; delete P.self_code_exp; save(); wakeUpdate();
        return shareToken().then(function (idt) {
          var ig = function (p) { return p.catch(function () { }); };
          return ig(db('DELETE', 'devices/' + su + '/' + deviceId(), null, idt))
            .then(function () { return scode ? ig(db('DELETE', 'invites/' + scode, null, idt)) : null; })
            .then(function () { return a.revoke ? ig(db('DELETE', 'grants/' + su, null, idt)) : null; })
            .then(function () { return a.revoke ? ig(db('DELETE', 'trails/' + su, null, idt)) : null; });
        }).then(function () { return stateJson(); });
      }
      default:
        throw new UserEx('Unknown action.');
    }
  }

  function deliver(op, ok, payload) {
    try { if (typeof window.liveResult === 'function') window.liveResult(op, ok, payload == null ? '' : payload); } catch (e) { }
  }

  function liveCall(op, argsJson) {
    var a = {};
    try { a = JSON.parse(argsJson || '{}') || {}; } catch (e) { }
    if (op === 'stopshare') { stopShare(function (ok, p) { deliver(op, ok, p); }); return; }
    var p;
    try { p = Promise.resolve(execOp(op, a)); } catch (e) { p = Promise.reject(e); }
    p.then(function (res) { deliver(op, true, res); }, function (e) { deliver(op, false, friendly(e)); });
  }

  function liveShareText(text) {
    var copy = function () { try { if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function () { }); } catch (e) { } };
    try {
      if (navigator.share) { navigator.share({ text: text }).catch(copy); return; }   // the link is copied when the share sheet cannot open
    } catch (e) { }
    copy();
  }

  window.WebLive = {
    liveState: stateSafe,
    liveCall: liveCall,
    liveShareText: liveShareText,
    onFix: onFix
  };
  wakeUpdate();
  scheduleExpiry();
})();
