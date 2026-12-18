/* DEGENKINGS — live app.
   Scores, lines, odds, stats, injuries and win probability all come from the
   /api endpoints in server.js, which proxy ESPN's public feeds. */

(function () {
  'use strict';

  var mainEl = document.getElementById('main');
  var sheetRoot = document.getElementById('sheetRoot');
  var sheetEl = document.getElementById('sheet');
  var toastEl = document.getElementById('toast');
  var tabbarEl = document.getElementById('tabbar');
  var syncChip = document.getElementById('syncChip');

  var MY_TEAMS_KEY = 'dk_my_teams';
  var BOOK_KEY = 'dk_book';
  var PREFS_KEY = 'dk_prefs';
  var SAVED_SLIPS_KEY = 'dk_saved_slips';
  var TRACKED_KEY = 'dk_tracked_v137';
  var ACTIVE_SLIP_KEY = 'dk_active_slip';
  var UI_KEY = 'dk_ui_v136';
  var PINS_KEY = 'dk_pins_v136';
  var SAVED_SLIPS_MAX = 40;

  function savedSlipStake(sp) {
    var n = Number(sp && sp.stake);
    return isFinite(n) && n > 0 ? n : 100;
  }
  function copyLegs(legs) {
    return JSON.parse(JSON.stringify(legs || []));
  }
  /* Saved slips are read once at boot and checked before use. */
  function loadSavedSlips() {
    try {
      var raw = localStorage.getItem(SAVED_SLIPS_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(arr)) return [];
      var out = [], seen = {};
      for (var i = 0; i < arr.length && out.length < SAVED_SLIPS_MAX; i++) {
        var sp = arr[i];
        if (!sp || typeof sp !== 'object' || !Array.isArray(sp.legs)) continue;
        var legs = sanitizeLegs(sp.legs);
        if (!legs.length) continue;
        var id = sp.id ? String(sp.id) : 's' + Date.now().toString(36) + '-' + out.length;
        while (seen[id]) id = 's' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
        seen[id] = 1;
        var at = Number(sp.at);
        out.push({ id: id, at: isFinite(at) && at > 0 ? at : Date.now(), stake: savedSlipStake(sp), legs: legs });
      }
      return out;
    } catch (e) { return []; }
  }
  function persistSavedSlips(list) {
    try { localStorage.setItem(SAVED_SLIPS_KEY, JSON.stringify(list)); return true; } catch (e) { return false; }
  }
  /* v137: tickets kept for Live Sweat after their saved-slip copy would have
     been pruned when the game started. Each entry is a frozen leg snapshot. */
  function loadTrackedTickets() {
    try {
      var raw = localStorage.getItem(TRACKED_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(arr)) return [];
      var out = [], seen = {};
      for (var i = 0; i < arr.length && out.length < 12; i++) {
        var t = arr[i];
        if (!t || typeof t !== 'object' || !Array.isArray(t.legs)) continue;
        var legs = sanitizeLegs(t.legs);
        if (!legs.length) continue;
        var id = t.id ? String(t.id) : 't' + i;
        while (seen[id]) id = id + 'x';
        seen[id] = 1;
        var at = Number(t.at);
        out.push({ id: id, at: isFinite(at) && at > 0 ? at : 0, stake: savedSlipStake(t), legs: legs });
      }
      return out;
    } catch (e) { return []; }
  }
  function persistTrackedTickets(list) {
    try { localStorage.setItem(TRACKED_KEY, JSON.stringify(list || [])); return true; } catch (e) { return false; }
  }
  /* Both saved and active slips pass through one check: a damaged or old
     localStorage entry cannot break the slip drawer or the saved list. */
  function sanitizeLegs(arr) {
    var legs = [];
    (Array.isArray(arr) ? arr : []).forEach(function (l) {
      if (!l || typeof l !== 'object' || l.key == null || l.market == null) return;
      if (l.estimated) return; /* old model-line legs are no longer shown */
      var odds = Number(l.odds);
      if (!isFinite(odds) || odds === 0) return;
      var c = {};
      for (var k in l) if (Object.prototype.hasOwnProperty.call(l, k)) c[k] = l[k];
      c.odds = odds;
      delete c.dec;
      legs.push(c);
    });
    return legs;
  }
  /* The active slip is kept on the device alongside the saved slips, so a
     refresh or a server update never wipes the picks the reader is holding. */
  function loadActiveSlip() {
    var empty = { legs: [], stake: 100, customStake: false, customText: '' };
    try {
      var raw = localStorage.getItem(ACTIVE_SLIP_KEY);
      if (!raw) return empty;
      var data = JSON.parse(raw);
      if (Array.isArray(data)) return { legs: sanitizeLegs(data), stake: 100, customStake: false, customText: '' };
      if (!data || typeof data !== 'object') return empty;
      var stake = Number(data.stake);
      if (!isFinite(stake) || stake < 0) stake = 100;
      return {
        legs: sanitizeLegs(data.legs),
        stake: stake,
        customStake: !!data.customStake,
        customText: typeof data.customText === 'string' ? data.customText : ''
      };
    } catch (e) { return empty; }
  }
  /* Write the active slip on every change. No signature shortcut: a mutation
     must always reach localStorage so a reload or PWA restart restores it. */
  function persistSlip() {
    try {
      var payload = JSON.stringify({
        legs: state.slip.legs || [],
        stake: state.slip.stake == null ? 100 : state.slip.stake,
        customStake: !!state.slip.customStake,
        customText: state.slip.customText || ''
      });
      localStorage.setItem(ACTIVE_SLIP_KEY, payload);
      return true;
    } catch (e) { return false; }
  }

  function slipSnapshot() {
    return {
      legs: copyLegs(state.slip.legs || []),
      stake: state.slip.stake == null ? 100 : state.slip.stake,
      customStake: !!state.slip.customStake,
      customText: state.slip.customText || ''
    };
  }
  function restoreSlipSnapshot(snap) {
    if (!snap) return;
    state.slip.legs = copyLegs(snap.legs || []);
    state.slip.stake = snap.stake == null ? 100 : snap.stake;
    state.slip.customStake = !!snap.customStake;
    state.slip.customText = snap.customText || '';
    state.slipDrawer.clearOpen = false;
    persistSlip();
    render();
    refreshAddSheets();
    hubTick();
    renderSlipDrawer();
    renderClearModal();
  }

  /* Persisted sport and Entity Hub filters. */
  function loadUiState() {
    var out = { sport: 'all', statsSport: 'nba', standingsSport: 'nba', tf: 'L10', situ: 'all' };
    try {
      var raw = localStorage.getItem(UI_KEY);
      var saved = raw ? JSON.parse(raw) : null;
      if (saved && typeof saved === 'object') {
        if (typeof saved.sport === 'string') out.sport = saved.sport || 'all';
        if (typeof saved.statsSport === 'string' && saved.statsSport) out.statsSport = saved.statsSport;
        if (typeof saved.standingsSport === 'string' && saved.standingsSport) out.standingsSport = saved.standingsSport;
        if (['L5', 'L10', 'Season', 'H2H', 'Venue'].indexOf(saved.tf) >= 0) out.tf = saved.tf;
        if (['all', 'close', 'fullmin'].indexOf(saved.situ) >= 0) out.situ = saved.situ;
      }
    } catch (e) {}
    return out;
  }
  function saveUiState(patch) {
    var cur = loadUiState();
    if (patch && typeof patch === 'object') {
      for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) cur[k] = patch[k];
    }
    try { localStorage.setItem(UI_KEY, JSON.stringify(cur)); } catch (e) {}
    return cur;
  }

  /* Pinned players and teams shown at the top of the Today slate. */
  function loadPins() {
    var out = [], seen = {};
    try {
      var raw = localStorage.getItem(PINS_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(arr)) return out;
      arr.forEach(function (p) {
        if (!p || typeof p !== 'object') return;
        var kind = p.kind === 'team' ? 'team' : (p.kind === 'player' ? 'player' : '');
        if (!kind || p.id == null || !p.league) return;
        var k = kind + ':' + p.league + ':' + String(p.id);
        if (seen[k]) return;
        seen[k] = 1;
        out.push({ kind: kind, id: String(p.id), league: String(p.league), name: String(p.name || ''), abbr: String(p.abbr || '') });
      });
    } catch (e) { return []; }
    return out.slice(0, 24);
  }
  function savePins() {
    try { localStorage.setItem(PINS_KEY, JSON.stringify(state.pins || [])); } catch (e) {}
  }
  function pinKeyOf(kind, league, id) { return kind + ':' + league + ':' + String(id); }
  function isPinned(kind, league, id) {
    var k = pinKeyOf(kind, league, id);
    return (state.pins || []).some(function (p) { return pinKeyOf(p.kind, p.league, p.id) === k; });
  }
  function pinButtonHTML(kind, league, id, name, abbr, cls) {
    if (!id || !league) return '';
    var on = isPinned(kind, league, id);
    var label = name || abbr || kind;
    return '<button type="button" class="pin-btn ' + (on ? 'on' : 'off') + (cls ? ' ' + cls : '') + '" data-action="toggle-pin" data-kind="' + esc(kind) +
      '" data-league="' + esc(league) + '" data-id="' + esc(id) + '" data-name="' + esc(name || '') + '" data-abbr="' + esc(abbr || '') +
      '" aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + (on ? 'Unpin ' : 'Pin ') + esc(label) +
      ' to Today slate" title="' + (on ? 'Pinned — tap to unpin' : 'Pin to Today slate') + '"><span class="pin-star" aria-hidden="true">' + (on ? '★' : '☆') + '</span></button>';
  }

  function skeletonHTML(kind) {
    if (kind === 'today') {
      return '<div class="sk-slate" role="status" aria-label="Loading games">' +
        '<div class="sk-row sk-chips"><i></i><i></i><i></i><i></i></div>' +
        '<div class="sk-row sk-pills"><i></i><i></i><i></i></div>' +
        '<div class="sk-row sk-seg"><i></i><i></i><i></i></div>' +
        '<div class="sk-card"></div><div class="sk-card"></div><div class="sk-card"></div></div>';
    }
    if (kind === 'entity') {
      return '<div class="sk-entity" role="status" aria-label="Loading entity markets">' +
        '<div class="sk-card sk-hero"></div>' +
        '<div class="sk-row sk-four"><i></i><i></i><i></i><i></i></div>' +
        '<div class="sk-row sk-pills"><i></i><i></i><i></i><i></i></div>' +
        '<div class="sk-card sk-chart"></div><div class="sk-card sk-list"></div></div>';
    }
    return '<div class="skeleton-row sk-fixed" role="status" aria-label="Loading"><span></span><span></span><span></span></div>';
  }

  var bootUi = loadUiState();
  var bootLeagueOk = function (v) {
    return !!(v && window.DK && DK.LEAGUE_IDS && DK.LEAGUE_IDS.indexOf(v) >= 0);
  };
  var state = {
    tab: 'today',
    book: (function () {
      var saved = '';
      try { saved = localStorage.getItem(BOOK_KEY) || ''; } catch (e) {}
      for (var i = 0; i < BOOKS.length; i++) if (BOOKS[i].id === saved) return saved;
      return 'dk';
    })(),
    today: {
      league: (bootUi.sport === 'all' || bootLeagueOk(bootUi.sport)) ? bootUi.sport : 'all',
      status: 'live', myTeams: loadTeams(), selected: [], q: '',
      /* true once the reader taps a status pill: the boot fallback must never
         override a choice they made themselves. */
      statusPicked: false,
      open: null,
      /* null = the live board. A YYYYMMDD string means the reader stepped to
         another day/week with the stepper. */
      date: null,
      /* Start on the fixed-height skeleton until the first board fetch lands. */
      loading: true
    },
    stats: {
      mode: 'players', league: bootLeagueOk(bootUi.statsSport) ? bootUi.statsSport : 'nba', cat: 'general', q: '', results: null,
      loading: false, error: null,
      stat: 'points', leaders: null, leadersKey: null, leadersLoading: false, leadersError: null
    },
    feed: { league: 'all', likes: {}, posts: [], shared: [], sharedAt: 0, sharedError: null, sharedBusy: false },
    dkImport: null,
    tail: null,
    sports: { standingsLeague: bootLeagueOk(bootUi.standingsSport) ? bootUi.standingsSport : 'nba' },
    bets: { filter: 'all' },
    notif: loadPrefs(),
    pins: loadPins(),
    slip: loadActiveSlip(),
    savedSlips: loadSavedSlips(),
    trackedTickets: loadTrackedTickets(),
    slipHub: { tab: 'book', view: 'games', league: 'all', futuresLeague: 'nba', open: {}, loading: {}, errors: {}, props: {}, markets: {}, marketMeta: {}, names: {}, updated: {}, details: {}, futures: {}, xmarkets: {}, xmeta: {}, xloading: {}, xerrors: {}, xreq: {}, xdk: {} },
    slipDrawer: {
      open: false, clearOpen: false, conflict: null, view: 'slip',
      importText: '', importBusy: false, importResult: null, importError: '', importToken: 0,
      importSearch: {}, sweatReq: {}, sweatFocus: ''
    },
    bookOdds: { leagues: {}, loading: {}, errors: {}, at: {}, sig: '' },
    /* The last Slip Hub page: scroll, expanded cards and an open player-props
       or market-book sheet. Entering Slip Hub again puts the reader back
       there instead of at the top of the board. */
    hubReturn: { valid: false, scrollY: 0, sheet: null, sheetScroll: 0 },
    transfer: null,
    tickets: [],
    sheet: null,
    sheetStack: [],
    sheetActive: null,
    sheetRestoring: false,
    sheetIgnorePop: false,
    sheetHistoryDepth: 0,
    probHistory: {},
    newsIndex: {},
    trends: {},
    /* v141: remembered scroll offsets for the page and each open sheet/view. */
    navScroll: {}
  };

  /* A reload drops the open sheet, so a sheet marker left in history would
     make the next Back gesture leave the app instead of closing a sheet. */
  try {
    if (history.state && history.state.dkSheet) history.replaceState(null, '', location.href);
  } catch (e) {}

  function loadTeams() {
    try {
      var raw = localStorage.getItem(MY_TEAMS_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return ['KC', 'DEN', 'COL'];
  }
  function saveTeams() {
    try { localStorage.setItem(MY_TEAMS_KEY, JSON.stringify(state.today.myTeams)); } catch (e) {}
  }

  /* Push alert preferences. Nothing can deliver a push notification from a
     web page, so these are kept locally and shown as the user's choices. */
  var PREF_ROWS = [
    ['scores', 'Live score & quarter updates'],
    ['lines', 'Sharp line & odds movements'],
    ['hot', 'Who\u2019s hot? Touchdown streaks']
  ];
  function loadPrefs() {
    var defaults = { scores: true, lines: true, hot: true };
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        for (var k in defaults) {
          if (Object.prototype.hasOwnProperty.call(defaults, k) && typeof saved[k] === 'boolean') defaults[k] = saved[k];
        }
      }
    } catch (e) {}
    return defaults;
  }
  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(state.notif)); } catch (e) {}
  }
  function prefsOnCount() {
    var n = 0;
    PREF_ROWS.forEach(function (r) { if (state.notif[r[0]]) n++; });
    return n;
  }

  /* ------------------------------------------------------------------ utils */
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function lgOf(id) {
    var ls = DK.store.leagues || [];
    for (var i = 0; i < ls.length; i++) if (ls[i].id === id) return ls[i];
    return { id: id, name: String(id).toUpperCase(), label: id, color: '#22e1ff', icon: String(id).slice(0, 3).toUpperCase() };
  }

  /* League mark: the real logo on a light tile, or a monogram badge for the
     leagues ESPN has no mark for. Modifiers are prefixed so they never
     collide with the app's generic .card / .row classes. */
  function leagueLogo(id, cls) {
    var lg = lgOf(id);
    var src = LEAGUE_LOGOS[id];
    var mod = cls ? ' lg-' + cls : '';
    if (src) {
      return '<span class="lg-logo' + mod + '">' +
        '<img src="' + esc(src) + '" alt="" loading="lazy"' +
        ' onerror="this.parentNode.classList.add(\'is-mono\');this.parentNode.textContent=\'' +
          esc(lg.icon) + '\';" /></span>';
    }
    return '<span class="lg-logo is-mono' + mod + '" style="background:' + esc(lg.color) + '">' +
      esc(lg.icon) + '</span>';
  }
  function toast(msg, opts) {
    var action = opts && typeof opts.fn === 'function' ? opts : null;
    toastEl.innerHTML = '<span class="toast-msg">' + esc(msg) + '</span>' +
      (action ? '<button class="toast-action" type="button" data-action="toast-undo">' + esc(action.label || 'Undo') + '</button>' : '');
    toastEl.classList.toggle('has-action', !!action);
    toast._action = action ? action.fn : null;
    toastEl.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () {
      toastEl.classList.remove('show', 'has-action');
      toast._action = null;
    }, 2500);
  }
  function toastUndo(msg, fn) {
    toast(msg, { label: 'Undo', fn: fn });
  }
  function showSlipUndoToast(msg, snap) {
    toastUndo(msg, function () { restoreSlipSnapshot(snap); });
  }
  function initials(name) {
    var p = String(name || '').replace(/[.'-]/g, ' ').trim().split(/\s+/);
    if (!p[0]) return '—';
    if (p.length === 1) return p[0].slice(0, 2).toUpperCase();
    return (p[0][0] + p[p.length - 1][0]).toUpperCase();
  }
  function logoImg(url, cls, label) {
    if (!url) return '<span class="logo-fallback ' + (cls || '') + '">' + esc(initials(label)) + '</span>';
    return '<img class="' + (cls || 'team-logo-img') + '" src="' + esc(url) + '" alt="' + esc(label || '') +
      '" loading="lazy" onerror="this.style.visibility=\'hidden\'" />';
  }

  /* Inline name links. These are spans, not buttons, so a name can stay
     clickable inside a card that is itself tappable (nested buttons are
     invalid HTML). The click handler walks up to the nearest data-action. */
  function linkPlayer(id, name, league, cls) {
    if (!id) return '<span class="' + (cls || '') + '">' + esc(name) + '</span>';
    return '<span class="lname ' + (cls || '') + '" role="button" tabindex="0"' +
      ' data-action="open-player" data-id="' + esc(id) + '" data-league="' + esc(league) +
      '" data-name="' + esc(name) + '">' + esc(name) + '</span>';
  }
  function linkTeam(id, name, league, cls) {
    if (!id) return '<span class="' + (cls || '') + '">' + esc(name) + '</span>';
    return '<span class="lname ' + (cls || '') + '" role="button" tabindex="0"' +
      ' data-action="open-team" data-id="' + esc(id) + '" data-league="' + esc(league) +
      '" data-name="' + esc(name) + '">' + esc(name) + '</span>';
  }

  /* Best-effort team id from an abbreviation, for feeds that only give the
     abbreviation (search results, leaders). Board first, then standings. */
  function teamIdFor(league, abbr) {
    if (!abbr) return null;
    var evs = DK.store.events || [];
    for (var i = 0; i < evs.length; i++) {
      var e = evs[i];
      if (league && e.league !== league) continue;
      if (e.away && e.away.abbr === abbr) return e.away.id;
      if (e.home && e.home.abbr === abbr) return e.home.id;
    }
    var groups = DK.store.standings[league] || [];
    for (var g = 0; g < groups.length; g++) {
      var rows = (groups[g] && groups[g].rows) || [];
      for (var r = 0; r < rows.length; r++) {
        if (rows[r].team && rows[r].team.abbr === abbr) return rows[r].team.id;
      }
    }
    return null;
  }

  function teamNameFor(league, id) {
    if (!id) return '';
    var evs = DK.store.events || [];
    for (var i = 0; i < evs.length; i++) {
      var e = evs[i];
      if (league && e.league !== league) continue;
      if (e.away && String(e.away.id) === String(id)) return e.away.name || e.away.abbr;
      if (e.home && String(e.home.id) === String(id)) return e.home.name || e.home.abbr;
    }
    var groups = DK.store.standings[league] || [];
    for (var g = 0; g < groups.length; g++) {
      var rows = (groups[g] && groups[g].rows) || [];
      for (var r = 0; r < rows.length; r++) {
        if (rows[r].team && String(rows[r].team.id) === String(id)) return rows[r].team.name;
      }
    }
    return '';
  }

  /* ------------------------------------------------------------- chart core */
  function resample(values, n) {
    if (!values || !values.length) return [];
    if (values.length === n) return values.slice();
    var out = [];
    for (var i = 0; i < n; i++) {
      var t = (i / (n - 1)) * (values.length - 1);
      var lo = Math.floor(t), hi = Math.min(values.length - 1, lo + 1);
      var f = t - lo;
      out.push(values[lo] * (1 - f) + values[hi] * f);
    }
    return out;
  }

  function sameSeries(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (Math.abs(a[i] - b[i]) > 0.001) return false;
    }
    return true;
  }

  /* A chart draws one settled frame, never a tween. The line used to sweep
     for 700ms on live polls, so the screen never sat still. The canvas keeps
     the numbers and pixel size it last drew: an unchanged poll leaves it
     alone, while a resize or pixel-density change still draws it sharp. */
  function setSeries(canvas, values, opts) {
    if (!canvas) return;
    var target = resample(values.length ? values : [50, 50], 60);
    var w = canvas.clientWidth || 300;
    var h = canvas.clientHeight || 64;
    var dpr = Math.min(3, window.devicePixelRatio || 1);
    var drawn = canvas.__drawn;
    if (drawn && drawn.w === w && drawn.h === h && drawn.dpr === dpr && sameSeries(drawn.series, target)) return;
    canvas.__drawn = { series: target, w: w, h: h, dpr: dpr };
    drawChart(canvas, target, opts || {});
  }

  function drawChart(canvas, values, opts) {
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var dpr = Math.min(3, window.devicePixelRatio || 1);
    var w = canvas.clientWidth || 300;
    var h = canvas.clientHeight || 64;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var big = !!opts.big;
    var pad = big ? 6 : 2;
    var innerW = w - pad * 2;
    var innerH = h - pad * 2;

    if (big) {
      ctx.strokeStyle = 'rgba(255,255,255,.07)';
      ctx.lineWidth = 1;
      [0.25, 0.5, 0.75].forEach(function (f) {
        ctx.beginPath();
        ctx.moveTo(pad, pad + innerH * f);
        ctx.lineTo(w - pad, pad + innerH * f);
        ctx.stroke();
      });
    }

    if (!values.length) return;
    var pts = values.map(function (v, i) {
      return {
        x: pad + (i / Math.max(1, values.length - 1)) * innerW,
        y: pad + (1 - Math.max(0, Math.min(100, v)) / 100) * innerH
      };
    });

    var grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(34,225,255,.42)');
    grad.addColorStop(1, 'rgba(34,225,255,0)');
    ctx.beginPath();
    ctx.moveTo(pts[0].x, h - pad);
    pts.forEach(function (p) { ctx.lineTo(p.x, p.y); });
    ctx.lineTo(pts[pts.length - 1].x, h - pad);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    var line = ctx.createLinearGradient(0, 0, w, 0);
    line.addColorStop(0, '#22e1ff');
    line.addColorStop(0.6, '#5ef0c0');
    line.addColorStop(1, '#ffc53d');
    ctx.beginPath();
    pts.forEach(function (p, i) { i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y); });
    ctx.strokeStyle = line;
    ctx.lineWidth = big ? 2.4 : 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.shadowColor = 'rgba(34,225,255,.65)';
    ctx.shadowBlur = big ? 10 : 6;
    ctx.stroke();
    ctx.shadowBlur = 0;

    var last = pts[pts.length - 1];
    ctx.beginPath();
    ctx.arc(last.x, last.y, big ? 4 : 2.6, 0, Math.PI * 2);
    ctx.fillStyle = '#eafcff';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(last.x, last.y, big ? 8 : 5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(34,225,255,.22)';
    ctx.fill();
  }

  /* Moneyline → implied win probability, used before a game starts. */
  function impliedProb(ml) {
    if (ml == null || isNaN(ml) || ml === 0) return null;
    if (ml < 0) return Math.round((-ml) / (-ml + 100) * 1000) / 10;
    return Math.round(100 / (ml + 100) * 1000) / 10;
  }

  /* Seed a curve from the period-by-period score so a live card has shape
     before the poll history has built up. */
  function seedFromLinescores(ev) {
    var a = (ev.away && ev.away.linescores) || [];
    var h = (ev.home && ev.home.linescores) || [];
    if (!a.length || !h.length) return [];
    var out = [50];
    var ca = 0, ch = 0;
    for (var i = 0; i < Math.max(a.length, h.length); i++) {
      ca += a[i] || 0;
      ch += h[i] || 0;
      var p = DK.estimatedWinProb({
        league: ev.league,
        status: { state: 'live', period: i + 1 },
        home: { score: ch },
        away: { score: ca }
      });
      out.push(p == null ? 50 : p);
    }
    return out;
  }

  function probSeriesFor(id) {
    var ev = DK.findEvent(id);
    var g = DK.store.games[id];

    var feedSeries = DK.winProbSeries(id);
    if (feedSeries && feedSeries.length > 2) return feedSeries.map(function (p) { return p.h; });

    /* Before the start: the market's own number, not a 50/50 placeholder. */
    if (ev && ev.status.state === 'up') {
      var mp = marketProbs((g && g.oddsAll && g.oddsAll[0]) || ev.odds);
      if (mp) return [100 - mp.home, mp.home];
      var pre = impliedProb(ev.odds && ev.odds.homeML);
      return [50, pre == null ? 50 : pre];
    }

    /* Finished games have no in-game curve to plot. */
    if (ev && ev.status.state === 'final') {
      var fp = marketProbs((g && g.oddsAll && g.oddsAll[0]) || ev.odds);
      return fp ? [100 - fp.home, fp.home] : [];
    }

    var hist = state.probHistory[id] || [];
    if (hist.length > 1) return hist;

    if (ev) {
      var seeded = seedFromLinescores(ev);
      if (seeded.length > 1) {
        /* Seed the shape from the period scores, then pin the last point to
           the live model so the line ends where the game actually is. */
        var live = DK.estimatedWinProb(ev);
        if (live != null) seeded[seeded.length - 1] = live;
        return seeded;
      }
      var p = DK.estimatedWinProb(ev);
      if (p != null) return [50, p];
    }
    return [];
  }

  function recordProb(ev) {
    if (!ev || ev.status.state !== 'live') return;
    var arr = state.probHistory[ev.id] || [];
    if (!arr.length) arr = seedFromLinescores(ev).slice(0, -1);
    var p = DK.estimatedWinProb(ev);
    var feed = DK.winProbSeries(ev.id);
    if (feed && feed.length) p = feed[feed.length - 1].h;
    if (p == null) return;
    /* Push every real move, however small: a threshold made tied games look
       frozen because the value never crossed it. */
    if (!arr.length || Math.abs(arr[arr.length - 1] - p) > 0.01) arr.push(p);
    state.probHistory[ev.id] = arr.slice(-60);
  }

  function mountCharts(root) {
    var nodes = (root || document).querySelectorAll('canvas[data-id]');
    Array.prototype.forEach.call(nodes, function (c) {
      var id = c.dataset.id;
      var g = DK.store.games[id];
      var series = (g && g.winProb && g.winProb.length > 2)
        ? g.winProb.map(function (p) { return p.h; })
        : probSeriesFor(id);
      setSeries(c, series, { big: c.dataset.chart === 'big' });
    });
  }

  /* The poll is 2.5s, so a rounded whole second would state the wrong number. */
  function pollText() {
    var ms = DK.store.pollMs || 0;
    return ms % 1000 ? (ms / 1000).toFixed(1) : String(ms / 1000);
  }

  /* --------------------------------------------------------------- odds text */
  function oddsLine(v) {
    if (v == null || isNaN(v)) return '—';
    return v > 0 ? '+' + v : String(v);
  }
  /* `k` may contain markup (a team link), so callers escape their own text. */
  function marketBox(k, v, sub, tone) {
    return '<div class="line-box"><div class="line-k">' + k + '</div>' +
      '<div class="line-v"' + (tone ? ' style="color:' + tone + '"' : '') + '>' + v + '</div>' +
      (sub ? '<div class="line-odd">' + sub + '</div>' : '') + '</div>';
  }

  /* All main lines and prices are DraftKings feed numbers. No model line is
     derived here: the spread, total and moneyline show the book quote. */
  function oddsRow(ev) {
    var o = ev.odds;
    if (!o) return '<div class="odds-none">No DraftKings line posted for this game yet.</div>';
    var openA = o.open && o.open.awaySpread;
    var openT = o.open && o.open.total;
    var isLive = ev.status.state === 'live';
    var isFinal = ev.status.state === 'final';
    var moved = openA != null && o.awaySpread != null && openA !== o.awaySpread;
    var totalMoved = openT != null && o.total != null && openT !== o.total;
    var liveTag = '<span class="badge ' + (isLive ? 'b-mag' : 'b-cyan') + '">' +
      (isLive ? 'LIVE ODDS' : isFinal ? 'CLOSING' : 'PRE-GAME') + '</span>';
    var spreadV = esc(ev.away.abbr) + ' ' + oddsLine(o.awaySpread) +
      ' / ' + esc(ev.home.abbr) + ' ' + oddsLine(o.homeSpread);
    var spreadSub = oddsLine(o.awaySpreadOdds) + ' / ' + oddsLine(o.homeSpreadOdds);
    var totalV = o.total != null ? 'O/U ' + o.total : '—';
    var totalSub = 'Over ' + oddsLine(o.overOdds) + ' / Under ' + oddsLine(o.underOdds);
    return '<div class="odds-head"><span class="odds-src">' + esc(o.provider || 'Draft Kings') + '</span>' + liveTag +
        (moved || totalMoved ? '<span class="badge b-gold">MOVED</span>' : '') + '</div>' +
      '<div class="gc-lines">' +
        marketBox('Spread', spreadV, spreadSub,
          moved ? (Math.abs(o.awaySpread) > Math.abs(openA) ? 'var(--red)' : 'var(--green)') : '') +
        marketBox('Total', totalV, totalSub,
          totalMoved ? (o.total > openT ? 'var(--red)' : 'var(--green)') : '') +
        marketBox('Moneyline', oddsLine(o.awayML) + ' / ' + oddsLine(o.homeML),
          esc(ev.away.abbr) + ' / ' + esc(ev.home.abbr)) +
      '</div>' +
      '<div class="open-row">' +
        '<span>OPEN</span><b>' + esc(ev.away.abbr) + ' ' + oddsLine(openA) + '</b>' +
        '<b>' + (openT != null ? 'O/U ' + openT : '—') + '</b>' +
        '<b>' + oddsLine(o.open && o.open.awayML) + ' / ' + oddsLine(o.open && o.open.homeML) + '</b>' +
        '<span>' + (isLive ? 'LIVE' : 'NOW') + '</span>' +
        '<b>' + esc(ev.away.abbr) + ' ' + oddsLine(o.awaySpread) + '</b>' +
        '<b>' + (o.total != null ? 'O/U ' + o.total : '—') + '</b>' +
        '<b>' + oddsLine(o.awayML) + ' / ' + oddsLine(o.homeML) + '</b>' +
      '</div>';
  }

  /* ---------------------------------------------------- closing line result */
  /* A finished card answers the two questions a bettor asks first — did the
     number cover, and did the total go over or under — without opening the
     game. `lineResult` is graded on the server from the same closing line the
     card prints, so the two can never disagree. */
  function lineGradeHTML(ev) {
    var r = ev.lineResult;
    if (!r) return '';
    var a = ev.away, h = ev.home;
    var chips = '';

    /* The cover flags live under `ats`; a whole-number line can push, so they
       are three-state and read through the same block the sheet uses. */
    var ats = r.ats || {};
    if (r.ats && r.homeLine != null) {
      if (ats.homeCover === true) {
        chips += '<span class="lg-chip ok">' + esc(h.abbr) + ' ' + oddsLine(r.homeLine) + ' COVERED</span>';
      } else if (ats.awayCover === true) {
        chips += '<span class="lg-chip ok">' + esc(a.abbr) + ' ' + oddsLine(r.awayLine) + ' COVERED</span>';
      } else if (ats.homeCover === null || ats.awayCover === null) {
        chips += '<span class="lg-chip push">SPREAD PUSH ' + oddsLine(r.homeLine) + '</span>';
      }
    }
    if (r.ou && r.totalLine != null) {
      chips += r.ou.result === 'push'
        ? '<span class="lg-chip push">TOTAL PUSH ' + r.totalLine + '</span>'
        : '<span class="lg-chip ' + r.ou.result + '">' + r.ou.result.toUpperCase() + ' ' + r.totalLine + '</span>';
    }
    if (!chips) return '';

    return '<div class="lgrade">' +
        '<div class="lg-k">FINAL LINE</div>' +
        '<div class="lg-nums">' +
          esc(a.abbr) + ' ' + oddsLine(r.awayLine) + ' · ' + esc(h.abbr) + ' ' + oddsLine(r.homeLine) +
          (r.totalLine != null ? ' · O/U ' + r.totalLine : '') +
        '</div>' +
        '<div class="lg-row">' + chips +
          '<span class="lg-score">' + esc(a.abbr) + ' ' + r.awayScore + '–' + r.homeScore + ' ' + esc(h.abbr) +
            ' · ' + r.total + ' pts</span>' +
        '</div>' +
      '</div>';
  }

  /* The full betting card for a completed game: final pre-game (closing) line,
     opener, score, and the ATS / over-under grade spelled out line by line. */
  function betResultHTML(r, base, o) {
    var a = base.away, h = base.home;
    o = o || {};
    var openA = o.open && o.open.awaySpread;
    var openH = o.open && o.open.homeSpread;
    var openT = o.open && o.open.total;

    var rows = [
      ['FINAL PRE-GAME SPREAD', oddsLine(r.awayLine) + ' ' + esc(a.abbr) + ' · ' +
        oddsLine(r.homeLine) + ' ' + esc(h.abbr)],
      ['FINAL PRE-GAME TOTAL', r.totalLine != null ? String(r.totalLine) : '—'],
      ['OPENING SPREAD', openA != null
        ? oddsLine(openA) + ' ' + esc(a.abbr) + ' · ' + oddsLine(openH) + ' ' + esc(h.abbr) : '—'],
      ['OPENING TOTAL', openT != null ? String(openT) : '—'],
      ['FINAL SCORE', esc(a.abbr) + ' ' + r.awayScore + '–' + r.homeScore + ' ' + esc(h.abbr)],
      ['COMBINED POINTS', r.total + ' pts']
    ];

    var grades = '';
    var ats = r.ats || {};
    [['away', a, r.awayLine, ats.awayCover, ats.awayMargin],
      ['home', h, r.homeLine, ats.homeCover, ats.homeMargin]].forEach(function (x) {
      if (x[2] == null) return;
      var won = x[0] === 'home' ? r.margin > 0 : r.margin < 0;
      var verdict = x[3] === true ? 'COVERED' : x[3] === false ? 'NO COVER' : 'PUSH';
      grades += '<div class="li-line ' + (x[3] === true ? 'ok' : x[3] === false ? 'no' : 'push') + '">' +
          '<b>' + esc(x[1].abbr) + ' ' + oddsLine(x[2]) + ' · ' + verdict + '</b>' +
          '<em>' + (r.margin === 0 ? 'tied' : (won ? 'won' : 'lost') + ' by ' + Math.abs(r.margin)) +
            (x[3] == null ? '' : ' · ' + Math.abs(x[4]) + (x[3] ? ' to spare' : ' short')) + '</em>' +
        '</div>';
    });

    if (r.ou && r.totalLine != null) {
      grades += '<div class="li-line ' + (r.ou.result === 'push' ? 'push' : 'ok') + '">' +
          '<b>TOTAL ' + (r.ou.result === 'push' ? 'PUSH' : r.ou.result.toUpperCase()) + ' ' + r.totalLine + '</b>' +
          '<em>' + r.total + ' combined · ' +
            (r.ou.result === 'push' ? 'landed exactly' : r.ou.diff + ' points ' + r.ou.result) + '</em>' +
        '</div>';
    }

    return '<div class="lintel">' +
        '<div class="li-head"><span class="li-t">FINAL LINE &amp; RESULT</span>' +
          '<span class="badge b-cyan">CLOSING</span></div>' +
        '<div class="li-grid">' + rows.map(function (row) {
          return '<div class="li-row"><span class="k">' + row[0] + '</span><b>' + row[1] + '</b></div>';
        }).join('') + '</div>' +
        (grades ? '<div class="li-grades">' + grades + '</div>' : '') +
        '<div class="li-note">Closing line is the last pre-game number from ' +
          esc(o.provider || 'the ESPN odds feed') + '. ATS and over/under are graded against it.</div>' +
      '</div>';
  }

  /* ------------------------------------------------------- playing conditions */

  /* A roof is the whole story indoors: saying so takes wind, rain and cold out
     of the read, where a blank card left the reader guessing whether conditions
     were a factor. Outdoor games carry the reading next to the venue instead. */
  function conditionsOf(ev, alt) {
    var w = (ev && ev.weather) || (alt && alt.weather) || null;
    var indoor = ev && ev.indoor != null ? ev.indoor : (alt && alt.indoor != null ? alt.indoor : null);
    if (indoor !== true && indoor !== false && !w) return null;
    return { indoor: indoor === true, weather: w };
  }

  function tempLabel(t) { return t + '\u00B0F'; }

  function windLabel(w) {
    if (w.wind == null) return '';
    return 'wind ' + w.wind + ' mph' + (w.gust != null && w.gust > w.wind ? ' (gusts ' + w.gust + ')' : '');
  }

  function conditionDetail(w) {
    var bits = [tempLabel(w.temp)];
    if (w.condition) bits.push(w.condition);
    if (w.precip != null) bits.push(w.precip + '% precip');
    var wind = windLabel(w);
    if (wind) bits.push(wind);
    return bits.join(' \u00B7 ');
  }

  /* Compact chip for a board card. */
  function weatherChip(ev) {
    var c = conditionsOf(ev);
    if (!c) return '';
    if (c.indoor) return '<span class="wx wx-in">DOME \u00B7 INDOOR</span>';
    if (!c.weather) return '<span class="wx wx-out">OUTDOOR</span>';
    return '<span class="wx wx-out" title="' + esc(conditionDetail(c.weather)) + '">OUTDOOR \u00B7 ' +
      esc(tempLabel(c.weather.temp) + (c.weather.condition ? ' \u00B7 ' + c.weather.condition : '')) + '</span>';
  }

  /* Full read on the game sheet: what the sky is doing over the venue, or the
     plain statement that the roof takes the weather out of it. */
  function conditionsCard(base, ev) {
    var c = conditionsOf(base, ev);
    if (!c) return '';
    var w = c.weather;
    var head = c.indoor
      ? 'DOME \u00B7 INDOOR'
      : w ? 'OUTDOOR \u00B7 ' + tempLabel(w.temp) + (w.condition ? ' \u00B7 ' + w.condition : '') : 'OUTDOOR';
    var sub;
    if (c.indoor) {
      sub = 'Fixed or retractable roof: wind, rain and temperature are not in play.';
    } else if (w) {
      var bits = [];
      if (w.precip != null) bits.push(w.precip + '% chance of precipitation');
      var wind = windLabel(w);
      if (wind) bits.push(wind);
      sub = (w.forecast ? 'Forecast at game time' : 'Reading at the venue') +
        (bits.length ? ' \u00B7 ' + bits.join(' \u00B7 ') : '');
    } else {
      sub = 'Open-air venue. The feed has not posted a weather reading for this game yet.';
    }
    return '<div class="wx-card' + (c.indoor ? ' wx-card-in' : '') + '">' +
        '<span class="wxk">PLAYING CONDITIONS</span>' +
        '<b>' + esc(head) + '</b>' +
        '<span class="wxs">' + esc(sub) + '</span>' +
      '</div>';
  }

  /* ------------------------------------------------------------- game card */
  function gameCard(ev) {
    var L = lgOf(ev.league);
    var live = ev.status.state === 'live';
    var final = ev.status.state === 'final';
    var series = probSeriesFor(ev.id);
    var lastP = series.length ? series[series.length - 1] : 50;
    var awayP = Math.round((100 - lastP) * 10) / 10;
    var homeP = Math.round(lastP * 10) / 10;
    var wx = weatherChip(ev);

    return '<article class="gcard' + (live ? ' gcard-live' : '') + '" data-action="open-game" data-game="' + esc(ev.id) +
        '" data-league="' + esc(ev.league) + '" data-gtab="stats"' +
        ' data-name="' + esc(ev.away.abbr + ' at ' + ev.home.abbr) + '">' +
      '<div class="gc-head">' +
        '<div class="gc-league">' + leagueLogo(ev.league, 'xs') +
          '<span class="lname" role="button" tabindex="0" data-action="open-league" data-league="' + esc(ev.league) + '">' +
            esc(L.name) + '</span>' + (ev.city ? ' · ' + esc(ev.city) : '') + '</div>' +
        '<div class="gc-status" style="color:' + (live ? 'var(--red)' : final ? 'var(--muted)' : 'var(--gold)') + '">' +
          (live ? '<span class="live-dot"></span>' : '') + esc(DK.clockLabel(ev.status)) + '</div>' +
      '</div>' +
      '<div class="gc-body"><div>' +
        teamRow(ev.away, ev.home.score, live || final) +
        teamRow(ev.home, ev.away.score, live || final) +
      '</div></div>' +
      (wx || ev.broadcast || ev.note || ev.venue
        ? '<div class="gc-meta">' +
            wx +
            (ev.broadcast ? '<span class="tagline">' + esc(ev.broadcast) + '</span>' : '') +
            (ev.note ? '<span class="tagline">' + esc(ev.note) + '</span>' : '') +
            (ev.venue ? '<span class="tagline">' + esc(ev.venue) + '</span>' : '') +
          '</div>'
        : '') +
      oddsRow(ev) +
      lineGradeHTML(ev) +
      '<div class="wp-wrap">' +
        '<div class="wp-label"><span>' + esc(ev.away.abbr) + ' ' + awayP +
          '%</span><span>WIN PROBABILITY</span><span>' + esc(ev.home.abbr) + ' ' + homeP + '%</span></div>' +
        '<div class="wp-bar"><div class="wp-a" style="width:' + awayP + '%"></div><div class="wp-b" style="width:' + homeP + '%"></div></div>' +
        '<canvas class="wp-canvas" data-id="' + esc(ev.id) + '" data-chart="card"></canvas>' +
      '</div>' +
      sweatGameStripHTML(ev) +
      '<div class="gc-foot">' +
        '<button class="btn sm" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="box">BOX SCORE</button>' +
        '<button class="btn sm" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="players">PLAYERS</button>' +
        '<button class="btn sm" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="slips">MY SLIP</button>' +
        '<button class="btn sm primary" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="trends">TRENDS</button>' +
      '</div>' +
    '</article>';
  }

  function teamRow(t, oppScore, showScore) {
    var win = showScore && t.score != null && oppScore != null && t.score > oppScore;
    var ls = (t.linescores || []).filter(function (v) { return v != null; });
    return '<div class="team-row">' +
      logoImg(t.logo, 'team-logo-img', t.abbr) +
      '<span class="team-name">' + esc(t.name || t.abbr) +
        (t.record ? '<span class="team-rec">' + esc(t.record) + '</span>' : '') + '</span>' +
      '<span style="flex:1"></span>' +
      (ls.length ? '<span class="linescore">' + ls.join(' · ') + '</span>' : '') +
      '<span class="team-score ' + (showScore ? (win ? 'win' : 'lose') : 'lose') + '">' +
        (showScore && t.score != null ? t.score : '–') + '</span>' +
    '</div>';
  }

  /* ------------------------------------------------------------- DAY STEPPER */

  /* All day arithmetic is done in LOCAL time. ESPN reads YYYYMMDD as a plain
     calendar day, so mixing UTC into the step (which the old version did)
     shifted the board by a day for anyone west of UTC — the label said one
     day and the games belonged to another. */
  function ymd(d) {
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return '' + y + m + day;
  }

  function parseYmd(s) {
    if (!/^\d{8}$/.test(String(s || ''))) return null;
    var t = String(s);
    return new Date(Number(t.slice(0, 4)), Number(t.slice(4, 6)) - 1, Number(t.slice(6, 8)));
  }

  /* Which day the board is showing, as a Date. */
  function boardDate() {
    if (state.today.date) {
      var d = parseYmd(state.today.date);
      if (d) return d;
    }
    /* The rolling board follows the viewer's current local calendar day. */
    return new Date();
  }

  function fmtDay(d) {
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function stepBoard(direction) {
    var base = boardDate();
    var next = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    next.setDate(next.getDate() + direction);
    goToDate(ymd(next));
  }

  function goToDate(dateStr) {
    var todayStr = ymd(new Date());
    var wanted = dateStr === todayStr ? null : dateStr;
    state.today.date = wanted;
    state.today.loading = true;
    state.today.open = null;
    render();

    /* A busy day (a full Saturday slate) can miss the upstream budget once, and
       an upstream feed can simply not answer. Either way the response can come
       back with no games, and showing that as an empty day is what made a whole
       slate look cancelled. A day is refetched while it is still empty and some
       feed is known to have failed, inside a fixed window so the wait stays
       bounded; a genuinely empty day is still reported as empty. */
    var started = Date.now();
    var RETRY_WINDOW = 26000;
    var canRetry = function (triesLeft) {
      return triesLeft > 0 && Date.now() - started < RETRY_WINDOW;
    };
    var failedLeagues = function (data) {
      var byLeague = (data && data.byLeague) || {};
      return Object.keys(byLeague).filter(function (id) {
        var b = byLeague[id];
        return b && (b.offset === 'error' || b.offset === 'slow');
      }).length;
    };
    var attempt = function (triesLeft) {
      return DK.refreshBoard(wanted).catch(function (err) {
        if (canRetry(triesLeft)) {
          return new Promise(function (res) { setTimeout(res, 700); })
            .then(function () { return attempt(triesLeft - 1); });
        }
        throw err;
      }).then(function (data) {
        var empty = !data || !data.counts || !data.counts.total;
        if (!empty || !failedLeagues(data) || !canRetry(triesLeft)) return data;
        return new Promise(function (res) { setTimeout(res, 900); })
          .then(function () { return attempt(triesLeft - 1); });
      });
    };

    attempt(2).then(function () {
      if (state.today.date !== wanted) return;   /* the user moved on */
      state.today.loading = false;
      softRender();
    }).catch(function (err) {
      if (state.today.date !== wanted) return;
      state.today.loading = false;
      DK.store.boardError = err.message || 'feed unavailable';
      softRender();
    });
  }

  function stepperHTML() {
    var d = boardDate();
    var isToday = !state.today.date;
    var label = fmtDay(d).toUpperCase();

    return '<div class="stepper">' +
        '<button class="step-arrow" data-action="board-prev" aria-label="Previous">' +
          '<svg viewBox="0 0 24 24"><path d="M14.5 6.5L9 12l5.5 5.5"/></svg></button>' +
        '<button class="step-label' + (isToday ? ' is-now' : '') + '" data-action="board-today">' +
          '<span class="sl-k">DAY</span>' +
          '<span class="sl-v">' + esc(label) + '</span>' +
          (isToday ? '<span class="sl-now">LIVE</span>' : '<span class="sl-now">BACK TO NOW</span>') +
        '</button>' +
        '<button class="step-arrow" data-action="board-next" aria-label="Next">' +
          '<svg viewBox="0 0 24 24"><path d="M9.5 6.5L15 12l-5.5 5.5"/></svg></button>' +
      '</div>';
  }
  function filteredEvents() {
    var t = state.today;
    var q = t.q.trim().toLowerCase();
    return DK.store.events.filter(function (ev) {
      if (t.league !== 'all' && ev.league !== t.league) return false;
      if (t.status !== 'all' && ev.status.state !== t.status) return false;
      if (t.selected.length) {
        var hit = t.selected.some(function (ab) { return ev.away.abbr === ab || ev.home.abbr === ab; });
        if (!hit) return false;
      }
      if (q) {
        var hay = (ev.name + ' ' + ev.away.full + ' ' + ev.home.full + ' ' + ev.league + ' ' + ev.venue).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function pinnedSlateHTML() {
    var pins = state.pins || [];
    if (!pins.length) return '';
    return '<div class="row-label">★ PINNED</div>' +
      '<div class="pinned-row">' + pins.map(function (p) {
        var nm = p.name || p.abbr || p.id;
        var lg = lgOf(p.league);
        return '<div class="pin-chip">' +
          '<button type="button" class="pin-open" data-action="open-pinned" data-kind="' + esc(p.kind) + '" data-league="' + esc(p.league) +
            '" data-id="' + esc(p.id) + '" data-name="' + esc(nm) + '" data-abbr="' + esc(p.abbr || '') + '">' +
            '<span class="pin-kind">' + (p.kind === 'team' ? 'TEAM' : 'PLAYER') + '</span>' +
            '<b>' + esc(nm) + '</b>' +
            '<small>' + esc((p.kind === 'team' && p.abbr) ? p.abbr : lg.name) + '</small>' +
          '</button>' +
          '<button type="button" class="pin-remove" data-action="toggle-pin" data-kind="' + esc(p.kind) + '" data-league="' + esc(p.league) +
            '" data-id="' + esc(p.id) + '" data-name="' + esc(nm) + '" data-abbr="' + esc(p.abbr || '') +
            '" aria-label="Unpin ' + esc(nm) + '" aria-pressed="true">★</button>' +
        '</div>';
      }).join('') + '</div>';
  }

  function viewToday() {
    var s = DK.store;
    var leagues = s.leagues.length ? s.leagues : DK.LEAGUE_IDS.map(lgOf);
    var liveN = state.today.loading ? 0 : (s.counts.live || 0);
    var upN = state.today.loading ? 0 : (s.counts.up || 0);
    var finN = state.today.loading ? 0 : (s.counts.final || 0);
    var news = s.news[state.today.league === 'all' ? 'nba' : state.today.league];

    /* Keep the chosen status even when that day has no matching events. */
    var active = state.today.status;

    var segs = [
      ['live', 'LIVE NOW', liveN],
      ['up', 'UP NEXT', upN],
      ['final', 'FINAL', finN]
    ];

    /* A league chip narrows the board to that league. Tapping it used to set
       the filter without changing the list, which made the chip look dead. */
    var picked = state.today.league && state.today.league !== 'all' ? state.today.league : null;

    /* Pro leagues always sit above college. The feed sends its leagues in that
       fixed order, so the board keeps the same order on every day and never
       floats a busy college slate above the pros. */
    var rows = leagues.filter(function (l) {
      if (picked && l.id !== picked) return false;
      return DK.eventsFor(l.id).some(function (e) { return e.status.state === active; });
    });

    /* Picking a league opens its board straight away (set in the handler). */

    return '<section class="hero">' +
        '<div class="hero-k">TODAY IN SPORTS</div>' +
        '<h1 class="hero-t">Every game, <em>one place</em></h1>' +
        '<p class="hero-s">Live scores, upcoming games and completed results for the selected day in your local time.</p>' +
      '</section>' +
      pinnedSlateHTML() +
      '<div class="chip-row today-league-chips" style="margin-top:14px">' +
        [['all', 'ALL']].concat(leagues.map(function (l) { return [l.id, l.name]; })).map(function (l) {
          var lg = l[0] === 'all' ? null : lgOf(l[0]);
          return '<button class="pill' + (state.today.league === l[0] ? ' active' : '') + '" data-action="today-league" data-v="' + l[0] + '">' +
            (lg ? leagueLogo(l[0], 'chip') : '') +
            esc(l[1]) + '</button>';
        }).join('') +
        '<button class="pill" data-action="boxing-hub">BOXING</button>' +
      '</div>' +
      '<div class="row-label">MY TEAMS</div>' +
      '<div class="team-wrap">' +
        state.today.myTeams.map(function (ab) {
          var on = state.today.selected.indexOf(ab) !== -1;
          var nm = fullNameForAbbr(ab);
          var tc = teamColorForAbbr(ab);
          return '<button class="team-pill' + (on ? ' on' : '') + '"' +
              (tc ? ' style="--tc:' + tc + ';--tc-soft:' + tintColor(tc, 0.2) + '"' : '') +
              ' data-action="today-team" data-v="' + esc(ab) + '">' +
            '<i class="tp-dot" aria-hidden="true"></i>' +
            '<span class="tp-abbr">' + esc(ab) + '</span>' + (nm && nm !== ab ? ' · ' + esc(nm) : '') + '</button>';
        }).join('') +
        '<button class="team-pill" data-action="add-team">+ ADD TEAM</button>' +
      '</div>' +
      '<div class="seg-status">' +
        segs.map(function (x) {
          return '<button class="ss' + (active === x[0] ? ' on' : '') + '" data-action="today-status" data-v="' + x[0] + '">' +
            x[1] + '<b>' + x[2] + '</b></button>';
        }).join('') +
      '</div>' +
      stepperHTML() +
      '<div class="sync-line">' +
        '<span class="sl-l">' + liveN + ' live · tap a league</span>' +
        '<span class="sl-r js-sync">synced just now</span>' +
        '<span class="sl-btns">' +
          '<button class="btn" data-action="open-line-moves">LINE MOVES</button>' +
          '<button class="btn" data-action="refresh">⟳ REFRESH</button>' +
        '</span>' +
      '</div>' +
      (!state.today.loading && Object.keys(s.byLeague).some(function (id) {
        return (!picked || id === picked) && (s.byLeague[id].offset === 'error' || s.byLeague[id].offset === 'slow');
      }) ? recoveryCard({ kind: 'board', error: 'Some schedule feeds did not answer; the selected day may be incomplete.', lastKnown: s.boardAt, action: 'board-reload', kicker: 'PARTIAL FEED' }) : '') +
      '<div>' + (state.today.loading
        ? '<div class="sk-load-label" style="padding:0 16px 8px">Loading games for ' + esc(fmtDay(boardDate())) + '…</div>' + skeletonHTML('today')
        : leagueAccordion(rows, active)) + '</div>' +
      '<section class="sec">' +
        '<div class="sec-head"><h2 class="sec-title">TOP STORIES</h2>' +
        '<button class="sec-link" data-action="open-feed">SEE ALL</button></div>' +
        newsHTML(news, 4) +
      '</section>';
  }

  function leagueAccordion(rows, active) {
    if (!rows.length) {
      var picked = state.today.league && state.today.league !== 'all' ? state.today.league : null;
      var dayName = state.today.date ? fmtDay(boardDate()).toUpperCase() : 'TODAY';
      var err = DK.store.boardError;
      var pickedBoard = picked && DK.store.byLeague[picked];
      if (!err && pickedBoard && (pickedBoard.offset === 'error' || pickedBoard.offset === 'slow')) {
        err = lgOf(picked).name + ' feed unavailable. Please try again.';
      }
      /* The all-leagues view has no single feed to blame, so a day where every
         feed failed used to read as "no games". Report the missing feeds
         instead: an unanswered schedule is not an empty one. */
      if (!err) {
        var scope = Object.keys(DK.store.byLeague).filter(function (id) {
          return !picked || id === picked;
        });
        var down = scope.filter(function (id) {
          var b = DK.store.byLeague[id];
          return b && (b.offset === 'error' || b.offset === 'slow');
        });
        if (down.length) {
          err = down.length === scope.length
            ? 'None of the ' + down.length + ' schedule feeds answered.'
            : down.length + ' of ' + scope.length + ' schedule feeds did not answer.';
        }
      }

      /* A failed day request must never read as "this day has no games": say
         what happened and offer to fetch it again. */
      if (err) {
        return recoveryCard({
          kind: 'board', error: 'Could not load ' + dayName + '\'s games. ' + err,
          lastKnown: DK.store.boardAt, action: 'board-reload', kicker: 'TODAY BOARD'
        });
      }
      var statusName = active === 'final' ? 'completed' : active === 'up' ? 'upcoming' : 'live';
      if (picked) {
        return '<div class="empty">No ' + statusName + ' ' + esc(lgOf(picked).name) + ' games on ' + esc(dayName) + '.<br>' +
          '<button class="btn sm" style="margin-top:10px" data-action="today-league" data-v="all">SHOW ALL LEAGUES</button>' +
          '<br><button class="btn sm" style="margin-top:8px" data-action="sports-league" data-v="' + esc(picked) + '">OPEN ' +
            esc(lgOf(picked).name) + ' BOARD</button></div>';
      }
      return '<div class="empty">No ' + statusName + ' games on ' + esc(dayName) + '.<br>' +
        '<span style="font-size:11px">Step to another day, or try a different status above.</span></div>';
    }
    return rows.map(function (l) {
      var evs = DK.eventsFor(l.id).filter(function (e) { return e.status.state === active; });
      var liveN = DK.liveCountFor(l.id);
      var open = state.today.open === l.id;
      return '<button class="league-row' + (open ? ' open' : '') + '" data-action="today-league-open" data-v="' + esc(l.id) + '">' +
          leagueLogo(l.id, 'row') +
          '<span class="lr-name">' + esc(l.name) + '</span>' +
          (liveN ? '<span class="lr-live">' + liveN + ' LIVE</span>'
                 : '<span class="lr-off">' + evs.length + ' ' + (active === 'up' ? 'UP NEXT' : 'FINAL') + '</span>') +
          '<svg class="lr-caret" viewBox="0 0 24 24"' + (open ? ' style="transform:rotate(180deg)"' : '') + '><path d="M6.5 9.5l5.5 5.5 5.5-5.5"/></svg>' +
        '</button>' +
        (open ? '<div class="league-games">' + evs.map(gameCard).join('') + '</div>' : '');
    }).join('');
  }

  function gameListHTML(list) {
    if (DK.store.boardError && !DK.store.events.length) {
      return recoveryCard({
        kind: 'board', error: DK.store.boardError, lastKnown: DK.store.boardAt,
        action: 'refresh', kicker: 'LIVE BOARD'
      });
    }
    if (!DK.store.events.length) {
      return recoveryCard({
        kind: 'board', error: '', lastKnown: DK.store.boardAt,
        action: 'refresh', kicker: 'LIVE BOARD'
      });
    }
    if (!list.length) {
      return '<div class="empty">No games match those filters.<br>Try another league, or clear the search.</div>';
    }
    return list.map(gameCard).join('');
  }

  function updateBar() {
    var at = DK.store.boardAt;
    return '<div class="update-bar">' +
      '<span class="live-chip' + (DK.store.live ? ' on' : '') + '"><i></i>' + (DK.store.live ? 'LIVE' : 'PAUSED') + '</span>' +
      '<span class="update-txt">' + (at ? 'updated ' + DK.relative(at) + ' · every ' + pollText() + 's' : 'connecting to feed…') + '</span>' +
      '<button class="btn sm" data-action="toggle-live">' + (DK.store.live ? 'PAUSE' : 'RESUME') + '</button>' +
    '</div>';
  }

  function newsHTML(articles, limit) {
    if (!articles) return '<div class="skeleton-row"><span></span><span></span></div>';
    if (!articles.length) return '<div class="empty">No headlines right now.</div>';
    return articles.slice(0, limit || articles.length).map(function (a) {
      return '<article class="story" data-action="open-article" data-id="' + esc(a.id) + '">' +
        (a.image
          ? '<img class="story-img" src="' + esc(a.image) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />'
          : '<div class="story-img story-thumb">' + esc((a.tag || 'ESPN').slice(0, 3).toUpperCase()) + '</div>') +
        '<div class="story-body">' +
          '<div class="story-head">' + esc(a.headline) + '</div>' +
          (a.description ? '<div class="story-desc">' + esc(a.description) + '</div>' : '') +
          '<div class="story-meta">' + esc(a.tag || 'ESPN') + ' · ' +
            esc(DK.relative(new Date(a.published).getTime()) || '') + '</div>' +
        '</div>' +
      '</article>';
    }).join('');
  }

  /* Team abbreviation → full name. The curated list wins so the label stays
     stable: ESPN sends the nickname for some teams ("Chiefs") and the full
     name for others, which would make the pill text flip as the board loads. */
  function fullNameForAbbr(abbr) {
    if (!abbr) return '';
    if (TEAM_NAMES[abbr]) return TEAM_NAMES[abbr];
    var evs = DK.store.events || [];
    for (var i = 0; i < evs.length; i++) {
      if (evs[i].away && evs[i].away.abbr === abbr) return evs[i].away.name || abbr;
      if (evs[i].home && evs[i].home.abbr === abbr) return evs[i].home.name || abbr;
    }
    var groups = [];
    Object.keys(DK.store.standings || {}).forEach(function (k) {
      groups = groups.concat(DK.store.standings[k] || []);
    });
    for (var g = 0; g < groups.length; g++) {
      var rows = (groups[g] && groups[g].rows) || [];
      for (var r = 0; r < rows.length; r++) {
        if (rows[r].team && rows[r].team.abbr === abbr) return rows[r].team.name || abbr;
      }
    }
    return abbr;
  }

  /* Team colours for the My Teams chips. The live board carries ESPN's own
     colours; the fallback map covers a team that is not playing today. Very
     dark shades are lifted so the label stays readable on the dark background. */
  /* Fallback colours for NHL and other clubs that are not in the NBA/NFL
     TEAM_COLORS map in live.js (which carries primary + secondary pairs). */
  var TEAM_COLOR_FALLBACK = {
    KC: '#e31837', DEN: '#0e2240', COL: '#6f263d', BUF: '#00338d', BOS: '#007a33',
    LAL: '#552583', GSW: '#1d428a', NY: '#006bb6', IND: '#002d62', MIL: '#00471b',
    PHI: '#006bb6', LAC: '#c8102e', PHX: '#1d1160', OKC: '#007ac1', POR: '#e03a3e',
    SA: '#8a8d8f', MIA: '#98002e', DAL: '#00538c', TOR: '#ce1141', DET: '#0076b6',
    NE: '#002244', ATL: '#a71930', TB: '#002868', EDM: '#041e42', NYR: '#0038a8',
    HOU: '#03202f', CHI: '#0e3386', GB: '#203731', SF: '#aa0000', SEA: '#002244',
    MIN: '#4f2683', NO: '#101820', CAR: '#0085ca', ARI: '#97233f', LV: '#000000',
    LAC_NFL: '#0080c6', CIN: '#fb4f14', BAL: '#241773', PIT: '#101820', CLE: '#311d00',
    JAX: '#006778', TEN: '#0c2340', WSH: '#5a1414', NYJ: '#125740', NYG: '#0b2265'
  };

  function hexRgb(hex) {
    var h = String(hex || '').replace('#', '');
    if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
    if (!/^[0-9a-f]{6}$/i.test(h)) return null;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  function rgbHex(rgb) {
    return '#' + rgb.map(function (v) {
      var n = Math.max(0, Math.min(255, Math.round(v)));
      return (n < 16 ? '0' : '') + n.toString(16);
    }).join('');
  }
  function teamColorForAbbr(abbr, league) {
    var key = String(abbr || '').toUpperCase();
    var hex = '';
    if (DK && DK.teamColorsFor) {
      var known = (!league || league === 'nba' || league === 'nfl')
        ? ((league && DK.TEAM_COLORS && DK.TEAM_COLORS[league] && DK.TEAM_COLORS[league][key]) ||
          (DK.TEAM_COLORS && ((DK.TEAM_COLORS.nba && DK.TEAM_COLORS.nba[key]) || (DK.TEAM_COLORS.nfl && DK.TEAM_COLORS.nfl[key]))))
        : null;
      if (known) hex = DK.teamColorsFor(league, key).primary;
    }
    if (!hex) hex = TEAM_COLOR_FALLBACK[key];
    if (!hex) {
      var evs = DK.store.events || [];
      for (var i = 0; i < evs.length && !hex; i++) {
        [evs[i].away, evs[i].home].forEach(function (t) {
          if (!hex && t && String(t.abbr).toUpperCase() === key && t.color) hex = t.color;
        });
      }
    }
    var rgb = hexRgb(hex);
    if (!rgb) return null;
    var lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
    /* Only near-black fallback colours need lifting to read on the dark UI. */
    if (lum < 0.16) rgb = rgb.map(function (v) { return v + (255 - v) * 0.45; });
    return rgbHex(rgb);
  }
  function tintColor(hex, alpha) {
    var rgb = hexRgb(hex);
    if (!rgb) return 'rgba(255,255,255,.08)';
    return 'rgba(' + rgb.join(',') + ',' + alpha + ')';
  }

  /* ----------------------------------------------------------------- SPORTS */
  function viewSports() {
    var s = DK.store;
    var leagues = s.leagues.length ? s.leagues : DK.LEAGUE_IDS.map(lgOf);
    var book = bookOf(state.book);
    var total = s.counts.total || 0;

    return '<section class="hero">' +
        '<div class="hero-k">THE SLATE' +
          (total ? '<span class="hero-n">+' + total + ' GAMES</span>' : '') + '</div>' +
        '<h1 class="hero-t">Every sport, <em>one board</em></h1>' +
        '<p class="hero-s">' + (s.counts.live || 0) + ' live games, ' + (s.counts.up || 0) +
          ' still to come across ' + leagues.length + ' leagues. Tap a league for its card, its scores and its locker room.</p>' +
      '</section>' +
      '<div class="book-mini">' +
        '<button class="bm-chip" data-action="open-books" aria-label="Change your sportsbook">' +
          '<span class="bm-dot" style="background:' + esc(book.color) + '"></span>' +
          '<span class="bm-k">BOOK</span><b>' + esc(book.name) + '</b>' +
          '<svg viewBox="0 0 24 24" class="caret"><path d="M6.5 9.5l5.5 5.5 5.5-5.5"/></svg>' +
        '</button>' +
        '<button class="bm-open" data-action="open-book-site">OPEN</button>' +
      '</div>' +
      '<section class="sec"><div class="sec-head">' +
        '<h2 class="sec-title">LEAGUES</h2>' +
        '<span class="sec-link">' + leagues.length + ' ON THE BOARD</span></div>' +
        '<div class="league-grid">' + leagues.map(function (l) {
          var evs = DK.eventsFor(l.id);
          var liveN = evs.filter(function (e) { return e.status.state === 'live'; }).length;
          var upN = evs.filter(function (e) { return e.status.state === 'up'; }).length;
          var picks = (function () {
            var ids = {};
            evs.forEach(function (e) { ids[e.id] = 1; });
            return state.slip.legs.filter(function (x) {
              return ids[String(x.key).split(':')[0]];
            }).length;
          })();
          var leagueBoard = s.byLeague[l.id];
          var unavailable = leagueBoard && (leagueBoard.offset === 'error' || leagueBoard.offset === 'slow');
          var cap = unavailable ? 'Feed unavailable' : liveN ? (liveN + ' live now') : (evs.length ? 'No games in play' : 'Off today');
          return '<button class="league-card" data-action="sports-league" data-v="' + esc(l.id) + '">' +
            '<div class="lc-top">' +
              leagueLogo(l.id, 'card') +
              '<span class="lc-name">' + esc(l.name) + '</span>' +
              '<span class="lc-slips">' + picks + ' slips</span>' +
            '</div>' +
            '<div class="lc-nums">' +
              '<div class="n-live"><b>' + liveN + '</b><em>live</em></div>' +
              '<div class="n-up"><b>' + upN + '</b><em>upcoming</em></div>' +
            '</div>' +
            '<div class="lc-cap">' + esc(cap) + '</div>' +
            '<div class="lc-slip">' + (evs.length ? esc(l.label) : 'No slips posted yet') + '</div>' +
          '</button>';
        }).join('') + boxingCardHTML() + '</div></section>' +
      '<section class="sec"><div class="sec-head">' +
        '<h2 class="sec-title">STANDINGS</h2>' +
        '<button class="sec-link" data-action="open-stats-teams">FULL TABLE</button></div>' +
        '<div class="chip-row">' + leagues.map(function (l) {
          return '<button class="pill' + (state.sports.standingsLeague === l.id ? ' active' : '') + '" data-action="sports-standings" data-v="' + l.id + '">' +
            leagueLogo(l.id, 'chip') + esc(l.name) + '</button>';
        }).join('') + '</div>' +
        '<div style="height:10px"></div>' +
        (s.standings[state.sports.standingsLeague]
          ? standingsTable(s.standings[state.sports.standingsLeague], 6, state.sports.standingsLeague)
          : '<div class="skeleton-row"><span></span><span></span><span></span></div>') +
      '</section>' +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px">' + total + ' games tracked across the board.</p></div>';
  }

  /* --------------------------------------------------------------- STANDINGS
     The feed returns each group in its own internal order, so rows have to be
     ranked here before they are shown. Sorting by win percentage (then wins,
     then point differential) means the top row is always the team that is
     actually ahead, and the rank number on the left matches that order. */

  function pctNum(v) {
    if (v == null) return -1;
    var s = String(v).replace(/[^0-9.]/g, '');
    if (s === '' || s === '.') return -1;
    var n = Number(s);
    if (!isFinite(n)) return -1;
    /* "833" (thousandths) vs ".833" — normalise both to 0..1. */
    if (n > 1 && n <= 1000) n = n / 1000;
    return n;
  }
  function numOr(v, fallback) {
    var n = Number(String(v == null ? '' : v).replace(/[^0-9.-]/g, ''));
    return isFinite(n) ? n : (fallback == null ? 0 : fallback);
  }

  function rankedRows(group) {
    var rows = (group && group.rows) || [];
    var out = rows.slice();
    out.sort(function (a, b) {
      var pa = pctNum(a.stats.winPercent), pb = pctNum(b.stats.winPercent);
      if (pb !== pa) return pb - pa;
      var wa = numOr(a.stats.wins, 0), wb = numOr(b.stats.wins, 0);
      if (wb !== wa) return wb - wa;
      return numOr(b.stats.pointDifferential, 0) - numOr(a.stats.pointDifferential, 0);
    });
    return out;
  }

  function streakChip(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s || s === '-') return '<span class="st-streak">—</span>';
    var win = /^W/i.test(s);
    var loss = /^L/i.test(s);
    var cls = win ? ' is-w' : loss ? ' is-l' : '';
    return '<span class="st-streak' + cls + '">' + esc(s.toUpperCase()) + '</span>';
  }

  /* Standings ladder.
     The old version was a wide grid of small numbers, so the only way to tell
     who was ahead was to read every column. This one is built around a
     proportional bar: each row's win percentage is drawn as a bar scaled
     against the group's own range, so the ranking is visible without reading
     a single number. Rank badge, full team name and the gap to the leader are
     all on the row, and the whole row opens the team page. */
  function standingsTable(groups, limit, leagueId) {
    if (!groups || !groups.length) return '<div class="empty">No standings available for this league.</div>';

    return groups.map(function (g) {
      var rows = rankedRows(g);
      var shown = limit ? rows.slice(0, limit) : rows;

      var best = -1, worst = 2;
      rows.forEach(function (r) {
        var p = pctNum(r.stats.winPercent);
        if (p < 0) return;
        if (p > best) best = p;
        if (p < worst) worst = p;
      });
      if (best < 0) best = 1;
      if (worst > best) worst = best;
      var floor = Math.max(0, worst - 0.06);
      var span = best - floor;
      if (span <= 0.0001) span = 1;

      var leaderW = rows.length ? numOr(rows[0].stats.wins, 0) : 0;
      var leaderL = rows.length ? numOr(rows[0].stats.losses, 0) : 0;

      return '<div class="st-group">' +
        '<div class="st-group-head">' +
          '<span class="st-group-name">' + esc(g.name || 'Standings') + '</span>' +
          '<span class="st-group-meta">' + rows.length + ' TEAMS · TOP TO BOTTOM</span>' +
        '</div>' +
        '<div class="st-table">' +
          shown.map(function (r, i) {
            var st = r.stats || {};
            var hasW = st.wins != null && String(st.wins).trim() !== '';
            var hasL = st.losses != null && String(st.losses).trim() !== '';
            var w = hasW ? String(st.wins) : '';
            var l = hasL ? String(st.losses) : '';

            /* Some feeds (college) send wins but no losses and no win%.
               Derive the percentage rather than printing a broken record. */
            var pct = pctNum(st.winPercent);
            if (pct < 0) {
              var wn = numOr(st.wins, NaN), ln = numOr(st.losses, NaN);
              if (isFinite(wn) && isFinite(ln) && (wn + ln) > 0) pct = wn / (wn + ln);
            }

            var barPct = pct < 0 ? 0 : Math.round(((pct - floor) / span) * 100);
            if (barPct < 4) barPct = pct < 0 ? 0 : 4;
            if (barPct > 100) barPct = 100;

            /* Games behind the top row, so the gap is explicit. */
            var gb = String(st.gamesBehind == null ? '' : st.gamesBehind).trim();
            if ((gb === '' || gb === '-') && i > 0 && pct >= 0 && best > 0) {
              var gw = numOr(st.wins, 0), gl = numOr(st.losses, 0);
              var gap = ((leaderW - gw) + (gl - leaderL)) / 2;
              gb = gap > 0 ? gap.toFixed(1) : '0.0';
            }
            var gbText = (gb === '' || gb === '-') ? '—' : gb;
            if (i === 0) gbText = 'LEADER';

            var rank = i + 1;
            var tier = rank === 1 ? ' is-first' : rank <= 4 ? ' is-top' : '';
            var rec = hasW && hasL ? w + '-' + l : hasW ? w + ' W' : hasL ? l + ' L' : '—';

            return '<button class="st-row' + tier + '" data-action="open-team" data-id="' + esc(r.team.id) +
                '" data-abbr="' + esc(r.team.abbr) + '" data-league="' + esc(leagueId || '') +
                '" data-name="' + esc(r.team.name) + '">' +
              '<span class="st-rank">' + rank + '</span>' +
              '<span class="st-body">' +
                '<span class="st-top">' +
                  logoImg(r.team.logo, 'st-logo', r.team.abbr) +
                  '<span class="st-name">' + esc(r.team.name || r.team.abbr) + '</span>' +
                  streakChip(st.streak) +
                '</span>' +
                '<span class="st-track"><i style="width:' + barPct + '%"></i></span>' +
              '</span>' +
              '<span class="st-right">' +
                '<span class="st-pct">' + (pct < 0 ? '—' : pct.toFixed(3).replace(/^0/, '')) + '</span>' +
                '<span class="st-sub">' + esc(rec) + ' · ' + esc(gbText) + '</span>' +
              '</span>' +
            '</button>';
          }).join('') +
        '</div>' +
        (limit && rows.length > limit
          ? '<button class="st-more" data-action="open-stats-teams">+' + (rows.length - limit) +
            ' more · see the full table ▸</button>'
          : '') +
      '</div>';
    }).join('');
  }

  /* Kept for the team-page entry grid, which is a browse view rather than a table. */
  function teamBoxGrid(groups, limit, leagueId) {
    if (!groups || !groups.length) return '<div class="empty">No teams available for this league.</div>';
    var rows = [];
    groups.forEach(function (g) {
      rankedRows(g).forEach(function (r) { rows.push(r); });
    });
    var seen = {};
    rows = rows.filter(function (r) {
      var k = r.team.id + ':' + r.team.abbr;
      if (seen[k]) return false;
      seen[k] = 1;
      return true;
    });
    return '<div class="box-grid">' + rows.slice(0, limit || rows.length).map(function (r) {
      var w = r.stats.wins != null ? r.stats.wins : '';
      var l = r.stats.losses != null ? r.stats.losses : '';
      var pct = r.stats.winPercent != null ? r.stats.winPercent
        : (r.stats.pointsPercentage != null ? r.stats.pointsPercentage : (r.stats.pct != null ? r.stats.pct : ''));
      return '<button class="tbox" data-action="open-team" data-id="' + esc(r.team.id) + '" data-abbr="' + esc(r.team.abbr) + '" data-league="' + esc(leagueId || '') + '" data-name="' + esc(r.team.name) + '">' +
        '<span class="tbox-top">' + logoImg(r.team.logo, 'tbox-logo', r.team.abbr) +
          '<span class="tbox-rec">' + esc(w) + (w !== '' ? '-' : '') + esc(l) + '</span></span>' +
        '<span class="tbox-name">' + esc(r.team.name) + '</span>' +
        '<span class="tbox-meta">' + (pct !== '' ? esc(pct) + ' win %' : esc(r.team.abbr)) + '</span>' +
        '<span class="tbox-go">TEAM PAGE ▸</span>' +
      '</button>';
    }).join('') + '</div>';
  }

  /* ------------------------------------------------------------------ STATS */
  function viewStats() {
    var s = state.stats;
    var leagues = DK.store.leagues.length ? DK.store.leagues : DK.LEAGUE_IDS.map(lgOf);
    var body;

    if (s.mode === 'teams') {
      var groups = DK.store.standings[s.league];
      body = groups ? standingsTable(groups, 0, s.league) : '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    } else if (s.loading) {
      body = '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    } else if (s.results && s.results.length) {
      body = '<div class="lb-head"><span class="t">SEARCH RESULTS</span>' +
          '<span class="s">' + s.results.length + ' FOUND</span></div>' +
        '<div class="lb-list">' + s.results.map(playerLbRow).join('') + '</div>' +
        '<div class="wrap" style="margin-top:10px"><button class="btn wide" data-action="stats-clear-search">' +
          'BACK TO ' + esc(statName(s.league, s.stat).toUpperCase()) + ' LEADERS</button></div>';
    } else if (s.q && !s.leaders) {
      body = '<div class="empty">No players matched "' + esc(s.q) + '".<br>Try a last name, like Jokic or Judge.</div>';
    } else {
      body = statsLeadersBody();
    }

    return '<section class="hero">' +
        '<div class="hero-k">LEAGUE HUB</div>' +
        '<h1 class="hero-t">Stats, analytics &amp; standings</h1>' +
        '<p class="hero-s">Every league in the app: league-wide leaderboards for every stat, per-player analytics, and team records.</p>' +
      '</section>' +
      '<div class="search-card">' +
        '<div class="row">' +
          '<input id="statsSearch" type="search" placeholder="Search any player — Jokic, Judge, McDa" value="' + esc(s.q) + '" autocomplete="off" />' +
          '<button class="find" data-action="stats-find">FIND PLAYER</button>' +
        '</div>' +
        '<div class="hint">Every player in every league — the search reads ESPN\'s athlete list and opens their season average, last 5, last 10 and home/away splits.</div>' +
      '</div>' +
      '<div class="seg2">' +
        '<button class="s2' + (s.mode === 'players' ? ' on' : '') + '" data-action="stats-mode" data-v="players">PLAYERS</button>' +
        '<button class="s2' + (s.mode === 'teams' ? ' on' : '') + '" data-action="stats-mode" data-v="teams">TEAMS</button>' +
        '<button class="key" data-action="open-stat-key">KEY</button>' +
      '</div>' +
      '<div class="chip-row" style="margin-top:14px">' + leagues.map(function (l) {
        return '<button class="pill' + (s.league === l.id ? ' active' : '') + '" data-action="stats-league" data-v="' + l.id + '">' +
          leagueLogo(l.id, 'chip') + esc(l.name) + '</button>';
      }).join('') + '</div>' +
      (s.mode === 'players' ? statPickerHTML(s) : '') +
      '<div style="height:2px"></div>' +
      body;
  }

  /* Every stat the current league can be ranked by. This is the control that
     was missing: the old screen buried the choice behind a "stat select" that
     only cycled three buckets, so there was no way to reach a real category. */
  var LEAGUE_STATS = {
    nba: [
      ['points', 'Points'], ['rebounds', 'Rebounds'], ['assists', 'Assists'],
      ['steals', 'Steals'], ['blocks', 'Blocks'], ['threes', '3PM'],
      ['fieldGoalPct', 'FG%'], ['minutes', 'Minutes']
    ],
    cbb: [
      ['points', 'Points'], ['rebounds', 'Rebounds'], ['assists', 'Assists'],
      ['steals', 'Steals'], ['blocks', 'Blocks'], ['threes', '3PM'], ['fieldGoalPct', 'FG%']
    ],
    nfl: [
      ['passYards', 'Pass yds'], ['passTD', 'Pass TD'], ['rushYards', 'Rush yds'],
      ['receptions', 'Receptions'], ['recYards', 'Rec yds'], ['tackles', 'Tackles'], ['sacks', 'Sacks']
    ],
    cfb: [
      ['passYards', 'Pass yds'], ['passTD', 'Pass TD'], ['rushYards', 'Rush yds'],
      ['receptions', 'Receptions'], ['recYards', 'Rec yds'], ['tackles', 'Tackles']
    ],
    nhl: [
      ['goals', 'Goals'], ['assists', 'Assists'], ['shots', 'Shots'], ['saves', 'Saves']
    ],
    mlb: [
      ['battingAvg', 'AVG'], ['homeRuns', 'Home runs'], ['rbi', 'RBI'],
      ['strikeouts', 'Strikeouts'], ['era', 'ERA']
    ],
    soccer: [['goals', 'Goals'], ['assists', 'Assists'], ['shots', 'Shots']],
    ufc: [['points', 'Points'], ['assists', 'Assists']]
  };

  function statsForLeague(league) {
    return LEAGUE_STATS[league] || LEAGUE_STATS.nba;
  }

  function statName(league, id) {
    var list = statsForLeague(league);
    for (var i = 0; i < list.length; i++) if (list[i][0] === id) return list[i][1];
    return 'Stat';
  }

  function statPickerHTML(s) {
    var list = statsForLeague(s.league);
    var known = list.some(function (x) { return x[0] === s.stat; });
    var active = known ? s.stat : list[0][0];
    return '<div class="stat-pick">' +
        '<div class="sp-head"><span class="sp-k">RANK BY STAT</span>' +
          '<span class="sp-s">' + esc(lgOf(s.league).name) + ' · season</span></div>' +
        '<div class="sp-row">' + list.map(function (x) {
          return '<button class="sp-chip' + (active === x[0] ? ' on' : '') +
            '" data-action="stats-stat" data-v="' + x[0] + '">' + esc(x[1]) + '</button>';
        }).join('') + '</div>' +
      '</div>';
  }

  function loadStatsLeaders() {
    var s = state.stats;
    var league = s.league;
    var stat = statsForLeague(league).some(function (x) { return x[0] === s.stat; }) ? s.stat : statsForLeague(league)[0][0];
    s.stat = stat;
    var key = league + ':' + stat;
    s.leadersKey = key;
    s.leadersLoading = true;
    s.leadersError = null;
    render();
    DK.API.leaders(league, stat, 30).then(function (d) {
      if (state.stats.leadersKey !== key) return;
      state.stats.leaders = d.players || [];
      state.stats.leadersLoading = false;
      render();
    }).catch(function (err) {
      if (state.stats.leadersKey !== key) return;
      state.stats.leaders = [];
      state.stats.leadersLoading = false;
      state.stats.leadersError = err.message || 'leaders unavailable';
      render();
    });
  }

  function statsLeadersBody() {
    var s = state.stats;
    var key = s.league + ':' + s.stat;
    if (s.leadersKey !== key && !s.leadersLoading) {
      /* Defer so a render never re-enters itself while it is writing markup. */
      setTimeout(loadStatsLeaders, 0);
    }
    if (s.leadersLoading || s.leadersKey !== key) {
      return '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    }
    if (s.leaders && s.leaders.length) {
      return '<div class="lb-head">' +
          '<span class="t">' + esc(statName(s.league, s.stat).toUpperCase()) + ' LEADERS</span>' +
          '<span class="s">' + s.leaders.length + ' SHOWN · TAP A PLAYER</span></div>' +
        '<div class="lb-list">' + s.leaders.map(statLeaderRow).join('') + '</div>' +
        '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">' +
          'Season leaders for ' + esc(lgOf(s.league).name) + ', ranked by ESPN. Tap a player for season ' +
          'averages, last 5 / last 10 splits and the full game log.</p></div>';
    }
    /* The league-wide feed can be unavailable (or the sport has no such stat);
       fall back to the leaders published on today's games rather than a blank
       screen. */
    var fallback = leadersBoard(s.league, s.cat);
    return (s.leadersError
      ? '<div class="banner" style="margin:0 16px 10px">Live league leaders unavailable: ' + esc(s.leadersError) +
        ' <button class="btn sm" data-action="stats-stat" data-v="' + esc(s.stat) + '">RETRY</button></div>'
      : '') + fallback;
  }

  function statLeaderRow(p, i) {
    var tId = p.teamId || teamIdFor(p.league || state.stats.league, p.team);
    return '<div class="lb-row" role="button" tabindex="0" data-action="open-player" data-id="' + esc(p.id) +
        '" data-league="' + esc(state.stats.league) + '" data-name="' + esc(p.name) + '">' +
      '<span class="lb-rank">' + (p.rank || (i + 1)) + '</span>' +
      (p.headshot
        ? '<img class="lb-face" src="' + esc(p.headshot) + '" alt="" loading="lazy" onerror="this.style.visibility=\'hidden\'" />'
        : '<span class="lb-face" style="display:grid;place-items:center;font-size:11px;font-weight:900;color:#6fe3f5">' +
          esc(initials(p.name)) + '</span>') +
      '<span class="lb-who"><span class="lb-name">' +
        (p.jersey ? '<i class="lb-num">#' + esc(p.jersey) + '</i>' : '') +
        esc(p.name) + '</span>' +
        '<span class="lb-meta">' + esc(playerTag('', p.team)) +
          (p.pos ? ' · ' + esc(p.pos) : '') + '</span></span>' +
      '<span class="lb-val">' + esc(p.value) + '</span>' +
      '<span class="lb-go">▸</span>' +
    '</div>';
  }

  function openStatKey() {
    var rows = [
      ['GP', 'Games played'],
      ['PTS', 'Points'],
      ['REB', 'Rebounds'],
      ['AST', 'Assists'],
      ['STL', 'Steals'],
      ['BLK', 'Blocks'],
      ['+/-', 'Point differential while on the floor'],
      ['MIN', 'Minutes played'],
      ['FG / 3PT / FT', 'Made-attempted shooting'],
      ['YDS', 'Yards gained'],
      ['TD', 'Touchdowns'],
      ['G / A', 'Goals and assists'],
      ['SOG', 'Shots on goal'],
      ['SV', 'Saves'],
      ['PCT', 'Win percentage'],
      ['GB', 'Games behind the leader'],
      ['STRK', 'Current streak (W wins, L losses)']
    ];
    var body = '<div class="wrap" style="padding-bottom:6px"><p class="muted" style="font-size:11.5px;margin:0 0 12px">' +
        'What the stat abbreviations on this screen mean.</p></div>' +
      '<div class="lb-list" style="margin:0 14px">' + rows.map(function (r) {
        return '<div class="lb-row"><span class="lb-who"><span class="lb-name">' + esc(r[0]) + '</span>' +
          '<span class="lb-meta">' + esc(r[1]) + '</span></span></div>';
      }).join('') + '</div>' +
      '<div class="wrap" style="margin-top:12px"><button class="btn wide" data-action="close-sheet">GOT IT</button></div>';
    state.sheet = { type: 'stat-key' };
    openSheet(shell('Stat key', 'Abbreviations', body));
  }

  function openStatFilters() {
    var cats = [['general', 'GENERAL', 'Games, minutes and overall usage'],
      ['offense', 'OFFENSE', 'Points, assists, goals, yards'],
      ['defense', 'DEFENSE', 'Rebounds, blocks, steals, tackles']];
    var body = '<div class="wrap" style="padding-bottom:6px"><p class="muted" style="font-size:11.5px;margin:0 0 12px">' +
      'Narrow the leaderboard to one side of the ball.</p></div>' +
      cats.map(function (c) {
        return '<button class="capper" style="width:calc(100% - 28px)" data-action="stats-cat-pick" data-v="' + c[0] + '">' +
          '<div class="capper-main"><div class="capper-name">' + c[1] + '</div>' +
          '<div class="capper-meta">' + c[2] + '</div></div>' +
          (state.stats.cat === c[0] ? '<span class="badge b-green">ACTIVE</span>' : '<span class="badge b-neu">USE</span>') +
        '</button>';
      }).join('') +
      '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">' +
        'Leaderboards come from today\'s games. Pick a league on the STATS screen to change sport.</p></div>';
    state.sheet = { type: 'filters' };
    openSheet(shell('Stat filters', esc(lgOf(state.stats.league).name) + ' · players', body));
  }

  function statLabelFor(league, cat) {
    var L = lgOf(league);
    if (cat === 'defense') return 'DEF — Defensive leaders';
    if (cat === 'general') return 'GP — Games played';
    if (league === 'nba' || league === 'cbb') return 'PTS — Points Per Game';
    if (league === 'nfl' || league === 'cfb') return 'YDS — Passing Yards';
    if (league === 'nhl') return 'G — Goals';
    if (league === 'mlb') return 'AVG — Batting Average';
    if (league === 'soccer') return 'G — Goals';
    return 'Leaderboard — ' + L.name;
  }

  /* Leader categories arrive as short labels ("Pts", "Reb", "Ast", "RAT",
     "Yds", "TD"). Map them onto the three buckets. */
  function catMatches(cat, bucket) {
    if (!bucket || bucket === 'general') return true;
    var c = String(cat || '').toLowerCase();
    if (bucket === 'offense') {
      return /^(pts|ast|rat|fg|3pt|ft|yds|pass|rush|rec|td|g|a|sog|sh|avg|hr|rbi|r|h|sb|g)$/.test(c) ||
        /point|assist|goal|yard|pass|rush|receiv|shoot|score|batting|rating/.test(c);
    }
    return /^(reb|blk|stl|oreb|dreb|tkl|sack|int|sv|sv%|era|k|min)$/.test(c) ||
      /rebound|block|steal|tackle|save|interception|sack|deflect|punt|era/.test(c);
  }

  function playerLbRow(p) {
    var tId = teamIdFor(p.league, p.teamAbbr);
    return '<div class="lb-row" role="button" tabindex="0" data-action="open-player" data-id="' + esc(p.id) +
        '" data-league="' + esc(p.league) + '" data-name="' + esc(p.name) + '">' +
      '<span class="lb-rank">·</span>' +
      (p.headshot
        ? '<img class="lb-face" src="' + esc(p.headshot) + '" alt="" loading="lazy" onerror="this.style.visibility=\'hidden\'" />'
        : '<span class="lb-face" style="display:grid;place-items:center;font-size:11px;font-weight:900;color:' +
          esc(p.teamColor || '#6fe3f5') + '">' + esc(initials(p.name)) + '</span>') +
      '<span class="lb-who"><span class="lb-name">' +
        (p.jersey ? '<i class="lb-num">#' + esc(p.jersey) + '</i>' : '') +
        esc(p.name) + '</span>' +
        '<span class="lb-meta">' + esc(playerTag('', p.team || p.leagueName || '')) +
          (p.pos ? ' · ' + esc(p.pos) : '') + '</span></span>' +
      '<span class="lb-val">▸</span>' +
    '</div>';
  }

  function playerRow(p) {
    var tId = teamIdFor(p.league, p.teamAbbr);
    return '<div class="pbox" role="button" tabindex="0" data-action="open-player" data-id="' + esc(p.id) +
        '" data-league="' + esc(p.league) + '" data-name="' + esc(p.name) + '">' +
      '<span class="pbox-face">' +
        (p.headshot
          ? '<img src="' + esc(p.headshot) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />'
          : '<span class="face" style="background:' + esc(p.teamColor || '#22e1ff') + '">' + esc(initials(p.name)) + '</span>') +
      '</span>' +
      '<span class="pbox-name">' + esc(p.name) + '</span>' +
      '<span class="pbox-meta">' +
        (tId ? linkTeam(tId, p.team, p.league) : esc(p.team || p.leagueName || '')) +
        (p.pos ? ' · ' + esc(p.pos) : '') + '</span>' +
      '<span class="pbox-go">STATS ▸</span>' +
    '</div>';
  }

  /* Numeric value out of a leader's display string ("33 PTS, 11 AST" → 33). */
  function leaderNum(v) {
    var m = String(v == null ? '' : v).match(/-?\d+(\.\d+)?/);
    return m ? Number(m[0]) : -Infinity;
  }

  function leadersBoard(league, cat) {
    var evs = DK.eventsFor(league);
    var rows = [];
    evs.forEach(function (ev) {
      (ev.leaders || []).forEach(function (l) {
        if (catMatches(l.cat, cat)) rows.push({ ev: ev, l: l });
      });
    });
    var L = lgOf(league);
    if (!rows.length) {
      /* No leaderboard published for this league yet. A chip that changes the
         heading and shows nothing reads as broken, so offer the league's own
         games and teams to open instead. */
      var lgEvs = DK.eventsFor(league);
      var games = lgEvs.slice(0, 6).map(function (ev) {
        return '<div class="trend-row" data-action="open-game" data-game="' + esc(ev.id) +
          '" data-league="' + esc(league) + '" data-gtab="players"' +
          ' data-name="' + esc(ev.away.abbr + ' at ' + ev.home.abbr) + '">' +
          '<div><div class="trend-name">' + esc(ev.away.abbr) + ' @ ' +
            esc(ev.home.abbr) + '</div>' +
          '<div class="trend-meta">' + esc(DK.clockLabel(ev.status)) + '</div></div>' +
          '<span class="badge b-cyan">BOX SCORE</span></div>';
      }).join('');
      return '<div class="empty">No player leaderboard published for ' + esc(L.name) + ' right now.' +
          '<br>Open a game for its box score, or search a name above.</div>' +
        (games
          ? '<div class="sec-head" style="padding:0 16px;margin-top:6px"><h2 class="sec-title">' +
            esc(L.name) + ' GAMES</h2></div>' + games
          : '') +
        '<div class="wrap" style="margin-top:10px"><button class="btn wide" data-action="sports-league" data-v="' +
          esc(league) + '">OPEN THE ' + esc(L.name) + ' BOARD</button></div>';
    }

    /* One row per player: keep their best entry in this filter, then rank. */
    var seen = {}, uniq = [];
    rows.forEach(function (r) {
      var id = (r.l.athleteId || r.l.name) + '';
      var cur = seen[id];
      if (!cur) { seen[id] = r; uniq.push(r); return; }
      if (leaderNum(r.l.value) > leaderNum(cur.l.value)) {
        seen[id] = r;
        uniq[uniq.indexOf(cur)] = r;
      }
    });
    uniq.sort(function (a, b) { return leaderNum(b.l.value) - leaderNum(a.l.value); });

    return '<div class="lb-head">' +
        '<span class="t">' + esc(statLabelFor(league, cat).split(' — ')[0]) + '</span>' +
        '<span class="s">' + uniq.length + ' SHOWN · TAP ⇄ TO COMPARE</span></div>' +
      '<div class="lb-list">' + uniq.slice(0, 50).map(function (r, i) {
        var side = r.l.side === 'home' ? r.ev.home : r.ev.away;
        var act = r.l.athleteId
          ? 'data-action="open-player" data-id="' + esc(r.l.athleteId) + '" data-league="' + esc(r.ev.league) + '" data-name="' + esc(r.l.name) + '"'
          : 'data-action="open-game" data-game="' + esc(r.ev.id) + '" data-league="' + esc(r.ev.league) + '" data-gtab="players"';
        return '<div class="lb-row" role="button" tabindex="0" ' + act + '>' +
          '<span class="lb-rank">' + (i + 1) + '</span>' +
          (r.l.headshot
            ? '<img class="lb-face" src="' + esc(r.l.headshot) + '" alt="" loading="lazy" onerror="this.style.visibility=\'hidden\'" />'
            : '<span class="lb-face" style="display:grid;place-items:center;font-size:11px;font-weight:900;color:' +
              esc(side.color || '#6fe3f5') + '">' + esc(initials(r.l.name)) + '</span>') +
          '<span class="lb-who"><span class="lb-name">' +
            (r.l.jersey ? '<i class="lb-num">#' + esc(r.l.jersey) + '</i>' : '') +
            esc(r.l.name) + '</span>' +
            '<span class="lb-meta">' + esc(playerTag('', side.abbr)) + ' · ' + esc(r.l.cat) +
              (r.l.pos ? ' · ' + esc(r.l.pos) : '') + '</span></span>' +
          '<span class="lb-val">' + esc(r.l.value) + '</span>' +
          '<span class="lb-go">▸</span>' +
        '</div>';
      }).join('') + '</div>' +
      '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">' +
        'Leaders are pulled live from today\'s games. Tap a player for season averages and game logs.</p></div>';
  }

  /* ------------------------------------------------------------------- FEED */
  function viewFeed() {
    var s = state.feed;
    loadSharedSlips();
    var leagues = DK.store.leagues.length ? DK.store.leagues : DK.LEAGUE_IDS.map(lgOf);
    var articles = s.league === 'all' ? allNews() : (DK.store.news[s.league] || []);
    return '<section class="hero wrap"><div class="hero-k">THE WIRE</div>' +
        '<h1 class="hero-t">Live feed</h1>' +
        '<p class="hero-s">Headlines, scores and slips from around the leagues</p></section>' +
      '<div class="chip-row">' +
        [['all', 'ALL']].concat(leagues.map(function (l) { return [l.id, l.name]; })).map(function (l) {
          return '<button class="pill' + (s.league === l[0] ? ' active' : '') + '" data-action="feed-league" data-v="' + l[0] + '">' +
            (l[0] === 'all' ? '' : leagueLogo(l[0], 'chip')) + esc(l[1]) + '</button>';
        }).join('') +
      '</div><div style="height:10px"></div>' +
      (articles.length ? articles.slice(0, 20).map(function (a) {
        return '<article class="post news-post">' +
          '<div class="post-head">' +
            (a.image
              ? '<img class="post-img" src="' + esc(a.image) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />'
              : '<span class="face" style="background:linear-gradient(140deg,var(--cyan),var(--magenta))">ESPN</span>') +
            '<div class="post-who"><div class="post-name">' + esc(a.tag || 'ESPN') + '</div>' +
            '<div class="post-sub">' + esc(DK.relative(new Date(a.published).getTime())) + ' · ' + esc(a.type || 'News') + '</div></div>' +
            (a.url ? '<a class="badge b-cyan" href="' + esc(a.url) + '" target="_blank" rel="noopener noreferrer">OPEN</a>' : '') +
          '</div>' +
          '<p class="post-text">' + esc(a.headline) + '</p>' +
          (a.description ? '<p class="post-text" style="color:var(--muted);font-size:12px">' + esc(a.description.slice(0, 220)) + '</p>' : '') +
        '</article>';
      }).join('') : '<div class="skeleton-row"><span></span><span></span><span></span></div>') +
      sharedSlipsSection() + communityFeed();
  }

  function allNews() {
    var out = [];
    DK.LEAGUE_IDS.forEach(function (id) {
      (DK.store.news[id] || []).slice(0, 5).forEach(function (a) { out.push(a); });
    });
    out.sort(function (a, b) { return new Date(b.published) - new Date(a.published); });
    return out;
  }

  function communityFeed() {
    var posts = allPosts();
    return '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">COMMUNITY SLIPS</h2>' +
      '<p class="sec-sub">Sample slips for this build</p></div>' +
      '<button class="sec-link" data-action="tab" data-tab="plus">SLIP HUB</button></div>' +
      posts.map(function (p) {
        var liked = !!state.feed.likes[p.key];
        return '<article class="post">' +
          '<div class="post-head">' +
            '<span class="face" style="width:34px;height:34px;background:' + esc(p.color || '#22e1ff') + '">' + esc(p.initials || initials(p.name)) + '</span>' +
            '<div class="post-who"><div class="post-name">' + esc(p.name) + (p.verified ? '<span class="verified">✓</span>' : '') + '</div>' +
            '<div class="post-sub">' + esc(p.handle) + ' · ' + esc(p.time) + '</div></div>' +
            '<button class="badge b-cyan" data-action="like-post" data-key="' + esc(p.key) + '">' + (liked ? 'LIKED' : 'LIKE') + '</button>' +
          '</div>' +
          '<p class="post-text">' + esc(p.text) + '</p>' +
          (p.slip ? slipBlock(p.slip, p.key) : '') +
          '<div class="post-foot"><span class="act">' + (p.likes + (liked ? 1 : 0)) + ' likes</span><span class="act">' + p.tails + ' tails</span></div>' +
        '</article>';
      }).join('') + '</section>';
  }

  function slipBlock(slip, postKey) {
    return '<div class="slip">' +
      '<div class="slip-head"><span class="slip-title">' + esc(slip.title) + '</span><span class="badge b-gold">' + esc(slip.book) + '</span></div>' +
      slip.legs.map(function (l) {
        return '<div class="slip-leg"><span>•</span><span class="leg-name">' +
          esc((l.g ? l.g + ' · ' : '') + l.n) + '</span>' +
          (l.o ? '<span class="leg-odds">' + esc(l.o) + '</span>' : '') + '</div>';
      }).join('') +
      '<div class="slip-leg" style="background:rgba(255,255,255,.03)"><span class="leg-name" style="color:var(--muted)">' +
        esc(slip.stake) + ' to win</span><span class="leg-odds" style="color:var(--gold)">' + esc(slip.odds) + '</span></div>' +
      (postKey ? '<div class="slip-tail"><button class="btn sm primary" data-action="slip-tail-post" data-key="' +
        esc(postKey) + '">TAIL ON ' + esc(bookOf(state.book).short) + '</button></div>' : '') +
    '</div>';
  }

  /* ------------------------------------------------ POSTED BET SLIPS
     A user posts a DraftKings, FanDuel or Novig bet link together with the
     legs. No book exposes readable legs to a link (Novig's API needs signed
     partner keys and its links carry only outcome IDs), so the legs are
     pasted. The server validates the link per book, stores the slip, and the
     feed shows every leg to everyone; the tail sheet re-prices the game
     markets against the live odds feed before the user opens their book. */

  var SLIP_BOOK_META = {};
  BOOKS.forEach(function (b) {
    SLIP_BOOK_META[b.id] = { key: b.id, short: b.short, name: b.name, cls: 'bk-' + b.id };
  });

  function slipBookMeta(slip) {
    var s = slip || {};
    var key = String(s.bookKey || s.book || '').toLowerCase();
    if (SLIP_BOOK_META[key]) return SLIP_BOOK_META[key];
    for (var i = 0; i < BOOKS.length; i++) {
      if (key === BOOKS[i].name.toLowerCase() || key === BOOKS[i].short.toLowerCase()) return SLIP_BOOK_META[BOOKS[i].id];
    }
    return SLIP_BOOK_META.dk;
  }

  function loadSharedSlips(force) {
    if (state.feed.sharedBusy) return;
    if (!force && Date.now() - (state.feed.sharedAt || 0) < 20000) return;
    state.feed.sharedBusy = true;
    DK.API.slips().then(function (d) {
      state.feed.sharedBusy = false;
      state.feed.shared = d.slips || [];
      state.feed.sharedAt = Date.now();
      state.feed.sharedError = null;
      if (state.tab === 'feed' || state.tab === 'plus') softRender();
    }).catch(function (err) {
      state.feed.sharedBusy = false;
      state.feed.sharedError = err.message;
      if (state.tab === 'feed') softRender();
    });
  }

  function importHint(meta) {
    if (meta.key === 'novig') {
      return 'Novig share links carry the outcome IDs, not readable leg names, and its market API needs signed partner keys — so paste the legs too. The link itself is saved and opens the poster\'s exact Novig slip for anyone who tails.';
    }
    return meta.name + ' share links open in its app and do not expose the legs to this site, so paste the legs too. The link is saved so tappers can open the posted slip on ' + meta.name + '.';
  }

  function dkImportSection() {
    var im = state.dkImport || {};
    var meta = slipBookMeta(im);
    return '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">POST A BET SLIP</h2>' +
        '<p class="sec-sub">Post the link and every leg · others view it and can tail</p></div></div>' +
      '<div class="composer dk-composer">' +
        '<div class="chip-row" style="padding:0 0 8px;flex-wrap:wrap;overflow:visible">' +
          BOOKS.map(function (b) {
            return '<button class="pill' + (meta.key === b.id ? ' active' : '') + '" data-action="dk-book" data-v="' + b.id + '">' + esc(b.name.toUpperCase()) + '</button>';
          }).join('') +
        '</div>' +
        '<textarea id="dkSlipText" class="textarea" rows="5" placeholder="One leg per line, with odds — e.g.&#10;LAL @ GSW&#10;LeBron James Over 27.5 Points -115&#10;Stephen Curry Over 24.5 Points -120">' +
          esc(im.text || '') + '</textarea>' +
        '<input id="dkSlipLink" class="dk-input" type="url" inputmode="url" placeholder="' + esc(meta.name) + ' bet link (paste the share link)" value="' + esc(im.link || '') + '" />' +
        '<div class="composer-row">' +
          '<button class="btn sm" data-action="open-books">BOOK: ' + esc(bookOf(state.book).short) + '</button>' +
          '<button class="btn primary" style="flex:1" data-action="dk-parse">GENERATE SLIP</button>' +
        '</div>' +
        '<p class="muted dk-hint">' + esc(importHint(meta)) + '</p>' +
      '</div>' +
      '<div class="dk-steps">' +
        '<span class="dk-steps-k">WHAT POSTING DOES</span>' +
        '<div><b>01</b><span>Legs and the validated link are saved together, so nothing can drift from what you bet.</span></div>' +
        '<div><b>02</b><span>Anyone who tails copies the legs and opens their own book. No link means no tail.</span></div>' +
        '<div><b>03</b><span>Your original slip stays available to open on the book you posted it from.</span></div>' +
      '</div>' +
      dkImportPreview() +
    '</section>';
  }

  function dkImportPreview() {
    var im = state.dkImport;
    if (!im) return '';
    if (im.busy) return '<div class="composer" style="margin-top:10px"><div class="skeleton-row"><span></span><span></span><span></span></div></div>';
    if (im.error) return '<div class="empty" style="margin-top:10px">' + esc(im.error) + '</div>';
    if (!im.legs || !im.legs.length) return '';

    var meta = slipBookMeta(im);
    var stake = im.stake == null ? 25 : Number(im.stake);
    var dec = im.legs.reduce(function (p, l) { return l.odds != null ? p * toDecimal(l.odds) : p; }, 1);
    var total = toAmerican(dec);

    return '<div class="slip dkslip" style="margin-top:10px">' +
      '<div class="slip-head"><span class="slip-title">' + esc(im.title || (meta.short + ' SLIP')) + '</span>' +
        '<span class="badge dk-badge ' + meta.cls + '">' + esc(meta.name.toUpperCase()) + '</span></div>' +
      im.legs.map(function (l, i) {
        return '<div class="slip-leg dk-leg">' +
          '<span class="dk-leg-main"><span class="leg-name">' + esc(l.market) + '</span>' +
            (l.game ? '<span class="dk-leg-game">' + esc(l.game) + '</span>' : '') + '</span>' +
          '<span class="leg-odds">' + (l.odds != null ? esc(oddsLine(l.odds)) : '—') + '</span>' +
          '<button class="slipleg-x" data-action="dk-remove-leg" data-v="' + i + '" aria-label="Remove leg">✕</button>' +
        '</div>';
      }).join('') +
      '<div class="slip-leg" style="background:rgba(255,255,255,.03)"><span class="leg-name" style="color:var(--muted)">TOTAL ODDS</span>' +
        '<span class="leg-odds" style="color:var(--gold)">' + esc(oddsLine(total)) + '</span></div>' +
      (im.link
        ? '<div class="dk-warn" style="background:rgba(34,225,255,.05)"><p style="color:var(--muted)">Link saved · ' +
            esc(im.linkLegs ? im.linkLegs + ' outcomes on the ' + meta.name + ' link' : meta.name + ' link') + '</p></div>'
        : '') +
      (im.warnings && im.warnings.length
        ? '<div class="dk-warn">' + im.warnings.map(function (w) { return '<p>' + esc(w) + '</p>'; }).join('') + '</div>'
        : '') +
      stakeChoicesHTML({ stake: stake, custom: im.customStake, customText: im.customText, action: 'dk-stake', target: 'import', inputId: 'importStakeInput', rowStyle: 'padding:0;margin-top:10px', inputStyle: 'padding:0;margin-top:8px' }) +
      '<div class="slipcard-foot">' +
        '<div class="slipcard-pay"><span class="slipcard-k">' + (stake > 0 ? stakeAmountText(stake) + ' pays' : 'Enter custom amount') + '</span><b>' + (stake > 0 ? '$' + (stake * dec).toFixed(2) : '—') + '</b></div>' +
        '<button class="btn sm primary" data-action="dk-post">POST SLIP</button>' +
      '</div>' +
    '</div>';
  }

  function sharedSlipsSection() {
    var list = state.feed.shared || [];
    return '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">POSTED SLIPS</h2>' +
        '<p class="sec-sub">Posted from DraftKings, FanDuel and Novig by users</p></div>' +
        '<button class="sec-link" data-action="dk-focus">POST ONE</button></div>' +
      (state.feed.sharedError ? '<div class="empty">' + esc(state.feed.sharedError) + '</div>' : '') +
      (list.length
        ? list.map(sharedSlipCard).join('')
        : '<div class="empty" style="padding:14px">No slips posted yet. Post a slip in Slip Hub to be first.</div>') +
    '</section>';
  }

  function sharedSlipCard(s) {
    var posted = s.oddsText || (s.odds != null ? oddsLine(s.odds) : '—');
    var dec = (s.legs || []).reduce(function (p, l) { return l.odds != null ? p * toDecimal(l.odds) : p; }, 1);
    var stake = Number(s.stake) || 25;
    var meta = slipBookMeta(s);
    return '<article class="post">' +
      '<div class="post-head">' +
        '<span class="face dk-face ' + meta.cls + '-face">' + esc(meta.short) + '</span>' +
        '<div class="post-who"><div class="post-name">' + esc(s.author || 'degenking_rj') +
          '<span class="verified">✓</span></div>' +
          '<div class="post-sub">' + esc(DK.relative(s.at || Date.now())) + ' · ' + esc(meta.name) + ' slip</div></div>' +
      '</div>' +
      '<div class="slip dkslip">' +
        '<div class="slip-head"><span class="slip-title">' + esc(s.title || (meta.short + ' SLIP')) +
          ' <span class="badge dk-badge ' + meta.cls + '">' + esc(meta.name.toUpperCase()) + '</span></span>' +
          '<span class="slip-title" style="color:var(--gold)">' + esc(posted) + '</span></div>' +
        (s.legs || []).map(function (l) {
          return '<div class="slip-leg dk-leg"><span class="dk-leg-main"><span class="leg-name">' + esc(l.market || '') + '</span>' +
            (l.game ? '<span class="dk-leg-game">' + esc(l.game) + '</span>' : '') + '</span>' +
            '<span class="leg-odds">' + (l.odds != null ? esc(oddsLine(l.odds)) : '—') + '</span></div>';
        }).join('') +
        '<div class="slip-leg" style="background:rgba(255,255,255,.03)"><span class="leg-name" style="color:var(--muted)">$' +
          esc(String(stake)) + ' pays</span><span class="leg-odds" style="color:var(--gold)">$' +
          (stake * dec).toFixed(2) + '</span></div>' +
        '<div class="slip-tail">' +
          '<button class="btn sm primary" data-action="tail-slip" data-id="' + esc(s.id) + '">TAIL · LIVE ODDS</button>' +
          (s.link ? '<a class="btn sm" href="' + esc(s.link) + '" target="_blank" rel="noopener noreferrer">OPEN ON ' +
            esc(meta.key === 'novig' ? 'NOVIG' : meta.name.toUpperCase()) + '</a>' : '') +
        '</div>' +
      '</div>' +
      '<div class="post-foot"><span class="act">' + esc(String(s.tails || 0)) + ' tails</span>' +
        '<span class="act">' + esc(String((s.legs || []).length)) + ' legs</span></div>' +
    '</article>';
  }

  /* ------------------------------------------------------------- TAIL SHEET */

  function teamNames(team) {
    return [team.abbr, team.name, team.full].filter(Boolean).map(function (x) { return String(x).toLowerCase(); });
  }
  function textHasTeam(text, team) {
    return teamNames(team).some(function (n) { return n && n.length > 2 && text.indexOf(n) >= 0; });
  }
  function legEvent(leg) {
    var text = ((leg.game || '') + ' ' + (leg.team || '')).toLowerCase();
    var best = null, score = 0;
    DK.store.events.forEach(function (ev) {
      var s = 0;
      if (textHasTeam(text, ev.away)) s += 2;
      if (textHasTeam(text, ev.home)) s += 2;
      if (s > score) { score = s; best = ev; }
    });
    if (!best) return null;
    if (/@|\bvs\b/i.test(leg.game || '') && score < 4) return null;
    return best;
  }

  /* Current market price for a leg, or null when the free feed cannot price it
     (player props are not in it, and a game may have dropped off the board). */
  function tailLegPrice(leg) {
    if (!leg || leg.odds == null) return null;
    if (leg.kind === 'prop' || leg.kind === 'other') return null;
    var ev = null;
    var eid = String(leg.key || '').split(':')[0];
    if (/^\d+$/.test(eid)) ev = DK.findEvent(eid);
    if (!ev) ev = legEvent(leg);
    if (!ev || !ev.odds) return null;
    var o = hubOddsFor(ev) || ev.odds;
    /* Side detection looks at the selection only: the game line carries both
       teams, so including it would match both sides of a moneyline. */
    var text = ((leg.team || '') + ' ' + (leg.market || '')).toLowerCase();
    var away = textHasTeam(text, ev.away) || !!(leg.team && ev.away && leg.team === ev.away.abbr);
    var home = textHasTeam(text, ev.home) || !!(leg.team && ev.home && leg.team === ev.home.abbr);
    if (!leg.team && leg.side === 'away') away = true;
    if (!leg.team && leg.side === 'home') home = true;

    if (leg.kind === 'ml') {
      if (away && !home && o.awayML != null) return { price: o.awayML };
      if (home && !away && o.homeML != null) return { price: o.homeML };
      return null;
    }
    if (leg.kind === 'spread') {
      var team = away && !home ? ev.away : (home && !away ? ev.home : null);
      if (!team) return null;
      var price = team === ev.away ? o.awaySpreadOdds : o.homeSpreadOdds;
      var line = team === ev.away ? o.awaySpread : o.homeSpread;
      if (price == null) return null;
      return { price: price, line: line, lineMoved: leg.line != null && line != null && Number(leg.line) !== Number(line) };
    }
    if (leg.kind === 'total') {
      if (o.total == null) return null;
      var p = leg.side === 'under' ? o.underOdds : o.overOdds;
      if (p == null) return null;
      return { price: p, line: o.total, lineMoved: leg.line != null && Number(leg.line) !== Number(o.total) };
    }
    return null;
  }

  var tailTimer = null;
  function stopTailPoll() {
    if (tailTimer) clearInterval(tailTimer);
    tailTimer = null;
  }

  function openTail(id) {
    var slip = null;
    (state.feed.shared || []).forEach(function (s) { if (String(s.id) === String(id)) slip = s; });
    if (!slip) { toast('That slip is gone'); return; }
    /* Default to the book the slip was posted from when this build supports it,
       so a Novig slip tails toward Novig instead of the user's last book. */
    var tailBook = state.book;
    BOOKS.forEach(function (b) { if (slip.bookKey && b.id === slip.bookKey) tailBook = b.id; });
    state.tail = { slip: slip, book: tailBook, stake: slip.stake || 25, customStake: false, customText: '', done: false };
    state.sheet = { type: 'tail' };
    renderTail();
    /* Re-price while the sheet is open so the posted → now columns move with
       the board instead of freezing at the moment it was opened. */
    stopTailPoll();
    tailTimer = setInterval(function () {
      if (state.sheet && state.sheet.type === 'tail' && state.tail) renderTail(true);
      else stopTailPoll();
    }, 15000);
  }

  function renderTail(keepScroll) {
    var t = state.tail;
    if (!t) return;
    var bodyEl = sheetEl.querySelector('.sheet-body');
    var y = keepScroll && bodyEl ? bodyEl.scrollTop : 0;
    var bk = bookOf(t.book);
    var slip = t.slip;
    var meta = slipBookMeta(slip);
    var rows = slip.legs.map(function (l) { return { leg: l, live: tailLegPrice(l) }; });
    var dec = 1, priced = 0, livePriced = 0;
    rows.forEach(function (r) {
      var price = r.live ? r.live.price : r.leg.odds;
      if (price != null) { priced++; dec *= toDecimal(price); }
      if (r.live && r.live.price != null) livePriced++;
    });
    var complete = priced === rows.length && rows.length > 0;
    var stake = t.stake == null ? 25 : Number(t.stake);
    var pays = complete && stake > 0 ? stake * dec : 0;

    var body =
      '<div class="wrap dk-tail-head">' +
        '<span class="dk-flag">' + esc(meta.name.toUpperCase() + ' SLIP') + '</span>' +
        '<div class="dk-tail-title">' + esc(slip.title || (meta.short + ' slip')) + '</div>' +
        '<div class="dk-tail-sub">' + esc(slip.author || 'degenking_rj') + ' · ' + rows.length + ' legs · posted ' +
          esc(slip.oddsText || '—') + ' · $' + esc(String(slip.stake || 25)) + '</div>' +
        (slip.link
          ? '<a class="btn sm" style="margin-top:8px;display:inline-block" href="' + esc(slip.link) + '" target="_blank" rel="noopener noreferrer">OPEN POSTED ' +
              esc(meta.name.toUpperCase()) + ' LINK</a>'
          : '') +
      '</div>' +
      '<div class="chip-row" style="flex-wrap:wrap">' +
        BOOKS.map(function (b) {
          return '<button class="pill' + (b.id === t.book ? ' active' : '') + '" data-action="tail-book" data-v="' + b.id + '">' +
            esc(b.short) + '</button>';
        }).join('') +
      '</div>' +
      '<div class="dk-live-head"><span>SELECTION</span><span>POSTED / NOW</span></div>' +
      rows.map(function (r) {
        var posted = r.leg.odds != null ? toDecimal(r.leg.odds) : null;
        var live = r.live ? toDecimal(r.live.price) : null;
        var better = live != null && posted != null && live > posted;
        var worse = live != null && posted != null && live < posted;
        return '<div class="trend-row dk-tail-row">' +
          '<div><div class="trend-name">' + esc(r.leg.market) + '</div>' +
          '<div class="trend-meta">' + esc(r.leg.game || 'Selection') +
            (r.live && r.live.lineMoved && r.live.line != null
              ? ' · line now ' + esc((r.live.line > 0 ? '+' : '') + r.live.line)
              : '') + '</div></div>' +
          '<div class="dk-price"><span class="dk-posted">' + (r.leg.odds != null ? esc(oddsLine(r.leg.odds)) : '—') + '</span>' +
            '<span class="dk-now' + (better ? ' up' : worse ? ' down' : '') + '">' +
              (r.live ? esc(oddsLine(r.live.price)) : 'no live price') + '</span></div>' +
        '</div>';
      }).join('') +
      stakeChoicesHTML({ stake: stake, custom: t.customStake, customText: t.customText, action: 'tail-stake', target: 'tail', inputId: 'tailStakeInput', rowStyle: 'margin-top:8px' }) +
      '<div class="xfer-sum">' +
        '<div><span class="xfer-k">Priced live</span><b>' + livePriced + '/' + rows.length + '</b></div>' +
        '<div><span class="xfer-k">Current odds</span><b style="color:var(--gold)">' + (complete ? esc(oddsLine(toAmerican(dec))) : '—') + '</b></div>' +
        '<div><span class="xfer-k">' + (stake > 0 ? stakeAmountText(stake) + ' pays' : 'Enter stake') + '</span><b style="color:var(--green)">' + (complete && stake > 0 ? '$' + pays.toFixed(2) : '—') + '</b></div>' +
      '</div>' +
      (complete ? '' : '<div class="wrap"><p class="muted" style="font-size:10px;margin:0">Player props and any leg without a live price keep their posted number; the total only shows when every leg is priced.</p></div>') +
      (t.done
        ? '<div class="xfer-done"><div class="xfer-done-k">LEGS COPIED FOR ' + esc(bk.name.toUpperCase()) + '</div>' +
            '<div class="xfer-done-t">Legs copied · ' + stakeAmountText(stake) + ' · ' + (complete ? esc(oddsLine(toAmerican(dec))) : 'check the book\'s price') + '</div>' +
            '<div class="xfer-done-s">Paste them into ' + esc(bk.name) + '. On a phone, OPEN launches the app when it is installed; books do not accept prefilled slips from a link.</div></div>' +
          '<div class="wrap" style="margin-top:10px;display:flex;gap:8px">' +
            '<button class="btn primary" style="flex:1" data-action="open-book-app" data-v="' + esc(bk.id) + '">' + esc(bookOpenLabel(bk)) + '</button>' +
            '<button class="btn" data-action="close-sheet">DONE</button></div>'
        : '<div class="wrap" style="margin-top:12px;display:flex;gap:8px">' +
            '<button class="btn" style="flex:1" data-action="tail-copy">COPY LEGS</button>' +
            '<button class="btn primary" style="flex:1" data-action="tail-confirm">TAIL &amp; OPEN ' + esc(bk.short) + '</button></div>') +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px;line-height:1.5;margin:0">' +
        'Prices are the live market feed, not a quote from ' + esc(bk.name) + '. Tailing copies the legs; on a phone OPEN launches the ' + esc(bk.name) + ' app when installed so you can place them.</p></div>';

    openSheet(shell('Tail this slip', esc(bk.name) + ' · live prices', body));
    if (y) {
      var body2 = sheetEl.querySelector('.sheet-body');
      if (body2) body2.scrollTop = y;
    }
  }

  function slipText(slip) {
    var lines = (slip.legs || []).map(function (l) {
      return '• ' + (l.game ? l.game + ' — ' : '') + l.market + (l.odds != null ? ' ' + oddsLine(l.odds) : '');
    });
    return (slip.title || ((slip.book || 'DraftKings') + ' slip')) + '\n' + lines.join('\n') + '\nStake $' + (slip.stake || 25);
  }
  function copyFallbackText(txt) {
    var ta = document.createElement('textarea');
    ta.value = txt;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
  function copyToClipboard(txt, done) {
    function finish(ok) { if (done) done(ok); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { finish(true); }, function () { finish(copyFallbackText(txt)); });
    } else finish(copyFallbackText(txt));
  }
  function copySlip(slip) {
    copyToClipboard(slipText(slip), function (ok) {
      toast(ok ? 'Legs copied — paste them into your book' : 'Copy is blocked in this browser');
    });
  }
  function slipCopySummaryFor(bookId, total) {
    var legs = state.slip.legs || [];
    var stake = state.slip.stake == null ? 100 : Number(state.slip.stake);
    var bk = bookOf(bookId);
    var lines = [bk.name + ' · DegenKings ' + legs.length + '-leg parlay'];
    legs.forEach(function (l) {
      lines.push('• ' + (l.game ? l.game + ' — ' : '') + (l.market || '') + (l.odds != null ? ' (' + oddsLine(l.odds) + ')' : ''));
    });
    lines.push('Stake: ' + stakeAmountText(stake));
    if (total && total.complete && total.dec) {
      lines.push('Odds: ' + oddsLine(total.odds) + ' · Payout: $' + (stake * total.dec).toFixed(2) + (total.estimated ? ' (est.)' : ''));
    }
    lines.push('DegenKings takes no wagers.');
    return lines.join('\n');
  }

  /* ==================================================================
     UNIVERSAL SLIP
     Build a parlay from the live lines on the board, then import it
     into a book. A book that does not list a leg skips that leg and
     the slip is re-priced on what is left: a partial transfer.
     ================================================================== */

  var SLIP_STAKES = [10, 25, 50, 100];

  /* The preset stake chips plus an OTHER chip that opens a custom amount
     field. The amount feeds the total-odds payout and saved slips directly. */
  function stakeAmountText(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return '$0';
    var r = Math.round(n * 100) / 100;
    return '$' + r.toLocaleString('en-US', { minimumFractionDigits: r % 1 ? 2 : 0, maximumFractionDigits: 2 });
  }
  function cleanStakeText(raw) {
    var v = String(raw == null ? '' : raw).replace(/[^0-9.]/g, '');
    var i = v.indexOf('.');
    if (i !== -1) v = v.slice(0, i + 1) + v.slice(i + 1).replace(/\./g, '');
    return v.slice(0, 12);
  }
  function parseStakeValue(raw) {
    var n = Number(cleanStakeText(raw));
    if (!isFinite(n) || n <= 0) return 0;
    return Math.min(1000000, Math.round(n * 100) / 100);
  }
  function stakeChoicesHTML(opts) {
    var stake = Number(opts.stake) || 0;
    var alwaysCustom = !!opts.alwaysCustom;
    var customOn = !!opts.custom || SLIP_STAKES.indexOf(stake) === -1;
    var customText = opts.customText != null && opts.customText !== '' ? opts.customText
      : (customOn && stake > 0 ? String(stake) : '');
    var html = '<div class="' + ((opts.rowClass || 'chip-row') + ' stake-row') + '"' + (opts.rowStyle ? ' style="' + opts.rowStyle + '"' : '') + '>' +
      SLIP_STAKES.map(function (s) {
        return '<button class="pill' + (!customOn && stake === s ? ' active' : '') + '" type="button" data-action="' + opts.action + '" data-v="' + s + '">$' + s + '</button>';
      }).join('') +
      (alwaysCustom ? '' : '<button class="pill stake-other' + (customOn ? ' active' : '') + '" type="button" data-action="stake-other" data-target="' + opts.target + '" data-input="' + opts.inputId + '" aria-expanded="' + (customOn ? 'true' : 'false') + '">OTHER</button>') +
    '</div>';
    if (alwaysCustom) {
      html += '<div class="stake-custom stake-custom-inline">' +
        '<span aria-hidden="true">$</span>' +
        '<input id="' + opts.inputId + '" class="stake-input" type="text" inputmode="decimal" autocomplete="off" placeholder="Custom stake" aria-label="Custom bet amount" value="' + esc(customOn ? customText : '') + '" />' +
      '</div>';
    } else if (customOn) {
      html += '<div class="stake-custom"' + (opts.inputStyle ? ' style="' + opts.inputStyle + '"' : '') + '>' +
        '<span aria-hidden="true">$</span>' +
        '<input id="' + opts.inputId + '" class="stake-input" type="text" inputmode="decimal" autocomplete="off" placeholder="Enter custom amount" aria-label="Custom bet amount" value="' + esc(customText) + '" />' +
      '</div>';
    }
    return html;
  }
  function stakeContext(target) {
    if (target === 'slip') return state.slip;
    if (target === 'tail') return state.tail;
    if (target === 'transfer') return state.transfer;
    if (target === 'import') return state.dkImport;
    return null;
  }
  function stakeInputIdFor(target) {
    return target === 'slip' ? 'slipStakeInput' : target === 'tail' ? 'tailStakeInput'
      : target === 'transfer' ? 'transferStakeInput' : target === 'import' ? 'importStakeInput' : '';
  }
  function focusStakeInput(id, selectAll) {
    if (!id) return;
    setTimeout(function () {
      var el = document.getElementById(id);
      if (!el) return;
      try { el.focus(); } catch (e) {}
      if (selectAll) { try { el.select(); } catch (e) {} }
    }, 0);
  }
  function renderStakeContext(target, focusId, selectAll) {
    var active = document.activeElement;
    var activeId = active && active.id;
    var start = null, end = null;
    if (activeId) { try { start = active.selectionStart; end = active.selectionEnd; } catch (e) {} }
    if (target === 'slip') persistSlip();
    if (target === 'slip' || target === 'import') softRender();
    else if (target === 'tail') renderTail(true);
    else if (target === 'transfer') renderTransfer(true);
    if (focusId) focusStakeInput(focusId, selectAll);
    else if (activeId && (target === 'tail' || target === 'transfer')) {
      setTimeout(function () {
        var el = document.getElementById(activeId);
        if (!el) return;
        try { el.focus(); } catch (e) {}
        if (start != null && el.setSelectionRange) { try { el.setSelectionRange(start, end); } catch (e) {} }
      }, 0);
    }
  }
  /* How often a book skips a leg. Real sportsbooks need their own feed,
     so this is a stable sample model, not live book data. */
  var BOOK_SKIP = { dk: 20, fd: 25, czr: 35, novig: 20, mgm: 30, poly: 20, kalshi: 20 };

  function toDecimal(a) {
    a = Number(a);
    if (!isFinite(a) || a === 0) return 1.909;
    return a > 0 ? 1 + a / 100 : 1 + 100 / Math.abs(a);
  }
  function toAmerican(d) {
    d = Number(d);
    if (!isFinite(d) || d <= 1) return 0;
    return d >= 2 ? Math.round((d - 1) * 100) : -Math.round(100 / (d - 1));
  }
  function americanFromText(v) {
    if (v == null) return null;
    var m = String(v).replace(/[^0-9+-]/g, '');
    if (m === '' || m === '-' || m === '+') return null;
    var n = Number(m);
    return isFinite(n) && n !== 0 ? n : null;
  }
  function moneyFromText(v) {
    var n = Number(String(v == null ? '' : v).replace(/[^0-9.]/g, ''));
    return isFinite(n) && n > 0 ? n : 100;
  }
  function legDecimal(l) { return l.dec || toDecimal(l.odds); }
  function combinedDecimal(legs) {
    return (legs || []).reduce(function (p, l) { return p * legDecimal(l); }, 1);
  }
  function combinedOdds(legs) {
    if (!legs || !legs.length) return 0;
    return toAmerican(combinedDecimal(legs));
  }
  function legAvailable(leg, bookId) {
    if (leg.estimated) return false; /* Model props are not verified sportsbook offers. */
    if (leg.imported) return true; /* Converted cross-book legs can be tailed to any book to check. */
    if (leg.dkGame || leg.propGame || leg.kind === 'prop' || leg.xBook) return true; /* Props can be tailed to any book to check. */
    if (leg.onlyBook) {
      if (leg.onlyBook === bookId) return true;
      /* Props from another book can still be carried to any book to check. */
      if (leg.dkGame || leg.propGame || leg.kind === 'prop' || leg.xBook) return true;
      return false;
    }
    var s = String(leg.key || leg.market || '') + '|' + bookId;
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 16777619) >>> 0; }
    var rate = BOOK_SKIP[bookId] != null ? BOOK_SKIP[bookId] : 20;
    return (h % 100) >= rate;
  }

  /* One market from a live game, priced from the feed. An odds object can be
     passed in so Slip Hub can use the full game-detail prices. */
  function legFrom(ev, kind, side, oddsObj) {
    var o = oddsObj || ev.odds || {};
    var away = ev.away.abbr, home = ev.home.abbr;
    var market = null, price = null;
    if (kind === 'ml') {
      if (side === 'away') { market = away + ' moneyline'; price = o.awayML; }
      else { market = home + ' moneyline'; price = o.homeML; }
    } else if (kind === 'spread') {
      if (side === 'away') {
        if (o.awaySpread == null) return null;
        market = away + ' ' + oddsLine(o.awaySpread);
        price = o.awaySpreadOdds;
      } else {
        if (o.homeSpread == null) return null;
        market = home + ' ' + oddsLine(o.homeSpread);
        price = o.homeSpreadOdds;
      }
    } else if (kind === 'total') {
      if (o.total == null) return null;
      if (side === 'over') { market = 'Over ' + o.total; price = o.overOdds; }
      else { market = 'Under ' + o.total; price = o.underOdds; }
    }
    if (!market) return null;
    var odds = Number(price);
    if (!isFinite(odds) || odds === 0 || Math.abs(odds) > 1500) return null;
    var team = '';
    var line = null;
    if (kind === 'spread') {
      team = side === 'away' ? away : home;
      line = side === 'away' ? o.awaySpread : o.homeSpread;
    } else if (kind === 'ml') {
      team = side === 'away' ? away : home;
    } else if (kind === 'total') {
      line = o.total;
    }
    return {
      key: ev.id + ':' + kind + ':' + side,
      game: away + ' @ ' + home,
      market: market,
      odds: odds,
      dec: toDecimal(odds),
      showOdds: true,
      kind: kind,
      side: side,
      team: team,
      line: line
    };
  }

  function marketPicker(ev, oddsObj) {
    if (!ev) return '';
    var o = oddsObj || hubOddsFor(ev) || ev.odds || {};
    var inSlip = {};
    state.slip.legs.forEach(function (l) { inSlip[l.key] = 1; });
    function btn(kind, side, label, price) {
      var key = ev.id + ':' + kind + ':' + side;
      var p = Number(price);
      var locked = window.DK && DK.marketLocked && DK.marketLocked(ev, kind, o);
      if (locked) {
        return '<button class="mk is-locked" type="button" disabled aria-disabled="true">' +
          esc(label) + '<i>LOCKED</i></button>';
      }
      /* Never fill a missing price with a guessed number: a button without a
         real price is left out and the market says so instead. */
      if (!isFinite(p) || p === 0 || Math.abs(p) > 1500) return '';
      return '<button class="mk' + (inSlip[key] ? ' on' : '') + '" type="button" data-action="slip-add" data-game="' + esc(ev.id) +
        '" data-kind="' + kind + '" data-side="' + side + '" aria-pressed="' + (inSlip[key] ? 'true' : 'false') + '">' +
        esc(label) + '<i>' + esc(oddsLine(p)) + '</i></button>';
    }
    var btns = '';
    if (o.awayML != null) btns += btn('ml', 'away', ev.away.abbr + ' ML', o.awayML);
    if (o.homeML != null) btns += btn('ml', 'home', ev.home.abbr + ' ML', o.homeML);
    if (o.awaySpread != null) btns += btn('spread', 'away', ev.away.abbr + ' ' + oddsLine(o.awaySpread), o.awaySpreadOdds);
    if (o.homeSpread != null) btns += btn('spread', 'home', ev.home.abbr + ' ' + oddsLine(o.homeSpread), o.homeSpreadOdds);
    if (o.total != null) {
      btns += btn('total', 'over', 'Over ' + o.total, o.overOdds);
      btns += btn('total', 'under', 'Under ' + o.total, o.underOdds);
    }
    if (!btns) return '';
    return '<div class="mk-game">' +
      '<div class="mk-head"><span>' + esc(ev.away.abbr + ' @ ' + ev.home.abbr) + '</span>' +
        '<span class="mk-when">' + esc(DK.clockLabel(ev.status)) + '</span></div>' +
      '<div class="mk-grid">' + btns + '</div>' +
      '<p class="mk-tap">Tap a price to add it to your bet slip</p>' +
    '</div>';
  }

  function slipCardHTML() {
    var legs = state.slip.legs;
    var stake = state.slip.stake == null ? 100 : Number(state.slip.stake);
    var pays = stake > 0 ? stake * combinedDecimal(legs) : 0;
    return '<div class="slipcard">' +
      '<div class="slipcard-top">' +
        '<div><div class="slipcard-k">DEGENKINGS SLIP</div>' +
          '<div class="slipcard-t">' + legs.length + '-leg parlay</div></div>' +
                  '<div style="text-align:right"><div class="slipcard-k">' + (legs.some(function (l) { return l.estimated; }) ? 'ESTIMATED TOTAL ODDS' : 'TOTAL ODDS') + '</div>' +
          '<div class="slipcard-v">' + esc(oddsLine(combinedOdds(legs))) + '</div></div>' +
      '</div>' +
      legs.map(function (l) {
        return '<div class="slipleg">' +
          '<div class="slipleg-main"><div class="slipleg-game">' + esc(l.game) + '</div>' +
            '<div class="slipleg-market">' + esc(l.market) + '</div></div>' +
          '<div class="slipleg-odds">' + esc(oddsLine(l.odds)) + (l.estimated ? ' est.' : '') + '</div>' +
          '<button class="slipleg-x" data-action="slip-remove" data-key="' + esc(l.key) + '" aria-label="Remove leg">✕</button>' +
        '</div>';
      }).join('') +
      (legs.some(function (l) { return l.estimated; }) ? '<p class="muted" style="font-size:10px">Model prop lines and assumed -110 odds are estimates, not sportsbook offers. Verify availability and price before betting.</p>' : '') +
      stakeChoicesHTML({ stake: stake, custom: state.slip.customStake, customText: state.slip.customText, action: 'slip-stake', target: 'slip', inputId: 'slipCardStakeInput', rowStyle: 'padding:0;margin-top:10px', inputStyle: 'padding:0;margin-top:8px' }) +
      '<div class="slipcard-foot">' +
        '<div class="slipcard-pay"><span class="slipcard-k">' + (stake > 0 ? stakeAmountText(stake) + (legs.some(function (l) { return l.estimated; }) ? ' estimated payout' : ' pays') : 'Enter custom amount') + '</span><b>' + (stake > 0 ? '$' + pays.toFixed(2) : '—') + '</b></div>' +
        '<button class="btn sm primary" data-action="slip-tail">TAIL ON ' + esc(bookOf(state.book).short) + '</button>' +
      '</div>' +
      '<div class="slipcard-save">' +
        '<button class="btn sm" type="button" data-action="slip-save-later">SAVE FOR LATER</button>' +
        (state.savedSlips.length ? '<button class="btn sm" type="button" data-action="open-saved-slips">SAVED SLIPS (' + state.savedSlips.length + ')</button>' : '') +
      '</div>' +
    '</div>';
  }

  /* ==================================================================
     SLIP HUB — DegenKings Sportsbook board
     Main lines and totals come from the live market feed. Player props
     are real DraftKings prices from the same feed (/api/dk-props). No
     wager is placed on DegenKings: TAIL copies the chosen legs and opens
     the user's preferred book to finish the bet.
     ================================================================== */
  var HUB_FUTURE_LEAGUES = ['nba', 'nhl', 'nfl', 'mlb', 'cbb', 'cfb'];
  var HUB_PROP_LEAGUES = { nba: 1, nfl: 1, nhl: 1, mlb: 1, soccer: 1, cfb: 1, cbb: 1 };
  var HUB_CATS = [['all', 'ALL'], ['props', 'PLAYER PROPS'], ['milestones', 'MILESTONES'], ['specials', 'PLAYER SPECIALS'], ['team', 'TEAM PROPS'], ['game', 'GAME SPECIALS']];
  var hubPropTimer = null;

  function stopHubPropTimer() {
    if (hubPropTimer) clearInterval(hubPropTimer);
    hubPropTimer = null;
  }

  function hubOpenGameIds() {
    var open = state.slipHub.open;
    return Object.keys(open).filter(function (id) {
      return open[id] && DK.findEvent(id);
    });
  }

  /* ---------- DraftKings market helpers (props, specials, futures) ---------- */
  function dkMarketLabel(type, cat) {
    var t = String(type || '');
    if (cat === 'milestones') t = t.replace(/\bMilestones?\b/ig, ' ');
    return t.replace(/\s+/g, ' ').trim();
  }
  function hubTeam(ev, id) {
    if (!ev || id == null) return null;
    if (ev.away && String(ev.away.id) === String(id)) return ev.away;
    if (ev.home && String(ev.home.id) === String(id)) return ev.home;
    return null;
  }
  function hubTeamAbbr(ev, id) {
    var t = hubTeam(ev, id);
    return t ? t.abbr : ('Team ' + id);
  }
  function hubTeamName(ev, id) {
    var t = hubTeam(ev, id);
    return t ? (t.name || t.abbr) : ('Team ' + id);
  }
  function hubAthleteName(gid, id) {
    var p = state.slipHub.names[gid] && state.slipHub.names[gid][String(id)];
    return p && p.name ? p.name : ('Athlete ' + id);
  }
  function dkCardHead(ev, g) {
    if (g.category === 'milestones' && g.entityType === 'athlete') {
      return { title: hubAthleteName(ev.id, g.entityId), sub: dkMarketLabel(g.type, 'milestones') };
    }
    if (g.format === 'milestone' && g.entityType === 'team') {
      return { title: hubTeamName(ev, g.entityId), sub: g.type };
    }
    if (g.category === 'props') {
      return { title: hubAthleteName(ev.id, g.entityId), sub: g.type + (g.lineText ? ' · ' + g.lineText : '') };
    }
    if (g.category === 'team' && g.format === 'ou') {
      return { title: hubTeamName(ev, g.entityId), sub: g.type + (g.lineText ? ' · ' + g.lineText : '') };
    }
    if (g.format === 'ou') return { title: dkMarketLabel(g.type, g.category), sub: g.lineText ? 'Over / Under ' + g.lineText : '' };
    if (g.format === 'spread') return { title: g.type, sub: 'Point spread' };
    if (g.format === 'moneyline') return { title: g.type, sub: '' };
    if (g.format === 'single' || g.category === 'specials') {
      return { title: g.type, sub: g.selections.length + (g.selections.length === 1 ? ' selection' : ' selections') };
    }
    if (g.format === 'yesno') return { title: dkMarketLabel(g.type, g.category), sub: '' };
    return { title: dkMarketLabel(g.type, g.category), sub: g.lineText || '' };
  }
  function dkSelLabel(ev, g, sel) {
    if (sel.label) return sel.label;
    if (sel.entityType === 'team') {
      var ab = hubTeamAbbr(ev, sel.entityId);
      return ab + (sel.lineText ? ' ' + String(sel.lineText) : '');
    }
    if (sel.entityType === 'athlete') return hubAthleteName(ev.id, sel.entityId);
    if (g.entityType === 'team' && g.entityId) return hubTeamAbbr(ev, g.entityId);
    return 'Selection';
  }
  function dkLegText(ev, g, sel) {
    if (g.category === 'props') {
      return hubAthleteName(ev.id, g.entityId) + ' ' + g.type + ' ' + (sel.label || '') + (g.lineText ? ' ' + g.lineText : '');
    }
    if (g.category === 'milestones' && g.entityType === 'athlete') {
      return hubAthleteName(ev.id, g.entityId) + ' ' + (sel.label || '') + ' ' + dkMarketLabel(g.type, 'milestones');
    }
    if (g.format === 'milestone' && g.entityType === 'team') {
      return hubTeamName(ev, g.entityId) + ' ' + (sel.label || '') + ' ' + g.type;
    }
    if (g.category === 'team' && g.format === 'ou') {
      return hubTeamName(ev, g.entityId) + ' ' + (sel.label || '') + ' ' + (g.lineText || '') + ' ' + g.type;
    }
    if (g.format === 'ou') return (sel.label || '') + ' ' + (g.lineText || '') + ' ' + g.type;
    if (g.format === 'spread') return hubTeamAbbr(ev, sel.entityId) + ' ' + String(sel.lineText || '') + ' ' + g.type;
    if (g.format === 'moneyline') {
      return (sel.entityType === 'team' ? hubTeamName(ev, sel.entityId) : (sel.label || '')) + ' ' + g.type;
    }
    if (g.category === 'specials' || g.format === 'single') return dkSelLabel(ev, g, sel) + ' ' + g.type;
    return g.type + ' · ' + dkSelLabel(ev, g, sel);
  }
  function dkOfferBtn(ev, g, sel, label) {
    var key = 'dk:' + ev.id + ':' + g.key + ':' + sel.key;
    var on = false;
    state.slip.legs.forEach(function (l) { if (l.key === key) on = true; });
    var txt = label || dkSelLabel(ev, g, sel);
    return '<button class="mk dk-sel' + (on ? ' on' : '') + '" data-action="slip-dk-add" data-game="' + esc(ev.id) +
      '" data-league="' + esc(ev.league) + '" data-market="' + esc(g.key) + '" data-sel="' + esc(sel.key) +
      '" aria-pressed="' + (on ? 'true' : 'false') + '"><span class="dk-sel-l">' + esc(txt) + '</span><i>' +
      esc(sel.text || oddsLine(sel.odds)) + lineMoveSlot(ev.id, g.key, sel.key) + '</i></button>';
  }
  /* Find the live market for a DraftKings slip leg. An exact key match is
     used first; when a total or spread line moved, the nearest line of the
     same market is used and the drawer shows the new number. */
  function hubFindMarketForLeg(leg) {
    var groups = state.slipHub.markets && state.slipHub.markets[leg.dkGame];
    if (!groups) return null;
    var i, j, g, s;
    for (i = 0; i < groups.length; i++) {
      g = groups[i];
      if (g.key !== leg.dkMarket) continue;
      for (j = 0; j < g.selections.length; j++) {
        if (g.selections[j].key === leg.dkSel) return { m: g, s: g.selections[j] };
      }
    }
    var cands = groups.filter(function (g2) {
      return g2.category === leg.dkCat && g2.format === leg.dkFmt && g2.type === leg.dkGroupType &&
        g2.entityType === leg.dkEntityType && String(g2.entityId || '') === String(leg.dkEntityId || '');
    });
    if (!cands.length) return null;
    var target = leg.dkLine != null ? Number(leg.dkLine) : null;
    if (target != null && isFinite(target)) {
      cands.sort(function (a, b) {
        var al = a.line != null ? Number(a.line) : Infinity, bl = b.line != null ? Number(b.line) : Infinity;
        return Math.abs(al - target) - Math.abs(bl - target);
      });
    }
    for (i = 0; i < cands.length; i++) {
      g = cands[i];
      for (j = 0; j < g.selections.length; j++) {
        s = g.selections[j];
        if (s.key === leg.dkSel) return { m: g, s: s };
      }
    }
    return null;
  }

  /* One 15s tick for the whole app: refresh the full game-detail prices for
     games on screen or in the slip, refresh any open DraftKings market list
     or market sheet, keep every DraftKings leg current, and keep futures and
     futures legs current. */
  function hubTick() {
    hubEnsureDetails();
    var hub = state.slipHub;
    var ids = {};
    if (state.tab === 'plus' && hub.tab === 'book') {
      if (hub.view === 'futures') loadHubFutures(hub.futuresLeague || 'nba', true);
      else hubOpenGameIds().forEach(function (id) { ids[id] = 1; });
    }
    if (state.sheet && state.sheet.type === 'dkmarkets') {
      ids[state.sheet.id] = 1;
      if (EXTRA_PROP_BOOKS[state.sheet.book || 'dk']) {
        var sxev = emFindEvent(state.sheet.id);
        if (sxev) loadXMarkets(sxev, state.sheet.book, true);
      }
    }
    if (state.sheet && state.sheet.type === 'entity-market' && state.sheet.ev) {
      var hev = state.sheet.ev;
      var hd = hub.details[hev.id];
      if (!hd || (!hd.loading && (!hd.at || Date.now() - hd.at >= 18000))) loadHubDetails(hev);
      loadHubProps(hev, true, true);
      EM_EXTRA_BOOKS.forEach(function (bk) { loadXMarkets(hev, bk, true); });
    }
    state.slip.legs.forEach(function (l) {
      var gid = l.dkGame || l.propGame || l.xGame;
      if (gid && emFindEvent(gid)) ids[gid] = 1;
    });
    Object.keys(ids).forEach(function (id) {
      var ev = emFindEvent(id);
      if (ev) loadHubProps(ev, true, true);
    });
    var fled = {};
    state.slip.legs.forEach(function (l) {
      if (l.dkFuture && l.futureLeague) fled[l.futureLeague] = 1;
    });
    Object.keys(fled).forEach(function (lg) { loadHubFutures(lg, true); });
  }

  function startHubPropTimer() {
    if (hubPropTimer) return;
    hubPropTimer = setInterval(hubTick, 15000);
  }

  function hubNamesFromGame(g) {
    var names = {};
    playersInGame(g).forEach(function (p) { names[String(p.id)] = p; });
    return names;
  }

  /* Player names come from the box score when there is one; before tip-off the
     box score is empty, so fall back to both clubs' rosters. */
  function hubNamesForGame(league, ev, g, existing) {
    var names = {};
    var base = existing || {};
    Object.keys(base).forEach(function (id) { names[id] = base[id]; });
    var fromGame = hubNamesFromGame(g);
    Object.keys(fromGame).forEach(function (id) { names[id] = fromGame[id]; });
    if (Object.keys(names).length) return Promise.resolve(names);
    var sides = [ev.away, ev.home].filter(function (t) { return t && t.id; });
    if (!sides.length) return Promise.resolve(names);
    return Promise.all(sides.map(function (t) {
      return DK.API.team(league, t.id, true).then(function (d) {
        var out = [];
        (d.roster || []).forEach(function (r) {
          if (r && r.id) out.push({ id: r.id, name: r.name, team: t.abbr, number: r.jersey || '' });
        });
        return out;
      }).catch(function () { return []; });
    })).then(function (lists) {
      lists.forEach(function (list) { list.forEach(function (p) { names[String(p.id)] = p; }); });
      return names;
    });
  }

  /* The rolling board feed carries moneyline prices only. The game detail
     carries the full DraftKings prices for spread and total, so each game on
     screen pulls its detail once and refreshes it every 15s while Slip Hub is
     open. Board moneyline prices stay first because they tick faster. */
  function hubOddsFor(ev) {
    var o = ev.odds || {};
    var d = state.slipHub.details && state.slipHub.details[ev.id];
    if (!d || !d.odds) return o;
    var g = d.odds;
    function pick(a, b) { return a != null ? a : b; }
    return {
      provider: pick(o.provider, g.provider),
      awayML: pick(o.awayML, g.awayML),
      homeML: pick(o.homeML, g.homeML),
      awaySpread: pick(o.awaySpread, g.awaySpread),
      homeSpread: pick(o.homeSpread, g.homeSpread),
      awaySpreadOdds: pick(o.awaySpreadOdds, g.awaySpreadOdds),
      homeSpreadOdds: pick(o.homeSpreadOdds, g.homeSpreadOdds),
      total: pick(o.total, g.total),
      overOdds: pick(o.overOdds, g.overOdds),
      underOdds: pick(o.underOdds, g.underOdds),
      open: o.open && Object.keys(o.open).length ? o.open : (g.open || {})
    };
  }

  function loadHubDetails(ev) {
    var hub = state.slipHub;
    var cur = hub.details[ev.id];
    if (cur && cur.loading) return;
    hub.details[ev.id] = { loading: true, at: cur ? cur.at : 0, odds: cur ? cur.odds : null };
    return DK.API.game(ev.league, ev.id).then(function (g) {
      var names = hub.names[ev.id] || {};
      var fresh = hubNamesFromGame(g);
      Object.keys(fresh).forEach(function (id) { names[id] = fresh[id]; });
      hub.names[ev.id] = names;
      if (window.DK && DK.trackMainOdds && g.odds) DK.trackMainOdds(ev.id, g.odds);
      hub.details[ev.id] = { loading: false, at: Date.now(), odds: g.odds || null };
      renderSlipDrawer();
      if (state.tab === 'plus' && hub.tab === 'book') softRender();
      if (state.sheet && state.sheet.type === 'entity-market' && state.sheet.ev && String(state.sheet.ev.id) === String(ev.id)) renderEntityMarketSheet(true);
    }).catch(function () {
      var prev = hub.details[ev.id] || {};
      prev.loading = false;
      prev.at = Date.now();
      hub.details[ev.id] = prev;
      if (state.sheet && state.sheet.type === 'entity-market' && state.sheet.ev && String(state.sheet.ev.id) === String(ev.id)) renderEntityMarketSheet(true);
    });
  }

  function hubEnsureDetails() {
    var hub = state.slipHub;
    var scope = {};
    if (state.tab === 'plus' && hub.tab === 'book') {
      DK.store.events.forEach(function (ev) {
        if (!ev.odds || ev.status.state === 'final') return;
        if (hub.league !== 'all' && ev.league !== hub.league) return;
        scope[ev.id] = 1;
      });
    }
    if (state.sheet && state.sheet.type === 'dkmarkets') {
      var sev = emFindEvent(state.sheet.id);
      if (sev && sev.odds && sev.status.state !== 'final') scope[sev.id] = 1;
    }
    state.slip.legs.forEach(function (l) {
      var eid = String(l.key || '').split(':')[0];
      var ev = emFindEvent(eid);
      if (ev && ev.odds && ev.status.state !== 'final') scope[ev.id] = 1;
    });
    Object.keys(scope).forEach(function (id) {
      var ev = emFindEvent(id);
      if (!ev) return;
      var d = hub.details[ev.id];
      if (d && (d.loading || (d.at && Date.now() - d.at < 18000))) return;
      loadHubDetails(ev);
    });
  }

  function hubStamp(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function loadHubProps(ev, quiet, full) {
    var hub = state.slipHub;
    var gid = ev.id;
    if (hub.loading[gid]) return;
    if (!quiet) { hub.loading[gid] = true; hub.errors[gid] = null; softRender(); }
    var detail = hub.details[gid];
    var gameReq = (detail && detail.at) ? Promise.resolve(null)
      : DK.API.game(ev.league, gid).catch(function () { return null; });
    return Promise.all([DK.API.dkProps(ev.league, gid, full !== false), gameReq]).then(function (res) {
      return hubNamesForGame(ev.league, ev, res[1], hub.names[gid]).then(function (names) {
        hub.names[gid] = names;
        hub.loading[gid] = false;
        hub.errors[gid] = null;
        var d = res[0] || {};
        hub.props[gid] = d.markets || [];
        hub.updated[gid] = d.updated || '';
        hub.marketMeta[gid] = { groupCount: d.groupCount || 0, offerCount: d.offerCount || 0, empty: !!d.empty, truncated: !!d.truncated, at: Date.now() };
        if (Array.isArray(d.all)) hub.markets[gid] = d.all;
        if (window.DK && DK.trackDkOdds) DK.trackDkOdds(gid, Array.isArray(d.all) ? d.all : (Array.isArray(d.markets) ? d.markets : []));
        renderSlipDrawer();
        if (hub.open[gid] && state.tab === 'plus' && hub.tab === 'book') softRender();
        if (state.sheet && state.sheet.type === 'dkmarkets' && String(state.sheet.id) === String(gid)) renderDkMarketsSheet(true);
        if (state.sheet && state.sheet.type === 'entity-market' && state.sheet.ev && String(state.sheet.ev.id) === String(gid)) renderEntityMarketSheet(true);
      });
    }).catch(function (err) {
      hub.loading[gid] = false;
      if (!quiet) {
        hub.errors[gid] = err.message || 'DraftKings markets are unavailable right now.';
        if (hub.open[gid] && state.tab === 'plus' && hub.tab === 'book') softRender();
        if (state.sheet && state.sheet.type === 'dkmarkets' && String(state.sheet.id) === String(gid)) renderDkMarketsSheet(true);
        if (state.sheet && state.sheet.type === 'entity-market' && state.sheet.ev && String(state.sheet.ev.id) === String(gid)) renderEntityMarketSheet(true);
      }
    });
  }

  /* DraftKings futures for one league (championship, conference, division and
     player awards). Kept for 20s on the client and 30s on the server. */
  function loadHubFutures(league, quiet) {
    var hub = state.slipHub;
    var cur = hub.futures[league];
    if (cur && cur.loading) return;
    if (quiet && cur && cur.at && Date.now() - cur.at < 20000) return;
    if (!cur || !cur.data) {
      hub.futures[league] = { loading: true, data: cur ? cur.data || null : null, at: cur ? cur.at || 0 : 0, error: null };
    }
    return DK.API.dkFutures(league).then(function (d) {
      hub.futures[league] = { loading: false, data: d, at: Date.now(), error: null };
      renderSlipDrawer();
      if (state.tab === 'plus' && hub.tab === 'book' && hub.view === 'futures' && hub.futuresLeague === league) softRender();
    }).catch(function (err) {
      var prev = hub.futures[league] || {};
      if (quiet && prev.data) { prev.loading = false; hub.futures[league] = prev; return; }
      hub.futures[league] = { loading: false, data: prev.data || null, at: prev.at || 0, error: err.message || 'DraftKings futures are unavailable right now.' };
      if (state.tab === 'plus' && hub.tab === 'book' && hub.view === 'futures' && hub.futuresLeague === league) softRender();
    });
  }

  var EXTRA_PROP_BOOKS = { fd: 1, novig: 1, poly: 1, kalshi: 1 };
  function xKey(book, gid) { return book + ':' + gid; }
  var X_STAT_PATTERNS = [
    ['points rebounds assists', 'pra'], ['points and rebounds and assists', 'pra'], ['points rebounds and assists', 'pra'], ['pts reb ast', 'pra'], ['pts rebs asts', 'pra'],
    ['points rebounds', 'pr'], ['points and rebounds', 'pr'], ['points assists', 'pa'], ['points and assists', 'pa'], ['rebounds assists', 'ra'], ['rebounds and assists', 'ra'], ['assists and rebounds', 'ra'], ['assists and points', 'pa'], ['rebounds and points', 'pr'],
    ['free throws made', 'free_throws'], ['field goals made', 'field_goals'], ['carries', 'rushing_attempts'],
    ['steals blocks', 'steals_blocks'], ['steals and blocks', 'steals_blocks'], ['steals + blocks', 'steals_blocks'],
    ['double double', 'double_double'], ['triple double', 'triple_double'],
    ['3 pointers made', 'threes'], ['three pointers made', 'threes'], ['3 point field goals', 'threes'], ['3 pointers', 'threes'], ['three pointers', 'threes'], ['threes', 'threes'], ['three point', 'threes'],
    ['passing and rushing yards', 'pass_rush_yards'], ['passing yds', 'passing_yards'], ['passing yards', 'passing_yards'], ['passing touchdowns', 'passing_tds'], ['passing td', 'passing_tds'],
    ['rushing yds', 'rushing_yards'], ['receiving yds', 'receiving_yards'], ['rec yds', 'receiving_yards'],
    ['passing completions', 'completions'], ['completions', 'completions'], ['passing attempts', 'passing_attempts'],
    ['interceptions thrown', 'passing_ints'], ['interceptions', 'passing_ints'], ['rushing and receiving yards', 'rush_rec_yards'], ['rushing receiving yards', 'rush_rec_yards'],
    ['rushing yards', 'rushing_yards'], ['rushing attempts', 'rushing_attempts'], ['receiving yards', 'receiving_yards'], ['receptions', 'receptions'],
    ['anytime touchdown scorer', 'anytime_td'], ['anytime touchdown', 'anytime_td'], ['first touchdown scorer', 'first_td'], ['first touchdown', 'first_td'], ['touchdowns', 'touchdowns'],
    ['goals assists', 'goals_assists'], ['goals and assists', 'goals_assists'], ['first goal scorer', 'first_goal'], ['shots on goal', 'shots_on_goal'], ['shots on target', 'shots_on_target'], ['shots', 'shots'], ['goals', 'goals'], ['assists', 'assists'], ['saves', 'saves'],
    ['hits runs rbis', 'hrr'], ['hits runs and rbis', 'hrr'], ['pitcher strikeouts', 'strikeouts'], ['strikeouts', 'strikeouts'], ['home runs', 'home_runs'], ['total bases', 'total_bases'], ['hits allowed', 'hits_allowed'], ['hits', 'hits'], ['rbis', 'rbis'], ['runs batted in', 'rbis'], ['walks', 'walks'], ['stolen bases', 'stolen_bases'], ['batter strikeouts', 'batter_strikeouts'], ['earned runs', 'earned_runs'], ['pitcher outs', 'pitching_outs'],
    ['points', 'points'], ['rebounds', 'rebounds'], ['blocks', 'blocks'], ['steals', 'steals'], ['team total', 'team_total']
  ];
  function xStatKeyFromType(text) {
    var s = String(text || '').toLowerCase().replace(/\+/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    for (var i = 0; i < X_STAT_PATTERNS.length; i++) {
      if (s.indexOf(X_STAT_PATTERNS[i][0]) >= 0) return X_STAT_PATTERNS[i][1];
    }
    return s.replace(/ /g, '_');
  }
  function xSideKey(v) {
    var s = String(v || '').toLowerCase().trim();
    if (s === 'yes' || s === 'over') return 'over';
    if (s === 'no' || s === 'under') return 'under';
    return s;
  }
  function propPersonKey(name) {
    var s = String(name || '').toLowerCase();
    try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
    return s.replace(/[.'\u2019,-]/g, ' ').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function namesMatch(a, b, team) {
    var x = propPersonKey(a), y = propPersonKey(b);
    if (!x || !y) return false;
    if (x === y) return true;
    if (team && x.length > 3 && y.length > 3 && (x.indexOf(y) >= 0 || y.indexOf(x) >= 0)) return true;
    return false;
  }
  function propEntityFromMarket(market) {
    var m = String(market || '');
    var ix = m.search(/\s(Over|Under)\s+[\d.]+\s+/i);
    return ix > 0 ? m.slice(0, ix).trim() : '';
  }
  function propRefFromLeg(l) {
    if (!l) return null;
    var gid = l.xBook ? l.xGame : (l.dkGame || (l.kind === 'prop' ? l.propGame : ''));
    if (!gid) return null;
    var category = l.xBook ? (l.xCat === 'team' ? 'team' : (l.xCat === 'props' ? 'props' : '')) :
      (l.dkGame ? (l.dkCat === 'props' || l.dkCat === 'team' ? l.dkCat : '') : 'props');
    if (!category) return null;
    var entityName = '';
    if (l.xBook) entityName = l.xEntityName || propEntityFromMarket(l.market) || l.xEntity || '';
    else if (l.dkGame) {
      if (l.dkEntityType === 'athlete') entityName = hubAthleteName(l.dkGame, l.dkEntityId);
      else if (l.dkEntityType === 'team') entityName = hubTeamName(DK.findEvent(l.dkGame), l.dkEntityId);
      if (!entityName || /^Athlete\s/.test(entityName) || /^Team\s/.test(entityName)) entityName = propEntityFromMarket(l.market) || '';
      if (/^Athlete\s/.test(entityName) || /^Team\s/.test(entityName)) entityName = '';
    } else {
      var p = (state.slipHub.names[l.propGame] || {})[String(l.propId)];
      entityName = (p && p.name) || propEntityFromMarket(l.market) || '';
    }
    var statKey = '';
    if (l.xBook) statKey = l.xStat || (category === 'team' ? 'team_total' : xStatKeyFromType(l.xType || ''));
    else if (l.dkGame) statKey = category === 'team' ? 'team_total' : xStatKeyFromType(l.dkType || l.dkGroupType || '');
    else statKey = xStatKeyFromType(l.propType || '');
    var line = null;
    if (l.xBook && l.xLine != null) line = Number(l.xLine);
    else if (l.dkGame && l.dkLine != null) line = Number(l.dkLine);
    else if (l.kind === 'prop' && l.propLine != null) line = Number(l.propLine);
    if (line != null && !isFinite(line)) line = null;
    var side = l.xBook ? xSideKey(l.xSide || l.xSel || '') : (l.dkGame ? xSideKey(l.dkSel || '') : (l.propSide === 'under' ? 'under' : 'over'));
    return { game: gid, category: category, entityName: entityName, statKey: statKey, line: line, side: side };
  }
  function matchGroupsForRef(groups, gid, ref) {
    if (!groups) return { status: 'unloaded' };
    if (!ref || !ref.entityName || !ref.statKey) return { status: 'none' };
    var ev = DK.findEvent(gid);
    var same = false;
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      if (!g || !g.selections || !g.selections.length) continue;
      if (g.category !== ref.category) continue;
      if (g.format && g.format !== 'ou') continue;
      var st = g.statKey || (g.category === 'team' ? 'team_total' : xStatKeyFromType(g.type || ''));
      if (st !== ref.statKey) continue;
      var gn = g.entityName || g.title || '';
      if (!gn && g.entityType === 'athlete') gn = hubAthleteName(gid, g.entityId);
      if (!gn && g.entityType === 'team' && ev) gn = hubTeamName(ev, g.entityId);
      if (!namesMatch(gn, ref.entityName, ref.category === 'team')) continue;
      same = true;
      if (g.line != null && ref.line != null && Math.abs(Number(g.line) - ref.line) < 0.01) {
        var sel = null;
        (g.selections || []).forEach(function (s) { if (!sel && xSideKey(s.key || s.label || '') === ref.side) sel = s; });
        if (sel && isFinite(Number(sel.odds)) && Number(sel.odds) !== 0) return { status: 'ok', price: Number(sel.odds) };
        return { status: 'noprice' };
      }
    }
    return { status: same ? 'line' : 'none' };
  }
  function getBookOddsData(league) {
    var bo = state.bookOdds;
    bo.req = bo.req || {};
    if (bo.leagues[league] && bo.at[league] && Date.now() - bo.at[league] < 60000) return Promise.resolve(bo.leagues[league]);
    if (bo.req[league]) return bo.req[league];
    bo.req[league] = DK.API.bookOdds(league).then(function (d) {
      bo.leagues[league] = d || { events: [], books: [] };
      bo.at[league] = Date.now();
      bo.errors[league] = null;
      delete bo.req[league];
      return bo.leagues[league];
    }).catch(function (err) { delete bo.req[league]; throw err; });
    return bo.req[league];
  }
  function loadXMarkets(ev, book, quiet) {
    if (!ev || !EXTRA_PROP_BOOKS[book]) return Promise.resolve(null);
    var hub = state.slipHub, key = xKey(book, ev.id);
    if (hub.xloading[key]) return hub.xreq[key] || Promise.resolve(null);
    var meta = hub.xmeta[key];
    if (quiet && meta && meta.at && Date.now() - meta.at < 12000) return Promise.resolve(hub.xmarkets[key] || null);
    hub.xloading[key] = true;
    hub.xerrors[key] = null;
    var p = getBookOddsData(ev.league).then(function (data) {
      var list = data && data[book] && data[book].events;
      var row = findFeedEventIn(ev, list);
      if (!row || !row.id) throw new Error('No ' + bookOf(book).name + ' event was found for this game.');
      return DK.API.bookProps(ev.league, book, row.id);
    }).then(function (d) {
      hub.xmarkets[key] = (d && d.groups) || [];
      if (window.DK && DK.trackDkOdds) DK.trackDkOdds(key, hub.xmarkets[key]);
      hub.xmeta[key] = { updated: (d && d.updated) || '', groupCount: (d && d.groupCount) || 0, offerCount: (d && d.offerCount) || 0, empty: !!(d && d.empty), at: Date.now(), eventId: (d && d.event) || '' };
      hub.xloading[key] = false; hub.xerrors[key] = null; delete hub.xreq[key];
      renderSlipDrawer();
      if (state.sheet && state.sheet.type === 'dkmarkets' && String(state.sheet.id) === String(ev.id) && (state.sheet.book || 'dk') === book) renderDkMarketsSheet(true);
      if (state.sheet && state.sheet.type === 'entity-market' && state.sheet.ev && String(state.sheet.ev.id) === String(ev.id)) renderEntityMarketSheet(true);
      return hub.xmarkets[key];
    }).catch(function (err) {
      hub.xloading[key] = false;
      delete hub.xreq[key];
      hub.xerrors[key] = (err && err.message) || (bookOf(book).name + ' markets are unavailable right now.');
      var prevMeta = hub.xmeta[key] || {};
      hub.xmeta[key] = Object.assign({}, prevMeta, { at: Date.now() });
      renderSlipDrawer();
      if (state.sheet && state.sheet.type === 'dkmarkets' && String(state.sheet.id) === String(ev.id) && (state.sheet.book || 'dk') === book) renderDkMarketsSheet(true);
      if (state.sheet && state.sheet.type === 'entity-market' && state.sheet.ev && String(state.sheet.ev.id) === String(ev.id)) renderEntityMarketSheet(true);
      return hub.xmarkets[key] || null;
    });
    hub.xreq[key] = p;
    return p;
  }
  function ensureExtraProps() {
    var hub = state.slipHub;
    var need = {};
    (state.slip.legs || []).forEach(function (l) {
      var gid = l.xGame || l.dkGame || l.propGame;
      if (!gid) return;
      if (!(l.xBook || l.dkGame || l.propGame || l.kind === 'prop')) return;
      var ev = emFindEvent(gid);
      if (ev) need[gid] = ev;
    });
    Object.keys(need).forEach(function (gid) {
      var ev = need[gid];
      ['fd', 'novig', 'poly', 'kalshi'].forEach(function (bk) {
        var key = xKey(bk, gid), meta = hub.xmeta[key];
        if (hub.xloading[key]) return;
        if (meta && meta.at && Date.now() - meta.at < 12000) return;
        loadXMarkets(ev, bk, true);
      });
      var hasX = (state.slip.legs || []).some(function (l) { return l.xGame === gid; });
      if (hasX && !hub.xdk[gid]) {
        var mm = hub.marketMeta[gid];
        if (!hub.loading[gid] && (!mm || !mm.at || Date.now() - mm.at > 14000)) {
          hub.xdk[gid] = true;
          var req = loadHubProps(ev, true, true);
          if (req && req.then) req.then(function () { delete hub.xdk[gid]; }).catch(function () { delete hub.xdk[gid]; });
          else delete hub.xdk[gid];
        }
      }
    });
  }
  function openDkMarketsSheet(ev, bookId) {
    if (!ev) return;
    if (watchedGameId) { DK.unwatchGame(watchedGameId); watchedGameId = null; }
    stopTailPoll();
    stopDkPoll();
    var b = bookId && BOOKS.some(function (x) { return x.id === bookId; }) ? bookId : 'dk';
    state.sheet = { type: 'dkmarkets', id: ev.id, league: ev.league, book: b, category: 'all', q: '', limit: 30 };
    sheetEl.__sig = null;
    if (!state.slipHub.markets[ev.id]) loadHubProps(ev, false, true);
    else if (!state.slipHub.loading[ev.id]) loadHubProps(ev, true, true);
    if (EXTRA_PROP_BOOKS[b]) loadXMarkets(ev, b, false);
    renderDkMarketsSheet(false);
  }

  /* The full DraftKings market book for one game: every prop, milestone,
     scorer special, team total and game/period market in the feed, filterable
     by category and search. Each price adds to the persistent bet slip. */
  function xOfferBtn(ev, bookId, g, sel) {
    var key = bookId + ':' + ev.id + ':' + g.key + ':' + sel.key;
    var on = false;
    state.slip.legs.forEach(function (l) { if (l.key === key) on = true; });
    return '<button class="mk dk-sel' + (on ? ' on' : '') + '" data-action="slip-x-add" data-book="' + esc(bookId) +
      '" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-market="' + esc(g.key) +
      '" data-sel="' + esc(sel.key) + '" aria-pressed="' + (on ? 'true' : 'false') + '"><span class="dk-sel-l">' +
      esc(sel.label || '') + '</span><i>' + esc(sel.text || oddsLine(sel.odds)) + lineMoveSlot(bookId + ':' + ev.id, g.key, sel.key) + '</i></button>';
  }

  function renderDkMarketsSheet(keepScroll) {
    var s = state.sheet;
    if (!s || s.type !== 'dkmarkets') return;
    var ev = emFindEvent(s.id);
    if (!ev) { closeSheet(); return; }
    var hub = state.slipHub;
    var bookId = s.book || 'dk';
    var book = bookOf(bookId) || bookOf('dk');
    var isX = !!EXTRA_PROP_BOOKS[bookId];
    var isRef = bookId === 'mgm' || bookId === 'czr';
    var isFdLive = bookId === 'fd';
    var xk = xKey(bookId, s.id);
    var groups, meta, loading, err, stamp;
    if (isX) {
      groups = hub.xmarkets[xk];
      meta = hub.xmeta[xk] || {};
      loading = !!hub.xloading[xk];
      err = hub.xerrors[xk];
      stamp = meta.updated;
    } else {
      groups = hub.markets[s.id];
      meta = hub.marketMeta[s.id] || {};
      loading = !!hub.loading[s.id];
      err = hub.errors[s.id];
      stamp = hub.updated[s.id];
    }
    var baseName = isX ? book.name : 'DraftKings';
    var bodyEl = sheetEl.querySelector('.sheet-body');
    var y = keepScroll && bodyEl ? bodyEl.scrollTop : 0;
    var active = document.activeElement;
    var typing = active && active.id === 'dkMarketSearch';
    var caret = typing && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    var q = String(s.q || '').trim().toLowerCase();
    var counts = { all: 0 };
    (groups || []).forEach(function (g) {
      var n = (g.selections || []).length;
      counts.all += n;
      counts[g.category] = (counts[g.category] || 0) + n;
    });
    var tabs = '<div class="chip-row dk-books" style="flex-wrap:wrap" role="tablist" aria-label="Market book">' + BOOKS.map(function (b) {
      var tag = EXTRA_PROP_BOOKS[b.id] ? ' · LIVE' : (b.id === 'dk' ? '' : ' · REF');
      return '<button class="pill dk-book-pill' + (b.id === bookId ? ' active' : '') + '" role="tab" aria-selected="' +
        (b.id === bookId ? 'true' : 'false') + '" data-action="dk-market-book" data-v="' + esc(b.id) + '">' +
        esc(b.short) + tag + '</button>';
    }).join('') + '</div>';
    var note;
    if (isX) note = isFdLive
      ? 'FanDuel player props and game markets from FanDuel\'s public feed are listed with real FanDuel prices. Tap odds to add to your slip. If FanDuel has not posted a line for a game, the slip overall odds show a marked close estimate, not a FanDuel quote.'
      : 'Every ' + book.name + ' market for this game from its public feed is listed with the live best ask before fees. Tap odds to add to your slip. DegenKings takes no wagers; markets with no live quote are not shown.';
    else if (isRef) note = book.name + ' does not publish a public prop feed. This is the DraftKings market list at DraftKings prices for reference only: tap a leg to add it, then TAIL ON ' + book.short + ' to check the line and odds on ' + book.name + '. The slip overall odds show a marked close estimate for this book, not a book quote.';
    else note = 'Every DraftKings prop, milestone, special, team and game market in the ESPN feed is listed with its real DraftKings price. Tap odds to add to your slip. Switch book above for FanDuel player props, Novig, Polymarket and Kalshi live markets, or a DraftKings reference list for books with no public prop feed.';
    var body = '<div class="dk-sheet">' + tabs +
      '<p class="hub-note" style="margin:8px 0 8px">' + esc(note) + '</p>' +
      '<input id="dkMarketSearch" class="dk-search" type="search" placeholder="Search player, team or market" value="' + esc(s.q || '') + '" autocomplete="off" aria-label="Search ' + esc(baseName) + ' markets" />';
    if (groups) {
      body += '<div class="chip-row dk-cats">' + HUB_CATS.filter(function (c) { return c[0] === 'all' || counts[c[0]]; }).map(function (c) {
        var label = c[1] + (counts[c[0]] ? ' ' + counts[c[0]] : '');
        return '<button class="pill' + (s.category === c[0] ? ' active' : '') + '" data-action="dk-market-cat" data-v="' + c[0] + '">' + esc(label) + '</button>';
      }).join('') + '</div>';
    }
    if (loading && !groups) {
      body += '<div class="skeleton-row"><span></span><span></span><span></span></div><p class="hub-prop-src">Loading every ' + esc(baseName) + ' market for this game…</p>';
    } else if (err && !groups) {
      body += recoveryCard({
        kind: 'markets', error: err, lastKnown: meta.updated || meta.at || 0,
        action: 'dk-market-retry', kicker: baseName.toUpperCase() + ' MARKETS'
      });
    } else if (!groups) {
      body += recoveryCard({
        kind: 'markets', error: '', lastKnown: meta.updated || meta.at || 0,
        action: 'dk-market-retry', kicker: baseName.toUpperCase() + ' MARKETS'
      });
    } else if (!groups.length) {
      body += recoveryCard({
        kind: 'markets', error: '', lastKnown: meta.updated || meta.at || 0,
        action: 'dk-market-retry', kicker: 'NO POSTED MARKETS'
      });
    } else {
      var list = [];
      groups.forEach(function (g) {
        if (s.category !== 'all' && g.category !== s.category) return;
        var head, sels;
        if (isX) {
          head = { title: g.title || g.entityName || g.type || 'Market', sub: g.subtitle || '' };
          sels = (g.selections || []).map(function (sel) { return { sel: sel, label: sel.label || '' }; });
        } else {
          head = dkCardHead(ev, g);
          sels = g.selections.map(function (sel) { return { sel: sel, label: dkSelLabel(ev, g, sel) }; });
        }
        if (q) {
          var titleHay = (head.title + ' ' + head.sub + ' ' + (g.type || '')).toLowerCase();
          if (titleHay.indexOf(q) === -1) {
            sels = sels.filter(function (x) {
              return (String(x.label || '') + ' ' + String(x.sel && x.sel.legText || '')).toLowerCase().indexOf(q) >= 0;
            });
            if (!sels.length) return;
          }
        }
        list.push({ g: g, head: head, sels: sels });
      });
      list.sort(function (a, b) {
        var at = a.head.title.toLowerCase(), bt = b.head.title.toLowerCase();
        if (at !== bt) return at.localeCompare(bt);
        return String(a.head.sub || '').localeCompare(String(b.head.sub || ''));
      });
      if (!list.length) {
        body += '<div class="empty" style="padding:18px">No ' + esc(baseName) + ' markets match that filter.</div>';
      } else {
        var limitN = s.limit || 30;
        var shown = list.slice(0, limitN);
        var sourceWord = isX ? book.name : 'DraftKings';
        body += '<div class="hub-prop-src" style="margin:0 0 6px">' + list.length + ' market' + (list.length === 1 ? '' : 's') +
          ' · ' + counts.all + ' ' + esc(sourceWord) + ' bets on this game' + (meta.truncated ? ' · large card, first 60 feed pages shown' : '') + '</div>' +
          shown.map(function (x) {
            return '<div class="dk-mk">' +
              '<div class="dk-mk-head"><div><div class="dk-mk-title">' + esc(x.head.title) + '</div>' +
                (x.head.sub ? '<div class="dk-mk-sub">' + esc(x.head.sub) + '</div>' : '') + '</div></div>' +
              '<div class="dk-mk-sels">' + x.sels.map(function (o) {
                return isX ? xOfferBtn(ev, bookId, x.g, o.sel) : dkOfferBtn(ev, x.g, o.sel, o.label);
              }).join('') + '</div>' +
            '</div>';
          }).join('') +
          (list.length > shown.length
            ? '<button class="btn wide dk-more" type="button" data-action="dk-market-more">SHOW MORE ' + esc((isX ? book.name : 'DraftKings').toUpperCase()) + ' BETS (' + (list.length - shown.length) + ' LEFT)</button>'
            : '') +
          '<p class="hub-prop-src">' + (isX ? (isFdLive ? 'FanDuel public feed · real FanDuel prices' : esc(book.name) + ' public feed · best ask before fees') : (isRef ? 'DraftKings reference prices from ESPN · not ' + esc(book.name) + ' prices' : 'DraftKings prices from ESPN')) +
            (stamp ? ' · priced ' + esc(hubStamp(stamp)) : '') + ' · refreshes every 15s while open</p>';
      }
    }
    body += '</div>';
    var sub = isX ? (isFdLive ? 'FanDuel · real player props from FanDuel public feed' : (book.name + ' · every market with a live ask, before fees')) :
      (isRef ? (book.name + ' · no public prop feed · DraftKings reference list') : 'DraftKings · real prices from ESPN');
    var html = shell(esc(ev.away.abbr + ' @ ' + ev.home.abbr) + ' markets', esc(sub), body);
    sheetTransitionHistory(s);
    state.sheetActive = s;
    if (sheetEl.__sig !== html) {
      sheetEl.__sig = html;
      if (sheetEl.children.length && sheetRoot.classList.contains('open') && sheetRoot.getAttribute('data-sheet') === s.type) morphHtml(sheetEl, html);
      else sheetEl.innerHTML = html;
      sheetRoot.classList.add('open');
      sheetRoot.setAttribute('aria-hidden', 'false');
    }
    sheetRoot.setAttribute('data-sheet', s.type);
    var nb = sheetEl.querySelector('.sheet-body');
    if (nb) nb.scrollTop = keepScroll ? y : 0;
    if (typing) {
      var inp = document.getElementById('dkMarketSearch');
      if (inp) {
        inp.focus();
        if (caret != null) { try { inp.setSelectionRange(caret, caret); } catch (e) {} }
      }
    }
  }

  function openBookOdds() {
    var rows = BOOKS.map(function (b) {
      var desc;
      if (b.id === 'dk') desc = 'Live DraftKings prices: main lines, player props, milestones, specials, team and game markets, and futures.';
      else if (b.id === 'fd') desc = 'FanDuel player props from FanDuel\'s public feed. Main lines use a real feed delayed 10+ minutes. Missing prop prices show a marked EST close estimate from real prices, not a FanDuel quote.';
      else if (b.id === 'mgm') desc = 'Real feed prices delayed 10+ minutes for moneyline, spread and total main lines. No public prop feed: ALL BETS shows a DraftKings reference list, and the slip shows a marked EST close estimate for props.';
      else if (b.id === 'novig' || b.id === 'poly' || b.id === 'kalshi') desc = 'Live best ask before fees for main lines plus the full public prop and game market catalog. A missing exact line in the slip shows a marked EST close estimate, not a book quote.';
      else desc = 'No public live odds feed was found. ALL BETS shows a DraftKings reference list; the slip overall odds show a marked EST close estimate from real prices, not a Caesars quote.';
      return '<div class="trend-row"><div><div class="trend-name">' + esc(b.name) + '</div>' +
        '<div class="trend-meta">' + desc + '</div></div>' +
        '<button class="btn sm" data-action="open-book-app" data-v="' + esc(b.id) + '">' + esc(bookOpenLabel(b, true)) + '</button></div>';
    }).join('');
    var body = '<div class="wrap" style="padding-bottom:6px"><p class="muted" style="font-size:11px;line-height:1.5;margin:0">DegenKings takes no wagers. Slip overall odds use real feed prices when available. A missing book price shows a clearly marked EST close estimate from real prices and typical book margin; it is not a book quote. TAIL copies your legs and opens your book so you can check its odds and place the bet.</p></div>' + rows;
    state.sheet = { type: 'book-odds' };
    openSheet(shell('Sportsbook odds', 'What each book shows in this app', body));
  }

  function hubLegButton(ev, kind, side, label, price) {
    var p = Number(price);
    if (!isFinite(p) || p === 0) return '';
    var key = ev.id + ':' + kind + ':' + side;
    var on = state.slip.legs.some(function (l) { return l.key === key; });
    return '<button class="mk' + (on ? ' on' : '') + '" data-action="slip-add" data-game="' + esc(ev.id) +
      '" data-kind="' + kind + '" data-side="' + side + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
      esc(label) + '<i>' + esc(oddsLine(p)) + lineMoveSlot(ev.id, 'main', kind + '|' + side) + '</i></button>';
  }

  function hubMoveText(o) {
    if (!o || !o.open) return '';
    var parts = [];
    if (o.open.awaySpread != null && o.awaySpread != null && Number(o.open.awaySpread) !== Number(o.awaySpread)) {
      parts.push('spread ' + oddsLine(o.open.awaySpread) + ' to ' + oddsLine(o.awaySpread));
    }
    if (o.open.total != null && o.total != null && Number(o.open.total) !== Number(o.total)) {
      parts.push('total ' + o.open.total + ' to ' + o.total);
    }
    return parts.join(' · ');
  }

  function hubPropsHTML(ev) {
    var hub = state.slipHub;
    var gid = ev.id;
    if (hub.loading[gid] && !hub.markets[gid]) {
      return '<div class="hub-prop-list"><div class="skeleton-row"><span></span><span></span><span></span></div></div>';
    }
    var meta = hub.marketMeta[gid] || {};
    if (hub.errors[gid] && !hub.markets[gid]) {
      return '<div class="hub-prop-list">' + recoveryCard({
        kind: 'markets', error: hub.errors[gid], lastKnown: meta.at || 0,
        action: 'slip-hub-props-retry', game: gid, league: ev.league, kicker: 'GAME PROPS'
      }) + '</div>';
    }
    var groups = hub.markets[gid];
    if (!groups) {
      return '<div class="hub-prop-list"><div class="skeleton-row"><span></span><span></span><span></span></div></div>';
    }
    if (!groups.length) {
      return '<div class="hub-prop-list">' + recoveryCard({
        kind: 'markets', error: '', lastKnown: meta.at || meta.updated || 0,
        action: 'slip-hub-props-retry', game: gid, league: ev.league, kicker: 'NO POSTED GAME PROPS'
      }) + '</div>';
    }
    var list = groups.filter(function (g) { return g.category === 'props' && g.format === 'ou'; });
    if (!list.length) {
      return '<div class="hub-prop-list"><p class="hub-mk-off" style="margin:0 0 8px;text-align:left">No two-way player props posted for this game. Open ALL BETS for ' +
        esc(String(meta.offerCount || 0)) + ' DraftKings markets.</p>' +
        '<div class="hub-mk-acts" style="justify-content:flex-start">' +
          '<button class="btn sm primary" data-action="slip-hub-all" data-game="' + esc(gid) + '" data-league="' + esc(ev.league) + '">VIEW ALL BETS</button>' +
        '</div></div>';
    }
    list.sort(function (a, b) {
      var an = hubAthleteName(gid, a.entityId), bn = hubAthleteName(gid, b.entityId);
      if (an !== bn) return an.localeCompare(bn);
      if (a.type !== b.type) return String(a.type).localeCompare(String(b.type));
      return Number(a.line) - Number(b.line);
    });
    var shown = list.slice(0, 8);
    var when = hubStamp(hub.updated[gid]);
    var names = hub.names[gid] || {};
    return '<div class="hub-prop-list">' +
      shown.map(function (g) {
        var p = names[String(g.entityId)];
        var num = p ? (p.number || p.jersey || '') : '';
        var tag = p ? ((num ? '#' + num + ' · ' : '') + p.team) : '';
        return '<div class="hub-prop">' +
          '<div class="hub-prop-head"><span>' + esc(hubAthleteName(gid, g.entityId)) + '</span><span class="hub-prop-team">' + esc(tag) + '</span></div>' +
          '<div class="hub-prop-line">' + esc(g.type || '') + ' · ' + esc(String(g.lineText || g.line || '')) + '</div>' +
          '<div class="hub-prop-odds">' + g.selections.map(function (sel) { return dkOfferBtn(ev, g, sel); }).join('') + '</div>' +
        '</div>';
      }).join('') +
      '<div class="hub-props-row" style="border-top:0;padding-top:2px;margin-top:2px">' +
        '<span class="hub-prop-src">Showing ' + shown.length + ' of ' + list.length + ' two-way player prop markets' + (when ? ' · priced ' + esc(when) : '') + '</span>' +
        '<div class="hub-mk-acts">' +
          '<button class="btn sm" data-action="open-props" data-league="' + esc(ev.league) + '" data-game="' + esc(gid) +
            '" data-title="' + esc(ev.away.abbr + ' at ' + ev.home.abbr + ' props') +
            '" data-sub="' + esc(lgOf(ev.league).name + ' · DraftKings player props') + '">ALL PLAYER PROPS</button>' +
          '<button class="btn sm primary" data-action="slip-hub-all" data-game="' + esc(gid) + '" data-league="' + esc(ev.league) + '">ALL BETS</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function hubGameCard(ev) {
    var o = hubOddsFor(ev);
    var hub = state.slipHub;
    var hasMain = o.awayML != null || o.homeML != null || o.awaySpread != null || o.homeSpread != null || o.total != null;
    var isOpen = !!hub.open[ev.id];
    var move = hubMoveText(o);
    var mlBtns = hubLegButton(ev, 'ml', 'away', ev.away.abbr + ' ML', o.awayML) +
      hubLegButton(ev, 'ml', 'home', ev.home.abbr + ' ML', o.homeML);
    var spBtns = (o.awaySpread != null ? hubLegButton(ev, 'spread', 'away', ev.away.abbr + ' ' + oddsLine(o.awaySpread), o.awaySpreadOdds) : '') +
      (o.homeSpread != null ? hubLegButton(ev, 'spread', 'home', ev.home.abbr + ' ' + oddsLine(o.homeSpread), o.homeSpreadOdds) : '');
    var totBtns = (o.total != null ? hubLegButton(ev, 'total', 'over', 'Over ' + o.total, o.overOdds) : '') +
      (o.total != null ? hubLegButton(ev, 'total', 'under', 'Under ' + o.total, o.underOdds) : '');
    var markets =
      '<div class="hub-mk-grid">' +
        '<div class="hub-mk-col"><span class="hub-mk-k">MONEYLINE</span>' +
          (mlBtns || '<span class="hub-mk-off">No price</span>') +
        '</div>' +
        '<div class="hub-mk-col"><span class="hub-mk-k">SPREAD</span>' +
          (spBtns || '<span class="hub-mk-off">' + (hub.details[ev.id] && hub.details[ev.id].loading ? 'Loading…' : 'No price') + '</span>') +
        '</div>' +
        '<div class="hub-mk-col"><span class="hub-mk-k">TOTAL</span>' +
          (totBtns || '<span class="hub-mk-off">' + (hub.details[ev.id] && hub.details[ev.id].loading ? 'Loading…' : 'No price') + '</span>') +
        '</div>' +
      '</div>';
    var meta = hub.marketMeta[ev.id];
    var metaText = meta
      ? (meta.empty ? 'No prop card posted' : meta.offerCount + ' bets · ' + meta.groupCount + ' markets')
      : 'Props · specials · futures';
    var propsBlock = '<div class="hub-props-row">' +
      '<div class="hub-mk-info"><span class="hub-props-hint">ALL BOOKS · MARKETS</span><span class="hub-mk-count">' + esc(metaText) + '</span></div>' +
      '<div class="hub-mk-acts">' +
        '<button class="btn sm" data-action="slip-hub-props" data-game="' + esc(ev.id) +
          '" data-league="' + esc(ev.league) + '">' + (isOpen ? 'HIDE' : 'PROPS') + '</button>' +
        '<button class="btn sm primary" data-action="slip-hub-all" data-game="' + esc(ev.id) +
          '" data-league="' + esc(ev.league) + '">ALL BETS</button>' +
      '</div>' +
    '</div>' + (isOpen ? hubPropsHTML(ev) : '');
    return '<div class="mk-game hub-game">' +
      '<div class="mk-head"><span>' + esc(ev.away.abbr + ' @ ' + ev.home.abbr) + '</span>' +
        '<span class="mk-when">' + esc(DK.clockLabel(ev.status)) + '</span></div>' +
      '<div class="hub-game-meta">' +
        '<span class="hub-league">' + leagueLogo(ev.league, 'xs') + esc(lgOf(ev.league).name) + '</span>' +
        (ev.status.state === 'live' ? '<span class="badge b-red">LIVE</span>' : '') +
        (move ? '<span class="hub-move">LINE MOVE · ' + esc(move) + '</span>' : '') +
      '</div>' +
      (hasMain ? markets : '<p class="hub-mk-off" style="margin:8px 0 0;text-align:left">No main lines posted for this game right now.</p>') +
      propsBlock +
    '</div>';
  }

  function futuresHTML() {
    var hub = state.slipHub;
    var lg = hub.futuresLeague || 'nba';
    if (HUB_FUTURE_LEAGUES.indexOf(lg) === -1) lg = 'nba';
    var cur = hub.futures[lg];
    if (!cur) loadHubFutures(lg, false);
    var chips = '<div class="chip-row" style="margin-top:10px">' + HUB_FUTURE_LEAGUES.map(function (id) {
      return '<button class="pill' + (id === lg ? ' active' : '') + '" data-action="slip-hub-futures-league" data-v="' + id + '">' + esc(lgOf(id).name.toUpperCase()) + '</button>';
    }).join('') + '</div>';
    var body = '';
    if (!cur || (cur.loading && !cur.data)) {
      body = '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    } else if (cur.error && !cur.data) {
      body = recoveryCard({
        kind: 'futures', error: cur.error, lastKnown: cur.at || 0,
        action: 'slip-hub-futures-retry', kicker: 'FUTURES FEED'
      });
    } else {
      var d = cur.data || {};
      var groups = d.groups || [];
      if (!groups.length) {
        body = recoveryCard({
          kind: 'futures', error: '', lastKnown: cur.at || 0,
          action: 'slip-hub-futures-retry', kicker: 'NO POSTED FUTURES'
        });
      } else {
        body = '<p class="hub-prop-src" style="margin:8px 0 4px">DraftKings futures · ' + esc(lgOf(lg).name) +
          (d.seasonYear ? ' ' + esc(String(d.seasonYear)) + ' season' : '') + ' · ' + (d.marketCount || 0) +
          ' prices on ' + groups.length + ' futures · refreshes every 30s</p>' +
          groups.map(function (g) {
            return '<div class="hub-fut-group">' +
              '<div class="hub-fut-head"><span>' + esc(g.name || g.displayName || 'Futures') + '</span><span class="hub-fut-n">' + g.selections.length + '</span></div>' +
              '<div class="dk-mk-sels hub-fut-sels">' + g.selections.map(function (sel) {
                var key = 'dkf:' + lg + ':' + g.key + ':' + sel.key;
                var on = false;
                state.slip.legs.forEach(function (l) { if (l.key === key) on = true; });
                return '<button class="mk dk-sel' + (on ? ' on' : '') + '" data-action="slip-dk-future-add" data-league="' + esc(lg) +
                  '" data-group="' + esc(g.key) + '" data-sel="' + esc(sel.key) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' +
                  '<span class="dk-sel-l">' + esc(sel.label) + '</span><i>' + esc(sel.text) + '</i></button>';
              }).join('') + '</div>' +
            '</div>';
          }).join('') +
          '<p class="hub-prop-src">DraftKings futures prices from ESPN · real prices, no estimates</p>';
      }
    }
    return chips + '<div class="hub-fut-list">' + body + '</div>';
  }

  function slipSection() {
    var hub = state.slipHub;
    var legs = state.slip.legs;
    var view = hub.view === 'futures' ? 'futures' : 'games';
    var events = DK.store.events.filter(function (e) {
      return e.odds && e.status.state !== 'final' && (hub.league === 'all' || e.league === hub.league);
    }).slice().sort(function (a, b) {
      var sa = a.status.state === 'live' ? 0 : 1, sb = b.status.state === 'live' ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return new Date(a.date || 0) - new Date(b.date || 0);
    });
    var at = DK.store.boardAt;
    var leagues = DK.LEAGUE_IDS.filter(function (id) {
      return id === hub.league || DK.store.events.some(function (e) {
        return e.league === id && e.odds && e.status.state !== 'final';
      });
    });
    var top = '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">DEGENKINGS SPORTSBOOK</h2>' +
        '<p class="sec-sub">Every market by book · build a slip · tail it to your book</p></div>' +
        '<button class="sec-link" data-action="open-books">BOOK: ' + esc(bookOf(state.book).short) + '</button></div>' +
      '<p class="hub-note">Main lines, spreads and totals are live DraftKings prices. ALL BETS opens the full market list with a book switcher: DraftKings from ESPN, FanDuel player props from FanDuel\'s public feed, Novig, Polymarket and Kalshi live props and game markets, and a DraftKings reference list for books with no public prop feed. The slip shows overall odds for every book: real feed prices where available, or a marked EST close estimate from real prices. ' +
        'DegenKings does not take wagers: TAIL copies the legs and opens your preferred book to place the bet.' +
        (at ? ' <span class="hub-updated">Updated ' + esc(DK.relative(at)) + ' · ' +
          (DK.store.live ? 'refreshes every ' + esc(pollText()) + 's' : 'live updates paused') + '</span>' : '') +
      '</p>' +
      '<div class="hub-books">' +
        '<span class="hub-books-k">TAIL TO</span>' +
        BOOKS.map(function (b) {
          return '<button class="pill' + (b.id === state.book ? ' active' : '') + '" data-action="set-book" data-v="' + esc(b.id) + '">' + esc(b.short) + '</button>';
        }).join('') +
        '<button class="pill" data-action="open-book-odds">ODDS BY BOOK</button>' +
      '</div>' +
      (legs.length
        ? slipCardHTML()
        : '<div class="slipcard hub-empty"><div class="slipcard-k">YOUR SLIP</div>' +
            '<div class="slipcard-t">No legs yet</div>' +
            '<p class="muted" style="font-size:11px;margin:6px 0 0">Tap a price below to add a leg. Your preferred book is <b>' +
              esc(bookOf(state.book).name) + '</b>.</p>' +
            (state.savedSlips.length ? '<button class="btn sm" type="button" style="margin-top:10px" data-action="open-saved-slips">SAVED SLIPS (' + state.savedSlips.length + ')</button>' : '') +
          '</div>') +
      '<div class="hub-view-tabs">' +
        '<button class="pill' + (view === 'games' ? ' active' : '') + '" data-action="slip-hub-view" data-v="games">GAMES &amp; PROPS</button>' +
        '<button class="pill' + (view === 'futures' ? ' active' : '') + '" data-action="slip-hub-view" data-v="futures">FUTURES</button>' +
      '</div>';
    if (view === 'futures') return top + futuresHTML() + '</section>';
    return top +
      '<div class="chip-row" style="margin-top:10px">' +
        ['all'].concat(leagues).map(function (id) {
          var nm = id === 'all' ? 'ALL SPORTS' : lgOf(id).name.toUpperCase();
          return '<button class="pill' + (hub.league === id ? ' active' : '') + '" data-action="slip-hub-league" data-v="' + esc(id) + '">' + esc(nm) + '</button>';
        }).join('') +
      '</div>' +
      '<div class="hub-list">' +
        (events.length
          ? events.map(hubGameCard).join('')
          : '<div class="empty">' + (DK.store.boardError ? 'The live board could not load. Try again shortly.' : 'No games with odds on the board right now.') + '</div>') +
      '</div>' +
    '</section>';
  }

  /* A community post's slip, priced so its legs add up to the stated odds. */
  function postSlip(post) {
    var s = post.slip || {};
    var raw = s.legs || [];
    var declared = americanFromText(s.odds);
    var each = declared != null ? Math.pow(toDecimal(declared), 1 / Math.max(1, raw.length)) : 1.909;
    return {
      title: s.title || 'COMMUNITY SLIP',
      capper: post.name || 'a capper',
      handle: post.handle || '',
      stake: moneyFromText(s.stake),
      legs: raw.map(function (l, i) {
        var own = americanFromText(l.o);
        var dec = own != null ? toDecimal(own) : each;
        return {
          key: (post.key || 'p') + ':' + i,
          game: l.g || s.title || 'Community slip',
          market: l.n,
          odds: toAmerican(dec),
          dec: dec,
          showOdds: own != null
        };
      })
    };
  }

  function allPosts() {
    return state.feed.posts.concat(FEED.map(function (p, i) {
      var copy = {};
      for (var k in p) { if (Object.prototype.hasOwnProperty.call(p, k)) copy[k] = p[k]; }
      copy.key = 'f' + i;
      return copy;
    }));
  }

  function openTransfer(slip) {
    if (!slip || !slip.legs || !slip.legs.length) { toast('That slip has no legs'); return; }
    state.slipDrawer.open = false;
    state.slipDrawer.clearOpen = false;
    state.slipDrawer.conflict = null;
    renderSlipDrawer();
    state.transfer = { slip: slip, book: state.book, stake: slip.stake || 100, customStake: false, customText: '', done: false, activeSlip: !!slip.activeSlip };
    state.sheet = { type: 'transfer' };
    renderTransfer();
  }

  /* The active slip's Tail sheet uses the same selected-book combined total as
     the bet slip drawer when every leg is carried by that book. */
  function transferBookTotal(t, carried) {
    if (!t || !t.activeSlip || !t.slip || !carried || !carried.length) return null;
    if (carried.length !== t.slip.legs.length) return null;
    ensureBookOdds();
    var totals = slipBookTotals(t.slip.legs);
    var id = bookOf(t.book).id;
    var sel = null;
    totals.forEach(function (x) { if (x.id === id) sel = x; });
    return sel && sel.complete && sel.dec ? sel : null;
  }

  function renderTransfer(keepScroll) {
    var t = state.transfer;
    if (!t) return;
    var bodyEl = sheetEl.querySelector('.sheet-body');
    var y = keepScroll && bodyEl ? bodyEl.scrollTop : 0;

    var bk = bookOf(t.book);
    var rows = t.slip.legs.map(function (l) { return { leg: l, ok: legAvailable(l, bk.id) }; });
    var avail = rows.filter(function (r) { return r.ok; }).map(function (r) { return r.leg; });
    var skipped = rows.filter(function (r) { return !r.ok; });
    var bookTotal = transferBookTotal(t, avail);
    var dec = bookTotal ? bookTotal.dec : combinedDecimal(avail);
    var est = !!(bookTotal && bookTotal.estimated);
    var stake = t.stake == null ? 100 : Number(t.stake);
    var pays = avail.length && stake > 0 ? stake * dec : 0;

    var body =
      '<div class="wrap" style="padding-bottom:8px"><p class="muted" style="font-size:11.5px;margin:0">' +
        esc(t.slip.title) + ' · shared by ' + esc(t.slip.capper) + '</p></div>' +
      '<div class="chip-row" style="flex-wrap:wrap">' +
        BOOKS.map(function (b) {
          return '<button class="pill' + (b.id === t.book ? ' active' : '') + '" data-action="transfer-book" data-v="' + b.id + '">' +
            esc(b.short) + '</button>';
        }).join('') +
      '</div>' +
      '<div class="xfer-sum">' +
        '<div><span class="xfer-k">Legs</span><b>' + t.slip.legs.length + '</b></div>' +
        '<div><span class="xfer-k">Carried</span><b style="color:var(--green)">' + avail.length + '</b></div>' +
        '<div><span class="xfer-k">Skipped</span><b style="color:' + (skipped.length ? 'var(--gold)' : 'var(--muted-2)') + '">' +
          skipped.length + '</b></div>' +
      '</div>' +
      '<div style="height:10px"></div>' +
      rows.map(function (r) {
        var srcBook = r.leg.importBook || r.leg.xBook || ((r.leg.dkGame || r.leg.propGame || r.leg.kind === 'prop') ? 'dk' : '');
        var ownPrice = !srcBook || srcBook === bk.id;
        return '<div class="trend-row"' + (r.ok ? '' : ' style="opacity:.62"') + '>' +
          '<div><div class="trend-name">' + esc(r.leg.game) + '</div>' +
          '<div class="trend-meta">' + esc(r.leg.market) +
            (r.ok
              ? (srcBook && !ownPrice ? ' · ' + esc(bookOf(srcBook).short) + ' posted price; check ' + esc(bk.short) + ' line and odds'
                : (r.leg.showOdds ? ' · ' + esc(oddsLine(r.leg.odds)) : ''))
              : (r.leg.estimated ? ' · model estimate; not a verified sportsbook offer'
                : r.leg.imported ? ' · converted snapshot; pick another book, or check its line and odds'
                : r.leg.onlyBook ? ' · DraftKings price only; tail this leg on DraftKings'
                : ' · not offered on ' + esc(bk.name))) + '</div></div>' +
          '<span class="badge ' + (r.ok ? 'b-green' : 'b-dtd') + '">' + (r.ok ? 'AVAILABLE' : 'SKIPPED') + '</span>' +
        '</div>';
      }).join('') +
      stakeChoicesHTML({ stake: stake, custom: t.customStake, customText: t.customText, action: 'transfer-stake', target: 'transfer', inputId: 'transferStakeInput', rowStyle: 'margin-top:8px' }) +
      (avail.length
        ? '<div class="xfer-sum">' +
            '<div><span class="xfer-k">' + (est ? 'EST. Odds' : 'Odds') + (bookTotal ? ' · ' + esc(bk.short) : '') + '</span><b style="color:var(--gold)">' + esc(oddsLine(toAmerican(dec))) + '</b></div>' +
            '<div><span class="xfer-k">' + (stake > 0 ? stakeAmountText(stake) + ' pays' : 'Enter stake') + '</span><b style="color:var(--green)">' + (stake > 0 ? '$' + pays.toFixed(2) : '—') + '</b></div>' +
          '</div>' +
          (est ? '<div class="wrap" style="margin-top:8px"><p class="muted" style="font-size:10px;line-height:1.5;margin:0">EST uses marked close estimates for ' + esc(bk.name) + ', not a real book quote.</p></div>' : '') +
          (t.done
            ? '<div class="xfer-done">' +
                '<div class="xfer-done-k">LEGS COPIED FOR ' + esc(bk.short) + '</div>' +
                '<div class="xfer-done-t">' + avail.length + ' of ' + t.slip.legs.length + ' legs on ' + esc(bk.name) + '</div>' +
                '<div class="xfer-done-s">' + esc(oddsLine(toAmerican(dec))) + ' · ' + (stake > 0 ? stakeAmountText(stake) + ' pays $' + pays.toFixed(2) : 'no stake set') + '</div>' +
                (skipped.length
                  ? '<div class="xfer-done-s" style="color:var(--gold)">Left out: ' +
                    skipped.map(function (r) { return esc(r.leg.market); }).join(', ') + '</div>'
                  : '') +
              '</div>' +
              '<div class="wrap" style="margin-top:10px;display:flex;gap:8px">' +
                '<button class="btn primary" style="flex:1" data-action="open-book-app" data-v="' + esc(bk.id) + '">' +
                  esc(bookOpenLabel(bk)) + '</button>' +
                '<button class="btn" data-action="close-sheet">DONE</button>' +
              '</div>'
            : '<div class="wrap" style="margin-top:10px"><button class="btn wide primary" data-action="transfer-confirm">' +
                'TAIL ' + avail.length + ' OF ' + t.slip.legs.length + ' LEGS TO ' + esc(bk.name.toUpperCase()) + '</button>' +
                '<button class="btn wide" style="margin-top:8px" data-action="transfer-copy">COPY LEGS ONLY</button></div>')
        : '<div class="wrap" style="margin-top:12px"><div class="empty" style="padding:16px">None of these legs are offered on ' +
            esc(bk.name) + '. Pick another book above.</div></div>') +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px;line-height:1.5;margin:0">' +
        'DraftKings legs keep their real DraftKings price. Prop legs keep the posted price from the book they were added from. On another book DegenKings copies the leg and you check its line and odds there; prices with no real feed are never shown as that book\'s odds. On a phone, OPEN launches the book\'s app when installed to place the legs it carries.</p></div>';

    openSheet(shell('Tail slip', esc(t.slip.legs.length) + ' legs · ' + esc(bk.name), body));
    if (y) {
      var body2 = sheetEl.querySelector('.sheet-body');
      if (body2) body2.scrollTop = y;
    }
  }

  /* ==================================================================
     SIDE BET SLIP DRAWER
     A persistent right-side panel outside the tab views, so it survives
     tab changes, game sheets and every live poll. Adding a leg slides it
     in. It stays open until the reader slides it back or presses X (which
     asks to confirm before anything is cleared).
     ================================================================== */
  var slipDrawerSig = null;
  var slipRailPrevCount = null;
  var slipRailPulseTimer = null;
  var slipRailRepulse = false;

  function renderClearModal() {
    var root = document.getElementById('clearSlipModalRoot');
    if (!root) return;
    var legsN = (state.slip.legs || []).length;
    var open = !!state.slipDrawer.clearOpen && legsN > 0 && !!state.slipDrawer.open;
    if (!open) state.slipDrawer.clearOpen = false;
    root.classList.toggle('open', open);
    root.setAttribute('aria-hidden', open ? 'false' : 'true');
    var desc = document.getElementById('clearSlipDesc');
    if (desc) {
      desc.textContent = 'This removes all ' + legsN + ' active ' + (legsN === 1 ? 'leg' : 'legs') +
        ' from your slip' + (state.savedSlips.length ? '. Saved slips stay saved on this device.' : '. This cannot be undone.');
    }
    var confirmBtn = root.querySelector('[data-action="slip-clear-confirm"]');
    if (confirmBtn) confirmBtn.disabled = legsN < 1;
  }
  function openClearSlipModal() {
    if (!state.slip.legs.length) return;
    state.slipDrawer.open = true;
    state.slipDrawer.clearOpen = true;
    renderClearModal();
    var cancel = document.querySelector('#clearSlipModalRoot [data-action="slip-clear-cancel"]');
    if (cancel) { try { cancel.focus(); } catch (e) {} }
  }
  function closeClearSlipModal() {
    state.slipDrawer.clearOpen = false;
    renderClearModal();
  }

  function openSlipDrawer(keepView) {
    state.slipDrawer.open = true;
    state.slipDrawer.clearOpen = false;
    if (keepView !== true) { state.slipDrawer.view = 'slip'; state.slipDrawer.sweatFocus = ''; }
    renderClearModal();
  }

  /* v135 duplicate and contradiction guardrail. Two picks on the same game,
     same player or team and same stat are one market family even when the
     line, side or source book differs (20+ PTS vs 30+ PTS, Over vs Under). */
  function legSubject(leg) {
    if (!leg) return '';
    if (leg.emSubject) return String(leg.emSubject);
    if (leg.xEntityName) return String(leg.xEntityName);
    if (leg.team) return String(leg.team);
    var m = String(leg.market || '').replace(/\([^)]*\)/g, '').trim();
    var cut = m.search(/\b(over|under)\b/i);
    if (cut > 0) return m.slice(0, cut).trim();
    var th = m.search(/\b\d+\+?\s*(points|rebounds|assists|threes|steals|blocks|turnovers|yards|receptions|touchdowns|goals|shots|saves|strikeouts|hits|runs|rbis|bases)\b/i);
    if (th > 0) return m.slice(0, th).trim();
    return '';
  }
  function legConflictIdentity(leg) {
    if (!leg) return '';
    if (leg.dkFuture) return 'future|' + (leg.futureLeague || '') + '|' + (leg.futureGroup || '');
    var gid = String(leg.xGame || leg.dkGame || leg.propGame || '');
    if (!gid) {
      var first = String(leg.key || '').split(':')[0];
      if (/^\d+$/.test(first)) gid = first;
    }
    var kind = String(leg.kind || '');
    if (kind === 'ml') return 'main|' + gid + '|ml';
    if (!leg.emRung && (kind === 'spread' || kind === 'total')) {
      return 'main|' + gid + '|' + kind + '|' + (kind === 'total' ? '' : String(leg.team || leg.side || '').toLowerCase());
    }
    var stat = leg.emStat || leg.statKey || '';
    if (!stat) {
      if (leg.emRung) stat = leg.xType || kind;
      else if (leg.dkGame) stat = emStatKeyFromType(leg.dkGroupType || leg.dkType || leg.dkMarket || leg.market || '');
      else if (leg.propGame) stat = emStatKeyFromType(leg.propType || leg.market || '');
      else if (leg.xBook) stat = emStatKeyFromType(leg.xType || leg.xMarket || leg.market || '');
    }
    if (!stat && (kind === 'spread' || kind === 'total')) stat = kind === 'spread' ? 'Spread' : 'Total';
    var subj = legSubject(leg).toLowerCase().replace(/\s+/g, ' ').trim();
    if (!gid && !subj) return 'key|' + String(leg.key || '');
    return 'fam|' + gid + '|' + subj + '|' + String(stat || kind);
  }
  /* Returns 'added' | 'removed' | 'existing' | 'conflict' | 'none'. */
  function addSlipLegGuard(newLeg, opts) {
    opts = opts || {};
    if (!newLeg || !newLeg.key) return 'none';
    if (window.DK) {
      if (DK.selectionSuspended && DK.selectionSuspended({ odds: newLeg.odds })) {
        toast('Market locked — that price is suspended');
        return 'locked';
      }
      var lockGid = String(newLeg.dkGame || newLeg.xGame || newLeg.propGame || (String(newLeg.key || '').split(':')[0] || ''));
      var lockEv = lockGid && emFindEvent(lockGid);
      if (lockEv && DK.eventSuspended && DK.eventSuspended(lockEv)) {
        toast('Market locked — that market is temporarily suspended');
        return 'locked';
      }
      var isMainGameLeg = !newLeg.emStat && !newLeg.marketType &&
        (newLeg.kind === 'ml' || newLeg.kind === 'spread' || newLeg.kind === 'total');
      if (lockEv && isMainGameLeg && DK.marketLocked && DK.marketLocked(lockEv, newLeg.kind, hubOddsFor(lockEv))) {
        toast('Market locked — that live line is suspended');
        return 'locked';
      }
    }
    var sameIdx = -1;
    state.slip.legs.forEach(function (l, i) { if (l.key === newLeg.key) sameIdx = i; });
    if (sameIdx >= 0) {
      if (opts.skipExisting) return 'existing';
      state.slip.legs.splice(sameIdx, 1);
      if (state.slipDrawer.conflict && state.slipDrawer.conflict.existingKey === newLeg.key) state.slipDrawer.conflict = null;
      persistSlip();
      return 'removed';
    }
    var fam = legConflictIdentity(newLeg);
    var conflict = null;
    if (fam) {
      for (var i = 0; i < state.slip.legs.length; i++) {
        if (legConflictIdentity(state.slip.legs[i]) === fam) { conflict = state.slip.legs[i]; break; }
      }
    }
    if (conflict) {
      state.slipDrawer.conflict = {
        pending: newLeg,
        existingKey: conflict.key,
        existingMarket: conflict.market || '',
        newMarket: newLeg.market || ''
      };
      return 'conflict';
    }
    state.slip.legs.push(newLeg);
    persistSlip();
    return 'added';
  }
  /* Merge Load Smart Slip / Team Slip / SGP without wiping the active ticket.
     Every non-conflicting pick is added. The first conflict arms the guardrail
     banner so the reader can choose Swap or Keep Existing. */
  function mergeSmartPicks(picks) {
    var added = 0;
    var firstConflict = null;
    (picks || []).forEach(function (pick) {
      if (!pick || !pick.key) return;
      if (window.DK) {
        if (DK.selectionSuspended && DK.selectionSuspended({ odds: pick.odds })) return;
        var lockGid = String(pick.dkGame || pick.xGame || pick.propGame || (String(pick.key || '').split(':')[0] || ''));
        var lockEv = lockGid && emFindEvent(lockGid);
        if (lockEv && DK.eventSuspended && DK.eventSuspended(lockEv)) return;
      }
      if (state.slip.legs.some(function (l) { return l.key === pick.key; })) return;
      var fam = legConflictIdentity(pick);
      var hit = null;
      if (fam) {
        for (var i = 0; i < state.slip.legs.length; i++) {
          if (legConflictIdentity(state.slip.legs[i]) === fam) { hit = state.slip.legs[i]; break; }
        }
      }
      if (hit) {
        if (!firstConflict) {
          firstConflict = {
            pending: pick,
            existingKey: hit.key,
            existingMarket: hit.market || '',
            newMarket: pick.market || ''
          };
        }
        return;
      }
      state.slip.legs.push(JSON.parse(JSON.stringify(pick)));
      added++;
    });
    if (firstConflict) state.slipDrawer.conflict = firstConflict;
    if (added) persistSlip();
    return { added: added, conflict: !!firstConflict };
  }
  function slipConflictHTML() {
    var c = state.slipDrawer && state.slipDrawer.conflict;
    if (!c || !c.pending) return '';
    return '<div class="sd-conflict" role="alert">' +
      '<div class="sd-conflict-k">DUPLICATE OR CONTRADICTING LEG</div>' +
      '<div class="sd-conflict-t">Your slip already has <b>' + esc(c.existingMarket || c.existingKey) + '</b>. ' +
        'The new pick <b>' + esc(c.newMarket || c.pending.market || '') + '</b> uses the same player or team market with a different line or side.</div>' +
      '<div class="sd-conflict-btns">' +
        '<button class="sd-conflict-swap" type="button" data-action="slip-conflict-swap">Swap</button>' +
        '<button class="sd-conflict-keep" type="button" data-action="slip-conflict-keep">Keep Existing</button>' +
      '</div>' +
    '</div>';
  }
  function pulseSlipRail(rail) {
    if (!rail) return;
    rail.classList.remove('pulse');
    void rail.offsetWidth;
    rail.classList.add('pulse');
    if (slipRailPulseTimer) clearTimeout(slipRailPulseTimer);
    slipRailPulseTimer = setTimeout(function () { rail.classList.remove('pulse'); }, 650);
  }

  /* An open add-to-slip sheet redraws right away so a tapped button shows or
     drops its neon selected state as soon as the active slip changes. */
  function refreshAddSheets() {
    var s = state.sheet;
    if (!s) return;
    if (s.type === 'game') renderGameSheet(true);
    else if (s.type === 'props') renderProps(true);
    else if (s.type === 'dkmarkets') renderDkMarketsSheet(true);
    else if (s.type === 'entity-market') renderEntityMarketSheet(true);
  }

  /* Current price for one slip leg: live market price for main lines, live
     DraftKings price for a Slip Hub prop, or null when no live price is
     loaded for it. */
  function slipDrawerLegLive(leg) {
    if (!leg) return null;
    /* Imported legs keep the converted book price as their posted snapshot. */
    if (leg.imported) return null;
    if (leg.xBook) {
      var xgs = state.slipHub.xmarkets[xKey(leg.xBook, leg.xGame)];
      if (!xgs) return null;
      var xg = null, xs = null;
      xgs.forEach(function (g) {
        if (g.key !== leg.xMarket) return;
        xg = g;
        (g.selections || []).forEach(function (s) { if (s.key === leg.xSel) xs = s; });
      });
      if (!xg || !xs) return null;
      var xl = xg.lineText || '';
      return {
        price: Number(xs.odds),
        line: xg.line != null ? xg.line : xs.line,
        lineText: xl,
        lineMoved: !!(leg.xLineText && xl && String(xl) !== String(leg.xLineText))
      };
    }
    if (leg.dkFuture) {
      var fh = state.slipHub.futures[leg.futureLeague];
      var fdata = fh && fh.data;
      var fg = null, fs = null;
      ((fdata && fdata.groups) || []).forEach(function (g) { if (g.key === leg.futureGroup) fg = g; });
      if (fg) fg.selections.forEach(function (s) { if (s.key === leg.futureSel) fs = s; });
      if (!fs) return null;
      return { price: Number(fs.odds), lineMoved: false };
    }
    if (leg.dkGame) {
      var hit = hubFindMarketForLeg(leg);
      if (!hit || !hit.s) return null;
      var lineNow = hit.m.lineText || hit.s.lineText || '';
      return {
        price: Number(hit.s.odds),
        line: hit.m.line != null ? hit.m.line : hit.s.line,
        lineText: lineNow,
        lineMoved: !!(leg.dkLineText && lineNow && String(lineNow) !== String(leg.dkLineText))
      };
    }
    if (leg.propGame) {
      if (!leg.propId) return null;
      var rows = state.slipHub.props[leg.propGame];
      if (!rows) return null;
      var exact = null, nearest = null;
      rows.forEach(function (m) {
        if (String(m.id) !== String(leg.propId)) return;
        if (String(m.type) !== String(leg.propType)) return;
        if (Number(m.line) === Number(leg.propLine)) exact = m;
        if (!nearest || Math.abs(Number(m.line) - Number(leg.propLine)) < Math.abs(Number(nearest.line) - Number(leg.propLine))) nearest = m;
      });
      var pick = exact || nearest;
      if (!pick) return null;
      var p = leg.propSide === 'under' ? pick.under : pick.over;
      if (p == null || !isFinite(Number(p))) return null;
      return { price: Number(p), line: pick.line, lineMoved: Number(pick.line) !== Number(leg.propLine) };
    }
    return tailLegPrice(leg);
  }

  function slipLegKind(l) {
    if (!l) return 'live';
    if (l.estimated) return 'est';
    if (l.dkFuture) return 'future';
    if (l.xBook) return 'x';
    if (l.onlyBook === 'dk') return 'dk';
    return 'live';
  }
  function slipLegSource(l) {
    if (l && l.imported && l.importBook) return (bookOf(l.importBook).name || l.importBook).toUpperCase() + ' · CONVERTED';
    var k = slipLegKind(l);
    if (k === 'x') return (bookOf(l.xBook).name || l.xBook).toUpperCase();
    return k === 'est' ? 'MODEL ESTIMATE' : k === 'future' ? 'DRAFTKINGS FUTURES' : 'DRAFTKINGS';
  }

  /* Overall slip odds by book. DraftKings is priced live from the app's own
     feed for every leg. FanDuel and BetMGM come from TheRundown's keyless
     public snapshot (10+ minute delay), and only cover main lines: moneyline,
     spread and total. Player props, alternates and futures stay DraftKings
     only, and books with no feed show a dash. No book price is ever guessed. */
  function slipMainLegEvent(leg) {
    if (!leg || (leg.kind !== 'ml' && leg.kind !== 'spread' && leg.kind !== 'total')) return null;
    if (leg.dkFuture || leg.dkGame || leg.propGame || leg.onlyBook === 'dk') return null;
    var eid = String(leg.key || '').split(':')[0];
    var ev = /^\d+$/.test(eid) ? DK.findEvent(eid) : null;
    if (!ev) ev = legEvent(leg);
    return ev || null;
  }
  function slipBookLeagues(legs) {
    var seen = {};
    (legs || []).forEach(function (l) {
      var ev = slipMainLegEvent(l);
      if (ev && ev.league) seen[ev.league] = 1;
    });
    return Object.keys(seen);
  }
  function loadBookOdds(league) {
    var bo = state.bookOdds;
    if (!league || bo.loading[league]) return;
    bo.loading[league] = true;
    DK.API.bookOdds(league).then(function (d) {
      bo.loading[league] = false;
      bo.at[league] = Date.now();
      bo.errors[league] = null;
      bo.leagues[league] = d || { events: [], books: [] };
      renderSlipDrawer();
      if (state.sheet && state.sheet.type === 'transfer' && state.transfer && state.transfer.activeSlip) renderTransfer(true);
    }).catch(function (err) {
      bo.loading[league] = false;
      bo.at[league] = Date.now();
      bo.errors[league] = (err && err.message) || 'Multi-book odds unavailable';
      renderSlipDrawer();
      if (state.sheet && state.sheet.type === 'transfer' && state.transfer && state.transfer.activeSlip) renderTransfer(true);
    });
  }
  function ensureBookOdds() {
    var bo = state.bookOdds;
    var legs = state.slip.legs || [];
    var sig = legs.map(function (l) { return String(l.key || ''); }).join('|');
    if (sig !== bo.sig) { bo.sig = sig; bo.at = {}; }
    slipBookLeagues(legs).forEach(function (lg) {
      if (bo.loading[lg]) return;
      var last = bo.at[lg] || 0;
      if (Date.now() - last < 60000 && (bo.leagues[lg] || bo.errors[lg])) return;
      loadBookOdds(lg);
    });
    ensureExtraProps();
  }
  function feedTeamScore(rowAbbr, rowName, abbr, names) {
    var s = 0;
    var ra = String(rowAbbr || '').toUpperCase();
    var rn = String(rowName || '').toLowerCase().trim();
    if (ra && abbr && ra === abbr) s += 4;
    if (rn.length > 2) {
      var hit = names.some(function (n) {
        return n.length > 2 && (n === rn || n.indexOf(rn) >= 0 || rn.indexOf(n) >= 0);
      });
      if (hit) s += 2;
    }
    return s;
  }
  function findFeedEventIn(ev, list) {
    if (!ev || !list || !list.length) return null;
    var awayAb = String(ev.away && ev.away.abbr || '').toUpperCase();
    var homeAb = String(ev.home && ev.home.abbr || '').toUpperCase();
    var namesA = teamNames(ev.away || {});
    var namesH = teamNames(ev.home || {});
    var startRaw = (ev.status && ev.status.start) || ev.date || '';
    var evTime = startRaw ? new Date(startRaw).getTime() : 0;
    var best = null, bestScore = 0;
    list.forEach(function (r) {
      var sa = feedTeamScore(r.awayAbbr, r.awayName, awayAb, namesA);
      var sh = feedTeamScore(r.homeAbbr, r.homeName, homeAb, namesH);
      if (sa < 2 || sh < 2) return;
      var s = sa + sh;
      if (evTime && isFinite(evTime) && r.date) {
        var rdTime = new Date(r.date).getTime();
        if (isFinite(rdTime)) {
          if (Math.abs(rdTime - evTime) > 48 * 3600 * 1000) return;
          s += 1;
        }
      }
      if (s > bestScore) { bestScore = s; best = r; }
    });
    return bestScore >= 4 ? best : null;
  }
  function findRundownEvent(ev) {
    var data = state.bookOdds.leagues[ev && ev.league];
    return findFeedEventIn(ev, data && data.events);
  }
  function findExtraEvent(ev, bookId) {
    var data = state.bookOdds.leagues[ev && ev.league];
    var feed = data && data[bookId];
    return findFeedEventIn(ev, feed && feed.events);
  }
  function feedLegPrice(leg, ev, row) {
    if (!row) return null;
    var side = null;
    if (leg.kind === 'ml' || leg.kind === 'spread') {
      var ta = String(leg.team || '').toUpperCase();
      if (ta && ta === String(ev.away && ev.away.abbr || '').toUpperCase()) side = 'away';
      else if (ta && ta === String(ev.home && ev.home.abbr || '').toUpperCase()) side = 'home';
      else if (leg.side === 'away' || leg.side === 'home') side = leg.side;
      if (!side) return null;
    }
    if (leg.kind === 'ml') {
      var p = Number(row.ml && row.ml[side]);
      return isFinite(p) && p !== 0 ? p : null;
    }
    if (leg.kind === 'spread') {
      var sl = Number(leg.line);
      if (!isFinite(sl)) return null;
      var sh = (row.spreads || []).filter(function (x) { return x.side === side && Math.abs(Number(x.line) - sl) < 0.01; })[0];
      var sp = sh ? Number(sh.price) : null;
      return isFinite(sp) && sp !== 0 ? sp : null;
    }
    if (leg.kind === 'total') {
      var ts = leg.side === 'under' ? 'under' : 'over';
      var tl = Number(leg.line);
      if (!isFinite(tl)) return null;
      var th = (row.totals || []).filter(function (x) { return x.side === ts && Math.abs(Number(x.line) - tl) < 0.01; })[0];
      var tp = th ? Number(th.price) : null;
      return isFinite(tp) && tp !== 0 ? tp : null;
    }
    return null;
  }
  function rundownLegPrice(leg, rd, bookId) {
    if (!rd || !rd.books || !rd.books[bookId]) return null;
    return feedLegPrice(leg, slipMainLegEvent(leg), rd.books[bookId]);
  }
  /* Typical margin (hold) by book and market type. Used only to turn real
     prices from other books into one marked estimate when a book has no
     exact real quote. An estimate is never presented as that book's quote. */
  var BOOK_HOLD_PROP = { dk: 0.068, fd: 0.06, mgm: 0.068, czr: 0.072, novig: 0.018, poly: 0.025, kalshi: 0.03 };
  var BOOK_HOLD_MAIN = { dk: 0.045, fd: 0.045, mgm: 0.045, czr: 0.05, novig: 0.015, poly: 0.025, kalshi: 0.025 };
  function oddsToProb(price) {
    var a = Number(price);
    if (!isFinite(a) || a === 0) return null;
    return a > 0 ? 100 / (a + 100) : (-a) / (-a + 100);
  }
  function probToOdds(p) {
    p = Number(p);
    if (!isFinite(p) || p <= 0 || p >= 1) return null;
    var a = p > 0.5 ? -Math.round(100 * p / (1 - p)) : Math.round(100 * (1 - p) / p);
    if (isFinite(a) && a > 0 && a < 100) a = 100;
    return isFinite(a) && a !== 0 ? a : null;
  }
  function bookMargin(bookId, propFamily, category) {
    var table = propFamily ? BOOK_HOLD_PROP : BOOK_HOLD_MAIN;
    if (bookId && table[bookId] != null) return table[bookId];
    if (propFamily) return category === 'team' ? 0.06 : 0.065;
    return 0.05;
  }
  function slipEstimatedPrice(anchors, targetId, propFamily, category) {
    if (!anchors || !anchors.length) return null;
    var sum = 0, wsum = 0;
    anchors.forEach(function (a) {
      var p = oddsToProb(a.price);
      if (p == null) return;
      var w = a.weight || 1;
      var fair = p / (1 + bookMargin(a.bookId, propFamily, category));
      if (fair > 0.005 && fair < 0.995) { sum += fair * w; wsum += w; }
    });
    if (!wsum) return null;
    return probToOdds((sum / wsum) * (1 + bookMargin(targetId, propFamily, category)));
  }
  function slipBookTotals(legsArg) {
    var legs = legsArg || state.slip.legs || [];
    var bo = state.bookOdds;
    var hub = state.slipHub;
    var mainLeagues = slipBookLeagues(legs);
    var anyLoading = mainLeagues.some(function (lg) { return !!bo.loading[lg]; });
    var rdCache = {};
    var extraCache = {};
    var propFeedIds = ['fd', 'novig', 'poly', 'kalshi'];
    function extraRow(ev, bookId) {
      var k = bookId + ':' + ev.id;
      if (!Object.prototype.hasOwnProperty.call(extraCache, k)) extraCache[k] = findExtraEvent(ev, bookId);
      return extraCache[k];
    }
    var ctxs = legs.map(function (l) {
      var evMain = slipMainLegEvent(l);
      var isXLeg = !!l.xBook;
      var isDkLeg = !isXLeg && !!(l.dkGame || l.kind === 'prop' || l.propGame);
      var isFuture = !!l.dkFuture;
      var isProp = !evMain && !isFuture && (isXLeg || isDkLeg);
      var category = isXLeg ? (l.xCat || '') : (l.dkGame ? (l.dkCat || '') : (l.kind === 'prop' ? 'props' : ''));
      var gid = l.xGame || l.dkGame || l.propGame || '';
      var ctx = {
        leg: l, evMain: evMain, isXLeg: isXLeg, isDkLeg: isDkLeg, isFuture: isFuture, isProp: isProp,
        category: category, gid: gid, propFamily: isProp && category !== 'game',
        ref: isProp ? propRefFromLeg(l) : null, real: {}, pending: false
      };
      if (evMain) ctx.pending = anyLoading;
      else if (isProp && gid) {
        if (hub.loading[gid] || (isXLeg && hub.xdk[gid])) ctx.pending = true;
        propFeedIds.forEach(function (bid) {
          if (hub.xloading[xKey(bid, gid)]) ctx.pending = true;
        });
      }
      return ctx;
    });
    function legRealPrice(c, bookId) {
      var l = c.leg, evMain = c.evMain;
      var isAsk = bookId === 'novig' || bookId === 'poly' || bookId === 'kalshi';
      /* A converted leg stores only one snapshot, from its source book. That
         snapshot must never be attributed to another book, especially DK. */
      var ownSnap = (l.imported && l.importBook === bookId && l.odds != null) ? Number(l.odds) : NaN;
      if (evMain) {
        if (bookId === 'dk') {
          var now = slipDrawerLegLive(l);
          if (!now && l.imported) {
            var liveDk = tailLegPrice(l);
            if (liveDk && (l.kind === 'spread' || l.kind === 'total') && l.line != null &&
              liveDk.line != null && Math.abs(Number(liveDk.line) - Number(l.line)) > 0.01) {
              return { why: 'line differs' };
            }
            now = liveDk;
          }
          if (now && now.price != null && isFinite(Number(now.price)) && Number(now.price) !== 0) return { price: Number(now.price) };
          if (isFinite(ownSnap) && ownSnap !== 0) return { price: ownSnap, snapshot: true };
          return { why: anyLoading ? 'loading' : 'no price' };
        }
        if (bookId === 'fd' || bookId === 'mgm') {
          if (!Object.prototype.hasOwnProperty.call(rdCache, evMain.id)) rdCache[evMain.id] = findRundownEvent(evMain);
          var rd = rdCache[evMain.id];
          var rp = rundownLegPrice(l, rd, bookId);
          if (rp != null && isFinite(rp) && rp !== 0) return { price: rp, delayed: true };
          if (isFinite(ownSnap) && ownSnap !== 0) return { price: ownSnap, snapshot: true };
          return { why: !rd ? (anyLoading ? 'loading' : 'no price') : 'line differs' };
        }
        if (isAsk) {
          var row = extraRow(evMain, bookId);
          var ap = row ? feedLegPrice(l, evMain, row) : null;
          if (ap != null && isFinite(ap) && ap !== 0) return { price: ap };
          if (isFinite(ownSnap) && ownSnap !== 0) return { price: ownSnap, snapshot: true };
          if (!row) return { why: anyLoading ? 'loading' : 'no price' };
          return { why: (l.kind === 'spread' || l.kind === 'total') ? 'line differs' : 'no price' };
        }
        return { why: 'no feed' };
      }
      if (c.isFuture) {
        if (bookId !== 'dk') return { why: 'DK only' };
        var nowF = slipDrawerLegLive(l);
        var pF = nowF && nowF.price != null ? Number(nowF.price) : (l.odds != null ? Number(l.odds) : NaN);
        return isFinite(pF) && pF !== 0 ? { price: pF } : { why: 'no price' };
      }
      if (bookId === 'dk') {
        if (c.isDkLeg) {
          var nowDk = slipDrawerLegLive(l);
          var pDk = nowDk && nowDk.price != null ? Number(nowDk.price) : (l.odds != null ? Number(l.odds) : NaN);
          return isFinite(pDk) && pDk !== 0 ? { price: pDk } : { why: 'no price' };
        }
        if (c.isProp) {
          var dkGroups = hub.markets[c.gid];
          if (!dkGroups) return { why: (hub.loading[c.gid] || hub.xdk[c.gid]) ? 'loading' : 'no price' };
          var md = matchGroupsForRef(dkGroups, c.gid, c.ref);
          if (md.status === 'ok') return { price: md.price };
          if (md.status === 'line') return { why: 'line differs' };
          if (md.status === 'none' && c.ref) return { why: 'no quote' };
          return { why: 'no price' };
        }
        return { why: 'no price' };
      }
      if (bookId === 'fd') {
        if (c.isXLeg && l.xBook === 'fd') {
          var nowFd = slipDrawerLegLive(l);
          var pFd = nowFd && nowFd.price != null ? Number(nowFd.price) : (l.odds != null ? Number(l.odds) : NaN);
          if (isFinite(pFd) && pFd !== 0) return { price: pFd };
        }
        if (c.isProp) {
          var keyFd = xKey('fd', c.gid);
          var groupsFd = hub.xmarkets[keyFd];
          if (!groupsFd) return { why: (hub.xloading[keyFd] || (c.isXLeg && hub.xloading[xKey(l.xBook, c.gid)])) ? 'loading' : 'no feed' };
          var mfd = matchGroupsForRef(groupsFd, c.gid, c.ref);
          if (mfd.status === 'ok') return { price: mfd.price };
          if (mfd.status === 'line') return { why: 'line differs' };
          if (mfd.status === 'none' && c.ref) return { why: 'no quote' };
          return { why: 'no price' };
        }
        return { why: 'no price' };
      }
      if (bookId === 'mgm' || bookId === 'czr') return { why: 'no feed' };
      if (isAsk) {
        if (c.isProp) {
          if (c.isXLeg && l.xBook === bookId) {
            var nowX = slipDrawerLegLive(l);
            var pX = nowX && nowX.price != null ? Number(nowX.price) : (l.odds != null ? Number(l.odds) : NaN);
            if (isFinite(pX) && pX !== 0) return { price: pX };
          }
          var keyA = xKey(bookId, c.gid);
          var groupsA = hub.xmarkets[keyA];
          if (!groupsA) return { why: (hub.xloading[keyA] || (c.isXLeg && hub.xloading[xKey(l.xBook, c.gid)])) ? 'loading' : 'no feed' };
          var mx = matchGroupsForRef(groupsA, c.gid, c.ref);
          if (mx.status === 'ok') return { price: mx.price };
          if (mx.status === 'line') return { why: 'line differs' };
          if (mx.status === 'none' && c.ref) return { why: 'no quote' };
          return { why: 'no price' };
        }
        return { why: anyLoading ? 'loading' : 'no price' };
      }
      return { why: 'no feed' };
    }
    ctxs.forEach(function (c) {
      BOOKS.forEach(function (b) {
        c.real[b.id] = legRealPrice(c, b.id) || { why: 'no price' };
      });
    });
    return BOOKS.map(function (b) {
      var complete = legs.length > 0;
      var dec = 1, delayed = false, why = '', anyLegLoading = false, estCount = 0, snapCount = 0;
      var askBook = b.id === 'novig' || b.id === 'poly' || b.id === 'kalshi';
      ctxs.forEach(function (c) {
        var l = c.leg;
        var price = null, legWhy = '', isEst = false;
        var r = c.real[b.id] || {};
        if (r.price != null && isFinite(r.price) && r.price !== 0) {
          price = r.price;
          if (r.delayed) delayed = true;
          if (r.snapshot) snapCount++;
        } else if (c.isFuture) {
          legWhy = b.id === 'dk' ? 'no price' : 'DK only';
        } else if (c.pending || r.why === 'loading') {
          legWhy = 'loading';
        } else {
          var anchors = [];
          BOOKS.forEach(function (ob) {
            if (ob.id === b.id) return;
            var o = c.real[ob.id] || {};
            if (o.price != null && isFinite(o.price) && o.price !== 0) anchors.push({ price: o.price, bookId: ob.id });
          });
          if (!anchors.length) {
            var src = l.importBook || l.xBook || ((l.dkGame || l.kind === 'prop' || l.propGame) ? 'dk' : (l.imported ? '' : 'dk'));
            var op = l.odds != null ? Number(l.odds) : NaN;
            if (isFinite(op) && op !== 0) anchors.push({ price: op, bookId: src || 'dk', weight: 0.75 });
          }
          var ep = slipEstimatedPrice(anchors, b.id, c.propFamily, c.category);
          if (ep != null) { price = ep; isEst = true; estCount++; }
          else legWhy = (r.why && r.why !== 'no feed') ? r.why : 'no price';
        }
        if (price != null && isFinite(price) && price !== 0) dec *= toDecimal(price);
        else {
          complete = false;
          if (legWhy === 'loading') anyLegLoading = true;
          if (!why && legWhy) why = legWhy;
        }
      });
      if (!complete && anyLegLoading) why = 'loading';
      return {
        id: b.id, short: b.short, name: b.name,
        complete: complete && legs.length > 0,
        odds: complete && legs.length > 0 ? toAmerican(dec) : null,
        dec: complete && legs.length > 0 ? dec : null,
        delayed: delayed,
        ask: askBook,
        estimated: estCount > 0,
        estLegs: estCount,
        snapshot: snapCount > 0,
        why: why,
        loading: why === 'loading'
      };
    });
  }
  /* v135: 4-book combined parlay payout comparator for the drawer. */
  function slipPayoutComparatorHTML() {
    var legs = state.slip.legs || [];
    if (!legs.length) return '';
    var totals = slipBookTotals();
    var ids = ['novig', 'dk', 'fd', 'czr'];
    var comp = [];
    ids.forEach(function (id) {
      totals.forEach(function (t) { if (t.id === id) comp.push(t); });
    });
    if (!comp.length) return '';
    var stake = state.slip.stake == null ? 100 : Number(state.slip.stake);
    var real = comp.filter(function (t) { return t.complete && !t.estimated; });
    var pool = real.length ? real : comp.filter(function (t) { return t.complete; });
    var best = null;
    pool.forEach(function (t) { if (!best || t.dec > best.dec) best = t; });
    return '<div class="sd-compare">' +
      '<div class="sd-book-odds-head"><span class="sd-book-odds-k">4-BOOK PARLAY PAYOUT</span>' +
        (best ? '<span class="sd-compare-best-k">★ BEST PAYOUT · ' + esc(best.name) + '</span>' : '') + '</div>' +
      '<div class="sd-compare-grid">' + comp.map(function (t) {
        var isBest = !!(best && best.id === t.id);
        var pay = (t.complete && stake > 0) ? '$' + (stake * t.dec).toFixed(2) : '—';
        var sub = t.complete ? (t.estimated ? 'EST close' : (t.snapshot ? 'posted snapshot' : (t.delayed ? '10m delay' : (t.ask ? 'ask live' : 'live quotes')))) : (t.loading ? 'loading' : (t.why || 'no price'));
        var tip = t.name + (t.complete ? ' combined payout ' + pay + (t.estimated ? ' (estimated close, not a book quote)' : (t.snapshot ? ' (posted snapshot from the source book, not live)' : '')) : ' — ' + sub) + (isBest ? ' · Tap to copy the slip and open ' + t.name : ' · Tap to select this book');
        return '<button class="sd-compare-tile' + (isBest ? ' is-best' : '') + (t.complete ? '' : ' off') +
          '" type="button" data-action="' + (isBest ? 'slip-best-launch' : 'set-book') + '" data-v="' + esc(t.id) + '" title="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
          '<span class="sd-compare-book"><b>' + esc(t.name) + '</b>' + (isBest ? '<em>★ BEST PAYOUT</em>' : (t.complete && t.estimated ? '<em class="est">EST</em>' : '')) + '</span>' +
          '<span class="sd-compare-line"><span class="sd-compare-pay">' + (t.complete && stake > 0 ? esc(pay) : '—') + '</span>' +
            '<span class="sd-compare-odds">' + (t.complete ? esc(oddsLine(t.odds)) : '—') + '</span></span>' +
          '<span class="sd-compare-sub">' + esc(sub) + '</span>' +
          (isBest && t.complete ? '<span class="sd-compare-go">COPY + OPEN ' + esc(t.short || t.name) + ' ▸</span>' : '') +
        '</button>';
      }).join('') + '</div>' +
      '<p class="sd-book-note">Novig, DraftKings, FanDuel and Caesars combined payout for the current stake. Tap the ★ BEST PAYOUT card to copy the slip and open that book. EST tiles use marked close estimates, not book quotes; BEST prefers real quotes. Converted legs keep a posted snapshot only on their source book.</p>' +
    '</div>';
  }

  function slipBookOddsHTML() {
    var legs = state.slip.legs || [];
    if (!legs.length) return '';
    var totals = slipBookTotals();
    var complete = totals.filter(function (t) { return t.complete; });
    var realComplete = complete.filter(function (t) { return !t.estimated; });
    var best = null;
    realComplete.forEach(function (t) {
      if (!best || t.dec > best.dec) best = t;
    });
    var showBest = realComplete.length > 1;
    return '<div class="sd-book-odds">' +
      '<div class="sd-book-odds-head"><span class="sd-book-odds-k">OVERALL ODDS BY BOOK</span>' +
        (showBest && best ? '<span class="sd-book-best">BEST ' + esc(best.short) + ' ' + esc(oddsLine(best.odds)) + '</span>' : '') + '</div>' +
      '<div class="sd-book-grid">' +
        totals.map(function (t) {
          var active = state.book === t.id;
          var isBest = showBest && best && best.id === t.id;
          var sub = t.complete
            ? (t.estimated ? 'est. close' : (t.snapshot ? 'snapshot' : (t.delayed ? '10m delay' : (t.ask ? 'ask' : 'live'))))
            : (t.loading ? 'loading' : t.why);
          var how = t.complete
            ? (t.estimated
              ? ' (estimated close to ' + t.name + ', not a book quote' + (t.delayed ? '; main lines 10+ min delayed' : '') + ')'
              : (t.snapshot ? ' (posted snapshot from the source book, not a live quote)'
                : (t.delayed ? ' (10+ minute delay)' : (t.ask ? ' (live ask before fees)' : ' (live)'))))
            : ' — ' + (t.loading ? 'loading' : t.why);
          var title = t.name + (t.complete ? ' overall odds ' + oddsLine(t.odds) + how : how);
          return '<button class="sd-book-btn' + (active ? ' active' : '') + (isBest ? ' best' : '') + (t.complete ? '' : ' off') +
            '" type="button" data-action="set-book" data-v="' + esc(t.id) + '" aria-pressed="' + (active ? 'true' : 'false') +
            '" aria-label="' + esc(title) + '" title="' + esc(title) + '">' +
            '<span class="sd-bk-top"><b>' + esc(t.short) + '</b>' + (isBest ? '<em>BEST</em>' : (t.complete && t.estimated ? '<em class="sd-bk-est">EST</em>' : '')) + '</span>' +
            '<span class="sd-bk-odds">' + (t.complete ? esc(oddsLine(t.odds)) : (t.loading ? '…' : '—')) + '</span>' +
            '<span class="sd-bk-sub">' + esc(sub) + '</span>' +
          '</button>';
        }).join('') +
      '</div>' +
      '<p class="sd-book-note">DK is live. FD player props use FanDuel\'s public feed; FD and MGM main lines can be 10+ minutes delayed. NV, POLY and KALSHI are live asks before fees. EST means a close estimate from real prices and typical book margin, not a book quote; BEST uses real quotes only. Converted legs keep a posted snapshot only on their source book. CZR has no live feed.</p>' +
    '</div>';
  }

  /* ==================================================================
     v137 · CROSS-BOOK BET LINK CONVERTER & UNIVERSAL SLIP IMPORTER
     Parses a share URL or raw slip text locally with PROPS.parseImportedSlip,
     matches legs against loaded board/player/market feeds, prices each leg
     across Novig, DraftKings, FanDuel and Caesars, flags weak links and merges
     converted legs through the existing duplicate/contradiction guardrail.
     ================================================================== */
  var IMPORT_BOOKS = ['novig', 'dk', 'fd', 'czr'];

  function importTeamLike(team, query) {
    if (!team || !query) return false;
    var q = propPersonKey(query), ab = String(team.abbr || '').toLowerCase();
    var nm = propPersonKey(team.name || ''), full = propPersonKey(team.full || '');
    if (!q) return false;
    if (q === ab) return true;
    if (nm && q.length >= 3 && (q === nm || nm.indexOf(q) >= 0 || q.indexOf(nm) >= 0)) return true;
    if (full && q.length >= 3 && (q === full || full.indexOf(q) >= 0 || q.indexOf(full) >= 0)) return true;
    /* DraftKings short names such as "BUF Bills" or "ATL Hawks" match the
       team nickname. Require an uppercase short prefix so full names such as
       "Los Angeles Kings" do not match another team with the same nickname. */
    var qp = q.split(' '), np = nm ? nm.split(' ') : [];
    if (/^[A-Z]{2,4}\s+[A-Za-z]/.test(String(query).trim()) && qp.length >= 2 && np.length >= 2) {
      var qLast = qp[qp.length - 1], nLast = np[np.length - 1];
      if (qLast.length >= 3 && qLast === nLast) return true;
    }
    return false;
  }
  function importGameHintMatch(ev, hint) {
    if (!ev || !hint) return false;
    var s = String(hint).replace(/\s+/g, ' ').trim();
    var m = s.match(/^([A-Za-z]{2,4})\s+@\s+([A-Za-z]{2,4})$/);
    if (m) {
      var a = m[1].toUpperCase(), b = m[2].toUpperCase();
      var ea = String(ev.away && ev.away.abbr || '').toUpperCase();
      var eh = String(ev.home && ev.home.abbr || '').toUpperCase();
      if ((ea === a && eh === b) || (ea === b && eh === a)) return true;
    }
    var parts = s.split(/\s+@\s+/i);
    if (parts.length === 2) {
      return (importTeamLike(ev.away, parts[0]) && importTeamLike(ev.home, parts[1])) ||
        (importTeamLike(ev.away, parts[1]) && importTeamLike(ev.home, parts[0]));
    }
    return false;
  }
  function importFindEventByGameHint(hint) {
    if (!hint) return null;
    var list = (DK.store.events || []).filter(function (ev) { return importGameHintMatch(ev, hint); });
    return list[0] || null;
  }
  function importFindEventByTeam(query, league, gameHint) {
    if (!query) return null;
    var best = null, bestScore = -1;
    (DK.store.events || []).forEach(function (ev) {
      var hitA = importTeamLike(ev.away, query), hitH = importTeamLike(ev.home, query);
      if (!hitA && !hitH) return;
      var s = 4;
      if (league && ev.league === league) s += 3;
      if (gameHint && importGameHintMatch(ev, gameHint)) s += 3;
      if (ev.status && ev.status.state === 'live') s += 1.5;
      else if (ev.status && ev.status.state === 'up') s += 0.5;
      if (s > bestScore) { bestScore = s; best = ev; }
    });
    return best;
  }
  function importFindEventByAbbr(abbr, league, gameHint) {
    if (!abbr) return null;
    var want = String(abbr).toUpperCase();
    var best = null, bestScore = -1;
    (DK.store.events || []).forEach(function (ev) {
      var hit = String(ev.away && ev.away.abbr || '').toUpperCase() === want || String(ev.home && ev.home.abbr || '').toUpperCase() === want;
      if (!hit) return;
      var s = 4;
      if (league && ev.league === league) s += 3;
      if (gameHint && importGameHintMatch(ev, gameHint)) s += 3;
      if (ev.status && ev.status.state === 'live') s += 1.5;
      else if (ev.status && ev.status.state === 'up') s += 0.5;
      if (s > bestScore) { bestScore = s; best = ev; }
    });
    return best;
  }
  function importFindLoadedPlayerEvent(entity, gameHint) {
    if (!entity) return null;
    var hub = state.slipHub, hit = null;
    Object.keys(hub.names || {}).forEach(function (gid) {
      if (hit) return;
      var names = hub.names[gid] || {};
      Object.keys(names).forEach(function (id) {
        if (hit) return;
        var p = names[id];
        if (!p || !p.name) return;
        if (!namesMatch(entity, p.name) && !(p.short && namesMatch(entity, p.short))) return;
        var ev = emFindEvent(gid);
        if (!ev) return;
        if (gameHint && !importGameHintMatch(ev, gameHint)) return;
        hit = { ev: ev, player: { id: (p.id || id), name: p.name, teamAbbr: p.team || p.teamAbbr || '', league: ev.league } };
      });
    });
    if (hit) return hit;
    Object.keys(hub.markets || {}).forEach(function (gid) {
      if (hit) return;
      var ev = emFindEvent(gid);
      if (!ev || (gameHint && !importGameHintMatch(ev, gameHint))) return;
      var groups = hub.markets[gid] || [];
      for (var i = 0; i < groups.length && !hit; i++) {
        var g = groups[i];
        if (!g || g.entityType !== 'athlete' || !g.entityId) continue;
        var nm = importGroupEntityName(ev, g, gid);
        if (nm && namesMatch(entity, nm)) hit = { ev: ev, player: { id: String(g.entityId), name: nm, teamAbbr: '', league: ev.league } };
      }
    });
    return hit;
  }
  function importSearchPlayer(entity) {
    var key = propPersonKey(entity) || String(entity || '').toLowerCase();
    var cache = state.slipDrawer.importSearch;
    if (Object.prototype.hasOwnProperty.call(cache, key)) return Promise.resolve(cache[key]);
    state.slipDrawer.importSearchReq = state.slipDrawer.importSearchReq || {};
    if (state.slipDrawer.importSearchReq[key]) return state.slipDrawer.importSearchReq[key];
    var p = DK.API.search(entity, null).then(function (data) {
      var players = (data && data.players) || [];
      var exact = players.filter(function (x) {
        return x && (namesMatch(entity, x.name) || (x.short && namesMatch(entity, x.short)));
      })[0];
      var hit = exact || players[0] || null;
      cache[key] = hit;
      delete state.slipDrawer.importSearchReq[key];
      return hit;
    }).catch(function () {
      delete state.slipDrawer.importSearchReq[key];
      return null;
    });
    state.slipDrawer.importSearchReq[key] = p;
    return p;
  }
  function importInitialResolve(parsed) {
    var out = { parsed: parsed, ev: null, isTeam: false, player: null, teamAbbr: '', side: '' };
    if (parsed.kind === 'total') {
      if (parsed.game) out.ev = importFindEventByGameHint(parsed.game);
      return out;
    }
    var teamEv = parsed.entity ? importFindEventByTeam(parsed.entity, parsed.league, parsed.game) : null;
    if (!teamEv && parsed.team) teamEv = importFindEventByTeam(parsed.team, parsed.league, parsed.game);
    if (teamEv) {
      out.ev = teamEv;
      out.isTeam = true;
      if (importTeamLike(teamEv.away, parsed.entity) || importTeamLike(teamEv.away, parsed.team)) { out.side = 'away'; out.teamAbbr = teamEv.away.abbr; }
      else if (importTeamLike(teamEv.home, parsed.entity) || importTeamLike(teamEv.home, parsed.team)) { out.side = 'home'; out.teamAbbr = teamEv.home.abbr; }
      return out;
    }
    var loaded = importFindLoadedPlayerEvent(parsed.entity, parsed.game);
    if (loaded) { out.ev = loaded.ev; out.player = loaded.player; }
    return out;
  }
  function importResolveEvents(parsed) {
    var matches = (parsed.legs || []).map(importInitialResolve);
    var pending = matches.filter(function (m) {
      return !m.ev && m.parsed.entity && m.parsed.kind !== 'total' && !m.isTeam;
    });
    return Promise.all(pending.map(function (m) {
      return importSearchPlayer(m.parsed.entity).then(function (player) {
        if (!player) return;
        m.player = player;
        var ev = importFindEventByAbbr(player.teamAbbr || '', player.league || m.parsed.league, m.parsed.game);
        if (!ev) ev = importFindEventByTeam(player.team || player.teamAbbr || '', player.league || m.parsed.league, m.parsed.game);
        if (ev) m.ev = ev;
      });
    })).then(function () {
      var evMap = {};
      matches.forEach(function (m) { if (m.ev) evMap[m.ev.id] = m.ev; });
      var jobs = [];
      Object.keys(evMap).forEach(function (id) {
        var ev = evMap[id];
        var needProps = matches.some(function (m) {
          return m.ev && String(m.ev.id) === String(id) &&
            (m.parsed.kind === 'prop' || m.parsed.kind === 'team_total' ||
              (m.isTeam && m.parsed.kind !== 'spread' && m.parsed.kind !== 'ml'));
        });
        var needMain = matches.some(function (m) {
          return m.ev && String(m.ev.id) === String(id) &&
            (m.parsed.kind === 'ml' || m.parsed.kind === 'spread' || m.parsed.kind === 'total');
        });
        if (needMain || needProps) {
          jobs.push(getBookOddsData(ev.league).catch(function () { return null; }));
          jobs.push(Promise.resolve(loadHubDetails(ev)).catch(function () { return null; }));
        }
        if (needProps) {
          jobs.push(loadHubProps(ev, true, true).catch(function () { return null; }));
          jobs.push(loadXMarkets(ev, 'fd', true).catch(function () { return null; }));
          jobs.push(loadXMarkets(ev, 'novig', true).catch(function () { return null; }));
        }
      });
      return Promise.all(jobs).then(function () { return matches; });
    });
  }
  function importFeedLegFor(match) {
    var p = match.parsed;
    if (p.kind === 'total') return { kind: 'total', side: p.side, line: Number(p.line), team: '' };
    if (p.kind === 'spread' || p.kind === 'ml') {
      if (!match.side || !match.teamAbbr) return null;
      return { kind: p.kind, side: match.side, team: match.teamAbbr, line: p.line != null ? Number(p.line) : null };
    }
    return null;
  }
  function importMainBookQuote(match, bookId) {
    var ev = match.ev, p = match.parsed, leg = importFeedLegFor(match);
    if (!ev || !leg || bookId === 'czr') return null;
    if (bookId === 'dk') {
      var o = hubOddsFor(ev) || ev.odds || {};
      if (p.kind === 'ml') {
        if (match.side !== 'away' && match.side !== 'home') return null;
        var price = Number(match.side === 'away' ? o.awayML : o.homeML);
        var opp = Number(match.side === 'away' ? o.homeML : o.awayML);
        if (!isFinite(price) || price === 0) return null;
        return { price: price, sideOdds: price, oppOdds: isFinite(opp) && opp !== 0 ? opp : null, line: null };
      }
      if (p.kind === 'spread') {
        if (match.side !== 'away' && match.side !== 'home') return null;
        var fl = Number(match.side === 'away' ? o.awaySpread : o.homeSpread);
        if (!isFinite(fl) || Math.abs(fl - Number(p.line)) > 0.01) return { lineDiff: isFinite(fl) ? fl : null };
        var spp = Number(match.side === 'away' ? o.awaySpreadOdds : o.homeSpreadOdds);
        var ospp = Number(match.side === 'away' ? o.homeSpreadOdds : o.awaySpreadOdds);
        if (!isFinite(spp) || spp === 0) return null;
        return { price: spp, sideOdds: spp, oppOdds: isFinite(ospp) && ospp !== 0 ? ospp : null, line: fl };
      }
      if (p.kind === 'total') {
        var tl = Number(o.total);
        if (!isFinite(tl) || Math.abs(tl - Number(p.line)) > 0.01) return { lineDiff: isFinite(tl) ? tl : null };
        var tp = Number(p.side === 'under' ? o.underOdds : o.overOdds);
        var otp = Number(p.side === 'under' ? o.overOdds : o.underOdds);
        if (!isFinite(tp) || tp === 0) return null;
        return { price: tp, sideOdds: tp, oppOdds: isFinite(otp) && otp !== 0 ? otp : null, line: tl };
      }
      return null;
    }
    var row = null, delayed = false;
    if (bookId === 'fd') {
      var rd = findRundownEvent(ev);
      row = rd && rd.books && rd.books.fd;
      delayed = true;
    } else if (bookId === 'novig') {
      row = findExtraEvent(ev, 'novig');
    }
    if (!row) return null;
    var fp = feedLegPrice(leg, ev, row);
    if (fp == null || !isFinite(fp) || fp === 0) return null;
    var oppP = null;
    if (p.kind === 'ml') {
      var os = match.side === 'away' ? 'home' : 'away';
      oppP = row.ml ? Number(row.ml[os]) : null;
    } else if (p.kind === 'spread') {
      var other = match.side === 'away' ? 'home' : 'away';
      var arr = (row.spreads || []).filter(function (x) { return x.side === other; });
      var pick = arr.filter(function (x) { return x.main; })[0] ||
        arr.filter(function (x) { return Math.abs(Number(x.line) + Number(p.line)) < 0.01; })[0] || arr[0];
      oppP = pick ? Number(pick.price) : null;
    } else if (p.kind === 'total') {
      var os2 = p.side === 'under' ? 'over' : 'under';
      var op = (row.totals || []).filter(function (x) {
        return x.side === os2 && Math.abs(Number(x.line) - Number(p.line)) < 0.01;
      })[0];
      oppP = op ? Number(op.price) : null;
    }
    return {
      price: Number(fp), sideOdds: Number(fp), oppOdds: isFinite(oppP) && oppP !== 0 ? oppP : null,
      line: p.line != null ? Number(p.line) : null, delayed: delayed
    };
  }
  function importGroupEntityName(ev, g, gid) {
    var nm = g.entityName || g.title || g.name || '';
    if (nm) return nm;
    if (g.entityType === 'athlete' && g.entityId) {
      var p = (state.slipHub.names[gid] || {})[String(g.entityId)];
      if (p && p.name) return p.name;
      var hn = hubAthleteName(gid, g.entityId);
      if (hn && !/^Athlete\s/.test(hn)) return hn;
    }
    if (g.entityType === 'team' && g.entityId) {
      var tn = hubTeamName(ev, g.entityId);
      if (tn) return tn;
    }
    return '';
  }
  function importNameMatches(a, b) {
    if (!a || !b) return false;
    var x = propPersonKey(a), y = propPersonKey(b);
    if (!x || !y) return false;
    if (x === y) return true;
    if (x.length >= 3 && y.length >= 3 && (x.indexOf(y) >= 0 || y.indexOf(x) >= 0)) return true;
    return false;
  }
  function importPropBookQuote(match, bookId) {
    var ev = match.ev, p = match.parsed, gid = ev.id;
    var groups = bookId === 'dk' ? state.slipHub.markets[gid]
      : (bookId === 'fd' || bookId === 'novig') ? state.slipHub.xmarkets[xKey(bookId, gid)] : null;
    if (!groups || !groups.length) return null;
    var isTeam = !!(match.isTeam || p.kind === 'team_total');
    var pid = match.player && match.player.id ? String(match.player.id) : '';
    var wantName = isTeam ? (match.teamAbbr || p.entity) : (p.entity || (match.player && match.player.name) || '');
    var rawLower = String(p.raw || '').toLowerCase();
    var best = null;
    function consider(g, sel, line, milestone, oppSel) {
      if (!sel || !isFinite(Number(sel.odds)) || Number(sel.odds) === 0) return;
      var label = String(g.type || g.title || g.name || '');
      /* "(Protected)" is an insurance-style alt product with its own odds,
         not the standard prop market the slip text asked for. */
      if (/\(protected\)/i.test(label) && rawLower.indexOf('protected') < 0) return;
      var score = 0;
      if (!/\(protected\)/i.test(label)) score += 3;
      if (/\b(alt|alternate)\b/i.test(label)) score -= 1;
      if (g.category === (isTeam ? 'team' : 'props')) score += 1;
      if (oppSel) score += 1;
      if (g.format === 'ou') score += 1;
      if (milestone && /milestone|\+/i.test(label + ' ' + (sel.lineText || ''))) score += 1;
      if (!best || score > best.score) {
        best = {
          score: score, group: g, sel: sel, price: Number(sel.odds), sideOdds: Number(sel.odds),
          oppOdds: oppSel && isFinite(Number(oppSel.odds)) && Number(oppSel.odds) !== 0 ? Number(oppSel.odds) : null,
          line: line, milestone: !!milestone
        };
      }
    }
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      if (!g || !g.selections || !g.selections.length) continue;
      if (isTeam) { if (g.category !== 'team') continue; }
      else if (g.category === 'team' || g.category === 'game') continue;
      var ge = importGroupEntityName(ev, g, gid);
      var hitEntity = !!(pid && g.entityId != null && String(g.entityId) === pid);
      if (!hitEntity && ge && importNameMatches(ge, wantName)) hitEntity = true;
      if (!hitEntity && isTeam && g.entityType === 'team' && g.entityId) {
        var ab = hubTeamAbbr(ev, g.entityId);
        if (ab && match.teamAbbr && ab === match.teamAbbr) hitEntity = true;
      }
      if (!hitEntity) continue;
      var statKey = isTeam ? 'team_total' : (g.statKey || xStatKeyFromType(g.type || g.title || ''));
      if (!isTeam && p.statKey !== 'total' && statKey !== p.statKey) continue;
      var gm = !!(g.category === 'milestones' || g.format === 'milestone');
      /* "10+ REB" is a one-sided milestone ("10+ Rebounds"). It must only
         match a milestone market, never a two-way alt line at 10 rebounds.
         A normal "Over 10.5 REB" must also never match a milestone market. */
      if (p.milestone !== gm) continue;
      var milestone = !!gm;
      if (milestone) {
        for (var j = 0; j < g.selections.length; j++) {
          var ms = g.selections[j];
          var mstx = String(ms.lineText || ms.label || '');
          if (ms.line == null && !/\d+\s*\+/.test(mstx)) continue;
          var mline = ms.line != null ? Number(ms.line) : null;
          if (mline == null) {
            var lm = mstx.match(/(\d+(?:\.\d+)?)/);
            if (lm) mline = Number(lm[1]);
          }
          if (mline != null && Math.abs(mline - Number(p.line)) < 0.01) consider(g, ms, mline, true, null);
        }
        continue;
      }
      var gl = g.line != null ? Number(g.line) : null;
      if (gl == null) {
        for (var j2 = 0; j2 < g.selections.length; j2++) {
          var ss = g.selections[j2];
          var sl = ss.line != null ? Number(ss.line) : null;
          if (sl == null) {
            var lm2 = String(ss.lineText || ss.label || '').match(/(\d+(?:\.\d+)?)/);
            if (lm2) sl = Number(lm2[1]);
          }
          if (sl != null && Math.abs(sl - Number(p.line)) < 0.01) consider(g, ss, sl, false, null);
        }
        continue;
      }
      if (Math.abs(gl - Number(p.line)) > 0.01) continue;
      var found = null, oppSel = null;
      for (var k = 0; k < g.selections.length; k++) {
        var sel = g.selections[k];
        var sk = xSideKey(sel.key || sel.label || '');
        if (sk === p.side) found = sel;
        else if ((p.side === 'over' && sk === 'under') || (p.side === 'under' && sk === 'over')) oppSel = sel;
      }
      if (found) consider(g, found, gl, false, oppSel);
    }
    if (!best) return null;
    return best;
  }
  function importQuoteMatrix(match) {
    var p = match.parsed, quotes = {}, lineDiff = null;
    ['dk', 'fd', 'novig'].forEach(function (bookId) {
      var isMain = p.kind === 'ml' || p.kind === 'spread' || p.kind === 'total';
      var q = isMain ? importMainBookQuote(match, bookId) : importPropBookQuote(match, bookId);
      if (q && q.price != null && isFinite(q.price) && q.price !== 0) {
        quotes[bookId] = {
          book: bookId, price: Math.round(Number(q.price)), real: true, estimated: false,
          sideOdds: q.sideOdds, oppOdds: q.oppOdds, line: q.line,
          group: q.group || null, sel: q.sel || null, milestone: !!q.milestone, delayed: !!q.delayed
        };
      } else if (q && q.lineDiff != null) {
        lineDiff = q.lineDiff;
      }
    });
    var fairs = [];
    ['dk', 'fd', 'novig'].forEach(function (bookId) {
      var q = quotes[bookId];
      if (!q || q.sideOdds == null || q.oppOdds == null || !window.PROPS || !PROPS.calcNoVigEdge) return;
      var edge = PROPS.calcNoVigEdge(q.sideOdds, q.oppOdds, q.price);
      if (edge && edge.fairProb != null && isFinite(edge.fairProb)) fairs.push(edge.fairProb);
    });
    var fair = fairs.length ? fairs.reduce(function (a, b) { return a + b; }, 0) / fairs.length : null;
    var anchors = [];
    ['dk', 'fd', 'novig'].forEach(function (bookId) {
      if (quotes[bookId]) anchors.push({ price: quotes[bookId].price, bookId: bookId });
    });
    if (!anchors.length && p.sourceOdds != null && isFinite(Number(p.sourceOdds)) && Number(p.sourceOdds) !== 0) {
      anchors.push({ price: Number(p.sourceOdds), bookId: p.sourceBook || 'dk', weight: 0.75 });
    }
    var isProp = p.kind === 'prop' || p.kind === 'team_total';
    var category = (match.isTeam || p.kind === 'team_total') ? 'team' : (isProp ? 'props' : '');
    IMPORT_BOOKS.forEach(function (bookId) {
      if (quotes[bookId]) {
        var q = quotes[bookId];
        q.evPct = fair != null && window.PROPS && PROPS.evFromFair ? PROPS.evFromFair(fair, q.price) : null;
        return;
      }
      var est = null;
      if (anchors.length) est = slipEstimatedPrice(anchors, bookId, isProp, category);
      if (est != null && isFinite(Number(est)) && Number(est) !== 0) {
        var price = Math.round(Number(est));
        quotes[bookId] = {
          book: bookId, price: price, real: false, estimated: true, sideOdds: null, oppOdds: null, line: null,
          evPct: fair != null && window.PROPS && PROPS.evFromFair ? PROPS.evFromFair(fair, price) : null
        };
      }
    });
    return { quotes: quotes, lineDiff: lineDiff };
  }
  function importDisplayMarket(match, bookId) {
    var p = match.parsed;
    var lbl = p.line != null && isFinite(Number(p.line))
      ? (Math.abs(Number(p.line) - Math.round(Number(p.line))) < 0.001 ? String(Math.round(Number(p.line))) : String(Number(p.line))) : '';
    if (p.kind === 'ml') return (match.teamAbbr || p.entity) + ' moneyline';
    if (p.kind === 'spread') return (match.teamAbbr || p.entity) + ' ' + oddsLine(p.line);
    if (p.kind === 'total') return (p.side === 'under' ? 'Under ' : 'Over ') + lbl + ' total';
    var who = p.entity || (match.player && match.player.name) || match.teamAbbr || 'Selection';
    if (p.kind === 'team_total') return who + ' Team Total ' + (p.side === 'under' ? 'Under ' : 'Over ') + lbl;
    if (p.milestone) return who + ' ' + lbl + '+ ' + (p.statAbbr || p.stat || '');
    return who + ' ' + (p.side === 'under' ? 'Under ' : 'Over ') + lbl + ' ' + (p.statAbbr || p.stat || '');
  }
  function importBuildMainLeg(match, q, bookId) {
    var ev = match.ev, p = match.parsed;
    if (!ev || !q) return null;
    var o = {};
    var base = hubOddsFor(ev) || ev.odds || {};
    Object.keys(base).forEach(function (k) { o[k] = base[k]; });
    if (p.kind === 'spread') {
      if (match.side === 'away') { o.awaySpread = Number(p.line); o.awaySpreadOdds = q.price; }
      else if (match.side === 'home') { o.homeSpread = Number(p.line); o.homeSpreadOdds = q.price; }
      else return null;
    } else if (p.kind === 'total') {
      o.total = Number(p.line);
      if (p.side === 'under') o.underOdds = q.price; else o.overOdds = q.price;
    } else if (p.kind === 'ml') {
      if (match.side === 'away') o.awayML = q.price;
      else if (match.side === 'home') o.homeML = q.price;
      else return null;
    }
    var leg = legFrom(ev, p.kind, p.kind === 'total' ? p.side : match.side, o);
    if (!leg) return null;
    leg.odds = q.price; leg.dec = toDecimal(q.price); leg.showOdds = true;
    leg.imported = true; leg.importBook = bookId;
    leg.emSubject = match.teamAbbr || leg.team || '';
    leg.emStat = p.kind === 'total' ? 'total' : p.kind;
    leg.statKey = leg.emStat;
    leg.line = p.line != null ? Number(p.line) : leg.line;
    leg.side = p.kind === 'total' ? p.side : match.side;
    leg.team = leg.team || match.teamAbbr || '';
    return leg;
  }
  function importBuildPropLeg(match, q, bookId) {
    var ev = match.ev, p = match.parsed, g = q && q.group, sel = q && q.sel;
    if (!ev || !g || !sel) return null;
    var isTeam = !!(match.isTeam || p.kind === 'team_total');
    var entityName = isTeam ? (p.entity || hubTeamName(ev, g.entityId) || match.teamAbbr || 'Team')
      : (p.entity || (match.player && match.player.name) || importGroupEntityName(ev, g, ev.id));
    var line = p.line != null ? Number(p.line) : q.line;
    var side = p.side === 'under' ? 'under' : 'over';
    var display = importDisplayMarket(match, bookId);
    var base = {
      game: ev.away.abbr + ' @ ' + ev.home.abbr,
      market: display,
      odds: Math.round(Number(q.price)),
      dec: toDecimal(q.price),
      showOdds: true,
      estimated: false,
      imported: true,
      importBook: bookId,
      importLeague: ev.league,
      emSubject: entityName,
      emStat: p.statKey,
      statKey: p.statKey,
      line: line,
      side: side,
      milestone: !!p.milestone,
      team: isTeam ? (match.teamAbbr || '') : (match.teamAbbr || ''),
      importTeam: match.teamAbbr || '',
      importPlayerId: match.player && match.player.id ? String(match.player.id) : ''
    };
    if (bookId === 'dk') {
      var dkLeg = Object.assign({}, base, {
        key: 'dk:' + ev.id + ':' + g.key + ':' + sel.key,
        kind: 'dk',
        onlyBook: 'dk',
        dkGame: ev.id, dkLeague: ev.league, dkMarket: g.key, dkSel: sel.key,
        dkCat: g.category, dkFmt: g.format, dkGroupType: g.type,
        dkEntityType: g.entityType, dkEntityId: g.entityId || '',
        dkLine: g.line != null ? g.line : (sel.line != null ? sel.line : line),
        dkLineText: g.lineText || sel.lineText || '',
        dkType: g.type
      });
      return dkLeg;
    }
    if (bookId === 'fd' || bookId === 'novig') {
      return Object.assign({}, base, {
        key: bookId + ':' + ev.id + ':' + g.key + ':' + sel.key,
        kind: 'xprop',
        xBook: bookId, xGame: ev.id, xLeague: ev.league, xMarket: g.key, xSel: sel.key,
        xSelLabel: sel.label || '', xCat: g.category, xFmt: g.format, xType: g.type,
        xStat: g.statKey || xStatKeyFromType(g.type || g.title || ''),
        xEntityName: g.entityName || g.title || entityName,
        xLine: g.line != null ? g.line : (sel.line != null ? sel.line : line),
        xLineText: g.lineText || sel.lineText || ''
      });
    }
    return null;
  }
  function importBookTotals(rows, stake) {
    return IMPORT_BOOKS.map(function (id) {
      var dec = 1, complete = rows.length > 0, estimated = false, evSum = 0, evN = 0;
      rows.forEach(function (r) {
        var q = (r.quotes || []).filter(function (x) { return x && x.book === id; })[0];
        if (!q || q.price == null) { complete = false; return; }
        dec *= toDecimal(q.price);
        if (q.estimated) estimated = true;
        if (q.evPct != null && isFinite(q.evPct)) { evSum += q.evPct; evN++; }
      });
      var bk = bookOf(id);
      return {
        id: id, short: bk.short, name: bk.name,
        complete: complete && rows.length > 0,
        dec: complete && rows.length > 0 ? dec : null,
        odds: complete && rows.length > 0 ? toAmerican(dec) : null,
        payout: complete && rows.length > 0 && stake > 0 ? stake * dec : 0,
        estimated: estimated,
        realComplete: complete && rows.length > 0 && !estimated,
        evPct: evN ? evSum / evN : null
      };
    });
  }
  function importBuildResult(parsed, matches) {
    var stake = state.slip.stake == null ? 100 : Number(state.slip.stake);
    var result = {
      parsed: parsed, loading: false, legs: [], warnings: (parsed.warnings || []).slice(),
      matchedCount: 0, mergeLegs: [], books: [], bestBook: '', stake: stake
    };
    (matches || []).forEach(function (match) {
      var p = match.parsed;
      var row = {
        parsed: p, matched: false, ev: match.ev || null,
        game: match.ev ? match.ev.away.abbr + ' @ ' + match.ev.home.abbr : '',
        market: importDisplayMarket(match), quotes: [], bestBook: '', leg: null,
        weak: false, weakReason: '', warning: '', lineDiff: null, isTeam: !!match.isTeam
      };
      (p.warnings || []).forEach(function (w) { result.warnings.push((p.entity || p.raw) + ': ' + w); });
      if (!match.ev) {
        row.warning = p.kind === 'total' && !p.game
          ? 'Add the matchup (for example WSH @ BOS) so this total can be matched to a game.'
          : 'No loaded game or team matched "' + (p.entity || p.raw) + '".';
        result.warnings.push(row.warning);
        result.legs.push(row);
        return;
      }
      var matrix = importQuoteMatrix(match);
      row.lineDiff = matrix.lineDiff;
      var ordered = IMPORT_BOOKS.map(function (id) { return matrix.quotes[id] || null; });
      row.quotes = ordered;
      var real = ordered.filter(function (q) { return q && q.real; });
      if (!real.length) {
        row.warning = 'No live book price found for "' + p.raw + '"' +
          (matrix.lineDiff != null ? ' (feed line is ' + oddsLine(matrix.lineDiff) + ')' : '') + '.';
        result.warnings.push(row.warning);
        result.legs.push(row);
        return;
      }
      var best = null;
      real.forEach(function (q) {
        if (!best || toDecimal(q.price) > toDecimal(best.price)) best = q;
      });
      ordered.forEach(function (q) { if (q) q.best = !!(best && q.book === best.book); });
      row.bestBook = best.book;
      row.matched = true;
      row.market = importDisplayMarket(match, best.book);
      row.leg = (p.kind === 'ml' || p.kind === 'spread' || p.kind === 'total')
        ? importBuildMainLeg(match, best, best.book)
        : importBuildPropLeg(match, best, best.book);
      if (!row.leg) {
        row.matched = false;
        row.warning = 'Could not build a slip leg for "' + p.raw + '".';
        result.warnings.push(row.warning);
      } else if (Number(best.price) >= 100) {
        row.weak = true;
        row.weakReason = 'long odds (' + oddsLine(best.price) + ')';
      }
      if (row.matched && row.leg) {
        var navLeague = (match.ev && match.ev.league) || (row.ev && row.ev.league) || p.league || 'nba';
        var navEv = row.ev || match.ev;
        var navAbbr = String(match.teamAbbr || p.team || '').toUpperCase();
        var navTeam = null;
        if (navEv) {
          [navEv.away, navEv.home].forEach(function (tm) {
            if (!tm) return;
            if (String(tm.abbr || '').toUpperCase() === navAbbr) navTeam = tm;
          });
          if (!navTeam && (p.entity || match.teamAbbr)) {
            var wantNm = String(p.entity || match.teamAbbr || '').toLowerCase();
            [navEv.away, navEv.home].forEach(function (tm) {
              if (!tm || navTeam) return;
              var nm = String(tm.name || '').toLowerCase();
              var ab = String(tm.abbr || '').toLowerCase();
              if (nm && (nm.indexOf(wantNm) >= 0 || wantNm.indexOf(nm) >= 0)) navTeam = tm;
              else if (ab && wantNm === ab) navTeam = tm;
            });
          }
        }
        var isPlayerPropLeg = p.kind === 'prop' && !(match.isTeam || p.kind === 'team_total');
        if (isPlayerPropLeg && match.player && match.player.id) {
          row.navKind = 'player';
          row.navId = String(match.player.id);
          row.navLeague = navLeague;
          row.navName = match.player.name || p.entity || '';
          row.navAbbr = match.teamAbbr || (match.player.teamAbbr || '');
          row.navStat = emResolveStat('player', navLeague, p.statKey || row.leg.statKey || p.statAbbr || p.stat || '');
        } else if ((p.kind === 'team_total' || p.kind === 'prop') && navTeam && navTeam.id) {
          row.navKind = 'team';
          row.navId = String(navTeam.id);
          row.navLeague = navLeague;
          row.navName = navTeam.name || navTeam.abbr || p.entity || '';
          row.navAbbr = navTeam.abbr || navAbbr;
          row.navStat = emResolveStat('team', navLeague, p.statKey || 'Team Total');
        } else if (navEv) {
          row.navKind = 'matchup';
          row.navId = String(navEv.id);
          row.navLeague = navLeague;
          row.navName = ((navEv.away && navEv.away.abbr) || 'AWAY') + ' @ ' + ((navEv.home && navEv.home.abbr) || 'HOME');
          row.navAbbr = '';
          row.navStat = p.kind === 'total' ? 'Total' : (p.kind === 'spread' ? 'Spread' : 'Total');
        }
      }
      result.legs.push(row);
    });
    var matched = result.legs.filter(function (r) { return r.matched && r.leg; });
    if (matched.length > 1) {
      var probs = matched.map(function (r) {
        var bq = r.quotes.filter(function (q) { return q && q.best; })[0];
        return { row: r, prob: bq ? oddsToProb(bq.price) : null };
      });
      var minP = null;
      probs.forEach(function (x) { if (x.prob != null && (minP == null || x.prob < minP)) minP = x.prob; });
      if (minP != null && minP < 0.55) {
        probs.forEach(function (x) {
          if (x.prob === minP) {
            x.row.weak = true;
            x.row.weakReason = x.row.weakReason ? x.row.weakReason + ' · lowest win probability' : 'lowest win probability';
          }
        });
      }
    }
    result.legs.forEach(function (r) {
      if (r.matched && r.weak && r.weakReason) r.warning = 'Weak link: ' + r.weakReason + '.';
    });
    result.matchedCount = matched.length;
    result.mergeLegs = matched.map(function (r) { return r.leg; });
    result.books = importBookTotals(matched, stake);
    var bestBook = null;
    result.books.forEach(function (b) { if (b.realComplete && (!bestBook || b.dec > bestBook.dec)) bestBook = b; });
    if (!bestBook) result.books.forEach(function (b) { if (b.complete && (!bestBook || b.dec > bestBook.dec)) bestBook = b; });
    result.bestBook = bestBook ? bestBook.id : '';
    result.books.forEach(function (b) { b.best = !!(bestBook && b.id === bestBook.id); });
    if (!matched.length && parsed.ok) result.warnings.push('No parsed leg could be matched to the loaded feeds yet.');
    return result;
  }
  function importParseResolved(res, raw) {
    var text = String(res && res.text || '').trim();
    if (!text || !window.PROPS || !PROPS.parseImportedSlip) return null;
    var source = String((res && res.url) || raw || '').trim();
    var parsed = PROPS.parseImportedSlip(/^https?:\/\//i.test(source) ? text + '\n' + source : text);
    if (!parsed) return null;
    if (res && res.count > parsed.legs.length) {
      parsed.warnings.push('Only ' + parsed.legs.length + ' of ' + res.count + ' picks from this post could be read. Paste the missing picks as text.');
    }
    return parsed;
  }
  function convertSlipImport() {
    var ta = document.getElementById('slipImportText');
    if (ta) state.slipDrawer.importText = ta.value;
    var raw = String(state.slipDrawer.importText || '').trim();
    if (!raw) {
      state.slipDrawer.importError = 'Paste a share link or at least one bet leg.';
      renderSlipDrawer();
      return;
    }
    state.slipDrawer.importError = '';
    var parsed = window.PROPS && PROPS.parseImportedSlip ? PROPS.parseImportedSlip(raw) : null;
    if (!parsed) { state.slipDrawer.importError = 'The local slip parser is unavailable.'; renderSlipDrawer(); return; }
    var linkMatch = raw.match(/https?:\/\/[^\s]+/i);
    var needLink = !parsed.legs.length && !!linkMatch && !!(window.DK && DK.API && DK.API.resolveSlip);
    var token = ++state.slipDrawer.importToken;
    state.slipDrawer.importBusy = true;
    state.slipDrawer.importResult = { parsed: parsed, loading: true, loadingLink: needLink, legs: [], warnings: needLink ? [] : parsed.warnings.slice(), matchedCount: 0, mergeLegs: [], books: [], bestBook: '', stake: state.slip.stake };
    renderSlipDrawer();
    if (!parsed.legs.length && !needLink) {
      state.slipDrawer.importBusy = false;
      state.slipDrawer.importResult.loading = false;
      renderSlipDrawer();
      return;
    }
    var parsedPromise = parsed.legs.length
      ? Promise.resolve(parsed)
      : DK.API.resolveSlip({ url: linkMatch[0] }).then(function (res) {
          var resolved = importParseResolved(res, raw);
          if (!resolved) throw new Error('Could not read that share link. Copy the legs from the slip and paste them here.');
          return resolved;
        });
    parsedPromise.then(function (finalParsed) {
      if (token !== state.slipDrawer.importToken) return;
      if (!finalParsed || !finalParsed.legs.length) {
        state.slipDrawer.importBusy = false;
        state.slipDrawer.importResult.parsed = finalParsed || parsed;
        state.slipDrawer.importResult.loading = false;
        state.slipDrawer.importResult.loadingLink = false;
        state.slipDrawer.importResult.warnings = ((finalParsed && finalParsed.warnings) || parsed.warnings || []).slice();
        renderSlipDrawer();
        return;
      }
      state.slipDrawer.importResult.parsed = finalParsed;
      state.slipDrawer.importResult.loadingLink = false;
      state.slipDrawer.importResult.warnings = (finalParsed.warnings || []).slice();
      return importResolveEvents(finalParsed).then(function (matches) {
        if (token !== state.slipDrawer.importToken) return;
        var result = importBuildResult(finalParsed, matches);
        state.slipDrawer.importBusy = false;
        state.slipDrawer.importResult = result;
        renderSlipDrawer();
      });
    }).catch(function (err) {
      if (token !== state.slipDrawer.importToken) return;
      state.slipDrawer.importBusy = false;
      state.slipDrawer.importError = (err && err.message) || 'Could not convert this slip.';
      if (state.slipDrawer.importResult) {
        state.slipDrawer.importResult.loading = false;
        state.slipDrawer.importResult.loadingLink = false;
      }
      renderSlipDrawer();
    });
  }
  function importLegRowHTML(row, idx) {
    var tags = row.matched
      ? '<span class="si-tag ok">MATCHED</span>'
      : '<span class="si-tag no">UNMATCHED</span>';
    if (row.weak) tags += '<span class="si-weak">WEAK LINK</span>';
    var clickable = !!(row.matched && row.leg && row.navKind && row.navId);
    var html = '<div class="si-leg' + (row.weak ? ' si-leg-weak' : '') + (row.matched ? '' : ' si-leg-off') + (clickable ? ' si-leg-link' : '') + '"' +
      (clickable ? ' role="button" tabindex="0" data-action="import-open-leg" data-idx="' + idx + '" aria-label="Open ' + esc(row.navKind) + ' hub for ' + esc(row.market || row.parsed.raw || 'selection') + '"' : '') + '>' +
      '<div class="si-leg-head"><div class="si-leg-name">' + esc(row.market || row.parsed.raw) + '</div><div class="si-leg-tags">' + tags + '</div></div>' +
      '<div class="si-leg-sub">' + esc(row.game || 'No game matched') +
        (row.lineDiff != null && !row.matched ? ' · feed line ' + esc(oddsLine(row.lineDiff)) : '') +
        (clickable ? ' · <span class="si-leg-go">OPEN ' + esc(row.navKind === 'matchup' ? 'MATCHUP' : String(row.navKind).toUpperCase()) + ' HUB ▸</span>' : '') + '</div>';
    if (row.matched) {
      html += '<div class="si-qgrid">' + row.quotes.map(function (q) {
        if (!q) {
          return '<div class="si-q off"><span class="si-q-book">—</span><span class="si-q-odds">—</span><span class="si-q-ev">no feed</span></div>';
        }
        var bk = bookOf(q.book);
        var evTxt = q.evPct != null && isFinite(q.evPct)
          ? (q.evPct > 0.05 ? '+EV ' + (Math.round(q.evPct * 10) / 10) + '%' : (Math.round(q.evPct * 10) / 10) + '% EV')
          : '';
        var sub = q.estimated ? ('EST' + (evTxt ? ' · ' + evTxt : '')) : (evTxt || '—');
        return '<div class="si-q' + (q.best ? ' best' : '') + (q.estimated ? ' est' : '') + '">' +
          '<span class="si-q-book">' + esc(bk.short) + (q.best ? ' ★' : '') + '</span>' +
          '<span class="si-q-odds">' + esc(oddsLine(q.price)) + '</span>' +
          '<span class="si-q-ev' + (q.evPct != null && q.evPct > 0.05 && !q.estimated ? ' pos' : '') + '">' + esc(sub) + '</span>' +
        '</div>';
      }).join('') + '</div>';
    }
    if (row.warning) html += '<div class="si-row-note">' + esc(row.warning) + '</div>';
    if (row.parsed.warnings && row.parsed.warnings.length) html += '<div class="si-row-note">' + esc(row.parsed.warnings.join(' ')) + '</div>';
    return html + '</div>';
  }
  function importSummaryHTML(res) {
    var best = res.bestBook ? bookOf(res.bestBook) : null;
    return '<div class="sd-compare si-summary">' +
      '<div class="sd-book-odds-head"><span class="sd-book-odds-k">4-BOOK CONVERTED PAYOUT</span>' +
        (best ? '<span class="sd-compare-best-k">★ BEST PAYOUT · ' + esc(best.name) + '</span>' : '') + '</div>' +
      '<div class="sd-compare-grid">' + (res.books || []).map(function (b) {
        var pay = b.complete && b.payout > 0 ? '$' + b.payout.toFixed(2) : '—';
        var evTxt = b.evPct != null && isFinite(b.evPct)
          ? (b.evPct > 0.05 ? '+EV ' + (Math.round(b.evPct * 10) / 10) + '%' : (Math.round(b.evPct * 10) / 10) + '% EV') : '';
        return '<div class="sd-compare-tile' + (b.best ? ' is-best' : '') + (b.complete ? '' : ' off') + '">' +
          '<span class="sd-compare-book"><b>' + esc(b.name) + '</b>' +
            (b.best ? '<em>★ BEST PAYOUT</em>' : (b.estimated ? '<em class="est">EST</em>' : '')) + '</span>' +
          '<span class="sd-compare-pay">' + esc(pay) + '</span>' +
          '<span class="sd-compare-odds">' + esc(b.complete ? oddsLine(b.odds) : '—') + '</span>' +
          '<span class="sd-compare-sub">' + esc(b.complete
            ? (b.estimated ? 'includes est. close' : 'live quotes') + (evTxt ? ' · ' + evTxt : '')
            : 'no full quote') + '</span>' +
        '</div>';
      }).join('') + '</div>' +
      '<p class="sd-book-note">Stake ' + esc(stakeAmountText(res.stake)) + ' from your active slip. Prices are real where a feed quoted the exact line; EST marks a close estimate from real prices and typical hold, never a book quote. Caesars has no public live feed.</p>' +
    '</div>';
  }
  function importViewHTML() {
    var d = state.slipDrawer;
    var res = d.importResult;
    var html = '<div class="si-wrap">' +
      '<p class="si-intro">Paste a FanDuel, DraftKings, Caesars or Novig share link, or raw slip legs. The converter reads the text on this device, matches loaded feeds and compares Novig, DraftKings, FanDuel and Caesars.</p>' +
      '<textarea id="slipImportText" class="si-input" rows="4" placeholder="Jalen Brunson Over 24.5 PTS, Nikola Jokic 10+ REB, Chiefs -3.5" autocomplete="off" spellcheck="false" aria-label="Paste slip link or legs">' + esc(d.importText || '') + '</textarea>' +
      '<div class="si-actions">' +
        '<button class="btn sm primary" type="button" data-action="slip-import-convert"' + (d.importBusy ? ' disabled' : '') + '>' + (d.importBusy ? 'CONVERTING…' : '🔗 CONVERT SLIP') + '</button>' +
        ((d.importText || res) ? '<button class="btn sm" type="button" data-action="slip-import-clear">CLEAR</button>' : '') +
      '</div>';
    if (d.importError) html += '<div class="si-err">' + esc(d.importError) + '</div>';
    if (res) {
      if (res.loading) {
        html += '<div class="si-loading"><span></span><span></span><span></span><p>' + (res.loadingLink ? 'Reading the share link and matching legs…' : 'Matching legs against live feeds…') + '</p></div>';
      } else {
        var legs = res.legs || [];
        if (legs.length) {
          html += '<div class="si-sum"><span>' + res.matchedCount + ' of ' + legs.length + ' matched</span>' +
            '<span>' + (res.parsed && res.parsed.sourceBook ? 'from ' + bookOf(res.parsed.sourceBook).name.toUpperCase() : 'pasted text') + '</span></div>' +
            '<div class="si-legs">' + legs.map(function (row, idx) { return importLegRowHTML(row, idx); }).join('') + '</div>';
          if (res.matchedCount) {
            html += importSummaryHTML(res) +
              '<div class="si-actions si-merge-row">' +
                '<button class="btn sm primary" type="button" data-action="slip-import-merge">MERGE ' + res.matchedCount + ' LEG' + (res.matchedCount === 1 ? '' : 'S') + ' INTO SLIP</button>' +
                '<button class="btn sm" type="button" data-action="slip-import-tail">TAIL LEGS</button>' +
              '</div>';
          }
        } else {
          html += '<div class="si-empty">No legs matched yet. Paste at least one leg like “Jalen Brunson Over 24.5 PTS”.</div>';
        }
        if (res.warnings && res.warnings.length) {
          html += '<div class="si-warns"><div class="si-warns-k">NOTES</div>' + res.warnings.map(function (w) {
            return '<div class="si-warn">' + esc(w) + '</div>';
          }).join('') + '</div>';
        }
      }
    }
    return html + '</div>';
  }

  /* ==================================================================
     v137 · LIVE SWEAT MODE WITH FRANCHISE TEAM-COLORED PROGRESS BARS
     Tracks every active slip leg plus saved and tracked tickets against
     the live box score in DK.store.games. Bars use the club primary and
     secondary colors from TEAM_COLORS; game totals blend away to home.
     ================================================================== */
  var SWEAT_STAT_DEFS = {
    points: { abbr: 'PTS', labels: ['PTS', 'POINTS', 'PTS/G'] },
    rebounds: { abbr: 'REB', labels: ['REB', 'REBOUNDS', 'TREB', 'TOT REB'] },
    assists: { abbr: 'AST', labels: ['AST', 'ASSISTS'] },
    threes: { abbr: '3PM', labels: ['3PM', '3PTM', '3PT', '3P', 'THREES', '3PM-A', '3PT-A'] },
    steals: { abbr: 'STL', labels: ['STL', 'STLS', 'STEALS'] },
    blocks: { abbr: 'BLK', labels: ['BLK', 'BLKS', 'BLOCKS'] },
    turnovers: { abbr: 'TO', labels: ['TO', 'TOV', 'TURNOVERS'] },
    pra: { abbr: 'PRA', components: ['points', 'rebounds', 'assists'] },
    pr: { abbr: 'PR', components: ['points', 'rebounds'] },
    pa: { abbr: 'PA', components: ['points', 'assists'] },
    ra: { abbr: 'RA', components: ['rebounds', 'assists'] },
    steals_blocks: { abbr: 'STL+BLK', components: ['steals', 'blocks'] },
    passing_yards: { abbr: 'PYDS', labels: ['YDS', 'PASS YDS', 'PASSING YDS', 'PYDS', 'PASSING'], groups: ['passing'] },
    passing_tds: { abbr: 'PTD', labels: ['TD', 'PASS TD', 'PASSING TD', 'PTD', 'PASSING TD'], groups: ['passing'] },
    passing_attempts: { abbr: 'ATT', labels: ['ATT', 'PASS ATT', 'PASSING ATT', 'C/ATT'], groups: ['passing'], slash: 'second' },
    rushing_yards: { abbr: 'RYDS', labels: ['YDS', 'RUSH YDS', 'RUSHING YDS', 'RYDS', 'RUSHING'], groups: ['rushing'] },
    rushing_tds: { abbr: 'RTD', labels: ['TD', 'RUSH TD', 'RUSHING TD'], groups: ['rushing'] },
    receiving_yards: { abbr: 'RECYDS', labels: ['YDS', 'REC YDS', 'RECEIVING YDS', 'RECYDS', 'RECEIVING'], groups: ['receiving'] },
    receiving_tds: { abbr: 'RETD', labels: ['TD', 'REC TD', 'RECEIVING TD'], groups: ['receiving'] },
    receptions: { abbr: 'REC', labels: ['REC', 'RECEPTIONS'], groups: ['receiving'] },
    rushing_attempts: { abbr: 'CAR', labels: ['CAR', 'ATT', 'CARRIES'], groups: ['rushing'] },
    completions: { abbr: 'CMP', labels: ['C/ATT', 'CMP', 'COMP', 'COMPLETIONS'], groups: ['passing'] },
    interceptions: { abbr: 'INT', labels: ['INT', 'INTS'] },
    sacks: { abbr: 'SACK', labels: ['SACK', 'SACKS', 'SCK'] },
    tackles: { abbr: 'TKL', labels: ['TKL', 'TCKL', 'TACKLES', 'TOT'] },
    touchdowns: { abbr: 'TD', components: ['rushing_tds', 'receiving_tds'] },
    anytime_td: { abbr: 'TD', components: ['rushing_tds', 'receiving_tds'] },
    goals: { abbr: 'G', labels: ['G', 'GOALS'] },
    saves: { abbr: 'SV', labels: ['SV', 'SAVES'] },
    shots_on_goal: { abbr: 'SOG', labels: ['SOG', 'SHOTS ON GOAL'] },
    shots_on_target: { abbr: 'SOT', labels: ['SOT', 'SHOTS ON TARGET'] },
    strikeouts: { abbr: 'K', labels: ['K', 'SO', 'STRIKEOUTS'] },
    home_runs: { abbr: 'HR', labels: ['HR', 'HOME RUNS'] },
    total_bases: { abbr: 'TB', labels: ['TB', 'TOTAL BASES'] },
    hits: { abbr: 'H', labels: ['H', 'HITS'] },
    rbis: { abbr: 'RBI', labels: ['RBI', 'RBIS'] },
    stolen_bases: { abbr: 'SB', labels: ['SB', 'STOLEN BASES'] },
    runs: { abbr: 'R', labels: ['R', 'RUNS'] }
  };

  function sweatLineText(line) {
    if (line == null || line === '' || !isFinite(Number(line))) return '—';
    var n = Number(line);
    return Math.abs(n - Math.round(n)) < 0.001 ? String(Math.round(n)) : String(n);
  }
  function sweatTeamUnit(league) {
    if (league === 'nhl' || league === 'soccer') return 'G';
    if (league === 'mlb') return 'R';
    return 'PTS';
  }
  function sweatEventId(leg) {
    if (!leg) return '';
    var gid = leg.dkGame || leg.propGame || leg.xGame;
    if (!gid && (leg.kind === 'ml' || leg.kind === 'spread' || leg.kind === 'total')) {
      var eid = String(leg.key || '').split(':')[0];
      if (/^\d+$/.test(eid)) gid = eid;
    }
    return gid ? String(gid) : '';
  }
  function sweatEventFor(leg) {
    var id = sweatEventId(leg);
    if (!id) return null;
    return emFindEvent(id) || DK.findEvent(id) || null;
  }
  function sweatEntryList() {
    var out = [], seen = {};
    function push(src, leg, ticketId, ticketAt, stake) {
      if (!leg || !leg.key) return;
      var sig = [leg.key, leg.market || '', leg.odds == null ? '' : leg.odds, leg.line == null ? '' : leg.line, leg.side || ''].join('|');
      if (seen[sig]) return;
      seen[sig] = 1;
      out.push({ source: src, leg: leg, ticketId: ticketId || '', ticketAt: ticketAt || 0, stake: stake == null ? 0 : Number(stake) });
    }
    (state.slip.legs || []).forEach(function (l) { push('active', l, '', 0, state.slip.stake); });
    (state.trackedTickets || []).forEach(function (t) {
      (t.legs || []).forEach(function (l) { push('tracked', l, t.id, t.at, t.stake); });
    });
    (state.savedSlips || []).forEach(function (sp) {
      (sp.legs || []).forEach(function (l) { push('saved', l, sp.id, sp.at, sp.stake); });
    });
    return out;
  }
  function sweatEnsureGame(ev) {
    if (!ev || !ev.status || !DK.loadGame) return;
    var st = ev.status.state;
    if (st !== 'live' && st !== 'final') return;
    var req = state.slipDrawer.sweatReq || (state.slipDrawer.sweatReq = {});
    var g = DK.store.games[ev.id];
    var at = (DK.store.gameAt && DK.store.gameAt[ev.id]) || 0;
    if (st === 'live') {
      if (!g || Date.now() - at >= 2000) DK.loadGame(ev.league, ev.id).catch(function () {});
    } else if (!g && (!req[ev.id] || Date.now() - req[ev.id] > 15000)) {
      req[ev.id] = Date.now();
      DK.loadGame(ev.league, ev.id).catch(function () {});
    }
  }
  function sweatEnsureAll() {
    var seen = {};
    sweatEntryList().forEach(function (e) {
      if (!e.leg.dkGame && !e.leg.propGame && !e.leg.xGame &&
        e.leg.kind !== 'ml' && e.leg.kind !== 'spread' && e.leg.kind !== 'total') return;
      var ev = sweatEventFor(e.leg);
      if (!ev || seen[ev.id]) return;
      seen[ev.id] = 1;
      sweatEnsureGame(ev);
    });
  }
  function sweatClockText(g) {
    var st = (g && g.status) || {};
    if (st.state === 'final') return 'FINAL';
    if (st.state === 'up') return DK.clockLabel(st);
    var p = Number(st.period) || 1, lg = (g && g.league) || '';
    if (lg === 'nba' || lg === 'cbb') return p + 'Q' + (st.clock ? ' ' + st.clock : '');
    if (lg === 'nfl' || lg === 'cfb') return (p <= 4 ? p + 'Q' : 'OT') + (st.clock ? ' ' + st.clock : '');
    if (lg === 'nhl') return (p <= 3 ? p + 'P' : 'OT') + (st.clock ? ' ' + st.clock : '');
    if (lg === 'mlb') return 'INN ' + p + (st.clock ? ' ' + st.clock : '');
    if (lg === 'soccer') return String(st.clock || st.detail || 'LIVE');
    return String(st.detail || ('P' + p)) + (st.clock ? ' ' + st.clock : '');
  }
  function sweatElapsedFrac(g) {
    var st = (g && g.status) || {};
    if (st.state === 'final') return 1;
    if (st.state === 'up') return 0;
    var lg = (g && g.league) || '';
    var period = Math.max(1, Number(st.period) || 1);
    var m = String(st.clock || '').match(/^(\d+):(\d{1,2})/);
    if (lg === 'soccer') {
      if (m) return Math.max(0.04, Math.min(1, (Number(m[1]) + Number(m[2]) / 60) / 90));
      return Math.max(0.04, Math.min(1, period / 2));
    }
    if (lg === 'mlb') return Math.max(0.06, Math.min(1, (period - 1 + 0.5) / 9));
    var periods = (lg === 'nba' || lg === 'cbb' || lg === 'nfl' || lg === 'cfb') ? 4 : lg === 'nhl' ? 3 : 2;
    var len = (lg === 'nfl' || lg === 'cfb') ? 900 : 720;
    var within = 0;
    if (m) {
      var left = Number(m[1]) * 60 + Number(m[2]);
      within = Math.max(0, Math.min(1, left / len));
    }
    return Math.max(0.06, Math.min(1, (period - 1 + (1 - within)) / periods));
  }
  function sweatFindPlayerInBox(g, leg, wantName) {
    var pid = String(leg.importPlayerId || (leg.dkGame && leg.dkEntityType === 'athlete' ? leg.dkEntityId : '') || leg.playerId || '');
    var want = propPersonKey(wantName || '');
    var hit = null;
    (g.boxPlayers || []).forEach(function (team) {
      if (hit) return;
      (team.groups || []).forEach(function (grp) {
        if (hit) return;
        (grp.athletes || []).forEach(function (a) {
          if (hit) return;
          if (pid && String(a.id) === pid) { hit = { athlete: a, team: team }; return; }
          if (want && namesMatch(a.name, want)) hit = { athlete: a, team: team };
        });
      });
    });
    if (hit) return hit;
    if (want) {
      var last = want.split(' ').filter(Boolean).pop();
      if (last && last.length >= 3) {
        var cands = [], seen = {};
        (g.boxPlayers || []).forEach(function (team) {
          (team.groups || []).forEach(function (grp) {
            (grp.athletes || []).forEach(function (a) {
              if (a.dnp) return;
              var parts = propPersonKey(a.name).split(' ');
              if (parts.indexOf(last) < 0) return;
              var k = String(a.id || a.name);
              if (seen[k]) return;
              seen[k] = 1;
              cands.push({ athlete: a, team: team });
            });
          });
        });
        if (cands.length === 1) return cands[0];
      }
    }
    return null;
  }
  function sweatLabelHit(lab, want) {
    var a = String(lab || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    var b = String(want || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return !!a && !!b && a === b;
  }
  function sweatStatValue(p, idx, label, def) {
    var raw = p && p.stats ? p.stats[idx] : null;
    if (raw == null) return null;
    var s = String(raw).trim();
    if (!s || s === '-' || s === '—') return null;
    if (def && def.slash === 'second') {
      var parts = s.split('/');
      var sec = parts.length > 1 ? parts[1] : s;
      var sm = String(sec).match(/-?\d+(?:\.\d+)?/);
      return sm ? Number(sm[0]) : null;
    }
    var m = s.match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  }
  function sweatReadStat(groups, athlete, def) {
    var matches = [];
    (groups || []).forEach(function (grp) {
      var athletes = grp.athletes || [];
      var who = null;
      for (var i = 0; i < athletes.length; i++) {
        var a = athletes[i];
        if ((athlete.id && String(a.id) === String(athlete.id)) || (athlete.name && a.name === athlete.name)) { who = a; break; }
      }
      if (!who) return;
      var gname = String(grp.name || grp.label || '').toLowerCase();
      var gOk = !def.groups || def.groups.some(function (w) { return gname.indexOf(w) >= 0; });
      var labels = grp.labels || [];
      for (var li = 0; li < labels.length; li++) {
        var lab = String(labels[li] || '');
        var hit = def.labels.some(function (x) { return sweatLabelHit(lab, x); });
        if (!hit) continue;
        var val = sweatStatValue(who, li, lab, def);
        if (val != null && isFinite(val)) matches.push({ ok: gOk, value: val });
      }
    });
    var good = matches.filter(function (x) { return x.ok; });
    if (good.length) return good[0].value;
    return matches.length ? matches[0].value : null;
  }
  function sweatStatForAthlete(groups, athlete, def) {
    if (!def || !athlete) return null;
    if (def.components) {
      var total = 0, got = false;
      def.components.forEach(function (k) {
        var sub = sweatStatForAthlete(groups, athlete, SWEAT_STAT_DEFS[k]);
        if (sub != null) { total += sub; got = true; }
      });
      return got ? total : null;
    }
    if (!def.labels || !def.labels.length) return null;
    return sweatReadStat(groups, athlete, def);
  }
  function sweatLegEntityName(leg) {
    if (leg.xBook) return leg.xEntityName || leg.emSubject || propEntityFromMarket(leg.market) || '';
    if (leg.dkGame) {
      if (leg.dkEntityType === 'athlete' && leg.dkEntityId) {
        var nm = hubAthleteName(leg.dkGame, leg.dkEntityId);
        if (nm && !/^Athlete\s/.test(nm)) return nm;
      }
      if (leg.emSubject) return leg.emSubject;
      return propEntityFromMarket(leg.market) || '';
    }
    if (leg.propGame && leg.propId) {
      var p = (state.slipHub.names[leg.propGame] || {})[String(leg.propId)];
      if (p && p.name) return p.name;
    }
    return leg.emSubject || propEntityFromMarket(leg.market) || '';
  }
  function sweatLegStatKey(leg) {
    if (leg.statKey) return leg.statKey;
    if (leg.xBook) return leg.xCat === 'team' ? 'team_total' : (leg.xStat || xStatKeyFromType(leg.xType || leg.market || ''));
    if (leg.dkGame) return (leg.dkCat === 'team' || leg.dkEntityType === 'team') ? 'team_total' : xStatKeyFromType(leg.dkType || leg.dkGroupType || leg.market || '');
    if (leg.kind === 'prop') return xStatKeyFromType(leg.propType || leg.market || '');
    return '';
  }
  function sweatLegSide(leg) {
    if (leg.side === 'under' || leg.side === 'over') return leg.side;
    if (leg.xBook) {
      var xs = xSideKey(leg.xSelLabel || leg.xSel || '');
      if (xs === 'under' || xs === 'over') return xs;
    }
    if (leg.dkGame) {
      var ds = xSideKey(leg.dkSel || leg.dkLineText || '');
      if (ds === 'under' || ds === 'over') return ds;
    }
    if (leg.propSide === 'under') return 'under';
    return /\bunder\b/i.test(String(leg.market || '')) ? 'under' : 'over';
  }
  function sweatLegLine(leg) {
    if (leg.line != null && leg.line !== '' && isFinite(Number(leg.line))) return Number(leg.line);
    if (leg.xLine != null && isFinite(Number(leg.xLine))) return Number(leg.xLine);
    if (leg.dkLine != null && isFinite(Number(leg.dkLine))) return Number(leg.dkLine);
    if (leg.propLine != null && isFinite(Number(leg.propLine))) return Number(leg.propLine);
    var m = String(leg.market || '').match(/(?:Over|Under)\s+(-?\d+(?:\.\d+)?)/i);
    if (m) return Number(m[1]);
    m = String(leg.market || '').match(/([+-]\d+(?:\.\d+)?)/);
    return m ? Number(m[1]) : null;
  }
  function sweatTeamAbbrForLeg(leg, ev) {
    var cand = String(leg.importTeam || leg.team || '').toUpperCase();
    if (cand && (cand === ev.away.abbr || cand === ev.home.abbr)) return cand;
    if (leg.dkGame && leg.dkEntityType === 'team' && leg.dkEntityId) {
      var ab = hubTeamAbbr(ev, leg.dkEntityId);
      if (ab === ev.away.abbr || ab === ev.home.abbr) return ab;
    }
    var nm = leg.xEntityName || leg.emSubject || propEntityFromMarket(leg.market) || '';
    if (nm) {
      if (importTeamLike(ev.away, nm)) return ev.away.abbr;
      if (importTeamLike(ev.home, nm)) return ev.home.abbr;
    }
    return '';
  }
  function sweatColorsForTeam(league, abbr) {
    if (DK.teamColorsFor) return DK.teamColorsFor(league, abbr);
    var fallback = teamColorForAbbr(abbr, league) || '#00f0ff';
    return { primary: fallback, secondary: '#ffe600' };
  }
  function sweatModelFor(entry) {
    var leg = entry.leg;
    var ev = sweatEventFor(leg);
    var model = {
      entry: entry, leg: leg, ev: ev, eventId: ev ? String(ev.id) : sweatEventId(leg),
      source: entry.source, ticketId: entry.ticketId,
      title: leg.market || 'Selection', game: leg.game || (ev ? ev.away.abbr + ' @ ' + ev.home.abbr : ''),
      league: ev ? ev.league : (leg.importLeague || leg.xLeague || leg.dkLeague || ''),
      cash: false, frac: 0, barStyle: '', dual: false, primary: '#00f0ff', secondary: '#ffe600',
      clock: '', progressText: '', paceText: '', status: 'live', statusText: '',
      sourceLabel: entry.source === 'active' ? 'ACTIVE SLIP' : entry.source === 'tracked' ? 'TRACKED TICKET' : 'SAVED SLIP'
    };
    if (!ev) {
      model.status = 'unavailable';
      model.statusText = leg.dkFuture ? 'Futures settle after the season' : 'No live game attached to this leg yet';
      return model;
    }
    var colorsAway = sweatColorsForTeam(ev.league, ev.away.abbr);
    var colorsHome = sweatColorsForTeam(ev.league, ev.home.abbr);
    model.dualStyle = 'linear-gradient(90deg,' + colorsAway.primary + ' 0%,' + colorsAway.secondary + ' 35%,' + colorsHome.secondary + ' 65%,' + colorsHome.primary + ' 100%)';
    model.game = ev.away.abbr + ' @ ' + ev.home.abbr;
    model.clock = sweatClockText(ev);
    sweatEnsureGame(ev);
    if (ev.status && ev.status.state === 'up') {
      model.status = 'pregame';
      model.progressText = 'Starts ' + DK.clockLabel(ev.status);
      var tSp = sweatTeamAbbrForLeg(leg, ev);
      if (leg.kind === 'total') {
        model.dual = true;
        model.barStyle = model.dualStyle;
      } else {
        var cSp = sweatColorsForTeam(ev.league, tSp || ev.away.abbr);
        model.primary = cSp.primary; model.secondary = cSp.secondary;
        model.barStyle = 'linear-gradient(90deg,' + cSp.primary + ',' + cSp.secondary + ')';
      }
      return model;
    }
    var g = DK.store.games[ev.id] || null;
    if (!g) {
      model.status = 'loading';
      model.statusText = 'Loading live box score…';
      return model;
    }
    var gst = g.status || ev.status || {};
    var final = gst.state === 'final';
    model.clock = sweatClockText(g);
    var elapsed = sweatElapsedFrac(g);
    var scoreAway = Number((g.away && g.away.score != null) ? g.away.score : (ev.away.score != null ? ev.away.score : 0)) || 0;
    var scoreHome = Number((g.home && g.home.score != null) ? g.home.score : (ev.home.score != null ? ev.home.score : 0)) || 0;
    var league = g.league || ev.league;
    var isMain = leg.kind === 'ml' || leg.kind === 'spread' || leg.kind === 'total';

    if (isMain) {
      if (leg.kind === 'total') {
        var tline = sweatLegLine(leg), tside = leg.side === 'under' ? 'under' : 'over';
        var totalNow = scoreAway + scoreHome;
        model.dual = true;
        model.barStyle = model.dualStyle;
        model.status = final ? 'final' : 'live';
        model.progressText = totalNow + ' / ' + sweatLineText(tline) + ' ' + sweatTeamUnit(league) + ' total';
        model.frac = tline && tline > 0 ? Math.max(0, Math.min(1, totalNow / tline)) : 0;
        var tpace = !final && elapsed > 0 ? totalNow / elapsed : null;
        model.paceText = tpace != null && isFinite(tpace) ? 'Pace: ' + (Math.round(tpace * 10) / 10).toFixed(1) : '';
        model.cash = tline != null && (tside === 'under' ? (final && totalNow < tline) : (totalNow > tline));
        if (final && tline != null && tline > 0 && tside === 'over' && totalNow > tline) model.frac = 1;
        if (final && tline != null && tline > 0 && tside === 'under' && totalNow < tline) model.frac = 1;
        return model;
      }
      var teamAbbr = sweatTeamAbbrForLeg(leg, ev);
      if (!teamAbbr) {
        var partsKey = String(leg.key || '').split(':');
        var sidePart = partsKey[partsKey.length - 1];
        if (sidePart === 'away' || sidePart === 'home') teamAbbr = sidePart === 'away' ? ev.away.abbr : ev.home.abbr;
      }
      if (!teamAbbr) {
        model.status = 'unavailable';
        model.statusText = 'Could not match this team to the box score.';
        return model;
      }
      var isAway = teamAbbr === ev.away.abbr;
      var scoreTeam = isAway ? scoreAway : scoreHome;
      var scoreOpp = isAway ? scoreHome : scoreAway;
      var margin = scoreTeam - scoreOpp;
      var tcolors = sweatColorsForTeam(league, teamAbbr);
      model.primary = tcolors.primary; model.secondary = tcolors.secondary;
      model.barStyle = 'linear-gradient(90deg,' + tcolors.primary + ',' + tcolors.secondary + ')';
      model.status = final ? 'final' : 'live';
      if (leg.kind === 'spread') {
        var sline = sweatLegLine(leg);
        var coverScore = sline != null ? margin + sline : margin;
        model.progressText = teamAbbr + ' ' + scoreTeam + ' - ' + scoreOpp +
          (sline != null ? ' · line ' + oddsLine(sline) : '');
        model.frac = sline == null ? Math.max(0.04, Math.min(1, 0.5 + margin / 20))
          : Math.max(0.04, Math.min(1, 0.5 + coverScore / 14));
        if (final) model.frac = coverScore > 0 ? 1 : (coverScore === 0 ? 0.5 : 0.04);
        model.cash = final && sline != null && coverScore > 0;
        return model;
      }
      model.progressText = teamAbbr + ' ' + scoreTeam + ' - ' + scoreOpp;
      model.frac = final ? (margin > 0 ? 1 : 0.04) : Math.max(0.04, Math.min(1, 0.5 + margin / 20));
      model.cash = final && margin > 0;
      return model;
    }

    var statKey = sweatLegStatKey(leg);
    if (statKey === 'team_total') {
      var ttAbbr = sweatTeamAbbrForLeg(leg, ev);
      if (!ttAbbr) {
        model.status = 'unavailable';
        model.statusText = 'Could not match this team to the box score.';
        return model;
      }
      var ttIsAway = ttAbbr === ev.away.abbr;
      var ttScore = ttIsAway ? scoreAway : scoreHome;
      var ttLine = sweatLegLine(leg);
      var ttSide = sweatLegSide(leg);
      var ttColors = sweatColorsForTeam(league, ttAbbr);
      model.primary = ttColors.primary; model.secondary = ttColors.secondary;
      model.barStyle = 'linear-gradient(90deg,' + ttColors.primary + ',' + ttColors.secondary + ')';
      model.status = final ? 'final' : 'live';
      model.progressText = ttAbbr + ' ' + ttScore + ' / ' + sweatLineText(ttLine) + ' ' + sweatTeamUnit(league);
      model.frac = ttLine && ttLine > 0 ? Math.max(0, Math.min(1, ttScore / ttLine)) : 0;
      var ttPace = !final && elapsed > 0 ? ttScore / elapsed : null;
      model.paceText = ttPace != null && isFinite(ttPace) ? 'Pace: ' + (Math.round(ttPace * 10) / 10).toFixed(1) : '';
      model.cash = ttLine != null && (ttSide === 'under' ? (final && ttScore < ttLine) : (ttScore > ttLine));
      return model;
    }

    var wantName = sweatLegEntityName(leg);
    var found = sweatFindPlayerInBox(g, leg, wantName);
    if (!found) {
      model.status = 'waiting';
      model.statusText = final ? 'Player did not appear in this box score.' : 'Waiting for this player in the live box score…';
      return model;
    }
    var teamAbbrP = (found.team.team && found.team.team.abbr) || '';
    var pColors = sweatColorsForTeam(league, teamAbbrP || ev.away.abbr);
    model.primary = pColors.primary; model.secondary = pColors.secondary;
    model.barStyle = 'linear-gradient(90deg,' + pColors.primary + ',' + pColors.secondary + ')';
    var def = SWEAT_STAT_DEFS[statKey];
    if (!def) {
      var ab = String(leg.statAbbr || statKey || '').toUpperCase();
      def = ab ? { abbr: ab, labels: [ab] } : null;
    }
    var current = sweatStatForAthlete(found.team.groups || [], found.athlete, def);
    if (current == null) current = sweatStatForAthlete((g.boxPlayers || []).reduce(function (acc, t) { return acc.concat(t.groups || []); }, []), found.athlete, def);
    if (current == null) {
      if (final || found.athlete.dnp) current = 0;
      else {
        model.status = 'waiting';
        model.statusText = 'Waiting for this stat in the live box score…';
        return model;
      }
    }
    var uLine = sweatLegLine(leg);
    var uSide = sweatLegSide(leg);
    var milestone = !!(leg.milestone || leg.importMilestone || leg.dkCat === 'milestones' || leg.dkFmt === 'milestone' || leg.xCat === 'milestones' || leg.xFmt === 'milestone');
    var unit = (def && def.abbr) || leg.statAbbr || 'STAT';
    model.status = final ? 'final' : 'live';
    model.progressText = current + ' / ' + sweatLineText(uLine) + (milestone ? '+' : '') + ' ' + unit;
    model.frac = uLine && uLine > 0 ? Math.max(0, Math.min(1, current / uLine)) : (milestone ? 1 : 0);
    var uPace = !final && elapsed > 0 ? current / elapsed : null;
    model.paceText = uPace != null && isFinite(uPace) ? 'Pace: ' + (Math.round(uPace * 10) / 10).toFixed(1) : '';
    if (uLine != null) {
      if (uSide === 'under') model.cash = final && current < uLine;
      else model.cash = milestone ? current >= uLine : current > uLine;
    }
    if (model.cash && model.frac < 1) model.frac = 1;
    return model;
  }
  function sweatModels(entries) {
    return (entries || []).map(sweatModelFor);
  }
  function sweatCardHTML(m) {
    var barBg = m.dual ? m.dualStyle : (m.barStyle || 'linear-gradient(90deg,' + m.primary + ',' + m.secondary + ')');
    var html = '<div class="sw-card' + (m.cash ? ' sw-card-cashed' : '') + '">' +
      '<div class="sw-head"><div class="sw-title">' + esc(m.title) + '</div><div class="sw-badges">' +
        '<span class="sw-src">' + esc(m.sourceLabel) + '</span>' +
        (m.cash ? '<span class="sw-cashed">CASHED</span>' : '') +
      '</div></div>' +
      '<div class="sw-sub">' + esc(m.game) + (m.clock ? ' · <span class="sw-clock">' + esc(m.clock) + '</span>' : '') + '</div>';
    if (m.progressText) {
      html += '<div class="sw-prog-row"><span class="sw-prog">' + esc(m.progressText) + '</span>' +
        (m.paceText ? '<span class="sw-pace">' + esc(m.paceText) + '</span>' : '') + '</div>';
    }
    html += '<div class="sw-bar"><i style="width:' + Math.round(Math.max(0, Math.min(1, m.frac)) * 100) + '%;background:' + esc(barBg) + '"></i></div>';
    if (m.statusText) html += '<div class="sw-note">' + esc(m.statusText) + '</div>';
    if (m.source === 'tracked' && m.ticketId) {
      html += '<button class="sw-remove" type="button" data-action="slip-track-remove" data-id="' + esc(m.ticketId) + '" aria-label="Stop tracking this ticket">✕</button>';
    }
    return html + '</div>';
  }
  function freshStoredAt() {
    return Number(DK.store.boardAt) || 0;
  }
  function liveFreshStamp(ev) {
    var id = ev && ev.id != null ? String(ev.id) : '';
    var at = id && DK.store.gameAt && DK.store.gameAt[id] ? Number(DK.store.gameAt[id]) : 0;
    if (!at && ev && ev.fetchedAt) at = Number(ev.fetchedAt) || 0;
    if (!at) at = freshStoredAt();
    return at;
  }
  function freshPillHTML(ts, cls) {
    var at = Number(ts) || 0;
    return '<span class="fresh-pill' + (cls ? ' ' + cls : '') + '" data-fresh-at="' + at + '" title="Last live feed update">' +
      '<i aria-hidden="true"></i>' + (at ? 'Updated <b>' + esc(DK.relative(at)) + '</b>' : '<b>Waiting for feed</b>') + '</span>';
  }
  function updateFreshPills(root) {
    var nodes = (root || document).querySelectorAll('.fresh-pill[data-fresh-at]');
    Array.prototype.forEach.call(nodes, function (node) {
      var at = Number(node.getAttribute('data-fresh-at')) || 0;
      var b = node.querySelector('b');
      if (b) b.textContent = at ? DK.relative(at) : 'Waiting for feed';
    });
  }
  function sweatViewHTML() {
    var all = sweatEntryList();
    var focus = String(state.slipDrawer.sweatFocus || '');
    var entries = focus ? all.filter(function (e) { return sweatEventId(e.leg) === focus; }) : all;
    var models = sweatModels(entries);
    var focusEv = focus ? (emFindEvent(focus) || DK.findEvent(focus)) : null;
    var sweatFreshAt = 0;
    entries.forEach(function (e) {
      var eid = sweatEventId(e.leg);
      var gat = eid && DK.store.gameAt && DK.store.gameAt[eid] ? Number(DK.store.gameAt[eid]) : 0;
      if (gat > sweatFreshAt) sweatFreshAt = gat;
    });
    if (!sweatFreshAt) sweatFreshAt = freshStoredAt();
    var html = '<div class="sw-wrap">' +
      '<div class="sw-top">' +
        '<div class="sw-top-row"><div class="sw-top-k">🔥 LIVE SWEAT</div>' + freshPillHTML(sweatFreshAt, 'sw-fresh') + '</div>' +
        '<p class="sw-intro">Tracking ' + all.length + ' leg' + (all.length === 1 ? '' : 's') + ' across active, saved and tracked tickets. Bars use each club\'s primary and secondary colors; game totals blend away to home.</p>' +
        (state.slip.legs.length ? '<button class="btn sm primary sw-track-btn" type="button" data-action="slip-track-active">TRACK ACTIVE TICKET</button>' : '') +
      '</div>';
    if (focus) {
      html += '<div class="sw-focus"><span>GAME · ' + esc(focusEv ? (focusEv.away.abbr + ' @ ' + focusEv.home.abbr) : focus) + '</span>' +
        '<button class="btn sm" type="button" data-action="slip-sweat-all">ALL GAMES</button></div>';
    }
    if (!models.length) {
      html += '<div class="sw-empty">' + (focus
        ? 'No tracked legs for this game yet.'
        : 'No tracked legs yet. Add a leg to your slip, or track your active ticket, and its live progress will appear here.') + '</div>';
    } else {
      html += '<div class="sw-list">' + models.map(sweatCardHTML).join('') + '</div>';
    }
    html += '<p class="sw-foot-note">Live stats refresh from the box score feed while games are in progress. CASHED marks a cleared threshold; pushes and under legs settle at final. DegenKings takes no wagers.</p>' +
      '</div>';
    return html;
  }
  function sweatGameStripHTML(ev) {
    if (!ev || !ev.status || ev.status.state !== 'live') return '';
    var entries = sweatEntryList().filter(function (e) { return sweatEventId(e.leg) === String(ev.id); });
    var models = sweatModels(entries);
    var n = models.length;
    var items = models.slice(0, 3).map(function (m) {
      var barBg = m.dual ? m.dualStyle : (m.barStyle || 'linear-gradient(90deg,' + m.primary + ',' + m.secondary + ')');
      return '<div class="gc-sw-item' + (m.cash ? ' cash' : '') + '">' +
        '<div class="gc-sw-top"><span class="gc-sw-name">' + esc(m.title) + '</span>' + (m.cash ? '<em>CASHED</em>' : '') + '</div>' +
        '<div class="gc-sw-prog"><span>' + esc(m.progressText || m.statusText || '') + '</span>' + (m.paceText ? '<em>' + esc(m.paceText) + '</em>' : '') + '</div>' +
        '<div class="gc-sw-bar"><i style="width:' + Math.round(Math.max(0, Math.min(1, m.frac)) * 100) + '%;background:' + esc(barBg) + '"></i></div>' +
      '</div>';
    }).join('');
    return '<div class="gc-sweat">' +
      (items ? '<div class="gc-sweat-head"><span>🔥 LIVE SWEAT</span><span>' + (n > 3 ? '3 of ' + n + ' legs' : n + (n === 1 ? ' leg' : ' legs')) + '</span></div>' +
        '<div class="gc-sweat-list">' + items + '</div>' : '') +
      '<button class="btn sm gc-sweat-btn" type="button" data-action="open-live-sweat" data-game="' + esc(ev.id) + '">🔥 LIVE SWEAT' + (n ? ' · ' + n : '') + '</button>' +
    '</div>';
  }

  function slipDrawerHTML() {
    var legs = state.slip.legs;
    var stake = state.slip.stake == null ? 100 : Number(state.slip.stake);
    var bk = bookOf(state.book);
    var view = state.slipDrawer.view === 'import' || state.slipDrawer.view === 'sweat' ? state.slipDrawer.view : 'slip';
    var head = '<div class="sd-head">' +
      '<button class="sd-btn" type="button" data-action="slip-drawer-min" aria-label="Slide bet slip away">›</button>' +
      '<div class="sd-title"><div class="sd-k">BET SLIP</div>' +
        '<div class="sd-t">' + legs.length + (legs.length === 1 ? ' leg' : ' legs') + '</div>' +
        '<div class="sd-sub">' + esc(bk.name) + (state.book === 'dk' ? ' · live prices' : (state.book === 'fd' ? ' · live + est' : ' · DK legs live')) + '</div></div>' +
      '<button class="sd-btn sd-tool' + (view === 'import' ? ' on' : '') + '" type="button" data-action="slip-drawer-view" data-v="import" aria-label="Import or Convert Slip" title="Import / Convert Slip">🔗</button>' +
      '<button class="sd-btn sd-tool' + (view === 'sweat' ? ' on' : '') + '" type="button" data-action="slip-drawer-view" data-v="sweat" aria-label="Live Sweat" title="Live Sweat">🔥</button>' +
      '<button class="sd-btn sd-x" type="button" data-action="slip-drawer-x" aria-label="Clear bet slip">✕</button>' +
    '</div>';
    var tabbar = '<div class="sd-tabs" role="tablist" aria-label="Bet slip views">' +
      '<button class="sd-tab' + (view === 'slip' ? ' active' : '') + '" type="button" role="tab" aria-selected="' + (view === 'slip' ? 'true' : 'false') + '" data-action="slip-drawer-view" data-v="slip">BET SLIP' + (legs.length ? ' <b>' + legs.length + '</b>' : '') + '</button>' +
      '<button class="sd-tab' + (view === 'import' ? ' active' : '') + '" type="button" role="tab" aria-selected="' + (view === 'import' ? 'true' : 'false') + '" data-action="slip-drawer-view" data-v="import">🔗 IMPORT</button>' +
      '<button class="sd-tab' + (view === 'sweat' ? ' active' : '') + '" type="button" role="tab" aria-selected="' + (view === 'sweat' ? 'true' : 'false') + '" data-action="slip-drawer-view" data-v="sweat">🔥 SWEAT</button>' +
    '</div>';
    if (view === 'import') {
      return head + '<div class="sd-body" id="slipDrawerBody">' + tabbar + importViewHTML() + '</div>';
    }
    if (view === 'sweat') {
      return head + '<div class="sd-body" id="slipDrawerBody">' + tabbar + sweatViewHTML() + '</div>';
    }
    if (!legs.length) {
      return head + '<div class="sd-body" id="slipDrawerBody">' + tabbar + '<div class="sd-empty">' +
          '<div class="sd-empty-k">NO PICKS YET</div>' +
          '<p>Tap any odds to add a leg. Your picks stay here while you move around the app.</p>' +
          '<button class="btn sm" type="button" data-action="slip-goto-hub">OPEN SLIP HUB</button>' +
          (state.savedSlips.length ? '<div style="margin-top:8px"><button class="btn wide" type="button" data-action="open-saved-slips">SAVED SLIPS (' + state.savedSlips.length + ')</button></div>' : '') +
        '</div></div>';
    }
    var livePriced = 0, priced = 0, dec = 1, hasEst = false;
    var imps = legs.map(function (l) {
      var now = slipDrawerLegLive(l);
      var px = (now && now.price != null) ? Number(now.price) : Number(l.odds);
      var prob = oddsToProb(px);
      return (prob != null && isFinite(prob)) ? prob : null;
    });
    var minImp = null;
    imps.forEach(function (p) { if (p != null && (minImp == null || p < minImp)) minImp = p; });
    var rows = legs.map(function (l, li) {
      var now = slipDrawerLegLive(l);
      var isLive = !!(now && now.price != null);
      var price = isLive ? Number(now.price) : l.odds;
      if (isLive) livePriced++;
      if (price != null) { priced++; dec *= toDecimal(price); }
      if (l.estimated) hasEst = true;
      var postedDec = l.odds != null ? toDecimal(l.odds) : null;
      var nowDec = isLive ? toDecimal(now.price) : null;
      var up = nowDec != null && postedDec != null && nowDec > postedDec;
      var down = nowDec != null && postedDec != null && nowDec < postedDec;
      var kind = slipLegKind(l);
      var kindCls = kind === 'x' ? 'xprop' : kind;
      var src = slipLegSource(l);
      var lineNote = '';
      if (now && now.lineMoved && (now.lineText || now.line != null)) {
        lineNote = l.kind === 'spread' ? ' · line now ' + esc(oddsLine(now.line)) : ' · line now ' + esc(String(now.lineText != null && now.lineText !== '' ? now.lineText : now.line));
      }
      var isWeak = false;
      if (imps[li] != null) {
        var approx = Number(price);
        isWeak = (isFinite(approx) && approx >= 100) || (legs.length > 1 && imps[li] === minImp && minImp < 0.55);
      }
      var safer = (isWeak && l.safer) ? l.safer : null;
      var saferLabel = 'Safer Line';
      if (safer) {
        var sln = safer.line != null ? safer.line : (safer.xLine != null ? safer.xLine : null);
        var spreadSafer = l.kind === 'spread' || l.marketType === 'Spread';
        var smk = String(safer.market || '');
        var sm = smk.match(/^([A-Z0-9.]+)\s+([+-]?\d+(?:\.\d+)?)/);
        if (spreadSafer && sm) saferLabel += ' · ' + sm[1] + ' ' + sm[2];
        else if (spreadSafer && sln != null && isFinite(Number(sln))) saferLabel += ' · ' + oddsLine(Number(sln));
        else if (sln != null && isFinite(Number(sln))) saferLabel += ' · ' + emFmtLine(Number(sln));
      }
      return '<div class="sd-leg sd-leg-' + kindCls + (isWeak ? ' sd-leg-weak' : '') + '">' +
        '<div class="sd-leg-main">' +
          '<div class="sd-leg-game">' + esc(l.game || 'Selection') + '</div>' +
          '<div class="sd-leg-mk">' + esc(l.market || '') + '</div>' +
          '<div class="sd-leg-src">' + esc(src) + (isLive ? ' · LIVE' : ' · POSTED') + lineNote +
            (isWeak ? ' <span class="sd-weak-tag">WEAK LINK</span>' : '') + '</div>' +
          (safer ? '<button class="sd-safer-btn" type="button" data-action="slip-safer-line" data-key="' + esc(l.key) + '">' + esc(saferLabel) + '</button>' : '') +
        '</div>' +
        '<div class="sd-leg-px">' +
          (isLive
            ? ((Number(now.price) !== Number(l.odds)) ? '<span class="sd-was">' + esc(oddsLine(l.odds)) + '</span>' : '') +
              '<span class="sd-now' + (up ? ' up' : down ? ' down' : '') + '">' + esc(oddsLine(now.price)) + '</span>'
            : '<span class="sd-now">' + esc(oddsLine(l.odds)) + '</span>' +
              '<span class="sd-was" style="text-decoration:none">' + (l.estimated ? 'est.' : 'posted') + '</span>') +
        '</div>' +
        '<button class="sd-leg-x" type="button" data-action="slip-remove" data-key="' + esc(l.key) + '" aria-label="Remove leg">✕</button>' +
      '</div>';
    }).join('');
    var complete = priced === legs.length && legs.length > 0;
    var bookTotals = slipBookTotals();
    var selTotal = null;
    bookTotals.forEach(function (t) { if (t.id === state.book) selTotal = t; });
    var selBookDec = (selTotal && selTotal.complete && selTotal.dec) ? selTotal.dec : null;
    var summaryDec = selBookDec != null ? selBookDec : (complete ? dec : null);
    var summaryComplete = summaryDec != null;
    var summaryEst = selBookDec != null ? !!selTotal.estimated : hasEst;
    var summaryOdds = selBookDec != null ? selTotal.odds : (complete ? toAmerican(dec) : null);
    var pays = summaryComplete && stake > 0 ? stake * summaryDec : 0;
    var body = slipConflictHTML() + '<div class="sd-list">' + rows + '</div>' +
      (livePriced < legs.length
        ? '<p class="sd-note">' + (legs.length - livePriced) + ' leg' + (legs.length - livePriced === 1 ? ' shows' : 's show') +
          ' the posted price: no live price is loaded for ' + (legs.length - livePriced === 1 ? 'it' : 'them') + ' right now.</p>'
        : '') +
      stakeChoicesHTML({ stake: stake, custom: state.slip.customStake, customText: state.slip.customText, action: 'slip-stake', target: 'slip', inputId: 'slipStakeInput', rowClass: 'sd-stakes', alwaysCustom: true }) +
      '<div class="sd-sum">' +
        '<div><span class="xfer-k">' + (summaryEst ? 'EST. TOTAL ODDS' : 'TOTAL ODDS') + (selBookDec != null ? ' · ' + esc(selTotal.short) : '') + '</span><b style="color:var(--gold)">' +
          (summaryComplete ? esc(oddsLine(summaryOdds)) : '—') + '</b></div>' +
        '<div><span class="xfer-k">' + (stake > 0 ? stakeAmountText(stake) + ' pays' : 'Enter stake') + '</span><b style="color:var(--green)">' +
          (summaryComplete && stake > 0 ? '$' + pays.toFixed(2) : '—') + '</b></div>' +
      '</div>' +
      slipPayoutComparatorHTML() +
      slipBookOddsHTML() +
      (summaryEst ? '<p class="sd-note">Model prop lines and assumed -110 odds are estimates, not sportsbook offers.</p>' : '');
    var foot = '<div class="sd-save-row">' +
        '<button class="btn sm" type="button" data-action="slip-save-later">SAVE FOR LATER</button>' +
        (state.savedSlips.length ? '<button class="btn sm" type="button" data-action="open-saved-slips">SAVED SLIPS (' + state.savedSlips.length + ')</button>' : '') +
        '<button class="btn sm sd-clear-link" type="button" data-action="slip-clear-open">CLEAR</button>' +
      '</div>' +
      '<button class="btn wide primary" type="button" data-action="slip-tail">TAIL ON ' + esc(bk.short) + '</button>' +
      '<p class="sd-foot-note">Legs are copied and your book opens. DegenKings takes no wagers.</p>';
    return head + '<div class="sd-body" id="slipDrawerBody">' + tabbar + body + '</div>' +
      '<div class="sd-foot">' + foot + '</div>';
  }

  /* Saved slips: each one keeps a copy of every leg, its posted price and the
     stake. They stay on this device so the reader can load, tail or remove
     them later, including after the active slip is cleared. */
  function savedSlipSignature(legs, stake) {
    return String(stake == null ? 100 : stake) + '|' + (legs || []).map(function (l) {
      return String(l.key || '') + ':' + String(l.odds == null ? '' : l.odds);
    }).join(',');
  }
  function legEventId(l) {
    if (!l) return '';
    if (l.dkGame) return String(l.dkGame);
    if (l.propGame) return String(l.propGame);
    var eid = String(l.key || '').split(':')[0];
    return /^\d+$/.test(eid) ? eid : '';
  }
  function savedSlipEventIds(sp) {
    var ids = [], seen = {};
    ((sp && sp.legs) || []).forEach(function (l) {
      var id = legEventId(l);
      if (id && !seen[id]) { seen[id] = 1; ids.push(id); }
    });
    return ids;
  }
  /* A saved slip is done when every game on it is live or final. If a game
     has left the board, its saved start time is the fallback. A futures-only
     slip has no game and stays until the reader removes it. */
  function savedSlipStarted(sp) {
    var ids = savedSlipEventIds(sp);
    if (!ids.length) return false;
    return ids.every(function (id) {
      var ev = DK.findEvent(id);
      if (ev) return !!(ev.status && (ev.status.state === 'live' || ev.status.state === 'final'));
      var start = null;
      (sp.legs || []).forEach(function (l) {
        if (legEventId(l) !== id || !l.eventStart) return;
        var t = new Date(l.eventStart).getTime();
        if (isFinite(t)) start = t;
      });
      return start != null && Date.now() >= start;
    });
  }
  function stampLegStarts(legs) {
    (legs || []).forEach(function (l) {
      var id = legEventId(l);
      var ev = id ? DK.findEvent(id) : null;
      if (ev && ev.status && ev.status.start) l.eventStart = ev.status.start;
    });
    return legs;
  }
  function pruneSavedSlips() {
    if (!state.savedSlips.length || !DK.store.boardAt) return;
    var keep = [], removed = 0;
    state.savedSlips.forEach(function (sp) {
      if (savedSlipStarted(sp)) removed++;
      else keep.push(sp);
    });
    if (!removed) return;
    if (!persistSavedSlips(keep)) return;
    state.savedSlips = keep;
    if (state.sheet && state.sheet.type === 'saved-slips') {
      state.sheet.loadId = null;
      state.sheet.removeId = null;
      renderSavedSlipsSheet(true);
    }
    renderSlipDrawer();
    toast(removed === 1 ? 'Saved slip removed · game is live' : removed + ' saved slips removed · games are live');
  }
  function findSavedSlip(id) {
    var hit = null;
    state.savedSlips.forEach(function (sp) { if (String(sp.id) === String(id)) hit = sp; });
    return hit;
  }
  function savedSlipWhen(at) {
    if (!at) return '';
    var d = new Date(Number(at));
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' · ' +
      d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function savedSlipLegsHTML(sp) {
    return '<div class="saved-legs">' + sp.legs.map(function (l) {
      var kind = slipLegKind(l);
      return '<div class="saved-leg saved-leg-' + kind + '"><div><div class="saved-leg-game">' + esc(l.game || 'Selection') + '</div>' +
        '<div class="saved-leg-mk">' + esc(l.market || '') + '</div></div>' +
        '<div class="saved-leg-px">' + esc(oddsLine(l.odds)) + '<span class="saved-leg-src">' + esc(slipLegSource(l)) + '</span></div></div>';
    }).join('') + '</div>';
  }
  function saveSlipForLater() {
    var legs = state.slip.legs;
    if (!legs.length) { toast('Add a leg first'); return; }
    var stake = savedSlipStake(state.slip);
    var sig = savedSlipSignature(legs, stake);
    for (var i = 0; i < state.savedSlips.length; i++) {
      if (savedSlipSignature(state.savedSlips[i].legs, savedSlipStake(state.savedSlips[i])) === sig) {
        toast('This slip is already saved');
        return;
      }
    }
    var sp = {
      id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      at: Date.now(),
      stake: stake,
      legs: stampLegStarts(copyLegs(legs))
    };
    if (savedSlipStarted(sp)) { toast('This game has started. Saved slips are for upcoming games.'); return; }
    var next = [sp].concat(state.savedSlips).slice(0, SAVED_SLIPS_MAX);
    if (!persistSavedSlips(next)) { toast('Could not save the slip. Device storage is full.'); return; }
    state.savedSlips = next;
    softRender();
    toast('Saved for later · ' + legs.length + (legs.length === 1 ? ' leg' : ' legs'));
  }
  function loadSavedSlip(sp) {
    if (!sp || !sp.legs || !sp.legs.length) { toast('That saved slip is empty'); return; }
    var copy = copyLegs(sp.legs);
    state.slip.legs = copy;
    state.slip.stake = savedSlipStake(sp);
    state.slip.customStake = SLIP_STAKES.indexOf(Number(state.slip.stake)) === -1;
    state.slip.customText = state.slip.customStake ? String(state.slip.stake) : '';
    state.slipDrawer.clearOpen = false;
    persistSlip();
    if (state.sheet && state.sheet.type === 'saved-slips') closeSheet();
    openSlipDrawer();
    hubTick();
    render();
    refreshAddSheets();
    toast('Saved slip loaded · ' + copy.length + (copy.length === 1 ? ' leg' : ' legs'));
  }
  function openSavedSlips() {
    if (watchedGameId) { DK.unwatchGame(watchedGameId); watchedGameId = null; }
    stopTailPoll();
    stopDkPoll();
    state.sheet = { type: 'saved-slips', loadId: null, removeId: null };
    sheetEl.__sig = null;
    renderSavedSlipsSheet(false);
  }
  function renderSavedSlipsSheet(keepScroll) {
    var s = state.sheet;
    if (!s || s.type !== 'saved-slips') return;
    var bodyEl = sheetEl.querySelector('.sheet-body');
    var y = keepScroll && bodyEl ? bodyEl.scrollTop : 0;
    var list = state.savedSlips || [];
    var body = '<div class="saved-sheet">' +
      '<p class="hub-note" style="margin:0 0 8px">Saved slips stay on this device and keep every leg, its price and its stake. A saved slip is removed when every game on it is live or final. Futures-only slips stay until you remove them. Load one to put the legs back in the bet slip, or tail it to your book. DegenKings takes no wagers.</p>';
    if (!list.length) {
      body += '<div class="empty" style="padding:18px">No saved slips yet. Build a slip, then tap SAVE FOR LATER.</div>';
    } else {
      body += '<div class="saved-list">' + list.map(function (sp) {
        var stake = savedSlipStake(sp);
        var dec = combinedDecimal(sp.legs);
        var est = sp.legs.some(function (l) { return l.estimated; });
        var total = dec > 1 ? oddsLine(toAmerican(dec)) : '—';
        var when = savedSlipWhen(sp.at);
        var meta = (when ? 'Saved ' + esc(when) + ' · ' : '') + '$' + esc(String(stake)) +
          ' · <b class="saved-odds">' + (est ? 'EST. TOTAL ODDS ' : 'TOTAL ODDS ') + esc(total) + '</b>';
        var html = '<div class="saved-slip">' +
          '<div class="saved-top"><div><div class="saved-title">' + sp.legs.length + '-leg slip</div>' +
            '<div class="saved-meta">' + meta + '</div></div><span class="badge b-gold saved-badge">SAVED</span></div>' +
          savedSlipLegsHTML(sp);
        if (String(s.removeId) === String(sp.id)) {
          html += '<div class="saved-confirm"><div class="saved-confirm-t">Remove this saved slip? Its legs and stake will be deleted from this device. This cannot be undone.</div>' +
            '<div class="saved-confirm-btns"><button class="btn sm" type="button" data-action="saved-slip-remove-no">CANCEL</button>' +
            '<button class="btn sm primary" type="button" data-action="saved-slip-remove-yes" data-id="' + esc(sp.id) + '">REMOVE SLIP</button></div></div>';
        } else if (String(s.loadId) === String(sp.id)) {
          html += '<div class="saved-confirm"><div class="saved-confirm-t">Replace your current ' + state.slip.legs.length +
            '-leg slip with this saved slip? Your current legs will be removed.</div>' +
            '<div class="saved-confirm-btns"><button class="btn sm" type="button" data-action="saved-slip-load-no">KEEP CURRENT</button>' +
            '<button class="btn sm primary" type="button" data-action="saved-slip-load-yes" data-id="' + esc(sp.id) + '">LOAD SAVED SLIP</button></div></div>';
        } else {
          html += '<div class="saved-acts">' +
            '<button class="btn sm primary" type="button" data-action="saved-slip-load" data-id="' + esc(sp.id) + '">LOAD TO SLIP</button>' +
            '<button class="btn sm" type="button" data-action="saved-slip-tail" data-id="' + esc(sp.id) + '">TAIL</button>' +
            '<button class="btn sm danger" type="button" data-action="saved-slip-remove" data-id="' + esc(sp.id) + '">REMOVE</button></div>';
        }
        return html + '</div>';
      }).join('') + '</div>';
    }
    body += '</div>';
    var html = shell('Saved slips', list.length + (list.length === 1 ? ' slip' : ' slips') + ' on this device', body);
    sheetTransitionHistory(s);
    state.sheetActive = s;
    if (sheetEl.__sig !== html) {
      sheetEl.__sig = html;
      sheetEl.innerHTML = html;
    }
    sheetRoot.classList.add('open');
    sheetRoot.setAttribute('aria-hidden', 'false');
    sheetRoot.setAttribute('data-sheet', s.type);
    var nb = sheetEl.querySelector('.sheet-body');
    if (nb) nb.scrollTop = keepScroll ? y : 0;
  }

  function renderSlipDrawer() {
    var root = document.getElementById('slipDrawerRoot');
    var el = document.getElementById('slipDrawer');
    if (!root || !el) return;
    var open = !!state.slipDrawer.open;
    var legs = state.slip.legs;
    ensureBookOdds();
    sweatEnsureAll();
    var html = slipDrawerHTML();
    /* Keep the drawer scroll where the reader left it while prices tick. */
    var bodyEl = document.getElementById('slipDrawerBody');
    var y = bodyEl ? bodyEl.scrollTop : 0;
    if (html !== slipDrawerSig) {
      slipDrawerSig = html;
      morphHtml(el, html);
      if (y) {
        var nb = document.getElementById('slipDrawerBody');
        if (nb) nb.scrollTop = y;
      }
    }
    root.classList.toggle('open', open);
    root.setAttribute('aria-hidden', open ? 'false' : 'true');
    renderClearModal();
    var rail = document.getElementById('slipRail');
    if (rail) {
      var hasLegs = legs.length > 0;
      rail.classList.toggle('has-legs', hasLegs);
      rail.setAttribute('aria-label', 'Open bet slip, ' + legs.length + (legs.length === 1 ? ' leg' : ' legs'));
      if (slipRailPrevCount !== null && legs.length > slipRailPrevCount && hasLegs) {
        pulseSlipRail(rail);
        /* The open drawer can cover the rail, so replay the pulse when the
           reader closes it again. */
        slipRailRepulse = open;
      } else if (!open && slipRailRepulse && hasLegs) {
        pulseSlipRail(rail);
        slipRailRepulse = false;
      }
      if (slipRailPrevCount !== null && legs.length < slipRailPrevCount) slipRailRepulse = false;
      slipRailPrevCount = legs.length;
    }
    var railCount = document.getElementById('slipRailCount');
    var railOdds = document.getElementById('slipRailOdds');
    if (railCount) railCount.textContent = String(legs.length);
    if (railOdds) {
      var dec = 1, n = 0;
      legs.forEach(function (l) {
        var now = slipDrawerLegLive(l);
        var p = now && now.price != null ? now.price : l.odds;
        if (p != null) { n++; dec *= toDecimal(p); }
      });
      var railText = legs.length && n === legs.length ? oddsLine(toAmerican(dec)) : (legs.length ? 'OPEN' : '—');
      if (legs.length) {
        var railTotals = slipBookTotals();
        var railSel = null;
        railTotals.forEach(function (t) { if (t.id === state.book) railSel = t; });
        if (railSel && railSel.complete && railSel.dec) railText = oddsLine(railSel.odds);
      }
      railOdds.textContent = railText;
    }
  }

  /* ------------------------------------------------------------------- PLUS */
  function feedComposer() {
    return '<div class="composer">' +
        '<div class="post-head">' +
          '<span class="face" style="width:34px;height:34px;background:linear-gradient(140deg,var(--gold),var(--magenta))">DR</span>' +
          '<div class="post-who"><div class="post-name">degenking_rj</div><div class="post-sub">Posting to the community feed</div></div>' +
        '</div>' +
        '<textarea id="composerText" class="textarea" rows="3" placeholder="What are you playing tonight?"></textarea>' +
        '<div class="composer-row">' +
          '<button class="btn sm" data-action="open-books">BOOK: ' + esc(bookOf(state.book).short) + '</button>' +
          '<button class="btn primary" data-action="post-slip" style="flex:1">POST TO FEED</button>' +
        '</div>' +
      '</div>';
  }

  function tailGamesSection() {
    return '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">LIVE GAMES TO TAIL</h2>' +
        '<p class="sec-sub">Tap for lines, box score and win probability</p></div></div>' +
        (DK.store.events.filter(function (e) { return e.status.state !== 'final'; }).slice(0, 6).map(function (ev) {
          return '<div class="trend-row" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="stats">' +
            '<div><div class="trend-name">' + esc(ev.away.abbr) + ' @ ' +
              esc(ev.home.abbr) + '</div>' +
            '<div class="trend-meta">' + esc(DK.clockLabel(ev.status)) + ' · ' +
              (ev.odds && ev.odds.total != null ? 'O/U ' + ev.odds.total : 'no line') + '</div></div>' +
            '<span class="badge b-cyan">' + leagueLogo(ev.league, 'chip') + esc(lgOf(ev.league).name) + '</span></div>';
        }).join('') || '<div class="empty">No games on the board.</div>') +
      '</section>';
  }

  function viewPlus() {
    loadSharedSlips();
    var hub = state.slipHub;
    var tab = hub.tab === 'post' ? 'post' : 'book';
    return '<section class="hero wrap"><div class="hero-k">SPORTSBOOK</div>' +
        '<h1 class="hero-t">Slip Hub</h1>' +
        '<p class="hero-s">Build a bet on live odds, or post a slip from your book · tail it in one tap</p></section>' +
      '<div class="hub-tabs" role="tablist" aria-label="Slip Hub">' +
        '<button role="tab" aria-selected="' + (tab === 'book' ? 'true' : 'false') + '" class="' + (tab === 'book' ? 'on' : '') + '" data-action="slip-hub-tab" data-v="book">DEGENKINGS SPORTSBOOK</button>' +
        '<button role="tab" aria-selected="' + (tab === 'post' ? 'true' : 'false') + '" class="' + (tab === 'post' ? 'on' : '') + '" data-action="slip-hub-tab" data-v="post">POST A SLIP</button>' +
      '</div>' +
      (tab === 'post'
        ? feedComposer() + dkImportSection() + tailGamesSection()
        : slipSection());
  }

  /* ---------------------------------------------------------------- CAPPERS */
  function viewCappers() {
    return '<section class="hero wrap"><div class="hero-k">LEADERBOARD</div>' +
        '<h1 class="hero-t">Cappers &amp; units</h1>' +
        '<p class="hero-s">Sample records — no public API grades cappers</p></section>' +
      CAPPERS.map(function (c, i) {
        return '<article class="capper" data-action="open-capper" data-i="' + i + '">' +
          '<span class="capper-rank">' + (i + 1) + '</span>' +
          '<span class="face" style="width:34px;height:34px;background:' + c.color + '">' + esc(initials(c.name)) + '</span>' +
          '<div class="capper-main">' +
            '<div class="capper-name">' + esc(c.name) + '</div>' +
            '<div class="capper-meta">' + esc(c.handle) + ' · ' + esc(c.record) + ' · ROI ' + c.roi + '%</div>' +
            '<div class="streak">' + c.streak.map(function (r) { return '<i class="' + r + '"></i>'; }).join('') + '</div>' +
          '</div>' +
          '<div class="capper-nums">' +
            '<div class="capper-units' + (c.units < 0 ? ' neg' : '') + '">' + (c.units > 0 ? '+' : '') + c.units + 'u</div>' +
            '<div class="capper-wr">' + c.winRate + '% WR</div>' +
          '</div>' +
        '</article>';
      }).join('');
  }

  /* ---------------------------------------------------------------- MY BETS */
  function betStatus(bet) {
    var ev = null;
    for (var i = 0; i < DK.store.events.length; i++) {
      var e = DK.store.events[i];
      if (bet.team && (e.away.abbr === bet.team || e.home.abbr === bet.team)) { ev = e; break; }
    }
    if (!ev) return { ev: null, label: 'No game on the board', tone: 'var(--muted)' };
    var mineIsAway = ev.away.abbr === bet.team;
    var mine = mineIsAway ? ev.away.score : ev.home.score;
    var theirs = mineIsAway ? ev.home.score : ev.away.score;
    if (ev.status.state === 'final') {
      var won = mine > theirs;
      return { ev: ev, label: (won ? 'CASHED' : 'LOST') + ' · final ' + mine + '-' + theirs, tone: won ? 'var(--green)' : 'var(--red)' };
    }
    if (ev.status.state === 'live') {
      return {
        ev: ev,
        label: (mine > theirs ? 'AHEAD ' : mine < theirs ? 'BEHIND ' : 'TIED ') + mine + '-' + theirs + ' · ' + DK.clockLabel(ev.status),
        tone: mine > theirs ? 'var(--green)' : mine < theirs ? 'var(--red)' : 'var(--gold)'
      };
    }
    return { ev: ev, label: 'UP NEXT · ' + DK.clockLabel(ev.status), tone: 'var(--cyan)' };
  }

  function viewBets() {
    var graded = MY_BETS.map(function (b) { return { bet: b, s: betStatus(b) }; });
    var list = graded.filter(function (x) {
      if (state.bets.filter === 'live') return x.s.ev && x.s.ev.status.state === 'live';
      if (state.bets.filter === 'settled') return x.s.ev && x.s.ev.status.state === 'final';
      return true;
    });
    var atRisk = MY_BETS.reduce(function (a, b) { return a + b.stake; }, 0) +
      state.tickets.reduce(function (a, t) { return a + t.stake; }, 0);
    var liveN = graded.filter(function (x) { return x.s.ev && x.s.ev.status.state === 'live'; }).length;
    var ticketCount = MY_BETS.length + state.tickets.length;

    return '<section class="hero wrap"><div class="hero-k">LEDGER</div>' +
        '<h1 class="hero-t">My bets</h1>' +
        '<p class="hero-s">Graded live against the board · sample tickets</p></section>' +
      '<div class="kpi-grid">' +
        '<div class="kpi"><div class="kpi-k">At risk</div><div class="kpi-v">$' + atRisk.toLocaleString() + '</div><div class="kpi-s">' + ticketCount + ' tickets</div></div>' +
        '<div class="kpi"><div class="kpi-k">Live now</div><div class="kpi-v" style="color:var(--red)">' + liveN + '</div><div class="kpi-s">in play</div></div>' +
        '<div class="kpi"><div class="kpi-k">Live games</div><div class="kpi-v">' + (DK.store.counts.live || 0) + '</div><div class="kpi-s">on the board</div></div>' +
        '<div class="kpi"><div class="kpi-k">Odds source</div><div class="kpi-v" style="font-size:15px">' + esc(bookOf(state.book).name) + '</div><div class="kpi-s">live feed</div></div>' +
      '</div>' +
      (state.tickets.length
        ? '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">TAILED SLIPS</h2>' +
            '<p class="sec-sub">Copied for a book from Slip Hub this session</p></div></div>' +
            state.tickets.map(function (tk) {
              var b = bookOf(tk.book);
              return '<article class="bet">' +
                '<div class="bet-top">' +
                  '<div><div class="bet-name">' + esc(tk.title) + '</div>' +
                  '<div class="bet-meta">' + esc(b.name) + ' · ' + tk.legs + ' of ' + tk.total + ' legs carried</div></div>' +
                  '<div class="bet-amt">$' + tk.stake.toLocaleString() + '<small style="color:var(--gold)">' +
                    esc(oddsLine(tk.odds)) + '</small></div>' +
                '</div>' +
                '<div class="bet-bar"><i style="width:22%;background:var(--gold)"></i></div>' +
                '<div class="bet-meta" style="margin-top:6px;color:var(--green)">Legs copied · $' + tk.stake +
                  ' pays $' + tk.pays.toFixed(2) + '</div>' +
              '</article>';
            }).join('') + '</section>'
        : '') +
      '<div class="chip-row" style="margin-top:12px">' +
        [['all', 'ALL'], ['live', 'LIVE'], ['settled', 'SETTLED']].map(function (x) {
          return '<button class="pill' + (state.bets.filter === x[0] ? ' active' : '') + '" data-action="bets-filter" data-v="' + x[0] + '">' + x[1] + '</button>';
        }).join('') +
      '</div><div style="height:10px"></div>' +
      (list.length ? list.map(function (x) {
        var b = x.bet;
        var pctW = x.s.ev && x.s.ev.status.state === 'final' ? 100 : x.s.ev && x.s.ev.status.state === 'live' ? 62 : 18;
        var betLeague = x.s.ev ? x.s.ev.league : 'nba';
        return '<article class="bet"' + (x.s.ev
          ? ' data-action="open-game" data-game="' + esc(x.s.ev.id) + '" data-league="' + esc(betLeague) + '" data-gtab="stats"'
          : '') + '>' +
          '<div class="bet-top">' +
            '<div><div class="bet-name">' + esc(b.name) + '</div><div class="bet-meta">' + esc(b.type) + '</div></div>' +
            '<div class="bet-amt">$' + b.stake.toLocaleString() + '<small style="color:' + x.s.tone + '">' + esc(b.odds) + '</small></div>' +
          '</div>' +
          '<div class="bet-bar"><i style="width:' + pctW + '%;background:' + x.s.tone + '"></i></div>' +
          '<div class="bet-meta" style="margin-top:6px;color:' + x.s.tone + '">' + esc(x.s.label) +
            (b.team ? ' · ' + esc(b.team) : '') + '</div>' +
        '</article>';
      }).join('') : '<div class="empty">Nothing in this bucket.</div>');
  }

  /* ------------------------------------------------------------------ SHEET */
  var watchedGameId = null;

  function sheetKey(s) {
    if (!s || !s.type) return '';
    if (s.type === 'entity-market') return (s.kind === 'team' ? 'team' : 'player') + ':' + (s.league || '') + ':' + String(s.id || '');
    if (s.type === 'player' || s.type === 'team') return s.type + ':' + (s.league || '') + ':' + String(s.id || '');
    if (s.type === 'game') return 'game:' + (s.league || '') + ':' + String(s.id || '');
    return s.type + ':' + (s.league || '') + ':' + String(s.id || '');
  }
  function canRestoreSheet(s) {
    if (!s) return false;
    return ['game', 'team', 'player', 'entity-market', 'props', 'dkmarkets', 'compare', 'tail',
      'transfer', 'saved-slips', 'line-moves', 'boxing', 'ufc', 'divisions', 'bracket', 'league'].indexOf(s.type) >= 0;
  }
  /* v141: keep one scroll offset per view or sheet key. Lists, Today and the
     Player Props player list restore their exact place when the reader goes
     back through the in-app button or browser history. */
  function sheetNavKey(s) {
    if (!s || !s.type) return '';
    if (s.type === 'props') {
      return 'sheet:props:' + (s.league || '') + ':' + (s.gameId || s.teamId || s.scope || '') +
        ':' + (s.selKey ? 'player:' + s.selKey : 'list');
    }
    return 'sheet:' + sheetKey(s);
  }
  function rememberPageScroll(tab) {
    var y = window.scrollY || window.pageYOffset || document.documentElement.scrollTop || 0;
    state.navScroll['view:' + (tab || state.tab || 'today')] = { win: Math.max(0, y), sheet: 0, at: Date.now() };
  }
  function rememberSheetScroll(s) {
    var key = sheetNavKey(s);
    if (!key) return;
    var body = sheetEl.querySelector('.sheet-body');
    state.navScroll[key] = { win: 0, sheet: body ? Math.max(0, body.scrollTop) : 0, at: Date.now() };
  }
  function restorePageScroll(tab) {
    var mem = state.navScroll['view:' + (tab || state.tab)];
    var y = mem ? (Number(mem.win) || 0) : 0;
    try { window.scrollTo(0, y); } catch (e) {}
    if (y && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () {
        if (!state.sheet && state.tab === tab) { try { window.scrollTo(0, y); } catch (e) {} }
      });
    }
  }
  function restoreSheetScrollFor(key) {
    var mem = key ? state.navScroll[key] : null;
    var body = sheetEl.querySelector('.sheet-body');
    if (body) body.scrollTop = mem ? (Number(mem.sheet) || 0) : 0;
    return mem ? (Number(mem.sheet) || 0) : 0;
  }

  function recoveryCard(opts) {
    opts = opts || {};
    var offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    var info = (window.PROPS && PROPS.recoveryState) ? PROPS.recoveryState({
      kind: opts.kind, error: opts.error, lastKnown: opts.lastKnown, offline: offline
    }) : {
      title: 'Feed unavailable',
      body: opts.error || 'Retry to fetch this feed again.',
      error: offline ? '' : (opts.error || ''), stamp: '', offline: offline
    };
    var kicker = opts.kicker || (offline ? 'OFFLINE' : 'FEED RECOVERY');
    var attrs = ' data-action="' + esc(opts.action || 'refresh') + '"';
    if (opts.game) attrs += ' data-game="' + esc(opts.game) + '"';
    if (opts.league) attrs += ' data-league="' + esc(opts.league) + '"';
    return '<div class="recovery-card" role="status" data-recovery="' + esc(opts.kind || 'feed') + '">' +
      '<div class="recovery-kicker">' + esc(kicker) + '</div>' +
      '<div class="recovery-title">' + esc(info.title) + '</div>' +
      '<p class="recovery-copy">' + esc(info.body) + '</p>' +
      (info.error ? '<p class="recovery-detail">' + esc(info.error) + '</p>' : '') +
      (info.stamp ? '<p class="recovery-stamp">' + esc(info.stamp) + '</p>' : '') +
      '<button class="btn recovery-retry" type="button"' + attrs + '>Retry</button>' +
    '</div>';
  }

  var lineMoveCleanupTimer = null;
  function queueLineMoveCleanup() {
    if (lineMoveCleanupTimer) return;
    lineMoveCleanupTimer = setTimeout(clearLineMoveArrows, 1600);
  }
  function clearLineMoveArrows() {
    lineMoveCleanupTimer = null;
    var now = Date.now();
    var keep = false;
    Array.prototype.forEach.call(document.querySelectorAll('.lm-arrow'), function (node) {
      var at = Number(node.getAttribute('data-lm-at')) || 0;
      if (now - at >= 1500) { if (node.parentNode) node.parentNode.removeChild(node); }
      else keep = true;
    });
    if (window.DK && DK.pruneLineMoves) DK.pruneLineMoves();
    if (keep) lineMoveCleanupTimer = setTimeout(clearLineMoveArrows, 100);
  }
  function lineMoveSlot(scope, groupKey, selKey) {
    var dir = (window.DK && DK.lineMoveFor) ? DK.lineMoveFor(scope, groupKey, selKey) : '';
    if (dir) queueLineMoveCleanup();
    return '<span class="lm-slot" aria-hidden="true">' +
      (dir ? '<span class="lm-arrow ' + dir + '" data-lm-at="' + Date.now() + '">' + (dir === 'up' ? '▲' : '▼') + '</span>' : '') +
    '</span>';
  }

  function sheetSnapshot(s, scrollTop) {
    var snap = {};
    for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) snap[k] = s[k];
    snap.scrollTop = scrollTop || 0;
    return snap;
  }
  function sheetHistoryPush() {
    state.sheetHistoryDepth += 1;
    try { history.pushState({ dkSheet: state.sheetHistoryDepth }, '', location.href); } catch (e) {}
  }
  function sheetHistoryBack() {
    try {
      if (history.state && history.state.dkSheet) {
        state.sheetIgnorePop = true;
        state.sheetHistoryDepth = Math.max(0, state.sheetHistoryDepth - 1);
        history.back();
      }
    } catch (e) {}
  }
  function sheetHistoryDropCurrent() {
    try {
      if (history.state && history.state.dkSheet) {
        state.sheetIgnorePop = true;
        state.sheetHistoryDepth = Math.max(0, state.sheetHistoryDepth - 1);
        history.back();
      }
    } catch (e) {}
  }
  function sheetHistoryCloseAll() {
    try {
      if (state.sheetHistoryDepth > 0 && history.state && history.state.dkSheet) {
        state.sheetIgnorePop = true;
        var depth = state.sheetHistoryDepth;
        state.sheetHistoryDepth = 0;
        history.go(-depth);
      }
    } catch (e) {}
  }
  function resumeTeamSheet(s) {
    if (!s || s.type !== 'team' || !s.loading || s.data) return;
    DK.API.team(s.league, s.id).then(function (data) {
      if (state.sheet !== s) return;
      s.loading = false;
      s.data = data;
      s.error = null;
      renderTeamSheet(true);
    }).catch(function (err) {
      if (state.sheet !== s) return;
      s.loading = false;
      s.error = (err && err.message) || 'team feed unavailable';
      renderTeamSheet(true);
    });
  }
  function resumePlayerSheet(s) {
    if (!s || s.type !== 'player' || s.data) return;
    DK.API.player(s.league, s.id).then(function (data) {
      if (state.sheet !== s) return;
      s.data = data;
      renderPlayerSheet();
    }).catch(function (err) {
      if (state.sheet !== s) return;
      openSheet(shell(esc(s.name || 'Player'), 'Stats',
        '<div class="banner">Could not load stats: ' + esc(err.message) + '</div>'));
    });
  }
  function resumeGameSheet(s) {
    if (!s || s.type !== 'game' || !s.loading) return;
    if (DK.store.games[s.id] || DK.findEvent(s.id)) {
      s.loading = false;
      renderGameSheet(true);
      return;
    }
    DK.loadGame(s.league, s.id).then(function () {
      if (state.sheet !== s) return;
      s.loading = false;
      renderGameSheet(true);
    }).catch(function (err) {
      if (state.sheet !== s) return;
      s.loading = false;
      s.error = (err && err.message) || 'feed unavailable';
      renderGameSheet(true);
    });
  }
  function renderRestoredSheet(s) {
    if (!s) return false;
    if (s.type === 'game') { renderGameSheet(true); resumeGameSheet(s); return true; }
    if (s.type === 'team') { renderTeamSheet(true); resumeTeamSheet(s); return true; }
    if (s.type === 'player') { renderPlayerSheet(); resumePlayerSheet(s); return true; }
    if (s.type === 'entity-market') { renderEntityMarketSheet(true); return true; }
    if (s.type === 'props') { renderProps(true); return true; }
    if (s.type === 'dkmarkets') { renderDkMarketsSheet(true); return true; }
    if (s.type === 'compare') { renderCompare(); return true; }
    if (s.type === 'tail') { renderTail(true); return true; }
    if (s.type === 'transfer') { renderTransfer(true); return true; }
    if (s.type === 'saved-slips') { renderSavedSlipsSheet(true); return true; }
    if (s.type === 'line-moves') { renderLineMoves(); return true; }
    if (s.type === 'boxing') { renderBoxing(true); return true; }
    if (s.type === 'ufc') { renderUfc(true); return true; }
    if (s.type === 'divisions') { renderDivisions(); return true; }
    if (s.type === 'bracket') { renderBracket(); return true; }
    if (s.type === 'league') { openLeague(s.id); return true; }
    return false;
  }
  function restoreSheetFromStack() {
    if (!state.sheetStack.length) return false;
    var prev = state.sheetStack.pop();
    var scroll = Number(prev.scrollTop) || 0;
    delete prev.scrollTop;
    state.sheetRestoring = true;
    state.sheet = prev;
    state.sheetActive = prev;
    var ok = false;
    try { ok = renderRestoredSheet(prev); } finally { state.sheetRestoring = false; }
    if (!ok) {
      state.sheet = null;
      state.sheetActive = null;
      sheetRoot.classList.remove('open');
      sheetRoot.setAttribute('aria-hidden', 'true');
      return false;
    }
    state.sheetActive = state.sheet;
    var body = sheetEl.querySelector('.sheet-body');
    if (body) body.scrollTop = scroll;
    return true;
  }
  /* Central sheet history sync. Every hub sheet (game, player, team, entity,
     props, combat, dkmarkets, saved slips) calls this before it paints, so an
     edge-swipe Back pops the visited hub stack instead of leaving the PWA. */
  function sheetTransitionHistory(incoming) {
    if (!incoming || state.sheetRestoring) return;
    var isOpen = sheetRoot.classList.contains('open');
    if (!isOpen) { sheetHistoryPush(); return; }
    var prev = state.sheetActive;
    if (!prev || prev === incoming) return;
    var pk = sheetKey(prev), nk = sheetKey(incoming);
    var sameEntity = !!pk && pk === nk;
    var hubToDeep = prev.type === 'entity-market' && (incoming.type === 'player' || incoming.type === 'team') && sameEntity;
    var deepToHub = (prev.type === 'player' || prev.type === 'team') && incoming.type === 'entity-market' && sameEntity;
    if (hubToDeep) {
      var last = state.sheetStack[state.sheetStack.length - 1];
      if (last && sheetKey(last) === nk) {
        state.sheetStack.pop();
        sheetHistoryDropCurrent();
      } else {
        try { history.replaceState({ dkSheet: state.sheetHistoryDepth }, '', location.href); } catch (e) {}
      }
    } else if (!sameEntity || deepToHub) {
      if (canRestoreSheet(prev)) {
        var oldBody = sheetEl.querySelector('.sheet-body');
        state.sheetStack.push(sheetSnapshot(prev, oldBody ? oldBody.scrollTop : 0));
      }
      sheetHistoryPush();
    }
  }
  function openSheet(html) {
    stopDkPoll();
    /* leaving a game for another sheet: stop its live poll */
    if (watchedGameId && !(state.sheet && state.sheet.type === 'game')) {
      DK.unwatchGame(watchedGameId);
      watchedGameId = null;
    }
    var incoming = state.sheet;
    var wasOpen = sheetRoot.classList.contains('open');
    var prevSheet = state.sheetActive;
    if (wasOpen && prevSheet && prevSheet !== incoming) rememberSheetScroll(prevSheet);
    else if (!wasOpen) rememberPageScroll(state.tab);
    sheetTransitionHistory(incoming);
    sheetEl.__sig = null;
    sheetEl.innerHTML = html;
    sheetRoot.classList.add('open');
    sheetRoot.setAttribute('aria-hidden', 'false');
    sheetRoot.setAttribute('data-sheet', incoming ? incoming.type : '');
    var b = sheetEl.querySelector('.sheet-body');
    if (b) b.scrollTop = 0;
    state.sheetActive = incoming;
    mountCharts(sheetEl);
  }
  function closeSheet(mode) {
    var fromHistory = mode === 'history';
    var closeAll = mode === 'all';
    var sheet = state.sheet;
    if (!closeAll && state.sheetStack.length) {
      if (sheet) rememberSheetScroll(sheet);
      restoreSheetFromStack();
      if (!fromHistory) sheetHistoryBack();
      return;
    }
    /* A drill-down page (a UFC weight class, a boxing card) closes back to the
       list it was opened from instead of all the way out to the board. */
    if (!closeAll && sheet && sheet.previous) {
      state.sheet = sheet.previous;
      state.sheetActive = state.sheet;
      if (sheet.type === 'ufc') renderUfc(true);
      else if (sheet.type === 'boxing') renderBoxing(true);
      else if (sheet.type === 'compare') renderGameSheet();
      if (!fromHistory) sheetHistoryBack();
      return;
    }
    if (watchedGameId) {
      DK.unwatchGame(watchedGameId);
      watchedGameId = null;
    }
    stopTailPoll();
    stopDkPoll();
    sheetRoot.classList.remove('open');
    sheetRoot.setAttribute('aria-hidden', 'true');
    sheetRoot.removeAttribute('data-sheet');
    state.sheet = null;
    state.sheetActive = null;
    state.sheetStack = [];
    if (!closeAll) restorePageScroll(state.tab);
    if (!fromHistory) {
      if (closeAll) sheetHistoryCloseAll();
      else sheetHistoryBack();
    }
  }
  function closeSheetAll() { closeSheet('all'); }
  function shell(title, sub, body, actions) {
    return '<div class="sheet-grab"></div>' +
      '<div class="sheet-head"><button class="sheet-back" data-action="sheet-back" aria-label="Back">‹</button>' +
      '<div class="sheet-head-main"><div class="sheet-title">' + title + '</div>' +
      (sub ? '<div class="sheet-sub">' + sub + '</div>' : '') + '</div>' +
      '<div class="sheet-actions">' + (actions || '') +
      '<button class="sheet-x" data-action="close-sheet" aria-label="Close">✕</button></div></div>' +
      '<div class="sheet-body">' + body + '</div>';
  }

  /* ----------------------------------------- INJURY & LINEUP IMPACT */
  /* The server computes every with/without split from real game logs. This
     block only loads and draws the response: a candidate strip, the team
     betting split, the expected replacement and the teammate beneficiaries. */
  function iiState(s) {
    if (!s.ii) s.ii = { base: {}, loading: {}, error: {}, detail: {}, detailLoading: {}, detailError: {}, sel: {} };
    return s.ii;
  }
  function iiRefresh(s) {
    if (state.sheet !== s) return;
    if (s.type === 'game') renderGameSheet(true);
    else if (s.type === 'team') renderTeamSheet(true);
  }
  function iiErrText(err) {
    var msg = (err && err.message) || 'Request failed';
    if (/abort|timed?\s*out|timeout/i.test(msg)) return 'The split request timed out. Check your connection and try again.';
    if (/failed to fetch|network|load failed/i.test(msg)) return 'Could not reach the split feed. Check your connection and try again.';
    return msg;
  }
  function iiRequest(s, league, teamId, eventId) {
    var st = iiState(s);
    var key = String(teamId) + ':' + String(eventId || '');
    if (st.base[key] || st.loading[key]) return;
    st.loading[key] = true;
    st.error[key] = null;
    DK.API.injuryImpact(league, teamId, eventId, '').then(function (d) {
      st.loading[key] = false;
      st.base[key] = d;
      iiRefresh(s);
    }).catch(function (err) {
      st.loading[key] = false;
      st.error[key] = iiErrText(err);
      iiRefresh(s);
    });
  }
  function iiSelect(s, league, teamId, eventId, playerId) {
    var st = iiState(s);
    var tid = String(teamId || ''), ev = String(eventId || ''), pid = String(playerId || '');
    var baseKey = tid + ':' + ev;
    var b = st.base[baseKey];
    if (b && String(b.selected || '') === pid) {
      st.sel[tid] = '';
      iiRefresh(s);
      return;
    }
    st.sel[tid] = pid;
    var key = baseKey + ':' + pid;
    if (st.detail[key] || st.detailLoading[key]) return;
    st.detailLoading[key] = true;
    st.detailError[key] = null;
    DK.API.injuryImpact(league, tid, ev, pid).then(function (d) {
      st.detailLoading[key] = false;
      st.detail[key] = d;
      iiRefresh(s);
    }).catch(function (err) {
      st.detailLoading[key] = false;
      st.detailError[key] = iiErrText(err);
      iiRefresh(s);
    });
  }
  function iiRetry(s, league, teamId, eventId, playerId) {
    var st = iiState(s);
    var tid = String(teamId || ''), ev = String(eventId || ''), pid = String(playerId || '');
    var key = tid + ':' + ev;
    if (pid) {
      var dkey = key + ':' + pid;
      delete st.detail[dkey];
      delete st.detailError[dkey];
      st.detailLoading[dkey] = false;
      st.sel[tid] = pid;
      iiSelect(s, league, tid, ev, pid);
    } else {
      delete st.base[key];
      delete st.error[key];
      st.loading[key] = false;
      iiRequest(s, league, tid, ev);
    }
    iiRefresh(s);
  }
  function iiLoadingHTML(label) {
    return '<div class="ii-loading" role="status"><div class="ii-skel" aria-hidden="true"><i></i><i></i><i></i></div>' +
      (label ? '<span>' + esc(label) + '</span>' : '') + '</div>';
  }
  function iiErrorHTML(title, message, league, teamId, eventId, playerId) {
    return '<div class="ii-error" role="alert">' +
      '<div class="ii-error-t"><b>' + esc(title) + '</b><span>' + esc(message) + '</span></div>' +
      '<button type="button" class="btn ii-retry-btn" data-action="ii-retry" data-league="' + esc(league) +
        '" data-team="' + esc(teamId) + '" data-event="' + esc(eventId || '') + '" data-player="' + esc(playerId || '') + '">Retry</button>' +
    '</div>';
  }
  function iiFmt(v, digits) {
    if (v == null || !isFinite(Number(v))) return '—';
    return Number(v).toFixed(digits == null ? 1 : digits);
  }
  function iiDelta(v) {
    if (v == null || !isFinite(Number(v))) return '—';
    var n = Number(v);
    return (n > 0 ? '+' : '') + n.toFixed(1);
  }
  function iiTone(v) {
    if (v == null || !isFinite(Number(v))) return '';
    return v > 0 ? ' up' : v < 0 ? ' down' : '';
  }
  function iiShort(name) {
    var bits = String(name || '').trim().split(/\s+/);
    return bits.length > 1 ? bits[bits.length - 1] : (bits[0] || '');
  }
  function iiAvatar(p, cls) {
    p = p || {};
    return '<span class="ii-ava ' + (cls || '') + '">' +
      (p.headshot ? '<img src="' + esc(p.headshot) + '" alt="" loading="lazy" onerror="this.remove();this.parentNode.classList.add(\'noimg\')" />' : '') +
      '<b>' + esc(initials(p.name || '')) + '</b>' +
    '</span>';
  }
  function iiBadge(p) {
    p = p || {};
    var tone = p.tone === 'out' ? 'out' : (p.tone === 'in' || p.returning) ? 'in' : 'gtd';
    var label = p.statusLabel || (tone === 'in' ? 'IN' : tone === 'out' ? 'OUT' : 'GTD');
    return '<span class="ii-badge ' + tone + '">' + esc(label) + '</span>';
  }
  function iiTeamHead(team) {
    team = team || {};
    return '<div class="ii-thead">' +
      (team.logo ? '<img src="' + esc(team.logo) + '" alt="" loading="lazy" />' : '') +
      '<b>' + esc(team.abbr || team.name || '') + '</b>' +
      (team.name && team.abbr ? '<span>' + esc(team.name) + '</span>' : '') +
    '</div>';
  }
  function iiTeamSection(s, league, team, eventId, showHead) {
    var st = iiState(s);
    var tid = String(team.id || ''), ev = String(eventId || '');
    var key = tid + ':' + ev;
    var head = showHead ? iiTeamHead(team) : '';
    if (!st.base[key] && !st.loading[key] && !st.error[key]) iiRequest(s, league, tid, ev);
    var base = st.base[key];
    if (!base) {
      if (st.error[key]) {
        return '<div class="ii-team">' + head + iiErrorHTML('Lineup impact unavailable', st.error[key], league, tid, ev, '') + '</div>';
      }
      return '<div class="ii-team">' + head + iiLoadingHTML('Loading lineup impact…') + '</div>';
    }
    var players = base.players || [];
    if (!players.length) {
      return '<div class="ii-team">' + head +
        '<div class="ii-note">No players listed as OUT, DOUBTFUL, QUESTIONABLE, or recently returning.</div></div>';
    }
    var sel = st.sel[tid] || '';
    var dkey = key + ':' + sel;
    var detail = sel ? st.detail[dkey] : null;
    if (sel && !detail && !st.detailLoading[dkey] && !st.detailError[dkey]) iiSelect(s, league, tid, ev, sel);
    var selId = sel || base.selected || (players[0] && players[0].id) || '';
    var focus = null, detailLoading = false, detailError = null;
    if (!sel) focus = base.focus || null;
    else if (detail) focus = detail.focus || null;
    else {
      detailLoading = !!st.detailLoading[dkey];
      detailError = st.detailError[dkey] || null;
    }
    var chips = '<div class="ii-chips" role="tablist" aria-label="Lineup impact players">' + players.map(function (p) {
      return '<button type="button" role="tab" aria-selected="' + (String(p.id) === String(selId) ? 'true' : 'false') +
          '" class="ii-chip' + (String(p.id) === String(selId) ? ' on' : '') + '" data-action="ii-player"' +
          ' data-league="' + esc(league) + '" data-team="' + esc(tid) + '" data-event="' + esc(ev) + '" data-player="' + esc(p.id) + '">' +
        '<b>' + esc(p.name) + '</b>' + iiBadge(p) +
      '</button>';
    }).join('') + '</div>';
    var focusPlayer = (focus && focus.player) || players.filter(function (p) { return String(p.id) === String(selId); })[0] || players[0];
    var phead = '<div class="ii-phead">' + iiAvatar(focusPlayer) +
      '<div class="ii-pinfo"><b>' + esc(focusPlayer.name || '') + '</b><span>' +
        esc([focusPlayer.pos || '', focusPlayer.jersey ? '#' + focusPlayer.jersey : ''].filter(Boolean).join(' · ')) +
        (focusPlayer.returning ? ' · recently returned' : '') + '</span></div>' +
      iiBadge(focusPlayer) + '</div>';
    if (detailLoading) {
      return '<div class="ii-team">' + head + chips + phead + iiLoadingHTML('Loading with/without split…') + '</div>';
    }
    if (detailError) {
      return '<div class="ii-team">' + head + chips + phead + iiErrorHTML('Player split unavailable', detailError, league, tid, ev, selId) + '</div>';
    }
    if (!focus) {
      return '<div class="ii-team">' + head + chips + phead + '<div class="ii-note">No split published for this player yet.</div></div>';
    }
    if (focus.empty) {
      return '<div class="ii-team">' + head + chips + phead +
        '<div class="ii-empty">0 games missed this season</div></div>';
    }
    var sample = focus.sample || {};
    var ti = focus.teamImpact || {};
    var wo = ti.without || {}, wi = ti.with || {};
    var wou = wo.ou || {}, wiou = wi.ou || {};
    var wats = wo.ats || {}, wiats = wi.ats || {};
    var ouRec = (wou.overs || 0) + '-' + (wou.unders || 0) + (wou.pushes ? '-' + wou.pushes : '');
    var atsRec = (wats.covers || 0) + '-' + (wats.misses || 0) + (wats.pushes ? '-' + wats.pushes : '');
    var ouPct = wou.pct != null ? iiFmt(wou.pct) + '%' : '—';
    var atsPct = wats.pct != null ? iiFmt(wats.pct) + '%' : '—';
    var withOu = (wiou.overs || 0) + '-' + (wiou.unders || 0) + (wiou.pushes ? '-' + wiou.pushes : '');
    var withAts = (wiats.covers || 0) + '-' + (wiats.misses || 0) + (wiats.pushes ? '-' + wiats.pushes : '');
    var sampleLine = '<div class="ii-sample"><b>' + esc(String(sample.missed || 0)) + ' ' + (sample.missed === 1 ? 'game' : 'games') + ' without</b>' +
      '<span> · ' + esc(String(sample.played || 0)) + ' with · ' + esc(wo.wins || 0) + '-' + esc(wo.losses || 0) + ' team record</span></div>';
    var strip = '<div class="ii-strip">' +
      '<div class="ii-tile"><span>O/U RECORD &amp; %</span><b>' + esc(ouRec) + '</b><em>' + esc(ouPct) + ' over</em></div>' +
      '<div class="ii-tile"><span>AVG TOTAL / PPG Δ</span><b>' + esc(wo.avgTotal != null ? iiFmt(wo.avgTotal) : '—') + '</b>' +
        '<em>PPG <i class="ii-d' + iiTone(ti.ppgDelta) + '">' + esc(iiDelta(ti.ppgDelta)) + '</i> · Total <i class="ii-d' + iiTone(ti.totalDelta) + '">' + esc(iiDelta(ti.totalDelta)) + '</i></em></div>' +
      '<div class="ii-tile"><span>ATS RECORD</span><b>' + esc(atsRec) + '</b><em>' + esc(atsPct) + ' cover · avg ' + esc(iiDelta(wats.avgMargin)) + '</em></div>' +
    '</div>';
    var withLine = '<div class="ii-with"><span>WITH ' + esc(focusPlayer.name || '') + ' </span>' +
      '<b>' + esc(wi.wins || 0) + '-' + esc(wi.losses || 0) + '</b> · ' + esc(iiFmt(wi.ppg)) + ' PPG · ' +
      esc(iiFmt(wi.avgTotal)) + ' total · ATS ' + esc(withAts) + ' · O/U ' + esc(withOu) + '</div>';
    var rep = focus.replacement;
    var repHtml = '<div class="ii-block"><div class="ii-sub">' +
      (focusPlayer.returning ? 'LINEUP SHIFT · FILL-IN WHILE OUT' : 'EXPECTED REPLACEMENT') + '</div>';
    if (rep) {
      repHtml += '<div class="ii-rep">' + iiAvatar(rep, 'sm') +
        '<div class="ii-rep-info"><b>' + esc(rep.name || '') + '</b><span>' +
          esc([rep.pos || '', rep.started ? 'started' : '', (rep.games || 0) + ' ' + (rep.games === 1 ? 'game' : 'games') + ' in sample'].filter(Boolean).join(' · ')) +
          (rep.deltaMin != null ? ' · MIN <i class="ii-d' + iiTone(rep.deltaMin) + '">' + esc(iiDelta(rep.deltaMin)) + '</i>' : '') +
        '</span></div></div>';
    } else {
      repHtml += '<div class="ii-note">No direct replacement listed in the missed-game box scores.</div>';
    }
    repHtml += '</div>';
    var mates = focus.teammates || [];
    var matesHtml = '<div class="ii-block"><div class="ii-sub">TOP TEAMMATE BENEFICIARIES · WITHOUT ' + esc(iiShort(focusPlayer.name || '')) + '</div>';
    if (!mates.length) {
      matesHtml += '<div class="ii-note">No teammate production deltas in this sample.</div>';
    } else {
      matesHtml += mates.map(function (m) {
        var statCells = ['PTS', 'REB', 'AST', 'PRA', 'MIN'].map(function (k) {
          return '<div class="ii-stat"><span>' + k + '</span><b>' + esc(iiFmt(m.without && m.without[k])) + '</b>' +
            '<em class="ii-d' + iiTone(m.delta && m.delta[k]) + '">' + esc(iiDelta(m.delta && m.delta[k])) + '</em></div>';
        }).join('');
        var propHtml;
        if (m.prop) {
          var pSrc = m.prop.source === 'model' ? 'MODEL LINE' : 'DK LINE';
          propHtml = '<div class="ii-prop"><span>' + esc(pSrc) + ' · ' + esc(m.prop.label || m.prop.stat) + ' ' + esc(String(m.prop.line)) + '</span>' +
            '<b>' + esc(String(m.prop.hits || 0)) + '/' + esc(String(m.prop.of || 0)) + ' over · ' +
            esc(m.prop.hitRate != null ? m.prop.hitRate + '%' : '—') + ' hit rate</b></div>';
        } else {
          propHtml = '<div class="ii-prop"><span>Current prop line</span><b class="muted">Not posted</b></div>';
        }
        return '<div class="ii-mate">' +
          '<div class="ii-mate-top">' + iiAvatar(m, 'sm') +
            '<div class="ii-mate-who"><b>' + esc(m.name || '') +
              (m.isReplacement ? ' <span class="ii-tag">FILL-IN</span>' : '') + '</b><span>' +
              esc([m.pos || '', (m.games || 0) + ' ' + (m.games === 1 ? 'game' : 'games') + ' without'].filter(Boolean).join(' · ')) + '</span></div>' +
            '<button type="button" class="btn primary ii-mate-btn" data-action="open-entity-market" data-kind="player"' +
              ' data-id="' + esc(m.id) + '" data-league="' + esc(league) + '" data-name="' + esc(m.name || '') +
              '" data-abbr="' + esc(m.teamAbbr || '') + '" data-stat="' + esc(isFootballLeague(league) ? 'PASS' : 'PTS') + '">View Live Market</button>' +
          '</div>' +
          '<div class="ii-stats">' + statCells + '</div>' +
          propHtml +
        '</div>';
      }).join('');
    }
    matesHtml += '</div>';
    return '<div class="ii-team">' + head + chips + phead + sampleLine + strip + withLine + repHtml + matesHtml + '</div>';
  }
  function injuryImpactCard(s, league, teams, eventId) {
    if (!s || !teams || !teams.length) return '';
    var list = teams.filter(function (t) { return t && t.id; });
    if (!list.length) return '';
    var showHead = list.length > 1;
    var inner = list.map(function (t) {
      return iiTeamSection(s, league, t, String(eventId || ''), showHead);
    }).join('');
    return '<div class="card injury-card ii-card">' +
      '<div class="ii-head"><div><div class="ii-title">INJURY &amp; LINEUP IMPACT</div>' +
        '<div class="ii-kicker">WITH vs. WITHOUT · REAL GAME LOGS</div></div>' +
        '<span class="ii-pill">SAMPLE SPLITS</span></div>' +
      inner + '</div>';
  }

  /* ------------------------------------------------------------- GAME SHEET */
  /* The game pages, in the order a reader needs them: this game, the market,
     the two teams, the players, the trends and the table. Each page holds its
     own small pills, so a page never grows into one long scroll. */
  var GAME_TABS = [
    ['matchup', 'MATCHUP'], ['market', 'TEAM BETS'], ['team', 'TEAM STATS'],
    ['players', 'BOX SCORE'], ['trends', 'TRENDS'], ['standings', 'STANDINGS'],
    ['slips', 'MY SLIP']
  ];
  /* A link saved before the pages were renamed still opens the right page. */
  var GAME_ALIAS = {
    stats: 'matchup', box: 'players', players: 'players', lines: 'market',
    scout: 'matchup', rankings: 'standings', totals: 'market'
  };
  var GAME_SUBS = {
    matchup: [['h2h', 'Head to head'], ['ai', 'AI read']],
    market: [['mv', 'Moneyline &amp; Odds'], ['ats', 'Spread (ATS)'], ['tot', 'Totals (O/U)']],
    players: [['qb', 'QB'], ['rb', 'RB'], ['wr', 'WR/TE'], ['def', 'DEF / K'], ['tr', 'Trends']],
    standings: [['conf', 'Conference'], ['div', 'Division'], ['play', 'Playoff Picture']]
  };
  var GAME_SUB_DEFAULT = { matchup: 'h2h', market: 'mv', players: 'qb', standings: 'conf' };
  /* The timeframe sits under the head on every page. TEAM ANALYTICS reads it,
     so a tap there always shows the window that was picked. */
  var GAME_TF = ['L5', 'L10', 'Season', 'H2H', 'Home/Away'];
  function gameTf(s) {
    var v = s && s.tf;
    return GAME_TF.indexOf(v) >= 0 ? v : 'Season';
  }
  function timeframeBar(s) {
    var cur = gameTf(s);
    return '<div class="gseg" role="group" aria-label="Timeframe">' + GAME_TF.map(function (v) {
      return '<button class="' + (cur === v ? 'on' : '') + '" data-action="game-tf" data-v="' + v + '">' +
        (v === 'Home/Away' ? 'Home/Away' : v) + '</button>';
    }).join('') + '</div>';
  }

  function gameTab(id) {
    var v = GAME_ALIAS[id] || id || 'matchup';
    for (var i = 0; i < GAME_TABS.length; i++) if (GAME_TABS[i][0] === v) return v;
    return 'matchup';
  }
  /* Which pill a page is showing. A stored value that is no longer a pill
     falls back to the page's own first pill. */
  function gameSubFor(s, tab, list) {
    list = list || GAME_SUBS[tab] || [];
    if (!list.length) return '';
    var v = s && s.gsub ? s.gsub[tab] : '';
    for (var i = 0; i < list.length; i++) if (list[i][0] === v) return v;
    return GAME_SUB_DEFAULT[tab] && tab !== 'players' ? GAME_SUB_DEFAULT[tab] : list[0][0];
  }
  function gameSub(s, tab) {
    return gameSubFor(s, tab);
  }
  function gameNav(s) {
    var cur = gameTab(s.tab);
    return '<div class="gnav" role="tablist">' + GAME_TABS.map(function (t) {
      return '<button role="tab" class="' + (cur === t[0] ? 'on' : '') + '" data-action="game-tab" data-v="' +
        t[0] + '">' + t[1] + '</button>';
    }).join('') + '</div>';
  }
  function gamePills(s, tab, list) {
    list = list || GAME_SUBS[tab];
    if (!list) return '';
    var cur = gameSubFor(s, tab, list);
    return '<div class="gpills">' + list.map(function (p) {
      return '<button class="' + (cur === p[0] ? 'on' : '') + '" data-action="game-sub" data-tab="' + tab +
        '" data-v="' + p[0] + '">' + p[1] + '</button>';
    }).join('') + '</div>';
  }

  function openGame(id, league, tab, name) {
    if (league === 'ufc') { openUfc('hub'); return; }
    if (!id) { toast('Pick a game first'); return; }
    var gsub = {};
    if (tab === 'lines') gsub.market = 'mv';
    if (tab === 'totals') gsub.market = 'tot';
    if (tab === 'scout') gsub.matchup = 'ai';
    state.sheet = { type: 'game', id: id, league: league, tab: gameTab(tab), gsub: gsub, name: name || '', loading: true };
    renderGameSheet();
    DK.loadGame(league, id).then(function () {
      if (!state.sheet || state.sheet.type !== 'game' || state.sheet.id !== id) return;
      state.sheet.loading = false;
      if (watchedGameId && watchedGameId !== id) DK.unwatchGame(watchedGameId);
      watchedGameId = id;
      DK.watchGame(league, id);
      renderGameSheet(true);
    }).catch(function (err) {
      if (state.sheet && state.sheet.type === 'game' && state.sheet.id === id) {
        state.sheet.error = err.message || 'feed unavailable';
        state.sheet.loading = false;
        renderGameSheet(true);
      }
    });
  }

  /* What the start of a game is called in each sport, so the pre-game line
     reads correctly for hockey and football instead of always "tip-off". */
  function startWord(league) {
    if (league === 'nhl') return 'PUCK DROP';
    if (league === 'nfl' || league === 'cfb') return 'KICK-OFF';
    if (league === 'soccer') return 'KICK-OFF';
    if (league === 'mlb') return 'FIRST PITCH';
    if (league === 'ufc') return 'FIRST FIGHT';
    return 'TIP-OFF';
  }

  /* Two-way moneyline → probabilities that sum to 100 (the raw implied
     numbers carry the vig, so both sides are normalised). */
  function marketProbs(odds) {
    if (!odds) return null;
    var a = impliedProb(odds.awayML), h = impliedProb(odds.homeML);
    if (a == null || h == null) return null;
    var tot = a + h;
    if (!tot) return null;
    return {
      away: Math.round((a / tot) * 1000) / 10,
      home: Math.round((h / tot) * 1000) / 10,
      awayML: odds.awayML,
      homeML: odds.homeML
    };
  }

  /* Season record as a small tag, or nothing when the feed has no record. */
  function recTag(rec, cls) {
    var s = String(rec || '').trim();
    if (!s) return '';
    return '<span class="' + (cls || 'rec') + '">' + esc(s) + '</span>';
  }

  function teamLink(base, t, tint) {
    return '<em class="lname" role="button" tabindex="0"' + (tint ? ' style="color:' + tint + '"' : '') +
      ' data-action="open-team" data-id="' + esc(t.id) +
      '" data-abbr="' + esc(t.abbr) + '" data-league="' + esc(base.league) +
      '" data-name="' + esc(t.name || t.abbr) + '">' + esc(t.abbr) + '</em>';
  }

  /* A team colour dark enough to disappear on a near-black panel (Boise navy)
     is blended towards white until it reads, so a label or a bar segment stays
     legible. Colours that are already light pass through untouched. */
  function liftForDark(c) {
    var hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c);
    var rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(c);
    var r, g, b;
    if (hex) { r = parseInt(hex[1], 16); g = parseInt(hex[2], 16); b = parseInt(hex[3], 16); }
    else if (rgb) { r = Number(rgb[1]); g = Number(rgb[2]); b = Number(rgb[3]); }
    else return c;
    function lum() { return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; }
    var step = 0;
    while (lum() < 0.32 && step < 0.8) {
      r = Math.round(r + (255 - r) * 0.18);
      g = Math.round(g + (255 - g) * 0.18);
      b = Math.round(b + (255 - b) * 0.18);
      step += 0.18;
    }
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }

  /* The colour a matchup box uses for a team: the team's own colour when the
     feed sends one, otherwise a stable colour from its abbreviation. */
  function matchupTint(t, abbr) {
    return liftForDark(teamTint(t) || tintFromAbbr((t && t.abbr) || abbr));
  }

  /* A stripe or a bar segment can afford a dark team colour, but a name or a
     number cannot: Boise navy on the panel measured 2.7:1. Blend the colour
     towards white until it clears 5.6:1 against the panel, then use it as
     text. */
  function textTint(t, abbr) {
    var c = matchupTint(t, abbr);
    var m = /^rgb\((\d+),(\d+),(\d+)\)$/.exec(c);
    if (!m) return c;
    var r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
    function lin(v) {
      v = v / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }
    function ratio() {
      var l1 = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      var l2 = 0.0087;                      /* #101725, the panel under a label */
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }
    var guard = 0;
    while (ratio() < 5.6 && guard < 20) {
      r = Math.round(r + (255 - r) * 0.1);
      g = Math.round(g + (255 - g) * 0.1);
      b = Math.round(b + (255 - b) * 0.1);
      guard++;
    }
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }

  /* Finished or not-yet-started: there is no in-game curve to draw, and a
     flat 50/50 line was misleading. Show the price the market had before the
     start instead, which is the number that actually existed. */
  function preGameCard(base, ev, g, o, L) {
    var isFinal = base.status.state === 'final';
    var mp = marketProbs(o);
    var pred = g && g.predictor;

    /* Fall back to ESPN's projection when no moneyline was posted. */
    if (!mp && pred && pred.home != null && pred.away != null) {
      var ph = Math.round(pred.home * 1000) / 10;
      var pa = Math.round(pred.away * 1000) / 10;
      mp = { away: pa, home: ph, awayML: null, homeML: null };
    }
    if (!mp) {
      return '<div class="wp-card"><div class="wtop">' +
          '<span class="wk">PRE-GAME PROBABILITY</span></div>' +
        '<div class="preg-none">No pre-game price was published for this game, ' +
          'so there is no probability to show.</div></div>';
    }

    var priceLine = (mp.awayML != null && mp.homeML != null)
      ? esc(oddsLine(mp.awayML)) + ' / ' + esc(oddsLine(mp.homeML))
      : 'ESPN projection';

    var result = '';
    if (isFinal && base.away.score != null && base.home.score != null) {
      var wonBy = base.home.score > base.away.score ? base.home : base.away;
      result = '<div class="preg-result">FINAL · ' +
        esc(base.away.abbr) + ' ' + base.away.score + ' – ' + base.home.score + ' ' + esc(base.home.abbr) +
        ' · <b>' + esc(wonBy.abbr) + ' won</b></div>';
    }

    var aTint = matchupTint(base.away);
    var hTint = matchupTint(base.home);
    var aText = textTint(base.away);
    var hText = textTint(base.home);
    return '<div class="wp-card preg">' +
        '<div class="wtop"><span class="wk">PRE-GAME PROBABILITY</span>' +
          '<span class="wv">BEFORE ' + esc(startWord(base.league)) + '</span></div>' +
        '<div class="wp-nums">' +
          '<span><b>' + mp.away + '%</b> ' + teamLink(base, base.away, aText) + '</span>' +
          '<span><b>' + mp.home + '%</b> ' + teamLink(base, base.home, hText) + '</span>' +
        '</div>' +
        '<div class="wp-bar" style="--twa:' + aTint + ';--twh:' + hTint + '">' +
          '<div class="wp-a" style="width:' + mp.away + '%"></div>' +
          '<div class="wp-b" style="width:' + mp.home + '%"></div></div>' +
        '<div class="preg-note">' + (isFinal ? 'Closing moneyline' : 'Current moneyline') +
          ' ' + priceLine + ' · no in-game curve for this game</div>' +
        result +
      '</div>';
  }

  /* Live games only: the in-game curve, labelled with where it came from so a
     model line is never passed off as ESPN's own. */
  function liveProbCard(s, base, ev, g) {
    var series = probSeriesFor(s.id);
    if (!series.length) return '';
    var last = series[series.length - 1];
    var awayP = Math.round((100 - last) * 10) / 10;
    var homeP = Math.round(last * 10) / 10;
    var fromFeed = !!(g && g.winProb && g.winProb.length > 2) ||
      (DK.winProbSeries(s.id) || []).length > 2;

    var aTint = matchupTint(base.away);
    var hTint = matchupTint(base.home);
    var aText = textTint(base.away);
    var hText = textTint(base.home);
    return '<div class="wp-card">' +
        '<div class="wtop"><span class="wk">WIN PROBABILITY</span>' +
          '<span class="wv">LIVE</span></div>' +
        '<div class="wp-nums">' +
          '<span><b>' + awayP + '%</b> ' + teamLink(base, base.away, aText) + '</span>' +
          '<span><b>' + homeP + '%</b> ' + teamLink(base, base.home, hText) + '</span>' +
        '</div>' +
        '<div class="wp-bar" style="--twa:' + aTint + ';--twh:' + hTint + '">' +
          '<div class="wp-a" style="width:' + awayP + '%"></div>' +
          '<div class="wp-b" style="width:' + homeP + '%"></div></div>' +
        '<canvas class="wp-canvas wp-area" data-id="' + esc(s.id) + '" data-chart="big"></canvas>' +
        '<div class="wp-foot"><span>' + esc(startWord(base.league)) + '</span><span>NOW</span></div>' +
        '<div class="preg-note">' + (fromFeed ? 'Live from the ESPN feed' : 'Live model: score margin and time remaining') +
          ' · ' + esc(DK.clockLabel(base.status)) + ' · updates every 2s</div>' +
      '</div>';
  }

  /* ==================================================================
     PROPS
     Graded props for whoever is on screen. Every number comes from the
     player's real game log (see props.js); the app only decides which
     players belong to the game, team or matchup being looked at.
     ================================================================== */

  var propsCache = {};     /* league:id:matchup -> { list, at } */
  var propsPending = {};   /* league:id:matchup -> promise */
  var propsScrollY = 0;    /* scroll position of the props board */
  var dkTimer = null;      /* live DraftKings price poll for the open sheet */

  /* The real DraftKings markets for one player, keyed by the stat label the
     graded card uses (PTS, REB, SOG ...). Empty when the book posts no price. */
  function dkMarketsFor(prices, gameId, playerId) {
    var out = {};
    if (!prices || !prices.markets) return out;
    var rows = prices.markets[String(gameId) + ':' + String(playerId)] || [];
    rows.forEach(function (m) {
      (m.stats || [m.stat]).forEach(function (st) {
        if (st && !out[st]) out[st] = m;
      });
    });
    return out;
  }

  function propsFor(league, playerId, name, team, opponent, number, gameId, prices) {
    var key = [league, playerId, team, opponent, gameId].join(':');
    var markets = dkMarketsFor(prices, gameId, playerId);
    var hit = propsCache[key];
    /* A rebuilt card picks up moved lines and fresh prices from the cache
       window, so a reopened sheet never shows the older quote. */
    if (hit && Date.now() - hit.at < 30000) {
      var kept = [];
      hit.list.forEach(function (p) {
        var m = markets[p.label];
        if (!m || m.over == null || m.under == null) return;
        if (m.line !== p.line) PROPS.retarget(p, m.line);
        p.dk = m;
        kept.push(p);
      });
      hit.list = kept;
      return Promise.resolve(kept);
    }
    if (propsPending[key]) return propsPending[key];
    propsPending[key] = DK.API.player(league, playerId).then(function (data) {
      var lines = {};
      Object.keys(markets).forEach(function (st) { lines[st] = markets[st].line; });
      var list = PROPS.build(data, {
        id: playerId, gameId: gameId || '', name: name, team: team, opponent: opponent, league: league, number: number || ''
      }, lines);
      /* Only props with a real DraftKings line and both prices are shown; no
         model line or assumed price reaches the board. */
      list.forEach(function (p) { if (markets[p.label]) p.dk = markets[p.label]; });
      list = list.filter(function (p) {
        return !!(p.dk && p.dk.over != null && p.dk.under != null &&
          isFinite(Number(p.dk.over)) && isFinite(Number(p.dk.under)));
      });
      propsCache[key] = { list: list, at: Date.now() };
      delete propsPending[key];
      return list;
    }).catch(function (err) {
      delete propsPending[key];
      return [];
    });
    return propsPending[key];
  }

  /* One bundle of real DraftKings prices for every game on this sheet. The
     full card (full=1) carries every two-way player line, alternate line,
     milestone and player special, so the sheet lists them all. The same
     groups go into the Slip Hub store so every added leg refreshes live. */
  function dkPrices(league, ids) {
    if (!ids || !ids.length) return Promise.resolve(null);
    return Promise.all(ids.map(function (id) {
      return DK.API.dkProps(league, id, true).then(function (d) { return { id: id, data: d }; }, function () { return null; });
    })).then(function (results) {
      var groups = {}, offers = 0, updated = '', games = [], okAny = false;
      var hub = state.slipHub;
      results.forEach(function (r) {
        if (!r || !r.data) return;
        okAny = true;
        var gid = String(r.id);
        games.push(gid);
        var all = Array.isArray(r.data.all) ? r.data.all : [];
        if (window.DK && DK.trackDkOdds) DK.trackDkOdds(gid, all);
        groups[gid] = all;
        var gameOffers = 0;
        all.forEach(function (g) { gameOffers += (g.selections || []).length; });
        offers += gameOffers;
        if (String(r.data.updated || '') > updated) updated = String(r.data.updated || '');
        hub.markets[gid] = all;
        hub.updated[gid] = r.data.updated || '';
        hub.marketMeta[gid] = {
          groupCount: all.length, offerCount: gameOffers, empty: !!r.data.empty,
          truncated: !!r.data.truncated, at: Date.now()
        };
      });
      var s = state.sheet;
      if (s && s.type === 'props') {
        s.dkUpdated = updated;
        s.dkCount = offers;
        if (okAny) s.lastGoodAt = Date.now();
        /* A failed read must not stop the poll for a game that had prices. */
        if (games.length) s.dkGames = games;
      }
      if (!okAny) return { at: Date.now(), updated: updated, groups: groups, count: 0, empty: true, failed: true };
      return { at: Date.now(), updated: updated, groups: groups, count: offers, empty: offers === 0, failed: false };
    });
  }

  /* "12 · CHI" style label: the shirt number and club next to a player. */
  function playerTag(number, team) {
    var bits = [];
    if (number) bits.push('#' + number);
    if (team) bits.push(team);
    return bits.join(' · ');
  }

  /* Candidate players for a game: whoever is in the box score. */
  function playersInGame(g) {
    var out = [];
    if (!g || !g.boxPlayers) return out;
    g.boxPlayers.forEach(function (team) {
      var isHome = g.home && String(team.team.id) === String(g.home.id);
      var opp = isHome ? (g.away && g.away.abbr) : (g.home && g.home.abbr);
      team.groups.forEach(function (grp) {
        grp.athletes.forEach(function (p) {
          if (p.dnp || !p.id) return;
          out.push({ id: p.id, name: p.name, team: team.team.abbr, opponent: opp, number: p.jersey || '' });
        });
      });
    });
    return out;
  }

  function openProps(opts) {
    opts = opts || {};
    state.propDetail = null;
    state.sheet = {
      type: 'props',
      lastGoodAt: 0,
      scope: opts.scope || 'matchup',
      league: opts.league || state.stats.league,
      gameId: opts.gameId || null,
      teamId: opts.teamId || null,
      teamAbbr: opts.teamAbbr || '',
      title: opts.title || 'Player props',
      sub: opts.sub || '',
      players: opts.players || null,
      list: null,
      selKey: null,
      selPid: '',
      pdata: {},
      pdataLoading: {},
      pdataErr: {},
      gsel: {},
      sliders: {},
      cat: 'all',
      q: '',
      loading: true,
      error: null
    };
    renderProps();
    loadProps();
  }

  function propGameForTeam(league, id, abbr) {
    return DK.eventsFor(league).filter(function (e) {
      if (!e.status || e.status.state === 'final') return false;
      return [e.away, e.home].some(function (t) {
        return t && (id ? String(t.id) === String(id) : abbr && String(t.abbr).toUpperCase() === String(abbr).toUpperCase());
      });
    }).sort(function (a, b) { return new Date(a.date) - new Date(b.date); })[0] || null;
  }

  function gamePropCandidates(g, league) {
    if (!g || !g.status || g.status.state === 'final') return Promise.reject(new Error('Props require an upcoming or live game.'));
    var players = playersInGame(g);
    if (players.length) return Promise.resolve(players);
    var sides = [{ t: g.away, opp: g.home && g.home.abbr }, { t: g.home, opp: g.away && g.away.abbr }];
    if (sides.some(function (x) { return !x.t || !x.t.id; })) return Promise.reject(new Error('Game rosters are unavailable.'));
    return Promise.all(sides.map(function (side) {
      return DK.API.team(league, side.t.id, true).then(function (d) {
        if (d.rosterError) throw new Error('Roster unavailable: ' + d.rosterError);
        return (d.roster || []).filter(function (r) { return r.id && !r.injury; }).map(function (r) {
          return { id: r.id, name: r.name, team: side.t.abbr, opponent: side.opp, number: r.jersey };
        });
      });
    })).then(function (lists) {
      var interleaved = [];
      for (var i = 0; i < Math.max(lists[0].length, lists[1].length); i++) {
        if (lists[0][i]) interleaved.push(lists[0][i]);
        if (lists[1][i]) interleaved.push(lists[1][i]);
      }
      return interleaved;
    });
  }

  function gradeAvailable(s, players, gameId, prices) {
    if (!players.length) return Promise.resolve([]);
    var unique = {};
    players = players.filter(function (p) {
      if (!p.id || unique[p.id]) return false;
      unique[p.id] = true;
      return true;
    });
    var selected = [];
    function checkNext(offset) {
      if (offset >= players.length || selected.length >= 16) return Promise.resolve();
      var batch = players.slice(offset, offset + 20);
      return DK.API.propAvailability(s.league, batch.map(function (p) { return p.id; }), gameId).then(function (result) {
        var eligible = {};
        result.players.forEach(function (p) { if (p.eligible) eligible[p.id] = true; });
        batch.forEach(function (p) { if (eligible[p.id] && selected.length < 16) selected.push(p); });
        return checkNext(offset + batch.length);
      });
    }
    return checkNext(0).then(function () {
      return Promise.all(selected.map(function (p) {
        return propsFor(s.league, p.id, p.name, p.team, p.opponent, p.number, gameId, prices);
      }));
    });
  }

  function loadProps() {
    var s = state.sheet;
    if (!s || s.type !== 'props') return;
    var hub = state.slipHub;
    var ids;
    if (s.scope === 'player' && s.players && s.players.length) {
      var p = s.players[0];
      var game = propGameForTeam(s.league, p.teamId, p.team);
      if (!game) { s.loading = false; s.error = 'No current game found for this player.'; renderProps(); return; }
      ids = [String(game.id)];
    } else if (s.scope === 'team' && s.teamId) {
      var teamGame = propGameForTeam(s.league, s.teamId, s.teamAbbr);
      if (!teamGame) { s.loading = false; s.error = 'No current game found for this team.'; renderProps(); return; }
      ids = [String(teamGame.id)];
    } else if (s.scope === 'matchup' && s.gameId) {
      ids = [String(s.gameId)];
    } else if (s.scope === 'board') {
      var events = DK.eventsFor(s.league).filter(function (e) { return e.status.state !== 'final'; }).slice(0, 3);
      if (!events.length) { s.loading = false; s.error = 'No current games found.'; renderProps(); return; }
      ids = events.map(function (e) { return String(e.id); });
    } else {
      s.loading = false; s.error = 'Nothing to show here yet.'; renderProps(); return;
    }
    s.loading = true;
    s.error = null;
    dkPrices(s.league, ids).then(function (res) {
      if (res && res.failed) throw new Error('DraftKings player props are unavailable right now.');
      /* Resolve every athlete from both rosters so each card has a name and
         team tag, including players who have not played yet. */
      return Promise.all(ids.map(function (id) {
        var ev = DK.findEvent(id);
        var req = ev ? Promise.resolve(ev) : DK.refreshGame(s.league, id).catch(function () { return null; });
        return req.then(function (base) {
          if (!base) return null;
          return hubNamesForGame(s.league, base, null, {}).then(function (names) {
            if (s.scope === 'player' && s.players && s.players[0]) {
              var sp = s.players[0];
              var cur = names[String(sp.id)] || {};
              if (!cur.name && sp.name) names[String(sp.id)] = { id: sp.id, name: sp.name, team: sp.team || cur.team || '', number: sp.number || cur.number || '' };
            }
            hub.names[id] = names;
          });
        });
      }));
    }).then(function () {
      if (state.sheet !== s) return;
      s.loading = false;
      s.error = null;
      s.lastGoodAt = Date.now();
      renderProps();
      startDkPoll(s);
    }).catch(function (err) {
      if (state.sheet !== s) return;
      s.loading = false;
      s.error = err.message || 'DraftKings player props are unavailable right now.';
      renderProps();
    });
  }

  /* Prices move while a sheet is open, so the open books are re-read every
     15s (the route caches for 20s). Only the quote text is patched in place;
     when a line itself moves the hit rate and grade are recomputed from the
     same sample before the card is redrawn. */
  function stopDkPoll() {
    if (dkTimer) clearInterval(dkTimer);
    dkTimer = null;
  }

  function dkStamp(s) {
    if (!s || !s.dkCount) return '';
    var d = s.dkUpdated ? new Date(s.dkUpdated) : null;
    var when = d && !isNaN(d.getTime()) ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    return s.dkCount + ' DraftKings lines' + (when ? ' · priced ' + when : '');
  }

  function patchDkPrices(s) {
    var markets = {};
    (s.list || []).forEach(function (p) { if (p.dk) markets[p.playerId + '|' + p.label] = p.dk; });
    var nodes = sheetEl.querySelectorAll('[data-dk]');
    for (var i = 0; i < nodes.length; i++) {
      var m = markets[nodes[i].getAttribute('data-dk')];
      if (!m) continue;
      var o = nodes[i].querySelector('[data-dk-over]');
      var u = nodes[i].querySelector('[data-dk-under]');
      if (o) o.textContent = m.overText || '';
      if (u) u.textContent = m.underText || '';
    }
    var stamp = sheetEl.querySelector('[data-dk-stamp]');
    if (stamp) stamp.textContent = dkStamp(s);
    var pd = state.propDetail;
    if (pd && pd.dk) {
      var ao = sheetEl.querySelector('[data-dk-add-over]');
      var au = sheetEl.querySelector('[data-dk-add-under]');
      if (ao) ao.textContent = 'ADD OVER ' + (pd.dk.overText || '');
      if (au) au.textContent = 'ADD UNDER ' + (pd.dk.underText || '');
    }
  }

  function renderPropsKeepScroll() {
    renderProps(true);
  }

  function startDkPoll(s) {
    stopDkPoll();
    if (!s || s.type !== 'props' || !s.dkGames || !s.dkGames.length) return;
    dkTimer = setInterval(function () {
      if (state.sheet !== s) { stopDkPoll(); return; }
      dkPrices(s.league, s.dkGames).then(function (prices) {
        if (state.sheet !== s || s.type !== 'props' || !prices || prices.failed) return;
        renderProps(true);
      }).catch(function () {});
    }, 15000);
  }

  /* One button that adds a graded prop to the bet slip. Only a real
     DraftKings price is shown; there is no assumed fallback. */
  function propAddBtn(p, side, label) {
    if (!p.dk) return '';
    var isUnder = side === 'under';
    var price = isUnder ? p.dk.under : p.dk.over;
    if (price == null || !isFinite(Number(price)) || Number(price) === 0) return '';
    var priceText = isUnder ? (p.dk.underText || oddsLine(price)) : (p.dk.overText || oddsLine(price));
    return '<button class="prop-add-btn" type="button" data-action="prop-quick-add" data-side="' + side + '" ' +
      'data-player="' + esc(p.player) + '" data-id="' + esc(p.playerId) + '" data-game="' + esc(p.gameId) + '" data-label="' + esc(p.label) + '">' +
      '<span>' + esc(label) + '</span>' +
      '<b' + (isUnder ? ' data-dk-under' : ' data-dk-over') + '>' + esc(priceText) + '</b>' +
    '</button>';
  }

  /* The leg a graded prop becomes on the slip. It keeps the real DraftKings
     price, stays DraftKings-only and carries the identifiers the live price
     poll uses to update it while it is on the slip. */
  function propLeg(p, side) {
    var isUnder = side === 'under';
    var dk = p.dk;
    if (!dk) return null;
    var price = isUnder ? dk.under : dk.over;
    if (price == null || !isFinite(Number(price)) || Number(price) === 0) return null;
    price = Number(price);
    return {
      key: 'prop:' + p.gameId + ':' + p.playerId + ':' + p.label + (isUnder ? ':under' : ''),
      game: p.team + (p.opponent ? ' vs ' + p.opponent : ''),
      market: p.player + (isUnder ? ' under ' : ' over ') + p.lineText + ' ' + p.name + ' (DraftKings)',
      odds: price,
      dec: toDecimal(price),
      showOdds: true,
      kind: 'prop',
      estimated: false,
      onlyBook: 'dk',
      propGame: String(p.gameId),
      propId: String(p.playerId),
      propType: dk.type,
      propLine: dk.line,
      propSide: side
    };
  }

  /* The scoreboard: one row per prop, the four things that matter. */
  function propRow(p) {
    return '<div class="prop-card ' + esc(p.tone) + '" role="button" tabindex="0" ' +
        'data-action="open-prop" data-player="' + esc(p.player) + '" data-id="' + esc(p.playerId) + '" data-game="' + esc(p.gameId) + '" data-label="' + esc(p.label) + '">' +
      '<div class="prop-top">' +
        '<span class="prop-grade ' + esc(p.tone) + '">' + esc(p.grade) + '</span>' +
        '<span class="prop-who">' +
          '<b>' + esc(p.player) + '</b>' +
          '<em>' + esc(playerTag(p.number, p.team)) + ' · ' + esc(p.name) +
            (p.opponent ? ' vs ' + esc(p.opponent) : '') + '</em>' +
        '</span>' +
        '<span class="prop-line">' + esc(p.lineText) +
          (p.lineSource === 'DraftKings' ? '<em class="prop-src">DK</em>' : '') + '</span>' +
      '</div>' +
      '<div class="prop-bet" data-dk="' + esc(p.playerId + '|' + p.label) + '">' +
        '<div class="prop-bet-btns">' +
          propAddBtn(p, 'over', 'OVER') +
          propAddBtn(p, 'under', 'UNDER') +
        '</div>' +
        '<div class="prop-bet-src">DRAFTKINGS · TAP A PRICE TO ADD</div>' +
      '</div>' +
      '<div class="prop-facts">' +
        '<div class="pf"><span class="pf-k">PROJ</span><b>' + p.projection + '</b></div>' +
        '<div class="pf"><span class="pf-k">HIT</span><b>' + p.hit5 + '/' + p.of5 + '</b></div>' +
        '<div class="pf"><span class="pf-k">SAMPLE</span><b>' + p.of10 + '</b></div>' +
        '<div class="pf"><span class="pf-k">MATCHUP</span><b>' +
          (p.matchupGrade ? esc(p.matchupGrade) : 'NEW') + '</b></div>' +
      '</div>' +
      '<div class="prop-bars">' + p.values.slice(0, 10).reverse().map(function (v) {
        var h = Math.max(6, Math.min(100, (v / Math.max(p.line * 1.6, 1)) * 100));
        return '<i class="' + (v >= p.line ? 'on' : '') + '" style="height:' + h + '%" ' +
          'title="' + v + ' vs ' + esc(p.lineText) + '"></i>';
      }).join('') + '</div>' +
      '<div class="prop-read">' + esc(PROPS.read(p)) + '</div>' +
    '</div>';
  }

  /* Check availability once, then add the prop to the slip. Used by the
     OVER/UNDER and ADD buttons on every graded prop card. */
  function addPropLeg(pd, side, btn) {
    var propSheet = state.sheet;
    if (!pd || !propSheet || propSheet.type !== 'props' || propSheet.addPending) return;
    propSheet.addPending = true;
    if (btn) btn.disabled = true;
    toast('Checking player availability…');
    DK.API.propAvailability(pd.league, [pd.playerId], pd.gameId).then(function (result) {
      if (state.sheet !== propSheet) return;
      if (!result.players[0] || !result.players[0].eligible) {
        propSheet.list = propSheet.list.filter(function (item) { return item.playerId !== pd.playerId || item.gameId !== pd.gameId; });
        renderProps();
        toast('Prop withheld: ' + ((result.players[0] && result.players[0].reason) || 'availability unknown'));
        return;
      }
      var leg = propLeg(pd, side);
      if (!leg) { toast('DraftKings price is no longer available'); return; }
      if (state.slip.legs.some(function (l) { return l.key === leg.key; })) { toast('Already on the slip'); return; }
      var propSnap = slipSnapshot();
      var propGuard = addSlipLegGuard(leg);
      if (propGuard === 'conflict') {
        openSlipDrawer();
        render();
        toast('Same market already on the slip — choose Swap or Keep Existing');
        return;
      }
      hubTick();
      showSlipUndoToast(leg.market + ' added at ' + (side === 'under' ? (pd.dk.underText || oddsLine(leg.odds)) : (pd.dk.overText || oddsLine(leg.odds))) + ' · DraftKings price', propSnap);
      render();
    }).catch(function (err) {
      if (state.sheet === propSheet) toast('Availability check failed: ' + (err.message || 'try again'));
    }).finally(function () {
      propSheet.addPending = false;
      if (btn && btn.isConnected) btn.disabled = false;
    });
  }

  /* Group every DraftKings player market in the feed by player. Two-way over/
     under lines keep the feed order but alternate lines of one stat sit
     together; milestone thresholds (20+, 225+, ...) are sorted low to high;
     one-sided player specials hang off the athlete on the selection. */
  function propMarketOrder(list) {
    var first = {};
    list.forEach(function (g, i) { if (first[g.type] == null) first[g.type] = i; });
    return list.slice().sort(function (a, b) {
      if (a.type !== b.type) return (first[a.type] - first[b.type]);
      var al = a.line != null && isFinite(Number(a.line)) ? Number(a.line) : Infinity;
      var bl = b.line != null && isFinite(Number(b.line)) ? Number(b.line) : Infinity;
      return al - bl;
    });
  }

  function dkPlayerCards(s) {
    var hub = state.slipHub;
    var cards = [], byKey = {};
    (s.dkGames || []).forEach(function (gid, gi) {
      var groups = (hub.markets && hub.markets[gid]) || [];
      var ev = DK.findEvent(gid) || { id: gid, league: s.league, away: {}, home: {} };
      var names = (hub.names && hub.names[gid]) || {};
      function add(pid, kind, g, sel) {
        if (!pid) return;
        pid = String(pid);
        if (s.scope === 'player' && s.players && s.players[0] && pid !== String(s.players[0].id)) return;
        var who = names[pid] || {};
        if (s.scope === 'team' && s.teamAbbr) {
          if (String(who.team || '').toUpperCase() !== String(s.teamAbbr).toUpperCase()) return;
        }
        var key = gid + ':' + pid;
        var card = byKey[key];
        if (!card) {
          card = byKey[key] = {
            key: key, gid: gid, seq: gi, ev: ev, pid: pid,
            name: who.name || ('Athlete ' + pid), team: who.team || '',
            number: who.number || who.jersey || '', ou: [], ms: [], sp: []
          };
          cards.push(card);
        }
        if (kind === 'ou') card.ou.push(g);
        else if (kind === 'ms') card.ms.push(g);
        else card.sp.push({ g: g, sel: sel });
      }
      groups.forEach(function (g) {
        if (g.category === 'props' && g.format === 'ou' && g.entityType === 'athlete' && g.entityId) {
          add(g.entityId, 'ou', g, null);
        } else if (g.category === 'milestones' && g.entityType === 'athlete' && g.entityId) {
          add(g.entityId, 'ms', g, null);
        } else if ((g.category === 'specials' || g.format === 'single') && g.entityType === 'athlete') {
          (g.selections || []).forEach(function (sel) {
            add(sel.entityId || g.entityId, 'sp', g, sel);
          });
        }
      });
    });
    cards.sort(function (a, b) {
      if (a.seq !== b.seq) return a.seq - b.seq;
      var ev = a.ev || {};
      var sa = (ev.away && String(ev.away.abbr) === String(a.team)) ? 0 : ((ev.home && String(ev.home.abbr) === String(a.team)) ? 1 : 2);
      var sb = (ev.away && String(ev.away.abbr) === String(b.team)) ? 0 : ((ev.home && String(ev.home.abbr) === String(b.team)) ? 1 : 2);
      if (sa !== sb) return sa - sb;
      return a.name.localeCompare(b.name);
    });
    return cards;
  }

  function propValidSel(sel) {
    return !!(sel && sel.odds != null && isFinite(Number(sel.odds)) && Number(sel.odds) !== 0);
  }

  function propMarketName(type) {
    var key = emStatKeyFromType(type);
    var names = {
      PTS: 'Points', AST: 'Assists', REB: 'Rebounds', '3PM': '3-Pointers',
      STL: 'Steals', BLK: 'Blocks', TO: 'Turnovers',
      PRA: 'Pts + Reb + Ast', 'P+A': 'Pts + Ast', 'P+R': 'Pts + Reb',
      'A+R': 'Ast + Reb', 'STL+BLK': 'Stl + Blk', TD: 'Touchdowns',
      REC: 'Receptions', RECYDS: 'Rec Yards', PASS: 'Pass Yards', RUSH: 'Rush Yards'
    };
    if (names[key]) return names[key];
    var t = dkMarketLabel(type, 'props').replace(/^Total\s+/i, '').replace(/\s+/g, ' ').trim();
    return t || String(type || 'Prop');
  }

  function propShortType(type) {
    var key = emStatKeyFromType(type);
    var shorts = {
      PTS: 'PTS', AST: 'AST', REB: 'REB', '3PM': '3PM', STL: 'STL', BLK: 'BLK',
      TO: 'TO', PRA: 'PRA', 'P+A': 'P+A', 'P+R': 'P+R', 'A+R': 'A+R',
      'STL+BLK': 'STL+BLK', TD: 'TD', REC: 'REC', RECYDS: 'REC YDS',
      PASS: 'PASS YDS', RUSH: 'RUSH YDS'
    };
    return shorts[key] || propMarketName(type).toUpperCase();
  }

  function propCardPreview(card) {
    var bits = [], seen = {};
    propMarketOrder(card.ou).forEach(function (g) {
      if (bits.length >= 3 || seen[g.type]) return;
      var lt = g.lineText || (g.line != null ? String(g.line) : '');
      if (!lt) return;
      seen[g.type] = 1;
      bits.push(propShortType(g.type) + ' ' + lt);
    });
    if (!bits.length) {
      var ms = (card.ms || []).length;
      bits.push(ms ? ms + ' milestone market' + (ms === 1 ? '' : 's') : 'No O/U lines posted');
    }
    return bits.join(' · ');
  }

  function propCardCounts(card) {
    var c = { ou: 0, ms: 0, sp: 0, all: 0 };
    card.ou.forEach(function (g) { (g.selections || []).forEach(function (sel) { if (propValidSel(sel)) c.ou += 1; }); });
    card.ms.forEach(function (g) { (g.selections || []).forEach(function (sel) { if (propValidSel(sel)) c.ms += 1; }); });
    card.sp.forEach(function (it) { if (it && propValidSel(it.sel)) c.sp += 1; });
    c.all = c.ou + c.ms + c.sp;
    return c;
  }

  function propSlipBtn(ev, g, sel, label, cls, ariaLabel) {
    var key = 'dk:' + ev.id + ':' + g.key + ':' + sel.key;
    var on = false;
    state.slip.legs.forEach(function (l) { if (l.key === key) on = true; });
    var oddsTxt = sel.text || oddsLine(sel.odds);
    return '<button class="mk dk-sel ' + (cls || 'pp-ou-btn') + (on ? ' on' : '') + '" type="button"' +
      ' data-action="slip-dk-add" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) +
      '" data-market="' + esc(g.key) + '" data-sel="' + esc(sel.key) +
      '" aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + esc(ariaLabel || (label + ' at ' + oddsTxt)) + '">' +
      '<span class="dk-sel-l">' + esc(label) + '</span><i>' + esc(oddsTxt) + lineMoveSlot(ev.id, g.key, sel.key) + '</i></button>';
  }

  function propLoadLog(s, pid) {
    pid = String(pid || '');
    if (!s || !pid) return;
    if (!s.pdata) s.pdata = {};
    if (!s.pdataLoading) s.pdataLoading = {};
    if (!s.pdataErr) s.pdataErr = {};
    if (s.pdata[pid] || s.pdataLoading[pid] || s.pdataErr[pid]) return;
    s.pdataLoading[pid] = true;
    DK.API.player(s.league, pid, 10).then(function (d) {
      s.pdataLoading[pid] = false;
      s.pdata[pid] = d || { error: true };
      if (state.sheet === s && s.type === 'props' && String(s.selPid || '') === pid) renderProps(true);
    }).catch(function () {
      s.pdataLoading[pid] = false;
      s.pdataErr[pid] = true;
      if (state.sheet === s && s.type === 'props' && String(s.selPid || '') === pid) renderProps(true);
    });
  }

  function propLogPosition(log) {
    if (!log) return '';
    if (log.position) return String(log.position);
    var seasons = log.seasons || [];
    for (var i = seasons.length - 1; i >= 0; i--) {
      if (seasons[i] && seasons[i].position) return String(seasons[i].position);
    }
    return '';
  }

  function propNoVigProb(odds, oppOdds) {
    if (odds == null || oppOdds == null || !window.PROPS || !PROPS.calcNoVigEdge) return null;
    var nv = PROPS.calcNoVigEdge(odds, oppOdds, odds);
    return nv && nv.fairProb != null && isFinite(nv.fairProb) ? nv.fairProb : null;
  }

  function propHitReadout(s, pid, type, line, side, odds, milestone, oppOdds) {
    var fair = propNoVigProb(odds, oppOdds);
    var edgeWord = fair != null ? 'NO-VIG EDGE' : 'BE EDGE';
    var log = s.pdata && s.pdata[String(pid)];
    if (!log) {
      if (s.pdataLoading && s.pdataLoading[String(pid)]) return { hit: null, of: null, text: 'LOADING GAME LOG…' };
      return { hit: null, of: null, text: 'HIT — · ' + edgeWord + ' —' };
    }
    if (log.error) return { hit: null, of: null, text: 'HIT — · ' + edgeWord + ' —' };
    if (/1st|2nd|3rd|4th|quarter|half|period|qtr/i.test(String(type || ''))) {
      return { hit: null, of: null, text: 'SPLIT — · ' + edgeWord + ' —' };
    }
    var key = emStatKeyFromType(type);
    if (!key) return { hit: null, of: null, text: 'HIT — · ' + edgeWord + ' —' };
    var rows = emPlayerRows({ playerData: log, entity: { position: propLogPosition(log) } }, key);
    var ln = Number(line);
    if (!rows.length || !isFinite(ln)) return { hit: null, of: null, text: 'HIT — · ' + edgeWord + ' —' };
    var hit = 0;
    rows.forEach(function (r) {
      if (side === 'under') { if (r.v < ln) hit += 1; }
      else if (milestone ? r.v >= ln : r.v > ln) hit += 1;
    });
    var of = rows.length;
    var pct = Math.round((hit / of) * 100);
    var implied = fair;
    if (implied == null && window.PROPS && PROPS.breakEvenProb) implied = PROPS.breakEvenProb(odds);
    var edge = implied != null && isFinite(implied) ? Math.round((pct / 100 - implied) * 1000) / 10 : null;
    var txt = 'HIT ' + hit + '/' + of + ' (' + pct + '%)';
    if (edge != null) txt += ' · ' + edgeWord + ' ' + (edge >= 0 ? '+' : '') + edge + '%';
    return {
      hit: hit, of: of, pct: pct, edge: edge, edgeLabel: edgeWord,
      edgeKind: fair != null ? 'no-vig' : 'be', text: txt
    };
  }

  function propOuRowHTML(card, g, s) {
    var sels = (g.selections || []).filter(propValidSel);
    if (!sels.length) return '';
    var over = null, under = null;
    sels.forEach(function (sel) {
      var k = String(sel.key || sel.label || '').toLowerCase();
      if (k.indexOf('under') >= 0) under = sel;
      else if (k.indexOf('over') >= 0) over = sel;
    });
    if (!over && !under) { over = sels[0] || null; under = sels[1] || null; }
    var lineTxt = g.lineText ? String(g.lineText) : (g.line != null ? String(g.line) : '');
    var title = propMarketName(g.type);
    var ln = g.line != null ? Number(g.line) : emParseThreshold(lineTxt);
    var hit = propHitReadout(s, card.pid, g.type, ln, 'over', over && over.odds, false, under && under.odds);
    var hitTxt = hit && hit.hit != null ? hit.text : '';
    return '<div class="pp-ou-row">' +
      '<div class="pp-ou-info"><div class="pp-ou-name"><b>' + esc(title) + '</b>' +
        (lineTxt ? '<span>' + esc(lineTxt) + '</span>' : '') + '</div>' +
        (hitTxt ? '<em class="pp-ou-hit">' + esc(hitTxt) + '</em>' : '') + '</div>' +
      '<div class="pp-ou-acts">' +
        (over ? propSlipBtn(card.ev, g, over, 'OVER', 'pp-ou-btn', 'Over ' + lineTxt + ' ' + title + ' at ' + (over.text || oddsLine(over.odds))) : '') +
        (under ? propSlipBtn(card.ev, g, under, 'UNDER', 'pp-ou-btn', 'Under ' + lineTxt + ' ' + title + ' at ' + (under.text || oddsLine(under.odds))) : '') +
      '</div></div>';
  }

  function propMilestoneTitle(g) {
    var raw = String(g.type || 'Milestones').replace(/\s+/g, ' ').trim();
    if (/milestone/i.test(raw)) return raw;
    return (dkMarketLabel(raw, 'milestones') || raw) + ' Milestones';
  }

  function propMilestoneSels(g) {
    return (g.selections || []).filter(propValidSel).map(function (sel) {
      var ln = sel.line != null && isFinite(Number(sel.line)) ? Number(sel.line) : emParseThreshold(sel.lineText || sel.label);
      return {
        key: sel.key, label: sel.label || sel.lineText || '', line: ln,
        odds: Number(sel.odds), text: sel.text || oddsLine(sel.odds)
      };
    }).filter(function (sel) { return sel.key != null && isFinite(sel.odds); }).sort(function (a, b) {
      var al = a.line == null ? Infinity : a.line;
      var bl = b.line == null ? Infinity : b.line;
      return al - bl;
    });
  }

  function propMilestoneMatch(sels, key, line, label) {
    var i;
    if (key != null && key !== '') {
      for (i = 0; i < sels.length; i++) if (String(sels[i].key) === String(key)) return i;
    }
    if (line != null && isFinite(Number(line))) {
      var ln = Number(line);
      for (i = 0; i < sels.length; i++) {
        if (sels[i].line != null && isFinite(Number(sels[i].line)) && Math.abs(Number(sels[i].line) - ln) < 1e-9) return i;
      }
    }
    if (label != null && label !== '') {
      for (i = 0; i < sels.length; i++) if (String(sels[i].label) === String(label)) return i;
    }
    return -1;
  }

  function propMilestoneNearest(sels, line) {
    if (line == null || !isFinite(Number(line))) return -1;
    var ln = Number(line), best = -1, bestD = Infinity;
    sels.forEach(function (sel, i) {
      if (sel.line == null || !isFinite(Number(sel.line))) return;
      var d = Math.abs(Number(sel.line) - ln);
      if (d < bestD - 1e-9) { bestD = d; best = i; }
    });
    return best;
  }

  function propMilestoneDefault(card, g, sels, slideKey, s) {
    var stored = s.gsel && s.gsel[slideKey];
    if (stored != null) {
      var savedKey = null, savedLine = null, savedLabel = null;
      if (typeof stored === 'object') {
        if (stored.key != null) savedKey = stored.key;
        if (stored.line != null) savedLine = stored.line;
        if (stored.label != null) savedLabel = stored.label;
      } else {
        savedKey = stored;
        if (isFinite(Number(stored))) savedLine = Number(stored);
      }
      var savedIdx = propMilestoneMatch(sels, savedKey, savedLine, savedLabel);
      if (savedIdx >= 0) return savedIdx;
      var nearIdx = propMilestoneNearest(sels, savedLine);
      if (nearIdx >= 0) return nearIdx;
    }
    if (emIsFullGame(g.type)) {
      var key = emStatKeyFromType(g.type);
      var main = null;
      (card.ou || []).forEach(function (og) {
        if (main != null || emStatKeyFromType(og.type) !== key) return;
        var n = Number(og.line);
        if (isFinite(n)) main = n;
      });
      if (main != null) {
        var best = 0, bestD = Infinity;
        sels.forEach(function (sel, i) {
          if (sel.line == null || !isFinite(sel.line)) return;
          var d = Math.abs(sel.line - main);
          if (d < bestD) { bestD = d; best = i; }
        });
        return best;
      }
    }
    return Math.floor((sels.length - 1) / 2);
  }

  function propSliderLabel(info, sel) {
    return (sel.label || sel.lineText || '') + (info.abbr ? ' ' + info.abbr : '');
  }

  function propMilestoneSliderHTML(card, g, s) {
    var sels = propMilestoneSels(g);
    if (!sels.length) return '';
    var title = propMilestoneTitle(g);
    var abbr = emStatKeyFromType(g.type);
    var slideKey = 'ms|' + card.gid + '|' + g.key;
    var multi = sels.length > 1;
    var idx = multi ? propMilestoneDefault(card, g, sels, slideKey, s) : 0;
    var sel = sels[idx];
    var ln = sel.line;
    var oddsTxt = sel.text || oddsLine(sel.odds);
    var valTxt = propSliderLabel({ abbr: abbr }, sel);
    var hit = propHitReadout(s, card.pid, g.type, ln, 'over', sel.odds, true);
    var pct = multi ? (idx / (sels.length - 1)) * 100 : 0;
    if (multi) {
      s.sliders = s.sliders || {};
      s.sliders[slideKey] = {
        pid: String(card.pid), gid: String(card.gid), market: g.key,
        type: g.type, abbr: abbr, sels: sels
      };
    }
    var legKey = 'dk:' + card.gid + ':' + g.key + ':' + sel.key;
    var on = false;
    state.slip.legs.forEach(function (l) { if (l.key === legKey) on = true; });
    var btn = '<button class="mk dk-sel pp-add' + (on ? ' on' : '') + '" type="button"' +
      ' data-action="slip-dk-add" data-game="' + esc(card.gid) + '" data-league="' + esc(card.ev.league || s.league) +
      '" data-market="' + esc(g.key) + '" data-sel="' + esc(sel.key) + '" aria-pressed="' + (on ? 'true' : 'false') +
      '" aria-label="Add ' + esc(valTxt + ' at ' + oddsTxt + ' to slip') + '">' +
      '<span data-pp-add-label>+ SLIP</span><b data-pp-add-odds>' + esc(oddsTxt) + '</b></button>';
    var head = '<div class="pp-slide-head"><b>' + esc(title) + '</b><span>' + sels.length + ' line' + (sels.length === 1 ? '' : 's') + '</span></div>' +
      '<div class="pp-slide-read"><div><span class="pp-slide-k">THRESHOLD</span><b data-pp-val>' + esc(valTxt) + '</b></div>' +
        '<div class="pp-slide-oddsbox"><span class="pp-slide-k">DK ODDS</span><b data-pp-odds>' + esc(oddsTxt) + '</b>' + lineMoveSlot(card.gid, g.key, sel.key) + '</div></div>' +
      '<div class="pp-slide-hit" data-pp-hit>' + esc(hit.text) + '</div>';
    if (!multi) {
      return '<div class="pp-slide pp-slide-single" data-pp-slide="' + esc(slideKey) + '">' + head + btn + '</div>';
    }
    return '<div class="pp-slide" data-pp-slide="' + esc(slideKey) + '">' + head +
      '<div class="pp-slider"><div class="pp-track" aria-hidden="true"><i data-pp-fill style="width:' + pct.toFixed(1) + '%"></i></div>' +
        '<input class="pp-range" type="range" min="0" max="' + (sels.length - 1) + '" step="1" value="' + idx +
        '" aria-label="Scrub ' + esc(title) + ' threshold" aria-valuetext="' + esc(valTxt + ' at ' + oddsTxt) + '" /></div>' +
      '<div class="pp-slide-scale"><span>' + esc(sels[0].label) + '</span><span>' + esc(sels[sels.length - 1].label) + '</span></div>' +
      btn + '</div>';
  }

  function propSliderApply(s, wrap, idx) {
    var slideKey = wrap.getAttribute('data-pp-slide');
    var info = s.sliders && s.sliders[slideKey];
    if (!info || !info.sels.length) return;
    idx = Math.max(0, Math.min(info.sels.length - 1, Math.round(Number(idx) || 0)));
    var sel = info.sels[idx];
    if (!s.gsel) s.gsel = {};
    s.gsel[slideKey] = { key: sel.key, line: sel.line, label: sel.label };
    var ln = sel.line;
    var odds = Number(sel.odds);
    var oddsTxt = sel.text || oddsLine(odds);
    var valTxt = propSliderLabel(info, sel);
    var hit = propHitReadout(s, info.pid, info.type, ln, 'over', odds, true);
    var range = wrap.querySelector('.pp-range');
    if (range) {
      range.value = String(idx);
      range.setAttribute('value', String(idx));
      range.setAttribute('aria-valuetext', valTxt + ' at ' + oddsTxt);
    }
    var val = wrap.querySelector('[data-pp-val]');
    if (val) val.textContent = valTxt;
    var oddsEl = wrap.querySelector('[data-pp-odds]');
    if (oddsEl) oddsEl.textContent = oddsTxt;
    var hitEl = wrap.querySelector('[data-pp-hit]');
    if (hitEl) hitEl.textContent = hit.text;
    var fill = wrap.querySelector('[data-pp-fill]');
    if (fill) fill.style.width = (info.sels.length > 1 ? (idx / (info.sels.length - 1)) * 100 : 0).toFixed(1) + '%';
    var btn = wrap.querySelector('.pp-add');
    if (btn) {
      btn.setAttribute('data-sel', sel.key);
      btn.setAttribute('data-market', info.market);
      btn.setAttribute('data-game', info.gid);
      var legKey = 'dk:' + info.gid + ':' + info.market + ':' + sel.key;
      var on = false;
      state.slip.legs.forEach(function (l) { if (l.key === legKey) on = true; });
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.setAttribute('aria-label', 'Add ' + valTxt + ' at ' + oddsTxt + ' to slip');
      var lab = btn.querySelector('[data-pp-add-label]');
      if (lab) lab.textContent = '+ SLIP';
      var oo = btn.querySelector('[data-pp-add-odds]');
      if (oo) oo.textContent = oddsTxt;
    }
  }

  function propFocusValue(v) {
    return String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function propFocusSelector(el) {
    if (!el || !el.getAttribute) return '';
    if (el.classList && el.classList.contains('pp-player-name')) return '.pp-player-name';
    if (el.id) return '#' + el.id.replace(/([^\w-])/g, '\\$1');
    if (el.classList && el.classList.contains('pp-range')) {
      var wrap = el.closest ? el.closest('[data-pp-slide]') : null;
      var slide = wrap ? wrap.getAttribute('data-pp-slide') : '';
      return slide ? '[data-pp-slide="' + propFocusValue(slide) + '"] .pp-range' : '';
    }
    var act = el.getAttribute('data-action') || '';
    if (!act) return '';
    var sel = '[data-action="' + propFocusValue(act) + '"]';
    if (act === 'prop-cat') sel += '[data-v="' + propFocusValue(el.getAttribute('data-v') || '') + '"]';
    else if (act === 'prop-player') sel += '[data-key="' + propFocusValue(el.getAttribute('data-key') || '') + '"]';
    else if (act === 'slip-dk-add') {
      sel += '[data-game="' + propFocusValue(el.getAttribute('data-game') || '') + '"]' +
        '[data-market="' + propFocusValue(el.getAttribute('data-market') || '') + '"]' +
        '[data-sel="' + propFocusValue(el.getAttribute('data-sel') || '') + '"]';
    }
    return sel;
  }

  function renderProps(keepScroll) {
    var s = state.sheet;
    if (!s || s.type !== 'props') return;
    var body = '';
    var cards = [];
    var counts = { all: 0, ou: 0, ms: 0, sp: 0 };

    if (!s.loading && !s.error) {
      cards = dkPlayerCards(s);
      cards.forEach(function (c) {
        var cc = propCardCounts(c);
        counts.ou += cc.ou;
        counts.ms += cc.ms;
        counts.sp += cc.sp;
      });
      counts.all = counts.ou + counts.ms + counts.sp;
    }

    if (s.loading) {
      body = '<div class="skeleton-row"><span></span><span></span><span></span></div>' +
        '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:11px">' +
        'Loading every DraftKings player market for this game…</p></div>';
    } else if (s.error) {
      body = recoveryCard({
        kind: 'props', error: s.error, lastKnown: s.lastGoodAt || s.dkUpdated || 0,
        action: 'props-retry', kicker: 'PLAYER PROPS'
      });
    } else if (!cards.length) {
      body = recoveryCard({
        kind: 'props', lastKnown: s.lastGoodAt || s.dkUpdated || 0,
        action: 'props-retry', kicker: 'NO POSTED PLAYER PROPS'
      });
    } else {
      var selCard = null;
      var selKey = s.selKey || '';
      if (selKey) cards.forEach(function (c) { if (!selCard && c.key === selKey) selCard = c; });
      if (!selCard && s.scope === 'player' && s.players && s.players[0]) {
        var autoPid = String(s.players[0].id);
        cards.forEach(function (c) { if (!selCard && String(c.pid) === autoPid) selCard = c; });
      }
      if (!selCard) {
        var q = String(s.q || '').trim().toLowerCase();
        var shownCards = cards.filter(function (card) {
          if (!q) return true;
          var hay = (card.name + ' ' + card.team + ' ' + card.number + ' ' + propCardPreview(card)).toLowerCase();
          return hay.indexOf(q) >= 0;
        });
        var rows = shownCards.map(function (card) {
          var tag = playerTag(card.number, card.team);
          return '<button class="pp-prow" type="button" data-action="prop-player" data-key="' + esc(card.key) +
              '" data-player="' + esc(card.pid) + '" data-league="' + esc(s.league) + '">' +
            '<span class="pp-pav" aria-hidden="true">' + esc(initials(card.name || '?')) + '</span>' +
            '<span class="pp-pmain"><span class="pp-ptop"><b>' + esc(card.name) + '</b>' +
              (tag ? '<em>' + esc(tag) + '</em>' : '') + '</span>' +
              '<span class="pp-pprev">' + esc(propCardPreview(card)) + '</span></span>' +
            '<span class="pp-pgo" aria-hidden="true">›</span></button>';
        }).join('');
        body = '<div class="pp-list-wrap">' +
          '<p class="pp-note">Pick a player first. Their DraftKings lines and milestones open next.</p>' +
          '<input id="propSearch" class="dk-search" type="search" placeholder="Search players" value="' + esc(s.q || '') +
            '" autocomplete="off" aria-label="Search players" />' +
          '<div class="pp-meta">' + cards.length + ' player' + (cards.length === 1 ? '' : 's') + ' · ' + counts.all +
            ' DraftKings bets' + (s.dkUpdated ? ' · priced ' + esc(hubStamp(s.dkUpdated)) : '') + ' · refreshes every 15s</div>' +
          '<div class="pp-list">' + (rows || '<div class="empty">No players match that search.</div>') + '</div></div>';
      } else {
        s.selKey = selCard.key;
        s.selPid = String(selCard.pid);
        propLoadLog(s, s.selPid);
        var cc = propCardCounts(selCard);
        var cat = s.cat || 'all';
        var chips = '<div class="pp-cats" role="group" aria-label="Filter player props">' + [
          ['all', 'ALL', cc.all], ['ou', 'O/U', cc.ou],
          ['ms', 'MILESTONES', cc.ms], ['sp', 'SPECIALS', cc.sp]
        ].map(function (c) {
          return '<button class="pill' + (cat === c[0] ? ' active' : '') + '" type="button" aria-pressed="' + (cat === c[0] ? 'true' : 'false') + '" data-action="prop-cat" data-v="' + c[0] + '">' +
            esc(c[1]) + (c[2] ? ' ' + c[2] : '') + '</button>';
        }).join('') + '</div>';
        var sec = [];
        if (cat === 'all' || cat === 'ou') {
          var ouRows = propMarketOrder(selCard.ou).map(function (g) { return propOuRowHTML(selCard, g, s); }).join('');
          if (ouRows) {
            sec.push('<div class="pp-sec"><div class="pp-sec-head"><b>OVER / UNDER</b><span>' +
              selCard.ou.length + ' line' + (selCard.ou.length === 1 ? '' : 's') + '</span></div><div class="pp-ou-list">' + ouRows + '</div></div>');
          }
        }
        if (cat === 'all' || cat === 'ms') {
          s.sliders = {};
          var msList = selCard.ms.slice().sort(function (a, b) {
            return (emIsFullGame(a.type) ? 0 : 1) - (emIsFullGame(b.type) ? 0 : 1);
          });
          var msHtml = msList.map(function (g) { return propMilestoneSliderHTML(selCard, g, s); }).join('');
          if (msHtml) {
            sec.push('<div class="pp-sec"><div class="pp-sec-head"><b>ALTERNATE LINES &amp; MILESTONES</b><span>' +
              msList.length + ' market' + (msList.length === 1 ? '' : 's') + '</span></div><div class="pp-slides">' + msHtml + '</div></div>');
          }
        }
        if (cat === 'all' || cat === 'sp') {
          var spRows = selCard.sp.map(function (it) {
            var g = it.g, sel = it.sel;
            if (!propValidSel(sel)) return '';
            var title = g.type || 'Player special';
            return '<div class="pp-ou-row"><div class="pp-ou-info"><div class="pp-ou-name"><b>' + esc(title) +
              '</b></div><em class="pp-ou-hit">Player special</em></div><div class="pp-ou-acts">' +
              propSlipBtn(selCard.ev, g, sel, '+ SLIP', 'pp-sp-btn', 'Add ' + title + ' at ' + (sel.text || oddsLine(sel.odds)) + ' to slip') +
              '</div></div>';
          }).join('');
          if (spRows) {
            sec.push('<div class="pp-sec"><div class="pp-sec-head"><b>PLAYER SPECIALS</b><span>' +
              selCard.sp.length + ' bet' + (selCard.sp.length === 1 ? '' : 's') + '</span></div><div class="pp-ou-list">' + spRows + '</div></div>');
          }
        }
        var tag = playerTag(selCard.number, selCard.team);
        body = '<div class="pp-player-bar"><button class="pp-back" type="button" data-action="prop-players" aria-label="Back to players">← Players</button>' +
          '<div class="pp-player-who"><h2 class="pp-player-name" tabindex="-1">' + esc(selCard.name) + '</h2>' + (tag ? '<em>' + esc(tag) + '</em>' : '') + '</div></div>' +
          chips + (sec.join('') || '<div class="empty">No player props match that filter.</div>');
      }
    }

    var html = shell(esc(s.title), esc(s.sub || lgOf(s.league).name + ' · DraftKings player props'),
      '<div class="dk-sheet" data-props-sheet>' + body + '</div>');
    if (!sheetEl.querySelector('[data-props-sheet]')) {
      openSheet(html);
      return;
    }
    if (sheetEl.__sig === html) { s.focusNext = ''; return; }
    var prevBody = sheetEl.querySelector('.sheet-body');
    var y = prevBody ? prevBody.scrollTop : 0;
    var active = document.activeElement;
    var typing = active && active.id === 'propSearch';
    var caret = typing && typeof active.selectionStart === 'number' ? active.selectionStart : null;
    var restoreSel = (!typing && active && active !== document.body && sheetEl.contains(active)) ? propFocusSelector(active) : '';
    var focusNext = s.focusNext || '';
    s.focusNext = '';
    sheetEl.__sig = html;
    /* Patch live price changes into the existing nodes so logos and the
       player rows keep their place and stay sharp. */
    if (sheetEl.children.length) morphHtml(sheetEl, html);
    else sheetEl.innerHTML = html;
    var nb = sheetEl.querySelector('.sheet-body');
    if (nb) nb.scrollTop = keepScroll ? y : 0;
    if (typing) {
      var inp = document.getElementById('propSearch');
      if (inp) {
        inp.focus();
        if (caret != null) { try { inp.setSelectionRange(caret, caret); } catch (e) {} }
      }
    } else if (focusNext === 'player') {
      var ph = sheetEl.querySelector('.pp-player-name');
      if (ph) { try { ph.focus({ preventScroll: true }); } catch (e) { ph.focus(); } }
    } else if (focusNext.indexOf('row:') === 0) {
      var wantKey = focusNext.slice(4);
      var prs = sheetEl.querySelectorAll('.pp-prow');
      var targetRow = null;
      for (var pri = 0; pri < prs.length; pri++) {
        if (prs[pri].getAttribute('data-key') === wantKey) { targetRow = prs[pri]; break; }
      }
      if (!targetRow && prs.length) targetRow = prs[0];
      if (targetRow) { try { targetRow.focus({ preventScroll: true }); } catch (e) { targetRow.focus(); } }
    } else if (restoreSel) {
      var rf = sheetEl.querySelector(restoreSel);
      if (rf) { try { rf.focus({ preventScroll: true }); } catch (e) { rf.focus(); } }
    }
  }

  function propsBackToList() {
    var s = state.sheet;
    if (!s || s.type !== 'props' || !s.selKey) return false;
    rememberSheetScroll(s);
    var backKey = s.selKey || '';
    s.selKey = null;
    s.selPid = '';
    s.cat = 'all';
    s.focusNext = backKey ? 'row:' + backKey : '';
    renderProps();
    restoreSheetScrollFor(sheetNavKey(s));
    return true;
  }

  /* One prop in full: the game-by-game bars and the exact maths. */
  function openPropDetail(name, label, playerId, gameId) {
    var s = state.sheet;
    var list = (s && s.list) || [];
    var p = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].playerId === playerId && list[i].gameId === gameId && list[i].label === label) { p = list[i]; break; }
    }
    if (!p) { toast('That prop is no longer on the board'); return; }
    var request = s.propRequest = (s.propRequest || 0) + 1;
    var body = sheetEl.querySelector('.sheet-body');
    propsScrollY = body ? body.scrollTop : 0;
    toast('Checking player availability…');
    DK.API.propAvailability(p.league, [p.playerId], p.gameId).then(function (result) {
      if (state.sheet !== s || s.propRequest !== request) return;
      if (!result.players[0] || !result.players[0].eligible) {
        s.list = s.list.filter(function (item) { return item.playerId !== p.playerId || item.gameId !== p.gameId; });
        renderProps();
        toast('Prop withheld: ' + ((result.players[0] && result.players[0].reason) || 'availability unknown'));
        return;
      }
      state.propDetail = p;
      renderPropDetail();
    }).catch(function (err) {
      if (state.sheet === s && s.propRequest === request) toast('Availability check failed: ' + (err.message || 'try again'));
    });
  }

  function renderPropDetail() {
    var p = state.propDetail;
    if (!p) return;
    var max = Math.max.apply(null, p.values.concat([p.line]));
    var bars = p.values.slice().reverse().map(function (v, i) {
      var h = Math.max(8, Math.round((v / (max || 1)) * 100));
      return '<div class="pd-bar">' +
        '<i class="' + (v >= p.line ? 'on' : '') + '" style="height:' + h + '%"></i>' +
        '<b>' + v + '</b></div>';
    }).join('');

    var body = '<div class="wrap" style="padding-bottom:8px">' +
        '<p class="muted" style="font-size:11.5px;margin:0">' + esc(playerTag(p.number, p.team)) +
          (p.opponent ? ' vs ' + esc(p.opponent) : '') + ' · ' + esc(lgOf(p.league).name) + '</p></div>' +
      '<div class="pd-head">' +
        '<span class="prop-grade ' + esc(p.tone) + '">' + esc(p.grade) + '</span>' +
        '<div><div class="pd-name">' + esc(p.player) + '</div>' +
          '<div class="pd-market">' + esc(p.name) + ' over ' + esc(p.lineText) + ' · DraftKings</div></div>' +
      '</div>' +
      (p.dk
        ? '<div class="prop-price" data-dk="' + esc(p.playerId + '|' + p.label) + '" style="margin:0 16px 12px">' +
            '<span class="pp-o">OVER <b data-dk-over>' + esc(p.dk.overText || '') + '</b></span>' +
            '<span class="pp-u">UNDER <b data-dk-under>' + esc(p.dk.underText || '') + '</b></span>' +
            '<span class="pp-src">DRAFTKINGS</span></div>'
        : '<div class="empty" style="margin:0 16px 12px">No DraftKings price for this prop right now.</div>') +
      '<div class="prop-kpis">' +
        '<div class="pk"><span>PROJECTION</span><b>' + p.projection + '</b></div>' +
        '<div class="pk"><span>SEASON AVG</span><b>' + p.seasonAvg + '</b></div>' +
        '<div class="pk"><span>EDGE</span><b style="color:' + (p.edge >= 0 ? 'var(--mint)' : 'var(--red)') + '">' +
          (p.edge >= 0 ? '+' : '') + p.edge + '</b></div>' +
      '</div>' +
      '<div class="lb-head"><span class="t">GAME BY GAME</span>' +
        '<span class="s">LAST ' + p.of10 + ' · LINE ' + esc(p.lineText) + '</span></div>' +
      '<div class="pd-bars">' + bars + '</div>' +
      '<div class="lb-list" style="margin:14px 16px 0">' +
        '<div class="lb-row"><span class="lb-who"><span class="lb-name">Hit rate, last ' + p.of5 + '</span>' +
          '<span class="lb-meta">cleared ' + esc(p.lineText) + ' · most recent</span></span>' +
          '<span class="lb-val">' + p.hit5 + '/' + p.of5 + '</span></div>' +
        '<div class="lb-row"><span class="lb-who"><span class="lb-name">Hit rate, last ' + p.of10 + '</span>' +
          '<span class="lb-meta">cleared ' + esc(p.lineText) + ' · whole sample</span></span>' +
          '<span class="lb-val">' + p.hit10 + '/' + p.of10 + '</span></div>' +
        '<div class="lb-row"><span class="lb-who"><span class="lb-name">Consistency</span>' +
          '<span class="lb-meta">game-to-game spread</span></span>' +
          '<span class="lb-val">' + p.consistency + '%</span></div>' +
        '<div class="lb-row"><span class="lb-who"><span class="lb-name">Matchup grade</span>' +
          '<span class="lb-meta">' + (p.matchupDelta == null
            ? 'no prior games against ' + esc(p.opponent || 'this opponent')
            : (p.matchupDelta >= 0 ? '+' : '') + p.matchupDelta + ' vs ' + esc(p.opponent) +
              ' in ' + p.vsOppGames + (p.vsOppGames === 1 ? ' game' : ' games')) + '</span></span>' +
          '<span class="lb-val">' + (p.matchupGrade ? esc(p.matchupGrade) : 'NEW') + '</span></div>' +
      '</div>' +
      '<div class="prop-read" style="margin:14px 16px 0">' + esc(PROPS.read(p)) + '</div>' +
      '<div class="wrap" style="margin-top:14px;display:flex;gap:8px">' +
        (p.dk
          ? '<button class="btn primary" style="flex:1" type="button" data-action="prop-quick-add" data-side="over" ' +
              'data-player="' + esc(p.player) + '" data-id="' + esc(p.playerId) + '" data-game="' + esc(p.gameId) + '" data-label="' + esc(p.label) + '">' +
              '<span data-dk-add-over>ADD OVER ' + esc(p.dk.overText || '') + '</span></button>' +
            '<button class="btn primary" style="flex:1" type="button" data-action="prop-quick-add" data-side="under" ' +
              'data-player="' + esc(p.player) + '" data-id="' + esc(p.playerId) + '" data-game="' + esc(p.gameId) + '" data-label="' + esc(p.label) + '">' +
              '<span data-dk-add-under>ADD UNDER ' + esc(p.dk.underText || '') + '</span></button>'
          : '') +
      '</div>' +
      '<div class="wrap" style="margin-top:8px"><button class="btn wide" type="button" data-action="close-sheet">DONE</button></div>' +
      '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px;line-height:1.5">' +
        'The line and the over/under price shown are DraftKings quotes from ESPN\'s odds feed, refreshed every 15 seconds while this sheet is open. Availability can change; check official lineups.</p></div>';

    openSheet(shell(esc(p.player), esc(p.name) + ' · graded prop', body));
  }

  function renderGameSheet(keepScroll) {
    var s = state.sheet;
    if (!s || s.type !== 'game') return;
    var scrollTop = 0;
    var bodyEl = sheetEl.querySelector('.sheet-body');
    if (keepScroll && bodyEl) scrollTop = bodyEl.scrollTop;

    var g = DK.store.games[s.id];
    var ev = DK.findEvent(s.id);
    var base = g || ev;

    /* A past or future matchup is not on the live board, so there is nothing
       to draw until its detail arrives. Show the sheet with a placeholder
       rather than closing it, or every archived game would look like a dead
       tap. */
    if (!base) {
      if (s.loading) {
        sheetEl.innerHTML = '<div class="sheet-grab"></div>' +
          '<button class="sheet-back gh-back" data-action="sheet-back" aria-label="Back">‹</button>' +
          '<button class="sheet-x gh-x" data-action="close-sheet" aria-label="Close">✕</button>' +
          '<div class="sheet-body"><div class="game-head">' +
            '<div class="gh-k">' + leagueLogo(s.league, 'xs') + '<span>' + esc(lgOf(s.league).name) + '</span></div>' +
            '<h2 class="gh-title">' + esc(s.name || 'Loading matchup…') + '</h2>' +
            '<div class="gh-note">Pulling the box score, lines and analytics for this game.</div>' +
          '</div><div class="skeleton-row"><span></span><span></span><span></span></div></div>';
        sheetTransitionHistory(s);
        sheetEl.__sig = null;
        sheetRoot.classList.add('open');
        sheetRoot.setAttribute('aria-hidden', 'false');
        sheetRoot.setAttribute('data-sheet', s.type);
        state.sheetActive = s;
        return;
      }
      closeSheet();
      toast(s.error ? 'Matchup unavailable: ' + s.error : 'That matchup is no longer available');
      return;
    }
    var L = lgOf(s.league || base.league);
    var away = base.away, home = base.home;
    /* The summary feed drops the W-L record on some events, so fall back to the
       board entry for this game. */
    var recAway = (away && away.record) || (ev && ev.away && ev.away.record) || '';
    var recHome = (home && home.record) || (ev && ev.home && ev.home.record) || '';
    var isLive = base.status.state === 'live';
    var isUp = base.status.state === 'up';

    /* One centred head, the way the reference sheet reads: the matchup name,
       the state, the two scores with their marks outside, then the line. */
    function headSide(t, cls) {
      var mark = logoImg(t.logo, 'gh-logo', t.abbr);
      var ab = '<b class="gh-ab">' + esc(t.abbr) + '</b>';
      var sc = '<b class="gh-sc">' + (t.score == null ? '–' : t.score) + '</b>';
      /* Marks sit outside and the two scores meet in the middle, the way the
         reference sheet lays them out. */
      return '<span class="gh-side ' + cls + '" role="button" tabindex="0" data-action="open-team" data-id="' + esc(t.id) +
          '" data-abbr="' + esc(t.abbr) + '" data-league="' + esc(base.league || s.league) +
          '" data-name="' + esc(t.name || t.abbr) + '">' +
        (cls === 'away' ? mark + ab + sc : sc + ab + mark) +
      '</span>';
    }
    var head = '<div class="game-head">' +
        '<h2 class="gh-title">' +
          '<span class="lname" style="color:' + textTint(away) + '" role="button" tabindex="0" data-action="open-team" data-id="' + esc(away.id) +
            '" data-abbr="' + esc(away.abbr) + '" data-league="' + esc(base.league || s.league) +
            '" data-name="' + esc(away.name || away.abbr) + '">' + esc(away.name || away.abbr) + '</span>' +
          ' @ ' +
          '<span class="lname" style="color:' + textTint(home) + '" role="button" tabindex="0" data-action="open-team" data-id="' + esc(home.id) +
            '" data-abbr="' + esc(home.abbr) + '" data-league="' + esc(base.league || s.league) +
            '" data-name="' + esc(home.name || home.abbr) + '">' + esc(home.name || home.abbr) + '</span>' +
        '</h2>' +
                  '<div class="gh-state"><span class="gh-badge' + (isLive ? ' is-live' : '') + '">' +
          (isLive ? '<i></i>LIVE · ' + esc(DK.clockLabel(base.status))
            : base.status.state === 'final' ? 'FINAL' : esc(DK.clockLabel(base.status))) +
        '</span>' + (isLive ? freshPillHTML(liveFreshStamp(base || ev), 'gh-fresh') : '') + emEventLockBadge(ev || base) + '</div>' +
        '<div class="gh-score">' + headSide(away, 'away') +
          '<span class="gh-dash">–</span>' + headSide(home, 'home') + '</div>' +
        '<div class="gh-meta">' + leagueLogo(base.league || s.league, 'xs') +
          '<span>' + esc(L.name) + '</span>' +
          /* The season records sit here, out of the score row, so the two
             numbers meet in the middle the way the reference reads. */
          ((recAway || recHome)
            ? '<span class="gh-dot">·</span><span>' +
              (recAway ? esc(away.abbr) + ' ' + esc(recAway) : '') +
              (recAway && recHome ? ' · ' : '') +
              (recHome ? esc(home.abbr) + ' ' + esc(recHome) : '') + '</span>'
            : '') +
          (function () {
            var bc = base.broadcast || (ev && ev.broadcast) || '';
            var vn = base.venue || (ev && ev.venue) || '';
            return (bc ? '<span class="gh-dot">·</span><span>' + esc(bc) + '</span>' : '') +
              (vn ? '<span class="gh-dot">·</span><span>' + esc(vn) + '</span>' : '');
          })() +
        '</div>' +
      '</div>';

    var o = firstOdds(g, ev);
    /* A close is graded by the summary as well as by the board. Reading only
       the board entry told a finished game "no closing line" while the same
       card showed the closing spread and total above the notice. */
    var closeLine = (g && g.lineResult) || (ev && ev.lineResult) || null;
    var lAway = o && o.awaySpread;
    var lHome = o && o.homeSpread;
    var lTotal = o && o.total;
    var lineCard = '<div class="line-card">' +
        '<div class="lk">' + leagueLogo(base.league || s.league, 'xs') +
          (isLive ? 'TEAM BETS · LIVE DRAFTKINGS LINE' : isUp ? 'TEAM BETS · DRAFTKINGS LINE' : 'TEAM BETS · FINAL LINE · BEFORE ' + esc(startWord(base.league))) +
          (isLive ? '<span class="badge b-green" style="margin-left:auto">UPDATES LIVE</span>' : '') +
          (base.status.state === 'final' && !closeLine
            ? '<span class="lk-flag" style="margin-left:auto">No closing line yet</span>' : '') +
        '</div>' +
        '<div class="line-grid">' +
          '<div class="line-cell"><div class="cl">AWAY</div>' +
            '<div class="cl lname" role="button" tabindex="0" style="color:' + textTint(away) + ';margin-top:2px" data-action="open-team" data-id="' + esc(away.id) +
              '" data-abbr="' + esc(away.abbr) + '" data-league="' + esc(base.league || s.league) +
              '" data-name="' + esc(away.name || away.abbr) + '">' + esc(away.abbr) + '</div>' +
            '<div class="cv">' + oddsLine(lAway) + '</div>' +
            '<div class="cl" style="color:var(--gold)">' + oddsLine(o && o.awaySpreadOdds) + '</div></div>' +
          '<div class="line-cell mid"><div class="cl">TOTAL</div>' +
            '<div class="cv">' + (lTotal != null ? lTotal : '—') + '</div>' +
            '<div class="cl" style="color:var(--gold)">O ' + oddsLine(o && o.overOdds) + ' / U ' + oddsLine(o && o.underOdds) + '</div></div>' +
          '<div class="line-cell"><div class="cl">HOME</div>' +
            '<div class="cl lname" role="button" tabindex="0" style="color:' + textTint(home) + ';margin-top:2px" data-action="open-team" data-id="' + esc(home.id) +
              '" data-abbr="' + esc(home.abbr) + '" data-league="' + esc(base.league || s.league) +
              '" data-name="' + esc(home.name || home.abbr) + '">' + esc(home.abbr) + '</div>' +
            '<div class="cv">' + oddsLine(lHome) + '</div>' +
            '<div class="cl" style="color:var(--gold)">' + oddsLine(o && o.homeSpreadOdds) + '</div></div>' +
        '</div>' +
        '<div class="line-ml">' +
          '<span class="ml-k">MONEYLINE</span>' +
          '<b>' + esc(away.abbr) + ' ' + oddsLine(o && o.awayML) + '</b>' +
          '<b>' + esc(home.abbr) + ' ' + oddsLine(o && o.homeML) + '</b>' +
        '</div>' +
        (base.status.state === 'final' && !closeLine
          ? '<div class="lk-pend"><b>Closing line · not captured</b>' +
            '<i>This game has a final score but no captured close, so it stays out of the ATS, totals and cover-strip records. Nothing is back-filled from the final score: the regular season numbers keep grading only the games the feed priced.</i></div>'
          : '') +
        '<div class="preg-note">' + (isLive ? 'DraftKings live odds · refreshes every 2s'
          : isUp ? 'DraftKings odds · refreshes with the feed'
          : 'DraftKings closing odds from ESPN') + '</div>' +
      '</div>';

    var wpCard = isLive ? liveProbCard(s, base, ev, g) : preGameCard(base, ev, g, o, L);
    if (isLive && !wpCard) wpCard = '';

    /* MATCHUP opens first, so it starts with three plain shortcuts for the
       things readers look for: team bets, team stats and player props. The
       team links and the line card follow them without extra copy. */
    var hub = matchupHubEntry(base, s);
    var cmp = compareEntry(base, s);
    var links = (hub || cmp) ? '<div class="gh-links">' + hub + cmp + '</div>' : '';
    var headCards = gameGuideHTML(base, s) + links + lineCard + wpCard + conditionsCard(base, ev);
    var content = head + gameNav(s) +
      (s.error ? '<div class="banner" style="margin:10px 16px">' + esc(s.error) +
        ' <button class="btn sm" data-action="game-retry">RETRY</button></div>' : '') +
      '<div class="gtab-body">' +
        (s.loading && !g ? '<div class="skeleton-row"><span></span><span></span><span></span></div>' : gameTabHTML(s, g, ev, base, headCards)) +
      '</div>';

    var sheetHTML = '<div class="sheet-grab"></div>' +
      '<button class="sheet-back gh-back" data-action="sheet-back" aria-label="Back">‹</button>' +
      '<button class="sheet-x gh-x" data-action="close-sheet" aria-label="Close">✕</button>' +
      '<div class="sheet-body">' + content + '</div>';
    /* The board poll calls this every 2.5s. When the page the reader is on
       has the same HTML, keep the nodes that are already there: a full
       rebuild re-decoded every logo and restarted the charts, which read as
       a flicker on a slow screen. */
    var sameSheet = keepScroll && sheetEl.__sig === sheetHTML;
    /* An open sheet gets its new clock, score or price patched into the
       existing nodes; replacing the whole sheet re-decoded its logos and
       re-created its chart every 2.5s. A fresh open still writes the HTML. */
    var hadSheet = keepScroll && sheetEl.__sig != null && sheetEl.children.length > 0;
    sheetEl.__sig = sheetHTML;
    if (!sameSheet) {
      if (hadSheet) morphHtml(sheetEl, sheetHTML);
      else sheetEl.innerHTML = sheetHTML;
      mountCharts(sheetEl);
    }
    sheetTransitionHistory(s);
    sheetRoot.classList.add('open');
    sheetRoot.setAttribute('aria-hidden', 'false');
    sheetRoot.setAttribute('data-sheet', s.type);
    state.sheetActive = s;
    var nb = sheetEl.querySelector('.sheet-body');
    if (nb && !sameSheet) nb.scrollTop = keepScroll ? scrollTop : 0;
  }

  /* Three plain shortcuts at the top of MATCHUP: where the team bets, the
     team stats and the player props live. */
  function gameGuideHTML(base, s) {
    var a = base && base.away, h = base && base.home;
    if (!a || !h) return '';
    var lg = base.league || s.league;
    return '<div class="gguide" role="group" aria-label="Matchup shortcuts">' +
      '<button type="button" class="gguide-btn" data-action="game-tab" data-v="market" data-sub="mv">' +
        '<b>TEAM BETS</b><i>Spread · O/U · Moneyline</i><span>VIEW ▸</span></button>' +
      '<button type="button" class="gguide-btn" data-action="game-tab" data-v="team">' +
        '<b>TEAM STATS</b><i>Averages · Form · H2H</i><span>VIEW ▸</span></button>' +
      '<button type="button" class="gguide-btn props" data-action="open-props" data-game="' + esc(s.id) +
        '" data-league="' + esc(lg) + '" data-title="' + esc(a.abbr + ' at ' + h.abbr + ' props') +
        '" data-sub="' + esc(lgOf(lg).name + ' · DraftKings player props') +
        '">' +
        '<b>PLAYER PROPS</b><i>Individual O/Us · Milestones</i><span>VIEW ▸</span></button>' +
    '</div>';
  }

  /* v135: Matchup Hub entry on the Matchup page. */
  function matchupHubEntry(base, s) {
    var a = base && base.away, h = base && base.home;
    if (!a || !h || !a.id || !h.id) return '';
    var nm = (a.abbr || 'AWAY') + ' @ ' + (h.abbr || 'HOME');
    return '<button class="lk-entry em-match-cta" type="button" data-action="open-entity-market" data-kind="matchup" data-league="' +
        esc(base.league || s.league) + '" data-id="' + esc(s.id) + '" data-name="' + esc(nm) +
        '" aria-label="Open Matchup Hub for ' + esc(nm) + '">' +
      '<span class="lk-entry-ic" aria-hidden="true">🎯</span>' +
      '<span class="lk-entry-t"><b>Matchup Hub</b></span>' +
      '<span class="lk-entry-go">OPEN ▸</span>' +
    '</button>';
  }

  /* ---------------------------------------------------------------- COMPARE */

  /* The entry sits under the two team cards, because the two teams on this
     sheet are the two teams being compared. */
  function compareEntry(base, s) {
    var a = base.away, h = base.home;
    if (!a || !h || !a.id || !h.id) return '';
    return '<button class="lk-entry" data-action="open-compare" data-game="' + esc(s.id) +
        '" data-league="' + esc(base.league || s.league) + '" data-away="' + esc(a.id) +
        '" data-home="' + esc(h.id) + '" aria-label="Compare ' + esc(a.name || a.abbr) + ' and ' + esc(h.name || h.abbr) + ' side by side">' +
      '<span class="lk-entry-ic" aria-hidden="true">⇄</span>' +
      '<span class="lk-entry-t"><b>Compare</b></span>' +
      '<span class="lk-entry-go">OPEN ▸</span>' +
    '</button>';
  }

  function openCompare(league, gameId, aId, bId) {
    var prev = state.sheet && state.sheet.type === 'game'
      ? { type: 'game', id: state.sheet.id, league: state.sheet.league, tab: state.sheet.tab || 'stats', loading: false }
      : null;
    state.sheet = {
      type: 'compare', league: league, id: gameId, a: aId, b: bId,
      loading: true, error: null, da: null, db: null, previous: prev
    };
    renderCompare();

    Promise.all([DK.loadTeam(league, aId), DK.loadTeam(league, bId)]).then(function (res) {
      if (!state.sheet || state.sheet.type !== 'compare' || state.sheet.a !== aId) return;
      state.sheet.loading = false;
      state.sheet.da = res[0];
      state.sheet.db = res[1];
      renderCompare();
    }).catch(function (err) {
      if (!state.sheet || state.sheet.type !== 'compare' || state.sheet.a !== aId) return;
      state.sheet.loading = false;
      state.sheet.error = err.message || 'team feeds unavailable';
      renderCompare();
    });
  }

  /* Season numbers from one team's own game list, so the table and the team
     page can never disagree about the same stat. */
  function teamTotals(d) {
    d = d || {};
    var gs = (d.games || []).filter(function (g) {
      return g.state === 'final' && g.mineScore != null && g.oppScore != null;
    });
    var n = gs.length, pf = 0, pa = 0, wins = 0;
    gs.forEach(function (g) {
      pf += Number(g.mineScore);
      pa += Number(g.oppScore);
      if (g.won) wins += 1;
    });
    var b = d.betting || {};
    var diff = n ? (pf - pa) / n : null;
    var last = (d.last10 || [])[0] || null;
    var rest = '—';
    if (last && last.date) {
      var days = Math.floor((Date.now() - new Date(last.date).getTime()) / 86400000);
      if (isFinite(days) && days >= 0) rest = days + (days === 1 ? ' day' : ' days');
    }
    return {
      rec: d.record || ((d.wins || 0) + '-' + (d.losses || 0)),
      winPct: n ? wins / n : null,
      pf: n ? (pf / n).toFixed(1) : '—',
      pa: n ? (pa / n).toFixed(1) : '—',
      diff: diff,
      diffTxt: diff == null ? '—' : (diff >= 0 ? '+' : '') + diff.toFixed(1),
      ats: b.games ? (b.covers + '-' + b.misses + (b.pushes ? '-' + b.pushes : '')) : '—',
      atsPct: b.games ? b.atsPct : null,
      ou: b.games ? (b.overs + '-' + b.unders + (b.ouPushes ? '-' + b.ouPushes : '')) : '—',
      ouPct: (b.overs + b.unders) ? b.overs / (b.overs + b.unders) : null,
      rest: rest
    };
  }

  /* Which side holds the better number, or neither. */
  function betterOf(a, b, lowerWins) {
    if (a == null || b == null || !isFinite(a) || !isFinite(b) || a === b) return null;
    return (lowerWins ? a < b : a > b) ? 'a' : 'b';
  }

  function formBars(list, align) {
    var games = (list || []).slice(0, 10);
    if (!games.length) return '<span class="lk-s">no games yet</span>';
    return '<div class="lk-fs">' + games.map(function (g) {
      return '<div class="lk-f ' + (g.won ? 'c' : 'm') + '"></div>';
    }).join('') + '</div>' +
      '<span class="lk-s" style="color:var(--muted)">' + esc(align || '') + ' ' +
        games.filter(function (g) { return g.won; }).length + '-' +
        games.filter(function (g) { return !g.won; }).length + '</span>';
  }

  function renderCompare() {
    var s = state.sheet;
    if (!s || s.type !== 'compare') return;
    var L = lgOf(s.league);
    var base = DK.store.games[s.id] || DK.findEvent(s.id) || null;
    var sub = base
      ? esc(base.away.abbr + ' at ' + base.home.abbr + ' · ' + DK.clockLabel(base.status))
      : esc(L.name);
    var body;

    if (s.error) {
      body = '<div class="banner" style="margin:12px 16px">' + esc(s.error) +
        ' <button class="btn sm" data-action="compare-retry">RETRY</button></div>';
    } else if (!s.da || !s.db) {
      body = '<div class="compare-tray"><span class="cmp-chip"><b>' + esc((base && base.away.abbr) || 'A') + '</b></span>' +
          '<span class="cmp-chip"><b>' + esc((base && base.home.abbr) || 'B') + '</b></span></div>' +
        '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    } else {
      body = compareBody(s, s.da, s.db, base);
    }
    openSheet(shell('Compare', sub, body));
  }

  function compareBody(s, da, db, base) {
    var a = teamTotals(da), b = teamTotals(db);
    var abbrA = (da.team && (da.team.abbr || da.team.name)) || (base && base.away.abbr) || 'A';
    var abbrB = (db.team && (db.team.abbr || db.team.name)) || (base && base.home.abbr) || 'B';

    /* Head to head is the games that appear on both schedules this season, so
       it needs no extra request and cannot invent a meeting. */
    var bIds = {};
    (db.games || []).forEach(function (g) { bIds[g.id] = true; });
    var met = (da.games || []).filter(function (g) { return bIds[g.id] && g.state === 'final'; })
      .sort(function (x, y) { return new Date(y.date) - new Date(x.date); })
      .slice(0, 5);
    var h2hWins = met.filter(function (g) { return g.won; }).length;
    var h2hA = met.length ? h2hWins + '-' + (met.length - h2hWins) : '—';
    var h2hB = met.length ? (met.length - h2hWins) + '-' + h2hWins : '—';

    var rows = [
      { label: 'Record', a: a.rec, b: b.rec, hi: betterOf(a.winPct, b.winPct) },
      { label: 'Point diff', a: a.diffTxt, b: b.diffTxt, hi: betterOf(a.diff, b.diff) },
      { label: 'Points for', a: a.pf, b: b.pf, hi: betterOf(Number(a.pf), Number(b.pf)) },
      { label: 'Points against', a: a.pa, b: b.pa, hi: betterOf(Number(a.pa), Number(b.pa), true) },
      { label: 'Against the spread', a: a.ats, b: b.ats, hi: betterOf(a.atsPct, b.atsPct) },
      { label: 'Over / under', a: a.ou, b: b.ou, hi: betterOf(a.ouPct, b.ouPct) },
      { label: 'Rest', a: a.rest, b: b.rest, hi: null },
      { label: 'H2H last 5', a: h2hA, b: h2hB, hi: betterOf(met.length ? h2hWins : null, met.length ? met.length - h2hWins : null) }
    ];

    var o = (base && base.odds) || null;
    var wp = probSeriesFor(s.id);
    var homeP = wp.length ? Math.round(wp[wp.length - 1]) : null;

    return '<div class="compare-tray">' +
        '<span class="cmp-chip"><b>' + esc(abbrA) + '</b> ' + esc(a.rec) + '</span>' +
        '<span class="cmp-chip" style="background:rgba(255,197,61,.12);border-color:rgba(255,197,61,.4);color:#ffd479"><b>' +
          esc(abbrB) + '</b> ' + esc(b.rec) + '</span>' +
      '</div>' +
      '<div class="lk-card flat">' +
        '<div class="lk-top"><span class="lk-k">Form · last 10</span><span class="lk-s">Record</span></div>' +
        '<div class="lk-forms">' +
          '<div class="lk-form">' + formBars(da.last10, abbrA) + '</div>' +
          '<div class="lk-form r">' + formBars(db.last10, abbrB) + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="line-card">' +
        '<div class="lk-top"><span class="lk-k" style="color:var(--cyan)">Market</span>' +
          '<span class="lk-s">adjusted</span></div>' +
        '<div class="line-grid">' +
          '<div class="line-cell"><div class="cl">Spread</div><div class="cv">' +
            esc(abbrA + ' ' + oddsLine(o && o.awaySpread)) + '</div></div>' +
          '<div class="line-cell mid"><div class="cl">Total</div><div class="cv">' +
            esc(o && o.total != null ? o.total : '—') + '</div></div>' +
          '<div class="line-cell"><div class="cl">' + esc(abbrB) + ' win</div>' +
            '<div class="cv" style="color:var(--gold)">' + (homeP == null ? '—' : homeP + '%') + '</div></div>' +
        '</div>' +
      '</div>' +
      '<div class="lk-card tight">' +
        '<button class="lk-disc" data-action="lk-toggle" aria-expanded="false" aria-controls="cmp-season">' +
          '<span class="lk-k">Season · side by side</span>' +
          '<span class="lk-meta">' + esc(abbrA + ' ' + a.rec + ' · ' + abbrB + ' ' + b.rec) + '</span>' +
          '<svg class="lk-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9.5l6 6 6-6" /></svg>' +
        '</button>' +
        '<div class="lk-open" id="cmp-season"><div class="lk-pad">' +
          rows.map(function (r) {
            return '<div class="lk-cr">' +
              '<b' + (r.hi === 'a' ? ' class="lk-hi"' : '') + '>' + esc(r.a) + '</b>' +
              '<span>' + esc(r.label) + '</span>' +
              '<b class="r' + (r.hi === 'b' ? ' lk-hi' : '') + '">' + esc(r.b) + '</b>' +
            '</div>';
          }).join('') +
        '</div></div>' +
      '</div>' +
      '<div class="lk-note">Each pair reads left to right, and the better of the two is cyan. ' +
        'The record stays in the header, so the button is still useful shut.</div>';
  }

  /* ------------------------------------------------------------- LINE MOVES */

  /* Pre-game numbers only: once a game is under way the feed stops moving its
     line, so listing it here would show a move that never happened. */
  function lineMoves() {
    var out = [];
    (DK.store.events || []).forEach(function (ev) {
      if (!ev.odds || !ev.odds.open || ev.status.state !== 'up') return;
      var o = ev.odds;
      var ds = (o.open.awaySpread != null && o.awaySpread != null) ? o.awaySpread - o.open.awaySpread : null;
      var dt = (o.open.total != null && o.total != null) ? o.total - o.open.total : null;
      var mlMoved = o.open.awayML != null && o.awayML != null && o.open.awayML !== o.awayML;
      out.push({
        id: ev.id,
        league: ev.league,
        name: (ev.away.abbr || '') + ' @ ' + (ev.home.abbr || ''),
        clock: DK.clockLabel(ev.status),
        provider: o.provider || 'ESPN',
        spreadFrom: o.open.awaySpread,
        spreadTo: o.awaySpread,
        totalFrom: o.open.total,
        totalTo: o.total,
        mlFrom: o.open.awayML,
        mlTo: o.awayML,
        ds: ds,
        dt: dt,
        moved: (ds != null && ds !== 0) || (dt != null && dt !== 0) || mlMoved,
        score: Math.abs(dt || 0) + Math.abs(ds || 0)
      });
    });
    return out.sort(function (x, y) { return y.score - x.score; });
  }

  function moveDelta(delta) {
    if (delta == null) return { txt: '—', cls: '' };
    if (delta === 0) return { txt: 'even', cls: '' };
    return {
      txt: (delta > 0 ? '+' : '') + (Math.round(delta * 10) / 10),
      cls: ' lk-chg'
    };
  }

  function moveLine(label, from, to, delta) {
    var d = moveDelta(delta);
    return '<div class="lkm">' +
        '<span class="lkm-k">' + esc(label) + '</span>' +
        '<span class="lkm-num from">' + esc(from == null ? '—' : from) + '</span>' +
        '<span class="lkm-arr">→</span>' +
        '<span class="lkm-num">' + esc(to == null ? '—' : to) + '</span>' +
        '<span class="lkm-d' + d.cls + '">' + esc(d.txt) + '</span>' +
      '</div>';
  }

  function mlWord(from, to) {
    if (from == null || to == null || !isFinite(from) || !isFinite(to)) return { txt: '—', cls: '' };
    if (from === to) return { txt: 'even', cls: '' };
    return to < from ? { txt: 'firmer', cls: ' lk-win' } : { txt: 'softer', cls: ' lk-loss' };
  }

  function renderLineMoves() {
    var s = state.sheet;
    if (!s || s.type !== 'line-moves') return;
    var moves = lineMoves();
    var sub = 'Today · open → now · ' + moves.length + (moves.length === 1 ? ' game' : ' games');
    var body;

    if (!moves.length) {
      body = '<div class="empty">No pre-game lines on today\'s board yet, so there is nothing to compare.<br>' +
        '<span style="font-size:11px">Step to another day, or try again once the feed posts its numbers.</span></div>';
    } else {
      var top = moves[0];
      if (top.moved) {
        var ml = mlWord(top.mlFrom, top.mlTo);
        body = '<div class="lk-card flat">' +
            '<div class="lk-top"><span class="lk-k">Biggest move</span>' +
              '<span class="lk-s" style="color:var(--gold)">' + esc(top.name) + '</span></div>' +
            '<div class="lk-s" style="margin-top:5px;text-align:left">' +
              esc((top.clock || '').toUpperCase() + ' · ' + lgOf(top.league).name) + '</div>' +
            '<div class="lk-rule"></div>' +
            moveLine('Spread', top.spreadFrom == null ? null : oddsLine(top.spreadFrom),
              top.spreadTo == null ? null : oddsLine(top.spreadTo), top.ds) +
            moveLine('Total', top.totalFrom, top.totalTo, top.dt) +
            '<div class="lkm">' +
              '<span class="lkm-k">Moneyline</span>' +
              '<span class="lkm-num from">' + esc(oddsLine(top.mlFrom)) + '</span>' +
              '<span class="lkm-arr">→</span>' +
              '<span class="lkm-num">' + esc(oddsLine(top.mlTo)) + '</span>' +
              '<span class="lkm-d' + ml.cls + '">' + esc(ml.txt) + '</span>' +
            '</div>' +
            '<div class="lk-rule"></div>' +
            '<div class="lk-top"><span class="lk-s">Opening price · ' + esc(top.provider) + '</span>' +
              '<span class="lk-s">Now</span></div>' +
          '</div>';
      } else {
        body = '<div class="lk-card">' +
            '<div class="lk-top"><span class="lk-k">Biggest move</span><span class="lk-s">none yet</span></div>' +
            '<div class="lk-s" style="margin-top:5px;text-align:left">No pre-game line has moved today: the opening numbers are still the current ones.</div>' +
          '</div>';
      }
      body += '<div class="lk-card">' +
          '<div class="lk-top"><span class="lk-k">Every game · moves</span><span class="lk-s">' + moves.length + '</span></div>' +
          '<div style="margin-top:4px">' + moves.map(function (m) {
            return '<div class="lkm" style="grid-template-columns:1fr auto" data-action="open-game" data-game="' + esc(m.id) +
                '" data-league="' + esc(m.league) + '" data-gtab="lines">' +
              '<div class="lkm-g">' + esc(m.name) + '<em>' + esc((m.clock || '') + ' · ' + lgOf(m.league).name) + '</em></div>' +
              '<div class="lkm-p' + (m.moved ? ' lk-chg' : '') + '">' +
                esc((m.spreadFrom == null ? '—' : oddsLine(m.spreadFrom)) + ' → ' + (m.spreadTo == null ? '—' : oddsLine(m.spreadTo))) +
                '<span>' + esc((m.totalFrom == null ? '—' : m.totalFrom) + ' → ' + (m.totalTo == null ? '—' : m.totalTo)) + '</span>' +
              '</div>' +
            '</div>';
          }).join('') + '</div>' +
        '</div>' +
        '<div class="lk-note">Half-points matter most on 3 and 7 in football, and around 1 and 2 in hockey. ' +
          'Only games still to start are listed: once a game is under way the feed stops moving its number. ' +
          'A number that has not moved is shown as unchanged, not hidden.</div>';
    }
    openSheet(shell('Line moves', esc(sub), body));
  }

  function openLineMoves() {
    state.sheet = { type: 'line-moves', league: 'all' };
    renderLineMoves();
  }

  function sbTeam(t, league) {
    return '<button class="sb-team sb-team-btn" data-action="open-team" data-id="' + esc(t.id) + '" data-abbr="' + esc(t.abbr) +
      '" data-league="' + esc(league) + '" data-name="' + esc(t.name || t.abbr) + '">' +
      logoImg(t.logo, 'sb-logo-img', t.abbr) +
      '<span class="sb-name">' + esc(t.name || t.abbr) + '</span>' +
      '<span class="sb-rec">' + esc(t.record || '') + '</span>' +
      '<span class="sb-open">TEAM ▸</span>' +
    '</button>';
  }

  /* BOX SCORE holds the player lines. HEAD TO HEAD holds the two teams' totals
     for this game, so a reader never meets the same table on two pages. */
  function gameTabHTML(s, g, ev, base, headCards) {
    var tab = gameTab(s.tab);
    if (tab === 'market') return tabMarket(s, g, ev, base);
    if (tab === 'team') return tabTeamAnalytics(s, g, ev, base);
    if (tab === 'players') return tabPlayerData(s, g, ev, base);
    if (tab === 'trends') return tabTrends(g);
    if (tab === 'standings') return tabStandings(s, base);
    if (tab === 'slips') return tabSlips(ev, base);
    return tabMatchup(s, g, ev, base, headCards);
  }

  function tabSlips(ev, base) {
    var out = '';
    if (ev) {
      out += '<div class="lb-head"><span class="t">ADD A LEG</span><span class="s">LIVE · TAP A PRICE</span></div>' +
        marketPicker(ev, (base && base.odds) || null);
      if (HUB_PROP_LEAGUES[ev.league] && ev.status.state !== 'final') {
        out += '<div class="wrap" style="display:flex;gap:8px;margin-top:8px">' +
          '<button class="btn wide" type="button" data-action="open-props" data-game="' + esc(ev.id) +
            '" data-title="' + esc(ev.away.abbr + ' at ' + ev.home.abbr + ' props') +
            '" data-sub="' + esc(lgOf(ev.league).name + ' · DraftKings player props') + '">PLAYER PROPS</button></div>';
      }
    }
    out += state.slip.legs.length
      ? '<div class="lb-head"><span class="t">YOUR SLIP</span><span class="s">' +
        state.slip.legs.length + ' LEGS</span></div>' + slipCardHTML()
      : '<div class="empty">No legs yet — tap a market above to start a slip.</div>';
    return out;
  }

  /* The total counts a different thing in each sport, so the label names it
     instead of leaving the reader to guess. */
  function totalLabel(league) {
    if (league === 'nhl' || league === 'soccer') return 'Total goals';
    if (league === 'mlb') return 'Total runs';
    return 'Total points';
  }

  /* ---------- the game-sheet card, pill row and row primitives ---------- */

  /* One titled card that a reader can fold away. The title carries a short
     neon tick, and the chevron turns when the card is closed. */
  function gCard(title, body, closed) {
    return '<div class="gcard' + (closed ? ' closed' : '') + '">' +
      '<button type="button" class="gch" data-action="fold-card" aria-expanded="' + (closed ? 'false' : 'true') + '">' +
        '<span>' + title + '</span><i class="chev" aria-hidden="true">▾</i></button>' +
      '<div class="gcb">' + body + '</div></div>';
  }
  function gNote(text) {
    return '<div class="gnote">' + esc(text) + '</div>';
  }
  function gHead(a, h) {
    return '<div class="gjhead"><span class="gjv a">' + esc((a && a.abbr) || '') + '</span>' +
      '<span class="gjk"></span><span class="gjv h">' + esc((h && h.abbr) || '') + '</span></div>';
  }
  /* Two bars, one per team, each measured against the bigger of the two. */
  function gBars(wa, wh) {
    var pa = 0, ph = 0;
    if (wa != null && wh != null) {
      var max = Math.max(Math.abs(wa), Math.abs(wh)) || 1;
      pa = Math.max(Math.round((Math.abs(wa) / max) * 100), 3);
      ph = Math.max(Math.round((Math.abs(wh) / max) * 100), 3);
    }
    return '<div class="gjbars"><span class="gjb a"><i style="width:' + pa + '%"></i></span>' +
      '<span class="gjb h"><i style="width:' + ph + '%"></i></span></div>';
  }
  function gRow(label, a, h, wa, wh) {
    var ba = wa == null ? statWeight(a) : wa;
    var bh = wh == null ? statWeight(h) : wh;
    return '<div class="gjrow"><div class="gjtop">' +
      '<span class="gjv a">' + esc(a) + '</span>' +
      '<span class="gjk">' + esc(label) + '</span>' +
      '<span class="gjv h">' + esc(h) + '</span></div>' + gBars(ba, bh) + '</div>';
  }
  function gKeyRow(label, value, extra) {
    return '<div class="gkrow"><span>' + esc(label) + '</span><span>' + value + (extra || '') + '</span></div>';
  }
  function gChip(text, cls) {
    return '<b class="gchip ' + (cls || 'ev') + '">' + esc(text) + '</b>';
  }
  function gPct(c, m) {
    var d = Number(c) + Number(m);
    return d ? ((Number(c) / d) * 100).toFixed(1) + '%' : '—';
  }

  /* Team stat lines fall into offence, defence, and the situational rows. */
  var OFF_WORDS = ['1st down', 'total plays', 'total yards', 'yards per play', 'total drives',
    'passing', 'comp/att', 'yards per pass', 'rushing', 'yards per rush', 'attempts'];
  var DEF_WORDS = ['sack', 'interception', 'fumble', 'turnover', 'defensive'];
  function statBucket(label) {
    var l = String(label || '').toLowerCase();
    for (var i = 0; i < DEF_WORDS.length; i++) if (l.indexOf(DEF_WORDS[i]) >= 0) return 'def';
    for (var j = 0; j < OFF_WORDS.length; j++) if (l.indexOf(OFF_WORDS[j]) >= 0) return 'off';
    return 'sit';
  }

  /* This game's team totals, in three named cards, with a bar pair per row. */
  function thisGameCards(g, base) {
    if (!g || !g.boxTeams || !g.boxTeams.length) {
      return gCard('THIS GAME · TEAM TOTALS', gNote('Team totals appear when the box score posts.'));
    }
    var a = g.boxTeams[0], h = g.boxTeams[1] || g.boxTeams[0];
    var mapH = {};
    (h.stats || []).forEach(function (st) { mapH[st.name] = st; });
    var buckets = { off: [], def: [], sit: [] };
    var allRows = [];
    (a.stats || []).forEach(function (st) {
      var other = mapH[st.name];
      var row = {
        label: st.label,
        a: st.value == null ? '—' : String(st.value),
        h: other && other.value != null ? String(other.value) : '—'
      };
      allRows.push(row);
      buckets[statBucket(st.label)].push(row);
    });
    var titles = { off: 'OFFENSE', def: 'DEFENSE', sit: 'SITUATIONAL &amp; PACE' };
    var head = gHead(base.away, base.home);
    /* A sport with no football-style rows keeps one plain card, so a number is
       never filed under a heading that does not describe it. */
    if (!buckets.off.length) {
      return gCard('THIS GAME · TEAM TOTALS', head +
        allRows.map(function (r) { return gRow(r.label, r.a, r.h); }).join(''));
    }
    var out = '';
    ['off', 'def', 'sit'].forEach(function (k) {
      if (!buckets[k].length) return;
      out += gCard('THIS GAME · ' + titles[k], head +
        buckets[k].map(function (r) { return gRow(r.label, r.a, r.h); }).join(''));
    });
    return out;
  }

  /* The rolling board quote is refreshed every poll, so it leads the game
     detail that may have loaded earlier. */
  function firstOdds(g, ev) {
    return (ev && ev.odds) || (g && g.oddsAll && g.oddsAll[0]) || null;
  }

  function lineOpenCard(g, ev, base) {
    var o = firstOdds(g, ev);
    var open = o && o.open;
    if (!open) return '';
    if (open.awaySpread == null && open.homeSpread == null && open.total == null) return '';
    var total = open.total == null ? '—' : String(open.total);
    return gCard('WHERE IT OPENED', gHead(base.away, base.home) +
      gRow('Spread', oddsLine(open.awaySpread), oddsLine(open.homeSpread)) +
      (open.total == null ? '' : gRow(totalLabel(base.league), total, total)));
  }

  function teamPageBtns(base) {
    var a = base.away, h = base.home;
    return '<div class="wrap" style="margin-top:12px;display:flex;gap:8px">' +
      '<button class="btn" style="flex:1" data-action="open-team" data-id="' + esc(a.id) + '" data-abbr="' + esc(a.abbr) +
        '" data-league="' + esc(base.league) + '" data-name="' + esc(a.name) + '">' + esc(a.abbr) + ' TEAM PAGE</button>' +
      '<button class="btn" style="flex:1" data-action="open-team" data-id="' + esc(h.id) + '" data-abbr="' + esc(h.abbr) +
        '" data-league="' + esc(base.league) + '" data-name="' + esc(h.name) + '">' + esc(h.abbr) + ' TEAM PAGE</button>' +
    '</div>';
  }

  /* MATCHUP opens the sheet: the head block, then this game's team totals,
     the current line, the opener, and the past meetings. */
  function tabMatchup(s, g, ev, base, headCards) {
    var sub = gameSub(s, 'matchup');
    var out = (headCards || '') + gamePills(s, 'matchup');
    var ii = injuryImpactCard(s, base.league || s.league, [base.away, base.home], base.id || s.id);
    if (sub === 'ai') return out + ii + tabScout(s, g, base, { hideProb: true });
    /* The line now already sits in the card above the pills, so this page
       adds the opener and the past meetings rather than the same numbers. */
    return out + ii + thisGameCards(g, base) + lineOpenCard(g, ev, base) +
      h2hCta(s, base) + h2hPanel(s, base) + teamPageBtns(base);
  }

  /* --------------------------------------------------- past matchups (H2H) */

  var MX_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

  /* The panel keeps its own little store on the sheet: which list is showing,
     whether it is open, and the one response that holds both teams' recent
     games and their meetings. */
  function h2hState(s, base) {
    if (!s.h2h) {
      s.h2h = {
        open: false,
        tab: 'h2h',
        loading: false,
        error: null,
        data: null,
        aId: String((base && base.away && base.away.id) || ''),
        bId: String((base && base.home && base.home.id) || ''),
        nameA: (base && base.away && base.away.abbr) || 'AWAY',
        nameB: (base && base.home && base.home.abbr) || 'HOME'
      };
    }
    return s.h2h;
  }

  function h2hLoad(s) {
    var hx = s.h2h;
    if (!hx || hx.loading || hx.data || !hx.aId || !hx.bId) return;
    hx.loading = true;
    hx.error = null;
    DK.loadMatchup(s.league, hx.aId, hx.bId).then(function (d) {
      hx.loading = false;
      hx.data = d;
      if (state.sheet === s) renderGameSheet(true);
    }).catch(function (err) {
      hx.loading = false;
      hx.error = err.message || 'feed unavailable';
      if (state.sheet === s) renderGameSheet(true);
    });
  }

  function h2hCta(s, base) {
    var hx = h2hState(s, base);
    return '<div class="mx-cta">' +
        '<div class="mx-cta-l">' +
          '<div class="mx-cta-k">PAST MATCHUPS</div>' +
          '<div class="mx-cta-t">Last meetings, the price they closed at and the total</div>' +
        '</div>' +
        '<button class="btn sm' + (hx.open ? '' : ' primary') + '" data-action="h2h-toggle">' +
          (hx.open ? 'HIDE' : 'VIEW') + '</button>' +
      '</div>';
  }

  function h2hDay(iso) {
    var d = new Date(iso || 0);
    if (!isFinite(d.getTime())) return '';
    return MX_MONTHS[d.getMonth()] + ' ' + d.getDate();
  }

  function h2hTabs(hx, base) {
    var a = base.away || {};
    var h = base.home || {};
    var tab = function (v, abbr, logo) {
      return '<button class="mx-tab' + (hx.tab === v ? ' on' : '') + '" data-action="h2h-tab" data-v="' + v + '">' +
        (logo ? logoImg(logo, 'mx-tab-logo', abbr) : '') + '<span>' + esc(abbr) + '</span></button>';
    };
    return tab('a', hx.nameA, a.logo) + tab('h2h', 'H2H', null) + tab('b', hx.nameB, h.logo);
  }

  /* Win/loss and cover counts for one team across a list of rows. Cover flags
     are three state, so a whole-number push is counted apart from a cover. */
  function h2hRecord(rows, id) {
    var rec = { games: 0, w: 0, l: 0, d: 0, covers: 0, misses: 0, atsPush: 0, over: 0, under: 0, ouPush: 0 };
    (rows || []).forEach(function (r) {
      if (!r.home || !r.away || r.home.score == null || r.away.score == null) return;
      var home = String(r.home.id) === String(id);
      var mine = home ? r.home : r.away;
      var opp = home ? r.away : r.home;
      rec.games += 1;
      if (mine.score > opp.score) rec.w += 1;
      else if (mine.score < opp.score) rec.l += 1;
      else rec.d += 1;
      if (r.cover) {
        var cov = home ? r.cover.home : r.cover.away;
        if (cov === true) rec.covers += 1;
        else if (cov === false) rec.misses += 1;
        else rec.atsPush += 1;
      }
      if (r.ou === 'over') rec.over += 1;
      else if (r.ou === 'under') rec.under += 1;
      else if (r.ou === 'push') rec.ouPush += 1;
    });
    return rec;
  }

  function h2hTally(rec) {
    var bits = [rec.w + '\u2013' + rec.l + (rec.d ? '\u2013' + rec.d : '')];
    var priced = rec.covers + rec.misses + rec.atsPush;
    if (priced) bits.push('ATS ' + rec.covers + '\u2013' + rec.misses + (rec.atsPush ? '\u2013' + rec.atsPush : ''));
    var totals = rec.over + rec.under + rec.ouPush;
    if (totals) bits.push('O/U ' + rec.over + '\u2013' + rec.under + (rec.ouPush ? '\u2013' + rec.ouPush : ''));
    return bits.join(' \u00B7 ');
  }

  function h2hSummary(hx, rows) {
    if (hx.tab === 'h2h') {
      var ra = h2hRecord(rows, hx.aId);
      var rb = h2hRecord(rows, hx.bId);
      if (!ra.games) return '';
      return esc(hx.nameA + ' ' + ra.w + '\u2013' + ra.l + (ra.d ? '\u2013' + ra.d : '') +
        ' \u00B7 ' + hx.nameB + ' ' + rb.w + '\u2013' + rb.l + (rb.d ? '\u2013' + rb.d : '')) +
        (ra.over + ra.under ? ' \u00B7 O/U ' + ra.over + '\u2013' + ra.under : '');
    }
    var rec = h2hRecord(rows, hx.tab === 'b' ? hx.bId : hx.aId);
    if (!rec.games) return '';
    return esc(h2hTally(rec));
  }

  /* One row: when, how it finished, the number it closed at and whether the
     number was covered, then the total and which side of it the game landed. */
  function h2hRowHTML(r, hx) {
    var home = r.home || {};
    var away = r.away || {};
    /* A team's own list follows the team, not the seat it took in this game:
       the same club is home in one row and away in the next. */
    var side = null;
    if (hx.tab === 'a' || hx.tab === 'b') {
      var myId = hx.tab === 'b' ? hx.bId : hx.aId;
      side = String(home.id) === String(myId) ? 'home' : String(away.id) === String(myId) ? 'away' : null;
    }
    var mine = side ? (side === 'home' ? home : away) : null;
    var opp = side ? (side === 'home' ? away : home) : null;
    var known = home.score != null && away.score != null;

    var venue = mine ? (side === 'home' ? 'vs ' : '@ ') + (opp.abbr || '') : '@ ' + (home.abbr || '');
    var head = '<div class="mx-d"><b>' + esc(h2hDay(r.date)) + '</b><span>' + esc(venue) + '</span></div>';

    var res;
    if (!known) {
      res = '<div class="mx-cell"><b>\u2014</b></div>';
    } else if (mine) {
      var won = mine.score > opp.score;
      var drawn = mine.score === opp.score;
      res = '<div class="mx-res ' + (drawn ? 'mx-draw' : won ? 'mx-w' : 'mx-l') + '">' +
          logoImg(opp.logo, 'mx-lg', opp.abbr) +
          '<span class="mx-c"><b>' + (drawn ? 'DRAW' : won ? 'WON' : 'LOST') + '</b>' +
            esc(mine.score + '\u2013' + opp.score) + '</span></div>';
    } else {
      var top = home.score > away.score ? home : away.score > home.score ? away : null;
      res = '<div class="mx-res">' +
          (top ? logoImg(top.logo, 'mx-lg', top.abbr) : '') +
          '<span class="mx-c"><b>' + esc(away.score + '\u2013' + home.score) + '</b>' +
            '<i>' + esc(top ? top.abbr : 'TIE') + '</i></span></div>';
    }

    /* The spread is written from the listed side: the selected team's own
       line in its list, and the favourite's line in the neutral meeting list. */
    var spVal = null;
    var spTeam = null;
    var spCover = null;
    if (r.spread) {
      if (side) {
        spVal = r.spread[side];
        spTeam = mine;
        spCover = r.cover ? r.cover[side] : null;
      } else if (r.spread.home != null || r.spread.away != null) {
        var homeFav = r.spread.home != null && (r.spread.away == null || r.spread.home < r.spread.away);
        spVal = homeFav ? r.spread.home : r.spread.away;
        spTeam = homeFav ? home : away;
        spCover = r.cover ? (homeFav ? r.cover.home : r.cover.away) : null;
      }
    }
    var sp;
    if (spVal == null) {
      sp = '<div class="mx-cell"><b>\u2014</b></div>';
    } else {
      sp = '<div class="mx-sp' + (spCover === true ? ' mx-hit' : spCover === false ? ' mx-miss' : '') + '">' +
          logoImg(spTeam && spTeam.logo, 'mx-lg', spTeam && spTeam.abbr) +
          '<span class="mx-c"><b>' + esc(oddsLine(spVal)) + '</b>' +
            (spCover === true ? '<i class="mx-ok">\u2713</i>'
              : spCover === false ? '<i class="mx-bad">\u2715</i>'
              : spCover === null ? '<i class="mx-push">PUSH</i>' : '') +
          '</span></div>';
    }

    var ou = '<div class="mx-cell"><b>\u2014</b></div>';
    if (r.total != null) {
      ou = '<div class="mx-ou' + (r.ou ? ' mx-' + r.ou : '') + '">' +
          '<b>' + esc(r.ou ? r.ou.toUpperCase() : 'TOTAL') + '</b>' +
          '<span>' + esc(String(r.total)) + '</span></div>';
    }

    return '<div class="mx-row">' + head + res + sp + ou + '</div>';
  }

  /* Shape of a series: how many points the meetings average, how close they
     were, and how the home side did. It reads only the rows on screen. */
  function seriesShape(rows) {
    var totalSum = 0, totalN = 0, marginSum = 0, marginN = 0, homeW = 0, homeL = 0;
    (rows || []).forEach(function (r) {
      if (!r.home || !r.away) return;
      if (r.home.score != null && r.away.score != null) {
        var hs = Number(r.home.score), as = Number(r.away.score);
        if (isFinite(hs) && isFinite(as)) {
          marginSum += Math.abs(hs - as);
          marginN += 1;
          if (hs > as) homeW += 1;
          else if (hs < as) homeL += 1;
        }
      }
      if (r.total != null && isFinite(Number(r.total))) {
        totalSum += Number(r.total);
        totalN += 1;
      }
    });
    if (!marginN) return '';
    var bits = [];
    if (totalN) bits.push('AVG TOTAL ' + (totalSum / totalN).toFixed(1));
    bits.push('AVG MARGIN ' + (marginSum / marginN).toFixed(1));
    bits.push('HOME ' + homeW + '-' + homeL);
    return bits.join(' · ');
  }

  function h2hPanel(s, base) {
    var hx = h2hState(s, base);
    if (!hx.open) return '';
    /* Without both team ids there is no pair to look up, and a spinner would
       never resolve. */
    if (!hx.aId || !hx.bId) {
      return '<div class="mx"><div class="mx-msg">Past meetings need both teams from the game feed.</div></div>';
    }
    var top = '<div class="mx-top"><span class="mx-k">PAST MATCHUPS</span>' +
      '<button class="mx-x" data-action="h2h-toggle">HIDE</button></div>';
    var tabs = '<div class="mx-tabs">' + h2hTabs(hx, base) + '</div>';
    if (hx.error) {
      return '<div class="mx">' + top + tabs +
        '<div class="mx-msg">' + esc(hx.error) +
          ' <button class="btn sm" data-action="h2h-retry">RETRY</button></div>' +
      '</div>';
    }
    if (hx.loading || !hx.data) {
      return '<div class="mx">' + top + tabs +
        '<div class="mx-msg">Reading the last meetings…</div>' +
        '<div class="skeleton-row"><span></span><span></span><span></span></div>' +
      '</div>';
    }
    var d = hx.data;
    var rows = hx.tab === 'a' ? (d.aGames || []) : hx.tab === 'b' ? (d.bGames || []) : (d.h2h || []);
    /* A single meeting is common in football and in smaller basketball
       conferences, so the count reads as a word rather than "LAST 1". */
    var one = rows.length === 1;
    var label = hx.tab === 'h2h'
      ? 'LAST ' + rows.length + (one ? ' MEETING' : ' MEETINGS')
      : 'LAST ' + rows.length + (one ? ' GAME' : ' GAMES') + ' \u00B7 ' +
        (hx.tab === 'a' ? hx.nameA : hx.nameB);
    var sum = h2hSummary(hx, rows);
    var shape = hx.tab === 'h2h' ? seriesShape(rows) : '';
    return '<div class="mx">' +
      '<div class="mx-top"><span class="mx-k">' + esc(label) + '</span>' +
        '<button class="mx-x" data-action="h2h-toggle">HIDE</button></div>' +
      tabs +
      (sum ? '<div class="mx-sum">' + sum + '</div>' : '') +
      (shape ? '<div class="mx-shape">' + esc(shape) + '</div>' : '') +
      '<div class="mx-cols"><span>DATE</span><span>RESULT</span><span>SPREAD</span><span>TOTAL</span></div>' +
      (rows.length
        ? rows.map(function (r) { return h2hRowHTML(r, hx); }).join('')
        : '<div class="empty">The feed has no completed games for this list yet.</div>') +
      '<div class="mx-note">Spread and total are the closing numbers the feed kept for that game. A dash means no line was posted.</div>' +
    '</div>';
  }

  /* ------------------------------------------------------- MARKET & TRENDS */

  /* The page needs the same one response the past-matchups panel uses, so the
     two can never show a different record for the same club. */
  function hxData(s, base) {
    var hx = h2hState(s, base);
    if (!hx.data && !hx.loading && !hx.error) h2hLoad(s);
    return hx;
  }
  function hxWait(hx) {
    if (hx.error) {
      return '<div class="gnote" style="padding:12px 16px">' + esc(hx.error) +
        ' <button class="btn sm" data-action="h2h-retry">RETRY</button></div>';
    }
    return '<div class="skeleton-row"><span></span><span></span><span></span></div>';
  }
  function hxTeam(d, key) {
    var t = (d && d[key]) || {};
    return { team: t.team || t, betting: t.betting || {} };
  }
  /* A game still in play is not a past game, so a list leaves it out. A
     finished game is a played game and stays in. */
  function skipThisGame(x, base) {
    if (!base || !base.id || String(x.id) !== String(base.id)) return false;
    return !base.status || base.status.state !== 'final';
  }
  function dayLabel(iso) {
    var d = new Date(iso || 0);
    return isFinite(d.getTime()) ? MX_MONTHS[d.getMonth()] + ' ' + d.getDate() : '—';
  }
  function coverChip(res) {
    if (res === 'cover' || res === true) return gChip('COVER', 'cov');
    if (res === 'miss' || res === false) return gChip('MISS', 'mis');
    if (res === 'push' || res === null) return gChip('PUSH', 'ev');
    return '';
  }
  function ouChip(v) {
    if (v === 'over') return gChip('OVER', 'over');
    if (v === 'under') return gChip('UNDER', 'under');
    if (v === 'push') return gChip('PUSH', 'ev');
    return '';
  }

  /* How far each of the last games beat or missed its spread: the real margin
     plus the real line for that game. */
  function coverMargins(d, key, n, base) {
    var teamId = String((d[key] || {}).id || ((d[key] || {}).team || {}).id || '');
    var list = (key === 'a' ? d.aGames : d.bGames) || [];
    var out = [];
    list.forEach(function (x) {
      if (out.length >= n || !x.home || !x.away) return;
      if (String(x.home.id) !== teamId && String(x.away.id) !== teamId) return;
      if (skipThisGame(x, base)) return;
      var home = String(x.home.id) === teamId;
      var mine = home ? x.home : x.away;
      var opp = home ? x.away : x.home;
      var line = x.spread ? x.spread[home ? 'home' : 'away'] : null;
      if (line == null || !x.cover || mine.score == null || opp.score == null) return;
      out.push((Number(mine.score) - Number(opp.score)) + Number(line));
    });
    return out;
  }

  /* One node per game, with a stem to the zero line. */
  function coverChart(vals) {
    if (!vals.length) return '<span class="gsum-none">No graded games yet</span>';
    var w = 138, h = 52, mid = h / 2, pad = 9;
    var maxAbs = 1;
    vals.forEach(function (v) { maxAbs = Math.max(maxAbs, Math.abs(v)); });
    var step = vals.length > 1 ? (w - pad * 2) / (vals.length - 1) : 0;
    var xs = vals.map(function (v, i) { return pad + i * step; });
    var ys = vals.map(function (v) { return mid - (v / maxAbs) * (mid - 7); });
    var out = '<svg class="gcchart" viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true">' +
      '<line class="gcmid" x1="0" y1="' + mid + '" x2="' + w + '" y2="' + mid + '"></line>';
    vals.forEach(function (v, i) {
      out += '<line class="gcstem ' + (v >= 0 ? 'up' : 'dn') + '" x1="' + xs[i] + '" y1="' + mid +
        '" x2="' + xs[i] + '" y2="' + ys[i] + '"></line>';
    });
    out += '<polyline class="gcline" points="' +
      xs.map(function (x, i) { return x + ',' + ys[i]; }).join(' ') + '"></polyline>';
    vals.forEach(function (v, i) {
      out += '<circle class="gcdot ' + (v >= 0 ? 'up' : 'dn') + '" cx="' + xs[i] + '" cy="' + ys[i] + '" r="3"></circle>';
    });
    return out + '</svg>';
  }

  function atsSummaryCard(d, td, base) {
    function row(key) {
      var t = hxTeam(d, key);
      t.betting = (td[key] || {}).betting || {};
      return '<div class="gsum-row">' +
        '<span class="gsum-nm">' + logoImg(t.team.logo, 'gsum-lg', t.team.abbr) +
          esc(t.team.name || t.team.abbr || '') + ' ATS</span>' +
        '<b class="gsum-rec">' + (t.betting.covers || 0) + '-' + (t.betting.misses || 0) + '-' +
          (t.betting.pushes || 0) + ' <i>(' + gPct(t.betting.covers, t.betting.misses) + ')</i></b>' +
        '<span class="gsum-ch">' + coverChart(coverMargins(d, key, 5, base)) + '</span></div>';
    }
    return gCard('AGAINST THE SPREAD (ATS) SUMMARY', '<div class="gsum">' + row('a') + row('b') +
      '<div class="gsum-cap">Cover margin, last 5 games</div></div>');
  }

  function marketSpreadCard(g, ev, base) {
    var o = firstOdds(g, ev);
    if (!o) return '';
    var open = o.open || {};
    var isFinal = base.status.state === 'final';
    var a = base.away, h = base.home;
    var r = (g && g.lineResult) || (ev && ev.lineResult) || null;
    var rows = [];
    var both = function (line) {
      return '<b class="gta">' + esc(a.abbr) + ' ' + oddsLine(line.away) + '</b> · <b class="gth">' +
        esc(h.abbr) + ' ' + oddsLine(line.home) + '</b>';
    };
    if (open.awaySpread != null || open.homeSpread != null) {
      rows.push(gKeyRow('Opening line', both({ away: open.awaySpread, home: open.homeSpread })));
    }
    if (o.awaySpread != null || o.homeSpread != null) {
      rows.push(gKeyRow(isFinal ? 'Closing line' : 'Line now', both({ away: o.awaySpread, home: o.homeSpread })));
    }
    if (open.awaySpread != null && o.awaySpread != null) {
      rows.push(gKeyRow('Move', Math.abs(Number(o.awaySpread) - Number(open.awaySpread)).toFixed(1) + ' pts'));
    }
    if (open.total != null) rows.push(gKeyRow('Opening total', String(open.total)));
    if (o.total != null) rows.push(gKeyRow(isFinal ? 'Closing total' : 'Total now', String(o.total)));
    if (isFinal && r) {
      var cover = (r.ats && r.ats.homeCover === true) ? gChip(h.abbr + ' COVERED', 'cov')
        : (r.ats && r.ats.awayCover === true) ? gChip(a.abbr + ' COVERED', 'cov')
        : (r.ats && r.homeLine != null) ? gChip('SPREAD PUSH', 'ev') : '';
      rows.push(gKeyRow('Final result',
        esc(a.abbr) + ' ' + r.awayScore + ' – ' + r.homeScore + ' ' + esc(h.abbr) + ' ' + cover +
        (r.ou ? ' ' + gChip(String(r.ou.result).toUpperCase(), r.ou.result === 'over' ? 'over'
          : r.ou.result === 'under' ? 'under' : 'ev') : '')));
    } else if (isFinal && base.away.score != null && base.home.score != null) {
      rows.push(gKeyRow('Final result', esc(a.abbr) + ' ' + base.away.score + ' – ' + base.home.score + ' ' + esc(h.abbr)));
    }
    return gCard('SPREAD · THIS GAME', rows.join(''));
  }

  function teamAtsCards(d, td, key, base) {
    var t = hxTeam(d, key);
    t.betting = (td[key] || {}).betting || {};
    var name = t.team.name || t.team.abbr || '';
    var strip = (t.betting.strip || []).filter(function (x) { return x.cover; });
    function rowsFor(n) {
      return strip.slice(0, n).map(function (x) {
        return gKeyRow(dayLabel(x.date) + ' · ' + (x.home ? 'vs ' : 'at ') + (x.abbr || ''),
          esc(t.team.abbr || '') + ' ' + oddsLine(x.line) + ' ' + coverChip(x.cover));
      }).join('') || gNote('No graded games in the feed yet.');
    }
    var n5 = Math.min(5, strip.length), n10 = Math.min(10, strip.length);
    var out = gCard('LAST ' + n5 + ' ATS · ' + esc(name), rowsFor(n5));
    out += gCard('LAST ' + n10 + ' ATS · ' + esc(name), rowsFor(n10));
    out += gCard('ATS RECORD · ' + esc(name),
      gKeyRow('Record (W-L-P)', (t.betting.covers || 0) + '-' + (t.betting.misses || 0) + '-' + (t.betting.pushes || 0)) +
      gKeyRow('Cover rate', gPct(t.betting.covers, t.betting.misses)) +
      gKeyRow('Over / under', (t.betting.overs || 0) + ' / ' + (t.betting.unders || 0) +
        (t.betting.ouPushes ? ' / ' + t.betting.ouPushes : '')) +
      gKeyRow('Games graded', String(t.betting.games || 0)));

    if (t.betting.splits && t.betting.splits.length) {
      out += gCard('SPLITS · ' + esc(name),
        '<div class="gthead"><span>Situation</span><span>Record</span><span>Cover %</span></div>' +
        t.betting.splits.map(function (sp) {
          return '<div class="gtrow"><span>' + esc(sp.label) + '</span><span>' + (sp.covers || 0) + '-' +
            (sp.misses || 0) + (sp.pushes ? '-' + sp.pushes : '') + '</span><span>' +
            gPct(sp.covers, sp.misses) + '</span></div>';
        }).join(''));
    }

    var meet = (d.h2h || []).filter(function (x) { return !skipThisGame(x, base); });
    out += gCard('HEAD TO HEAD ATS · ' + esc(name), meet.length ? meet.map(function (x) {
      var away = x.away || {}, home = x.home || {};
      var side = String(away.id) === String(t.team.id) ? 'away' : 'home';
      var line = x.spread ? x.spread[side] : null;
      var res = x.cover ? x.cover[side] : null;
      return gKeyRow(dayLabel(x.date) + ' · ' + (away.abbr || '') + ' ' + away.score + '-' +
        home.score + ' ' + (home.abbr || ''),
        esc(t.team.abbr || '') + ' ' + oddsLine(line) + ' ' +
        coverChip(res === true ? 'cover' : res === false ? 'miss' : 'push'));
    }).join('') : gNote('No earlier meetings in the feed.'));
    return out;
  }

  function totalsCards(d, td) {
    return ['a', 'b'].map(function (key) {
      var t = hxTeam(d, key);
      var bet = (td[key] || {}).betting || {};
      var buckets = (bet.totals && bet.totals.buckets) || [];
      return gCard(esc(t.team.name || t.team.abbr || '') + ' · OVER / UNDER BY TOTAL',
        buckets.length ? buckets.map(function (k) {
          return gKeyRow(k.label, (k.overs || 0) + ' over · ' + (k.unders || 0) + ' under' +
            (k.pushes ? ' · ' + k.pushes + ' push' : ''));
        }).join('') : gNote('No graded totals in the feed yet.'));
    }).join('');
  }

  /* Opening and closing are the two points the feed really has, so the path
     draws two points and says why there is no third. */
  function lineTimelineCard(g, ev, base) {
    var o = firstOdds(g, ev);
    var open = o && o.open;
    if (!o || !open || open.awaySpread == null || o.awaySpread == null) return '';
    var from = Number(open.awaySpread), to = Number(o.awaySpread);
    var w = 326, h = 84, x1 = 34, x2 = 250, top = 16, bot = 58;
    var lo = Math.min(from, to), hi = Math.max(from, to), span = (hi - lo) || 1;
    function y(v) { return bot - ((v - lo) / span) * (bot - top); }
    function total(v) { return v == null ? '—' : String(v); }
    return gCard('LINE MOVEMENT TIMELINE',
      '<div class="gtl">' +
        '<svg class="gtl-svg" viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true">' +
          '<defs><linearGradient id="gtlg" x1="0" y1="0" x2="1" y2="0">' +
            '<stop offset="0" stop-color="#ff5c6e"></stop><stop offset="0.55" stop-color="#8f9bb0"></stop>' +
            '<stop offset="1" stop-color="#7ef2c0"></stop></linearGradient></defs>' +
          '<line class="gtl-guide" x1="' + x1 + '" y1="' + top + '" x2="' + x1 + '" y2="' + bot + '"></line>' +
          '<line class="gtl-guide" x1="' + x2 + '" y1="' + top + '" x2="' + x2 + '" y2="' + bot + '"></line>' +
          '<line class="gtl-line" x1="' + x1 + '" y1="' + y(from) + '" x2="' + x2 + '" y2="' + y(to) +
            '" stroke="url(#gtlg)"></line>' +
          '<circle class="gtl-dot from" cx="' + x1 + '" cy="' + y(from) + '" r="5"></circle>' +
          '<circle class="gtl-dot to" cx="' + x2 + '" cy="' + y(to) + '" r="5"></circle>' +
        '</svg>' +
        '<div class="gtl-lbl"><span><i>Opening</i>' + esc(base.away.abbr) + ' ' + oddsLine(open.awaySpread) +
          ' <em>(O/U ' + total(open.total) + ')</em></span>' +
          '<span class="r"><i>' + (base.status.state === 'final' ? 'Closing' : 'Current') + '</i>' +
          esc(base.away.abbr) + ' ' + oddsLine(o.awaySpread) + ' <em>(O/U ' + total(o.total) + ')</em></span></div>' +
        '<div class="gtl-note">The feed posts no mid-week snapshot, so the path has two points.</div>' +
      '</div>');
  }

  /* Every price on the game pages is a tap target for the side bet slip. */
  function quickPicksHTML(ev, base) {
    if (!ev || !ev.odds || ev.status.state === 'final') return '';
    var picks = marketPicker(ev, (base && base.odds) || hubOddsFor(ev));
    if (!picks) return '';
    return '<div class="lb-head"><span class="t">ADD A LEG</span><span class="s">LIVE · TAP A PRICE</span></div>' + picks;
  }

  function tabMarket(s, g, ev, base) {
    var sub = gameSub(s, 'market');
    var out = gamePills(s, 'market');
    var qp = quickPicksHTML(ev, base);
    var ii = injuryImpactCard(s, base.league || s.league, [base.away, base.home], base.id || s.id);
    if (sub === 'mv') return out + tabLines(s, g, ev, base) + qp + lineTimelineCard(g, ev, base) + ii;
    var hx = hxData(s, base);
    if (!hx.data) return out + qp + ii + hxWait(hx);
    var d = hx.data;
    /* The ATS record, the splits and the buckets live on each team's own feed,
       so this page reads the same response the team page reads. */
    var td = teamStats(s, base);
    if (!td.a || !td.b) return out + qp + ii + '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    if (sub === 'tot') return out + qp + ii + totalsCards(d, td);
    var which = s.mteam === 'b' ? 'b' : 'a';
    return out + qp + ii +
      '<div class="gpills teams">' +
        '<button class="' + (which === 'a' ? 'on' : '') + '" data-action="market-team" data-v="a">' +
          esc((d.a && (d.a.name || d.a.abbr)) || 'AWAY') + '</button>' +
        '<button class="' + (which === 'b' ? 'on' : '') + '" data-action="market-team" data-v="b">' +
          esc((d.b && (d.b.name || d.b.abbr)) || 'HOME') + '</button>' +
      '</div>' +
      atsSummaryCard(d, td, base) + marketSpreadCard(g, ev, base) + teamAtsCards(d, td, which, base);
  }

  /* -------------------------------------------------------- TEAM ANALYTICS */

  /* Season and recent averages come from each team's own feed, which is the
     same response the team page reads, so the two can never disagree. */
  function teamStats(s, base) {
    s.teamData = s.teamData || {};
    var out = {};
    [['a', base.away], ['b', base.home]].forEach(function (pair) {
      var t = pair[1];
      if (!t || !t.id) return;
      var id = String(t.id);
      var rec = s.teamData[id];
      if (!rec) {
        rec = s.teamData[id] = { loading: true };
        DK.loadTeam(s.league, id).then(function (d) {
          rec.loading = false;
          rec.data = d;
          if (state.sheet === s) renderGameSheet(true);
        }).catch(function () {
          rec.loading = false;
          rec.error = true;
          if (state.sheet === s) renderGameSheet(true);
        });
      }
      if (rec.data) out[pair[0]] = rec.data;
    });
    return out;
  }

  function statPairs(da, db, which) {
    function pick(d) {
      if (which === 'season') return (d.statsSeason && d.statsSeason.length) ? d.statsSeason : (d.stats10 || []);
      return (which === 'l10' ? d.stats10 : d.stats5) || [];
    }
    var A = pick(da), B = pick(db);
    if (!A.length) return null;
    var mapB = {};
    B.forEach(function (x) { mapB[x.label] = x.value; });
    return A.map(function (x) {
      return { label: x.label, a: String(x.value), h: mapB[x.label] != null ? String(mapB[x.label]) : '—' };
    });
  }

  function avgCards(td, which, base) {
    var rows = statPairs(td.a, td.b, which);
    if (!rows) return '';
    var buckets = { off: [], def: [], sit: [] };
    rows.forEach(function (r) { buckets[statBucket(r.label)].push(r); });
    var titles = { off: 'OFFENSE', def: 'DEFENSE', sit: 'SITUATIONAL &amp; PACE' };
    var range = which === 'season' ? 'Season' : which === 'l10' ? 'Last 10' : 'Last 5';
    var head = gHead(base.away, base.home);
    if (!buckets.off.length) {
      return gCard(range + ' · TEAM AVERAGES (average per game)', head +
        rows.map(function (r) { return gRow(r.label, r.a, r.h); }).join(''));
    }
    var out = '';
    ['off', 'def', 'sit'].forEach(function (k) {
      if (!buckets[k].length) return;
      out += gCard(range + ' · ' + titles[k] + ' (average per game)', head +
        buckets[k].map(function (r) { return gRow(r.label, r.a, r.h); }).join(''));
    });
    return out;
  }

  /* One row per game, with the opponent named. */
  function matchupCards(d, n, base) {
    return ['a', 'b'].map(function (key) {
      var t = hxTeam(d, key);
      var teamId = String(t.team.id || '');
      var list = (key === 'a' ? d.aGames : d.bGames) || [];
      var rows = [];
      list.forEach(function (x) {
        if (rows.length >= n || !x.home || !x.away) return;
        var home = String(x.home.id) === teamId;
        if (!home && String(x.away.id) !== teamId) return;
        if (skipThisGame(x, base)) return;
        var mine = home ? x.home : x.away;
        var opp = home ? x.away : x.home;
        if (mine.score == null || opp.score == null) return;
        var win = Number(mine.score) > Number(opp.score);
        var cov = x.cover ? x.cover[home ? 'home' : 'away'] : null;
        rows.push(gKeyRow(dayLabel(x.date) + ' · ' + (home ? 'vs ' : 'at ') + (opp.abbr || ''),
          esc(t.team.abbr || '') + ' ' + mine.score + '–' + opp.score + ' ' + gChip(win ? 'W' : 'L', win ? 'ok' : 'no') +
          (cov == null ? '' : ' ' + coverChip(cov === true ? 'cover' : cov === false ? 'miss' : 'push')) +
          (x.ou ? ' ' + ouChip(x.ou) : '')));
      });
      return gCard('LAST ' + Math.min(n, rows.length) + ' GAMES · ' + esc(t.team.name || t.team.abbr || ''),
        rows.join('') || gNote('No completed games in the feed yet.'));
    }).join('');
  }

  /* This page reads the timeframe under the head: the last five, the last ten,
     the season, the meetings between the two clubs, or their home and away
     splits. */
  function tabTeamAnalytics(s, g, ev, base) {
    var tf = gameTf(s);
    var tfBar = timeframeBar(s);
    var wait = '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    if (tf === 'H2H') {
      var hm = hxData(s, base);
      if (!hm.data) return tfBar + hxWait(hm);
      return tfBar + h2hMeetingsCard(hm.data, base);
    }
    var td = teamStats(s, base);
    if (!td.a || !td.b) return tfBar + wait;
    if (tf === 'Home/Away') return tfBar + splitsCards(td, base);
    var which = tf === 'L5' ? 'l5' : tf === 'L10' ? 'l10' : 'season';
    var out = avgCards(td, which, base) ||
      gCard((which === 'season' ? 'Season' : tf) + ' · TEAM AVERAGES',
        gNote('Team averages appear once the team feed has games.'));
    if (which === 'season') return tfBar + out;
    /* The game lists for both teams sit above the averages on L5 and L10, so
       the tap answers how each club played before how it averages. */
    var hx = hxData(s, base);
    if (!hx.data) return tfBar + hxWait(hx) + out;
    return tfBar + matchupCards(hx.data, which === 'l5' ? 5 : 10, base) + out;
  }

  /* The meetings both clubs share, with the line and the total of each. */
  function h2hMeetingsCard(d, base) {
    var meet = (d.h2h || []).filter(function (x) { return !skipThisGame(x, base); });
    var rows = meet.map(function (x) {
      var a = x.away || {}, h = x.home || {};
      var cov = x.cover || {};
      var bits = '';
      if (x.spread && x.spread.away != null) {
        bits += esc(a.abbr || '') + ' ' + oddsLine(x.spread.away) + ' ' +
          coverChip(cov.away === true ? 'cover' : cov.away === false ? 'miss' : 'push');
      }
      if (x.spread && x.spread.home != null) {
        bits += (bits ? ' · ' : '') + esc(h.abbr || '') + ' ' + oddsLine(x.spread.home) + ' ' +
          coverChip(cov.home === true ? 'cover' : cov.home === false ? 'miss' : 'push');
      }
      return gKeyRow(dayLabel(x.date) + ' · ' + (a.abbr || '') + ' ' + a.score + '-' + h.score + ' ' + (h.abbr || ''),
        bits + (x.ou ? ' ' + ouChip(x.ou) : ''));
    }).join('');
    return gCard('HEAD TO HEAD · LAST ' + meet.length + (meet.length === 1 ? ' MEETING' : ' MEETINGS'),
      rows || gNote('No earlier meetings in the feed.'));
  }

  /* Home and away are the two splits a bettor checks first, so this view keeps
     them apart from the rest of the season. */
  function splitsCards(td, base) {
    return ['a', 'b'].map(function (key) {
      var d = td[key] || {};
      var team = d.team || {};
      var rows = ((d.betting || {}).splits || []).filter(function (sp) {
        return /home|away/i.test(sp.label || '');
      });
      return gCard('HOME / AWAY · ' + esc(team.name || team.abbr || ''),
        rows.length
          ? '<div class="gthead"><span>Situation</span><span>Record</span><span>Cover %</span></div>' +
            rows.map(function (sp) {
              return '<div class="gtrow"><span>' + esc(sp.label) + '</span><span>' + (sp.covers || 0) + '-' +
                (sp.misses || 0) + (sp.pushes ? '-' + sp.pushes : '') + '</span><span>' +
                gPct(sp.covers, sp.misses) + '</span></div>';
            }).join('')
          : gNote('The feed has no home or away splits for this team yet.'));
    }).join('');
  }

  /* ----------------------------------------------------------- PLAYER DATA */

  var PLAYER_GROUPS = {
    qb: ['PASSING'], rb: ['RUSHING'], wr: ['RECEIVING'],
    def: ['DEFENSIVE', 'INTERCEPTIONS', 'FUMBLES', 'KICKRETURNS', 'PUNTRETURNS', 'KICKING', 'PUNTING']
  };

  function statIndex(labels, want) {
    for (var i = 0; i < labels.length; i++) if (String(labels[i]).toUpperCase() === want) return i;
    return -1;
  }
  function statValue(p, labels, want) {
    if (!p || !p.stats) return null;
    var i = statIndex(labels || [], want);
    if (i < 0 || p.stats[i] == null) return null;
    return String(p.stats[i]);
  }

  /* The first passer on each side, and the same player's rushing line. */
  function qbOf(g, side) {
    if (!g || !g.boxPlayers || !g.boxPlayers[side]) return null;
    var team = g.boxPlayers[side];
    var pass = null, rush = null;
    (team.groups || []).forEach(function (grp) {
      var name = String(grp.label || grp.name || '').toUpperCase();
      if (name === 'PASSING' && !pass) pass = grp;
      if (name === 'RUSHING' && !rush) rush = grp;
    });
    var ath = pass && pass.athletes && pass.athletes[0];
    if (!ath) return null;
    var rushAth = null;
    ((rush && rush.athletes) || []).forEach(function (p) { if (p.name === ath.name) rushAth = p; });
    return {
      name: ath.name, team: (team.team && team.team.abbr) || '',
      pass: ath, passLabels: pass.labels || [],
      rush: rushAth, rushLabels: (rush && rush.labels) || []
    };
  }

  function qbCompareCard(g) {
    var A = qbOf(g, 0), H = qbOf(g, 1);
    if (!A || !H) return '';
    function comp(q) {
      var v = statValue(q.pass, q.passLabels, 'C/ATT');
      if (v && v.indexOf('/') >= 0) return v;
      var c = statValue(q.pass, q.passLabels, 'CMP');
      if (c == null) return null;
      var a = statValue(q.pass, q.passLabels, 'ATT');
      return c + '/' + (a == null ? '0' : a);
    }
    function share(q) {
      var v = comp(q);
      if (!v) return '—';
      var bits = v.split('/');
      var c = Number(bits[0]), a = Number(bits[1]);
      return a > 0 ? ((c / a) * 100).toFixed(1) + '%' : '—';
    }
    function pair(q) { return comp(q) ? comp(q) + ' (' + share(q) + ')' : null; }
    function passNum(q, label) {
      var v = statValue(q.pass, q.passLabels, label);
      return v == null ? null : Number(v);
    }
    function rushNum(q, label) {
      var v = statValue(q.rush, q.rushLabels, label);
      return v == null ? null : Number(v);
    }
    var rows = '';
    rows += gRow('Completions', pair(A) || '—', pair(H) || '—', passNum(A, 'CMP'), passNum(H, 'CMP'));
    rows += gRow('Passing yards', statValue(A.pass, A.passLabels, 'YDS') || '—',
      statValue(H.pass, H.passLabels, 'YDS') || '—');
    rows += gRow('Passing TDs', statValue(A.pass, A.passLabels, 'TD') || '—',
      statValue(H.pass, H.passLabels, 'TD') || '—');
    rows += gRow('Interceptions', statValue(A.pass, A.passLabels, 'INT') || '—',
      statValue(H.pass, H.passLabels, 'INT') || '—');
    rows += gRow('Passer rating', statValue(A.pass, A.passLabels, 'RTG') || '—',
      statValue(H.pass, H.passLabels, 'RTG') || '—');
    rows += gRow('Rushing yards', statValue(A.rush, A.rushLabels, 'YDS') || '—',
      statValue(H.rush, H.rushLabels, 'YDS') || '—');
    rows += gRow('Rushing TDs', statValue(A.rush, A.rushLabels, 'TD') || '—',
      statValue(H.rush, H.rushLabels, 'TD') || '—', rushNum(A, 'TD'), rushNum(H, 'TD'));
    return gCard('QUARTERBACK COMPARISON',
      '<div class="gqb"><div class="gqb-side"><div class="gqb-nm">' + esc(A.name) +
        '<i>' + esc(A.team) + '</i></div></div><div class="gqb-vs">VS</div>' +
        '<div class="gqb-side r"><div class="gqb-nm">' + esc(H.name) + '<i>' + esc(H.team) + '</i></div></div></div>' +
      rows);
  }

  /* Football names its pills after the positions. Every other sport shows one
     pill per group the box score really has, so the labels always match the
     numbers under them. */
  function playerSubList(g, base) {
    var seen = {}, found = [];
    ((g && g.boxPlayers) || []).forEach(function (t) {
      (t.groups || []).forEach(function (gr) {
        var name = String(gr.label || gr.name || 'STATS').toUpperCase();
        var any = (gr.athletes || []).some(function (p) { return p.dnp || (p.stats && p.stats.length); });
        if (seen[name] || !any) return;
        seen[name] = 1;
        found.push(name);
      });
    });
    /* Before a game starts there is no box score, so there is no position to
       filter on: the roster keeps one pill and the trends keep their own. */
    if (!found.length) return [['all', 'Roster'], ['tr', 'Trends']];
    if (isFootballLeague((g && g.league) || (base && base.league))) return GAME_SUBS.players;
    var out = found.map(function (name) {
      return [name, name.charAt(0) + name.slice(1).toLowerCase()];
    });
    out.push(['tr', 'Trends']);
    return out;
  }

  function tabPlayerData(s, g, ev, base) {
    var list = playerSubList(g, base);
    var sub = gameSubFor(s, 'players', list);
    var out = gamePills(s, 'players', list);
    if (sub === 'tr') return out + playerTrendsHTML(g);
    if (sub === 'qb') out += qbCompareCard(g);
    return out + tabBoxScore(g, base, PLAYER_GROUPS[sub] || (sub === 'all' ? null : [sub]));
  }

  /* ------------------------------------------------------------- STANDINGS */

  function tabStandings(s, base) {
    var sub = gameSub(s, 'standings');
    var out = gamePills(s, 'standings');
    if (sub === 'div') {
      return out + gCard('DIVISION', gNote('The app has only the conference table today, so no division rows are shown here.'));
    }
    if (sub === 'play') {
      return out + gCard('PLAYOFF PICTURE', gNote('The app has no playoff standings feed today, so no seed rows are shown here.'));
    }
    return out + tabRankings(base);
  }

  function tabRankings(base) {
    var groups = DK.store.standings[base.league];
    if (!groups) {
      DK.loadStandings(base.league).then(function () {
        if (state.sheet && state.sheet.type === 'game') renderGameSheet(true);
      }).catch(function () {});
      return '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    }
    return '<div class="lb-head"><span class="t">STANDINGS</span>' +
        '<span class="s">' + leagueLogo(base.league, 'chip') + esc(lgOf(base.league).name) + '</span></div>' +
      standingsTable(groups, 0, base.league);
  }

  function tabScout(s, g, base, opts) {
    var isLive = base.status.state === 'live';
    var o = (g && g.oddsAll && g.oddsAll[0]) || null;
    var mp = marketProbs(o);
    var pred = g && g.predictor;

    /* Live games read from the curve; finished and upcoming games read from
       the pre-game price, which is the only number that really existed. */
    var awayP = null, homeP = null, source = '';
    if (isLive) {
      var series = probSeriesFor(s.id);
      if (series.length) {
        var last = series[series.length - 1];
        awayP = Math.round((100 - last) * 10) / 10;
        homeP = Math.round(last * 10) / 10;
        source = (g && g.winProb && g.winProb.length > 2) ? 'Live from the ESPN feed' : 'Live model';
      }
    } else if (mp) {
      awayP = mp.away;
      homeP = mp.home;
      source = base.status.state === 'final' ? 'Closing moneyline' : 'Current moneyline';
    }

    return '<div class="lb-head"><span class="t">AI READ</span><span class="s">' +
        (isLive ? 'LIVE READ' : 'PRE-GAME READ') + '</span></div>' +
      '<div class="lb-list">' +
        ((opts && opts.hideProb) ? '' : '<div class="lb-row"><span class="lb-who"><span class="lb-name">' +
          (isLive ? 'Win probability' : 'Pre-game probability') + '</span>' +
          '<span class="lb-meta">' + (awayP == null ? 'not published'
            : linkTeam(base.home.id, base.home.abbr, base.league) + ' ' + homeP + '% · ' +
              linkTeam(base.away.id, base.away.abbr, base.league) + ' ' + awayP + '%') + '</span></span>' +
          '<span class="lb-val">' + (homeP == null ? '—' : homeP + '%') + '</span></div>') +
        '<div class="lb-row"><span class="lb-who"><span class="lb-name">ESPN projection</span>' +
          '<span class="lb-meta">home side</span></span>' +
          '<span class="lb-val">' + (pred && pred.home != null ? Math.round(pred.home * 1000) / 10 + '%' : '—') + '</span></div>' +
        '<div class="lb-row"><span class="lb-who"><span class="lb-name">Source</span>' +
          '<span class="lb-meta">' + esc(source || 'no price posted') + '</span></span>' +
          '<span class="lb-val" style="font-size:11px">' + esc(isLive ? 'LIVE' : 'PRE') + '</span></div>' +
        '<div class="lb-row"><span class="lb-who"><span class="lb-name">Game state</span>' +
          '<span class="lb-meta">' + esc(DK.clockLabel(base.status)) + '</span></span>' +
          '<span class="lb-val" style="font-size:12px">' + esc(base.status.state.toUpperCase()) + '</span></div>' +
      '</div>' +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10.5px;line-height:1.5">' +
        (isLive
          ? 'The curve is the win probability published in the game feed when it has one; otherwise it is the live model, score margin scaled by time remaining.'
          : 'This game is not in play, so there is no in-game curve. The numbers above are the price the market had before the start.') +
      '</p></div>' +
      (g && g.news && g.news.length ? newsHTML(g.news, 3) : '');
  }

  function tabLines(s, g, ev, base) {
    var list = (g && g.oddsAll && g.oddsAll.length) ? g.oddsAll.slice() : ((ev && ev.oddsAll) ? ev.oddsAll.slice() : []);
    if (ev && ev.odds) {
      if (!list.length) list = [ev.odds];
      else list[0] = ev.odds;
    }
    var res = (g && g.lineResult) || (ev && ev.lineResult) || null;
    var head = (res && base.status.state === 'final') ? betResultHTML(res, base, list[0] || null) : '';
    if (!list.length) {
      return head + '<div class="empty">' +
        (head ? 'No per-book lines were published for this game.' : 'No odds posted for this game yet.') + '</div>';
    }
    var awayAbbr = base.away.abbr, homeAbbr = base.home.abbr;
    var isLive = base.status.state === 'live';
    var isFinal = base.status.state === 'final';

    var blocks = list.map(function (o, i) {
      var openA = o.open && o.open.awaySpread;
      var openT = o.open && o.open.total;
      function mv(cur, open) {
        if (cur == null || open == null || cur === open) return '';
        var up = cur > open;
        return ' <span class="' + (up ? 'arrow-up' : 'arrow-down') + '">' + (up ? '▲' : '▼') +
          Math.abs(cur - open).toFixed(1) + '</span>';
      }
      return '<div class="odds-card' + (i === 0 ? ' primary' : '') + '">' +
        '<div class="odds-head"><span class="odds-src">' + esc(o.provider || 'ESPN') + '</span>' +
          (o.live || isLive ? '<span class="badge b-mag">LIVE</span>'
            : '<span class="badge b-cyan">' + (isFinal ? 'CLOSING' : 'PRE-GAME') + '</span>') +
          (i === 0 ? '<span class="badge b-gold">BEST</span>' : '') + '</div>' +
        '<table class="tbl odds-tbl"><thead><tr><th></th><th>LINE</th><th>ODDS</th><th>OPEN</th></tr></thead><tbody>' +
          '<tr><td class="p-name">' + linkTeam(base.away.id, awayAbbr, base.league || s.league) + ' spread</td>' +
            '<td class="mono">' + oddsLine(o.awaySpread) + mv(o.awaySpread, openA) + '</td>' +
            '<td class="mono">' + oddsLine(o.awaySpreadOdds) + '</td>' +
            '<td class="mono" style="color:var(--muted)">' + oddsLine(openA) + '</td></tr>' +
          '<tr><td class="p-name">' + linkTeam(base.home.id, homeAbbr, base.league || s.league) + ' spread</td>' +
            '<td class="mono">' + oddsLine(o.homeSpread) + '</td>' +
            '<td class="mono">' + oddsLine(o.homeSpreadOdds) + '</td>' +
            '<td class="mono" style="color:var(--muted)">' + oddsLine(o.open && o.open.homeSpread) + '</td></tr>' +
          '<tr><td class="p-name">Total</td>' +
            '<td class="mono">' + (o.total != null ? 'O/U ' + o.total : '—') + mv(o.total, openT) + '</td>' +
            '<td class="mono">' + oddsLine(o.overOdds) + ' / ' + oddsLine(o.underOdds) + '</td>' +
            '<td class="mono" style="color:var(--muted)">' + (openT != null ? 'O/U ' + openT : '—') + '</td></tr>' +
          '<tr><td class="p-name">Moneyline</td>' +
            '<td class="mono">' + esc(awayAbbr) + ' / ' + esc(homeAbbr) + '</td>' +
            '<td class="mono">' + oddsLine(o.awayML) + ' / ' + oddsLine(o.homeML) + '</td>' +
            '<td class="mono" style="color:var(--muted)">' + oddsLine(o.open && o.open.awayML) + ' / ' +
              oddsLine(o.open && o.open.homeML) + '</td></tr>' +
        '</tbody></table>' +
        (o.details ? '<div class="odds-note">' + esc(o.details) + '</div>' : '') +
      '</div>';
    }).join('');

    var series = probSeriesFor(s.id);
    var last = series.length ? series[series.length - 1] : 50;
    var first = series.length ? series[0] : 50;

    var out = head +
      '<div class="sec-head" style="padding:0 14px' + (head ? ';margin-top:14px' : '') + '"><h3 class="sec-title">' +
        (isFinal ? 'CLOSING LINE BY BOOK' : 'PRE-GAME → LIVE ODDS') + '</h3>' +
        '<span class="badge b-neu">' + list.length + ' BOOK' + (list.length === 1 ? '' : 'S') + '</span></div>' +
      blocks;

    /* A completed game has no in-game curve, so the live market snapshot
       (current win probability, movement since tip-off) would only repeat the
       closing number under a LIVE label. Keep that block for open games. */
    if (!isFinal) {
      out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">MARKET SNAPSHOT</h3></div>' +
        '<div class="stat-grid">' +
          '<div class="stat-tile"><div class="st-k">Home win prob</div><div class="st-v">' + (Math.round(last * 10) / 10) + '%</div><div class="st-vs">' +
            linkTeam(base.home.id, homeAbbr, base.league || s.league) + '</div></div>' +
          '<div class="stat-tile"><div class="st-k">Move since start</div><div class="st-v">' +
            (last - first > 0 ? '+' : '') + (Math.round((last - first) * 10) / 10) + '%</div><div class="st-vs">win prob</div></div>' +
          '<div class="stat-tile"><div class="st-k">Open total</div><div class="st-v">' +
            (list[0].open && list[0].open.total != null ? list[0].open.total : '—') + '</div><div class="st-vs">now ' +
            (list[0].total != null ? list[0].total : '—') + '</div></div>' +
          '<div class="stat-tile"><div class="st-k">Provider</div><div class="st-v" style="font-size:13px">' +
            esc(list[0].provider || 'ESPN') + '</div><div class="st-vs">source</div></div>' +
        '</div>';
    }

    out += '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px">' +
        (isFinal
          ? 'Closing line and opener are the last numbers the books published before the game started.'
          : 'Lines, movement and openers are the books published for this game. Odds refresh with every poll.') +
      '</p></div>';
    return out;
  }

  /* A value built from two numbers ("5/8", "5-8", "19:49", "21/26") is read
     as a rate, so the bar compares the two rates instead of the raw digits. */
  function statWeight(v) {
    var s = String(v == null ? '' : v).trim();
    /* Clock values ("20:40", "30:12") are minutes and seconds, not a rate. */
    var clock = s.match(/^(\d{1,3}):([0-5]\d)$/);
    if (clock) return Number(clock[1]) + Number(clock[2]) / 60;
    var m = s.match(/^(\d+(?:\.\d+)?)\s*[\/-]\s*(\d+(?:\.\d+)?)$/);
    if (m) {
      var top = Number(m[1]), bot = Number(m[2]);
      return isFinite(top) && isFinite(bot) && bot > 0 ? top / bot : null;
    }
    return /^\d+(?:\.\d+)?$/.test(s) ? Number(s) : null;
  }

  function isFootballLeague(league) {
    return league === 'nfl' || league === 'cfb';
  }

  /* Football box scores arrive as ten separate groups per team (passing,
     rushing, receiving, defence…), each with its own labels. The feed order
     buries the numbers people look for, so every group gets an explicit
     column list. A combined "C/ATT" cell is split into completions and
     attempts so a live stat sheet reads plainly. */
  var FOOTBALL_GROUP_COLS = {
    passing: [['C/ATT', 'CMP', 0], ['C/ATT', 'ATT', 1], ['YDS', 'PASS YDS'], ['AVG', 'YPA'],
      ['TD', 'TD'], ['INT', 'INT'], ['SACKS', 'SCK-YDS'], ['RTG', 'RTG'], ['QBR', 'QBR']],
    rushing: [['CAR', 'CAR'], ['YDS', 'RUSH YDS'], ['AVG', 'YPC'], ['TD', 'TD'], ['LONG', 'LONG']],
    receiving: [['REC', 'REC'], ['TGTS', 'TGTS'], ['YDS', 'REC YDS'], ['AVG', 'YPR'], ['TD', 'TD'], ['LONG', 'LONG']],
    fumbles: [['FUM', 'FUM'], ['LOST', 'LOST'], ['REC', 'REC']],
    defensive: [['TOT', 'TKL'], ['SOLO', 'SOLO'], ['SACKS', 'SCK'], ['TFL', 'TFL'], ['PD', 'PD'], ['QB HTS', 'QBH'], ['TD', 'TD']],
    interceptions: [['INT', 'INT'], ['YDS', 'YDS'], ['TD', 'TD']],
    kickReturns: [['NO', 'KR'], ['YDS', 'YDS'], ['AVG', 'AVG'], ['LONG', 'LONG'], ['TD', 'TD']],
    puntReturns: [['NO', 'PR'], ['YDS', 'YDS'], ['AVG', 'AVG'], ['LONG', 'LONG'], ['TD', 'TD']],
    kicking: [['FG', 'FG'], ['PCT', 'FG%'], ['LONG', 'LONG'], ['XP', 'XP'], ['PTS', 'PTS']],
    punting: [['NO', 'PUNTS'], ['YDS', 'YDS'], ['AVG', 'AVG'], ['TB', 'TB'], ['IN 20', 'IN 20'], ['LONG', 'LONG']]
  };

  /* Passing group wording that a casual reader would otherwise have to guess. */
  var FOOTBALL_GROUP_NOTES = {
    passing: 'CMP completions · ATT attempts',
    rushing: 'CAR carries',
    receiving: 'REC catches · TGTS targets'
  };

  function footballCols(groupName, labels) {
    var spec = FOOTBALL_GROUP_COLS[groupName];
    if (!spec) return null;
    var out = [];
    spec.forEach(function (want) {
      for (var i = 0; i < labels.length; i++) {
        if (String(labels[i]).toUpperCase() !== String(want[0]).toUpperCase()) continue;
        var dup = out.some(function (c) { return c.i === i && (c.part == null || c.part === want[2]); });
        if (!dup) out.push({ i: i, l: want[1] || labels[i], part: want[2] });
        return;
      }
    });
    return out.length ? out : null;
  }

  function statCell(stats, col) {
    var v = (stats || [])[col.i];
    if (col.part != null) {
      var parts = String(v == null ? '' : v).split('/');
      return parts[col.part] != null && parts[col.part] !== '' ? parts[col.part] : '0';
    }
    return v == null || v === '' ? '0' : String(v);
  }

  /* Index of the group's leader, measured on its first plain numeric column. */
  function groupTopIndex(athletes, cols) {
    for (var c = 0; c < cols.length; c++) {
      if (cols[c].part != null) continue;
      var best = -Infinity, at = 0, seen = 0;
      athletes.forEach(function (p, i) {
        var v = Number(statCell(p.stats, cols[c]));
        if (!isFinite(v)) return;
        seen++;
        if (v > best) { best = v; at = i; }
      });
      if (seen > 1 && best > 0) return at;
    }
    return 0;
  }

  /* The stat columns worth showing on a roster card, in this order. */
  function statCols(labels) {
    var want = ['PTS', 'REB', 'AST', '+/-', '3PM', '3PA', 'MIN',
      'YDS', 'TD', 'REC', 'CAR', 'G', 'A', 'SOG', 'SV', 'K', 'ERA', 'H', 'RBI'];
    var idx = [];
    want.forEach(function (w) {
      for (var i = 0; i < labels.length; i++) {
        if (String(labels[i]).toUpperCase() === w && idx.indexOf(i) === -1) { idx.push(i); return; }
      }
    });
    /* Fill up to seven columns from whatever else the feed sent. */
    for (var j = 0; j < labels.length && idx.length < 7; j++) {
      if (idx.indexOf(j) === -1) idx.push(j);
    }
    return idx.slice(0, 7);
  }

  function rosterTeamHead(team, isHome, count, expanded, league) {
    var nm = team.name || team.abbr || '';
    return '<div class="roster-head">' +
      '<span class="rk" style="color:' + (isHome ? 'var(--mint)' : 'var(--cyan)') + '">' + (isHome ? 'HOME' : 'AWAY') + '</span>' +
      '<button type="button" class="rn roster-team-link" data-action="open-team" data-id="' + esc(team.id || '') +
        '" data-abbr="' + esc(team.abbr || '') + '" data-league="' + esc(league || '') + '" data-name="' + esc(nm) +
        '" aria-label="Open ' + esc(nm) + ' team page">' +
        '<span class="rn-t">' + esc(nm) + '</span><span class="rn-go">TEAM ▸</span>' +
      '</button>' +
      '<button type="button" class="rc roster-toggle" data-action="game-roster-toggle" data-id="' + esc(team.id) +
        '" aria-expanded="' + (expanded ? 'true' : 'false') + '" aria-label="' + (expanded ? 'Hide ' : 'Show ') + esc(nm) + ' players">' +
        (count == null ? '' : count + ' PLAYERS · ') + (expanded ? '▲' : '▼') + '</button>' +
    '</div>';
  }

  /* BOX SCORE: every player on both teams with their line for this game.
     Football games open with both teams already expanded, because the live
     stat lines (carries, completions, attempts, targets) are the reason to
     be here. */
  function tabBoxScore(g, base, groups) {
    if (!g || !g.boxPlayers || !g.boxPlayers.some(function (team) {
      return team.groups.some(function (group) { return group.athletes.length; });
    })) return rosterPlayers(g || base);
    var football = isFootballLeague(g.league || (base && base.league));
    var expanded = (state.sheet && state.sheet.rosterExpanded) || {};
    /* A pill on PLAYER DATA names the groups it shows. If no group in this
       sport matches, every group stays: a filter must never empty the page. */
    var wanted = (groups && groups.length) ? groups : null;
    if (wanted) {
      var hit = false;
      g.boxPlayers.forEach(function (t) {
        (t.groups || []).forEach(function (gr) {
          var nm = String(gr.label || gr.name || '').toUpperCase();
          if (wanted.indexOf(nm) >= 0 && (gr.athletes || []).length) hit = true;
        });
      });
      if (!hit) wanted = null;
    }
    return g.boxPlayers.map(function (team) {
      var isHome = g.home && String(team.team.id) === String(g.home.id);
      /* Both teams show their players at once: the reason to open this page is
         to read the two lineups against each other. */
      var open = expanded[team.team.id] === undefined ? true : !!expanded[team.team.id];
      return '<div class="roster-team">' +
        rosterTeamHead(team.team, isHome, team.groups.reduce(function (n, gr) { return n + gr.athletes.length; }, 0), open, g.league || (base && base.league)) +
        (!open ? '' :
        team.groups.map(function (grp) {
          var gtitle = String(grp.label || grp.name || 'STATS').toUpperCase();
          if (wanted && wanted.indexOf(gtitle) < 0) return '';
          var athletes = (grp.athletes || []).filter(function (p) { return p.dnp || (p.stats && p.stats.length); });
          if (!athletes.length) return '';
          var labels = grp.labels || [];
          var fcols = football ? footballCols(grp.name, labels) : null;
          var cols = fcols || statCols(labels).map(function (ci) { return { i: ci, l: labels[ci] || '' }; });
          var top = groupTopIndex(athletes, cols);
          var cls = cols.length === 5 ? ' five' : cols.length === 6 ? ' six'
            : cols.length === 8 ? ' eight' : cols.length === 9 ? ' nine' : '';
          var note = fcols ? (FOOTBALL_GROUP_NOTES[grp.name] || '') : '';
          var title = gtitle;
          return '<div class="pc-group">' +
            '<div class="pcg-head"><span class="pcg-t">' + esc(title) + '</span>' +
              (note ? '<span class="pcg-n">' + esc(note) + '</span>' : '') + '</div>' +
            athletes.map(function (p, i) {
              if (p.dnp) {
                return '<div class="player-card" role="button" tabindex="0" data-action="open-athlete" data-id="' + esc(p.id || '') +
                    '" data-league="' + esc(g.league) + '" data-name="' + esc(p.name) + '">' +
                  '<div class="pc-top"><span class="pc-name">' + esc(p.name) + '</span>' +
                    '<span class="pc-num">' + (p.jersey ? '#' + esc(p.jersey) : esc(p.pos || '')) + '</span>' +
                    '<span class="pc-top-badge" style="background:var(--muted-2);color:#0a0d14">DNP</span></div>' +
                  (p.note ? '<div class="lb-meta">' + esc(p.note) + '</div>' : '') +
                '</div>';
              }
              return '<div class="player-card" role="button" tabindex="0" data-action="open-athlete" ' +
                  'data-id="' + esc(p.id) + '" data-league="' + esc(g.league) + '" data-name="' + esc(p.name) + '">' +
                '<div class="pc-top">' +
                  '<span class="pc-num">' + (p.jersey ? '#' + esc(p.jersey) : '') + '</span>' +
                  '<span class="pc-name">' + esc(p.name) + '</span>' +
                  '<span class="pc-pos">' + esc(p.pos || '') + '</span>' +
                  '<span class="pc-team">' + esc(team.team.abbr) + '</span>' +
                  (i === top && athletes.length > 1 ? '<span class="pc-top-badge">TEAM TOP</span>' : '') +
                '</div>' +
                '<div class="pc-stats' + cls + '">' + cols.map(function (col) {
                  return '<div class="pc-stat"><b>' + esc(statCell(p.stats, col)) + '</b>' +
                    '<em>' + esc(col.l) + '</em></div>';
                }).join('') + '</div>' +
              '</div>';
            }).join('') +
          '</div>';
        }).join('')) +
      '</div>';
    }).join('') +
        '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">' +
      (football
        ? 'Live box score, refreshed every 2 seconds while open. CMP/ATT are completions and attempts, CAR is carries, TGTS is targets. Tap a team name for its team page, the arrow to fold its players, or a player for their profile.'
        : 'Tap a team name for its team page, the arrow to fold its players away, or a player for their profile.') +
      '</p></div>';
  }

  /* Before a game starts there is no box score, so show current rosters.
     These are team rosters, not a confirmed game-day lineup. */
  function rosterPlayers(g) {
    if (!g || !g.away || !g.home) return '<div class="empty">Roster not available for this game yet.</div>';
    var s = state.sheet;
    if (!s || s.type !== 'game') return '';
    var league = g.league || s.league;
    var sides = [g.away, g.home];
    var expanded = s.rosterExpanded || {};
    s.rosterData = s.rosterData || {};

    return sides.map(function (team, i) {
      var id = String(team.id || '');
      var open = !!expanded[id];
      var data = s.rosterData[id];
      if (open && id && !data) {
        data = s.rosterData[id] = { loading: true };
        DK.loadTeam(league, id, true).then(function (d) {
          if (d.rosterError) throw new Error(d.rosterError);
          data.loading = false;
          data.players = d.roster || [];
          if (state.sheet === s) renderGameSheet(true);
        }).catch(function () {
          data.loading = false;
          data.error = true;
          if (state.sheet === s) renderGameSheet(true);
        });
      }
      var content = '';
      if (open) {
        if (!id || (data && data.error)) {
          content = '<div class="empty" style="padding:14px">Roster unavailable. <button class="btn sm" data-action="game-roster-retry" data-id="' + esc(id) + '">RETRY</button></div>';
        } else if (!data || data.loading) {
          content = '<div class="empty" style="padding:14px">Loading roster…</div>';
        } else if (!data.players.length) {
          content = '<div class="empty" style="padding:14px">Roster not published for this team.</div>';
        } else {
          content = data.players.map(function (p) {
            return '<div class="player-card" role="button" tabindex="0" data-action="open-athlete" ' +
                'data-id="' + esc(p.id) + '" data-league="' + esc(league) + '" data-name="' + esc(p.name) + '">' +
              '<div class="pc-top">' +
                '<span class="pc-num">' + (p.jersey ? '#' + esc(p.jersey) : '') + '</span>' +
                '<span class="pc-name">' + esc(p.name) + '</span>' +
                '<span class="pc-pos">' + esc(p.pos || '') + '</span>' +
                '<span class="pc-team">' + esc(team.abbr) + '</span>' +
                (p.injury ? '<span class="pc-top-badge" style="background:var(--red);color:#fff">' + esc(String(p.injury).toUpperCase()) + '</span>' : '') +
              '</div></div>';
          }).join('');
        }
      }
      return '<div class="roster-team">' + rosterTeamHead(team, i === 1, data && data.players ? data.players.length : null, open, league) + content + '</div>';
    }).join('') + '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">' +
      'Tap a team name for its team page, or the arrow to show its current roster. These are not confirmed game-day lineups. Tap a player for their profile.</p></div>';
  }

  function tabProb(s, g, base) {
    var series = probSeriesFor(s.id);
    var last = series.length ? series[series.length - 1] : 50;
    var pred = g && g.predictor;
    var awayP = Math.round((100 - last) * 10) / 10;
    var homeP = Math.round(last * 10) / 10;

    return '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">WIN PROBABILITY</h3>' +
        '<span class="badge b-cyan">' + (g && g.winProb && g.winProb.length > 2 ? 'LIVE FEED' : 'LIVE MODEL') + '</span></div>' +
      '<div class="wp-hero">' +
        '<div class="wp-hero-top">' +
          '<span>' + linkTeam(base.away.id, base.away.abbr, g ? g.league : base.league, 'wp-name') + ' <b>' + awayP + '%</b></span>' +
          '<span>' + linkTeam(base.home.id, base.home.abbr, g ? g.league : base.league, 'wp-name') + ' <b>' + homeP + '%</b></span>' +
        '</div>' +
        '<canvas class="wp-canvas big" data-id="' + esc(s.id) + '" data-chart="big"></canvas>' +
        '<div class="wp-axis"><span>tip-off</span><span>' + esc(DK.clockLabel(base.status)) + '</span></div>' +
      '</div>' +
      '<div class="wp-bar" style="margin:10px 14px 0"><div class="wp-a" style="width:' + awayP + '%"></div>' +
        '<div class="wp-b" style="width:' + homeP + '%"></div></div>' +
      '<div class="stat-grid" style="margin-top:12px">' +
        '<div class="stat-tile"><div class="st-k">Home win prob</div><div class="st-v">' + homeP + '%</div><div class="st-vs">' +
          linkTeam(base.home.id, base.home.abbr, g ? g.league : base.league) + '</div></div>' +
        '<div class="stat-tile"><div class="st-k">Away win prob</div><div class="st-v">' + awayP + '%</div><div class="st-vs">' +
          linkTeam(base.away.id, base.away.abbr, g ? g.league : base.league) + '</div></div>' +
        (pred ? '<div class="stat-tile"><div class="st-k">ESPN projection</div><div class="st-v">' +
          (pred.home != null ? Math.round(pred.home * 1000) / 10 + '%' : '—') + '</div><div class="st-vs">home</div></div>' : '') +
        '<div class="stat-tile"><div class="st-k">Plot points</div><div class="st-v">' + series.length + '</div><div class="st-vs">this game</div></div>' +
      '</div>' +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px">' +
        (g && g.winProb && g.winProb.length > 2
          ? 'This curve is the win probability published in the game feed; it advances with every play.'
          : 'The feed has not published a curve for this game yet, so this is the live model: score margin scaled by time remaining. It moves on every poll.') +
      '</p></div>';
  }

  function tabInjuries(g) {
    if (!g || !g.injuries || !g.injuries.length) return '<div class="empty">No injuries reported for this game.</div>';
    return '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">INJURY REPORT</h3>' +
        '<span class="badge b-out">' + g.injuries.filter(function (i) { return /out/i.test(i.status); }).length + ' OUT</span></div>' +
      g.injuries.map(function (i) {
        var cls = /out/i.test(i.status) ? 'b-out' : (/day/i.test(i.status) || /GTD/i.test(i.fantasy)) ? 'b-dtd' : 'b-gtd';
        var detail = [i.body, i.side && i.side !== 'Not Specified' ? i.side : '', i.detail,
          i.returnDate ? 'return ' + i.returnDate : ''].filter(Boolean).join(' · ');
        return '<div class="trend-row" style="align-items:flex-start">' +
          '<div style="min-width:0"><div class="trend-name">' + linkPlayer(i.id, i.name, g.league) +
            ' <span class="muted" style="font-weight:700;font-size:10px">' +
              linkTeam(i.teamId, i.teamAbbr, g.league, 'muted') + ' · ' + esc(i.pos) + '</span></div>' +
            '<div class="trend-meta" style="white-space:normal;line-height:1.45;margin-top:3px">' +
              esc(detail || 'No details posted') + '</div></div>' +
          '<span class="badge ' + cls + '">' + esc(i.fantasy || i.status) + '</span>' +
        '</div>';
      }).join('');
  }

  /* ------------------------------------------------------------- TRENDS ENGINE
     Streaks and "X of last N" lines built from the real game logs and team
     schedules, e.g. "LeBron James has scored 8+ points in 6 straight games"
     or "Nuggets have won 4 of their last 5". */

  function trendsKey(g) { return g.league + ':' + g.id; }

  function statWords(label) {
    var map = {
      PTS: ['scored', 'points'],
      REB: ['grabbed', 'rebounds'],
      AST: ['dished out', 'assists'],
      STL: ['recorded', 'steals'],
      BLK: ['blocked', 'shots'],
      '3PM': ['hit', 'three-pointers'],
      '3PT': ['hit', 'threes'],
      MIN: ['played', 'minutes'],
      TO: ['gave away', 'turnovers'],
      PF: ['committed', 'fouls'],
      G: ['scored', 'goals'],
      A: ['recorded', 'assists'],
      SOG: ['put', 'shots on goal'],
      SV: ['made', 'saves'],
      H: ['recorded', 'hits'],
      HR: ['hit', 'home runs'],
      RBI: ['drove in', 'runs'],
      R: ['scored', 'runs'],
      K: ['struck out', 'batters'],
      TB: ['totaled', 'bases'],
      SB: ['stole', 'bases'],
      PYDS: ['threw for', 'yards'],
      YDS: ['gained', 'yards'],
      RYDS: ['rushed for', 'yards'],
      REC: ['caught', 'passes'],
      RECYDS: ['gained', 'receiving yards'],
      TD: ['scored', 'touchdowns'],
      TKL: ['recorded', 'tackles'],
      SACK: ['recorded', 'sacks'],
      SOT: ['put', 'shots on target']
    };
    var key = String(label || '').toUpperCase();
    if (map[key]) return map[key];
    return ['posted', String(label || 'stats').toLowerCase()];
  }

  var STAT_PRIORITY = ['PTS', 'G', 'H', 'PYDS', 'REB', 'AST', 'YDS', 'RYDS', 'REC', 'SOG', 'RBI', 'A', 'TD',
    'HR', '3PM', 'STL', 'BLK', 'K', 'TKL', 'SACK', 'SOT', 'R', 'TB', 'SB'];

  /* Column values, most recent game first, or null when the column is not a
     plain number (e.g. "9-17" shooting lines). */
  function numericColumn(games, idx) {
    var out = [];
    for (var i = 0; i < games.length; i++) {
      var cell = games[i].stats ? games[i].stats[idx] : null;
      if (cell == null) return null;
      var s = String(cell);
      if (/^\d+-\d+$/.test(s)) return null;
      var n = parseFloat(s);
      if (!isFinite(n)) return null;
      out.push(n);
    }
    return out.length >= 3 ? out : null;
  }

  function thresholdsFor(max) {
    if (max >= 200) return [200, 175, 150, 125, 100, 75, 50, 25];
    if (max >= 60) return [60, 50, 40, 30, 25, 20, 15, 10];
    if (max >= 15) return [40, 30, 25, 20, 15, 12, 10, 8, 6, 5, 3];
    if (max >= 6) return [10, 8, 6, 5, 4, 3, 2];
    return [5, 4, 3, 2, 1];
  }

  function bestTrend(values) {
    if (!values || values.length < 3) return null;
    var max = 0;
    values.forEach(function (v) { if (v > max) max = v; });
    var thresholds = thresholdsFor(max);
    var best = null;

    function counts(th) {
      var streak = 0;
      for (var i = 0; i < values.length; i++) {
        if (values[i] >= th) streak++;
        else break;
      }
      var in5 = 0, in10 = 0;
      for (var j = 0; j < values.length; j++) {
        if (values[j] >= th) {
          if (j < 5) in5++;
          if (j < 10) in10++;
        }
      }
      return { th: th, streak: streak, in5: in5, in10: in10 };
    }

    /* 1. longest active streak of 3 or more */
    thresholds.forEach(function (th) {
      var c = counts(th);
      if (c.streak < 3) return;
      if (!best || c.streak > best.streak || (c.streak === best.streak && c.th > best.th)) {
        best = { th: c.th, streak: c.streak, in5: c.in5, in10: c.in10, mode: 'streak' };
      }
    });
    if (best) return best;

    /* 2. otherwise, how often it happened */
    thresholds.forEach(function (th) {
      var c = counts(th);
      var cand = null;
      if (c.in5 >= 4) cand = { th: c.th, streak: c.streak, in5: c.in5, in10: c.in10, mode: 'of5' };
      else if (c.in10 >= 6 && values.length >= 8) cand = { th: c.th, streak: c.streak, in5: c.in5, in10: c.in10, mode: 'of10' };
      if (cand && (!best || cand.th > best.th)) best = cand;
    });
    return best;
  }

  function trendSentence(subject, label, t) {
    var words = statWords(label);
    var verb = words[0];
    var noun = words[1];
    if (t.mode === 'streak') {
      return subject + ' has ' + verb + ' ' + t.th + '+ ' + noun + ' in ' + t.streak + ' straight games';
    }
    if (t.mode === 'of5') {
      return subject + ' has ' + verb + ' ' + t.th + '+ ' + noun + ' in ' + t.in5 + ' of the last 5';
    }
    return subject + ' has ' + verb + ' ' + t.th + '+ ' + noun + ' in ' + t.in10 + ' of the last 10';
  }

  /* Rank the log's columns, then keep the two strongest trend lines. */
  function playerTrendLines(d, playerName) {
    var games = d.games || [];
    var labels = d.gameLabels || [];
    if (!games.length || !labels.length) return [];
    var cols = [];
    labels.forEach(function (label, i) {
      var values = numericColumn(games, i);
      if (!values) return;
      var pri = STAT_PRIORITY.indexOf(String(label).toUpperCase());
      cols.push({ label: label, values: values, pri: pri === -1 ? 99 : pri });
    });
    cols.sort(function (a, b) { return a.pri - b.pri; });

    var lines = [];
    for (var i = 0; i < cols.length && lines.length < 2; i++) {
      var t = bestTrend(cols[i].values);
      if (!t) continue;
      lines.push({ text: trendSentence(playerName, cols[i].label, t), mode: t.mode, streak: t.streak, th: t.th, label: cols[i].label });
    }
    return lines;
  }

  function teamTrendLines(d, name) {
    var out = [];
    var l5 = d.last5 || [];
    var l10 = d.last10 || [];

    if (l5.length >= 3) {
      var w5 = l5.filter(function (g) { return g.won; }).length;
      var formText;
      if (w5 === 0) formText = name + ' have lost their last ' + l5.length;
      else if (w5 === l5.length) formText = name + ' have won their last ' + l5.length;
      else formText = name + ' have won ' + w5 + ' of their last ' + l5.length;
      out.push({
        text: formText,
        tone: w5 > l5.length / 2 ? 'good' : w5 < l5.length / 2 ? 'bad' : 'mid',
        kind: 'form'
      });
    }
    if (l10.length >= 6) {
      var w10 = l10.filter(function (g) { return g.won; }).length;
      out.push({
        text: name + ' are ' + w10 + '-' + (l10.length - w10) + ' in their last ' + l10.length,
        tone: w10 > l10.length / 2 ? 'good' : w10 < l10.length / 2 ? 'bad' : 'mid',
        kind: 'form'
      });
    }

    /* active win / loss streak */
    if (l10.length >= 2) {
      var first = l10[0].won;
      var run = 0;
      for (var i = 0; i < l10.length; i++) {
        if (l10[i].won === first) run++;
        else break;
      }
      if (run >= 2) {
        out.push({
          text: name + ' have ' + (first ? 'won' : 'lost') + ' ' + run + ' straight',
          tone: first ? 'good' : 'bad',
          kind: 'streak'
        });
      }
    }

    var scored = l5.map(function (g) { return g.mineScore; }).filter(function (v) { return v != null; });
    var st = bestTrend(scored);
    if (st) {
      out.push({
        text: name + ' have ' + (st.mode === 'streak'
          ? 'scored ' + st.th + '+ in ' + st.streak + ' straight games'
          : 'scored ' + st.th + '+ in ' + st.in5 + ' of their last 5'),
        tone: 'mid',
        kind: 'offense'
      });
    }

    var allowed = l5.map(function (g) { return g.oppScore; }).filter(function (v) { return v != null; });
    if (allowed.length >= 3) {
      var avgAllowed = allowed.reduce(function (a, b) { return a + b; }, 0) / allowed.length;
      out.push({
        text: name + ' are allowing ' + avgAllowed.toFixed(1) + ' per game over their last ' + allowed.length,
        tone: 'mid',
        kind: 'defense'
      });
    }

    /* season home / road splits from the full schedule */
    var home = (d.games || []).filter(function (g) { return g.state === 'final' && g.home; });
    var road = (d.games || []).filter(function (g) { return g.state === 'final' && !g.home; });
    if (home.length >= 4) {
      var hw = home.filter(function (g) { return g.won; }).length;
      out.push({ text: name + ' are ' + hw + '-' + (home.length - hw) + ' at home', tone: 'mid', kind: 'split' });
    }
    if (road.length >= 4) {
      var rw = road.filter(function (g) { return g.won; }).length;
      out.push({ text: name + ' are ' + rw + '-' + (road.length - rw) + ' on the road', tone: 'mid', kind: 'split' });
    }
    return out;
  }

  /* Load both teams plus their key players, once per game. */
  function loadGameTrends(g) {
    var key = trendsKey(g);
    var existing = state.trends[key];
    if (existing && (existing.loading || existing.done)) return;

    var store = { loading: true, done: false, teams: {}, players: [] };
    state.trends[key] = store;

    var teams = [g.away, g.home].filter(function (t) { return t && t.id; });

    function finish() {
      store.loading = false;
      store.done = true;
      if (state.sheet && state.sheet.type === 'game' && state.sheet.id === g.id && state.sheet.tab === 'trends') {
        renderGameSheet(true);
      }
    }

    var teamJobs = teams.map(function (t) {
      return DK.loadTeam(g.league, t.id, true).then(function (d) {
        store.teams[t.id] = d;
      }).catch(function () {});
    });

    Promise.all(teamJobs).then(function () {
      /* Prefer the live box score for the names, and fall back to each team's
         roster when a league's summary carries no player rows. */
      var picks = [];
      (g.boxPlayers || []).forEach(function (block) {
        var list = [];
        (block.groups || []).forEach(function (grp) {
          (grp.athletes || []).forEach(function (a) { if (!a.dnp && a.id) list.push(a); });
        });
        list.sort(function (a, b) { return (b.starter ? 1 : 0) - (a.starter ? 1 : 0); });
        list.slice(0, 3).forEach(function (a) {
          picks.push({
            id: a.id, name: a.name, headshot: a.headshot, pos: a.pos,
            teamAbbr: block.team.abbr, teamColor: block.team.color
          });
        });
      });

      if (!picks.length) {
        teams.forEach(function (t) {
          var d = store.teams[t.id];
          if (!d || !d.roster) return;
          d.roster.slice(0, 3).forEach(function (p) {
            picks.push({
              id: p.id, name: p.name, headshot: p.headshot, pos: p.pos,
              teamAbbr: (d.team && d.team.abbr) || t.abbr, teamColor: (d.team && d.team.color) || t.color
            });
          });
        });
      }

      picks = picks.slice(0, 6);
      store.players = picks.map(function (p) { return { info: p, data: null, lines: [] }; });
      if (!picks.length) { finish(); return; }

      var playerJobs = picks.map(function (p, i) {
        return DK.loadPlayer(g.league, p.id).then(function (d) {
          store.players[i].data = d;
          store.players[i].lines = playerTrendLines(d, p.name);
        }).catch(function () {});
      });
      Promise.all(playerJobs).then(finish, finish);
    }, finish);
  }

  function trendBox(text, tone, action) {
    var color = tone === 'good' ? 'var(--green)' : tone === 'bad' ? 'var(--red)' : tone === 'mid' ? 'var(--gold)' : 'var(--cyan)';
    var inner = '<span class="trbox-bar" style="background:' + color + '"></span>' +
      '<span class="trbox-t">' + esc(text) + '</span>';
    if (action) return '<button class="trbox" ' + action + '>' + inner + '</button>';
    return '<div class="trbox">' + inner + '</div>';
  }

  /* One load serves both pages: TRENDS reads the two clubs, PLAYER DATA reads
     the tracked players. */
  function trendsState(g) {
    var key = trendsKey(g);
    var store = state.trends[key];
    if (!store) {
      loadGameTrends(g);
      store = state.trends[key];
    }
    return store;
  }

  /* TRENDS holds this game's series, then the two clubs' live form. */
  function tabTrends(g) {
    if (!g) return '<div class="empty">Trends load with the box score.</div>';
    var store = trendsState(g);
    var out = '';
    if (g.series && g.series.length) {
      out += '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">HEAD TO HEAD</h3>' +
        '<span class="badge b-gold">SEASON</span></div>' +
        '<div class="box-grid">' + g.series.map(function (x) {
          return trendBox((x.title ? x.title + ': ' : '') + x.summary, 'mid');
        }).join('') + '</div>';
    }
    out += teamTrendsHTML(g, store);
    out += '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px">' +
      'Trends are computed from each team\'s real schedule, refreshed with the feed. ' +
      'Player trends are on PLAYER DATA.</p></div>';
    return out;
  }

  function teamTrendsHTML(g, store) {
    if (!store || (!store.done && !store.loading)) {
      return '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    }
    if (store.loading && !Object.keys(store.teams).length) {
      return '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">TEAM TRENDS</h3></div>' +
        '<div class="skeleton-row"><span></span><span></span></div>';
    }
    var teamHtml = '';
    [g.away, g.home].forEach(function (t) {
      if (!t || !t.id) return;
      var d = store.teams[t.id];
      if (!d) return;
      var name = t.name || t.abbr;
      var lines = teamTrendLines(d, name);
      if (!lines.length) return;
      teamHtml += '<div class="trteam">' +
        '<button class="trteam-head" data-action="open-team" data-id="' + esc(t.id) + '" data-abbr="' + esc(t.abbr) +
          '" data-league="' + esc(g.league) + '" data-name="' + esc(name) + '">' +
          logoImg(t.logo, 'mini-logo', t.abbr) +
          '<span>' + esc(name) + '</span><span class="trteam-go">TEAM ▸</span>' +
        '</button>' +
        '<div class="box-grid tight">' + lines.slice(0, 4).map(function (l) {
          return trendBox(l.text, l.tone);
        }).join('') + '</div>' +
      '</div>';
    });
    return '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">TEAM TRENDS</h3>' +
      '<span class="badge b-cyan">LIVE FORM</span></div>' +
      (teamHtml || '<div class="empty">No team trends yet — the schedule feed has no completed games.</div>');
  }

  function playerTrendsHTML(g) {
    if (!g) return '<div class="empty">Player trends load with the box score.</div>';
    var store = trendsState(g);
    var tracked = store ? store.players.filter(function (p) { return p.lines && p.lines.length; }).length : 0;
    var head = '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">PLAYER TRENDS</h3>' +
      '<span class="badge b-mag">' + tracked + ' TRACKED</span></div>';
    if (!store) return head + '<div class="skeleton-row"><span></span><span></span></div>';
    if (store.loading && !store.players.length) {
      return head + '<div class="skeleton-row"><span></span><span></span></div>';
    }
    var playerHtml = '';
    store.players.forEach(function (p) {
      if (!p.lines || !p.lines.length) return;
      var info = p.info;
      playerHtml += '<div class="trplayer">' +
        '<button class="trplayer-head" data-action="open-player" data-id="' + esc(info.id) + '" data-league="' + esc(g.league) +
          '" data-name="' + esc(info.name) + '">' +
          (info.headshot
            ? '<img class="trplayer-img" src="' + esc(info.headshot) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />'
            : '<span class="face" style="background:' + esc(info.teamColor || '#22e1ff') + '">' + esc(initials(info.name)) + '</span>') +
          '<span class="trplayer-who"><b>' + esc(info.name) + '</b>' +
            '<em>' + esc(info.teamAbbr || '') + (info.pos ? ' · ' + esc(info.pos) : '') + '</em></span>' +
          '<span class="trplayer-go">STATS ▸</span>' +
        '</button>' +
        '<div class="trplayer-lines">' + p.lines.map(function (l) {
          return '<span class="trline' + (l.mode === 'streak' ? ' hot' : '') + '">' +
            (l.mode === 'streak' ? '<b class="trline-tag">STREAK</b> ' : '') + esc(l.text) + '</span>';
        }).join('') + '</div>' +
      '</div>';
    });
    return head + (playerHtml || (store.loading
      ? '<div class="skeleton-row"><span></span><span></span></div>'
      : '<div class="empty">No player logs published for this game yet.</div>'));
  }

  /* A finished game has one closing line, and the feed keeps it in the record
     list too, so the ATS card and the market card read the same numbers. */
  function gameClosingLine(g, ev) {
    return (g && g.lineResult) || (ev && ev.lineResult) || null;
  }


  function tabNews(g) {
    if (!g || !g.news || !g.news.length) return '<div class="empty">No related headlines yet.</div>';
    return g.news.map(function (a) {
      return '<article class="story" data-action="open-article" data-id="' + esc(a.id) + '">' +
        (a.image ? '<img class="story-img" src="' + esc(a.image) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />'
          : '<div class="story-thumb">ESPN</div>') +
        '<div class="story-body"><div class="story-kicker">' + esc(a.type || 'NEWS') + '</div>' +
        '<div class="story-title">' + esc(a.headline) + '</div>' +
        '<div class="story-meta">' + esc(DK.relative(new Date(a.published).getTime())) + '</div></div></article>';
    }).join('');
  }

  /* ------------------------------------------------------------- TEAM SHEET */
  function gameBox(g, league) {
    var won = g.won;
    var tone = g.state === 'final' ? (won ? 'var(--green)' : 'var(--red)') : 'var(--cyan)';
    var score = (g.mineScore != null && g.oppScore != null) ? g.mineScore + '-' + g.oppScore : '';

    /* The closing pre-game line this team had, and how it graded. An upcoming
       game shows the line the market has now, with no grade yet. */
    var lineRows = '';
    if (g.line) {
      var spreadTxt = g.myLine != null ? oddsLine(g.myLine) : '';
      var totalTxt = g.line.total != null ? 'O/U ' + g.line.total : '';
      var coverChip = '';
      if (g.lineResult) {
        if (g.myCover === true) coverChip = '<em class="gb-chip ok">COVERED</em>';
        else if (g.myCover === false) coverChip = '<em class="gb-chip no">NO COVER</em>';
        else if (g.myLine != null) coverChip = '<em class="gb-chip push">PUSH</em>';
      }
      var ouChip = '';
      if (g.ouResult === 'over') ouChip = '<em class="gb-chip ok">OVER</em>';
      else if (g.ouResult === 'under') ouChip = '<em class="gb-chip ok">UNDER</em>';
      else if (g.ouResult === 'push') ouChip = '<em class="gb-chip push">PUSH</em>';
      lineRows =
        (spreadTxt ? '<span class="gbox-line"><b>' + esc(spreadTxt) + '</b>' + coverChip + '</span>' : '') +
        (totalTxt ? '<span class="gbox-line"><b>' + esc(totalTxt) + '</b>' + ouChip + '</span>' : '');
    }
    return '<div class="gbox" role="button" tabindex="0" data-action="open-game" data-game="' + esc(g.id) +
        '" data-league="' + esc(league) + '" data-gtab="stats"' +
        ' data-name="' + esc((g.home ? 'vs ' : 'at ') + (g.opp.abbr || g.opp.name || '')) + '">' +
      '<span class="gbox-top">' +
        logoImg(g.opp.logo, 'gbox-logo', g.opp.abbr) +
        '<span class="gbox-tag" style="color:' + tone + '">' +
          (g.state === 'final' ? (won ? 'W' : 'L') : g.state === 'live' ? 'LIVE' : 'NEXT') + '</span>' +
      '</span>' +
      '<span class="gbox-opp">' + (g.home ? 'vs ' : '@ ') + esc(g.opp.abbr || g.opp.name || '') + '</span>' +
      '<span class="gbox-score">' + esc(score) + '</span>' +
      lineRows +
      '<span class="gbox-date">' + esc(g.date ? new Date(g.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '') + '</span>' +
    '</div>';
  }

  /* ATS and over/under record from graded closing lines. A push is shown apart
     from a cover and a miss, and an unpriced game is left out of the total. */
  function bettingBoxes(b) {
    if (!b || !b.games) return '<div class="empty">No completed game has a closing line yet.</div>';
    var atsRec = b.covers + '-' + b.misses + (b.pushes ? '-' + b.pushes : '');
    var ouRec = b.overs + '-' + b.unders + (b.ouPushes ? '-' + b.ouPushes : '');
    var tone = b.covers > b.misses ? 'var(--green)' : b.covers < b.misses ? 'var(--red)' : '';
    return '<div class="box-grid tight">' +
      '<div class="sbox"><span class="sbox-k">ATS</span><span class="sbox-v"' +
        (tone ? ' style="color:' + tone + '"' : '') + '>' + esc(atsRec) + '</span>' +
        '<span class="sbox-l">' + (b.pushes ? 'cover-loss-push' : 'cover-loss') + '</span></div>' +
      '<div class="sbox"><span class="sbox-k">ATS %</span><span class="sbox-v">' +
        (b.atsPct != null ? b.atsPct.toFixed(1) : '—') + '%</span><span class="sbox-l">of decided</span></div>' +
      '<div class="sbox"><span class="sbox-k">O/U</span><span class="sbox-v">' + esc(ouRec) + '</span>' +
        '<span class="sbox-l">' + (b.ouPushes ? 'over-under-push' : 'over-under') + '</span></div>' +
      '<div class="sbox"><span class="sbox-k">GRADED</span><span class="sbox-v">' + b.games + '</span>' +
        '<span class="sbox-l">with a line</span></div>' +
    '</div>';
  }

  function statBoxes(list, emptyMsg) {
    if (!list || !list.length) return '<div class="empty">' + esc(emptyMsg || 'No stats posted yet.') + '</div>';
    return '<div class="box-grid tight">' + list.map(function (s) {
      return '<div class="sbox"><span class="sbox-k">' + esc(s.abbr || s.label) + '</span>' +
        '<span class="sbox-v">' + esc(s.value) + '</span>' +
        '<span class="sbox-l">' + esc(s.label) + '</span></div>';
    }).join('') + '</div>';
  }

  function playerBox(p, league, teamAbbr) {
    return '<button class="pbox" data-action="open-player" data-id="' + esc(p.id) + '" data-league="' + esc(league) + '" data-name="' + esc(p.name) + '">' +
      '<span class="pbox-face">' +
        (p.headshot ? '<img src="' + esc(p.headshot) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />'
          : '<span class="face" style="background:#22e1ff">' + esc(initials(p.name)) + '</span>') +
        (p.jersey ? '<span class="pbox-num">' + esc(p.jersey) + '</span>' : '') +
      '</span>' +
      '<span class="pbox-name">' + esc(p.name) + '</span>' +
      '<span class="pbox-meta">' + esc(playerTag('', teamAbbr || '')) +
        (p.pos ? (teamAbbr ? ' · ' : '') + esc(p.pos) : '') +
        (p.height ? ' · ' + esc(p.height) : '') + '</span>' +
      (p.injury ? '<span class="pbox-inj">' + esc(p.injury) + '</span>' : '<span class="pbox-go">STATS ▸</span>') +
    '</button>';
  }

  var TEAM_TABS = [['overview', 'OVERVIEW'], ['betting', 'BETTING'], ['props', 'PROPS'], ['last5', 'LAST 5'], ['last10', 'LAST 10'], ['season', 'SEASON'], ['roster', 'ROSTER'], ['news', 'NEWS']];

  function openTeam(league, id, abbr, name) {
    if (!id) { toast('No team id for that team'); return; }
    state.sheet = { type: 'team', league: league, id: id, abbr: abbr, name: name, tab: 'overview', loading: true };
    renderTeamSheet();
    DK.loadTeam(league, id).then(function (data) {
      if (!state.sheet || state.sheet.type !== 'team' || state.sheet.id !== id) return;
      state.sheet.loading = false;
      state.sheet.data = data;
      renderTeamSheet();
    }).catch(function (err) {
      if (!state.sheet || state.sheet.type !== 'team' || state.sheet.id !== id) return;
      state.sheet.loading = false;
      state.sheet.error = err.message || 'team feed unavailable';
      renderTeamSheet();
    });
  }

  function renderTeamSheet(keepScroll) {
    var s = state.sheet;
    if (!s || s.type !== 'team') return;
    var prevBody = sheetEl.querySelector('.sheet-body');
    var prevScroll = keepScroll && prevBody ? prevBody.scrollTop : 0;
    var d = s.data;
    var L = lgOf(s.league);
    var t = (d && d.team) || { name: s.name || s.abbr, abbr: s.abbr, full: s.name || s.abbr, logo: null, color: '#22e1ff' };

    var head = '<div class="team-head">' +
      logoImg(t.logo, 'team-head-logo', t.abbr) +
      '<div class="team-head-info">' +
        '<div class="team-head-name">' + esc(t.full || t.name || s.abbr) + '</div>' +
        '<div class="team-head-meta">' +
          leagueLogo(s.league, 'xs') +
          '<span class="lname" role="button" tabindex="0" data-action="open-league" data-league="' + esc(s.league) + '">' +
            esc(L.name) + '</span>' +
          (d && d.record ? ' · ' + esc(d.record) : '') +
          (d && d.standing ? ' · ' + esc(d.standing) : '') + '</div>' +
      '</div>' +
      pinButtonHTML('team', s.league, s.id, t.full || t.name || s.name || s.abbr || 'Team', t.abbr || s.abbr || '') +
    '</div>';

    var tabs = '<div class="team-tabs t8">' + TEAM_TABS.map(function (x) {
      return '<button class="' + (s.tab === x[0] ? 'on' : '') + '" data-action="team-tab" data-v="' + x[0] + '">' + x[1] + '</button>';
    }).join('') + '</div>';

    var body = '';
    if (s.error) {
      body = '<div class="banner" style="margin:12px 14px">' + esc(s.error) + ' <button class="btn sm" data-action="team-retry">RETRY</button></div>';
    } else if (s.loading && !d) {
      body = skeletonHTML('sheet');
    } else if (d) {
      if (s.tab === 'overview') body = teamOverview(d, s.league);
      else if (s.tab === 'betting') body = teamBetting(d, s.league);
      else if (s.tab === 'props') body = teamPropsTab(d, s);
      else if (s.tab === 'last5') body = teamGames(d, s.league, 5);
      else if (s.tab === 'last10') body = teamGames(d, s.league, 10);
      else if (s.tab === 'season') body = teamGames(d, s.league, 'all');
      else if (s.tab === 'roster') body = teamRoster(d, s.league);
      else body = teamNews(d);
      if (s.tab === 'overview' || s.tab === 'betting') {
        var tt = d.team || { id: s.id, abbr: s.abbr, name: s.name || s.abbr, logo: null };
        var up = d.upcoming && d.upcoming[0];
        body = injuryImpactCard(s, s.league, [tt], up ? String(up.id) : '') + body;
      }
    }

    var teamCta = '<button class="btn primary em-cta" data-action="open-entity-market" data-kind="team" data-id="' + esc(s.id) +
      '" data-league="' + esc(s.league) + '" data-abbr="' + esc(t.abbr || s.abbr || '') + '" data-name="' + esc(t.full || t.name || s.name || '') +
      '">View Live Market</button>';
    openSheet(shell(esc(t.abbr || s.abbr || 'Team'), esc(L.label) + ' · ' + (d && d.season ? esc(d.season) : 'team page'), head + tabs + body, teamCta));
    if (keepScroll && prevScroll) {
      var nb = sheetEl.querySelector('.sheet-body');
      if (nb) nb.scrollTop = prevScroll;
    }
  }

  function teamPropsTab(d, s) {
    var abbr = (d && d.team && d.team.abbr) || s.abbr || 'Team';
    var next = (d && d.upcoming && d.upcoming[0]) || null;
    var opp = next && next.opp ? (next.opp.abbr || next.opp.name) : '';
    return '<div class="props-cta">' +
        '<div class="pc-left">' +
          '<div class="pc-k">GRADED PROPS</div>' +
          '<div class="pc-t">' + esc(abbr) + ' player markets</div>' +
          '<div class="pc-s">Hit rate, projection and matchup grade for every player on the roster' +
            (opp ? ', graded against ' + esc(opp) : '') + '.</div>' +
        '</div>' +
        '<button class="btn primary pc-go" data-action="open-team-props" data-id="' + esc(s.id) +
          '" data-abbr="' + esc(abbr) + '">OPEN PROPS</button>' +
      '</div>' +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10.5px;line-height:1.5">' +
        'Props are computed from each player\'s last ten real games: the projection is a recency-weighted ' +
        'average, and the matchup grade compares those games against this opponent. The line is the ' +
        'DraftKings number when the book has posted one, and the player\'s median otherwise. ' +
        'A market only appears when the log has enough games to grade it.</p></div>' +
      (d && d.roster && d.roster.length
        ? '<div class="lb-head"><span class="t">ROSTER</span><span class="s">TAP A PLAYER</span></div>' +
          '<div class="box-grid">' + d.roster.slice(0, 12).map(function (p) {
            return playerBox(p, s.league, abbr);
          }).join('') + '</div>'
        : '');
  }

  function teamOverview(d, league) {
    var out = '';
    out += '<div class="box-grid tight">' +
      '<div class="sbox"><span class="sbox-k">RECORD</span><span class="sbox-v">' + esc(d.record || (d.wins + '-' + d.losses)) + '</span><span class="sbox-l">season</span></div>' +
      '<div class="sbox"><span class="sbox-k">LAST 5</span><span class="sbox-v" style="color:' + (d.form5.w >= 3 ? 'var(--green)' : 'var(--red)') + '">' + d.form5.w + '-' + d.form5.l + '</span><span class="sbox-l">form</span></div>' +
      '<div class="sbox"><span class="sbox-k">LAST 10</span><span class="sbox-v" style="color:' + (d.form10.w >= 5 ? 'var(--green)' : 'var(--red)') + '">' + d.form10.w + '-' + d.form10.l + '</span><span class="sbox-l">form</span></div>' +
      '<div class="sbox"><span class="sbox-k">STANDING</span><span class="sbox-v" style="font-size:12px">' + esc((d.standing || '—').replace(/ in .*/, '')) + '</span><span class="sbox-l">' + esc((d.standing || '').replace(/^[^ ]+ in /, '')) + '</span></div>' +
    '</div>';

    if (d.betting) out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">ATS &amp; TOTALS</h3>' +
      '<button class="sec-link" data-action="team-tab" data-v="season">ALL GAMES ▸</button></div>' +
      bettingBoxes(d.betting) +
      '<div class="wrap" style="padding:2px 0 0"><p class="muted" style="font-size:10px;line-height:1.5">' +
        'Every completed game is graded against its own closing pre-game line, the last number posted before the start. ' +
        'Open SEASON for the full game-by-game list with the final spread, cover and over/under result.</p></div>';

    out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">RECENT FORM</h3>' +
      '<button class="sec-link" data-action="team-tab" data-v="last5">LAST 5 ▸</button></div>' +
      (d.last5.length ? '<div class="box-grid tight">' + d.last5.map(function (g) { return gameBox(g, league); }).join('') + '</div>'
        : '<div class="empty">No completed games yet.</div>');

    out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">TEAM STATS · LAST 5</h3>' +
      '<span class="badge b-cyan">' + (d.sample10 || 0) + ' GAMES SAMPLED</span></div>' +
      statBoxes(d.stats5.slice(0, 8), 'Team stat lines appear once box scores are posted.');

    if (d.upcoming && d.upcoming.length) {
      out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">UP NEXT</h3>' +
        '<span class="badge b-gold">' + d.upcoming.length + '</span></div>' +
        '<div class="box-grid tight">' + d.upcoming.map(function (g) { return gameBox(g, league); }).join('') + '</div>';
    }

    out += '<div class="wrap" style="margin-top:14px;display:flex;gap:8px">' +
      '<button class="btn" style="flex:1" data-action="team-tab" data-v="season">SEASON</button>' +
      '<button class="btn" style="flex:1" data-action="team-tab" data-v="last10">LAST 10</button>' +
      '<button class="btn primary" style="flex:1" data-action="team-tab" data-v="roster">ROSTER</button>' +
    '</div>' +
    '<div class="wrap" style="margin-top:8px"><button class="btn wide" data-action="open-divisions" data-league="' +
      esc(league) + '" data-id="' + esc((state.sheet && state.sheet.id) || '') + '">' +
      esc(divisionButtonLabel(league)) + '</button></div>';
    return out;
  }

  /* ------------------------------------------------------------- BETTING TAB */

  /* ATS or over/under record from one split. A push is kept apart from a cover
     and a miss, exactly as the server tallies it. */
  function bettingRec(t, ou) {
    if (!t.games) return '—';
    return ou
      ? t.overs + '-' + t.unders + (t.ouPushes ? '-' + t.ouPushes : '')
      : t.covers + '-' + t.misses + (t.pushes ? '-' + t.pushes : '');
  }

  /* One tile of the cover strip: the opponent's mark inside a ring whose colour
     is the grade. A game with no close yet is dashed and says so, because a
     blank would read as a miss. */
  function coverTile(r, league) {
    var date = r.date ? new Date(r.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
    var value;
    if (r.pending) value = r.state === 'live' ? 'live' : 'next';
    else value = r.line != null ? oddsLine(r.line) : '—';

    var aria = (date ? date + ' ' : '') + (r.home ? 'vs ' : 'at ') + (r.abbr || '') +
      (r.pending
        ? ' · no closing line yet'
        : ' · closed ' + (r.line != null ? oddsLine(r.line) : '—') +
          (r.cover === 'cover' ? ' · covered' : r.cover === 'miss' ? ' · no cover' : r.cover === 'push' ? ' · push' : ''));

    return '<button class="lk-sq ' + (r.cover ? 'is-' + r.cover : 'is-tbd') + (r.logo ? '' : ' nologo') + '"' +
        ' data-action="open-game" data-game="' + esc(r.id) + '" data-league="' + esc(r.league || league) +
        '" data-gtab="stats" aria-label="' + esc(aria) + '">' +
      '<span class="lk-ring">' +
        (r.logo
          ? '<img src="' + esc(r.logo) + '" alt="" loading="lazy" onerror="this.remove();this.parentNode.parentNode.classList.add(\'nologo\')" />'
          : '') +
        '<span class="lk-ab">' + esc(r.abbr || '') + '</span>' +
      '</span>' +
      '<span class="lk-ln">' + esc(value) + '</span>' +
    '</button>';
  }

  function teamBetting(d, league) {
    var b = d && d.betting;
    if (!b || !b.strip || !b.strip.length) {
      return '<div class="empty">No completed game has a closing line yet, so there is nothing to grade.</div>';
    }

    var graded = 0, covers = 0, misses = 0, pushes = 0, pending = 0;
    b.strip.forEach(function (r) {
      if (r.pending) { pending += 1; return; }
      if (!r.cover) return;
      graded += 1;
      if (r.cover === 'cover') covers += 1;
      else if (r.cover === 'miss') misses += 1;
      else pushes += 1;
    });
    var short = b.games < 10;
    var out = '';

    out += '<div class="lk-card">' +
        '<div class="lk-top">' +
          '<span class="lk-k">Cover strip</span>' +
          '<span class="lk-s">' + esc(covers + '-' + misses + (pushes ? '-' + pushes : '') + ' · last ' + graded) + '</span>' +
        '</div>' +
        '<div class="lk-strip">' + b.strip.map(function (r) { return coverTile(r, league); }).join('') + '</div>' +
        '<div class="lk-legend">' +
          '<span class="lk-dot cov"></span>covered' +
          '<span class="lk-dot miss"></span>no cover' +
          '<span class="lk-dot push"></span>push' +
          (pending ? '<span class="lk-dot tbd"></span>no close yet' : '') +
          '<span class="lk-legend-x">tap a chip</span>' +
        '</div>' +
      '</div>';

    out += '<div class="lk-card">' +
        '<div class="lk-top"><span class="lk-k">Situational splits</span>' +
          '<span class="lk-s">' + esc(b.season || 'This season') + '</span></div>' +
        (short
          ? '<div class="lk-small"><b>Small sample</b><span>Only ' + b.games + ' graded game' + (b.games === 1 ? '' : 's') +
            ' so far, so the rows keep full weight and the counts carry the warning.</span></div>'
          : '') +
        '<div class="lk-hd"><span>Situation</span><span>ATS</span><span>O/U</span></div>' +
        (b.splits || []).map(function (sp) {
          var dim = !short && sp.games < 5;
          var atsCls = !sp.games ? '' : sp.covers > sp.misses ? ' lk-win' : sp.misses > sp.covers ? ' lk-loss' : '';
          var ouCls = !sp.games ? '' : sp.overs > sp.unders ? ' lk-win' : sp.unders > sp.overs ? ' lk-loss' : '';
          return '<div class="lk-tr' + (dim ? ' dim' : '') + '">' +
            '<span class="lkt-n">' + esc(sp.label) + '<em>' + sp.games + '</em></span>' +
            '<span class="lkt-v' + atsCls + '">' + esc(bettingRec(sp, false)) + '</span>' +
            '<span class="lkt-v' + ouCls + '">' + esc(bettingRec(sp, true)) + '</span>' +
          '</div>';
        }).join('') +
      '</div>';

    var buckets = (b.totals && b.totals.buckets) || [];
    var busiest = null;
    buckets.forEach(function (x) { if (!busiest || x.games > busiest.games) busiest = x; });
    var meta = b.noClose
      ? b.games + ' graded · ' + b.noClose + ' no close'
      : b.games + ' games' + (busiest && busiest.games ? ' · ' + busiest.label + ' most' : '');

    out += '<div class="lk-card tight">' +
        '<button class="lk-disc" data-action="lk-toggle" aria-expanded="false" aria-controls="lk-totals">' +
          '<span class="lk-k">Closing totals</span>' +
          '<span class="lk-meta">' + esc(meta) + '</span>' +
          '<svg class="lk-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9.5l6 6 6-6" /></svg>' +
        '</button>' +
        '<div class="lk-open" id="lk-totals"><div class="lk-pad">' +
          '<div class="lk-hd tot"><span>Closing total</span><span>Games</span><span>O–U</span></div>' +
          (buckets.length
            ? buckets.map(function (x) {
                var cls = x.games && x.overs > x.unders ? ' lk-win' : x.games && x.unders > x.overs ? ' lk-loss' : '';
                return '<div class="lk-tr tot">' +
                  '<span class="lkt-n">' + esc(x.label) + '</span>' +
                  '<span class="lkt-v">' + x.games + '</span>' +
                  '<span class="lkt-v' + cls + '">' +
                    (x.games ? esc(x.overs + '-' + x.unders + (x.pushes ? '-' + x.pushes : '')) : '—') + '</span>' +
                '</div>';
              }).join('')
            : '<div class="lk-tr tot"><span class="lkt-n">No closing total graded yet</span>' +
              '<span class="lkt-v">0</span><span class="lkt-v">—</span></div>') +
        '</div></div>' +
      '</div>';

    if (b.noClose) {
      out += '<div class="lk-card">' +
          '<div class="lk-top"><span class="lk-k">Why so few</span>' +
            '<span class="lk-s">' + b.played + ' played</span></div>' +
          '<div class="lk-small"><b>Missing closes</b><span>' + b.noClose + ' completed game' +
            (b.noClose === 1 ? '' : 's') + ' arrived with no captured close, so ' +
            (b.noClose === 1 ? 'it is' : 'they are') + ' in no bucket at all. Empty buckets stay on the list at 0 with a dash.</span></div>' +
        '</div>';
    }

    out += '<div class="lk-note">Every row is graded against the closing pre-game line, the last number posted before the start. ' +
      'A push is grey, not a miss — a whole number landed exactly. ' +
      (short ? 'With this few graded games the splits describe the season so far, they do not predict it.'
             : 'Splits under five graded games are dimmed.') +
      ' Tap a chip to open that game.</div>';
    return out;
  }

  function teamGames(d, league, n) {
    var all = n === 'all';
    var games = all
      ? (d.games || []).filter(function (g) { return g.state === 'final'; })
        .sort(function (a, b) { return new Date(b.date) - new Date(a.date); })
      : (n === 5 ? d.last5 : d.last10);
    var stats = n === 5 ? d.stats5 : n === 10 ? d.stats10 : (d.statsSeason && d.statsSeason.length ? d.statsSeason : null);
    var out = '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">' +
      (all ? 'EVERY GAME · ' + esc(d.season || 'THIS SEASON') : 'LAST ' + n + ' MATCHUPS') + '</h3>' +
      '<span class="badge b-cyan">' + games.length + ' PLAYED</span></div>' +
      (all ? '<div class="wrap" style="padding:2px 0 8px"><p class="muted" style="font-size:10px;line-height:1.5;margin:0">' +
        'Every completed game, graded against its own closing pre-game spread and total: the number, whether this team covered, and whether the game went over or under.</p></div>' : '') +
      (games.length ? '<div class="box-grid tight">' + games.map(function (g) { return gameBox(g, league); }).join('') + '</div>'
        : '<div class="empty">' + (all ? 'No completed games this season yet.' : 'Not enough completed games yet.') + '</div>');

    var w = games.filter(function (g) { return g.won; }).length;
    if (games.length) {
      out += '<div class="box-grid tight" style="margin-top:10px">' +
        '<div class="sbox"><span class="sbox-k">W-L</span><span class="sbox-v">' + w + '-' + (games.length - w) + '</span><span class="sbox-l">in span</span></div>' +
        '<div class="sbox"><span class="sbox-k">AVG PTS</span><span class="sbox-v">' +
          (games.reduce(function (a, g) { return a + (g.mineScore || 0); }, 0) / games.length).toFixed(1) + '</span><span class="sbox-l">scored</span></div>' +
        '<div class="sbox"><span class="sbox-k">AVG OPP</span><span class="sbox-v">' +
          (games.reduce(function (a, g) { return a + (g.oppScore || 0); }, 0) / games.length).toFixed(1) + '</span><span class="sbox-l">allowed</span></div>' +
        '<div class="sbox"><span class="sbox-k">DIFF</span><span class="sbox-v">' +
          ((games.reduce(function (a, g) { return a + (g.mineScore || 0) - (g.oppScore || 0); }, 0)) / games.length).toFixed(1) + '</span><span class="sbox-l">margin</span></div>' +
      '</div>';
    }

    if (d.betting && d.betting.games) {
      out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">ATS &amp; TOTALS</h3>' +
        '<span class="badge b-cyan">' + d.betting.games + ' GRADED</span></div>' + bettingBoxes(d.betting);
    }

    if (stats) {
      out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">ALL STATS · ' +
          (all ? 'SEASON' : 'LAST ' + n) + '</h3>' +
        '<span class="badge b-cyan">' + (all && d.sampleSeason ? d.sampleSeason + ' GAMES · ' : '') +
          'AVG / GAME</span></div>' +
        statBoxes(stats, 'Team stat lines appear once box scores are posted.');
    }

    out += '<div class="wrap" style="margin-top:14px;display:flex;gap:8px">' +
      (all
        ? '<button class="btn" style="flex:1" data-action="team-tab" data-v="last10">LAST 10</button>'
        : '<button class="btn" style="flex:1" data-action="team-tab" data-v="' + (n === 5 ? 'last10' : 'last5') + '">' +
          (n === 5 ? 'SEE LAST 10' : 'SEE LAST 5') + '</button>') +
      '<button class="btn primary" style="flex:1" data-action="team-tab" data-v="roster">ROSTER</button>' +
    '</div>';
    return out;
  }

  function teamRoster(d, league) {
    if (!d.roster.length) return '<div class="empty">Roster not posted for this team.</div>';
    var byPos = {};
    d.roster.forEach(function (p) {
      var k = p.pos || 'ROSTER';
      (byPos[k] = byPos[k] || []).push(p);
    });
    return Object.keys(byPos).map(function (pos) {
      return '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">' + esc(pos) + '</h3>' +
        '<span class="badge b-neu">' + byPos[pos].length + '</span></div>' +
        '<div class="box-grid">' + byPos[pos].map(function (p) { return playerBox(p, league, d.team && d.team.abbr); }).join('') + '</div>';
    }).join('') +
      '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">Tap a player for season averages, last 5 / last 10 splits and the game log.</p></div>';
  }

  function teamNews(d) {
    if (!d.news || !d.news.length) return '<div class="empty">No headlines for this team right now.</div>';
    state.newsIndex['team:' + (d.team && d.team.id)] = d.news;
    return '<div class="box-grid">' + d.news.slice(0, 12).map(function (a) {
      return '<button class="nbox" data-action="open-article" data-id="' + esc(a.id) + '">' +
        (a.image ? '<img class="nbox-img" src="' + esc(a.image) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />' : '') +
        '<span class="nbox-k">' + esc(a.tag || a.type || 'ESPN') + '</span>' +
        '<span class="nbox-t">' + esc(a.headline) + '</span>' +
        '<span class="nbox-m">' + esc(DK.relative(new Date(a.published).getTime())) + '</span>' +
      '</button>';
    }).join('') + '</div>';
  }

  /* ==================================================================
     ENTITY LIVE MARKET HUB
     One sheet for a player or team: real game logs from /api/player or
     /api/team, real prices from /api/dk-props, /api/book-props and the
     main lines carried by /api/game + /api/book-odds. Missing books and
     missing lines are omitted; no price is ever invented.
     ================================================================== */
  var EM_EXTRA_BOOKS = ['fd', 'novig', 'poly', 'kalshi'];
  var EM_BOOK_TAG = { dk: 'DK', fd: 'FD', novig: 'NV', poly: 'POLY', kalshi: 'KALSHI' };
  var EM_BOOK_NAME = { dk: 'DraftKings', fd: 'FanDuel', novig: 'Novig', poly: 'Polymarket', kalshi: 'Kalshi' };
  var EM_PLAYER_PRIMARY = ['PTS', 'AST', 'REB', 'PRA', '3PM'];
  var EM_PLAYER_EXTRA = ['P+R', 'P+A', 'A+R', 'STL', 'BLK', 'TO'];
  var EM_STAT_LABELS = { 'P+R': 'PR', 'P+A': 'PA', 'A+R': 'RA' };
  var emDetachedEvents = {};

  function emCellNum(v, pairMade) {
    if (v == null) return null;
    var str = String(v);
    var m = pairMade ? str.match(/^(\d+)-(\d+)$/) : null;
    if (m) return Number(m[1]);
    var n = parseFloat(str.replace(/[^0-9.+-]/g, ''));
    return isFinite(n) ? n : null;
  }
  function emFmtLine(v) {
    if (v == null || !isFinite(Number(v))) return '—';
    var n = Number(v);
    return Math.abs(n - Math.round(n)) < 0.001 ? String(Math.round(n)) : String(Math.round(n * 10) / 10);
  }
  function emFmtSigned(v) {
    var n = Number(v); if (!isFinite(n)) return '—';
    n = Math.round(n * 10) / 10;
    return (n > 0 ? '+' : '') + (Math.abs(n - Math.round(n)) < 0.001 ? String(Math.round(n)) : n.toFixed(1));
  }
  function emStatLabel(kind, key) {
    if (kind === 'team') return key === 'Team Total' ? 'Team Total' : key;
    var map = { PASS: 'PASS YDS', RUSH: 'RUSH YDS', RECYDS: 'REC YDS', TO: 'TO', 'P+R': 'PR', 'P+A': 'PA', 'A+R': 'RA' };
    return map[key] || key;
  }
  function emPositionLabel(pos, league) {
    var p = String(pos || '').trim();
    if (!p) return '';
    var up = p.toUpperCase();
    if (up === 'G') return league === 'nhl' ? 'Goaltender' : 'Guard';
    if (up === 'F') return 'Forward';
    if (up === 'C') return league === 'mlb' ? 'Catcher' : 'Center';
    var map = {
      PG: 'Point Guard', SG: 'Shooting Guard', SF: 'Small Forward', PF: 'Power Forward',
      QB: 'Quarterback', RB: 'Running Back', WR: 'Wide Receiver', TE: 'Tight End',
      K: 'Kicker', DEF: 'Defense', DST: 'Defense', SP: 'Starting Pitcher', RP: 'Relief Pitcher',
      P: 'Pitcher', '1B': 'First Baseman', '2B': 'Second Baseman', '3B': 'Third Baseman',
      SS: 'Shortstop', LF: 'Left Field', CF: 'Center Field', RF: 'Right Field', DH: 'Designated Hitter',
      LW: 'Left Wing', RW: 'Right Wing', D: 'Defenseman'
    };
    return map[up] || p;
  }
  function emEventLockBadge(ev) {
    if (!ev || !window.DK) return '';
    var lock = (DK.eventSuspended && DK.eventSuspended(ev)) ||
      (DK.marketLocked && DK.marketLocked(ev, 'ml') && DK.marketLocked(ev, 'spread') && DK.marketLocked(ev, 'total'));
    return lock ? '<span class="locked-pill">LOCKED</span>' : '';
  }
  function emDefaultStat(kind, league) {
    if (kind === 'team') return 'Spread';
    if (kind === 'matchup') return 'Total';
    return isFootballLeague(league) ? 'PASS' : 'PTS';
  }
  function emResolveStat(kind, league, want) {
    var raw = String(want == null ? '' : want).trim();
    if (!raw) return emDefaultStat(kind, league);
    var low = raw.toLowerCase();
    var alias = {
      points: 'PTS', pts: 'PTS', rebounds: 'REB', reb: 'REB', assists: 'AST', ast: 'AST',
      threes: '3PM', threepointers: '3PM', '3pt': '3PM', pra: 'PRA',
      'p+r': 'P+R', 'p+a': 'P+A', 'a+r': 'A+R', 'stl+blk': 'STL+BLK',
      steals: 'STL', stl: 'STL', blocks: 'BLK', blk: 'BLK', turnovers: 'TO', to: 'TO',
      passing_yards: 'PASS', pass_yards: 'PASS', pyds: 'PASS', pass: 'PASS',
      rushing_yards: 'RUSH', rush_yards: 'RUSH', ryds: 'RUSH', rush: 'RUSH',
      receiving_yards: 'RECYDS', rec_yards: 'RECYDS', recyds: 'RECYDS',
      receptions: 'REC', rec: 'REC', touchdowns: 'TD', td: 'TD',
      team_total: 'Team Total', spread: 'Spread', total: 'Total', moneyline: 'Spread', ml: 'Spread'
    };
    var key = alias[low] || raw;
    var mapped = emStatKeyFromType(raw);
    if (!alias[low] && mapped) key = mapped;
    if (kind === 'team') return ['Spread', 'Total', 'Team Total'].indexOf(key) >= 0 ? key : emDefaultStat('team', league);
    if (kind === 'matchup') return ['Spread', 'Total', 'Team Total'].indexOf(key) >= 0 ? key : emDefaultStat('matchup', league);
    var defs = emStatDefs(kind, league);
    for (var i = 0; i < defs.length; i++) if (defs[i].key === key) return key;
    var mapped2 = emStatKeyFromType(key);
    if (mapped2) for (var j = 0; j < defs.length; j++) if (defs[j].key === mapped2) return defs[j].key;
    return emDefaultStat(kind, league);
  }
  function emStatDefs(kind, league) {
    if (kind === 'team') {
      return [
        { key: 'Spread', label: 'Spread', primary: true },
        { key: 'Total', label: 'Total', primary: true },
        { key: 'Team Total', label: 'Team Total', primary: true }
      ];
    }
    if (isFootballLeague(league)) {
      return [
        { key: 'PASS', label: 'PASS YDS', primary: true },
        { key: 'RUSH', label: 'RUSH YDS', primary: true },
        { key: 'REC', label: 'REC', primary: true },
        { key: 'TD', label: 'TD', primary: true },
        { key: 'RECYDS', label: 'REC YDS', primary: false }
      ];
    }
    var defs = EM_PLAYER_PRIMARY.map(function (k) { return { key: k, label: EM_STAT_LABELS[k] || k, primary: true }; });
    EM_PLAYER_EXTRA.forEach(function (k) { defs.push({ key: k, label: EM_STAT_LABELS[k] || emStatLabel('player', k), primary: false }); });
    return defs;
  }
  function emStatKeyFromType(text) {
    var t = String(text || '').toLowerCase();
    if (/team total/.test(t)) {
      if (/3.point|three|rebound|assist|steal|block|turnover/i.test(t)) return '';
      return 'Team Total';
    }
    if (/spread|run line|puck line|point spread/.test(t)) return 'Spread';
    if (/moneyline|winner|to win/.test(t)) return '';
    if (/passing yards|pass yards/.test(t)) return 'PASS';
    if (/rushing yards|rush yards/.test(t)) return 'RUSH';
    if (/receiving yards|rec yards/.test(t)) return 'RECYDS';
    if (/receptions/.test(t)) return 'REC';
    if (/touchdowns|anytime td/.test(t)) return 'TD';
    if (/pra/.test(t) || (/points|pts/.test(t) && /rebounds|reb/.test(t) && /assists|ast/.test(t))) return 'PRA';
    if (/points.*assists|assists.*points/.test(t)) return 'P+A';
    if (/points.*rebounds|rebounds.*points/.test(t)) return 'P+R';
    if (/assists.*rebounds|rebounds.*assists/.test(t)) return 'A+R';
    if (/steals.*blocks|blocks.*steals/.test(t)) return 'STL+BLK';
    if (/3.point|three.pointer|threes/.test(t)) return '3PM';
    if (/points/.test(t)) return 'PTS';
    if (/assists/.test(t)) return 'AST';
    if (/rebounds/.test(t)) return 'REB';
    if (/steals/.test(t)) return 'STL';
    if (/blocks/.test(t)) return 'BLK';
    if (/turnover/.test(t)) return 'TO';
    if (/total/.test(t)) return 'Total';
    return '';
  }
  function emIsFullGame(t) {
    t = String(t || '').toLowerCase();
    if (!t) return false;
    return !/1st|2nd|3rd|4th|quarter|half|period|qtr|first team|exact/.test(t);
  }
  function emParseThreshold(v) {
    var m = String(v == null ? '' : v).match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  }
  function emScoreMargin(score) {
    var m = String(score == null ? '' : score).match(/(\d+)\s*-\s*(\d+)/);
    return m ? Math.abs(Number(m[1]) - Number(m[2])) : null;
  }
  function emMinutesVal(v) {
    if (v == null) return null;
    var t = String(v).trim();
    var mm = t.match(/^(\d+):(\d{1,2})$/);
    if (mm) return Number(mm[1]) + Number(mm[2]) / 60;
    var n = parseFloat(t);
    return isFinite(n) ? n : null;
  }

  /* Raw game rows, newest first, with the stat value computed from the real log. */
  function emPlayerRows(s, key) {
    var d = s.playerData || {};
    var games = d.games || [];
    if (!games.length) return [];
    var labels = (d.gameLabels && d.gameLabels.length) ? d.gameLabels : (d.labels || []);
    var idx = {}, idxAll = {}, minAt = -1;
    labels.forEach(function (l, i) {
      var k = String(l).toUpperCase();
      idx[k] = i;
      if (k === 'MIN' && minAt < 0) minAt = i;
      if (!idxAll[k]) idxAll[k] = [];
      idxAll[k].push(i);
    });
    function raw(g, names, pairMade, occurrence) {
      for (var i = 0; i < names.length; i++) {
        var ats = idxAll[names[i]] || [];
        var at = occurrence == null ? (ats.length ? ats[ats.length - 1] : null) : ats[occurrence];
        if (at == null) continue;
        var val = emCellNum((g.stats || [])[at], pairMade);
        if (val != null) return val;
      }
      return null;
    }
    function sumAll(g, names) {
      for (var i = 0; i < names.length; i++) {
        var ats = idxAll[names[i]] || [];
        if (!ats.length) continue;
        var total = null;
        for (var j = 0; j < ats.length; j++) {
          var val = emCellNum((g.stats || [])[ats[j]], false);
          if (val != null) total = (total == null ? 0 : total) + val;
        }
        if (total != null) return total;
      }
      return null;
    }
    var pos = String((s.entity && s.entity.position) || '').toUpperCase();
    function base(g, k) {
      if (k === 'PTS') return raw(g, ['PTS', 'POINTS'], false);
      if (k === 'AST') return raw(g, ['AST', 'ASSISTS'], false);
      if (k === 'REB') return raw(g, ['REB', 'REBOUNDS'], false);
      if (k === 'STL') return raw(g, ['STL', 'STEALS'], false);
      if (k === 'BLK') return raw(g, ['BLK', 'BLOCKS'], false);
      if (k === 'TO') return raw(g, ['TO', 'TOV', 'TURNOVERS'], false);
      if (k === 'PASS') {
        var pass = raw(g, ['PYDS', 'PASSYDS', 'PASSINGYARDS', 'PASS YDS'], false);
        if (pass == null && /QB/.test(pos)) pass = raw(g, ['YDS'], false, 0);
        return pass;
      }
      if (k === 'RUSH') {
        var rush = raw(g, ['RYDS', 'RUSHYDS', 'RUSHINGYARDS', 'RUSH YDS'], false);
        if (rush == null && /QB|RB|FB/.test(pos)) rush = raw(g, ['YDS'], false, /QB/.test(pos) ? 1 : 0);
        return rush;
      }
      if (k === 'REC') return raw(g, ['REC', 'RECEPTIONS'], false);
      if (k === 'RECYDS') return raw(g, ['RECYDS', 'RECYARDS', 'RECEIVINGYARDS', 'REC YDS'], false);
      if (k === 'TD') {
        var td = sumAll(g, ['TD', 'TOUCHDOWNS']);
        return td != null ? td : raw(g, ['TD', 'TOUCHDOWNS'], false);
      }
      if (k === '3PM') {
        var direct = raw(g, ['3PM', '3PTM', 'THREES'], false);
        return direct != null ? direct : raw(g, ['3PT', '3P'], true);
      }
      return null;
    }
    var COMBO = { 'PRA': ['PTS', 'REB', 'AST'], 'P+A': ['PTS', 'AST'], 'P+R': ['PTS', 'REB'], 'A+R': ['AST', 'REB'], 'STL+BLK': ['STL', 'BLK'] };
    function value(g, k) {
      var parts = COMBO[k];
      if (parts) {
        var sum = 0;
        for (var i = 0; i < parts.length; i++) {
          var v = base(g, parts[i]);
          if (v == null) return null;
          sum += v;
        }
        return sum;
      }
      return base(g, k);
    }
    var out = [];
    games.forEach(function (g) {
      var v = value(g, key);
      if (v == null || !isFinite(v)) return;
      out.push({
        v: v, opp: g.opponent || '—', date: g.date || '', homeAway: g.homeAway || '',
        opponentId: g.opponentId != null ? String(g.opponentId) : '', result: g.result || '',
        score: g.score || '', eventId: g.eventId || '',
        margin: emScoreMargin(g.score),
        min: minAt >= 0 ? emMinutesVal((g.stats || [])[minAt]) : null
      });
    });
    return out;
  }

  function emTeamAllGames(s) {
    var d = s.teamData || {};
    var pool = (d.games || []).concat(d.last10 || []);
    var seen = {}, out = [];
    pool.forEach(function (g) {
      if (!g || g.state !== 'final' || g.mineScore == null || g.oppScore == null) return;
      var id = String(g.id || (g.date + ':' + (g.opp && g.opp.abbr || '')));
      if (seen[id]) return;
      seen[id] = 1;
      out.push(g);
    });
    out.sort(function (a, b) { return (Date.parse(b.date || '') || 0) - (Date.parse(a.date || '') || 0); });
    return out;
  }
  function emTeamRows(s, key) {
    return emTeamAllGames(s).map(function (g) {
      var mine = Number(g.mineScore), opp = Number(g.oppScore);
      var v = key === 'Spread' ? mine - opp : key === 'Total' ? mine + opp : mine;
      return {
        v: v, opp: (g.opp && (g.opp.abbr || g.opp.name)) || '—', date: g.date || '',
        homeAway: g.home ? 'home' : 'away', opponentId: g.opp && g.opp.id != null ? String(g.opp.id) : '',
        result: g.won ? 'W' : 'L', score: mine + '-' + opp, eventId: g.id || '',
        margin: Math.abs(mine - opp), min: null
      };
    });
  }
  function emRawRows(s, key) {
    return s.kind === 'team' ? emTeamRows(s, key) : emPlayerRows(s, key);
  }
  function emAvgVal(rows) {
    if (!rows || !rows.length) return 0;
    var sum = 0;
    rows.forEach(function (r) { sum += r.v; });
    return sum / rows.length;
  }
  function emOpponentFor(s) {
    var ev = s.ev;
    if (!ev) return null;
    var tid = s.kind === 'team' ? String(s.id) : String((s.entity && s.entity.team && s.entity.team.id) || '');
    if (tid && ev.home && String(ev.home.id) === tid) return ev.away;
    if (tid && ev.away && String(ev.away.id) === tid) return ev.home;
    if (s.kind === 'team') return (ev.home && String(ev.home.id) === String(s.id)) ? ev.away : ev.home;
    return null;
  }
  function emSeriesFor(s, key, avail, situ) {
    var rows = emRawRows(s, key);
    situ = situ || 'all';
    if (window.PROPS && PROPS.filterSitu) {
      if (situ === 'close' && !(avail && avail.close)) situ = 'all';
      if (situ === 'fullmin' && !(avail && avail.fullmin)) situ = 'all';
      rows = PROPS.filterSitu(rows, situ, { league: s.league, kind: s.kind });
    }
    var tf = s.tf || 'L10';
    if (tf === 'L5') return rows.slice(0, 5);
    if (tf === 'L10') return rows.slice(0, 10);
    if (tf === 'H2H') {
      var opp = emOpponentFor(s);
      if (!opp) return [];
      var oid = String(opp.id || ''), oab = String(opp.abbr || '').toUpperCase();
      return rows.filter(function (r) {
        return (oid && r.opponentId === oid) || (oab && String(r.opp || '').toUpperCase() === oab);
      });
    }
    if (tf === 'Venue') return rows.filter(function (r) { return r.homeAway === (s.venue || 'away'); });
    return rows;
  }
  function emHit(rows, line, key, milestone) {
    var total = rows ? rows.length : 0;
    var over = 0, under = 0, push = 0, sum = 0;
    var signed = key === 'Spread';
    var marker = signed ? -Number(line) : Number(line);
    (rows || []).forEach(function (r) {
      sum += r.v;
      if (r.v > marker || (milestone && !signed && r.v === marker)) over++;
      else if (r.v < marker) under++;
      else push++;
    });
    var avg = total ? sum / total : 0;
    return {
      total: total, over: over, under: under, push: push,
      pct: total ? Math.round((over / total) * 100) : 0,
      avg: avg, margin: total ? avg - marker : 0
    };
  }

  /* All quoted markets for this entity and stat, straight from the live feeds. */
  function emFindSel(g, side) {
    var list = (g && g.selections) || [];
    for (var i = 0; i < list.length; i++) {
      if (xSideKey(list[i].key || list[i].label || '') === side) return list[i];
    }
    return null;
  }
  function emTeamSideInfo(s) {
    var ev = s.ev || {};
    var team = null;
    if (s.kind === 'team') {
      var tid = String(s.id);
      if (ev.home && String(ev.home.id) === tid) team = ev.home;
      else if (ev.away && String(ev.away.id) === tid) team = ev.away;
      else team = s.teamIsHome ? ev.home : ev.away;
    }
    team = team || { abbr: s.teamAbbr || s.name || 'TEAM', name: s.name || '', id: s.id };
    var opp = null;
    if (ev.home && ev.away) opp = (ev.home === team || String(ev.home.id) === String(team.id)) ? ev.away : ev.home;
    opp = opp || { abbr: 'OPP', name: 'Opponent' };
    return { team: team, opp: opp, side: s.teamIsHome ? 'home' : 'away', oppSide: s.teamIsHome ? 'away' : 'home' };
  }
  function emSelForTeam(g, s) {
    if (!g || !s) return null;
    var info = emTeamSideInfo(s);
    var team = info.team, tid = team && team.id != null ? String(team.id) : String(s.id || '');
    var list = g.selections || [];
    var i, sel, lab;
    for (i = 0; i < list.length; i++) {
      sel = list[i];
      if (sel.entityId != null && String(sel.entityId) === tid) return sel;
    }
    for (i = 0; i < list.length; i++) {
      sel = list[i];
      lab = String(sel.label || '').toLowerCase();
      if (!lab) continue;
      if (teamNames(team).some(function (n) { return n.length > 2 && lab.indexOf(n) >= 0; })) return sel;
      if (team.abbr && new RegExp('\\b' + String(team.abbr).replace(/[^a-z0-9]/gi, '') + '\\b', 'i').test(sel.label || '')) return sel;
    }
    return emFindSel(g, info.side) || emFindSel(g, info.side === 'home' ? 'b' : 'a');
  }
  function emSpreadLineFromSel(sel, g) {
    var txt = String((sel && (sel.label || sel.lineText)) || '');
    var m = txt.match(/[+-]\d+(?:\.\d+)?/);
    if (m) return Number(m[0]);
    if (sel && sel.line != null && isFinite(Number(sel.line))) return Number(sel.line);
    if (g && g.line != null && isFinite(Number(g.line))) return Number(g.line);
    return null;
  }
  function emBookOddsQuotes(s, statKey, existing) {
    var ev = s.ev;
    if (!ev || s.kind !== 'team') return [];
    var out = [];
    var info = emTeamSideInfo(s);
    var teamAbbr = info.team.abbr || s.teamAbbr || 'TEAM';
    var oppAbbr = info.opp.abbr || 'OPP';
    function spreadQuotes(book, list) {
      var rows = list || [];
      rows.forEach(function (tr) {
        if (!tr || tr.side !== info.side) return;
        var ln = Number(tr.line);
        if (!isFinite(ln)) return;
        var opp = rows.filter(function (x) { return x && x.side === info.oppSide && Math.abs(Number(x.line) + ln) < 0.01; })[0] ||
          rows.filter(function (x) { return x && x.side === info.oppSide && Math.abs(Math.abs(Number(x.line)) - Math.abs(ln)) < 0.01; })[0];
        var oo = Number(tr.price);
        if (!isFinite(oo) || oo === 0) return;
        var uu = opp ? Number(opp.price) : NaN;
        out.push({
          book: book, bookOdds: true, kind: 'Spread', line: ln, milestone: false,
          over: { odds: oo, sideKey: info.side, line: ln, team: teamAbbr, label: teamAbbr + ' ' + oddsLine(ln) },
          under: (opp && isFinite(uu) && uu !== 0) ? { odds: uu, sideKey: info.oppSide, line: -ln, team: oppAbbr, label: oppAbbr + ' ' + oddsLine(-ln) } : null
        });
      });
    }
    function totalQuotes(book, list) {
      var by = {};
      (list || []).forEach(function (x) {
        if (!x) return;
        var ln = Math.round(Number(x.line) * 10) / 10;
        if (!isFinite(ln)) return;
        if (!by[ln]) by[ln] = {};
        if (x.side === 'over' || x.side === 'under') by[ln][x.side] = x;
      });
      Object.keys(by).forEach(function (k) {
        var ln = Number(k), o = by[k].over, u = by[k].under;
        var oo = o ? Number(o.price) : NaN, uu = u ? Number(u.price) : NaN;
        if ((!isFinite(oo) || oo === 0) && (!isFinite(uu) || uu === 0)) return;
        out.push({
          book: book, bookOdds: true, kind: 'Total', line: ln, milestone: false,
          over: (isFinite(oo) && oo !== 0) ? { odds: oo, sideKey: 'over', line: ln, label: 'Over ' + emFmtLine(ln) } : null,
          under: (isFinite(uu) && uu !== 0) ? { odds: uu, sideKey: 'under', line: ln, label: 'Under ' + emFmtLine(ln) } : null
        });
      });
    }
    var data = state.bookOdds.leagues[s.league];
    if (statKey === 'Spread') {
      if (!existing.some(function (q) { return q.book === 'fd'; })) {
        var rd = findRundownEvent(ev);
        if (rd && rd.books && rd.books.fd) spreadQuotes('fd', rd.books.fd.spreads);
      }
      if (!existing.some(function (q) { return q.book === 'novig'; })) {
        var nv = findExtraEvent(ev, 'novig');
        if (nv) spreadQuotes('novig', nv.spreads);
      }
    } else if (statKey === 'Total') {
      if (!existing.some(function (q) { return q.book === 'fd'; })) {
        var rdT = findRundownEvent(ev);
        if (rdT && rdT.books && rdT.books.fd) totalQuotes('fd', rdT.books.fd.totals);
      }
      if (!existing.some(function (q) { return q.book === 'novig'; })) {
        var nvT = findExtraEvent(ev, 'novig');
        if (nvT) totalQuotes('novig', nvT.totals);
      }
    }
    return out;
  }
  function emQuotesFor(s, statKey) {
    var ev = s.ev;
    if (!ev) return [];
    var gid = ev.id;
    var quotes = [];
    var dkGroups = state.slipHub.markets[gid] || [];
    dkGroups.forEach(function (g) {
      if (!g || !g.selections || !g.selections.length) return;
      var typeText = g.type || g.title || '';
      var sk = emStatKeyFromType(typeText);
      if (s.kind === 'player') {
        var samePlayer = String(g.entityId || '') === String(s.id) ||
          namesMatch(hubAthleteName(gid, g.entityId), s.name);
        if (!samePlayer) return;
        if (g.category === 'props' && g.format === 'ou' && sk === statKey && g.line != null) {
          quotes.push({ book: 'dk', g: g, over: emFindSel(g, 'over'), under: emFindSel(g, 'under'), line: Number(g.line), milestone: false });
        }
        if (g.category === 'milestones' && g.format === 'milestone' && sk === statKey) {
          g.selections.forEach(function (sel) {
            var ln = emParseThreshold(sel.label || sel.lineText || '');
            if (ln != null) quotes.push({ book: 'dk', g: g, over: sel, under: null, line: ln, milestone: true });
          });
        }
      } else {
        if (statKey === 'Team Total') {
          if (sk === 'Team Total' && g.category === 'team' && String(g.entityId || '') === String(s.id) && g.format === 'ou' && g.line != null) {
            quotes.push({ book: 'dk', g: g, over: emFindSel(g, 'over'), under: emFindSel(g, 'under'), line: Number(g.line), milestone: false, kind: 'Team Total' });
          }
        } else if (statKey === 'Total') {
          if (g.category === 'game' && g.format === 'ou' && g.line != null && /total/i.test(typeText) && emIsFullGame(typeText)) {
            quotes.push({ book: 'dk', g: g, over: emFindSel(g, 'over'), under: emFindSel(g, 'under'), line: Number(g.line), milestone: false, kind: 'Total' });
          }
        } else if (statKey === 'Spread') {
          if (g.category === 'game' && g.format === 'spread' && emIsFullGame(typeText)) {
            var ts = emSelForTeam(g, s);
            var tl = emSpreadLineFromSel(ts, g);
            if (ts && tl != null) {
              var os = (g.selections || []).filter(function (x) { return x !== ts; })[0] || null;
              quotes.push({ book: 'dk', g: g, over: ts, under: os, line: tl, milestone: false, kind: 'Spread' });
            }
          }
        }
      }
    });
    EM_EXTRA_BOOKS.forEach(function (book) {
      var groups = state.slipHub.xmarkets[xKey(book, gid)] || [];
      groups.forEach(function (g) {
        if (!g || !g.selections || !g.selections.length) return;
        var typeText = g.type || g.title || g.name || '';
        var sk = emStatKeyFromType(typeText);
        var line = g.line != null ? Number(g.line) : null;
        if (s.kind === 'player') {
          var en = g.entityName || g.title || '';
          if (g.category !== 'props' || !namesMatch(en, s.name)) return;
          if (sk === statKey && g.format === 'ou' && line != null) {
            var ov = emFindSel(g, 'over'), un = emFindSel(g, 'under');
            if (line == null && ov && ov.line != null) line = Number(ov.line);
            if (ov || un) quotes.push({ book: book, g: g, over: ov, under: un, line: line, milestone: false });
          } else if (/milestone/i.test(g.format || '') && sk === statKey) {
            g.selections.forEach(function (sel) {
              var ln = emParseThreshold(sel.label || sel.lineText || '');
              if (ln != null) quotes.push({ book: book, g: g, over: sel, under: null, line: ln, milestone: true });
            });
          }
        } else {
          var tname = (s.entity && s.entity.team && (s.entity.team.full || s.entity.team.name)) || s.name || '';
          var sameTeam = String(g.entityId || '') === String(s.id) || namesMatch(g.entityName || g.title || '', tname, true);
          if (statKey === 'Team Total') {
            if (g.category === 'team' && sameTeam && g.format === 'ou' && line != null && /team total/i.test(typeText)) {
              var tov = emFindSel(g, 'over'), tun = emFindSel(g, 'under');
              if (tov || tun) quotes.push({ book: book, g: g, over: tov, under: tun, line: line, milestone: false, kind: 'Team Total' });
            }
          } else if (statKey === 'Total' && g.category === 'game' && g.format === 'ou' && line != null && /total/i.test(typeText) && emIsFullGame(typeText)) {
            var gov = emFindSel(g, 'over'), gun = emFindSel(g, 'under');
            if (gov || gun) quotes.push({ book: book, g: g, over: gov, under: gun, line: line, milestone: false, kind: 'Total' });
          } else if (statKey === 'Spread' && g.category === 'game' && g.format === 'spread' && emIsFullGame(typeText)) {
            var xs = emSelForTeam(g, s);
            var xl = emSpreadLineFromSel(xs, g);
            if (xs && xl != null) {
              var xo = (g.selections || []).filter(function (x) { return x !== xs; })[0] || null;
              quotes.push({ book: book, g: g, over: xs, under: xo, line: xl, milestone: false, kind: 'Spread' });
            }
          }
        }
      });
    });
    if (s.kind === 'team') {
      var mainO = hubOddsFor(ev);
      var info = emTeamSideInfo(s);
      if (statKey === 'Spread' && mainO) {
        var teamLineRaw = info.side === 'home' ? mainO.homeSpread : mainO.awaySpread;
        var oppLineRaw = info.side === 'home' ? mainO.awaySpread : mainO.homeSpread;
        if (teamLineRaw != null && isFinite(Number(teamLineRaw))) {
          var teamLine = Number(teamLineRaw);
          var teamOdds = Number(info.side === 'home' ? mainO.homeSpreadOdds : mainO.awaySpreadOdds);
          var oppOdds = Number(info.side === 'home' ? mainO.awaySpreadOdds : mainO.homeSpreadOdds);
          var hasMain = quotes.some(function (q) { return q.book === 'dk' && q.kind === 'Spread' && Math.abs(Number(q.line) - teamLine) < 0.01; });
          if (!hasMain && isFinite(teamOdds) && teamOdds !== 0) {
            var teamAbbr = info.team.abbr || s.teamAbbr || 'TEAM';
            var oppAbbr = info.opp.abbr || 'OPP';
            var oppLine = (oppLineRaw != null && isFinite(Number(oppLineRaw))) ? Number(oppLineRaw) : -teamLine;
            quotes.push({
              book: 'dk', bookOdds: true, kind: 'Spread', line: teamLine, milestone: false,
              over: { odds: teamOdds, sideKey: info.side, line: teamLine, team: teamAbbr, label: teamAbbr + ' ' + oddsLine(teamLine) },
              under: (isFinite(oppOdds) && oppOdds !== 0) ? { odds: oppOdds, sideKey: info.oppSide, line: oppLine, team: oppAbbr, label: oppAbbr + ' ' + oddsLine(oppLine) } : null
            });
          }
        }
      }
      if (statKey === 'Total' && mainO && mainO.total != null && isFinite(Number(mainO.total))) {
        var totalLine = Number(mainO.total);
        var hasTotalMain = quotes.some(function (q) { return q.book === 'dk' && q.kind === 'Total' && Math.abs(Number(q.line) - totalLine) < 0.01; });
        if (!hasTotalMain) {
          var tOver = Number(mainO.overOdds), tUnder = Number(mainO.underOdds);
          if ((isFinite(tOver) && tOver !== 0) || (isFinite(tUnder) && tUnder !== 0)) {
            quotes.push({
              book: 'dk', bookOdds: true, kind: 'Total', line: totalLine, milestone: false,
              over: (isFinite(tOver) && tOver !== 0) ? { odds: tOver, sideKey: 'over', line: totalLine, label: 'Over ' + emFmtLine(totalLine) } : null,
              under: (isFinite(tUnder) && tUnder !== 0) ? { odds: tUnder, sideKey: 'under', line: totalLine, label: 'Under ' + emFmtLine(totalLine) } : null
            });
          }
        }
      }
      emBookOddsQuotes(s, statKey, quotes).forEach(function (q) { quotes.push(q); });
    }
    return quotes;
  }

  function emMarketContext(s, statKey) {
    var ev = s.ev;
    var quotes = emQuotesFor(s, statKey);
    var mainLine = null, mainSource = 'avg';
    if (s.kind === 'team' && ev && (statKey === 'Spread' || statKey === 'Total')) {
      var o = hubOddsFor(ev);
      if (statKey === 'Spread') {
        var sp = s.teamIsHome ? o.homeSpread : o.awaySpread;
        if (sp != null && isFinite(Number(sp))) { mainLine = Number(sp); mainSource = 'main'; }
      } else if (o.total != null && isFinite(Number(o.total))) {
        mainLine = Number(o.total); mainSource = 'main';
      }
    }
    if (mainLine == null) {
      var dkq = null;
      for (var i = 0; i < quotes.length; i++) {
        if (quotes[i].book === 'dk' && !quotes[i].milestone) { dkq = quotes[i]; break; }
      }
      var q = dkq || quotes[0];
      if (q) { mainLine = q.line; mainSource = 'book'; }
    }
    if (mainLine == null) {
      /* No posted book line: start the chart marker at the player's real
         season average so the stat stays usable without a quoted price. */
      var raw = emRawRows(s, statKey);
      mainLine = raw.length ? Math.round(emAvgVal(raw) * 10) / 10 : 0;
      mainSource = 'avg';
    }
    return { quotes: quotes, mainLine: mainLine, mainSource: mainSource };
  }
  function emRungIndexAt(rungs, line) {
    var best = 0, bestD = Infinity;
    (rungs || []).forEach(function (r, i) {
      var d = Math.abs(Number(r.line) - Number(line));
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }
  function emView(s) {
    var key = s.stat;
    var ctx = emMarketContext(s, key);
    var rungs = [];
    if (window.PROPS && PROPS.getMarketRungs) {
      rungs = PROPS.getMarketRungs(s.kind === 'team' ? 'team' : 'player', key, {
        mainLine: ctx.mainLine, quotes: ctx.quotes || []
      });
    }
    var line = (s.lineManual && s.line != null) ? Number(s.line) : Number(ctx.mainLine);
    var rungIndex = 0, rung = null;
    if (rungs.length) {
      rungIndex = emRungIndexAt(rungs, line);
      rung = rungs[rungIndex];
      line = rung.line;
    }
    var allRows = emRawRows(s, key);
    var avail = (window.PROPS && PROPS.situAvailability) ? PROPS.situAvailability(allRows, s.kind) : { close: false, fullmin: false };
    var situ = s.situ === 'close' && avail.close ? 'close' : (s.situ === 'fullmin' && avail.fullmin ? 'fullmin' : 'all');
    var rows = emSeriesFor(s, key, avail, situ);
    var minMeta = (s.kind === 'player' && avail.fullmin && window.PROPS && PROPS.minutesCutoff) ? PROPS.minutesCutoff(allRows) : null;
    var closeLim = (window.PROPS && PROPS.closeLimit) ? PROPS.closeLimit(s.league) : 12;
    return {
      key: key, ctx: ctx, line: line, rungs: rungs, rungIndex: rungIndex, rung: rung,
      side: s.side === 'under' ? 'under' : 'over',
      rows: rows, allRows: allRows, hit: emHit(rows, line, key, !!(rung && rung.milestone)),
      situ: situ, situAvail: avail, closeLimit: closeLim,
      minAvg: minMeta ? minMeta.avg : null, minCutoff: minMeta ? minMeta.value : null,
      low: rows.length < 2
    };
  }

  function emLockedOddsBtnHTML(sideLabel, tag) {
    return '<button type="button" class="mk em-odds-btn is-locked" disabled aria-disabled="true"><span class="em-odds-k">' +
      esc(sideLabel) + '</span><b>LOCKED</b><small>' + esc(tag || 'DK') + '</small></button>';
  }
  function emSelLocked(ev, sel) {
    if (window.DK) {
      if (ev && DK.eventSuspended && DK.eventSuspended(ev)) return true;
      if (sel && DK.selectionSuspended && DK.selectionSuspended(sel)) return true;
    }
    if (sel) {
      var p = Number(sel.odds);
      if (sel.suspended || sel.locked || (isFinite(p) && (p === 0 || Math.abs(p) > 1500))) return true;
    }
    return false;
  }
  function emDkOddsBtn(ev, g, sel, sideLabel, tag) {
    if (!ev || !g || !sel) return '';
    if (emSelLocked(ev, sel)) return emLockedOddsBtnHTML(sideLabel, tag || 'DK');
    var price = Number(sel.odds);
    if (!isFinite(price) || price === 0) return '';
    var key = 'dk:' + ev.id + ':' + g.key + ':' + sel.key;
    var on = state.slip.legs.some(function (l) { return l.key === key; });
    return '<button class="mk em-odds-btn' + (on ? ' on' : '') + '" data-action="slip-dk-add" data-game="' + esc(ev.id) +
      '" data-league="' + esc(ev.league) + '" data-market="' + esc(g.key) + '" data-sel="' + esc(sel.key) +
      '" aria-pressed="' + (on ? 'true' : 'false') + '"><span class="em-odds-k">' + esc(sideLabel) + '</span><b>' +
      esc(oddsLine(price)) + '</b><small>' + esc(tag || 'DK') + '</small></button>';
  }
  function emXOddsBtn(ev, book, g, sel, sideLabel, tag) {
    if (!ev || !book || !g || !sel) return '';
    if (emSelLocked(ev, sel)) return emLockedOddsBtnHTML(sideLabel, tag || String(book).toUpperCase());
    var price = Number(sel.odds);
    if (!isFinite(price) || price === 0) return '';
    var key = book + ':' + ev.id + ':' + g.key + ':' + sel.key;
    var on = state.slip.legs.some(function (l) { return l.key === key; });
    return '<button class="mk em-odds-btn' + (on ? ' on' : '') + '" data-action="slip-x-add" data-book="' + esc(book) +
      '" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-market="' + esc(g.key) +
      '" data-sel="' + esc(sel.key) + '" aria-pressed="' + (on ? 'true' : 'false') + '"><span class="em-odds-k">' +
      esc(sideLabel) + '</span><b>' + esc(oddsLine(price)) + '</b><small>' + esc(tag || String(book).toUpperCase()) + '</small></button>';
  }
  function emMainProviderTag(o) {
    var p = String((o && o.provider) || '').toLowerCase();
    if (/draft/.test(p)) return 'DK';
    if (/fan/.test(p)) return 'FD';
    if (/mgm|betmgm/.test(p)) return 'MGM';
    if (/caesar/.test(p)) return 'CZR';
    return 'MAIN';
  }
  function emMainOddsBtn(ev, kind, side, sideLabel, price, tag) {
    if (!ev) return '';
    if (window.DK && DK.marketLocked && DK.marketLocked(ev, kind, hubOddsFor(ev))) {
      return emLockedOddsBtnHTML(sideLabel, tag || 'MAIN');
    }
    if (price == null) return '';
    var p = Number(price);
    if (!isFinite(p) || p === 0 || Math.abs(p) > 1500) return '';
    var key = ev.id + ':' + kind + ':' + side;
    var on = state.slip.legs.some(function (l) { return l.key === key; });
    return '<button class="mk em-odds-btn' + (on ? ' on' : '') + '" data-action="slip-add" data-game="' + esc(ev.id) +
      '" data-kind="' + esc(kind) + '" data-side="' + esc(side) + '" aria-pressed="' + (on ? 'true' : 'false') +
      '"><span class="em-odds-k">' + esc(sideLabel) + '</span><b>' + esc(oddsLine(p)) + '</b><small>' + esc(tag || 'MAIN') + '</small></button>';
  }
  function emTeamAbbrFor(s) {
    var info = emTeamSideInfo(s);
    return (info.team && (info.team.abbr || info.team.name)) || s.teamAbbr || 'TEAM';
  }
  function emOppAbbrFor(s) {
    var info = emTeamSideInfo(s);
    return (info.opp && info.opp.abbr) || 'OPP';
  }
  function emSideToggleLabel(s, key, side) {
    if (s.kind === 'team' && key === 'Spread') return side === 'over' ? emTeamAbbrFor(s) : emOppAbbrFor(s);
    return side === 'over' ? 'OVER' : 'UNDER';
  }
  function emSideLineLabel(s, key, side, line) {
    var ln = Number(line);
    if (!isFinite(ln)) return emSideToggleLabel(s, key, side);
    if (s.kind === 'team' && key === 'Spread') {
      if (side === 'over') return emTeamAbbrFor(s) + ' ' + oddsLine(ln);
      return emOppAbbrFor(s) + ' ' + oddsLine(-ln);
    }
    if (key === 'Total' || key === 'Team Total') return (side === 'over' ? 'OVER ' : 'UNDER ') + emFmtLine(ln);
    return (side === 'over' ? 'OVER ' : 'UNDER ') + emFmtLine(ln) + ' ' + emStatLabel(s.kind, key);
  }
  function emMarketLegLabel(s, key, side, line) {
    if (s.kind === 'team' && key === 'Spread') return emSideLineLabel(s, key, side, line) + ' Spread';
    if (key === 'Total') return emSideLineLabel(s, key, side, line) + ' Total';
    if (key === 'Team Total') return emTeamAbbrFor(s) + ' ' + emSideLineLabel(s, key, side, line) + ' Team Total';
    return (s.name || 'Player') + ' ' + emSideLineLabel(s, key, side, line);
  }
  function emRungLegKey(ev, book, key, side, line) {
    return ev.id + ':em:' + book + ':' + key + ':' + side + ':' + emFmtLine(line);
  }
  function emOfferForQuote(s, q, side, mkey) {
    if (!s || !q || !s.ev) return null;
    var sel = side === 'over' ? q.over : q.under;
    if (!sel) return null;
    var line = Number(q.line);
    if (!isFinite(line)) return null;
    mkey = mkey || (q.kind && q.kind !== 'Over' ? q.kind : s.stat);
    var label = emMarketLegLabel(s, mkey, side, line);
    var rawPrice = Number(sel.odds);
    var lockMk = String(mkey || '').toLowerCase();
    var locked = false;
    if (window.DK) {
      if (DK.selectionSuspended && DK.selectionSuspended(sel)) locked = true;
      if (DK.eventSuspended && DK.eventSuspended(s.ev)) locked = true;
      if ((lockMk === 'spread' || lockMk === 'total') && DK.marketLocked && DK.marketLocked(s.ev, lockMk)) locked = true;
    }
    if (!locked && sel && (sel.suspended || sel.locked)) locked = true;
    if (locked) {
      return { locked: true, book: q.book || 'dk', price: null, line: line, sel: sel, key: '', on: false,
        action: '', attrs: '', label: label, kind: mkey === 'Spread' ? 'spread' : 'total' };
    }
    if (!isFinite(rawPrice) || rawPrice === 0 || Math.abs(rawPrice) > 1500) return null;
    var price = rawPrice;
    if (q.bookOdds || (s.kind === 'team' && (mkey === 'Spread' || mkey === 'Total'))) {
      var kind = mkey === 'Spread' ? 'spread' : 'total';
      var key = emRungLegKey(s.ev, q.book, mkey, side, line);
      var on = state.slip.legs.some(function (l) { return l.key === key; });
      var team = '';
      if (s.kind === 'team' && mkey === 'Spread') team = side === 'over' ? emTeamAbbrFor(s) : emOppAbbrFor(s);
      var attrs = ' data-book="' + esc(q.book) + '" data-game="' + esc(s.ev.id) + '" data-league="' + esc(s.ev.league) +
        '" data-mkey="' + esc(mkey) + '" data-kind="' + esc(kind) + '" data-side="' + esc(side) + '" data-line="' + esc(emFmtLine(line)) +
        '" data-odds="' + esc(Math.round(price)) + '" data-label="' + esc(label) + '" data-team="' + esc(team) + '"';
      return { book: q.book, price: price, line: line, sel: sel, key: key, on: on, action: 'em-rung-add', attrs: attrs, label: label, kind: kind };
    }
    var bk = q.book, g = q.g;
    if (!g) return null;
    var key2 = (bk === 'dk' ? 'dk:' : bk + ':') + s.ev.id + ':' + g.key + ':' + sel.key;
    var on2 = state.slip.legs.some(function (l) { return l.key === key2; });
    var action = bk === 'dk' ? 'slip-dk-add' : 'slip-x-add';
    var attrs2 = bk === 'dk'
      ? ' data-game="' + esc(s.ev.id) + '" data-league="' + esc(s.ev.league) + '" data-market="' + esc(g.key) + '" data-sel="' + esc(sel.key) + '"'
      : ' data-book="' + esc(bk) + '" data-game="' + esc(s.ev.id) + '" data-league="' + esc(s.ev.league) + '" data-market="' + esc(g.key) + '" data-sel="' + esc(sel.key) + '"';
    return { book: bk, price: price, line: line, sel: sel, key: key2, on: on2, action: action, attrs: attrs2, label: label, kind: mkey === 'Spread' ? 'spread' : 'total' };
  }
  function emSideBtn(s, q, side, mkey) {
    if (!s || !q || !s.ev) return '';
    var key = mkey || (q.kind && q.kind !== 'Over' ? q.kind : s.stat);
    var offer = emOfferForQuote(s, q, side, key);
    if (!offer) return '';
    var label = emSideLineLabel(s, key, side, offer.line);
    var tag = EM_BOOK_TAG[offer.book] || String(offer.book).toUpperCase();
    if (offer.locked) return emLockedOddsBtnHTML(label, tag);
    if (offer.action === 'em-rung-add') {
      return '<button type="button" class="mk em-odds-btn' + (offer.on ? ' on' : '') + '" data-action="em-rung-add"' + offer.attrs +
        ' aria-pressed="' + (offer.on ? 'true' : 'false') + '"><span class="em-odds-k">' + esc(label) + '</span><b>' +
        esc(oddsLine(offer.price)) + '</b><small>' + esc(tag) + '</small></button>';
    }
    if (offer.book === 'dk') return emDkOddsBtn(s.ev, q.g, offer.sel, label, tag);
    return emXOddsBtn(s.ev, offer.book, q.g, offer.sel, label, tag);
  }
  function emQuickSideBtn(s, q, side, view) {
    var offer = emOfferForQuote(s, q, side, view.key);
    if (!offer) return '';
    var sideLabel = emSideLineLabel(s, view.key, side, offer.line);
    if (offer.locked) {
      return '<button type="button" class="mk em-quick-btn is-locked ' + (side === 'under' ? 'is-under' : 'is-over') + '" disabled aria-disabled="true">' +
        '<span class="em-quick-top"><b>' + esc(sideLabel) + '</b><strong>LOCKED</strong></span>' +
        '<span class="em-quick-meta"><span>Market temporarily suspended</span></span></button>';
    }
    var price = offer.price;
    var implied = impliedProb(price);
    var low = view.rows.length < 2;
    var hitPct = side === 'over' ? view.hit.pct : (view.hit.total ? Math.round((view.hit.under / view.hit.total) * 100) : 0);
    var edge = (low || implied == null) ? null : Math.round((hitPct - implied) * 10) / 10;
    return '<button type="button" class="mk em-quick-btn ' + (side === 'under' ? 'is-under' : 'is-over') + (offer.on ? ' on' : '') + '" data-action="' + offer.action + '"' + offer.attrs +
      ' aria-pressed="' + (offer.on ? 'true' : 'false') + '">' +
      '<span class="em-quick-top"><b>' + esc(sideLabel) + '</b><strong>' + esc(oddsLine(price)) + '</strong></span>' +
      '<span class="em-quick-meta"><span>Implied ' + (implied == null ? '—' : implied.toFixed(1) + '%') + '</span><span>' + (low ? 'Hit —' : 'Hit ' + hitPct.toFixed(1) + '%') + '</span></span>' +
      (low ? '<span class="em-edge neg">LOW SAMPLE</span>' :
        (edge != null && edge > 0 ? '<span class="em-edge pos">+' + edge.toFixed(1) + '% EDGE</span>' :
        '<span class="em-edge neg">' + (edge == null ? '—' : edge.toFixed(1) + '%') + '</span>')) +
    '</button>';
  }
  function emQuickOddsHTML(s, view) {
    var q = emPrimaryQuote(view.ctx.quotes, view.line);
    if (!q) return '<div class="em-quick-empty">No posted over/under price at this line.</div>';
    var ov = emQuickSideBtn(s, q, 'over', view), un = emQuickSideBtn(s, q, 'under', view);
    if (!ov || !un) {
      emQuotesAtLine(view.ctx.quotes, view.line).forEach(function (qq) {
        if (!ov && emOfferForQuote(s, qq, 'over', view.key)) ov = emQuickSideBtn(s, qq, 'over', view);
        if (!un && emOfferForQuote(s, qq, 'under', view.key)) un = emQuickSideBtn(s, qq, 'under', view);
      });
    }
    if (!ov && !un) return '<div class="em-quick-empty">No posted over/under price at this line.</div>';
    if (!ov) ov = emQuickPlaceholder(s, view, 'over');
    if (!un) un = emQuickPlaceholder(s, view, 'under');
    return '<div class="em-quickrow">' + ov + un + '</div>';
  }
  function emQuickPlaceholder(s, view, side) {
    var label = emSideLineLabel(s, view.key, side, view.line);
    return '<button type="button" class="mk em-quick-btn is-off ' + (side === 'under' ? 'is-under' : 'is-over') +
      '" disabled aria-disabled="true"><span class="em-quick-top"><b>' + esc(label) + '</b><strong>—</strong></span>' +
      '<span class="em-quick-meta"><span>No posted price</span></span></button>';
  }
  function emQuotesAtLine(quotes, line) {
    return (quotes || []).filter(function (q) { return Math.abs(Number(q.line) - Number(line)) < 0.01; });
  }
  function emPrimaryQuote(quotes, line) {
    var at = emQuotesAtLine(quotes, line);
    if (!at.length) return null;
    var pick = null;
    at.forEach(function (q) {
      var both = !!(q.over && q.under);
      var score = (both ? 100 : 10) + (q.book === 'dk' ? 20 : 0) + (q.milestone ? -5 : 0);
      if (!pick || score > pick._score) { q._score = score; pick = q; }
    });
    return pick;
  }
  function emTeamMainPairs(s, view) {
    var key = (view && view.key) || s.stat;
    if (s.kind !== 'team' || !s.ev || key === 'Team Total') return [];
    if (Math.abs(Number(view.line) - Number(view.ctx.mainLine)) > 0.01) return [];
    var ev = s.ev, o = hubOddsFor(ev);
    if (!o) return [];
    var tag = emMainProviderTag(o);
    var out = [];
    if (key === 'Spread') {
      if (o.awaySpread != null) out.push({ side: 'over', html: emMainOddsBtn(ev, 'spread', 'away', ev.away.abbr + ' ' + oddsLine(o.awaySpread), o.awaySpreadOdds, tag) });
      if (o.homeSpread != null) out.push({ side: 'under', html: emMainOddsBtn(ev, 'spread', 'home', ev.home.abbr + ' ' + oddsLine(o.homeSpread), o.homeSpreadOdds, tag) });
      return out;
    }
    if (key === 'Total') {
      if (o.total != null) {
        out.push({ side: 'over', html: emMainOddsBtn(ev, 'total', 'over', 'OVER ' + o.total, o.overOdds, tag) });
        out.push({ side: 'under', html: emMainOddsBtn(ev, 'total', 'under', 'UNDER ' + o.total, o.underOdds, tag) });
      }
    }
    return out;
  }

  /* v135 helpers: smart slip legs, safer rung legs and matchup hub. */
  function emSideHitPct(rows, line, key, side, milestone) {
    if (!rows || !rows.length) return null;
    var h = emHit(rows, line, key, milestone);
    if (!h.total) return null;
    var hits = side === 'under' ? h.under : h.over;
    return Math.round((hits / h.total) * 1000) / 10;
  }
  function emLegSubjectFor(st, mkey, side) {
    if (st.kind !== 'team') return st.name || '';
    if (mkey === 'Spread') return side === 'over' ? emTeamAbbrFor(st) : emOppAbbrFor(st);
    if (mkey === 'Team Total') return emTeamAbbrFor(st);
    return 'Game Total';
  }
  function emLegFromQuote(st, q, side, mkey, offer, line) {
    var ev = st && st.ev;
    if (!ev || !q || !offer) return null;
    var odds = Math.round(Number(offer.price));
    if (!isFinite(odds) || odds === 0) return null;
    var label = offer.label || emMarketLegLabel(st, mkey, side, line);
    var subj = emLegSubjectFor(st, mkey, side);
    var leg;
    if (offer.action === 'em-rung-add') {
      var team = '';
      if (mkey === 'Spread') team = side === 'over' ? emTeamAbbrFor(st) : emOppAbbrFor(st);
      leg = {
        key: offer.key, game: ev.away.abbr + ' @ ' + ev.home.abbr, market: label,
        odds: odds, dec: toDecimal(odds), showOdds: true,
        kind: offer.kind, side: side, team: team, line: line,
        xBook: offer.book, xGame: ev.id, xLeague: ev.league,
        xCat: mkey === 'Team Total' ? 'team' : 'game', xFmt: offer.kind, xType: mkey,
        xLine: line, xLineText: line == null ? '' : emFmtLine(line),
        xEntityName: mkey === 'Team Total' ? (emTeamAbbrFor(st) || '') : '',
        emRung: true, emSubject: subj, emStat: mkey
      };
    } else if (offer.action === 'slip-dk-add') {
      var g = q.g, sel = side === 'over' ? q.over : q.under;
      if (!g || !sel) return null;
      leg = {
        key: offer.key, game: ev.away.abbr + ' @ ' + ev.home.abbr, market: label,
        odds: odds, dec: toDecimal(odds), showOdds: true,
        kind: 'dk', estimated: false, onlyBook: 'dk',
        dkGame: ev.id, dkLeague: ev.league, dkMarket: g.key, dkSel: sel.key,
        dkCat: g.category, dkFmt: g.format, dkGroupType: g.type,
        dkEntityType: g.entityType, dkEntityId: g.entityId || '',
        dkLine: g.line != null ? g.line : (sel.line != null ? sel.line : line),
        dkLineText: g.lineText || sel.lineText || '', dkType: g.type,
        side: side, line: line, emSubject: subj, emStat: mkey, marketType: mkey
      };
    } else {
      var gx = q.g, sx = side === 'over' ? q.over : q.under;
      if (!gx || !sx) return null;
      leg = {
        key: offer.key, game: ev.away.abbr + ' @ ' + ev.home.abbr, market: label,
        odds: odds, dec: toDecimal(odds), showOdds: true,
        kind: 'xprop', estimated: false, xBook: offer.book, xGame: ev.id, xLeague: ev.league,
        xMarket: gx.key, xSel: sx.key, xSelLabel: sx.label || '', xCat: gx.category,
        xFmt: gx.format, xType: gx.type, xStat: gx.statKey || xStatKeyFromType(gx.type || ''),
        xEntityName: gx.entityName || gx.title || '',
        xLine: line != null ? line : (gx.line != null ? gx.line : null),
        xLineText: gx.lineText || sx.lineText || '',
        side: side, line: line, emSubject: subj, emStat: mkey, marketType: mkey
      };
    }
    leg.marketType = mkey;
    return leg;
  }
  function emSaferDir(key, side) {
    if (key === 'Spread') return side === 'under' ? -1 : 1;
    return side === 'under' ? 1 : -1;
  }
  /* v135 consensus fair price for smart scoring. Extreme feed sentinel
     prices (for example -9900 or -99900 on a suspended extra-book prop)
     are ignored so one bad quote cannot skew the no-vig consensus. */
  function emCleanFair(rung, side) {
    if (!rung || !window.PROPS || !PROPS.calcNoVigEdge) return null;
    var other = side === 'over' ? 'under' : 'over';
    var books = rung.books || {}, sum = 0, n = 0;
    Object.keys(books).forEach(function (bk) {
      var b = books[bk];
      if (!b) return;
      var qS = b[side], qO = b[other];
      var selS = qS ? qS[side] : null;
      var selO = qO ? qO[other] : null;
      if (!selS || !selO) return;
      var a = Math.abs(Number(selS.odds)), c = Math.abs(Number(selO.odds));
      if (!isFinite(a) || !isFinite(c) || a > 1500 || c > 1500) return;
      var res = PROPS.calcNoVigEdge(Number(selS.odds), Number(selO.odds), Number(selS.odds));
      if (res && isFinite(res.fairProb) && res.fairProb > 0 && res.fairProb < 1) { sum += res.fairProb; n++; }
    });
    return n ? sum / n : null;
  }
  function emSaferLegFor(st, key, side, line, book, rungs) {
    if (!st || !st.ev || !rungs || !rungs.length) return null;
    var ln = Number(line);
    if (!isFinite(ln)) return null;
    var idx = -1, bestD = Infinity;
    rungs.forEach(function (r, i) {
      var d = Math.abs(Number(r.line) - ln);
      if (d < bestD) { bestD = d; idx = i; }
    });
    if (idx < 0 || bestD > 0.01) return null;
    var target = rungs[idx + emSaferDir(key, side)];
    if (!target) return null;
    var order = [book].concat(Object.keys(target.books || {}));
    var seen = {};
    for (var i = 0; i < order.length; i++) {
      var bk = order[i];
      if (!bk || seen[bk]) continue;
      seen[bk] = 1;
      var q = target.books && target.books[bk] ? target.books[bk][side] : null;
      if (!q) continue;
      var offer = emOfferForQuote(st, q, side, key);
      if (!offer || offer.locked || offer.price == null || Math.abs(Number(offer.price)) > 1500) continue;
      var leg = emLegFromQuote(st, q, side, key, offer, target.line);
      if (leg) return leg;
    }
    return null;
  }
  /* Attach a safer rung replacement to a leg added while the entity hub is
     open, so the drawer can show its one-tap Safer Line button. */
  function emAttachSaferLeg(leg) {
    if (!leg || !leg.key) return leg;
    if (leg.kind === 'ml' || (!leg.emRung && (leg.kind === 'spread' || leg.kind === 'total'))) return leg;
    var st = state.sheet;
    if (!st || st.type !== 'entity-market' || (st.kind !== 'team' && st.kind !== 'player')) return leg;
    var gid = String(leg.xGame || leg.dkGame || leg.propGame || '');
    if (!st.ev || String(st.ev.id) !== gid) return leg;
    var key = leg.emStat || emStatKeyFromType(leg.dkType || leg.dkGroupType || leg.xType || leg.propType || leg.market || '');
    if (!key) return leg;
    var side = leg.side === 'under' ? 'under' : (leg.side === 'over' ? 'over' : '');
    if (!side) {
      var rawSide = leg.dkSel || leg.xSel || leg.propSide || '';
      var sk = xSideKey(rawSide);
      if (sk === 'under' || sk === 'over') side = sk;
      else side = String(leg.market || '').toLowerCase().indexOf('under') >= 0 ? 'under' : 'over';
    }
    var ln = leg.line != null ? Number(leg.line) : (leg.dkLine != null ? Number(leg.dkLine) : (leg.xLine != null ? Number(leg.xLine) : NaN));
    if (!isFinite(ln)) return leg;
    var prevStat = st.stat;
    st.stat = key;
    var view = emView(st);
    st.stat = prevStat;
    var book = leg.xBook || ((leg.dkGame || leg.onlyBook === 'dk') ? 'dk' : '');
    var safer = emSaferLegFor(st, key, side, ln, book, view.rungs || []);
    if (safer && safer.key !== leg.key) leg.safer = safer;
    return leg;
  }
  function emSmartCandidatesFor(st, opts) {
    opts = opts || {};
    var ev = st && st.ev;
    if (!ev || !window.PROPS || !PROPS.getMarketRungs) return [];
    var out = [];
    var defs = emStatDefs(st.kind, st.league);
    var want = {};
    if (opts.teamAngles) {
      want.Spread = 1;
      want['Team Total'] = 1;
      if (opts.includeTotal) want.Total = 1;
    } else {
      defs.forEach(function (d) { want[d.key] = 1; });
    }
    defs.forEach(function (d) {
      var key = d.key;
      if (!want[key]) return;
      var raw = emRawRows(st, key);
      if (!raw.length) return;
      var ctx = emMarketContext(st, key);
      if (!ctx || !ctx.quotes || !ctx.quotes.length) return;
      var rungs = PROPS.getMarketRungs(st.kind === 'team' ? 'team' : 'player', key, {
        mainLine: ctx.mainLine, quotes: ctx.quotes || []
      });
      if (!rungs.length) return;
      var mainIdx = emRungIndexAt(rungs, ctx.mainLine);
      var targetIdx = mainIdx;
      if (st.kind === 'team' && key === 'Spread') {
        var alt = rungs[mainIdx + 1];
        if (alt && alt.posted) targetIdx = mainIdx + 1;
      }
      var rung = rungs[targetIdx];
      if (!rung) return;
      var line = rung.line;
      var l10 = raw.slice(0, 10);
      var closeRows = PROPS.filterSitu ? PROPS.filterSitu(raw, 'close', { league: st.league, kind: st.kind }) : [];
      var fullRows = (st.kind !== 'team' && PROPS.filterSitu) ? PROPS.filterSitu(raw, 'fullmin', { league: st.league, kind: st.kind }) : [];
      ['over', 'under'].forEach(function (side) {
        if (rung.milestone && side === 'under') return;
        var books = rung.books || {};
        var best = null;
        Object.keys(books).forEach(function (bk) {
          var q = books[bk] && books[bk][side];
          if (!q) return;
          var offer = emOfferForQuote(st, q, side, key);
          if (!offer || offer.locked || offer.price == null || Math.abs(Number(offer.price)) > 1500) return;
          var fair = emCleanFair(rung, side);
          var evPct = (fair != null && PROPS.evFromFair) ? PROPS.evFromFair(fair, offer.price) : null;
          var rank = evPct == null ? -999 : evPct;
          if (!best || rank > best.rank) best = { q: q, offer: offer, fair: fair, evPct: evPct, rank: rank };
        });
        if (!best) return;
        var leg = emLegFromQuote(st, best.q, side, key, best.offer, line);
        if (!leg) return;
        var hitPct = emSideHitPct(l10, line, key, side, !!rung.milestone);
        var closePct = closeRows.length ? emSideHitPct(closeRows, line, key, side, !!rung.milestone) : hitPct;
        var fullPct = (st.kind !== 'team' && fullRows.length) ? emSideHitPct(fullRows, line, key, side, !!rung.milestone) : hitPct;
        if (hitPct == null) hitPct = 0;
        if (closePct == null) closePct = hitPct;
        if (fullPct == null) fullPct = hitPct;
        var safer = emSaferLegFor(st, key, side, line, best.offer.book, rungs);
        if (safer && safer.key !== leg.key) leg.safer = safer;
        leg.hitPct = hitPct;
        leg.closePct = closePct;
        leg.fullMinPct = fullPct;
        leg.evPct = best.evPct != null ? Math.round(best.evPct * 10) / 10 : 0;
        leg.fairProb = best.fair;
        leg.statKey = key;
        leg.marketType = key;
        leg.family = key;
        leg.side = side;
        leg.line = line;
        leg.team = st.kind === 'team' ? (emTeamAbbrFor(st) || st.teamAbbr || 'TEAM') : (st.teamAbbr || '');
        leg.subject = st.name || '';
        leg.lowSample = l10.length < 2;
        leg.book = best.offer.book;
        out.push(leg);
      });
    });
    if (st.kind === 'team' && opts.includeMoneyline !== false) {
      var o = hubOddsFor(ev);
      if (o) {
        var info = emTeamSideInfo(st);
        var sideKey = info.side;
        var price = sideKey === 'home' ? o.homeML : o.awayML;
        var oppPrice = sideKey === 'home' ? o.awayML : o.homeML;
        var p = Number(price);
        if (isFinite(p) && p !== 0) {
          var ml = legFrom(ev, 'ml', sideKey, o);
          if (ml) {
            var games = emTeamAllGames(st);
            var l10g = games.slice(0, 10);
            var wins = l10g.filter(function (g) { return g.won; }).length;
            var hit = l10g.length ? Math.round((wins / l10g.length) * 1000) / 10 : 0;
            var lim = PROPS.closeLimit ? PROPS.closeLimit(st.league) : 12;
            var closeG = games.filter(function (g) { return g.margin != null && Number(g.margin) <= lim; });
            var closeWins = closeG.filter(function (g) { return g.won; }).length;
            var closeHit = closeG.length ? Math.round((closeWins / closeG.length) * 1000) / 10 : hit;
            var nv = PROPS.calcNoVigEdge ? PROPS.calcNoVigEdge(p, Number(oppPrice), p) : null;
            var fairMl = nv && isFinite(nv.fairProb) ? nv.fairProb : null;
            var evMl = (fairMl != null && PROPS.evFromFair) ? PROPS.evFromFair(fairMl, p) : 0;
            ml.marketType = 'Moneyline';
            ml.statKey = 'Moneyline';
            ml.family = 'Moneyline';
            ml.angle = 'Moneyline';
            ml.book = 'main';
            ml.bookOdds = p;
            ml.sideOdds = p;
            ml.oppOdds = Number(oppPrice);
            ml.hitPct = hit;
            ml.closePct = closeHit;
            ml.fullMinPct = hit;
            ml.fairProb = fairMl;
            ml.evPct = evMl != null ? Math.round(evMl * 10) / 10 : 0;
            ml.team = st.teamAbbr || (info.team && info.team.abbr) || 'TEAM';
            ml.subject = st.name || '';
            ml.side = null;
            ml.line = null;
            out.push(ml);
          }
        }
      }
    }
    return out;
  }
  function emBuildSmart(s) {
    if (!window.PROPS || !PROPS.generateSmartSlip) return null;
    var sm = null;
    if (s.kind === 'matchup') {
      sm = PROPS.generateSmartSlip('matchup', { name: s.name, candidates: emMatchupSmartCandidates(s) });
    } else {
      if (!s.ev) return null;
      var cands = emSmartCandidatesFor(s, {
        teamAngles: s.kind === 'team', includeTotal: false,
        includeMoneyline: s.kind === 'team'
      });
      sm = PROPS.generateSmartSlip(s.kind === 'team' ? 'team' : 'player', { name: s.name, candidates: cands });
    }
    if (sm && sm.picks) {
      sm.picks.forEach(function (p) {
        var rawStat = p.statKey || p.marketType || p.angle || p.family || '';
        if (s.kind === 'player' || s.kind === 'team') {
          p.navKind = s.kind;
          p.navId = s.id;
          p.navLeague = s.league;
          p.navName = s.name || (s.entity && s.entity.name) || '';
          p.navAbbr = s.teamAbbr || (s.entity && s.entity.abbr) || '';
          p.navStat = emResolveStat(s.kind, s.league, rawStat);
        } else if (s.kind === 'matchup' && s.ev) {
          var teamAbbr = String(p.team || '');
          var awayAbbr = String((s.ev.away && s.ev.away.abbr) || '').toUpperCase();
          var sideKey = p.teamSide || (teamAbbr && teamAbbr.toUpperCase() === awayAbbr ? 'away' : 'home');
          var tm = sideKey === 'away' ? s.ev.away : s.ev.home;
          if (tm && tm.id) {
            p.navKind = 'team';
            p.navId = tm.id;
            p.navLeague = s.league;
            p.navName = tm.name || tm.abbr || '';
            p.navAbbr = tm.abbr || '';
            p.navStat = emResolveStat('team', s.league, rawStat);
          } else {
            p.navKind = 'matchup';
            p.navId = s.id;
            p.navLeague = s.league;
            p.navName = s.name || '';
            p.navStat = emResolveStat('matchup', s.league, rawStat);
          }
        }
      });
    }
    return sm;
  }
  function emSmartHTML(s) {
    var sm = s && s.smart;
    if (!sm || !sm.picks || !sm.picks.length) return '';
    var isMatch = s.kind === 'matchup';
    var inSlip = {};
    (state.slip.legs || []).forEach(function (l) { inSlip[l.key] = 1; });
    var picksHtml = sm.picks.map(function (p, idx) {
      var on = !!inSlip[p.key];
      var evCls = p.evPct > 0 ? ' pos' : (p.evPct < 0 ? ' neg' : '');
      var sideCls = (p.side === 'over' || p.side === 'under') ? (p.side === 'under' ? ' is-under' : ' is-over') : '';
      var tags = [];
      tags.push('<span class="em-sm-tag score">#' + (idx + 1) + ' · ' + Math.round(Number(p.smartScore) || 0) + '</span>');
      if (p.side === 'over' || p.side === 'under') tags.push('<span class="em-sm-tag' + sideCls + '">' + (p.side === 'under' ? 'UNDER' : 'OVER') + '</span>');
      if (p.angle === 'Alternate Spread') tags.push('<span class="em-sm-tag altsp">Alternate Spread</span>');
      if (p.hitPct != null) tags.push('<span class="em-sm-tag hit">L10 ' + Number(p.hitPct).toFixed(1) + '%</span>');
      if (p.closePct != null) tags.push('<span class="em-sm-tag cyan">Close ' + Number(p.closePct).toFixed(1) + '%</span>');
      if (p.fullMinPct != null) tags.push('<span class="em-sm-tag cyan">Full Min ' + Number(p.fullMinPct).toFixed(1) + '%</span>');
      if (isMatch && p.coHitPct != null) tags.push('<span class="em-sm-tag co">Co-hit ' + Number(p.coHitPct).toFixed(1) + '%</span>');
      if (p.evPct != null) tags.push('<span class="em-sm-tag ev' + evCls + '">' + (p.evPct > 0 ? '+' : '') + Number(p.evPct).toFixed(1) + '% EV</span>');
      var navName = p.navName || (isMatch ? p.team : (s.name || ''));
      return '<div class="em-sm-pick' + sideCls + (on ? ' on' : '') + '">' +
        '<button type="button" class="em-sm-pick-main em-sm-pick-link" data-action="em-smart-open" data-idx="' + idx + '" aria-label="Open ' + esc(p.navKind || 'player') + ' hub for ' + esc(p.market || p.label || 'selection') + '">' +
          '<span class="em-sm-pick-label">' + esc(p.market || p.label || 'Selection') + '</span>' +
          '<span class="em-sm-pick-meta"><b>' + esc(oddsLine(p.odds)) + '</b>' +
            (p.book && p.book !== 'main' ? '<span>' + esc(EM_BOOK_TAG[p.book] || String(p.book).toUpperCase()) + '</span>' : '') +
            (p.navKind && p.navStat ? '<span class="em-sm-hub">' + esc(p.navStat) + ' HUB ▸</span>' : '') +
          '</span>' +
          '<span class="em-sm-tags">' + tags.join('') + '</span>' +
        '</button>' +
        '<button type="button" class="em-sm-add' + (on ? ' on' : '') + '" data-action="smart-add" data-idx="' + idx + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + (on ? 'ADDED' : '+ Add') + '</button>' +
      '</div>';
    }).join('');
    var co = (isMatch && sm.coHitPct != null) ? ' · Co-hit ' + Number(sm.coHitPct).toFixed(1) + '%' : '';
    var headT = isMatch ? 'SMART SGP' : (s.kind === 'team' ? 'TEAM ANGLES' : 'SMART SLIP');
    var sub = isMatch ? 'Correlated same-game parlay across both teams · local model' : (s.kind === 'team' ? 'Top team angles · local model' : 'Top props · local model');
    var summary = sm.avgHitPct != null ? ('Avg L10 ' + Number(sm.avgHitPct).toFixed(1) + '%') : '';
    if (sm.avgEvPct != null) summary += (summary ? ' · ' : '') + 'Avg EV ' + (sm.avgEvPct > 0 ? '+' : '') + Number(sm.avgEvPct).toFixed(1) + '%';
    summary += co;
    return '<div class="card em-smart' + (isMatch ? ' em-smart-match' : '') + '">' +
      '<div class="em-smart-head"><div><b>' + esc(headT) + '</b><span class="em-smart-sub">' + esc(sub) + '</span></div><em class="em-smart-badge">LOCAL</em></div>' +
      '<div class="em-smart-picks">' + picksHtml + '</div>' +
      '<div class="em-smart-foot"><span class="em-smart-sum">' + esc(summary) + '</span>' +
        '<button type="button" class="btn sm primary em-smart-load" data-action="smart-load">' + esc(sm.ctaLabel || 'Load Smart Slip') + '</button></div>' +
      '<p class="em-smart-note">Deterministic local scoring from real L10 hit rates, Close and Full-Min splits, and no-vig consensus EV. No external model or network call.</p>' +
    '</div>';
  }
  function emMatchupTeamState(s, which) {
    if (!s || s.kind !== 'matchup' || !s.ev) return null;
    var ev = s.ev;
    var team = which === 'away' ? ev.away : ev.home;
    if (!team) return null;
    return {
      type: 'entity-market', kind: 'team', league: s.league, id: String(team.id),
      name: team.name || team.abbr || '', teamAbbr: team.abbr || '',
      ev: ev, teamData: s.matchup ? s.matchup[which] : null, teamIsHome: which === 'home',
      entity: { team: team, event: null }, stat: 'Team Total', tf: 'L10', situ: 'all',
      side: 'over', view: 'chart', venue: which === 'home' ? 'home' : 'away',
      line: null, lineManual: false
    };
  }
  function emMatchupSmartCandidates(s) {
    var out = [];
    var away = emMatchupTeamState(s, 'away');
    var home = emMatchupTeamState(s, 'home');
    [away, home].forEach(function (ts, ti) {
      if (!ts) return;
      var list = emSmartCandidatesFor(ts, {
        teamAngles: true, includeTotal: ti === 0, includeMoneyline: true
      });
      list.forEach(function (x) {
        x.team = ts.teamAbbr || '';
        x.teamSide = ti === 0 ? 'away' : 'home';
        var mk = x.marketType || x.statKey || '';
        if (mk === 'Spread') x.sharedMarket = 'game:Spread';
        else if (mk === 'Total') x.sharedMarket = 'game:Total';
        else if (mk === 'Moneyline') x.sharedMarket = 'game:Moneyline';
        else if (mk === 'Team Total') x.sharedMarket = 'teamtotal:' + x.team;
      });
      out = out.concat(list);
    });
    var seen = {}, dedup = [];
    out.forEach(function (x) {
      if (!x.key || seen[x.key]) return;
      seen[x.key] = 1;
      dedup.push(x);
    });
    return dedup;
  }
  function emMatchupCardsHTML(s) {
    var ev = s.ev || {};
    var out = '<div class="em-match-teams-grid">';
    ['away', 'home'].forEach(function (which) {
      var t = ev[which] || {};
      var data = s.matchup ? s.matchup[which] : null;
      var gs = ((data && data.games) || []).filter(function (g) { return g && g.state === 'final'; });
      var w = 0;
      gs.forEach(function (g) { if (g.won) w++; });
      var rec = gs.length ? (w + '-' + (gs.length - w)) : '';
      out += '<button type="button" class="em-match-team-btn" data-action="open-entity-market" data-kind="team" data-league="' + esc(s.league) +
        '" data-id="' + esc(t.id || '') + '" data-name="' + esc(t.name || t.abbr || '') + '" data-abbr="' + esc(t.abbr || '') + '">' +
        logoImg(t.logo, 'em-match-logo', t.abbr) +
        '<span class="em-match-team-t"><b>' + esc(t.abbr || '') + '</b><small>' + esc(t.name || '') + (rec ? ' · ' + esc(rec) : '') + '</small></span>' +
        '<span class="em-match-team-go">TEAM HUB ▸</span>' +
      '</button>';
    });
    out += '</div>';
    return out;
  }
  function emMatchupHeaderHTML(s) {
    var ev = s.ev || {};
    var away = ev.away || {}, home = ev.home || {};
    var title = s.name || ((away.abbr || 'AWAY') + ' @ ' + (home.abbr || 'HOME'));
    if (s.loading || !ev.away) {
      return '<div class="card em-head-card em-hero em-match-hero">' +
        '<div class="em-head-top em-hero-main"><div class="em-avatar em-avatar-team"><b class="em-initials">VS</b></div>' +
          '<div class="em-head-info em-hero-info"><div class="em-name-line"><h3 class="em-name">' + esc(title) + '</h3></div>' +
          '<div class="em-meta">' + esc(lgOf(s.league).name) + '</div>' +
          '<div class="em-matchup"><span class="em-up-tag">LOADING</span></div></div>' +
          '<div class="em-hero-actions"><button class="sheet-back em-hero-back" data-action="sheet-back" aria-label="Back">‹</button>' +
          '<button class="sheet-x em-hero-x" data-action="close-sheet" aria-label="Close">✕</button></div>' +
        '</div></div>';
    }
    var st = ev.status || {};
    var when = DK.clockLabel(st) || '';
    var tag = st.state === 'live' ? 'LIVE' : st.state === 'final' ? 'FINAL' : 'UPCOMING';
    var meta = lgOf(s.league).name + (ev.venue ? ' · ' + ev.venue : '') + (ev.broadcast ? ' · ' + ev.broadcast : '');
    return '<div class="card em-head-card em-hero em-match-hero">' +
      '<div class="em-head-top em-hero-main">' +
        '<div class="em-avatar em-avatar-team"><b class="em-initials">VS</b></div>' +
        '<div class="em-head-info em-hero-info"><div class="em-name-line"><h3 class="em-name">' + esc(title) + '</h3></div>' +
          '<div class="em-meta">' + esc(meta) + '</div>' +
          '<div class="em-matchup"><span class="em-up-tag' + (st.state === 'live' ? ' is-live' : '') + '">' + tag + '</span>' +
            '<b class="em-up-match">' + esc((away.abbr || away.name || 'AWAY') + ' @ ' + (home.abbr || home.name || 'HOME')) + '</b>' +
            (when ? '<span class="em-up-when">· ' + esc(when) + '</span>' : '') +
            (st.state === 'live' ? freshPillHTML(liveFreshStamp(ev), 'em-fresh') : '') +
            emEventLockBadge(ev) +
          '</div></div>' +
        '<div class="em-hero-actions">' +
          '<button class="sheet-back em-hero-back" data-action="sheet-back" aria-label="Back">‹</button>' +
          '<button class="pill em-deep-pill" data-action="em-deep">Game Page</button>' +
          '<button class="sheet-x em-hero-x" data-action="close-sheet" aria-label="Close">✕</button>' +
        '</div>' +
      '</div></div>';
  }
  function emMatchupBodyHTML(s) {
    s.smart = emBuildSmart(s);
    var smartHtml = emSmartHTML(s);
    var isLiveGame = !!(s.ev && s.ev.status && s.ev.status.state === 'live');
    if (smartHtml && isLiveGame) {
      /* A live game opens on live numbers only. The Smart SGP picks use
         pre-game logs, so they sit behind a button the reader can tap. */
      var smartOpen = !!s.smartOpen;
      smartHtml = '<div class="em-pre-smart">' +
        '<button type="button" class="em-pre-smart-btn' + (smartOpen ? ' on' : '') + '" data-action="em-smart-toggle" aria-expanded="' +
          (smartOpen ? 'true' : 'false') + '" aria-controls="emPreSmartBody">' +
          '<span class="em-pre-smart-k">PRE-GAME SMART SGP</span>' +
          '<span class="em-pre-smart-t">' + (smartOpen ? 'HIDE LEGS &amp; ODDS ▴' : 'VIEW LEGS &amp; ODDS ▾') + '</span>' +
        '</button>' +
        (smartOpen ? '<div id="emPreSmartBody">' + smartHtml + '</div>' : '') +
      '</div>';
    }
    return '<div class="em-wrap em-match-wrap">' + emHeaderHTML(s) + smartHtml +
      '<div class="card em-match-teams"><div class="em-card-head"><div><b>TEAM HUBS</b>' +
      '<span class="em-sub">Both teams · spread, team total and moneyline angles</span></div></div>' +
      emMatchupCardsHTML(s) + '</div>' +
      '<div class="em-footnote">Smart SGP scoring uses real team logs and live quoted prices for this game. No price or team angle is invented.</div></div>';
  }

  /* A hub fixture may not be on the live board (for example a game two days
     out). Keep that lightweight event in a hub-owned map instead of pushing
     it into DK.store.events, which refreshBoard replaces every 2.5s. */
  function emFindEvent(id) {
    if (id == null) return null;
    return DK.findEvent(id) || emDetachedEvents[String(id)] || null;
  }
  function emEnsureEvent(s) {
    var ent = s.entity || {};
    var up = ent.event;
    var live = s.ev && s.ev.id ? DK.findEvent(s.ev.id) : null;
    if (live) { s.ev = live; return live; }
    if (up && up.id) {
      var found = emFindEvent(up.id);
      if (found) { s.ev = found; return found; }
      var team = ent.team || {};
      var mine = { id: String(team.id || (s.kind === 'team' ? s.id : '')), abbr: team.abbr || s.teamAbbr || '', name: team.name || team.full || s.name || '', logo: team.logo || '', color: team.color || '' };
      var opp = up.opp || {};
      var other = { id: String(opp.id || ''), abbr: opp.abbr || '', name: opp.name || opp.abbr || '', logo: opp.logo || '', color: opp.color || '' };
      var isHome = !!up.home;
      var ev = {
        id: String(up.id), league: s.league,
        away: isHome ? other : mine, home: isHome ? mine : other,
        status: { state: up.state || 'up', start: up.date || '', detail: up.detail || '' },
        odds: null, name: up.name || '', shortName: up.shortName || ''
      };
      emDetachedEvents[ev.id] = ev;
      s.ev = ev;
      return ev;
    }
    s.ev = null;
    return null;
  }

  function emLoadMarkets(s) {
    var ev = s.ev;
    if (!ev) return;
    var hub = state.slipHub, gid = ev.id;
    if (!hub.marketMeta[gid]) loadHubProps(ev, false, true);
    else if (!hub.loading[gid]) loadHubProps(ev, true, true);
    EM_EXTRA_BOOKS.forEach(function (book) {
      var k = xKey(book, gid);
      if (!hub.xmeta[k] && !hub.xerrors[k]) loadXMarkets(ev, book, false);
      else loadXMarkets(ev, book, true);
    });
    var details = hub.details[gid];
    if (!details || (!details.loading && !details.at)) loadHubDetails(ev);
  }

  function emLogCacheGet(kind, league, id) {
    return (window.DK_LOG_CACHE && DK_LOG_CACHE.get) ? DK_LOG_CACHE.get(kind, league, id) : null;
  }
  function emLogCacheSet(kind, league, id, entity, log) {
    if (window.DK_LOG_CACHE && DK_LOG_CACHE.set && log) {
      DK_LOG_CACHE.set(kind, league, id, { entity: entity || null, log: log });
    }
  }

  function openEntityMarket(kind, league, id, name, abbr, stat) {
    if (!id) { toast('No entity id for this market hub'); return; }
    kind = kind === 'team' ? 'team' : (kind === 'matchup' ? 'matchup' : 'player');
    league = league || (state.sheet && state.sheet.league) || (state.stats && state.stats.league) || 'nba';
    var activeStat = emResolveStat(kind, league, stat);
    if (watchedGameId) { DK.unwatchGame(watchedGameId); watchedGameId = null; }
    stopTailPoll();
    stopDkPoll();
    var uiStart = loadUiState();
    var s = {
      type: 'entity-market', kind: kind, league: league, id: String(id), name: name || '', teamAbbr: abbr || '',
      loading: true, error: null, tf: uiStart.tf || 'L10', stat: activeStat, view: 'chart',
      situ: (uiStart.situ === 'close' || uiStart.situ === 'fullmin') ? uiStart.situ : 'all',
      side: 'over', line: null, lineManual: false, venue: '', entity: null, playerData: null, teamData: null,
      ev: null, teamIsHome: false, matchup: null, fromCache: false
    };
    state.sheet = s;
    openSheet(emSheetHTML(emStateBodyHTML(s, skeletonHTML('entity'))));
    if (kind === 'matchup') {
      var evNow = emFindEvent(String(id));
      var evReq = evNow ? Promise.resolve(evNow) : DK.API.game(league, String(id)).then(function (g) {
        if (!g) return null;
        if (g.away && g.home) {
          g.id = g.id || String(id);
          g.league = g.league || league;
          g.status = g.status || { state: 'up', start: '' };
          emDetachedEvents[String(g.id)] = g;
          return g;
        }
        return null;
      }).catch(function () { return null; });
      evReq.then(function (ev) {
        if (state.sheet !== s) return;
        if (!ev || !ev.away || !ev.home) {
          s.loading = false;
          s.error = 'Matchup feed unavailable';
          renderEntityMarketSheet(false);
          return;
        }
        s.ev = ev;
        s.name = s.name || ((ev.away.abbr || 'AWAY') + ' @ ' + (ev.home.abbr || 'HOME'));
        s.entity = { name: s.name, league: league };
        var mAway = emLogCacheGet('team', league, String(ev.away.id));
        var mHome = emLogCacheGet('team', league, String(ev.home.id));
        if (mAway && mAway.log && mHome && mHome.log) {
          s.matchup = { away: mAway.log, home: mHome.log };
          s.loading = false;
          s.fromCache = true;
          renderEntityMarketSheet(false);
          emLoadMarkets(s);
        }
        return Promise.all([
          DK.API.team(league, String(ev.away.id)).catch(function () { return null; }),
          DK.API.team(league, String(ev.home.id)).catch(function () { return null; })
        ]).then(function (td) {
          if (state.sheet !== s) return;
          var liveAway = td[0] || (s.matchup && s.matchup.away) || null;
          var liveHome = td[1] || (s.matchup && s.matchup.home) || null;
          s.matchup = { away: liveAway, home: liveHome };
          if (td[0]) emLogCacheSet('team', league, String(ev.away.id), null, td[0]);
          if (td[1]) emLogCacheSet('team', league, String(ev.home.id), null, td[1]);
          var mHad = !!s.fromCache;
          s.loading = false;
          s.fromCache = false;
          renderEntityMarketSheet(mHad);
          emLoadMarkets(s);
        }).catch(function () {
          if (state.sheet !== s) return;
          if (s.matchup && s.matchup.away && s.matchup.home) {
            s.loading = false;
            renderEntityMarketSheet(true);
            toast('Showing saved team logs · live refresh failed');
            return;
          }
          s.loading = false;
          s.error = 'Team logs unavailable';
          renderEntityMarketSheet(false);
        });
      });
      return;
    }
    /* Stale-while-revalidate: paint the last saved log immediately, then
       refresh the log and live odds in the background. */
    var cached = emLogCacheGet(kind, league, String(id));
    if (cached && cached.log) {
      s.entity = cached.entity || { name: s.name || '', league: league, abbr: abbr || '' };
      if (s.entity && s.entity.name) s.name = s.entity.name;
      if (s.entity && s.entity.abbr) s.teamAbbr = s.entity.abbr;
      if (kind === 'player') s.playerData = cached.log; else s.teamData = cached.log;
      s.loading = false;
      s.fromCache = true;
      s.ev = emEnsureEvent(s);
      var ctid = kind === 'team' ? String(s.id) : String((s.entity && s.entity.team && s.entity.team.id) || '');
      s.teamIsHome = !!(s.ev && ctid && s.ev.home && String(s.ev.home.id) === ctid);
      s.venue = s.ev ? (s.teamIsHome ? 'home' : 'away') : '';
      renderEntityMarketSheet(false);
      emLoadMarkets(s);
    }
    Promise.all([
      DK.loadEntity(league, kind, String(id), name).catch(function () { return null; }),
      kind === 'player' ? DK.API.player(league, String(id), 82).catch(function () { return null; })
        : DK.API.team(league, String(id)).catch(function () { return null; })
    ]).then(function (res) {
      if (state.sheet !== s) return;
      var hadCache = !!s.fromCache;
      s.entity = res[0] || s.entity || null;
      if (s.entity && s.entity.name) s.name = s.entity.name;
      if (s.entity && s.entity.abbr) s.teamAbbr = s.entity.abbr;
      if (res[1]) {
        if (kind === 'player') s.playerData = res[1]; else s.teamData = res[1];
        emLogCacheSet(kind, league, String(id), s.entity, res[1]);
      }
      s.loading = false;
      s.fromCache = false;
      s.ev = emEnsureEvent(s);
      var tid = kind === 'team' ? String(s.id) : String((s.entity && s.entity.team && s.entity.team.id) || '');
      s.teamIsHome = !!(s.ev && tid && String(s.ev.home.id) === tid);
      s.venue = s.ev ? (s.teamIsHome ? 'home' : 'away') : '';
      renderEntityMarketSheet(hadCache);
      emLoadMarkets(s);
    }).catch(function (err) {
      if (state.sheet !== s) return;
      if (s.playerData || s.teamData) {
        s.loading = false;
        s.fromCache = true;
        renderEntityMarketSheet(true);
        toast('Showing saved log · live refresh failed');
        return;
      }
      s.loading = false;
      s.error = (err && err.message) || 'Entity feed unavailable';
      renderEntityMarketSheet(false);
    });
  }

  function emBumpLine(s, line, dir, step) {
    var n = Math.round((Number(line || 0) + dir * step) * 10) / 10;
    if (s.kind === 'team' && s.stat === 'Spread') return Math.max(-40, Math.min(40, n));
    return Math.max(0.5, n);
  }

  function emHeaderHTML(s) {
    if (s.kind === 'matchup') return emMatchupHeaderHTML(s);
    var ent = s.entity || {};
    var ev = s.ev;
    var up = ent.event || null;
    var opp = emOpponentFor(s) || (up && up.opp) || null;
    var team = ent.team || {};
    var teamName = team.full || team.name || '';
    var av = '';
    if (s.kind === 'player') {
      var face = 'https://a.espncdn.com/i/headshots/' + encodeURIComponent(s.league || 'nba') +
        '/players/full/' + encodeURIComponent(s.id) + '.png';
      av = '<div class="em-avatar em-avatar-player">' +
        '<span class="em-initials" aria-hidden="true">' + esc(initials(s.name || ent.name || '')) + '</span>' +
        '<img class="em-face-img" src="' + esc(face) + '" alt="" loading="lazy" decoding="async" onerror="this.style.display=\'none\'" />' +
      '</div>';
    } else {
      av = '<div class="em-avatar em-avatar-team">' +
        '<b class="em-initials" aria-hidden="true">' + esc(team.abbr || s.teamAbbr || initials(team.full || team.name || '')) + '</b>' +
        (team.logo ? '<img src="' + esc(team.logo) + '" alt="" loading="lazy" decoding="async" onerror="this.style.display=\'none\'" />' : '') +
      '</div>';
    }
    var posBits = [];
    if (ent.jersey) posBits.push('#' + ent.jersey);
    if (ent.position) posBits.push(ent.position);
    var meta = [];
    if (teamName) meta.push(esc(teamName));
    else if (s.league) meta.push(esc(lgOf(s.league).name));
    var statusBits = [];
    if (ev) {
      var when = DK.clockLabel(ev.status) || (up && up.detail) || '';
      var evState = ev.status && ev.status.state;
      var tagTxt = evState === 'live' ? 'LIVE' : evState === 'final' ? 'FINAL' : 'UPCOMING';
      statusBits.push('<span class="em-up-tag' + (evState === 'live' ? ' is-live' : '') + '">' + tagTxt + '</span>');
      statusBits.push('<b class="em-up-match">' + esc(ev.away.abbr || ev.away.name) + ' @ ' + esc(ev.home.abbr || ev.home.name) + '</b>');
      if (when) statusBits.push('<span class="em-up-when">· ' + esc(when) + '</span>');
      if (opp) statusBits.push('<span class="em-opp-pill"><i></i>' + esc((s.teamIsHome ? 'vs ' : '@ ') + (opp.abbr || opp.name || '')) + '</span>');
      if (evState === 'live') statusBits.push(freshPillHTML(liveFreshStamp(ev), 'em-fresh'));
      statusBits.push(emEventLockBadge(ev));
    } else {
      statusBits.push('<span class="em-up-tag">UPCOMING</span><b class="em-up-match">No next fixture published</b>');
    }
    var boxes = '';
    if (s.kind === 'player') {
      var keys = isFootballLeague(s.league) ? ['PASS', 'RUSH', 'REC', 'TD'] : ['PTS', 'REB', 'AST', 'PRA'];
      boxes = keys.map(function (k) {
        var rows = emPlayerRows(s, k);
        var has = rows.length > 0;
        var on = s.stat === k;
        return '<button type="button" class="em-hstat' + (on ? ' is-active' : '') + '" data-action="em-stat" data-v="' + esc(k) +
          '" aria-pressed="' + (on ? 'true' : 'false') + '" title="Show ' + esc(emStatLabel('player', k)) + ' chart"><span>' + esc(k) +
          '</span><b>' + (has ? emAvgVal(rows).toFixed(1) : '—') + '</b><small>Season Avg</small></button>';
      }).join('');
    } else {
      var gs = emTeamAllGames(s);
      var pf = 0, pa = 0;
      gs.forEach(function (g) { pf += Number(g.mineScore) || 0; pa += Number(g.oppScore) || 0; });
      var w = gs.filter(function (g) { return g.won; }).length;
      var heroStatMap = { PF: 'Team Total', PA: 'Total', DIFF: 'Spread', REC: 'Spread' };
      boxes = [['PF', gs.length ? (pf / gs.length).toFixed(1) : '—'], ['PA', gs.length ? (pa / gs.length).toFixed(1) : '—'], ['DIFF', gs.length ? emFmtSigned((pf - pa) / gs.length) : '—'], ['REC', gs.length ? w + '-' + (gs.length - w) : '—']].map(function (b) {
        var target = heroStatMap[b[0]] || 'Spread';
        var on = s.stat === target;
        return '<button type="button" class="em-hstat' + (on ? ' is-active' : '') + '" data-action="em-stat" data-v="' + esc(target) +
          '" aria-pressed="' + (on ? 'true' : 'false') + '" title="Show ' + esc(target) + ' chart"><span>' + b[0] + '</span><b>' + esc(b[1]) +
          '</b><small>Season Avg</small></button>';
      }).join('');
    }
    return '<div class="card em-head-card em-hero">' +
      '<div class="em-head-top em-hero-main">' + av +
        '<div class="em-head-info em-hero-info">' +
          '<div class="em-name-line"><h3 class="em-name">' + esc(s.name || ent.name || 'Entity') + '</h3>' +
            pinButtonHTML(s.kind, s.league, s.id, s.name || ent.name || 'Entity', s.teamAbbr || team.abbr || '') +
            (posBits.length ? '<span class="em-pos">' + esc(posBits.join(' · ')) + '</span>' : '') + '</div>' +
          '<div class="em-meta">' + meta.join(' · ') + '</div>' +
          '<div class="em-matchup">' + statusBits.join('') + '</div>' +
        '</div>' +
        '<div class="em-hero-actions">' +
          '<button class="sheet-back em-hero-back" data-action="sheet-back" aria-label="Back">‹</button>' +
          '<button class="pill em-deep-pill" data-action="em-deep">Deep Stats</button>' +
          '<button class="sheet-x em-hero-x" data-action="close-sheet" aria-label="Close">✕</button>' +
        '</div>' +
      '</div>' +
      '<div class="em-hstats">' + boxes + '</div>' +
    '</div>';
  }

  function emFiltersHTML(s, view) {
    var tf = s.tf || 'L10';
    var tfs = [['L5', 'L5'], ['L10', 'L10'], ['Season', 'Season'], ['H2H', 'H2H'], ['Venue', 'Home/Away']];
    var tfHtml = tfs.map(function (t) {
      return '<button class="pill em-pill' + (tf === t[0] ? ' active' : '') + '" data-action="em-tf" data-v="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
    var rowCount = {};
    function rowsFor(key) {
      if (rowCount[key] == null) rowCount[key] = emRawRows(s, key).length;
      return rowCount[key];
    }
    var defs = emStatDefs(s.kind, s.league).filter(function (d) { return d.primary || rowsFor(d.key) > 0; });
    var statHtml = defs.map(function (d) {
      var c = emMarketContext(s, d.key);
      var hasLine = c.mainSource !== 'avg';
      var txt = '';
      if (hasLine) {
        txt = emFmtLine(c.mainLine);
        if (d.key === 'Spread' && c.mainLine != null && Number(c.mainLine) > 0) txt = '+' + txt;
      }
      return '<button type="button" class="pill em-stat-pill' + (s.stat === d.key ? ' active' : '') + '" data-action="em-stat" data-v="' + esc(d.key) + '" aria-pressed="' + (s.stat === d.key ? 'true' : 'false') + '">' +
        '<b>' + esc(d.label) + '</b>' + (hasLine ? '<small>' + esc(txt) + '</small>' : '') + '</button>';
    }).join('');
    return '<div class="em-filters">' +
      '<div class="em-pillrow em-tfrow">' + tfHtml + '</div>' +
      '<div class="em-viewtoggle">' +
        '<button type="button" class="em-vbtn' + (s.view !== 'all' ? ' on' : '') + '" data-action="em-view" data-v="chart" aria-pressed="' + (s.view !== 'all' ? 'true' : 'false') + '">📈 Trends &amp; Lines</button>' +
        '<button type="button" class="em-vbtn' + (s.view === 'all' ? ' on' : '') + '" data-action="em-view" data-v="all" aria-pressed="' + (s.view === 'all' ? 'true' : 'false') + '">🎯 Full Board</button>' +
      '</div>' +
      '<div class="em-pillrow em-statrow" aria-label="Stat markets">' + statHtml + '</div>' +
    '</div>';
  }

  function emPlotHTML(s, view) {
    var key = view.key, line = view.line;
    var rows = view.rows;
    if (rows.length < 2) {
      var lowMsg = rows.length
        ? 'Only 1 game matches this filter. Hit rates and bars need at least 2 games.'
        : (view.situ !== 'all' ? 'No games match this filter. Use All or another timeframe.' : 'No games match this filter.');
      return '<div class="em-empty em-lowsample"><b>' + (rows.length ? 'LOW SAMPLE · 1 GAME' : 'NO MATCHING GAMES') + '</b><span>' + esc(lowMsg) + '</span></div>';
    }
    var shown = rows, capped = false;
    if (shown.length > 20) { shown = shown.slice(0, 20); capped = true; }
    var chron = shown.slice().reverse();
    var vals = chron.map(function (r) { return r.v; });
    var signed = key === 'Spread';
    var marker = signed ? -line : line;
    var lo = Math.min.apply(null, vals.concat([0, marker]));
    var hi = Math.max.apply(null, vals.concat([0, marker]));
    if (hi === lo) hi = lo + 1;
    var pad = (hi - lo) * 0.12;
    lo -= pad; hi += pad;
    var range = hi - lo;
    function pos(v) { return ((hi - v) / range) * 100; }
    var zeroPos = pos(0), linePos = pos(marker);
    var plotWidth = chron.length <= 10 ? '100%' : Math.max(640, chron.length * 32) + 'px';
    var lineY = 18 + linePos * 1.5;
    var milestone = !signed && !!(view.rung && view.rung.milestone);
    var html = '<div class="em-plot-scroll"><div class="em-plot" style="min-width:' + plotWidth + '">' +
      '<span class="em-thresh" style="transform:translate3d(0,' + lineY.toFixed(1) + 'px,0)"><em>' +
        esc((signed ? 'SPREAD ' : (key === 'Team Total' ? 'TEAM O/U ' : 'O/U ')) + (signed ? oddsLine(line) : emFmtLine(line))) + '</em></span>' +
      '<div class="em-bcols">';
    chron.forEach(function (r) {
      var top = pos(r.v);
      var over = signed ? (r.v > marker) : (r.v > line || (milestone && r.v === line));
      var bTop = Math.min(top, zeroPos), bBot = Math.max(top, zeroPos);
      var bH = Math.max(0, bBot - bTop);
      var dt = r.date ? new Date(r.date) : null;
      var dl = dt && !isNaN(dt.getTime()) ? ((dt.getMonth() + 1) + '/' + dt.getDate()) : '';
      html += '<div class="em-bcol"><div class="em-btrack">' +
        '<span class="em-bval ' + (over ? 'over' : 'under') + '" style="top:' + Math.max(0, top - 15).toFixed(1) + '%">' + esc(emFmtLine(r.v)) + '</span>' +
        '<i class="em-bar ' + (over ? 'over' : 'under') + '" style="top:' + bTop.toFixed(1) + '%;height:' + bH.toFixed(1) + '%"></i>' +
        '</div><div class="em-bx"><b>' + esc((r.homeAway === 'away' ? '@ ' : 'vs ') + r.opp) + '</b><span>' + esc(dl) + '</span></div></div>';
    });
    html += '</div></div></div>';
    if (capped) html += '<div class="em-note">Latest 20 of ' + rows.length + ' games shown · hit rate uses all ' + rows.length + '</div>';
    return html;
  }

  function emStepValueLabel(s, view, line) {
    var key = view.key;
    if (s.kind === 'team' && key === 'Spread') return emTeamAbbrFor(s) + ' ' + oddsLine(line);
    if (key === 'Total') return 'O/U ' + emFmtLine(line);
    if (key === 'Team Total') return 'TEAM O/U ' + emFmtLine(line);
    return emFmtLine(line) + ' ' + emStatLabel(s.kind, key);
  }
  function emChartCardHTML(s, view) {
    var key = view.key, hit = view.hit, signed = key === 'Spread';
    var low = view.rows.length < 2;
    var hitLabel = low
      ? (view.rows.length === 1 ? 'LOW SAMPLE · 1 GAME' : 'NO GAMES MATCH')
      : hit.over + '/' + hit.total + ' ' + (signed ? 'COVER' : 'OVER') + ' (' + hit.pct + '%)';
    var mini = [['L5', 'L5'], ['L10', 'L10']].map(function (t) {
      return '<button class="em-mini' + (s.tf === t[0] ? ' on' : '') + '" data-action="em-tf" data-v="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
    if (s.tf === 'Venue') {
      mini += '<button class="em-mini' + (s.venue === 'home' ? ' on' : '') + '" data-action="em-venue" data-v="home">Home</button>' +
        '<button class="em-mini' + (s.venue === 'away' ? ' on' : '') + '" data-action="em-venue" data-v="away">Away</button>';
    }
    var av = view.situAvail || {};
    var situHtml = '';
    if (av.close || av.fullmin) {
      var sdefs = [['all', 'All']];
      if (av.close) sdefs.push(['close', 'Close']);
      if (av.fullmin) sdefs.push(['fullmin', 'Full Min']);
      situHtml = '<div class="em-siturow"><span class="em-situ-lab">FILTER</span>' + sdefs.map(function (t) {
        var on = view.situ === t[0];
        return '<button type="button" class="em-mini em-situ' + (on ? ' on' : '') + '" data-action="em-situ" data-v="' + t[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + t[1] + '</button>';
      }).join('') + '</div>';
    }
    var situNote = '';
    if (view.situ === 'close') {
      situNote = '<div class="em-situ-note">Close · margin ≤ ' + view.closeLimit + ' pts · ' + view.rows.length + ' of ' + view.allRows.length + ' log games</div>';
    } else if (view.situ === 'fullmin') {
      situNote = '<div class="em-situ-note">Full Min · ≥ ' + emFmtLine(view.minCutoff) + ' MIN' +
        (view.minAvg != null ? ' (80% of ' + view.minAvg.toFixed(1) + ' avg)' : '') +
        ' · ' + view.rows.length + ' of ' + view.allRows.length + ' log games</div>';
    }
    var rows = view.rows;
    var lo = rows.length ? Math.min.apply(null, rows.map(function (r) { return r.v; }).concat([view.line])) : 0;
    var hi = rows.length ? Math.max.apply(null, rows.map(function (r) { return r.v; }).concat([view.line])) : 1;
    if (hi === lo) hi = lo + 1;
    var pct = Math.max(0, Math.min(100, ((view.line - lo) / (hi - lo)) * 100));
    var expr = signed ? (signedTeamAbbr(s) + ' spread') : emStatLabel(s.kind, key);
    var avgHtml = view.rows.length
      ? '<span class="em-avg">' + (signed ? ('Avg margin: ' + emFmtSigned(hit.avg)) : ('Avg: ' + hit.avg.toFixed(1) + ' ' + esc(emStatLabel(s.kind, key)))) + '</span>'
      : '<span class="em-avg">Avg: —</span>';
    return '<div class="card em-chart-card">' +
      '<div class="em-chart-head">' +
        '<div class="em-chart-stats"><span class="em-hitbadge' + (low ? ' low' : (hit.pct >= 50 ? ' good' : '')) + '">' + esc(hitLabel) + '</span>' +
          avgHtml + emNoVigHTML(s, view) + '</div>' +
        '<div class="em-minirow">' + mini + '</div>' +
      '</div>' +
      situHtml + situNote +
      '<div class="em-hint">Tap −/+ to test ' + (signed ? 'cover' : 'Over/Under') + ' markers</div>' +
      emPlotHTML(s, view) +
      '<div class="em-steprow">' +
        '<button class="em-stepbtn" data-action="em-step" data-d="-1" aria-label="Lower line">−</button>' +
        '<div class="em-stepmid">' +
          '<div class="em-steptop"><span class="em-steplab">' + (signed ? 'TEST SPREAD MARKER' : (key === 'Team Total' ? 'TEST TEAM TOTAL' : 'TEST O/U MARKER')) + '</span>' +
          '<b class="em-stepval">' + esc(emStepValueLabel(s, view, view.line)) + '</b></div>' +
          '<input class="em-range" type="range" min="0" max="' + Math.max(0, (view.rungs ? view.rungs.length : 1) - 1) + '" step="1" value="' + (view.rungIndex || 0) + '" aria-label="Test line" aria-valuetext="' + esc(emStepValueLabel(s, view, view.line)) + '" />' +
        '</div>' +
        '<button class="em-stepbtn" data-action="em-step" data-d="1" aria-label="Raise line">+</button>' +
      '</div>' +
      '<div class="em-quick-label">1-TAP AT THIS LINE</div>' +
      emQuickOddsHTML(s, view) +
      (s.lineManual ? '<div class="em-stepfoot"><span>Testing a manual marker</span><button class="em-reset" data-action="em-step-reset">RESET TO ' + (view.ctx.mainSource === 'avg' ? 'AVG' : 'BOOK') + ' LINE</button></div>' : '') +
    '</div>';
  }
  function signedTeamAbbr(s) {
    return s.kind === 'team' ? (s.teamAbbr || (s.entity && s.entity.abbr) || 'Team') : '';
  }

  function emNoVigFair(s, view) {
    if (!window.PROPS || !PROPS.calcNoVigEdge) return null;
    var rung = view.rung || (view.rungs && view.rungs[view.rungIndex]) || null;
    if (!rung) return null;
    var books = rung.books || {};
    var side = view.side === 'under' ? 'under' : 'over';
    var other = side === 'over' ? 'under' : 'over';
    var sum = 0, n = 0;
    Object.keys(books).forEach(function (bk) {
      var b = books[bk];
      if (!b) return;
      var qS = b[side], qO = b[other];
      var selS = qS ? qS[side] : null;
      var selO = qO ? qO[other] : null;
      if (!selS || !selO) return;
      var res = PROPS.calcNoVigEdge(Number(selS.odds), Number(selO.odds), Number(selS.odds));
      if (res && isFinite(res.fairProb) && res.fairProb > 0 && res.fairProb < 1) {
        sum += res.fairProb;
        n++;
      }
    });
    if (n) return sum / n;
    /* Multi-book fallback: average each side's implied probability when no
       single book posts both sides of this rung. */
    if (!PROPS.noVigImpliedProb) return null;
    var sSum = 0, sN = 0, oSum = 0, oN = 0;
    Object.keys(books).forEach(function (bk) {
      var b = books[bk];
      if (!b) return;
      var qS = b[side], qO = b[other];
      var si = qS && qS[side] ? PROPS.noVigImpliedProb(qS[side].odds) : null;
      var oi = qO && qO[other] ? PROPS.noVigImpliedProb(qO[other].odds) : null;
      if (si != null) { sSum += si; sN++; }
      if (oi != null) { oSum += oi; oN++; }
    });
    if (!sN || !oN) return null;
    var sAvg = sSum / sN, oAvg = oSum / oN;
    if (!(sAvg + oAvg > 0)) return null;
    return sAvg / (sAvg + oAvg);
  }
  function emNoVigHTML(s, view) {
    var fair = emNoVigFair(s, view);
    if (fair == null) return '';
    return '<span class="em-novig">NO-VIG FAIR <b>' + (fair * 100).toFixed(1) + '%</b></span>';
  }
  function emLiveBooksHTML(s, view) {
    var ev = s.ev;
    if (!ev) return '<div class="card em-best em-livebooks"><div class="em-card-head"><span>LIVE BOOKS</span><span class="em-sub">NO UPCOMING EVENT</span></div><div class="em-empty">No upcoming game is published for this entity, so there are no book prices to quote.</div></div>';
    var books = [
      { id: 'novig', name: 'Novig' }, { id: 'dk', name: 'DraftKings' },
      { id: 'fd', name: 'FanDuel' }, { id: 'czr', name: 'Caesars' }
    ];
    var side = view.side || 'over';
    var rung = view.rung || (view.rungs && view.rungs[view.rungIndex]) || null;
    var offers = {}, bestBook = null, bestPrice = null;
    books.forEach(function (b) {
      var q = rung && rung.books && rung.books[b.id] ? rung.books[b.id][side] : null;
      var offer = q ? emOfferForQuote(s, q, side, view.key) : null;
      if (!offer) return;
      offers[b.id] = offer;
      if (offer.locked) return;
      if (bestPrice == null || offer.price > bestPrice) { bestPrice = offer.price; bestBook = b.id; }
    });
    var lineTxt = emSideLineLabel(s, view.key, side, view.line);
    var headSide = s.kind === 'team' && view.key === 'Spread' ? (lineTxt + ' SPREAD') :
      (view.key === 'Team Total' ? (emTeamAbbrFor(s) + ' ' + lineTxt + ' TEAM TOTAL') : (lineTxt + (view.key === 'Total' ? ' TOTAL' : '')));
    var fair = emNoVigFair(s, view);
    var fairHtml = fair == null ? '' : '<span class="em-novig">NO-VIG FAIR <b>' + (fair * 100).toFixed(1) + '%</b></span>';
    var toggle = '<div class="em-side-toggle">' +
      '<button type="button" class="em-side-btn' + (side === 'over' ? ' on' : '') + '" data-action="em-side" data-v="over" aria-pressed="' + (side === 'over' ? 'true' : 'false') + '">' + esc(emSideToggleLabel(s, view.key, 'over')) + '</button>' +
      '<button type="button" class="em-side-btn' + (side === 'under' ? ' on' : '') + '" data-action="em-side" data-v="under" aria-pressed="' + (side === 'under' ? 'true' : 'false') + '">' + esc(emSideToggleLabel(s, view.key, 'under')) + '</button>' +
    '</div>';
    var cards = books.map(function (b) {
      var offer = offers[b.id];
      var isBest = !!(offer && !offer.locked && b.id === bestBook);
      if (!offer || offer.locked) {
        var offTxt = offer && offer.locked ? 'LOCKED' : (b.id === 'czr' ? 'NO FEED' : 'NO LINE');
        return '<div class="em-livecard is-off' + (offer && offer.locked ? ' is-locked' : '') + '"><span class="em-livebook-top"><b>' + esc(b.name) + '</b></span>' +
          '<span class="em-livebook-line">' + esc(lineTxt) + '</span>' +
          '<span class="em-livebook-noprice">' + esc(offTxt) + '</span></div>';
      }
      var evPct = (fair != null && window.PROPS && PROPS.evFromFair) ? PROPS.evFromFair(fair, offer.price) : null;
      var evTxt = (evPct != null && evPct > 0 && Number(evPct.toFixed(1)) > 0) ? '+' + evPct.toFixed(1) + '% EV' : '';
      var title = b.name + (isBest ? ' ★ BEST' : '');
      return '<button type="button" class="em-livecard' + (offer.on ? ' on' : '') + (isBest ? ' is-best' : '') + '" data-action="' + offer.action + '"' + offer.attrs +
        ' aria-pressed="' + (offer.on ? 'true' : 'false') + '">' +
        '<span class="em-livebook-top"><b>' + esc(title) + '</b></span>' +
        '<span class="em-livebook-line">' + esc(emSideLineLabel(s, view.key, side, offer.line)) + '</span>' +
        '<span class="em-livebook-foot"><strong class="em-livebook-odds">' + esc(oddsLine(offer.price)) + '</strong>' +
          (evTxt ? '<span class="em-live-ev">' + esc(evTxt) + '</span>' : '') +
        '</span>' +
      '</button>';
    }).join('');
    return '<div class="card em-best em-livebooks">' +
      '<div class="em-card-head"><div><b>LIVE BOOKS · ' + esc(headSide) + '</b><span class="em-sub">Synced to slider · 1-tap adds the exact selection</span>' + fairHtml + '</div>' + toggle + '</div>' +
      '<div class="em-livegrid">' + cards + '</div>' +
      '<div class="em-note">Prices are live quotes at this rung. +EV compares a book price with the no-vig consensus fair price. NO LINE means that book does not post that alternate; nothing is invented.</div>' +
    '</div>';
  }

  function emLadderLines(s, view) {
    if (view.rungs && view.rungs.length) {
      var lines = view.rungs.map(function (r) { return r.line; });
      if (lines.length <= 11) return lines;
      var center = view.rungIndex || 0;
      var start = Math.max(0, Math.min(lines.length - 11, center - 5));
      return lines.slice(start, start + 11);
    }
    var set = {};
    function add(n) { if (n != null && isFinite(Number(n))) set[Math.round(Number(n) * 10) / 10] = 1; }
    add(view.ctx.mainLine);
    add(view.line);
    view.ctx.quotes.forEach(function (q) { add(q.line); });
    var arr = Object.keys(set).map(Number).sort(function (a, b) { return a - b; });
    if (arr.length < 4) {
      var steps = view.key === 'Spread' ? [0.5, 1, 1.5] : [1.5, 3, 4.5];
      for (var i = 0; i < steps.length && arr.length < 5; i++) {
        var up = Math.round((view.ctx.mainLine + steps[i]) * 10) / 10;
        var dn = Math.round((view.ctx.mainLine - steps[i]) * 10) / 10;
        if (view.key === 'Spread') { add(dn); add(up); }
        else { if (dn > 0.5) add(dn); add(up); }
        arr = Object.keys(set).map(Number).sort(function (a, b) { return a - b; });
      }
    }
    if (arr.length > 7) {
      arr = arr.sort(function (a, b) { return Math.abs(a - view.ctx.mainLine) - Math.abs(b - view.ctx.mainLine); }).slice(0, 7).sort(function (a, b) { return a - b; });
    }
    return arr;
  }
  function emLadderRowLabel(key, ln, isMain) {
    if (key === 'Spread') return oddsLine(ln) + (isMain ? ' MAIN' : ' Alt');
    if (key === 'Total' || key === 'Team Total') return emFmtLine(ln) + (isMain ? ' MAIN' : ' Alt');
    var txt = Math.abs(ln - Math.round(ln)) < 0.001 ? (Math.round(ln) + '+') : emFmtLine(ln);
    return txt + (isMain ? ' MAIN' : ' Alt');
  }
  function emLadderHTML(s, view) {
    var lines = emLadderLines(s, view);
    var low = view.rows.length < 2;
    var rowsHtml = lines.map(function (ln) {
      var lr = (view.rungs || []).filter(function (r) { return Math.abs(r.line - ln) < 0.01; })[0];
      var hit = emHit(view.rows, ln, view.key, !!(lr && lr.milestone));
      var isMain = Math.abs(ln - view.ctx.mainLine) < 0.01;
      var isActive = Math.abs(ln - view.line) < 0.01;
      var q = emPrimaryQuote(view.ctx.quotes, ln);
      var ov = '', un = '';
      if (s.kind === 'team' && (view.key === 'Spread' || view.key === 'Total') && isMain) {
        var pairs = emTeamMainPairs(s, view);
        pairs.forEach(function (p) { if (p.side === 'over') ov += p.html; else un += p.html; });
      } else if (q) {
        ov = emSideBtn(s, q, 'over', view.key);
        un = emSideBtn(s, q, 'under', view.key);
      }
      var barCol = hit.pct >= 60 ? 'var(--grad)' : hit.pct >= 40 ? 'var(--gold)' : '#ff5a5f';
      var hitTxt = low ? '—' : hit.over + '/' + hit.total + ' (' + hit.pct + '%)';
      var marginTxt = low ? 'Low sample' : 'Avg Margin ' + emFmtSigned(hit.margin);
      return '<div class="em-lrow' + (isMain ? ' is-main' : '') + (isActive ? ' is-active' : '') + '" role="button" tabindex="0" data-action="em-setline" data-line="' + esc(ln) + '" aria-pressed="' + (isActive ? 'true' : 'false') + '">' +
        '<div class="em-lrow-l"><div class="em-lrow-title"><b>' + esc(emLadderRowLabel(view.key, ln, isMain)) + '</b>' +
          (s.lineManual && isActive ? '<span class="em-now">TESTING</span>' : '') + '</div>' +
          '<div class="em-lbar"><i style="width:' + (low ? 0 : hit.pct) + '%;background:' + barCol + '"></i></div>' +
          '<div class="em-lmeta"><span>' + esc(hitTxt) + '</span><em>' + esc(marginTxt) + '</em></div>' +
        '</div>' +
        '<div class="em-lrow-r">' + (ov || un ? '<div class="em-oddsrow">' + ov + un + '</div>' : '<span class="em-noprice">No quote</span>') + '</div>' +
      '</div>';
    }).join('');
    var topHit = view.hit;
    var tfName = (s.tf === 'Venue' ? (s.venue === 'home' ? 'HOME' : 'AWAY') : (s.tf || 'L10'));
    var badgeTxt = low ? (tfName + ' · LOW SAMPLE') : ((view.situ === 'close' ? 'CLOSE ' : view.situ === 'fullmin' ? 'FULL MIN ' : '') + tfName + ' HIT %');
    var avgTxt = low ? 'Fewer than 2 games match this filter · hit rates hidden'
      : (topHit.over + '/' + topHit.total + ' ' + (view.key === 'Spread' ? 'COVER' : 'OVER') + ' at ' + emFmtLine(view.line) + ' · ' + emFmtSigned(topHit.margin) + ' avg margin');
    return '<div class="card em-ladder">' +
      '<div class="em-card-head"><div><b>ALTERNATE LINES LADDER</b><span class="em-sub">1-tap any Over/Under odds to build your slip</span></div>' +
        '<span class="em-hitbadge' + (low ? ' low' : '') + '">' + esc(badgeTxt) + '</span></div>' +
      '<div class="em-avgline">' + esc(avgTxt) + '</div>' +
      '<div class="em-lrows">' + rowsHtml + '</div>' +
    '</div>';
  }

  function emSparkHTML(vals, line, key) {
    if (!vals.length) return '';
    var signed = key === 'Spread';
    var marker = signed ? -line : line;
    var lo = Math.min.apply(null, vals.concat([0, marker]));
    var hi = Math.max.apply(null, vals.concat([0, marker]));
    if (hi === lo) hi = lo + 1;
    var range = hi - lo;
    function pos(v) { return ((hi - v) / range) * 100; }
    var zero = pos(0);
    return '<span class="em-spark">' + vals.map(function (v) {
      var top = pos(v), over = signed ? v > marker : v > line;
      var bTop = Math.min(top, zero), bH = Math.max(4, Math.max(top, zero) - bTop);
      return '<i class="' + (over ? 'over' : 'under') + '" style="top:' + bTop.toFixed(1) + '%;height:' + bH.toFixed(1) + '%"></i>';
    }).join('') + '</span>';
  }

  var EM_BOARD_OPEN = { main: true, combo: false, milestone: false, specials: false };
  var EM_COMBO_KEYS = { 'PRA': 1, 'P+R': 1, 'P+A': 1, 'A+R': 1, 'STL+BLK': 1 };

  function emStickyBarHTML(s) {
    if (!s || s.kind === 'matchup') return '';
    var defs = emStatDefs(s.kind, s.league).filter(function (d) { return d.primary || emRawRows(s, d.key).length > 0; });
    var hasActive = defs.some(function (d) { return d.key === s.stat; });
    if (!hasActive) defs = [{ key: s.stat, label: emStatLabel(s.kind, s.stat) }].concat(defs);
    var opts = defs.map(function (d) {
      var label = d.label || emStatLabel(s.kind, d.key);
      return '<option value="' + esc(d.key) + '"' + (d.key === s.stat ? ' selected' : '') + '>' + esc(label) + '</option>';
    }).join('');
    var nm = s.name || (s.entity && s.entity.name) || 'Entity';
    return '<div class="em-stickybar" id="emStickyBar" aria-hidden="true">' +
      '<button class="em-sb-back" type="button" data-action="sheet-back" aria-label="Back">←</button>' +
      '<div class="em-sb-title"><b>' + esc(nm) + '</b><span class="em-sb-dot" aria-hidden="true">•</span>' +
        '<label class="em-sb-statwrap"><span class="em-sr-only">Active stat</span>' +
          '<select class="em-sb-stat" id="emStickyStat" aria-label="Active stat">' + opts + '</select></label></div>' +
    '</div>';
  }
  function syncEmStickyBar() {
    var s = state.sheet;
    if (!s || s.type !== 'entity-market' || s.kind === 'matchup') return;
    var bodyEl = sheetEl.querySelector('.sheet-body');
    var bar = bodyEl && bodyEl.querySelector('#emStickyBar');
    if (!bodyEl || !bar) return;
    var hero = bodyEl.querySelector('.em-hstats') || bodyEl.querySelector('.em-head-card');
    var show = false;
    if (hero) {
      var br = bodyEl.getBoundingClientRect();
      var hr = hero.getBoundingClientRect();
      show = hr.bottom <= br.top + 2;
    }
    bar.classList.toggle('show', show);
    bar.setAttribute('aria-hidden', show ? 'false' : 'true');
  }
  function queueEmStickySync() {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncEmStickyBar);
    else setTimeout(syncEmStickyBar, 0);
  }
  function emBoardIsCombo(key) { return !!EM_COMBO_KEYS[key]; }
  function emBoardRowHTML(s, opts) {
    var key = opts.key, line = opts.line;
    var raw = emRawRows(s, key);
    var l10 = raw.slice(0, 10);
    var hit = emHit(l10, line, key, !!opts.milestone);
    var lineTxt = opts.lineText != null ? opts.lineText : emFmtLine(line);
    var sparkVals = l10.slice().reverse().map(function (r) { return r.v; });
    return '<tr role="button" tabindex="0" data-action="em-open-stat" data-stat="' + esc(key) + '">' +
      '<td class="em-td-m"><b>' + esc(opts.label) + '</b><span>' + hit.pct + '% L10</span></td>' +
      '<td class="em-td-l"><b>' + esc(lineTxt) + '</b><span>P:' + hit.avg.toFixed(1) + '</span></td>' +
      '<td class="em-td-s">' + emSparkHTML(sparkVals, line, key) + '</td>' +
      '<td class="em-td-o">' + (opts.over || '<span class="em-noprice">—</span>') + '</td>' +
      '<td class="em-td-u">' + (opts.under || '<span class="em-noprice">—</span>') + '</td>' +
      '<td class="em-td-t">' + (opts.noTrend ? '<span class="em-noprice">—</span>' :
        '<button type="button" class="em-trends-btn" data-action="em-open-stat" data-stat="' + esc(key) + '">📈 Trends</button>') + '</td>' +
    '</tr>';
  }
  function emBoardDefRow(s, d) {
    var raw = emRawRows(s, d.key);
    if (!raw.length) return '';
    var ctx = emMarketContext(s, d.key);
    var line = ctx.mainLine;
    var ov = '', un = '';
    if (s.kind === 'team' && (d.key === 'Spread' || d.key === 'Total')) {
      var view = { line: line, ctx: ctx, key: d.key };
      var pairs = emTeamMainPairs(s, view);
      pairs.forEach(function (p) { if (p.side === 'over') ov += p.html; else un += p.html; });
    } else {
      var q = emPrimaryQuote(ctx.quotes, line);
      if (q) {
        ov = emSideBtn(s, q, 'over', d.key);
        un = emSideBtn(s, q, 'under', d.key);
      }
    }
    var lineTxt = (ctx.mainSource === 'avg' ? '~' : '') + (d.key === 'Spread' ? ((Number(line) > 0 ? '+' : '') + emFmtLine(line)) : emFmtLine(line));
    return emBoardRowHTML(s, { key: d.key, label: d.label, line: line, lineText: lineTxt, over: ov, under: un });
  }
  function emBoardMilestoneRows(s) {
    var defs = emStatDefs(s.kind, s.league);
    var seen = {}, items = [];
    defs.forEach(function (d) {
      if (!emRawRows(s, d.key).length) return;
      emQuotesFor(s, d.key).forEach(function (q) {
        if (!q.milestone || !q.over) return;
        var ln = Number(q.line);
        if (!isFinite(ln)) return;
        var k = d.key + '|' + ln;
        if (seen[k]) return;
        seen[k] = 1;
        items.push({ key: d.key, label: d.label, line: ln, quote: q });
      });
    });
    items.sort(function (a, b) { return a.line - b.line; });
    return items.map(function (it) {
      return emBoardRowHTML(s, {
        key: it.key,
        label: it.label + ' ' + emFmtLine(it.line) + '+',
        line: it.line,
        lineText: emFmtLine(it.line) + '+',
        milestone: true,
        over: emSideBtn(s, it.quote, 'over', it.key),
        under: ''
      });
    });
  }
  function emBoardSpecialRows(s) {
    var ev = s.ev;
    if (!ev) return [];
    var out = [];
    var tname = (s.entity && s.entity.team && (s.entity.team.full || s.entity.team.name)) || s.name || '';
    function addGroup(book, g) {
      if (!g || !g.selections || !g.selections.length) return;
      var cat = String(g.category || '').toLowerCase();
      if (!(cat === 'specials' || g.format === 'single')) return;
      var title = g.entityName || g.title || g.name || '';
      var groupOwned = String(g.entityId || '') === String(s.id) ||
        (s.kind === 'player' ? namesMatch(title, s.name) : namesMatch(title, tname, true));
      /* Some books publish one specials group (e.g. "1+ Threes") with a
         selection for every player. Keep only the selections that belong to
         this entity unless the group itself is already entity-specific. */
      var sels = groupOwned ? g.selections.slice() : g.selections.filter(function (sel) {
        var sl = sel.label || sel.text || sel.name || '';
        if (sel.entityType === 'athlete' && sel.entityId && String(sel.entityId) === String(s.id)) return true;
        if (s.kind === 'player') return namesMatch(sl, s.name);
        return namesMatch(sl, tname, true);
      });
      if (!sels.length) return;
      sels.forEach(function (sel) {
        var price = Number(sel.odds);
        if (!isFinite(price) || price === 0) return;
        var sideLabel = sel.label || sel.text || sel.name || 'Selection';
        var btn = book === 'dk'
          ? emDkOddsBtn(ev, g, sel, sideLabel, 'DK')
          : emXOddsBtn(ev, book, g, sel, sideLabel, EM_BOOK_TAG[book] || String(book).toUpperCase());
        if (!btn) return;
        out.push('<tr>' +
          '<td class="em-td-m"><b>' + esc((g.type || g.title || g.name || 'Special') + ' · ' + sideLabel) + '</b><span>SPECIAL</span></td>' +
          '<td class="em-td-l"><b>—</b><span>—</span></td>' +
          '<td class="em-td-s"><span class="em-noprice">—</span></td>' +
          '<td class="em-td-o">' + btn + '</td>' +
          '<td class="em-td-u"><span class="em-noprice">—</span></td>' +
          '<td class="em-td-t"><span class="em-noprice">—</span></td>' +
        '</tr>');
      });
    }
    (state.slipHub.markets[ev.id] || []).forEach(function (g) { addGroup('dk', g); });
    EM_EXTRA_BOOKS.forEach(function (book) {
      (state.slipHub.xmarkets[xKey(book, ev.id)] || []).forEach(function (g) { addGroup(book, g); });
    });
    return out;
  }

  function emAllMarketsHTML(s) {
    var defs = emStatDefs(s.kind, s.league).filter(function (d) { return d.primary || emRawRows(s, d.key).length > 0; });
    var mainRows = [], comboRows = [];
    defs.forEach(function (d) {
      var row = emBoardDefRow(s, d);
      if (!row) return;
      if (emBoardIsCombo(d.key)) comboRows.push(row); else mainRows.push(row);
    });
    var sections = [
      { id: 'main', title: 'Main Lines', rows: mainRows, empty: 'No main line markets posted for this entity yet.' },
      { id: 'combo', title: 'Combo Props', rows: comboRows, empty: 'No combo prop markets posted for this entity yet.' },
      { id: 'milestone', title: 'Alternate Milestones', rows: emBoardMilestoneRows(s), empty: 'No alternate milestone markets posted for this entity yet.' },
      { id: 'specials', title: 'Specials', rows: emBoardSpecialRows(s), empty: 'No special markets posted for this entity yet.' }
    ];
    var hub = state.slipHub, ev = s.ev;
    var loading = false;
    if (ev) {
      var dkMeta = hub.marketMeta[ev.id];
      loading = !!hub.loading[ev.id] || !dkMeta && !hub.errors[ev.id];
    }
    var secHtml = sections.map(function (sec) {
      var open = sec.id === 'main' ? EM_BOARD_OPEN.main !== false : !!EM_BOARD_OPEN[sec.id];
      var body = sec.rows.length
        ? '<div class="em-tablewrap"><table class="em-table"><thead><tr><th>MARKET</th><th>LINE</th><th>L10 TREND</th><th>OVER</th><th>UNDER</th><th>CHART</th></tr></thead><tbody>' + sec.rows.join('') + '</tbody></table></div>'
        : '<div class="em-board-empty">' + esc(sec.empty) + '</div>';
      return '<section class="em-acc' + (open ? ' open' : '') + '">' +
        '<button type="button" class="em-acc-head" data-action="em-acc-toggle" data-sec="' + sec.id + '" aria-expanded="' + (open ? 'true' : 'false') + '" aria-controls="emAcc' + sec.id + '">' +
          '<span class="em-acc-title">' + esc(sec.title) + '</span>' +
          '<span class="em-acc-count">' + sec.rows.length + (sec.rows.length === 1 ? ' item' : ' items') + '</span>' +
          '<span class="em-acc-caret" aria-hidden="true">' + (open ? '▾' : '▸') + '</span>' +
        '</button>' +
        '<div class="em-acc-body" id="emAcc' + sec.id + '"' + (open ? '' : ' hidden') + '>' + body + '</div>' +
      '</section>';
    }).join('');
    return '<div class="card em-allcard">' +
      '<div class="em-allhead"><div><b>ALL MARKETS TERMINAL</b><span>' + esc(s.name || 'Entity') + ' · L10 Hit Rates &amp; Projections</span></div>' +
        '<em class="em-sync' + (loading ? ' wait' : '') + '">' + (loading ? 'SYNCING' : 'SYNCED LIVE') + '</em></div>' +
      '<div class="em-acc-list">' + secHtml + '</div>' +
      '<div class="em-note">Tap any section to open or close it. Tap 📈 Trends to jump straight into that stat’s chart. Prices come from live feeds; missing lines are omitted.</div>' +
    '</div>';
  }

  function emBodyHTML(s) {
    if (s.kind === 'matchup') return emMatchupBodyHTML(s);
    var view = emView(s);
    s.smart = emBuildSmart(s);
    var body = '<div class="em-wrap">' + emHeaderHTML(s) + emFiltersHTML(s, view) + emSmartHTML(s);
    if (s.view === 'all') {
      body += emAllMarketsHTML(s);
    } else {
      body += emChartCardHTML(s, view) + emLiveBooksHTML(s, view) + emLadderHTML(s, view);
    }
    body += '<div class="em-footnote">Logs and hit rates are computed from the real game log on this device; odds are the live quoted prices from the app feeds. If a book or line is not in the feed, it is left out.</div></div>';
    return body;
  }

  function emSheetHTML(bodyHtml) {
    return '<div class="sheet-grab"></div><div class="sheet-body">' + bodyHtml + '</div>';
  }
  function emStateBodyHTML(s, inner) {
    return '<div class="em-wrap">' + emHeaderHTML(s) + inner + '</div>';
  }
  function renderEntityMarketSheet(keepScroll) {
    var s = state.sheet;
    if (!s || s.type !== 'entity-market') return;
    var bodyEl = sheetEl.querySelector('.sheet-body');
    var y = keepScroll && bodyEl ? bodyEl.scrollTop : 0;
    if (s.loading) {
      openSheet(emSheetHTML(emStateBodyHTML(s, skeletonHTML('entity'))));
      return;
    }
    if (s.error) {
      openSheet(emSheetHTML(emStateBodyHTML(s,
        recoveryCard({ kind: 'entity', error: s.error, action: 'em-retry', kicker: 'LIVE MARKET HUB' }))));
      return;
    }
    if (s.kind !== 'matchup') s.ev = emEnsureEvent(s);
    var bodyHtml = (s.kind === 'matchup' ? '' : emStickyBarHTML(s)) + emBodyHTML(s);
    /* Heal the hub in place so threshold steps and live price ticks keep
       scroll, nodes and the animated chart marker instead of rebuilding the
       whole sheet through openSheet(). */
    if (bodyEl && bodyEl.querySelector('.em-wrap')) {
      if (bodyEl.__emSig !== bodyHtml) {
        morphHtml(bodyEl, bodyHtml);
        bodyEl.__emSig = bodyHtml;
      }
      /* morphHtml keeps a focused input's live value, so sync a focused line
         slider when the chosen rung changes by a button or reset. */
      var emRange = bodyEl.querySelector('.em-range');
      if (emRange) {
        var emWant = emRange.getAttribute('value');
        if (emWant != null && emRange.value !== emWant) emRange.value = emWant;
      }
      if (bodyEl.__emStat !== s.stat) {
        bodyEl.__emStat = s.stat;
        var statRail = bodyEl.querySelector('.em-statrow');
        var activePill = statRail && statRail.querySelector('.em-stat-pill.active');
        if (statRail && activePill) {
          var railW = statRail.clientWidth;
          var pl = activePill.offsetLeft;
          var pr = pl + activePill.offsetWidth;
          if (pl < statRail.scrollLeft || pr > statRail.scrollLeft + railW) {
            statRail.scrollLeft = Math.max(0, pl - Math.max(0, (railW - activePill.offsetWidth) / 2));
          }
        }
      }
      if (keepScroll && y) bodyEl.scrollTop = y;
      queueEmStickySync();
      return;
    }
    openSheet(emSheetHTML(bodyHtml));
    var nb = sheetEl.querySelector('.sheet-body');
    if (nb) {
      nb.__emSig = bodyHtml;
      if (y) nb.scrollTop = y;
    }
    queueEmStickySync();
  }

  /* ----------------------------------------------------------- PLAYER SHEET */
  function openPlayer(id, league, name) {
    league = league || (state.sheet && state.sheet.league) || (state.stats && state.stats.league) || 'nba';
    if (league === 'ufc') { openUfc('fighter', id, '', name); return; }
    if (!id) { toast('No athlete id for this player'); return; }
    state.sheet = { type: 'player', id: id, league: league, name: name, tab: 'season' };
    openSheet(shell(esc(name || 'Player'), leagueLogo(league, 'chip') + esc(lgOf(league).name) + ' · loading…',
      skeletonHTML('sheet'), pinButtonHTML('player', league, id, name || 'Player', '')));
    DK.API.player(league, id).then(function (data) {
      if (!state.sheet || state.sheet.type !== 'player' || state.sheet.id !== id) return;
      state.sheet.data = data;
      if (data && data.displayName && (!name || /^Player\s/.test(String(name)))) state.sheet.name = data.displayName;
      renderPlayerSheet();
    }).catch(function (err) {
      if (!state.sheet || state.sheet.type !== 'player') return;
      openSheet(shell(esc(name || 'Player'), 'Stats',
        '<div class="banner">Could not load stats: ' + esc(err.message) + '</div>'));
    });
  }

  /* Averages for the last n games, computed from the game log. Made-attempted
     pairs average both sides; percentages and counts average their value. */
  function parseCell(v) {
    if (v == null) return null;
    var str = String(v);
    var m = str.match(/^(\d+)-(\d+)$/);
    if (m) return { made: Number(m[1]), att: Number(m[2]), pair: true };
    var n = Number(str.replace(/[^0-9.+-]/g, ''));
    return isFinite(n) ? { val: n } : null;
  }

  function avgRows(labels, games, n) {
    var slice = (games || []).slice(0, n);
    if (!slice.length) return [];
    return labels.map(function (label, i) {
      var pairs = 0, made = 0, att = 0, sum = 0, cnt = 0;
      slice.forEach(function (g) {
        var p = parseCell((g.stats || [])[i]);
        if (!p) return;
        if (p.pair) { pairs++; made += p.made; att += p.att; }
        else { sum += p.val; cnt++; }
      });
      var out;
      if (pairs) out = att ? (made / pairs).toFixed(1) + '/' + (att / pairs).toFixed(1) : '—';
      else if (cnt) out = (sum / cnt).toFixed(1);
      else out = '—';
      return { label: label, abbr: label, value: out };
    });
  }

  function playerGameBox(gm, league) {
    var won = /^W/i.test(gm.result || '');
    var tone = gm.result ? (won ? 'var(--green)' : 'var(--red)') : 'var(--cyan)';
    return '<div class="gbox" role="button" tabindex="0" data-action="open-game" data-game="' + esc(gm.eventId) +
        '" data-league="' + esc(league) + '" data-gtab="stats"' +
        ' data-name="' + esc(gm.opponent ? 'vs ' + gm.opponent : '') + '">' +
      '<span class="gbox-top"><span class="gbox-tag" style="color:' + tone + '">' + esc(gm.result || '—') + '</span></span>' +
      '<span class="gbox-opp">' + (gm.opponent ? 'vs ' + esc(gm.opponent) : '—') + '</span>' +
      '<span class="gbox-score">' + esc(gm.score || '') + '</span>' +
      '<span class="gbox-date">' + esc(gm.date ? new Date(gm.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '') + '</span>' +
    '</div>';
  }

  /* ------------------------------------------------- PLAYER GAME-BY-GAME TABLE
     Averages hide the shape of a run. This renders every game as a row against
     every column the feed publishes, scrolls sideways when there are more
     columns than fit, and keeps the game column pinned so the row is still
     identifiable while it slides. */

  function pcolValue(raw) {
    var p = parseCell(raw);
    if (!p) return null;
    return p;
  }

  function pcolAvg(vals) {
    var pairs = 0, made = 0, att = 0, sum = 0, cnt = 0;
    vals.forEach(function (raw) {
      var p = pcolValue(raw);
      if (!p) return;
      if (p.pair) { pairs++; made += p.made; att += p.att; }
      else { sum += p.val; cnt++; }
    });
    if (pairs) return (made / pairs).toFixed(1) + '-' + (att / pairs).toFixed(1);
    if (cnt) return (sum / cnt).toFixed(1);
    return '—';
  }

  /* Column labels for a game row, preferring the log's own labels. */
  function playerColumns(d) {
    var sample = (d.games && d.games[0] && d.games[0].stats) || [];
    var logLabels = (d.gameLabels && d.gameLabels.length) ? d.gameLabels : null;
    var seasonLabels = d.labels || [];
    var off = logLabels ? 0 : Math.max(0, seasonLabels.length - sample.length);
    var use = logLabels || seasonLabels;
    var cols = [];
    for (var i = 0; i < sample.length; i++) {
      cols.push({ idx: i, label: String(use[i + off] || ('#' + (i + 1))).toUpperCase() });
    }
    return cols;
  }

  function playerGameTable(d, games, n, league) {
    var rows = games.slice(0, n);
    if (!rows.length) return '<div class="empty">No game log published for this athlete yet.</div>';
    var cols = playerColumns(d);
    if (!cols.length) return '<div class="empty">No stat columns published for these games.</div>';
    var lg = league || d.league || '';

    var head = '<tr><th class="g-col">GAME</th>' + cols.map(function (c) {
      return '<th>' + esc(c.label) + '</th>';
    }).join('') + '</tr>';

    var body = rows.map(function (gm) {
      var won = /^W/i.test(gm.result || '');
      var tone = gm.result ? (won ? 'var(--mint)' : 'var(--red)') : 'var(--muted)';
      var date = gm.date ? new Date(gm.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
      var act = gm.eventId
        ? ' data-action="open-game" data-game="' + esc(gm.eventId) + '" data-league="' + esc(lg) + '" data-gtab="stats"'
        : '';
      return '<tr' + act + (gm.eventId ? ' role="button" tabindex="0"' : '') + '>' +
        '<td class="g-col">' +
          '<span class="g-opp">' + esc(gm.opponent ? 'vs ' + gm.opponent : '—') + '</span>' +
          '<span class="g-res" style="color:' + tone + '">' + esc(gm.result || '') +
            (gm.score ? ' · ' + esc(gm.score) : '') + (date ? ' · ' + esc(date) : '') + '</span>' +
        '</td>' +
        cols.map(function (c) {
          return '<td>' + esc((gm.stats || [])[c.idx] == null ? '—' : (gm.stats || [])[c.idx]) + '</td>';
        }).join('') +
      '</tr>';
    }).join('');

    var foot = '<tr><td class="g-col">AVERAGE</td>' + cols.map(function (c) {
      var vals = rows.map(function (gm) { return (gm.stats || [])[c.idx]; });
      return '<td>' + esc(pcolAvg(vals)) + '</td>';
    }).join('') + '</tr>';

    return '<div class="gtable-wrap">' +
        '<table class="gtable">' +
          '<thead>' + head + '</thead>' +
          '<tbody>' + body + '</tbody>' +
          '<tfoot>' + foot + '</tfoot>' +
        '</table>' +
      '</div>' +
      '<div class="gtable-hint">SWIPE FOR MORE STATS · TAP A ROW FOR THE BOX SCORE</div>';
  }

  /* A sliding chart of the most meaningful column, one bar per game. */
  function playerSlidingChart(d, games, n) {
    var rows = games.slice(0, n);
    var cols = playerColumns(d);
    if (!rows.length || !cols.length) return '';

    var pick = null;
    for (var k = 0; k < STAT_PRIORITY.length && !pick; k++) {
      for (var c = 0; c < cols.length; c++) {
        if (cols[c].label === STAT_PRIORITY[k]) { pick = cols[c]; break; }
      }
    }
    if (!pick) pick = cols[0];

    var vals = rows.map(function (gm) { return Number((gm.stats || [])[pick.idx]); });
    if (!vals.some(function (v) { return isFinite(v); })) return '';

    var max = 0;
    vals.forEach(function (v) { if (isFinite(v) && v > max) max = v; });
    if (max <= 0) max = 1;
    var sum = 0, cnt = 0;
    vals.forEach(function (v) { if (isFinite(v)) { sum += v; cnt++; } });
    var avg = cnt ? sum / cnt : 0;

    return '<div class="gchart-head"><span class="t">' + esc(pick.label) + ' BY GAME</span>' +
        '<span class="s">AVG ' + avg.toFixed(1) + '</span></div>' +
      '<div class="gchart">' + rows.slice().reverse().map(function (gm) {
        var v = Number((gm.stats || [])[pick.idx]);
        var ok = isFinite(v);
        var h = ok ? Math.max(6, Math.round((v / max) * 64)) : 0;
        return '<div class="gc">' +
          '<b>' + (ok ? v : '—') + '</b>' +
          '<i class="' + (ok && v >= avg ? 'on' : '') + '" style="height:' + h + 'px"></i>' +
          '<em>' + esc(gm.opponent || '') + '</em>' +
        '</div>';
      }).join('') + '</div>';
  }

  var PLAYER_TABS = [['season', 'SEASON'], ['last5', 'LAST 5'], ['last10', 'LAST 10'], ['log', 'GAME LOG']];

  function renderPlayerSheet() {
    var s = state.sheet;
    var d = s.data;
    var seasons = (d.seasons || []).filter(function (x) { return x.stats && x.stats.length; });
    var current = seasons.length ? seasons[seasons.length - 1] : null;
    var labels = d.labels || [];
    var games = d.games || [];
    var tab = s.tab || 'season';
    var body = '';

    body += '<div class="team-tabs">' + PLAYER_TABS.map(function (x) {
      return '<button class="' + (tab === x[0] ? 'on' : '') + '" data-action="player-tab" data-v="' + x[0] + '">' + x[1] + '</button>';
    }).join('') + '</div>';

    if (tab === 'season') {
      if (current) {
        body += '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">' +
          esc(current.season || 'Season') + ' AVERAGES</h3>' +
          '<span class="badge b-cyan">' + leagueLogo(s.league, 'chip') + esc(lgOf(s.league).name) + '</span></div>' +
          '<div class="box-grid tight">' + current.stats.slice(0, 10).map(function (v, i) {
            return '<div class="sbox"><span class="sbox-k">' + esc(labels[i] || '') + '</span>' +
              '<span class="sbox-v">' + esc(v) + '</span>' +
              '<span class="sbox-l">' + esc(labels[i] || '') + '</span></div>';
          }).join('') + '</div>';
      } else {
        body += '<div class="empty">No season averages published for this athlete.</div>';
      }

      if (seasons.length > 1) {
        body += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">BY SEASON</h3>' +
          '<span class="badge b-gold">' + seasons.length + '</span></div>' +
          '<div class="box-grid tight">' + seasons.slice().reverse().map(function (sn) {
            var top = (sn.stats || []).slice(0, 3);
            return '<div class="sbox"><span class="sbox-k">' + esc(sn.season || '') + '</span>' +
              '<span class="sbox-v">' + esc(top[0] || '—') + '</span>' +
              '<span class="sbox-l">' + esc(labels.slice(0, 3).join(' · ')) + '</span></div>';
          }).join('') + '</div>';
      }

      if (games.length) {
        body += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">SPLITS</h3>' +
          '<span class="badge b-cyan">RECENT</span></div>' +
          '<div class="wrap" style="display:flex;gap:8px">' +
            '<button class="btn" style="flex:1" data-action="player-tab" data-v="last5">LAST 5</button>' +
            '<button class="btn primary" style="flex:1" data-action="player-tab" data-v="last10">LAST 10</button>' +
          '</div>';
      }
    } else if (tab === 'last5' || tab === 'last10') {
      var n = tab === 'last5' ? 5 : 10;
      var slice = games.slice(0, n);
      if (!slice.length) {
        body += '<div class="empty">No game log published for this athlete yet.</div>';
      } else {
        body += '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">LAST ' + slice.length + ' · EVERY STAT</h3>' +
          '<span class="badge b-cyan">' + slice.length + ' GAMES</span></div>' +
          (d.gameSeason ? '<div class="wrap"><p class="muted" style="font-size:10px;margin:0 0 8px">' +
            esc(d.gameSeason) + ' · most recent first</p></div>' : '') +
          playerSlidingChart(d, games, n) +
          playerGameTable(d, games, n, s.league) +
          '<div class="wrap" style="margin-top:12px"><button class="btn wide" data-action="player-tab" data-v="' + (n === 5 ? 'last10' : 'last5') + '">' +
            (n === 5 ? 'SEE LAST 10' : 'SEE LAST 5') + '</button></div>';
      }
    } else {
      if (!games.length) {
        body += '<div class="empty">No game log published for this athlete yet.</div>';
      } else {
        body += '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">GAME LOG</h3>' +
          '<span class="badge b-gold">' + games.length + '</span></div>' +
          '<div class="box-grid tight">' + games.map(function (gm) { return playerGameBox(gm, s.league); }).join('') + '</div>' +
          '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">STATS BY GAME</h3></div>' +
          games.map(function (gm) {
            var stats = gm.stats || [];
            var top = stats.slice(0, 6);
            /* The game log carries its own column labels, which are the right
               ones for these rows. Only fall back to the season-average labels
               (aligned from the right) when the feed sent none. */
            var rowLabels = (d.gameLabels && d.gameLabels.length) ? d.gameLabels : null;
            var off = rowLabels ? 0 : Math.max(0, labels.length - stats.length);
            var useLabels = rowLabels || labels;
            return '<div class="sec-head" style="padding:0 14px;margin-top:10px"><h3 class="sec-title" style="font-size:12px">' +
              esc(gm.opponent || '—') + ' · ' + esc(gm.result || '') + '</h3></div>' +
              '<div class="box-grid tight">' + top.map(function (v, i) {
                return '<div class="sbox"><span class="sbox-k">' + esc(useLabels[i + off] || '') + '</span>' +
                  '<span class="sbox-v">' + esc(v) + '</span></div>';
              }).join('') + '</div>';
          }).join('');
      }
    }

    var teamId = current && current.teamId ? String(current.teamId) : (d.teamId ? String(d.teamId) : '');
    var teamName = teamId ? teamNameFor(s.league, teamId) : '';
    body += '<div class="wrap" style="margin-top:14px;display:flex;gap:8px">' +
      '<button class="btn primary" style="flex:1" data-action="open-player-props" data-id="' + esc(s.id) +
        '" data-name="' + esc(s.name) + '" data-team="' + esc(teamName || '') + '" data-team-id="' + esc(teamId) + '">GRADED PROPS</button>' +
      (teamId ? '<button class="btn" style="flex:1" data-action="open-team" data-id="' + esc(teamId) +
        '" data-league="' + esc(s.league) + '" data-name="' + esc(teamName) + '">TEAM PAGE</button>' : '') +
    '</div>' +
    '<div class="wrap" style="margin-top:8px"><button class="btn wide" data-action="open-league" data-league="' +
      esc(s.league) + '">LEAGUE BOARD</button></div>' +
    '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">Season averages, last 5 / last 10 splits and the game log come from the live athlete feed.</p></div>';

    var sub = leagueLogo(s.league, 'chip') + esc(lgOf(s.league).name);
    if (teamId && teamName) sub += ' · ' + linkTeam(teamId, teamName, s.league);
    /* Player Live Market stats use NBA box-score fields. Other sports keep
       the player sheet without a CTA that would open an empty hub. */
    var playerCta = s.league === 'nba'
      ? '<button class="btn primary em-cta" data-action="open-entity-market" data-kind="player" data-id="' + esc(s.id) +
        '" data-league="' + esc(s.league) + '" data-name="' + esc(s.name) + '">View Live Market</button>'
      : '';
    openSheet(shell(esc(s.name), sub, body, pinButtonHTML('player', s.league, s.id, s.name || (d && d.displayName) || 'Player', '') + playerCta));
  }

  /* The tile tag names the state of the game in the sport's own words:
     "2ND" while a hockey game runs, "FNL · OT" after overtime, "DRAW" for a
     soccer tie. The date line then carries the number a bettor needs next. */
  function finalSuffix(status) {
    var d = String((status && status.detail) || '') + ' ' + String((status && status.short) || '');
    if (/\/\s*so\b|shootout/i.test(d)) return ' · SO';
    if (/\/\s*ot\b|overtime/i.test(d)) return ' · OT';
    return '';
  }
  function tileTag(ev) {
    var st = ev.status || {};
    if (st.state === 'live') {
      var d = String(st.detail || '');
      var m = d.match(/^(\d+)(st|nd|rd|th)/i);
      if (m) return m[1] + m[2].toUpperCase();
      if (/half|intermission/i.test(d)) return 'HALF';
      if (/ot|overtime/i.test(d)) return 'OT';
      return 'LIVE';
    }
    if (st.state === 'final') {
      if (ev.league === 'soccer' && ev.away.score != null && ev.home.score != null &&
          Number(ev.away.score) === Number(ev.home.score)) return 'DRAW';
      return 'FNL' + finalSuffix(st);
    }
    return 'NEXT';
  }
  function tileDateLine(ev) {
    var st = ev.status || {};
    if (st.state === 'up') {
      var bits = [];
      if (ev.odds && ev.odds.total != null) bits.push('O/U ' + ev.odds.total);
      bits.push(DK.clockLabel(st));
      return bits.join(' · ');
    }
    if (st.state === 'final') return String(st.detail || 'FINAL').replace(/^final/i, 'FINAL').replace(/\//g, ' / ');
    return DK.clockLabel(st);
  }

  /* Table place for a soccer club, taken from the standings the app already
     holds. It is read once per minute, not once per tile. */
  var rankCache = { league: null, at: 0, map: null };
  function leagueRankMap(league) {
    if (rankCache.league === league && Date.now() - rankCache.at < 60000) return rankCache.map;
    var groups = DK.store.standings[league];
    if (!groups) return null;
    var map = {}, n = 0;
    groups.forEach(function (g) {
      rankedRows(g).forEach(function (r) {
        n += 1;
        if (r.team && r.team.id) map[String(r.team.id)] = n;
      });
    });
    rankCache = { league: league, at: Date.now(), map: map };
    return map;
  }

  function boardGameBox(ev, league) {
    var live = ev.status.state === 'live';
    var final = ev.status.state === 'final';
    var tag = tileTag(ev);
    var tone = tag === 'DRAW' ? 'var(--violet)' : live ? 'var(--red)' : final ? 'var(--muted)' : 'var(--gold)';
    var rankLine = '';
    if (league === 'soccer') {
      var ranks = leagueRankMap(league);
      var ra = ranks && ev.away.id ? ranks[String(ev.away.id)] : null;
      var rh = ranks && ev.home.id ? ranks[String(ev.home.id)] : null;
      if (ra || rh) {
        rankLine = '<span class="gbox-rank">' +
          (ra ? '#' + ra : '—') + ' · ' + (rh ? '#' + rh : '—') + ' table</span>';
      }
    }
    /* Both teams get their mark AND their abbreviation: a logo that fails to
       load used to leave the tile looking like it only had one team on it. */
    var awayMark = '<span class="gbox-team">' +
      logoImg(ev.away.logo, 'gbox-logo', ev.away.abbr) +
      '<i>' + esc(ev.away.abbr) + '</i></span>';
    var homeMark = '<span class="gbox-team">' +
      logoImg(ev.home.logo, 'gbox-logo', ev.home.abbr) +
      '<i>' + esc(ev.home.abbr) + '</i></span>';
    /* The tile wears both teams' colours: away on the left, home on the right,
       the same way a division box wears the colour of its team. */
    var tintAway = matchupTint(ev.away);
    var tintHome = matchupTint(ev.home);
    return '<div class="gbox" role="button" tabindex="0" data-action="open-game" data-game="' + esc(ev.id) +
        '" data-league="' + esc(league) + '" data-gtab="stats"' +
        ' style="--tca:' + tintAway + ';--tch:' + tintHome + '"' +
        ' data-name="' + esc(ev.away.abbr + ' at ' + ev.home.abbr) + '">' +
      '<span class="gbox-top">' +
        '<span class="gbox-logos">' + awayMark + homeMark + '</span>' +
        '<span class="gbox-tag" style="color:' + tone + '">' + esc(tag) + '</span></span>' +
      '<span class="gbox-opp">' + esc(ev.away.abbr) + ' @ ' +
        esc(ev.home.abbr) + '</span>' +
      '<span class="gbox-score">' + (ev.status.state === 'up'
        ? oddsLine(ev.odds ? ev.odds.awaySpread : null)
        : ((ev.away.score == null ? '' : ev.away.score) + '-' + (ev.home.score == null ? '' : ev.home.score))) + '</span>' +
      '<span class="gbox-date">' + esc(tileDateLine(ev)) + '</span>' +
      rankLine +
    '</div>';
  }

  /* ------------------------------------------------- COMBAT SPORTS SHARED */
  var boxingPhotoCache = {};
  var boxingPhotoAsked = {};
  var boxingMetaCache = null;
  var ufcPhotoCache = {};
  var ufcPhotoAsked = {};

  function boxingInitials(name) {
    var p = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!p.length) return '?';
    if (p.length === 1) return p[0].slice(0, 2).toUpperCase();
    return (p[0][0] + p[p.length - 1][0]).toUpperCase();
  }

  function fxAvatar(name, photo, cls) {
    var extra = cls ? ' ' + cls : '';
    return '<span class="fx-ava' + extra + '">' +
      '<span class="fx-ava-ini" aria-hidden="true">' + esc(boxingInitials(name)) + '</span>' +
      (photo ? '<img src="' + esc(photo) + '" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />' : '') +
    '</span>';
  }

  function fxStamp(value) {
    if (!value) return '';
    var s = String(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      var p = s.split('-');
      var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
      if (isNaN(d.getTime())) return s;
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    }
    var d2 = new Date(value);
    if (isNaN(d2.getTime())) return s;
    return d2.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function fxTime(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }

  function boxingDate(value) {
    if (!value) return '';
    var s = String(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      var p = s.split('-');
      var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
      if (isNaN(d.getTime())) return s;
      return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    }
    return ufcDate(value);
  }

  function ufcDate(value) {
    if (!value) return 'Date TBA';
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function fxResChip(result) {
    var r = String(result || '').toUpperCase();
    var cls = r === 'W' ? 'w' : (r === 'L' ? 'l' : 'd');
    return '<span class="fx-res-chip ' + cls + '">' + esc(r || '—') + '</span>';
  }

  function fxSheetHTML(inner, s, backAction) {
    return '<div class="sheet-grab"></div>' +
      '<button class="sheet-x gh-x" data-action="close-sheet" aria-label="Close">✕</button>' +
      (s && s.previous && backAction ? '<button class="fx-back" data-action="' + backAction + '">← BACK</button>' : '') +
      '<div class="sheet-body">' + inner + '</div>';
  }

  function paintCombatSheet(html, keepScroll) {
    var bodyEl = sheetEl.querySelector('.sheet-body');
    var top = bodyEl ? bodyEl.scrollTop : 0;
    var same = keepScroll && sheetEl.__sig === html;
    if (!same) {
      sheetEl.__sig = html;
      if (sheetEl.children.length) morphHtml(sheetEl, html);
      else sheetEl.innerHTML = html;
    }
    sheetTransitionHistory(state.sheet);
    state.sheetActive = state.sheet;
    sheetRoot.classList.add('open');
    sheetRoot.setAttribute('aria-hidden', 'false');
    sheetRoot.setAttribute('data-sheet', state.sheet ? state.sheet.type : '');
    if (!same) {
      var nb = sheetEl.querySelector('.sheet-body');
      if (nb) nb.scrollTop = keepScroll ? top : 0;
    }
  }

  function fxHead(o) {
    var parts = [];
    if (o.kicker) parts.push('<div class="gh-k">' + o.kicker + '</div>');
    if (o.title) parts.push('<h2 class="gh-title">' + o.title + '</h2>');
    if (o.badge) parts.push('<div class="gh-state"><span class="gh-badge' + (o.live ? ' is-live' : '') + '">' + (o.live ? '<i></i>' : '') + o.badge + '</span></div>');
    if (o.faces) parts.push('<div class="fx-faceoff">' + o.faces + '</div>');
    if (o.line) parts.push('<div class="gh-line">' + o.line + '</div>');
    if (o.meta && o.meta.filter(Boolean).length) parts.push('<div class="gh-meta">' + o.meta.filter(Boolean).join('<span class="gh-dot">·</span>') + '</div>');
    if (o.note) parts.push('<div class="gh-note">' + o.note + '</div>');
    return '<div class="game-head' + (o.back ? ' fx-with-back' : '') + '">' + parts.join('') + '</div>';
  }

  function fxTabRow(tabs, active, action) {
    return '<div class="gnav" role="tablist">' + tabs.map(function (t) {
      return '<button role="tab" class="' + (active === t[0] ? 'on' : '') + '" data-action="' + action + '" data-v="' + t[0] + '">' + t[1] + '</button>';
    }).join('') + '</div>';
  }

  function fxSec(label) {
    return '<div class="fx-sec"><span>' + label + '</span></div>';
  }

  function fxError(text, action) {
    return '<div class="empty">' + esc(text) + (action ? '<br><button class="btn sm" data-action="' + action + '">TRY AGAIN</button>' : '') + '</div>';
  }

  function fxFacts(pairs) {
    var rows = (pairs || []).filter(function (p) { return p && p[1] != null && p[1] !== '' && p[1] !== '—'; }).map(function (p) {
      return '<div class="fx-fact"><em>' + esc(p[0]) + '</em><b>' + esc(String(p[1])) + '</b></div>';
    }).join('');
    return rows ? '<div class="fx-facts">' + rows + '</div>' : '';
  }

  function fxTapeRow(label, a, b) {
    if ((a == null || a === '') && (b == null || b === '')) return '';
    return '<div class="fx-tape-row"><span class="fx-tape-a">' + esc(a == null || a === '' ? '—' : String(a)) + '</span>' +
      '<span class="fx-tape-k">' + esc(label) + '</span>' +
      '<span class="fx-tape-b">' + esc(b == null || b === '' ? '—' : String(b)) + '</span></div>';
  }

  function fxTapeCard(rows) {
    var html = (rows || []).filter(Boolean).join('');
    return html ? '<div class="fx-card"><div class="fx-card-head"><span class="fx-card-k">TALE OF THE TAPE</span></div><div class="fx-tape">' + html + '</div></div>' : '';
  }

  function fxCardHead(label, value) {
    return '<div class="fx-card-head"><span class="fx-card-k">' + esc(label) + '</span>' +
      (value ? '<span class="fx-card-v">' + esc(value) + '</span>' : '') + '</div>';
  }

  /* ------------------------------------------------------------ BOXING HUB */
  function boxingLogo() {
    return '<span class="lg-logo is-mono lg-xs" style="background:#ffc53d">BOX</span>';
  }

  function boxingKicker(text) {
    return boxingLogo() + '<span>' + esc(text) + '</span>';
  }

  function boxingSourceNote() {
    return '<div class="fx-credit">Boxing data from <a href="https://boxerbook.com" target="_blank" rel="noopener">Boxerbook</a> · fighter photos from Wikipedia.</div>';
  }

  function boxingCachedNote(data, what) {
    if (!data || !data.stale) return '';
    var when = [fxStamp(data.stale_at), fxTime(data.stale_at)].filter(Boolean).join(', ');
    return '<div class="fx-note is-warn"><b>CACHED ' + esc(what) + ':</b> Boxerbook is rate-limiting right now. Showing the last saved copy' +
      (when ? ' from ' + esc(when) : '') + '. Try again shortly for fresh data.</div>';
  }

  function fxBroadcastText(list) {
    var out = [];
    (list || []).forEach(function (x) {
      var name = x && x.platform ? String(x.platform).trim() : '';
      if (name && out.indexOf(name) === -1) out.push(name);
    });
    return out.slice(0, 5).join(', ');
  }

  function boxingVenueBits(f) {
    var ev = f.event || {};
    var venue = f.venue || ev.venue || '';
    var city = f.city || ev.city || '';
    var country = f.country || ev.country || '';
    var label = [venue, city && city !== venue ? city : ''].filter(Boolean).join(', ');
    var cityLabel = [city, country && country !== city ? country : ''].filter(Boolean).join(', ');
    var id = f.event_id || ev.id || '';
    return { venue: venue, city: cityLabel, label: label || (id ? 'Boxerbook card #' + id : '') };
  }

  function boxingMeta() {
    if (boxingMetaCache) return Promise.resolve(boxingMetaCache);
    return DK.API.boxingDivisions().then(function (d) {
      boxingMetaCache = { divisions: d.divisions || [], publishers: d.publishers || [] };
      return boxingMetaCache;
    });
  }

  function boxingPhotoFor(name) {
    var p = boxingPhotoCache[name];
    return (p && p.url) || '';
  }

  function loadBoxingPhotos(names) {
    var want = [];
    (names || []).forEach(function (n) {
      n = String(n || '').trim();
      if (!n || /^TBA$/i.test(n) || boxingPhotoCache[n] || boxingPhotoAsked[n]) return;
      if (want.indexOf(n) === -1) want.push(n);
    });
    want = want.slice(0, 40);
    if (!want.length) return;
    want.forEach(function (n) { boxingPhotoAsked[n] = true; });
    var s = state.sheet;
    DK.API.boxingPhotos(want).then(function (d) {
      Object.keys(d.photos || {}).forEach(function (n) { boxingPhotoCache[n] = d.photos[n]; });
    }).catch(function () {
      want.forEach(function (n) { delete boxingPhotoAsked[n]; });
    }).then(function () {
      if (state.sheet === s && s && s.type === 'boxing') renderBoxing(true);
    });
  }

  function boxingRecText(f) {
    var rec = f && f.record;
    if (!rec) return '';
    if (typeof rec === 'string') return rec;
    if (typeof rec === 'object') {
      if (rec.w == null) return rec.text || '';
      return rec.w + '-' + rec.l + '-' + rec.d;
    }
    return '';
  }

  function boxingRecLine(f) {
    var rec = f && f.record;
    var text = boxingRecText(f);
    if (rec && typeof rec === 'object' && rec.ko != null) text += ' · ' + rec.ko + ' KO';
    return text;
  }

  function boxingDivName(code) {
    if (!code) return '';
    if (boxingMetaCache) {
      var hit = (boxingMetaCache.divisions || []).filter(function (d) { return d.id === code; })[0];
      if (hit) return hit.name;
    }
    return String(code).toUpperCase();
  }

  function boxingMainBout(ev) {
    var bs = (ev && ev.bouts) || [];
    var main = bs.filter(function (b) { return b.main_event; })[0];
    if (main) return main;
    var titled = bs.filter(function (b) { return b.title_text; });
    if (titled.length) return titled.slice().sort(function (a, b) { return (b.scheduled_rounds || 0) - (a.scheduled_rounds || 0); })[0];
    return bs.slice().sort(function (a, b) { return (b.scheduled_rounds || 0) - (a.scheduled_rounds || 0); })[0] || null;
  }

  function boxingCardBouts(ev) {
    return ((ev && ev.bouts) || []).slice().sort(function (a, b) {
      if (!!b.main_event !== !!a.main_event) return b.main_event ? 1 : -1;
      if (!!b.title_text !== !!a.title_text) return b.title_text ? 1 : -1;
      return (b.scheduled_rounds || 0) - (a.scheduled_rounds || 0);
    });
  }

  function openBoxing(pageName, id, event, extra) {
    extra = extra || {};
    var previous = state.sheet && state.sheet.type === 'boxing' ? state.sheet : null;
    if (pageName === 'hub') previous = null;
    var page = {
      type: 'boxing', page: pageName, id: id || '', name: extra.name || '',
      previous: previous, event: event || null, loading: true, error: null, data: null,
      htab: 'rankings', pub: extra.pub || 'boxerbook', ftab: 'history', rtab: 'matchup',
      resultsLimit: 12, divisionName: extra.divisionName || extra.name || ''
    };
    state.sheet = page;
    if (pageName === 'event') { page.loading = false; renderBoxing(false); }
    else loadBoxing(page);
  }

  function loadBoxing(page, offset) {
    page.loading = true;
    page.error = null;
    if (state.sheet === page) renderBoxing(true);
    var request;
    if (page.page === 'hub') {
      request = Promise.all([
        boxingMeta().then(function (d) { return { data: d }; }, function (e) { return { error: e.message }; }),
        DK.API.boxingSchedule().then(function (d) { return { data: d }; }, function (e) { return { error: e.message }; }),
        DK.API.boxingResults(14).then(function (d) { return { data: d }; }, function (e) { return { error: e.message }; })
      ]).then(function (r) {
        if (r[0].error) throw new Error(r[0].error);
        return { meta: r[0].data, schedule: r[1], results: r[2] };
      });
    } else if (page.page === 'division') {
      request = DK.API.boxingRankings(page.id, page.pub || 'boxerbook');
    } else if (page.page === 'fighter') {
      request = DK.API.boxingFighter(page.id, offset || 0, page.name);
    } else if (page.page === 'fight') {
      request = DK.API.boxingFight(page.id);
    } else return;
    request.then(function (data) {
      if (state.sheet === page) { page.data = data; page.loading = false; page.error = null; renderBoxing(true); }
    }).catch(function (err) {
      if (state.sheet === page) { page.error = err.message || 'Feed unavailable'; page.loading = false; renderBoxing(true); }
    });
  }

  function renderBoxing(keepScroll) {
    var s = state.sheet;
    if (!s || s.type !== 'boxing') return;
    var back = s.previous ? 'boxing-back' : '';
    var inner;
    if (s.loading && !s.data) {
      if (s.page === 'division') {
        inner = fxHead({ back: !!back, kicker: boxingKicker('BOXING · WEIGHT CLASS'), title: esc(String(s.divisionName || s.name || 'WEIGHT CLASS').toUpperCase()), meta: ['Loading rankings…'] }) +
          '<div class="empty">Loading rankings…</div>';
      } else if (s.page === 'fighter' && s.name) {
        inner = fxHead({ back: !!back, kicker: boxingKicker('BOXING · FIGHTER'), title: esc(String(s.name).toUpperCase()), meta: ['Loading fighter file…'] }) +
          '<div class="empty">Loading fighter file…</div>';
      } else if (s.page === 'fight') {
        inner = fxHead({ back: !!back, kicker: boxingKicker('BOXING · BOUT'), title: 'BOUT', meta: ['Loading bout file…'] }) +
          '<div class="empty">Loading bout file…</div>';
      } else {
        inner = fxHead({ back: !!back, kicker: boxingKicker('BOXING'), title: 'BOXING', meta: ['Loading…'] }) +
          '<div class="empty">Loading boxing data…</div>';
      }
      paintCombatSheet(fxSheetHTML(inner, s, back), !!keepScroll);
      s.__painted = true;
      return;
    }
    if (s.error && !s.data) {
      inner = fxHead({ back: !!back, kicker: boxingKicker('BOXING'), title: 'BOXING' }) + fxError('Could not load boxing data: ' + s.error, 'boxing-retry');
      paintCombatSheet(fxSheetHTML(inner, s, back), false);
      s.__painted = true;
      return;
    }
    if (s.page === 'hub') inner = boxingHubHTML(s);
    else if (s.page === 'division') inner = boxingDivisionHTML(s);
    else if (s.page === 'event') inner = boxingEventHTML(s);
    else if (s.page === 'fighter') inner = boxingFighterHTML(s);
    else inner = boxingFightHTML(s);
    paintCombatSheet(fxSheetHTML(inner, s, back), !!keepScroll);
    s.__painted = true;
    boxingSchedulePhotos(s);
  }

  function boxingSchedulePhotos(s) {
    if (!s || s.type !== 'boxing') return;
    var names = [];
    function add(n) {
      n = String(n || '').trim();
      if (n && !/^TBA$/i.test(n) && names.indexOf(n) === -1) names.push(n);
    }
    if (s.page === 'hub' && s.data) {
      if (s.htab === 'schedule' && s.data.schedule && s.data.schedule.data) {
        (s.data.schedule.data.events || []).forEach(function (ev) {
          var m = boxingMainBout(ev);
          if (m) { add(m.a && m.a.name); add(m.b && m.b.name); }
        });
      } else if (s.htab === 'results' && s.data.results && s.data.results.data) {
        (s.data.results.data.bouts || []).slice(0, s.resultsLimit || 12).forEach(function (b) {
          add(b.a && b.a.name); add(b.b && b.b.name);
        });
      }
    } else if (s.page === 'division' && s.data && s.data.items) {
      s.data.items.forEach(function (x) { add(x.name); });
    } else if (s.page === 'event' && s.event) {
      (s.event.bouts || []).forEach(function (b) { add(b.a && b.a.name); add(b.b && b.b.name); });
    } else if (s.page === 'fighter' && s.data && s.data.fighter) {
      var f = s.data.fighter;
      add(f.name);
      if (f.next_fight && f.next_fight.opponent) add(f.next_fight.opponent.name);
      ((s.data.history && s.data.history.bouts) || []).slice(0, 8).forEach(function (b) { add(b.opponent && b.opponent.name); });
    } else if (s.page === 'fight' && s.data) {
      add(s.data.a && s.data.a.name);
      add(s.data.b && s.data.b.name);
    }
    if (names.length) loadBoxingPhotos(names);
  }

  function boxingHubHTML(s) {
    var meta = s.data.meta || { divisions: [], publishers: [] };
    var schedule = s.data.schedule || {};
    var results = s.data.results || {};
    var divs = meta.divisions || [];
    var scData = schedule.data;
    var resData = results.data;
    var tab = s.htab || 'rankings';
    var badge = 'RANKINGS · SCHEDULE · RESULTS';
    if (scData && scData.as_of) badge = (scData.stale ? 'CACHED · ' : 'UPDATED ') + esc(String(fxStamp(scData.as_of)).toUpperCase());
    var metaBits = [
      esc(divs.length + ' weight classes'),
      scData ? esc((scData.events || []).length + ' cards · next 30 days') : '',
      resData ? esc((resData.bouts || []).length + ' recent bouts') : ''
    ];
    var head = fxHead({
      back: !!s.previous,
      kicker: boxingKicker('BOXING'),
      title: 'BOXING',
      badge: badge,
      meta: metaBits,
      note: 'Weight-class rankings, upcoming fight cards and recent results. Open a class for the champion and top contenders, or a card for every bout.'
    });
    var tabs = fxTabRow([['rankings', 'RANKINGS'], ['schedule', 'SCHEDULE'], ['results', 'RESULTS']], tab, 'boxing-tab');
    var body = '';
    if (tab === 'rankings') body = boxingHubRankings(divs);
    else if (tab === 'schedule') body = boxingHubSchedule(schedule, s);
    else body = boxingHubResults(results, s);
    return head + tabs + '<div class="gtab-body">' + body + '</div>';
  }

  function boxingHubRankings(divs) {
    var men = (divs || []).filter(function (d) { return d.sex !== 'female'; });
    var women = (divs || []).filter(function (d) { return d.sex === 'female'; });
    function grid(list, label) {
      if (!list.length) return '';
      return fxSec(label) + '<div class="fx-div-grid">' + list.map(function (d) {
        return '<button class="fx-div" data-action="boxing-division" data-id="' + esc(d.id) + '" data-name="' + esc(d.name) + '">' +
          '<span class="fx-div-top"><b>' + esc(d.name) + '</b><i class="fx-div-limit">' + esc(d.limit || '') + '</i></span>' +
          '<span class="fx-div-sub">' + (d.sex === 'female' ? "Women's division" : "Men's division") + '</span>' +
          '<span class="fx-div-foot"><span>Champion & rankings</span><em>▸</em></span>' +
        '</button>';
      }).join('') + '</div>';
    }
    return '<div class="fx-note">Choose a weight class for the top contenders and the WBC, WBA, IBF, WBO, Ring and TBRB lists. Every list carries its publisher date.</div>' +
      grid(men, "MEN'S WEIGHT CLASSES") + grid(women, "WOMEN'S WEIGHT CLASSES") + boxingSourceNote();
  }

  function boxingHubSchedule(schedule, s) {
    if (!schedule.data) {
      return schedule.error ? fxError('Schedule unavailable: ' + schedule.error, 'boxing-retry') : '<div class="empty">Loading schedule…</div>';
    }
    var data = schedule.data;
    var events = data.events || [];
    if (!events.length) return '<div class="empty">No upcoming boxing cards listed for the next 30 days.</div>';
    var html = boxingCachedNote(data, 'SCHEDULE') + '<div class="fx-note">Upcoming cards from ' + esc(boxingDate(data.from)) + ' to ' + esc(boxingDate(data.to)) +
      '. Main event, venue and broadcaster are shown for each card; open it for the full bout order.</div>';
    html += '<div class="fx-event-list">' + events.map(function (ev, i) {
      var main = boxingMainBout(ev);
      var a = (main && main.a) || {};
      var b = (main && main.b) || {};
      var metaBits = [];
      if (ev.city) metaBits.push(ev.city + (ev.country ? ', ' + ev.country : ''));
      else if (ev.country) metaBits.push(ev.country);
      if (ev.promoter) metaBits.push(ev.promoter);
      if (ev.broadcasts && ev.broadcasts.length) metaBits.push(fxBroadcastText(ev.broadcasts));
      if (main && main.title_text) metaBits.push(main.title_text);
      return '<button class="fx-event" data-action="boxing-event" data-index="' + i + '">' +
        '<span class="fx-event-top"><span><b class="fx-event-name">' + esc(ev.venue || ev.city || 'Boxing card') + '</b>' +
          '<span class="fx-event-date">' + esc(fxStamp(ev.date) + (ev.start_utc ? ' · ' + fxTime(ev.start_utc) : '')) + '</span></span>' +
          '<span class="fx-event-tag">' + esc((ev.bouts || []).length + ' bouts') + '</span></span>' +
        (main ? '<span class="fx-vs-row">' +
          '<span class="fx-vs-side">' + fxAvatar(a.name, boxingPhotoFor(a.name), 'sm') + '<span><b>' + esc(a.name || 'TBA') + '</b><i>' + esc(a.record || 'Record TBA') + '</i></span></span>' +
          '<em class="fx-vs-tag">VS</em>' +
          '<span class="fx-vs-side right">' + fxAvatar(b.name, boxingPhotoFor(b.name), 'sm') + '<span><b>' + esc(b.name || 'TBA') + '</b><i>' + esc(b.record || 'Record TBA') + '</i></span></span>' +
        '</span>' : '') +
        '<span class="fx-event-meta">' + metaBits.map(function (x) { return '<span>' + esc(x) + '</span>'; }).join('') + '</span>' +
        '<span class="fx-event-go"><span>' + esc(main && main.division && main.division !== 'other' ? boxingDivName(main.division) : 'Fight card') + '</span><span>VIEW CARD ▸</span></span>' +
      '</button>';
    }).join('') + '</div>' + boxingSourceNote();
    return html;
  }

  function fxBoxerLine(p, right) {
    p = p || {};
    return '<span class="fx-fighter-line' + (right ? ' right' : '') + '">' + fxAvatar(p.name, boxingPhotoFor(p.name), 'xs') + '<b>' + esc(p.name || 'TBA') + '</b></span>';
  }

  function boxingResultRowHTML(b) {
    var a = b.a || {};
    var bSide = b.b || {};
    var winA = b.winner === 'a';
    var winB = b.winner === 'b';
    var method = [b.method, b.round ? 'R' + b.round : ''].filter(Boolean).join(' ');
    var tag = b.winner === 'draw' ? 'DRAW' : b.winner === 'nc' ? 'NO CONTEST' : (method || 'RESULT');
    var meta = [b.division && b.division !== 'other' ? boxingDivName(b.division) : '', b.title_text || ''].filter(Boolean);
    return '<button class="fx-res" data-action="boxing-fight" data-id="' + esc(b.id) + '">' +
      '<span class="fx-res-top"><span class="fx-res-date">' + esc(fxStamp(b.date)) + '</span><span class="fx-res-method">' + esc(tag) + '</span></span>' +
      '<span class="fx-res-fight">' +
        '<span class="fx-res-fighter' + (winA ? ' win' : '') + '">' + fxBoxerLine(a) + '</span>' +
        '<span class="fx-res-vs">' + (winA || winB ? 'DEF.' : 'VS') + '</span>' +
        '<span class="fx-res-fighter right' + (winB ? ' win' : '') + '">' + fxBoxerLine(bSide, true) + '</span>' +
      '</span>' +
      (meta.length ? '<span class="fx-res-meta">' + esc(meta.join(' · ')) + '</span>' : '') +
    '</button>';
  }

  function boxingHubResults(results, s) {
    if (!results.data) {
      return results.error ? fxError('Results unavailable: ' + results.error, 'boxing-retry') : '<div class="empty">Loading recent results…</div>';
    }
    var data = results.data;
    var bouts = data.bouts || [];
    if (!bouts.length) return '<div class="empty">No completed boxing bouts in the last 14 days.</div>';
    var limit = s.resultsLimit || 12;
    var shown = bouts.slice(0, limit);
    var html = boxingCachedNote(data, 'RESULTS') + '<div class="fx-note">Completed bouts from ' + esc(boxingDate(data.from)) + ' to ' + esc(boxingDate(data.to)) +
      ' · newest first. Tap any bout for its result, event and sources.</div>';
    html += '<div class="fx-result-list">' + shown.map(boxingResultRowHTML).join('') + '</div>';
    if (bouts.length > shown.length) {
      html += '<div class="wrap fx-more"><button class="btn wide" data-action="boxing-more-results">SHOW ' + Math.min(12, bouts.length - shown.length) + ' MORE RESULTS</button></div>';
    }
    return html + boxingSourceNote();
  }

  function boxingChampCard(f, silver) {
    return '<button class="fx-champ' + (silver ? ' is-silver' : '') + '" data-action="boxing-fighter" data-id="' + esc(f.id || '') + '" data-name="' + esc(f.name || '') + '">' +
      fxAvatar(f.name, boxingPhotoFor(f.name), 'xl') +
      '<span class="fx-champ-main"><em>' + (silver ? 'SILVER CHAMPION' : 'CHAMPION') + '</em>' +
      '<b>' + esc(f.name || 'Vacant') + '</b>' +
      (f.record ? '<span class="fx-champ-meta">' + esc(f.record) + '</span>' : '') +
      '</span><span class="fx-champ-go">▸</span></button>';
  }

  function boxingDivisionHTML(s) {
    var d = s.data;
    var cls = null;
    if (boxingMetaCache) cls = (boxingMetaCache.divisions || []).filter(function (x) { return x.id === s.id; })[0] || null;
    var name = (d && d.division && d.division.name) || s.divisionName || s.name || 'Weight class';
    var isWomen = d && d.division && d.division.sex === 'female';
    if (isWomen && !/^women/i.test(name)) name = "Women's " + name;
    var pub = s.pub || (d && d.publisher) || 'boxerbook';
    var pubObj = null;
    if (boxingMetaCache) pubObj = (boxingMetaCache.publishers || []).filter(function (p) { return p.id === pub; })[0] || null;
    var pubLabel = (d && d.publisherLabel) || (pubObj && pubObj.label) || pub;
    var pubs = (boxingMetaCache && boxingMetaCache.publishers) || [];
    var head = fxHead({
      back: !!s.previous,
      kicker: boxingKicker('BOXING · WEIGHT CLASS'),
      title: esc(String(name).toUpperCase()),
      badge: d && d.list_date ? esc(((d.stale ? 'CACHED · ' : '') + fxStamp(d.list_date)).toUpperCase()) : (d && d.stale ? 'CACHED' : 'RANKINGS'),
      meta: [
        esc((cls && cls.limit) || (d && d.division && d.division.limit_lbs ? d.division.limit_lbs + ' lb' : '')),
        d && d.items ? esc(d.items.length + ' listed') : '',
        esc(pubLabel)
      ]
    });
    var pills = '<div class="gpills">' + pubs.filter(function (p) { return !p.womenOnly || isWomen; }).map(function (p) {
      return '<button class="' + (pub === p.id ? 'on' : '') + '" data-action="boxing-publisher" data-v="' + esc(p.id) + '">' + esc(p.name) + '</button>';
    }).join('') + '</div>';
    if (s.error) return head + pills + fxError('Could not load rankings: ' + s.error, 'boxing-retry');
    if (s.loading) return head + pills + '<div class="empty">Loading ' + esc(pubLabel) + ' rankings…</div>';
    var items = (d && d.items) || [];
    if (!items.length) return head + pills + '<div class="empty">No ranking entries listed for this class yet.</div>';
    var champs = items.filter(function (x) { return x.position === 0; });
    var body = boxingCachedNote(d, 'RANKINGS') + '<div class="fx-note"><b>' + esc(pubLabel) + '</b> · list date ' + esc(fxStamp(d.list_date) || 'not listed') +
      (d.division && d.division.limit_lbs ? ' · ' + esc(d.division.limit_lbs + ' lb limit') : '') +
      (champs.length ? '. Champion is listed first; numbered rows are the contenders.' : (pub === 'boxerbook' ? '. Ranked by Boxerbook rating; numbered rows are the top contenders.' : '. Numbered rows are the ranked contenders.')) + '</div>';
    if (d.title_changes && d.title_changes.length) {
      var changes = d.title_changes.map(function (c) {
        var who = c.champion && c.champion.name ? c.champion.name : (c.champion || '');
        return [who, c.title || '', c.how || '', c.date || ''].filter(Boolean).join(' · ');
      }).filter(Boolean).join(' ; ');
      if (changes) body += '<div class="fx-note is-warn"><b>Title change since this list:</b> ' + esc(changes) + '</div>';
    }
    if (champs.length) {
      body += champs.map(function (f) { return boxingChampCard(f, f.champion_flag === 'silver'); }).join('');
    }
    var ranked = items.filter(function (x) { return x.position > 0; });
    if (ranked.length) {
      body += '<div class="fx-rank-list">' + ranked.map(function (f) {
        return '<button class="fx-rank' + (f.position <= 3 ? ' top' : '') + '" data-action="boxing-fighter" data-id="' + esc(f.id || '') + '" data-name="' + esc(f.name || '') + '">' +
          '<span class="fx-rank-no">#' + esc(f.position) + '</span>' +
          fxAvatar(f.name, boxingPhotoFor(f.name), 'md') +
          '<span class="fx-rank-main"><b class="fx-rank-nm">' + esc(f.name || 'Name TBA') + '</b>' +
            '<span class="fx-rank-meta">' + esc(f.record || 'Record not listed') + (f.champion_flag && f.champion_flag !== 'champion' ? ' · ' + f.champion_flag : '') + '</span></span>' +
          '<span class="fx-rank-side"><span class="fx-move same">VIEW ▸</span></span>' +
        '</button>';
      }).join('') + '</div>';
    }
    var credit = 'Rankings: <a href="' + esc(d.url || 'https://boxerbook.com/rankings') + '" target="_blank" rel="noopener">' + esc(pubLabel) + ' via Boxerbook</a>' +
      (d.attribution && d.attribution.source ? ' · data from ' + esc(d.attribution.source) : '') + ' · photos from Wikipedia.';
    return head + pills + '<div class="gtab-body">' + body + '<div class="fx-credit">' + credit + '</div></div>';
  }

  function boxingEventHTML(s) {
    var ev = s.event;
    if (!ev) return fxHead({ back: !!s.previous, kicker: boxingKicker('BOXING · FIGHT CARD'), title: 'FIGHT CARD' }) + fxError('Event not found.', 'boxing-hub');
    var main = boxingMainBout(ev);
    var a = (main && main.a) || {};
    var b = (main && main.b) || {};
    var title = ev.venue || ev.city || 'BOXING CARD';
    var faces = main ? '<button class="fx-face a" data-action="boxing-fighter" data-id="' + esc(a.id || '') + '" data-name="' + esc(a.name || '') + '">' +
        fxAvatar(a.name, boxingPhotoFor(a.name), 'lg') + '<b class="fx-face-nm">' + esc(a.name || 'TBA') + '</b>' +
        (a.record ? '<span class="fx-face-rec">' + esc(a.record) + '</span>' : '') + '</button>' +
      '<em class="fx-vs">VS</em>' +
      '<button class="fx-face b" data-action="boxing-fighter" data-id="' + esc(b.id || '') + '" data-name="' + esc(b.name || '') + '">' +
        fxAvatar(b.name, boxingPhotoFor(b.name), 'lg') + '<b class="fx-face-nm">' + esc(b.name || 'TBA') + '</b>' +
        (b.record ? '<span class="fx-face-rec">' + esc(b.record) + '</span>' : '') + '</button>' : '';
    var lineBits = [];
    if (main && main.title_text) lineBits.push(main.title_text);
    else if (main && main.division && main.division !== 'other') lineBits.push(boxingDivName(main.division));
    if (main && main.scheduled_rounds) lineBits.push(main.scheduled_rounds + ' rounds');
    var metaBits = [];
    if (ev.city || ev.country) metaBits.push(esc([ev.city, ev.country].filter(Boolean).join(', ')));
    if (ev.promoter) metaBits.push(esc(ev.promoter));
    if (ev.broadcasts && ev.broadcasts.length) metaBits.push(esc(fxBroadcastText(ev.broadcasts)));
    metaBits.push(esc((ev.bouts || []).length + ' bouts'));
    var head = fxHead({
      back: !!s.previous,
      kicker: boxingKicker('BOXING · FIGHT CARD'),
      title: esc(String(title).toUpperCase()),
      badge: esc((fxStamp(ev.date) + (ev.start_utc ? ' · ' + fxTime(ev.start_utc) : '')).toUpperCase()),
      faces: faces,
      line: esc(lineBits.join(' · ')),
      meta: metaBits
    });
    var bouts = boxingCardBouts(ev);
    if (!bouts.length) return head + '<div class="empty">No fights listed on this card yet.</div>';
    var list = bouts.map(function (bout) {
      var fa = bout.a || {};
      var fb = bout.b || {};
      var fmeta = [];
      if (bout.division && bout.division !== 'other') fmeta.push(boxingDivName(bout.division));
      if (bout.scheduled_rounds) fmeta.push(bout.scheduled_rounds + ' rounds');
      if (bout.start_utc) fmeta.push(fxTime(bout.start_utc));
      if (bout.title_text) fmeta.push(bout.title_text);
      var topLabel = bout.main_event ? 'MAIN EVENT' : (bout.title_text ? 'TITLE BOUT' : (bout.division && bout.division !== 'other' ? boxingDivName(bout.division) : 'BOUT'));
      var forecast = '';
      if (bout.forecast && bout.forecast.p_a != null) {
        var pa = Math.round(Number(bout.forecast.p_a) * 100);
        var pb = 100 - pa;
        forecast = '<span class="fx-bout-forecast"><i>Boxerbook model</i><b>' + esc(String(fa.name || 'A').split(' ').slice(-1)[0]) + ' ' + pa + '%</b>' +
          '<b>' + esc(String(fb.name || 'B').split(' ').slice(-1)[0]) + ' ' + pb + '%</b></span>';
      }
      return '<button class="fx-bout" data-action="boxing-fight" data-id="' + esc(bout.id) + '">' +
        '<span class="fx-bout-top"><span class="fx-bout-div">' + esc(topLabel) + '</span>' +
          (bout.title_text ? '<span class="fx-bout-tag">TITLE</span>' : '') + '</span>' +
        '<span class="fx-vs-row">' +
          '<span class="fx-vs-side">' + fxAvatar(fa.name, boxingPhotoFor(fa.name), 'sm') + '<span><b>' + esc(fa.name || 'TBA') + '</b><i>' + esc(fa.record || 'Record TBA') + '</i></span></span>' +
          '<em class="fx-vs-tag">VS</em>' +
          '<span class="fx-vs-side right">' + fxAvatar(fb.name, boxingPhotoFor(fb.name), 'sm') + '<span><b>' + esc(fb.name || 'TBA') + '</b><i>' + esc(fb.record || 'Record TBA') + '</i></span></span>' +
        '</span>' + forecast +
        (fmeta.length ? '<span class="fx-bout-meta">' + esc(fmeta.join(' · ')) + '</span>' : '') +
      '</button>';
    }).join('');
    return head + fxSec('FIGHT CARD') + '<div class="fx-bout-list">' + list + '</div>' + boxingSourceNote();
  }

  function boxingHistRow(b) {
    var opp = b.opponent && typeof b.opponent === 'object' ? b.opponent : { name: b.opponent || 'Opponent' };
    var meta = [fxStamp(b.date), [b.method, b.round ? 'R' + b.round : ''].filter(Boolean).join(' '), b.title_text || ''].filter(Boolean).join(' · ');
    var inner = fxResChip(b.result) +
      fxAvatar(opp.name, boxingPhotoFor(opp.name), 'sm') +
      '<span class="fx-hist-main"><b class="fx-hist-nm">vs ' + esc(opp.name || 'Opponent') + '</b><span class="fx-hist-meta">' + esc(meta) + '</span></span>';
    if (b.id) {
      return '<button class="fx-hist" data-action="boxing-fight" data-id="' + esc(b.id) + '">' + inner + '<span class="fx-hist-go">▸</span></button>';
    }
    return '<div class="fx-hist">' + inner + '</div>';
  }

  function boxingFightResultCard(f, winner) {
    var isPost = !!f.winner || /complete|final/i.test(String(f.status || ''));
    if (isPost) {
      var res = '';
      if (winner) res = winner.name + ' won';
      else if (f.winner === 'draw') res = 'Draw';
      else if (f.winner === 'nc') res = 'No contest';
      else res = f.status || 'Result not listed';
      var vbPost = boxingVenueBits(f);
      return '<div class="fx-card">' + fxCardHead('RESULT', f.confirmation || '') +
        fxFacts([
          ['Winner', res],
          ['Method', f.method || ''],
          ['Round', f.round ? 'Round ' + f.round : ''],
          ['Time', f.time || ''],
          ['Division', f.division && f.division !== 'other' ? boxingDivName(f.division) : ''],
          ['Title', f.title_text || ''],
          ['Event', f.event || f.venue || f.city ? vbPost.label : '']
        ]) + '</div>';
    }
    var vbPre = boxingVenueBits(f);
    return '<div class="fx-card">' + fxCardHead('BOUT INFO', /live|in.?progress/i.test(String(f.status || '')) ? 'LIVE' : 'SCHEDULED') +
      fxFacts([
        ['Date', f.date ? fxStamp(f.date) : (f.start_utc ? fxStamp(f.start_utc) : '')],
        ['Start', f.start_utc ? fxTime(f.start_utc) : ''],
        ['Event', f.event || f.venue || f.city ? vbPre.label : ''],
        ['Venue', vbPre.venue],
        ['City', vbPre.city && vbPre.city !== vbPre.label ? vbPre.city : ''],
        ['Promoter', f.promoter || (f.event && f.event.promoter) || ''],
        ['Rounds', f.scheduled_rounds ? f.scheduled_rounds : ''],
        ['Title', f.title_text || '']
      ]) + '</div>';
  }

  function boxingFightForecast(f, a, b) {
    var cards = '';
    var pa = null;
    var label = '';
    if (f.forecast && f.forecast.p_a != null) {
      pa = Math.round(Number(f.forecast.p_a) * 100);
      label = 'Boxerbook model';
    } else if (f.market && f.market.p_a != null) {
      pa = Math.round(Number(f.market.p_a) * 100);
      label = 'Market consensus';
    }
    if (pa != null && isFinite(pa)) {
      var pb = 100 - pa;
      cards += '<div class="fx-card">' + fxCardHead('FORECAST', label) +
        '<div class="fx-forecast">' +
          '<span class="fx-fc-side a"><b>' + esc(a.name || 'Side A') + '</b><em>' + pa + '%</em></span>' +
          '<span class="fx-fc-bar"><i style="width:' + Math.max(0, Math.min(100, pa)) + '%"></i></span>' +
          '<span class="fx-fc-side b"><b>' + esc(b.name || 'Side B') + '</b><em>' + pb + '%</em></span>' +
        '</div>' +
        (f.forecast && f.forecast.as_of ? '<div class="fx-card-foot">Model as of ' + esc(f.forecast.as_of) + '. This is a win probability, not a guarantee.</div>' : '') +
      '</div>';
    }
    if (f.market) {
      var bits = [];
      if (f.market.books != null) bits.push(f.market.books + ' books');
      if (f.market.as_of) bits.push('as of ' + f.market.as_of);
      if (f.market.consensus) bits.push(String(f.market.consensus));
      if (bits.length) {
        cards += '<div class="fx-note"><b>Market:</b> ' + esc(bits.join(' · ')) + '</div>';
      }
    }
    return cards;
  }

  function boxingFightTape(f, a, b) {
    var sa = (f.signals && f.signals.a) || {};
    var sb = (f.signals && f.signals.b) || {};
    var wa = (f.weighin && f.weighin.a && f.weighin.a.weight_lb) || sa.weight_lb || '';
    var wb = (f.weighin && f.weighin.b && f.weighin.b.weight_lb) || sb.weight_lb || '';
    var rows = [
      fxTapeRow('Record', a.record || sa.record || '', b.record || sb.record || ''),
      fxTapeRow('Stance', sa.stance || a.stance || '', sb.stance || b.stance || ''),
      fxTapeRow('Height', sa.height_cm != null ? sa.height_cm + ' cm' : (a.height_cm != null ? a.height_cm + ' cm' : ''), sb.height_cm != null ? sb.height_cm + ' cm' : (b.height_cm != null ? b.height_cm + ' cm' : '')),
      fxTapeRow('Reach', sa.reach_cm != null ? sa.reach_cm + ' cm' : (a.reach_cm != null ? a.reach_cm + ' cm' : ''), sb.reach_cm != null ? sb.reach_cm + ' cm' : (b.reach_cm != null ? b.reach_cm + ' cm' : '')),
      fxTapeRow('Age', sa.age != null ? sa.age : (a.age != null ? a.age : ''), sb.age != null ? sb.age : (b.age != null ? b.age : '')),
      fxTapeRow('Weight', wa ? wa + ' lb' : '', wb ? wb + ' lb' : ''),
      fxTapeRow('Last 5', sa.last5 || '', sb.last5 || ''),
      fxTapeRow('KO rate', sa.ko_rate != null ? Math.round(Number(sa.ko_rate) * 100) + '%' : '', sb.ko_rate != null ? Math.round(Number(sb.ko_rate) * 100) + '%' : ''),
      fxTapeRow('Layoff', sa.layoff_days != null ? sa.layoff_days + ' days' : '', sb.layoff_days != null ? sb.layoff_days + ' days' : ''),
      fxTapeRow('Country', a.country || '', b.country || '')
    ];
    var html = fxTapeCard(rows);
    if (!html) return '<div class="empty">No tale-of-the-tape details listed for this bout.</div>';
    if (!f.signals) html += '<div class="fx-note">These are the matchup details listed in the open Boxerbook feed. Stance, reach, form and head-to-head appear here when Boxerbook lists them for the bout.</div>';
    return html;
  }

  function boxingFightForm(f, a, b) {
    var lists = [];
    var h2h = f.head_to_head || {};
    var recent = f.recent || {};
    lists.push({ name: a.name || 'Side A', side: 'a', list: (recent.a && recent.a.length ? recent.a : (h2h.a && h2h.a.last_fights) || []) });
    lists.push({ name: b.name || 'Side B', side: 'b', list: (recent.b && recent.b.length ? recent.b : (h2h.b && h2h.b.last_fights) || []) });
    return lists.map(function (item) {
      var rows = item.list.slice(0, 8);
      var body = rows.length ? '<div class="fx-hist-list">' + rows.map(function (b) { return boxingFormRow(b); }).join('') + '</div>'
        : '<div class="empty">No recent fights listed for ' + esc(item.name) + ' in the open feed.</div>';
      return '<div class="fx-card">' + fxCardHead('RECENT FORM', item.name) + body + '</div>';
    }).join('') + (f.head_to_head && f.head_to_head.summary ? '<div class="fx-note"><b>Head to head:</b> ' + esc(f.head_to_head.summary) + '</div>' : '');
  }

  function boxingFormRow(b) {
    var opp = b.opponent && typeof b.opponent === 'object' ? b.opponent : { name: b.opponent || 'Opponent' };
    var meta = [fxStamp(b.date), [b.method, b.round ? 'R' + b.round : ''].filter(Boolean).join(' '), b.title_text || ''].filter(Boolean).join(' · ');
    var inner = fxResChip(b.result) +
      '<span class="fx-hist-main"><b class="fx-hist-nm">vs ' + esc(opp.name || 'Opponent') + '</b><span class="fx-hist-meta">' + esc(meta) + '</span></span>';
    if (b.id) return '<button class="fx-hist" data-action="boxing-fight" data-id="' + esc(b.id) + '">' + inner + '<span class="fx-hist-go">▸</span></button>';
    return '<div class="fx-hist">' + inner + '</div>';
  }

  function boxingFightHTML(s) {
    if (s.error && s.data) {
      var errHead = fxHead({ back: !!s.previous, kicker: boxingKicker('BOXING · BOUT'), title: 'BOUT' });
      return errHead + fxError('Could not load bout: ' + s.error, 'boxing-retry');
    }
    var f = s.data || {};
    var a = f.a || {};
    var b = f.b || {};
    var winSide = f.winner === 'a' || f.winner === 'b' ? f.winner :
      (f.winner && String(f.winner) === String(a.name) ? 'a' : (f.winner && String(f.winner) === String(b.name) ? 'b' : ''));
    var winner = winSide === 'a' ? a : winSide === 'b' ? b : null;
    var isPost = !!winSide || f.winner === 'draw' || f.winner === 'nc' || /complete|final/i.test(String(f.status || ''));
    var isLive = /live|in.?progress/i.test(String(f.status || ''));
    var badge = isPost ? 'FINAL' : isLive ? 'LIVE' : 'UPCOMING' + (f.date ? ' · ' + fxStamp(f.date).toUpperCase() : '');
    var faces = '<button class="fx-face a' + (winSide === 'a' ? ' is-win' : '') + '" data-action="boxing-fighter" data-id="' + esc(a.id || '') + '" data-name="' + esc(a.name || '') + '">' +
        fxAvatar(a.name, boxingPhotoFor(a.name), 'lg') + '<b class="fx-face-nm">' + esc(a.name || 'TBA') + '</b>' +
        (a.record ? '<span class="fx-face-rec">' + esc(a.record) + '</span>' : '') + '</button>' +
      '<em class="fx-vs">' + (isPost ? 'VS' : 'VS') + '</em>' +
      '<button class="fx-face b' + (winSide === 'b' ? ' is-win' : '') + '" data-action="boxing-fighter" data-id="' + esc(b.id || '') + '" data-name="' + esc(b.name || '') + '">' +
        fxAvatar(b.name, boxingPhotoFor(b.name), 'lg') + '<b class="fx-face-nm">' + esc(b.name || 'TBA') + '</b>' +
        (b.record ? '<span class="fx-face-rec">' + esc(b.record) + '</span>' : '') + '</button>';
    var lineBits = [];
    if (f.title_text) lineBits.push(f.title_text);
    if (f.division && f.division !== 'other') lineBits.push(boxingDivName(f.division));
    if (f.scheduled_rounds) lineBits.push(f.scheduled_rounds + ' rounds');
    if (isPost && winner) lineBits.push(winner.name + ' wins');
    else if (isPost && (f.winner === 'draw' || f.winner === 'nc')) lineBits.push(f.winner === 'draw' ? 'Draw' : 'No contest');
    var metaBits = [];
    if (f.date) metaBits.push(esc(fxStamp(f.date)));
    if (f.start_utc) metaBits.push(esc(fxTime(f.start_utc)));
    if (f.venue) metaBits.push(esc(f.venue));
    else if (f.event && f.event.venue) metaBits.push(esc(f.event.venue));
    if (f.city) metaBits.push(esc(f.city));
    else if (f.event && f.event.city) metaBits.push(esc(f.event.city));
    if (f.country) metaBits.push(esc(f.country));
    else if (f.event && f.event.country) metaBits.push(esc(f.event.country));
    if (isPost) {
      metaBits = [];
      if (f.date) metaBits.push(esc(fxStamp(f.date)));
      if (f.method) metaBits.push(esc(f.method));
      if (f.round) metaBits.push('Round ' + esc(f.round));
      if (f.time) metaBits.push(esc(f.time));
      if (f.confirmation) metaBits.push(esc(f.confirmation));
    }
    var head = fxHead({
      back: !!s.previous,
      kicker: boxingKicker('BOXING · BOUT'),
      title: esc([a.name || 'TBA', b.name || 'TBA'].join(' vs ').toUpperCase()),
      badge: esc(badge),
      live: isLive,
      faces: faces,
      line: esc(lineBits.join(' · ')),
      meta: metaBits
    });
    var tab = s.rtab || 'matchup';
    var tabs = fxTabRow([['matchup', 'MATCHUP'], ['form', 'RECENT FORM'], ['info', 'EVENT INFO']], tab, 'boxing-tab');
    var body = '';
    if (tab === 'matchup') {
      body = boxingFightResultCard(f, winner) + boxingFightForecast(f, a, b) + boxingFightTape(f, a, b);
      if (f.head_to_head && f.head_to_head.summary) {
        body += '<div class="fx-card">' + fxCardHead('PAST MEETINGS') + '<div class="fx-note" style="margin:0;border:0;border-radius:0;background:none">' + esc(f.head_to_head.summary) + '</div></div>';
      }
    } else if (tab === 'form') {
      body = boxingFightForm(f, a, b);
    } else {
        var vb = boxingVenueBits(f);
      var facts = [
        ['Event', vb.label],
        ['Date', f.date ? fxStamp(f.date) : (f.start_utc ? fxStamp(f.start_utc) : '')],
        ['Start', f.start_utc ? fxTime(f.start_utc) : ''],
        ['Venue', vb.venue],
        ['City', vb.city && vb.city !== vb.label ? vb.city : ''],
        ['Promoter', f.promoter || (f.event && f.event.promoter) || ''],
        ['Broadcast', fxBroadcastText(f.broadcasts)],
        ['Division', f.division && f.division !== 'other' ? boxingDivName(f.division) : ''],
        ['Rounds', f.scheduled_rounds ? String(f.scheduled_rounds) : ''],
        ['Title', f.title_text || ''],
        ['Confirmation', f.confirmation || '']
      ];
      body = '<div class="fx-card">' + fxCardHead('BOUT INFO', f.source || '') + fxFacts(facts) + '</div>';
      var links = [];
      if (f.url) links.push('<a href="' + esc(f.url) + '" target="_blank" rel="noopener">Boxerbook bout page</a>');
      var sources = (f.sources || []).slice(0, 4).map(function (src) {
        if (!src || !src.url) return '';
        return '<a href="' + esc(src.url) + '" target="_blank" rel="noopener">' + esc(src.name || 'Source') + '</a>';
      }).filter(Boolean);
      if (sources.length) body += '<div class="fx-card">' + fxCardHead('SOURCES') + '<div class="fx-source-list">' + sources.join('') + '</div></div>';
      if (links.length) body += '<div class="fx-card">' + fxCardHead('EXTERNAL') + '<div class="fx-source-list">' + links.join('') + '</div></div>';
      body += boxingSourceNote();
    }
    return head + tabs + '<div class="gtab-body">' + body + '</div>';
  }

  function boxingFighterHTML(s) {
    if (s.error && s.data) {
      var errHead = fxHead({ back: !!s.previous, kicker: boxingKicker('BOXING · FIGHTER'), title: esc(String(s.name || (s.data.fighter && s.data.fighter.name) || 'BOXER').toUpperCase()) });
      return errHead + fxError('Could not load fighter: ' + s.error, 'boxing-retry');
    }
    var data = s.data || {};
    var f = data.fighter || {};
    var hist = data.history || { bouts: [] };
    var recText = boxingRecLine(f);
    var divName = boxingDivName(f.division);
    var nick = f.nickname ? String(f.nickname).replace(/,/g, ' · ') : '';
    var head = fxHead({
      back: !!s.previous,
      kicker: boxingKicker('BOXING · ' + (divName || 'FIGHTER')),
      title: esc(String(f.name || s.name || 'BOXER').toUpperCase()),
      badge: esc(recText || (data.profileMissing ? 'NO PROFILE' : 'BOXER')),
      faces: '<span class="fx-face solo">' + fxAvatar(f.name || s.name, boxingPhotoFor(f.name || s.name), 'xl') +
        (nick ? '<b class="fx-face-nm">' + esc(nick) + '</b>' : '') + '</span>',
      line: esc([divName, f.country].filter(Boolean).join(' · ')),
      meta: [
        f.stance ? esc(f.stance) : '',
        f.height_cm != null ? 'Height ' + esc(f.height_cm) + ' cm' : '',
        f.reach_cm != null ? 'Reach ' + esc(f.reach_cm) + ' cm' : '',
        f.rating && f.rating.division_rank ? 'Rank #' + esc(f.rating.division_rank) : ''
      ]
    });
    var tab = s.ftab || 'history';
    var tabs = fxTabRow([['history', 'FIGHT HISTORY'], ['upcoming', 'UPCOMING'], ['profile', 'PROFILE']], tab, 'boxing-tab');
    var body = '';
    if (tab === 'history') {
      if (s.loading) {
        body = '<div class="empty">Loading fight history…</div>';
      } else {
        var bouts = hist.bouts || [];
        if (data.profileMissing) {
          body += '<div class="fx-note"><b>No Boxerbook profile yet.</b> Bout details for this fighter are on the card or results page. Use the official Boxerbook search if you need a different spelling.</div>';
        } else if (hist.partial) {
          body += '<div class="fx-note"><b>Recent fights from Boxerbook.</b> Showing the last result and any fights in the current results window. Open the official boxer page below for the full career record.</div>';
        }
        if (!bouts.length && !data.profileMissing) body += '<div class="empty">No fights listed for this boxer in the open feed.</div>';
        else body += '<div class="fx-hist-list">' + bouts.map(boxingHistRow).join('') + '</div>';
        if (data.fullHistory) {
          var offset = hist.offset || 0;
          var limit = hist.limit || 50;
          var total = hist.total || 0;
          if (offset > 0 || offset + limit < total) {
            body += '<div class="wrap fx-more">' +
              (offset > 0 ? '<button class="btn sm" data-action="boxing-more" data-offset="' + Math.max(0, offset - limit) + '">← PREVIOUS</button>' : '') +
              (offset + limit < total ? '<button class="btn sm" data-action="boxing-more" data-offset="' + (offset + limit) + '">MORE FIGHTS →</button>' : '') +
            '</div>';
          }
        }
        body += '<div class="fx-credit">' + (f.url || (hist && hist.url) ? '<a href="' + esc(f.url || hist.url) + '" target="_blank" rel="noopener">Boxerbook boxer page</a> · ' : '') + 'photos from Wikipedia.</div>';
      }
    } else if (tab === 'upcoming') {
      var nf = f.next_fight;
      if (nf) {
        var opp = (nf.opponent && nf.opponent.name) || nf.opponent || 'Opponent to be announced';
        var nfMeta = [fxStamp(nf.start_utc || nf.date), nf.start_utc ? fxTime(nf.start_utc) : '', nf.venue || '', nf.city || '', nf.country || '', nf.title_text || ''].filter(Boolean);
        body = '<div class="fx-card">' + fxCardHead('NEXT FIGHT', fxStamp(nf.start_utc || nf.date) || 'TBA') +
          '<div class="fx-card-pad"><button class="fx-bout" data-action="boxing-fight" data-id="' + esc(nf.bout_id || '') + '">' +
            '<span class="fx-vs-row">' +
              '<span class="fx-vs-side">' + fxAvatar(f.name || s.name, boxingPhotoFor(f.name || s.name), 'sm') + '<span><b>' + esc(f.name || s.name || 'Boxer') + '</b><i>' + esc(boxingRecText(f) || '') + '</i></span></span>' +
              '<em class="fx-vs-tag">VS</em>' +
              '<span class="fx-vs-side right">' + fxAvatar(opp, boxingPhotoFor(opp), 'sm') + '<span><b>' + esc(opp) + '</b><i>Opponent</i></span></span>' +
            '</span>' +
            (nfMeta.length ? '<span class="fx-bout-meta">' + esc(nfMeta.join(' · ')) + '</span>' : '') +
          '</button></div></div>';
      } else {
        body = '<div class="empty">No upcoming fight listed for ' + esc(f.name || s.name || 'this boxer') + ' by Boxerbook.</div>';
      }
      if (f.announced_appearance) {
        body += '<div class="fx-note"><b>Announced appearance:</b> ' + esc(typeof f.announced_appearance === 'string' ? f.announced_appearance : JSON.stringify(f.announced_appearance)) + '</div>';
      }
    } else {
      var facts = [
        ['Division', divName],
        ['Country', f.country || ''],
        ['Record', boxingRecText(f) || ''],
        ['Knockouts', f.record && typeof f.record === 'object' && f.record.ko != null ? String(f.record.ko) : ''],
        ['Stance', f.stance || ''],
        ['Height', f.height_cm != null ? f.height_cm + ' cm' : ''],
        ['Reach', f.reach_cm != null ? f.reach_cm + ' cm' : ''],
        ['Born', f.birth_date || ''],
        ['Nickname', nick],
        ['Rating', f.rating && f.rating.mu != null ? Math.round(f.rating.mu) + ' (' + (f.rating.division_rank ? '#' + f.rating.division_rank : 'unranked') + ')' : ''],
        ['Record source', f.record_source || ''],
        ['Official page', f.url ? 'Boxerbook profile' : '']
      ];
      body = '<div class="fx-card">' + fxCardHead('BOXER PROFILE', data.source || '') + fxFacts(facts) +
        (f.url ? '<div class="fx-card-pad"><a class="fx-link" href="' + esc(f.url) + '" target="_blank" rel="noopener">Open Boxerbook boxer page →</a></div>' : '') + '</div>';
      if (f.record_source === 'search') body += '<div class="fx-note">Profile summary from Boxerbook search. Open the official boxer page for the complete record and history.</div>';
      body += boxingSourceNote();
    }
    return head + tabs + '<div class="gtab-body">' + body + '</div>';
  }

  /* --------------------------------------------------------------- UFC HUB */
  function ufcKicker(text) {
    return leagueLogo('ufc', 'xs') + '<span>' + esc(text) + '</span>';
  }

  function ufcSourceNote() {
    return '<div class="fx-credit">Rankings: <a href="https://en.wikipedia.org/wiki/UFC_rankings" target="_blank" rel="noopener">official UFC media rankings</a> · Schedules, results and fighter files: ESPN.</div>';
  }

  function ufcPhotoFor(name, fallback) {
    var p = ufcPhotoCache[name];
    return (p && p.headshot) || fallback || '';
  }

  function ufcIdFor(name) {
    var p = ufcPhotoCache[name];
    return (p && p.id) || '';
  }

  function loadUfcPhotos(names) {
    var want = [];
    (names || []).forEach(function (n) {
      n = String(n || '').trim();
      if (!n || /^TBA$/i.test(n) || ufcPhotoCache[n] || ufcPhotoAsked[n]) return;
      if (want.indexOf(n) === -1) want.push(n);
    });
    want = want.slice(0, 32);
    if (!want.length) return;
    want.forEach(function (n) { ufcPhotoAsked[n] = true; });
    var s = state.sheet;
    DK.API.ufcPhotos(want).then(function (d) {
      Object.keys(d.photos || {}).forEach(function (n) { ufcPhotoCache[n] = d.photos[n]; });
    }).catch(function () {
      want.forEach(function (n) { delete ufcPhotoAsked[n]; });
    }).then(function () {
      if (state.sheet === s && s && s.type === 'ufc') renderUfc(true);
    });
  }

  function ufcMove(move) {
    var m = String(move || '');
    if (!m || /steady/i.test(m)) return { txt: '', cls: 'same' };
    if (/new/i.test(m)) return { txt: 'NEW', cls: 'new' };
    var mm = /up\s*(\d+)?/i.exec(m);
    if (mm) return { txt: '▲' + (mm[1] || ''), cls: 'up' };
    var md = /down\s*(\d+)?/i.exec(m);
    if (md) return { txt: '▼' + (md[1] || ''), cls: 'down' };
    return { txt: m.toUpperCase(), cls: 'same' };
  }

  function openUfc(type, id, eventId, name) {
    var previous = state.sheet && state.sheet.type === 'ufc' ? state.sheet : null;
    if (type === 'hub') previous = null;
    var page = {
      type: 'ufc', page: type, id: id || '', eventId: eventId || '', name: name || '',
      previous: previous, loading: true, error: null, data: null,
      htab: 'rankings', ftab: 'history', rtab: 'matchup', resultsLimit: 12
    };
    state.sheet = page;
    loadUfc(page);
  }

  function loadUfc(page) {
    page.loading = true;
    page.error = null;
    if (state.sheet === page) renderUfc(true);
    var request;
    if (page.page === 'hub') {
      request = Promise.all([
        DK.API.ufcRankings().then(function (d) { return { data: d }; }, function (e) { return { error: e.message }; }),
        DK.API.ufcEvents().then(function (d) { return { data: d }; }, function (e) { return { error: e.message }; })
      ]).then(function (r) { return { rankings: r[0], events: r[1] }; });
    } else if (page.page === 'division') {
      request = DK.API.ufcRankings();
    } else if (page.page === 'event') {
      request = DK.API.ufcEvent(page.id);
    } else if (page.page === 'fighter') {
      request = page.id ? DK.API.ufcFighter(page.id) : DK.API.ufcFighterByName(page.name);
    } else if (page.page === 'fight') {
      request = DK.API.ufcFight(page.eventId, page.id);
    } else return;
    request.then(function (data) {
      if (state.sheet === page) { page.data = data; page.loading = false; page.error = null; renderUfc(true); }
    }).catch(function (err) {
      if (state.sheet === page) { page.error = err.message || 'Feed unavailable'; page.loading = false; renderUfc(true); }
    });
  }

  function renderUfc(keepScroll) {
    var s = state.sheet;
    if (!s || s.type !== 'ufc') return;
    var back = s.previous ? 'ufc-back' : '';
    var inner;
    if (s.loading && !s.data) {
      var t = s.page === 'division' ? (s.name || 'UFC DIVISION') : s.page === 'fighter' ? (s.name || 'UFC FIGHTER') : 'UFC';
      inner = fxHead({ back: !!back, kicker: ufcKicker('UFC'), title: esc(String(t).toUpperCase()), meta: ['Loading…'] }) +
        '<div class="empty">Loading UFC data…</div>';
      paintCombatSheet(fxSheetHTML(inner, s, back), !!keepScroll);
      s.__painted = true;
      return;
    }
    if (s.error && !s.data) {
      inner = fxHead({ back: !!back, kicker: ufcKicker('UFC'), title: 'UFC' }) + fxError('Could not load UFC data: ' + s.error, 'ufc-retry');
      paintCombatSheet(fxSheetHTML(inner, s, back), false);
      s.__painted = true;
      return;
    }
    if (s.page === 'hub') inner = ufcHubHTML(s);
    else if (s.page === 'division') inner = ufcDivisionHTML(s);
    else if (s.page === 'event') inner = ufcEventHTML(s);
    else if (s.page === 'fighter') inner = ufcFighterHTML(s);
    else inner = ufcFightHTML(s);
    paintCombatSheet(fxSheetHTML(inner, s, back), !!keepScroll);
    s.__painted = true;
    ufcSchedulePhotos(s);
  }

  function ufcSchedulePhotos(s) {
    if (!s || s.type !== 'ufc' || !s.data) return;
    var names = [];
    function add(n) {
      n = String(n || '').trim();
      if (n && n !== 'TBA' && names.indexOf(n) === -1) names.push(n);
    }
    if (s.page === 'hub' && s.htab === 'rankings' && s.data.rankings && s.data.rankings.data) {
      (s.data.rankings.data.divisions || []).forEach(function (d) {
        (d.fighters || []).forEach(function (f) { if (f.champion) add(f.name); });
      });
    } else if (s.page === 'division') {
      var d = null;
      if (s.data.divisions) d = s.data.divisions.filter(function (x) { return x.id === s.id; })[0];
      if (d) (d.fighters || []).forEach(function (f) { add(f.name); });
    }
    if (names.length) loadUfcPhotos(names);
  }

  function ufcHubHTML(s) {
    var ranks = s.data.rankings || {};
    var events = s.data.events || {};
    var rd = ranks.data;
    var ed = events.data;
    var tab = s.htab || 'rankings';
    var badge = rd && rd.updated ? 'RANKINGS · ' + esc(String(rd.updated).toUpperCase()) : 'RANKINGS · SCHEDULE · RESULTS';
    var metaBits = [];
    if (rd) metaBits.push(esc((rd.divisions || []).length + ' weight classes'));
    if (ed) {
      metaBits.push(esc((ed.events || []).length + ' upcoming cards'));
      metaBits.push(esc((ed.past || []).length + ' recent events'));
    }
    var head = fxHead({
      back: !!s.previous,
      kicker: ufcKicker('UFC'),
      title: 'UFC',
      badge: badge,
      meta: metaBits,
      note: 'Official UFC media rankings, every upcoming fight card and the recent results list. Open a weight class for the champion and top 15, or an event for the full bout order.'
    });
    var tabs = fxTabRow([['rankings', 'WEIGHT CLASSES'], ['schedule', 'UPCOMING'], ['results', 'PAST EVENTS']], tab, 'ufc-tab');
    var body = '';
    if (tab === 'rankings') body = ufcHubRankings(ranks);
    else if (tab === 'schedule') body = ufcHubSchedule(events, s);
    else body = ufcHubResults(events, s);
    return head + tabs + '<div class="gtab-body">' + body + '</div>';
  }

  function ufcHubRankings(ranks) {
    if (!ranks.data) {
      return ranks.error ? fxError('Rankings unavailable: ' + ranks.error, 'ufc-retry') : '<div class="empty">Loading rankings…</div>';
    }
    var data = ranks.data;
    var divs = data.divisions || [];
    var men = divs.filter(function (d) { return d.gender !== 'women'; });
    var women = divs.filter(function (d) { return d.gender === 'women'; });
    function grid(list, label) {
      if (!list.length) return '';
      return fxSec(label) + '<div class="fx-div-grid">' + list.map(function (d) {
        var champ = (d.fighters || []).filter(function (f) { return f.champion; })[0] || (d.fighters || [])[0] || {};
        var photo = ufcPhotoFor(champ.name, champ.headshot);
        return '<button class="fx-div" data-action="ufc-division" data-id="' + esc(d.id) + '" data-name="' + esc(d.name) + '">' +
          '<span class="fx-div-top"><b>' + esc(d.name) + '</b><i class="fx-div-limit">' + esc(d.limit || '') + '</i></span>' +
          '<span class="fx-div-champ">' + fxAvatar(champ.name, photo, 'sm') +
            '<span><em>CHAMPION</em><b>' + esc(champ.name || 'Vacant') + '</b></span></span>' +
          '<span class="fx-div-foot"><span>' + esc((d.fighters || []).length + ' ranked') + '</span><em>▸</em></span>' +
        '</button>';
      }).join('') + '</div>';
    }
    return '<div class="fx-note">UFC media rankings · released ' + esc(data.updated || 'date not listed') +
      ' · ' + esc(divs.length) + ' weight classes. Tap a weight class for the champion and ranked contenders.</div>' +
      grid(men, "MEN'S WEIGHT CLASSES") + grid(women, "WOMEN'S WEIGHT CLASSES") + ufcSourceNote();
  }

  function ufcEventCard(ev, past) {
    var m = ev.mainEvent || {};
    var fs = m.fighters || [];
    var a = fs[0] || {};
    var b = fs[1] || {};
    var winner = past && m.winner ? m.winner.name : '';
    var faces = fs.length ? '<span class="fx-vs-row">' +
        '<span class="fx-vs-side' + (winner && a.name === winner ? ' win' : '') + '">' + fxAvatar(a.name, a.headshot, 'sm') +
          '<span><b>' + esc(a.name || 'TBA') + '</b><i>' + esc(a.record || '') + '</i></span></span>' +
        '<em class="fx-vs-tag">VS</em>' +
        '<span class="fx-vs-side right' + (winner && b.name === winner ? ' win' : '') + '">' + fxAvatar(b.name, b.headshot, 'sm') +
          '<span><b>' + esc(b.name || 'TBA') + '</b><i>' + esc(b.record || '') + '</i></span></span>' +
      '</span>' : '<span class="fx-event-meta"><span>Main event to be announced</span></span>';
    var metaBits = [];
    if (ev.venue) metaBits.push(ev.venue);
    if (ev.city) metaBits.push(ev.city + (ev.region ? ', ' + ev.region : ''));
    if (ev.broadcast) metaBits.push(ev.broadcast);
    if (ev.fightCount) metaBits.push(ev.fightCount + ' bouts');
    return '<button class="fx-event' + (past ? ' is-past' : '') + '" data-action="ufc-event" data-id="' + esc(ev.id) + '">' +
      '<span class="fx-event-top"><span><b class="fx-event-name">' + esc(ev.name || ev.shortName || 'UFC event') + '</b>' +
        '<span class="fx-event-date">' + esc(ufcDate(ev.date)) + '</span></span>' +
        '<span class="fx-event-tag' + (past ? ' is-past' : '') + '">' + (past ? 'FINAL' : 'UPCOMING') + '</span></span>' +
      faces +
      '<span class="fx-event-meta">' + metaBits.map(function (x) { return '<span>' + esc(x) + '</span>'; }).join('') + '</span>' +
      '<span class="fx-event-go"><span>' + esc(m.division || 'Fight card') + '</span><span>VIEW CARD ▸</span></span>' +
    '</button>';
  }

  function ufcHubSchedule(events, s) {
    if (!events.data) {
      return events.error ? fxError('Schedule unavailable: ' + events.error, 'ufc-retry') : '<div class="empty">Loading UFC schedule…</div>';
    }
    var list = (events.data.events || []).slice().sort(function (a, b) { return new Date(a.date) - new Date(b.date); });
    if (!list.length) return '<div class="empty">No upcoming UFC cards listed.</div>';
    return '<div class="fx-note">Upcoming UFC cards with the main event, date, venue and broadcaster. Open a card for every bout on the bill.</div>' +
      '<div class="fx-event-list">' + list.map(function (ev) { return ufcEventCard(ev, false); }).join('') + '</div>' + ufcSourceNote();
  }

  function ufcHubResults(events, s) {
    if (!events.data) {
      return events.error ? fxError('Results unavailable: ' + events.error, 'ufc-retry') : '<div class="empty">Loading UFC results…</div>';
    }
    var list = (events.data.past || []).slice().sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
    if (!list.length) return '<div class="empty">No recent UFC events listed.</div>';
    var limit = s.resultsLimit || 12;
    var shown = list.slice(0, limit);
    var html = '<div class="fx-note">Recent UFC events, newest first. The winner of the main event is highlighted in mint.</div>' +
      '<div class="fx-event-list">' + shown.map(function (ev) { return ufcEventCard(ev, true); }).join('') + '</div>';
    if (list.length > shown.length) {
      html += '<div class="wrap fx-more"><button class="btn wide" data-action="ufc-more-results">SHOW ' + Math.min(12, list.length - shown.length) + ' MORE EVENTS</button></div>';
    }
    return html + ufcSourceNote();
  }

  function ufcDivisionHTML(s) {
    var data = s.data || {};
    var division = null;
    if (data.divisions) division = data.divisions.filter(function (d) { return d.id === s.id; })[0] || data.divisions[0];
    if (!division && data.id) division = data;
    if (!division) return fxError('Weight class not found.', 'ufc-retry');
    var fighters = division.fighters || [];
    var champ = fighters.filter(function (f) { return f.champion; })[0] || fighters[0] || {};
    var ranks = fighters.filter(function (f) { return !f.champion && f.rank > 0; });
    var head = fxHead({
      back: !!s.previous,
      kicker: ufcKicker('UFC · WEIGHT CLASS'),
      title: esc(String(division.name || s.name || '').toUpperCase()),
      badge: esc(String(division.updated || data.updated || 'CURRENT RANKINGS').toUpperCase()),
      line: esc(division.limit ? division.limit + ' limit' : ''),
      meta: [
        esc('Champion: ' + (champ.name || 'Vacant')),
        esc('Top ' + ranks.length),
        data.source ? esc(data.source) : ''
      ]
    });
    var champCard = '<button class="fx-champ" data-action="ufc-fighter" data-id="' + esc(champ.id || ufcIdFor(champ.name)) + '" data-name="' + esc(champ.name || '') + '">' +
      fxAvatar(champ.name, ufcPhotoFor(champ.name, champ.headshot), 'xl') +
      '<span class="fx-champ-main"><em>CHAMPION</em><b>' + esc(champ.name || 'Vacant') + '</b>' +
      '<span class="fx-champ-meta">' + esc([champ.record, champ.country].filter(Boolean).join(' · ') || 'Record not listed') + '</span>' +
      (champ.lastOpponent ? '<span class="fx-champ-meta">Last: ' + esc([champ.lastResult, 'vs ' + champ.lastOpponent, champ.lastEvent].filter(Boolean).join(' ')) + '</span>' : '') +
      '</span><span class="fx-champ-go">▸</span></button>';
    var list = ranks.map(function (f) {
      var mv = ufcMove(f.move);
      var meta = [f.country, f.lastResult ? [f.lastResult, f.lastOpponent ? 'vs ' + f.lastOpponent : '', f.lastEvent || ''].filter(Boolean).join(' ') : '', f.streak ? 'Streak ' + f.streak : ''].filter(Boolean).join(' · ');
      var next = f.nextEvent ? (/^\(/.test(f.nextEvent) ? 'Note: ' + f.nextEvent : 'Next: ' + f.nextEvent) : '';
      return '<button class="fx-rank' + (f.rank <= 3 ? ' top' : '') + '" data-action="ufc-fighter" data-id="' + esc(f.id || ufcIdFor(f.name)) + '" data-name="' + esc(f.name || '') + '">' +
        '<span class="fx-rank-no">#' + esc(f.rank) + '</span>' +
        fxAvatar(f.name, ufcPhotoFor(f.name, f.headshot), 'md') +
        '<span class="fx-rank-main"><b class="fx-rank-nm">' + esc(f.name || 'Name TBA') + '</b>' +
          '<span class="fx-rank-meta">' + esc(meta || 'Ranking details not listed') + '</span>' +
          (next ? '<span class="fx-rank-next">' + esc(next) + '</span>' : '') + '</span>' +
        '<span class="fx-rank-side"><span class="fx-rank-rec">' + esc(f.record || '—') + '</span>' +
          (mv.txt ? '<span class="fx-move ' + mv.cls + '">' + esc(mv.txt) + '</span>' : '') + '</span>' +
      '</button>';
    }).join('');
    var body = '<div class="fx-note">UFC media rankings for <b>' + esc(division.name || '') + '</b> · released ' + esc(division.updated || data.updated || 'date not listed') +
      '. Rank #1 is the top contender; champion is listed first.</div>' + champCard;
    body += ranks.length ? '<div class="fx-rank-list">' + list + '</div>' : '<div class="empty">No ranked contenders listed for this weight class.</div>';
    body += '<div class="fx-credit">Source: <a href="' + esc(data.sourceUrl || 'https://en.wikipedia.org/wiki/UFC_rankings') + '" target="_blank" rel="noopener">UFC media rankings</a> · fighter files from ESPN.</div>';
    return head + '<div class="gtab-body">' + body + '</div>';
  }

  function ufcFaceBtn(f, cls, win) {
    f = f || {};
    return '<button class="fx-face ' + cls + (win ? ' is-win' : '') + '" data-action="ufc-fighter" data-id="' + esc(f.id || '') + '" data-name="' + esc(f.name || '') + '">' +
      fxAvatar(f.name, ufcPhotoFor(f.name, f.headshot), 'lg') +
      '<b class="fx-face-nm">' + esc(f.name || 'TBA') + '</b>' +
      (f.record ? '<span class="fx-face-rec">' + esc(f.record) + '</span>' : '') +
    '</button>';
  }

  function ufcEventHTML(s) {
    var ev = s.data;
    if (!ev) return fxHead({ back: !!s.previous, kicker: ufcKicker('UFC · FIGHT CARD'), title: 'UFC' }) + fxError('Event not found.', 'ufc-hub');
    var m = ev.mainEvent || {};
    var mf = m.fighters || [];
    var faces = '';
    if (mf.length >= 2) {
      faces = ufcFaceBtn(mf[0], 'a', ev.state === 'post' && mf[0].winner) + '<em class="fx-vs">' + (ev.state === 'post' ? 'DEF.' : 'VS') + '</em>' + ufcFaceBtn(mf[1], 'b', ev.state === 'post' && mf[1].winner);
    } else {
      faces = '<span class="fx-face solo">' + fxAvatar(ev.shortName || 'UFC', '', 'lg') + '<b class="fx-face-nm">Card to be announced</b></span>';
    }
    var badge = ev.state === 'in' ? 'LIVE' : ev.state === 'post' ? 'FINAL' : 'UPCOMING · ' + String(fxStamp(ev.date)).toUpperCase();
    var lineBits = [];
    if (m.division) lineBits.push(m.division);
    if (ev.state === 'post' && m.winner && m.winner.name) lineBits.push('Main event: ' + m.winner.name + ' wins');
    else if (ev.state === 'pre' && mf.length >= 2) lineBits.push('Main event');
    var metaBits = [];
    metaBits.push(esc(ufcDate(ev.date)));
    if (ev.venue) metaBits.push(esc(ev.venue));
    if (ev.city) metaBits.push(esc(ev.city + (ev.region ? ', ' + ev.region : '')));
    if (ev.broadcast) metaBits.push(esc(ev.broadcast));
    metaBits.push(esc((ev.fights || []).length + ' bouts'));
    var head = fxHead({
      back: !!s.previous,
      kicker: ufcKicker('UFC · FIGHT CARD'),
      title: esc(String(ev.name || ev.shortName || 'UFC EVENT').toUpperCase()),
      badge: esc(badge),
      faces: faces,
      line: esc(lineBits.join(' · ')),
      meta: metaBits
    });
    var fights = ev.fights || [];
    if (!fights.length) return head + '<div class="empty">No fights listed on this card yet.</div>';
    var list = fights.map(function (f) {
      var fs = f.fighters || [];
      var a = fs[0] || {};
      var b = fs[1] || {};
      var isFinal = f.state === 'post';
      var isLive = f.state === 'in';
      var tag = isLive ? 'LIVE' : isFinal ? 'FINAL' : 'UPCOMING';
      var mmeta = [];
      if (isFinal || isLive) {
        if (f.status) mmeta.push(f.status);
        if (f.round) mmeta.push('Round ' + f.round);
        if (f.clock && f.clock !== '-') mmeta.push(f.clock);
      } else {
        if (f.date) mmeta.push(ufcDate(f.date));
        if (f.broadcast) mmeta.push(f.broadcast);
      }
      var vs = fs.length >= 2 ?
        '<span class="fx-vs-row">' +
          '<span class="fx-vs-side' + (isFinal && a.winner ? ' win' : '') + '">' + fxAvatar(a.name, a.headshot, 'sm') +
            '<span><b>' + esc(a.name || 'TBA') + '</b><i>' + esc(a.record || 'Record TBA') + '</i></span></span>' +
          '<em class="fx-vs-tag">VS</em>' +
          '<span class="fx-vs-side right' + (isFinal && b.winner ? ' win' : '') + '">' + fxAvatar(b.name, b.headshot, 'sm') +
            '<span><b>' + esc(b.name || 'TBA') + '</b><i>' + esc(b.record || 'Record TBA') + '</i></span></span>' +
        '</span>' : '<span class="fx-event-meta"><span>Fighters to be announced</span></span>';
      return '<button class="fx-bout" data-action="ufc-fight" data-id="' + esc(f.id) + '" data-event="' + esc(f.eventId || ev.id) + '">' +
        '<span class="fx-bout-top"><span class="fx-bout-div">' + esc(f.division || 'Bout') + '</span>' +
          '<span class="fx-bout-tag' + (isLive ? ' is-live' : '') + '">' + esc(tag) + '</span></span>' +
        vs +
        (mmeta.length ? '<span class="fx-bout-meta">' + esc(mmeta.join(' · ')) + '</span>' : '') +
      '</button>';
    }).join('');
    return head + fxSec('FIGHT CARD') + '<div class="fx-bout-list">' + list + '</div>' +
      '<div class="fx-credit">Card and results from ESPN' + (ev.state === 'post' && s.previous ? ' · tap any bout for the fight file' : '') + '.</div>';
  }

  function ufcHistRow(h, asOpponent) {
    var meta = [fxStamp(h.date), h.event || '', h.titleFight ? 'Title fight' : ''].filter(Boolean).join(' · ');
    var name = asOpponent ? h.opponent : h.opponent;
    return '<button class="fx-hist" data-action="ufc-fighter" data-id="' + esc(h.opponentId || '') + '" data-name="' + esc(name || '') + '">' +
      fxResChip(h.result) +
      fxAvatar(name, ufcPhotoFor(name, h.opponentHeadshot), 'sm') +
      '<span class="fx-hist-main"><b class="fx-hist-nm">vs ' + esc(name || 'Opponent') + '</b><span class="fx-hist-meta">' + esc(meta || 'Event details not listed') + '</span></span>' +
      '<span class="fx-hist-go">▸</span>' +
    '</button>';
  }

  function ufcFighterHTML(s) {
    if (s.error && s.data) {
      var errHead = fxHead({ back: !!s.previous, kicker: ufcKicker('UFC · FIGHTER'), title: esc(String(s.name || (s.data && s.data.name) || 'FIGHTER').toUpperCase()) });
      return errHead + fxError('Could not load fighter: ' + s.error, 'ufc-retry');
    }
    var f = s.data || {};
    var head = fxHead({
      back: !!s.previous,
      kicker: ufcKicker('UFC · ' + (f.division || 'FIGHTER')),
      title: esc(String(f.name || s.name || 'FIGHTER').toUpperCase()),
      badge: esc(f.record || 'UFC FIGHTER'),
      faces: '<span class="fx-face solo">' + fxAvatar(f.name || s.name, ufcPhotoFor(f.name || s.name, f.headshot), 'xl') +
        (f.nickname ? '<b class="fx-face-nm">“' + esc(f.nickname) + '”</b>' : '') + '</span>',
      line: esc([f.division, f.country].filter(Boolean).join(' · ')),
      meta: [
        f.age ? esc(f.age + ' years') : '',
        f.stance ? esc(f.stance) : '',
        f.height ? esc('Height ' + f.height) : '',
        f.reach ? esc('Reach ' + f.reach) : ''
      ],
      note: f.active === false ? 'ESPN lists this fighter as inactive.' : ''
    });
    var tab = s.ftab || 'history';
    var tabs = fxTabRow([['history', 'FIGHT HISTORY'], ['upcoming', 'UPCOMING'], ['profile', 'PROFILE']], tab, 'ufc-tab');
    var body = '';
    if (tab === 'history') {
      var hist = f.history || [];
      body = hist.length ? '<div class="fx-hist-list">' + hist.map(function (h) { return ufcHistRow(h); }).join('') + '</div>'
        : '<div class="empty">No UFC fights listed for this athlete yet.</div>';
      body += '<div class="fx-credit">Fight history from ESPN · ' + esc(hist.length) + ' bouts listed · tap a bout for its full fight file.</div>';
    } else if (tab === 'upcoming') {
      if (f.upcoming && f.upcoming.fight) {
        var up = f.upcoming;
        var uf = up.fight;
        var ufs = uf.fighters || [];
        var ua = ufs[0] || {};
        var ub = ufs[1] || {};
        var um = [];
        if (uf.date) um.push(ufcDate(uf.date));
        if (uf.division) um.push(uf.division);
        if (uf.status) um.push(uf.status);
        body = '<div class="fx-card">' + fxCardHead('NEXT FIGHT', up.event || 'UFC') +
          '<div class="fx-card-pad"><button class="fx-bout" data-action="ufc-fight" data-id="' + esc(uf.id) + '" data-event="' + esc(uf.eventId || up.eventId) + '">' +
            '<span class="fx-vs-row">' +
              '<span class="fx-vs-side">' + fxAvatar(ua.name, ua.headshot, 'sm') + '<span><b>' + esc(ua.name || 'TBA') + '</b><i>' + esc(ua.record || '') + '</i></span></span>' +
              '<em class="fx-vs-tag">VS</em>' +
              '<span class="fx-vs-side right">' + fxAvatar(ub.name, ub.headshot, 'sm') + '<span><b>' + esc(ub.name || 'TBA') + '</b><i>' + esc(ub.record || '') + '</i></span></span>' +
            '</span>' +
            (um.length ? '<span class="fx-bout-meta">' + esc(um.join(' · ')) + '</span>' : '') +
          '</button></div></div>';
      } else {
        body = '<div class="empty">No upcoming fight listed for ' + esc(f.name || 'this fighter') + ' by ESPN.</div>';
      }
      if (f.scheduleError) body += '<div class="fx-note">The upcoming schedule feed did not answer; try again shortly.</div>';
    } else {
      var facts = [
        ['Record', f.record || ''],
        ['Division', f.division || ''],
        ['Nickname', f.nickname || ''],
        ['Country', f.country || ''],
        ['Age', f.age != null ? String(f.age) : ''],
        ['Height', f.height || ''],
        ['Weight', f.weight || ''],
        ['Reach', f.reach || ''],
        ['Stance', f.stance || ''],
        ['Date of birth', f.dob || ''],
        ['KO/TKO record', f.ko || ''],
        ['Submission record', f.sub || ''],
        ['Active', f.active === false ? 'No' : (f.active === true ? 'Yes' : '')],
        ['ESPN id', f.id || '']
      ];
      body = '<div class="fx-card">' + fxCardHead('FIGHTER PROFILE', 'ESPN') + fxFacts(facts) + '</div>';
      body += '<div class="fx-credit">Profile and record from ESPN · official ranking position is on the weight-class page.</div>';
    }
    return head + tabs + '<div class="gtab-body">' + body + '</div>';
  }

  function ufcFormCard(fighter, currentId) {
    var name = fighter.name || 'Fighter';
    var hist = (fighter.history || []).filter(function (h) { return String(h.id) !== String(currentId); }).slice(0, 5);
    var rows = hist.length ? hist.map(function (h) {
      return '<button class="fx-hist" data-action="ufc-fighter" data-id="' + esc(h.opponentId || '') + '" data-name="' + esc(h.opponent || '') + '">' +
        fxResChip(h.result) +
        fxAvatar(h.opponent, ufcPhotoFor(h.opponent, h.opponentHeadshot), 'sm') +
        '<span class="fx-hist-main"><b class="fx-hist-nm">vs ' + esc(h.opponent || 'Opponent') + '</b>' +
        '<span class="fx-hist-meta">' + esc([fxStamp(h.date), h.event || '', h.titleFight ? 'Title fight' : ''].filter(Boolean).join(' · ')) + '</span></span>' +
        '<span class="fx-hist-go">▸</span></button>';
    }).join('') : '<div class="empty">No earlier fights listed for ' + esc(name) + '.</div>';
    return '<div class="fx-card">' + fxCardHead('RECENT FORM', name) +
      '<div class="fx-hist-list">' + rows + '</div></div>';
  }

  function ufcFightHTML(s) {
    if (s.error && s.data) {
      var errHead = fxHead({ back: !!s.previous, kicker: ufcKicker('UFC · BOUT'), title: 'BOUT' });
      return errHead + fxError('Could not load fight: ' + s.error, 'ufc-retry');
    }
    var f = s.data || {};
    var fs = f.fighters || [];
    var a = fs[0] || {};
    var b = fs[1] || {};
    var isPost = f.state === 'post';
    var isLive = f.state === 'in';
    var winner = isPost ? (a.winner ? a : (b.winner ? b : null)) : null;
    var loser = winner === a ? b : (winner === b ? a : null);
    var badge = isLive ? 'LIVE' : isPost ? 'FINAL' : 'UPCOMING' + (f.date ? ' · ' + String(fxStamp(f.date)).toUpperCase() : '');
    var faces = ufcFaceBtn(a, 'a', isPost && !!a.winner) + '<em class="fx-vs">' + (isPost && winner ? 'DEF.' : 'VS') + '</em>' + ufcFaceBtn(b, 'b', isPost && !!b.winner);
    var lineBits = [];
    if (isPost) {
      if (winner && loser) lineBits.push(winner.name + ' def. ' + loser.name);
      else if (/draw/i.test(String(f.status || ''))) lineBits.push('Draw');
      else lineBits.push(f.status || 'Final');
      if (f.method) lineBits.push(f.method);
      if (f.round) lineBits.push('Round ' + f.round);
      if (f.clock) lineBits.push(f.clock);
    } else {
      if (f.date) lineBits.push(ufcDate(f.date));
      if (f.venue) lineBits.push(f.venue);
    }
    var metaBits = [];
    if (f.event) metaBits.push(esc(f.event));
    if (isPost) {
      if (f.division) metaBits.push(esc(f.division));
      if (f.venue) metaBits.push(esc(f.venue));
    } else {
      if (f.division) metaBits.push(esc(f.division));
    }
    var head = fxHead({
      back: !!s.previous,
      kicker: ufcKicker('UFC · ' + (f.division || 'BOUT')),
      title: esc([a.name || 'TBA', b.name || 'TBA'].join(' vs ').toUpperCase()),
      badge: esc(badge),
      live: isLive,
      faces: faces,
      line: esc(lineBits.join(' · ')),
      meta: metaBits
    });
    var tab = s.rtab || 'matchup';
    var tabs = fxTabRow([['matchup', 'MATCHUP'], ['form', 'FORM'], ['stats', 'FIGHT STATS']], tab, 'ufc-tab');
    var body = '';
    if (tab === 'matchup') {
      if (isPost) {
        body += '<div class="fx-card">' + fxCardHead('RESULT', f.status || 'Final') +
          fxFacts([
            ['Winner', winner ? winner.name : (/draw/i.test(String(f.status || '')) ? 'Draw' : (f.status || ''))],
            ['Method', f.method || ''],
            ['Round', f.round ? 'Round ' + f.round : ''],
            ['Time', f.clock || ''],
            ['Division', f.division || ''],
            ['Event', f.event || ''],
            ['Venue', f.venue || '']
          ]) + '</div>';
      } else {
        body += '<div class="fx-card">' + fxCardHead('BOUT INFO', isLive ? 'LIVE' : 'SCHEDULED') +
          fxFacts([
            ['Date', f.date ? ufcDate(f.date) : ''],
            ['Event', f.event || ''],
            ['Venue', f.venue || ''],
            ['Division', f.division || ''],
            ['Round', isLive && f.round ? 'Round ' + f.round : ''],
            ['Clock', isLive ? (f.clock || '') : '']
          ]) + '</div>';
      }
      body += fxTapeCard([
        fxTapeRow('Record', a.record || '', b.record || ''),
        fxTapeRow('Nickname', a.nickname || '', b.nickname || ''),
        fxTapeRow('Country', a.country || '', b.country || ''),
        fxTapeRow('Height', a.height || '', b.height || ''),
        fxTapeRow('Weight', a.weight || '', b.weight || ''),
        fxTapeRow('Reach', a.reach || '', b.reach || ''),
        fxTapeRow('Stance', a.stance || '', b.stance || ''),
        fxTapeRow('Age', a.age != null ? String(a.age) : '', b.age != null ? String(b.age) : '')
      ]);
      if (!a.record && !b.record) body += '<div class="empty">Fighter profiles are not listed for this bout yet.</div>';
    } else if (tab === 'form') {
      body = ufcFormCard(a, f.id) + ufcFormCard(b, f.id);
    } else {
      var sa = a.stats || [];
      var sb = b.stats || [];
      if (f.state === 'pre' || (!sa.length && !sb.length)) {
        body = '<div class="empty">Fight statistics appear here after the bout is completed.</div>';
      } else {
        var mapB = {};
        sb.forEach(function (st) { mapB[st.key] = st; });
        var seen = {};
        var rows = [];
        function addStat(st, other) {
          if (!st || !st.key || seen[st.key]) return;
          seen[st.key] = true;
          var v1 = st.value == null ? '' : String(st.value);
          var v2 = other && other.value != null ? String(other.value) : '';
          if (v1 === '' && v2 === '') return;
          var label = st.label || (other && other.label) || st.key;
          rows.push('<div class="fx-tape-row fx-stat-row"><span class="fx-tape-a">' + esc(v1 || '—') + '</span>' +
            '<span class="fx-tape-k">' + esc(label) + '</span>' +
            '<span class="fx-tape-b">' + esc(v2 || '—') + '</span></div>');
        }
        sa.forEach(function (st) { addStat(st, mapB[st.key]); });
        sb.forEach(function (st) { if (!seen[st.key]) addStat(st, null); });
        body = '<div class="fx-card">' + fxCardHead('FIGHT STATS', 'ESPN') +
          '<div class="fx-stat-legend"><span class="a">' + esc(a.name || 'Fighter A') + '</span><span class="b">' + esc(b.name || 'Fighter B') + '</span></div>' +
          '<div class="fx-tape">' + rows.join('') + '</div></div>';
        if (a.stats && b.stats) {
          body += '<div class="fx-note">Per-fight statistics from ESPN. Values are listed in the same order as the official scorecard; dashes mean the feed did not list that value.</div>';
        }
      }
    }
    return head + tabs + '<div class="gtab-body">' + body + '</div>';
  }

  /* ------------------------------------------------------------- LEAGUE SHEET */
  function openLeague(id) {
    if (id === 'ufc') { openUfc('hub'); return; }
    var L = lgOf(id);
    var evs = DK.eventsFor(id);
    var leagueBoard = DK.store.byLeague[id];
    var unavailable = leagueBoard && (leagueBoard.offset === 'error' || leagueBoard.offset === 'slow');
    var body = evs.length
      ? '<div class="box-grid lg-games">' + evs.map(function (ev) { return boardGameBox(ev, id); }).join('') + '</div>'
      : '<div class="empty">' + (unavailable ? 'Could not load ' + esc(L.name) + ' games. Please try again.'
        : 'No games posted for ' + esc(L.name) + ' right now.') + '</div>';

    /* A soccer tile shows its table place, so the sheet asks for the table if
       this is the first time the league is opened in the session. */
    if (id === 'soccer' && !DK.store.standings[id]) {
      DK.loadStandings(id).then(function () {
        if (state.sheet && state.sheet.type === 'league' && state.sheet.id === id) openLeague(id);
      }).catch(function () {});
    }

    if (id === 'cfb') {
      body = '<div class="wrap" style="padding:10px 14px 0"><button class="btn wide cfp-cta" ' +
        'data-action="open-bracket">COLLEGE FOOTBALL PLAYOFF BRACKET ▸</button></div>' + body;
    }

    body += '<div class="wrap" style="margin-top:12px"><button class="btn wide primary" data-action="league-today" data-v="' +
      esc(id) + '">OPEN ON THE TODAY BOARD</button></div>' +
      '<div class="wrap" style="margin-top:8px"><button class="btn wide" data-action="open-divisions" data-league="' +
      esc(id) + '">' + esc(divisionButtonLabel(id)) + '</button></div>';
    state.sheet = { type: 'league', id: id };
    openSheet(shell(leagueLogo(id, 'chip') + esc(L.name), esc(L.label) + ' · ' + evs.length + ' games', body));
  }

  /* ------------------------------------------------- TEAMS & DIVISIONS SHEET */
  /* The standings feed stops at the conference level, so a conference is split
     with the static DIVISIONS table. College feeds already send one group per
     conference, and soccer sends one league table, so those sports read their
     groups straight from the feed and need no table of their own. */
  function divisionButtonLabel(league) {
    if (league === 'soccer') return 'ALL CLUBS & TABLE';
    if (league === 'cbb' || league === 'cfb') return 'TEAMS & CONFERENCES';
    return 'TEAMS & DIVISIONS';
  }

  /* Names arrive from three places (the static table, the live board and the
     standings feed), so compare them with punctuation and case removed. */
  function divKey(v) {
    return String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function divisionTeamIndex(league) {
    var idx = {};
    function put(team, stats) {
      if (!team) return;
      var keys = [team.full, team.name, team.abbr];
      for (var i = 0; i < keys.length; i++) {
        var key = divKey(keys[i]);
        if (!key) continue;
        var cur = idx[key];
        /* A team on today's board arrives with no record. Keep that hit, but
           let a later standings row fill the record in. */
        if (!cur) idx[key] = { team: team, stats: stats || null };
        else if (stats && !cur.stats) cur.stats = stats;
      }
    }
    (DK.store.events || []).forEach(function (e) {
      if (league && e.league !== league) return;
      put(e.away, null);
      put(e.home, null);
    });
    ((DK.store.standings || {})[league] || []).forEach(function (g) {
      (g.rows || []).forEach(function (r) { put(r.team, r.stats); });
    });
    return idx;
  }

  function divisionRecord(st) {
    if (!st) return '';
    var w = String(st.wins == null ? '' : st.wins).trim();
    var l = String(st.losses == null ? '' : st.losses).trim();
    if (w !== '' && l !== '') return w + '-' + l;
    if (w !== '') return w + ' W';
    if (l !== '') return l + ' L';
    var pts = String(st.points == null ? '' : st.points).trim();
    return pts !== '' ? pts + ' PTS' : '';
  }

  /* A team's own colour, used for the box stripe and glow. Anything that is
     not a plain hex value is dropped so a feed value can never break the style. */
  function teamTint(t) {
    var c = t && t.color ? String(t.color) : '';
    if (!/^#[0-9a-fA-F]{6}$/.test(c)) return '';
    /* The API uses this cyan when the feed sends no team colour, so it means
       "unknown" here and the box gets its own colour from the abbreviation. */
    if (c.toLowerCase() === '#22e1ff') return '';
    /* A near-black team colour (Nets black, Raiders black) would be invisible
       on a near-black panel, so it is blended towards white. */
    var r = parseInt(c.substr(1, 2), 16), g = parseInt(c.substr(3, 2), 16), b = parseInt(c.substr(5, 2), 16);
    if (Math.max(r, g, b) > 84) return c;
    function lift(v) { return Math.round(v + (255 - v) * 0.42); }
    return 'rgb(' + lift(r) + ', ' + lift(g) + ', ' + lift(b) + ')';
  }

  /* The standings feed only sends a colour for some teams. The rest get a
     stable colour of their own from the abbreviation, so every box still has
     its own stripe instead of a wall of one accent. */
  function tintFromAbbr(abbr) {
    var s = String(abbr || '?');
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
    return 'hsl(' + h + ', 62%, 46%)';
  }

  /* One team as a box in the grid: mark and record on top, short name under it,
     and the way into the team page at the bottom. Same box language as the
     player and team grids elsewhere in the app. */
  function divisionTeamBox(league, entry, idx, focusId) {
    var full = entry[0], abbr = entry[1];
    var hit = idx[divKey(full)] || idx[divKey(abbr)] || null;
    var team = hit ? hit.team : null;
    var shownAbbr = (team && team.abbr) || abbr;
    var rec = hit ? divisionRecord(hit.stats) : '';
    var name = (team && team.name) || full;
    var fullName = (team && (team.full || team.name)) || full;
    var mark = logoImg(team ? team.logo : null, 'tbox-logo', shownAbbr);
    var you = !!(focusId && team && String(team.id) === String(focusId));

    /* A team that is not on today's board and not in the standings feed keeps
       its name and mark, but the box is not a link because there is no id. */
    if (!team || !team.id) {
      return '<span class="tbox is-plain">' +
        '<span class="tbox-top">' + mark + '</span>' +
        '<span class="tbox-name">' + esc(name) + '</span>' +
        '<span class="tbox-meta">' + esc(shownAbbr) + '</span>' +
        '<span class="tbox-go">NO FEED</span></span>';
    }
    return '<button class="tbox' + (you ? ' is-you' : '') + '" style="--tc:' +
        esc(teamTint(team) || tintFromAbbr(shownAbbr)) +
        '" data-action="open-team" data-league="' + esc(league) +
        '" data-id="' + esc(team.id) + '" data-abbr="' + esc(shownAbbr) + '" data-name="' + esc(fullName) + '">' +
      '<span class="tbox-top">' + mark +
        (rec ? '<span class="tbox-rec">' + esc(rec) + '</span>' : '') + '</span>' +
      '<span class="tbox-name">' + esc(name) + '</span>' +
      '<span class="tbox-meta">' + esc(shownAbbr) + '</span>' +
      '<span class="tbox-go">' + (you ? 'THIS TEAM' : 'TEAM PAGE ▸') + '</span></button>';
  }

  function divisionFeedBox(league, row, focusId) {
    var team = (row && row.team) || {};
    var rec = divisionRecord(row && row.stats);
    var name = team.name || team.full || '—';
    var you = !!(focusId && team.id && String(team.id) === String(focusId));
    var mark = logoImg(team.logo, 'tbox-logo', team.abbr);
    if (!team.id) {
      return '<span class="tbox is-plain">' +
        '<span class="tbox-top">' + mark + '</span>' +
        '<span class="tbox-name">' + esc(name) + '</span>' +
        '<span class="tbox-meta">' + esc(team.abbr || '') + '</span>' +
        '<span class="tbox-go">NO FEED</span></span>';
    }
    return '<button class="tbox' + (you ? ' is-you' : '') + '" style="--tc:' +
        esc(teamTint(team) || tintFromAbbr(team.abbr)) +
        '" data-action="open-team" data-league="' + esc(league) +
        '" data-id="' + esc(team.id) + '" data-abbr="' + esc(team.abbr) + '" data-name="' + esc(name) + '">' +
      '<span class="tbox-top">' + mark +
        (rec ? '<span class="tbox-rec">' + esc(rec) + '</span>' : '') + '</span>' +
      '<span class="tbox-name">' + esc(name) + '</span>' +
      '<span class="tbox-meta">' + esc(team.abbr || '') + '</span>' +
      '<span class="tbox-go">' + (you ? 'THIS TEAM' : 'TEAM PAGE ▸') + '</span></button>';
  }

  function openDivisions(league, focusId) {
    state.sheet = { type: 'divisions', league: league, id: focusId || '', loading: !DK.store.standings[league] };
    renderDivisions();
    if (DK.store.standings[league]) return;
    DK.loadStandings(league).then(function () {
      if (!state.sheet || state.sheet.type !== 'divisions' || state.sheet.league !== league) return;
      state.sheet.loading = false;
      renderDivisions();
    }).catch(function () {
      if (!state.sheet || state.sheet.type !== 'divisions' || state.sheet.league !== league) return;
      state.sheet.loading = false;
      state.sheet.error = true;
      renderDivisions();
    });
  }

  function renderDivisions() {
    var s = state.sheet;
    if (!s || s.type !== 'divisions') return;
    var L = lgOf(s.league);
    var table = DIVISIONS[s.league] || null;
    var groups = DK.store.standings[s.league] || [];
    var idx = divisionTeamIndex(s.league);
    var body = '';

    if (table) {
      body = table.map(function (conf) {
        var total = 0;
        conf.divisions.forEach(function (dv) { total += dv.teams.length; });
        return '<div class="dv-conf">' +
            '<div class="dv-conf-head"><h3 class="dv-conf-name">' + esc(conf.name) + '</h3>' +
              '<span class="dv-conf-meta">' + total + ' TEAMS · ' + conf.divisions.length + ' DIVISIONS</span></div>' +
            conf.divisions.map(function (dv) {
              return '<div class="dv-div"><div class="dv-div-head">' +
                  '<span class="dv-div-name">' + esc(dv.name) + '</span>' +
                  '<span class="dv-div-n">' + dv.teams.length + '</span></div>' +
                '<div class="dv-grid">' +
                dv.teams.map(function (t) { return divisionTeamBox(s.league, t, idx, s.id); }).join('') +
                '</div>' +
              '</div>';
            }).join('') +
          '</div>';
      }).join('') +
      '<div class="wrap" style="margin-top:2px"><p class="muted" style="font-size:10px;line-height:1.5">' +
        'Conference and division membership comes from the league alignment in the app. ' +
        'Records and marks come from the live standings feed when it has the team.</p></div>';
    } else if (groups.length) {
      body = groups.map(function (g) {
        var rows = g.rows || [];
        return '<div class="dv-div" style="margin-top:10px"><div class="dv-div-head">' +
            '<span class="dv-div-name">' + esc(g.name || 'Group') + '</span>' +
            '<span class="dv-div-n">' + rows.length + '</span></div>' +
          '<div class="dv-grid">' + rows.map(function (r) { return divisionFeedBox(s.league, r, s.id); }).join('') + '</div>' +
        '</div>';
      }).join('');
    } else if (s.loading) {
      body = '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    } else {
      body = '<div class="empty">Could not load the ' + esc(L.name) + ' team list.<br>' +
        '<button class="btn sm" style="margin-top:10px" data-action="open-divisions" data-league="' + esc(s.league) + '">TRY AGAIN</button></div>';
    }

    openSheet(shell(esc(L.name), esc(L.label), body));

    /* Opened from a team page, bring that team's row into view instead of
       leaving the reader at the top of a long list. */
    if (s.id) {
      /* Wait one frame so the sheet has its final height before it scrolls. */
      requestAnimationFrame(function () {
        var b = sheetRoot.querySelector('.sheet-body');
        var you = sheetRoot.querySelector('.tbox.is-you');
        if (!b || !you) return;
        b.scrollTop = Math.max(0, you.getBoundingClientRect().top - b.getBoundingClientRect().top +
          b.scrollTop - (b.clientHeight / 2));
      });
    }
  }

  /* ------------------------------------------------------- CFP BRACKET SHEET */
  /* The bracket comes from the postseason scoreboard: every playoff game names
     its round in the note headline, and a game that waits on an earlier result
     arrives with a TBD team. Each box opens that game's own sheet. */
  /* College Football Playoff tree. Seeds 1 to 4 go straight to the
     quarterfinals, so the first round feeds the lower row of a quarterfinal
     box. Everything is placed in one canvas, and lines join each game to the
     round it feeds, so the whole bracket is visible at once. */
  var CFP_QF_ORDER = [4, 1, 3, 2];              /* quarterfinal seeds, top to bottom */
  var CFP_QF_FIRST = { 4: 5, 1: 8, 3: 6, 2: 7 }; /* first-round game that feeds it */
  var CFP_ROW_H = 22, CFP_PAD = 4, CFP_GAP = 26;
  var CFP_BOX_H = CFP_ROW_H * 2 + CFP_PAD * 2;
  var CFP_ROUND_H = CFP_BOX_H + CFP_GAP;
  var CFP_COL = {
    first: { left: 0, width: 27 },
    qf: { left: 30, width: 27 },
    sf: { left: 60, width: 18.5 },
    fin: { left: 81.5, width: 18.5 }
  };

  function cfpSeedRow(t, showScore) {
    var known = !!(t && t.known);
    /* An unknown slot shows only the word TBD: a seed chip and a question-mark
       badge in a 70px box pushed the word itself into an ellipsis. */
    var mark = known ? logoImg(t.logo, 'cfp-logo', t.abbr) : '';
    var scored = !!(showScore && known && t.score != null && t.score !== '');
    var cls = 'cfp-row' + (known && t.winner ? ' is-win' : '') +
      (scored && !t.winner ? ' is-loss' : '');
    return '<span class="' + cls + '"' + (known ? ' style="--tr:' + matchupTint(t) + '"' : '') + '>' +
      (known && t.seed ? '<i class="cfp-seed">' + esc(String(t.seed)) + '</i>'
        : (known ? '<i class="cfp-seed is-none">·</i>' : '')) +
      mark +
      '<b' + (known ? '' : ' class="cfp-tbd-name"') + '>' + esc(known ? (t.abbr || t.name || '') : 'TBD') + '</b>' +
      (scored ? '<em>' + esc(t.score) + '</em>' : '') +
    '</span>';
  }

  function cfpNode(g, top, col) {
    var style = 'top:' + top + 'px;left:' + col.left + '%;width:' + col.width + '%';
    var teams = (g && g.teams ? g.teams : []).slice(0, 2);
    while (teams.length < 2) teams.push(null);
    if (!g) {
      return '<span class="cfp-node is-empty" style="' + style + '">' +
        cfpSeedRow(null) + cfpSeedRow(null) + '</span>';
    }
    var live = g.state === 'in';
    var name = teams.map(function (t) { return t && t.known ? t.abbr : 'TBD'; }).join(' @ ');
    return '<button class="cfp-node' + (live ? ' is-live' : '') + '" style="' + style +
      '" data-action="open-game" data-game="' + esc(g.id) + '" data-league="cfb" data-gtab="stats"' +
      ' data-name="' + esc(name) + '">' +
      cfpSeedRow(teams[0], live || g.state === 'post') +
      cfpSeedRow(teams[1], live || g.state === 'post') + '</button>';
  }

  /* An elbow line: out of the feeder, across to the middle of the gap, down or
     up to the target row, then into the next box. */
  function cfpWire(x1, y1, x2, y2) {
    var mid = Math.round(((x1 + x2) / 2) * 100) / 100;
    return '<polyline points="' + x1 + ',' + y1 + ' ' + mid + ',' + y1 + ' ' +
      mid + ',' + y2 + ' ' + x2 + ',' + y2 + '"/>';
  }

  function cfpTree(d) {
    var rounds = {};
    (d.rounds || []).forEach(function (r) { rounds[r.key] = r.games || []; });
    var first = rounds.first || [];
    var qf = rounds.quarter || [];
    var sf = rounds.semi || [];
    var fin = (rounds.final || [])[0] || null;
    if (!qf.length && !first.length) return '';

    var qfBySeed = {}, firstBySeed = {};
    qf.forEach(function (g) {
      (g.teams || []).forEach(function (t) { if (t.seed && !qfBySeed[t.seed]) qfBySeed[t.seed] = g; });
    });
    first.forEach(function (g) {
      (g.teams || []).forEach(function (t) { if (t.seed && !firstBySeed[t.seed]) firstBySeed[t.seed] = g; });
    });

    var qfNodes = CFP_QF_ORDER.map(function (seed, i) { return qfBySeed[seed] || qf[i] || null; });
    var firstNodes = CFP_QF_ORDER.map(function (seed, i) {
      return firstBySeed[CFP_QF_FIRST[seed]] || first[i] || null;
    });

    var ROW1 = CFP_PAD + CFP_ROW_H / 2;                /* 15: upper team of a box */
    var ROW2 = CFP_PAD + CFP_ROW_H + CFP_ROW_H / 2;    /* 37: lower team of a box */
    function qTop(i) { return i * CFP_ROUND_H; }
    function qCenter(i) { return qTop(i) + CFP_BOX_H / 2; }
    function fTop(i) { return qTop(i) + ROW2 - CFP_BOX_H / 2; }
    function sTop(j) { return (qCenter(j * 2) + qCenter(j * 2 + 1)) / 2 - CFP_BOX_H / 2; }
    var finTop = (sTop(0) + sTop(1)) / 2;

    var html = '';
    var i;
    for (i = 0; i < 4; i += 1) {
      if (firstNodes[i]) html += cfpNode(firstNodes[i], fTop(i), CFP_COL.first);
      if (qfNodes[i]) html += cfpNode(qfNodes[i], qTop(i), CFP_COL.qf);
    }
    for (i = 0; i < 2; i += 1) {
      if (sf[i]) html += cfpNode(sf[i], sTop(i), CFP_COL.sf);
    }
    if (fin) html += cfpNode(fin, finTop, CFP_COL.fin);

    var wires = '';
    for (i = 0; i < 4; i += 1) {
      if (firstNodes[i]) {
        wires += cfpWire(CFP_COL.first.left + CFP_COL.first.width, fTop(i) + ROW2,
          CFP_COL.qf.left, qTop(i) + ROW2);
      }
      if (qfNodes[i]) {
        wires += cfpWire(CFP_COL.qf.left + CFP_COL.qf.width, qCenter(i),
          CFP_COL.sf.left, sTop(Math.floor(i / 2)) + (i % 2 ? ROW2 : ROW1));
      }
    }
    for (i = 0; i < 2; i += 1) {
      wires += cfpWire(CFP_COL.sf.left + CFP_COL.sf.width, sTop(i) + CFP_BOX_H / 2,
        CFP_COL.fin.left, finTop + (i ? ROW2 : ROW1));
    }

    var height = Math.max(fTop(3) + CFP_BOX_H, qTop(3) + CFP_BOX_H,
      sTop(1) + CFP_BOX_H, finTop + CFP_BOX_H) + 4;

    var labels = ['first', 'qf', 'sf', 'fin'].map(function (k) {
      var c = CFP_COL[k];
      var text = k === 'first' ? 'First Round' : k === 'qf' ? 'Quarterfinals'
        : k === 'sf' ? 'Semifinals' : 'Final';
      return '<span style="left:' + c.left + '%;width:' + c.width + '%">' + text + '</span>';
    }).join('');

    return '<div class="cfp-labels">' + labels + '</div>' +
      '<div class="cfp-tree" style="height:' + height + 'px">' +
        '<svg class="cfp-wire" viewBox="0 0 100 ' + height + '" preserveAspectRatio="none" aria-hidden="true">' +
          wires + '</svg>' + html +
      '</div>';
  }

  function openBracket() {
    state.sheet = { type: 'bracket', loading: true, data: null };
    renderBracket();
    DK.API.cfbBracket().then(function (d) {
      if (!state.sheet || state.sheet.type !== 'bracket') return;
      state.sheet.loading = false;
      state.sheet.data = d;
      renderBracket();
    }).catch(function (err) {
      if (!state.sheet || state.sheet.type !== 'bracket') return;
      state.sheet.loading = false;
      state.sheet.error = err.message || 'bracket feed unavailable';
      renderBracket();
    });
  }

  function renderBracket() {
    var s = state.sheet;
    if (!s || s.type !== 'bracket') return;
    var d = s.data;
    var body;

    if (s.loading) {
      body = '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    } else if (s.error) {
      body = '<div class="empty">Could not load the playoff bracket.<br>' +
        '<button class="btn sm" style="margin-top:10px" data-action="open-bracket">TRY AGAIN</button></div>';
    } else if (!d || !d.rounds || !d.rounds.length) {
      body = '<div class="empty">The playoff bracket is not posted yet.<br>It appears here as soon as the field is set.</div>';
    } else {
      body = '<div class="cfp-hero">' +
          '<div class="cfp-hero-k">12-TEAM PLAYOFF</div>' +
          '<div class="cfp-hero-t">Road to the <em>title</em></div>' +
          '<div class="cfp-hero-s">' + esc((d.games || 0) + ' games · ' + (d.season || '') + ' season · tap a game') + '</div>' +
        '</div>' +
        cfpTree(d) +
        '<div class="wrap" style="padding:2px 14px 0"><p class="muted" style="font-size:10px;line-height:1.5">' +
          'The seed number sits next to each team. Winners move to the box on the right, ' +
          'and every box opens that game page with its lines, stats and players.</p></div>';
    }

    openSheet(shell(leagueLogo('cfb', 'chip') + 'College Football Playoff',
      esc(d && d.season ? d.season + ' season · 12-team bracket' : '12-team bracket'), body));
  }

  /* ------------------------------------------------------- SEARCH / MISC SHEETS */
  function runSearch(q, league) {
    var query = String(q || '').trim();
    if (!query) { toast('Type a player name first'); return; }
    state.stats.q = query;
    state.stats.loading = true;
    state.stats.error = null;
    state.stats.results = null;
    if (state.tab === 'stats') softRender();
    DK.API.search(query, league && league !== 'all' ? league : null).then(function (data) {
      state.stats.results = data.players || [];
      state.stats.loading = false;
      if (state.tab === 'stats') softRender();
      else openSearchSheet(query);
    }).catch(function (err) {
      state.stats.loading = false;
      state.stats.error = err.message || 'search failed';
      if (state.tab === 'stats') softRender();
      else toast('Search failed: ' + state.stats.error);
    });
  }

  function openSearchSheet(q) {
    var players = state.stats.results || [];
    var needle = String(q).toLowerCase();
    var evs = DK.store.events.filter(function (e) {
      return (e.name + ' ' + e.away.full + ' ' + e.home.full).toLowerCase().indexOf(needle) !== -1;
    });
    var body = (players.length
      ? '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">PLAYERS</h3>' +
        '<span class="badge b-cyan">' + players.length + '</span></div>' +
        '<div class="box-grid">' + players.map(playerRow).join('') + '</div>'
      : '') +
      (evs.length
        ? '<div class="sec-head" style="padding:0 14px;margin-top:12px"><h3 class="sec-title">GAMES</h3>' +
          '<span class="badge b-gold">' + evs.length + '</span></div>' +
          '<div class="box-grid tight">' + evs.map(function (ev) { return boardGameBox(ev, ev.league); }).join('') + '</div>'
        : '');
    state.sheet = { type: 'search' };
    openSheet(shell('Search results', esc(q),
      body || '<div class="empty">Nothing matched "' + esc(q) + '".</div>'));
  }

  function openArticle(id) {
    var all = [];
    DK.LEAGUE_IDS.forEach(function (l) { all = all.concat(DK.store.news[l] || []); });
    if (state.sheet && state.sheet.type === 'game') {
      var g = DK.store.games[state.sheet.id];
      if (g && g.news) all = all.concat(g.news);
    }
    if (state.sheet && state.sheet.data && state.sheet.data.news) all = all.concat(state.sheet.data.news);
    for (var key in state.newsIndex) {
      if (Object.prototype.hasOwnProperty.call(state.newsIndex, key)) all = all.concat(state.newsIndex[key]);
    }
    var a = null;
    for (var i = 0; i < all.length; i++) if (String(all[i].id) === String(id)) { a = all[i]; break; }
    if (!a) { toast('Headline no longer available'); return; }
    var body = (a.image ? '<img class="article-img" src="' + esc(a.image) + '" alt="" />' : '') +
      '<div class="wrap"><p class="post-text" style="font-size:14px">' + esc(a.headline) + '</p>' +
      '<p class="muted" style="font-size:12.5px;line-height:1.5">' + esc(a.description || '') + '</p>' +
      '<div class="muted" style="font-size:10.5px;font-weight:800;letter-spacing:.05em">' +
        esc(a.tag || 'ESPN') + ' · ' + esc(DK.relative(new Date(a.published).getTime())) + '</div>' +
      (a.url ? '<a class="btn wide primary" style="margin-top:12px" href="' + esc(a.url) +
        '" target="_blank" rel="noopener noreferrer">READ ON ESPN</a>' : '') +
      '</div>';
    state.sheet = { type: 'article' };
    openSheet(shell(esc(a.type || 'Story'), esc(a.tag || 'ESPN'), body));
  }

  function bookOf(id) {
    for (var i = 0; i < BOOKS.length; i++) if (BOOKS[i].id === id) return BOOKS[i];
    return BOOKS[0];
  }

  /* Phone browsers get the book's native app, never the mobile website.
     Verified custom schemes are tried first, then Android App Links through
     an intent with a Play Store fallback, then iOS Universal Links. When an
     app is not installed, the official store listing is the fallback. */
  function appPlatform() {
    var ua = navigator.userAgent || '';
    if (/iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
    if (/Android/i.test(ua)) return 'android';
    return '';
  }
  function bookOpenLabel(book, short) {
    var platform = appPlatform();
    if (!platform) return short ? 'OPEN' : 'OPEN ' + book.name.toUpperCase();
    return short ? 'OPEN APP' : 'OPEN ' + book.name.toUpperCase() + ' APP';
  }
  function bookStoreUrl(book, platform) {
    return platform === 'ios' ? book.iosApp : book.androidApp;
  }
  function androidAppIntent(book) {
    var m = String(book.appLink || '').match(/^https?:\/\/(.+)$/i);
    if (!m || !book.androidPackage || !book.androidApp) return '';
    return 'intent://' + m[1] + '#Intent;scheme=https;package=' + book.androidPackage +
      ';S.browser_fallback_url=' + encodeURIComponent(book.androidApp) + ';end';
  }
  var appLaunch = null;
  function stopAppLaunch() {
    if (!appLaunch) return;
    clearTimeout(appLaunch.timer);
    document.removeEventListener('visibilitychange', appLaunch.onVisibility);
    window.removeEventListener('pagehide', appLaunch.onLeave);
    appLaunch = null;
  }
  function launchBookApp(bookId, silent) {
    var book = bookOf(bookId || state.book);
    var platform = appPlatform();
    if (!platform) {
      window.open(book.url, '_blank', 'noopener');
      return;
    }
    stopAppLaunch();
    var store = bookStoreUrl(book, platform);
    var target = '';
    var wait = 2200;
    if (book.appScheme) {
      target = book.appScheme;
    } else if (platform === 'android' && book.appLink && book.androidPackage) {
      target = androidAppIntent(book);
      wait = 1800;
    } else if (book.appLink) {
      target = book.appLink;
      wait = 1100;
    }
    if (!target) {
      if (store) window.location.href = store;
      return;
    }
    var launch = {};
    launch.onVisibility = function () { if (document.hidden) stopAppLaunch(); };
    launch.onLeave = function () { stopAppLaunch(); };
    launch.timer = setTimeout(function () {
      if (appLaunch !== launch) return;
      stopAppLaunch();
      if (store) window.location.href = store;
    }, wait);
    appLaunch = launch;
    document.addEventListener('visibilitychange', launch.onVisibility);
    window.addEventListener('pagehide', launch.onLeave);
    if (!silent) toast('Opening ' + book.name + ' app');
    try { window.location.href = target; } catch (e) { stopAppLaunch(); if (store) window.location.href = store; }
  }

  function openBooks() {
    var body = '<div class="wrap" style="padding-bottom:6px"><p class="muted" style="font-size:11.5px;margin:0 0 12px">' +
      'Preferred book. Where the feed carries odds from several books, this one is shown first.</p></div>' +
      BOOKS.map(function (b) {
        return '<button class="capper" style="width:calc(100% - 28px)" data-action="set-book" data-v="' + b.id + '">' +
          '<span class="face" style="width:32px;height:32px;background:' + b.color + ';font-size:10px">' + esc(b.short) + '</span>' +
          '<div class="capper-main"><div class="capper-name">' + esc(b.name) + '</div>' +
          '<div class="capper-meta">' + (b.id === state.book ? 'SELECTED' : 'Tap to select') + '</div></div>' +
          (b.id === state.book ? '<span class="badge b-green">ACTIVE</span>' : '<span class="badge b-neu">USE</span>') +
        '</button>';
      }).join('') +
      '<div class="wrap" style="margin-top:10px"><button class="btn wide primary" data-action="open-book-app" data-v="' +
        esc(bookOf(state.book).id) + '">' + esc(bookOpenLabel(bookOf(state.book))) + '</button></div>';
    state.sheet = { type: 'books' };
    openSheet(shell('Sportsbooks', 'Odds provider', body));
  }

  function openNotifications() {
    var evs = DK.store.events;
    var live = evs.filter(function (e) { return e.status.state === 'live'; });
    var moved = evs.filter(function (e) {
      var o = e.odds;
      return o && o.open && o.open.awaySpread != null && o.awaySpread != null && o.open.awaySpread !== o.awaySpread;
    }).slice(0, 8);
    var body = '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">PUSH ALERTS</h3>' +
        '<span class="badge b-cyan">' + prefsOnCount() + ' OF ' + PREF_ROWS.length + ' ON</span></div>' +
      PREF_ROWS.map(function (r) {
        return '<label class="pref-row">' +
          '<span class="pref-lbl">' + esc(r[1]) + '</span>' +
          '<input type="checkbox" class="pref-box" data-action="notif-toggle" data-key="' + r[0] + '"' +
            (state.notif[r[0]] ? ' checked' : '') + ' />' +
        '</label>';
      }).join('') +
      '<div class="wrap" style="margin-top:10px"><button class="btn wide primary" data-action="notif-save">SAVE PREFERENCES</button></div>' +
      '<div class="sec-head" style="padding:0 14px;margin-top:18px"><h3 class="sec-title">LIVE NOW</h3>' +
        '<span class="badge b-out">' + live.length + '</span></div>' +
      (live.length ? live.slice(0, 8).map(function (e) {
        return '<div class="trend-row" data-action="open-game" data-game="' + esc(e.id) + '" data-league="' +
          esc(e.league) + '" data-gtab="scout">' +
          '<div><div class="trend-name">' + esc(e.away.abbr) + ' ' + (e.away.score == null ? '' : e.away.score) +
            ' – ' + (e.home.score == null ? '' : e.home.score) + ' ' + esc(e.home.abbr) + '</div>' +
          '<div class="trend-meta">' + esc(DK.clockLabel(e.status)) + '</div></div>' +
          '<span class="badge b-mag">LIVE</span></div>';
      }).join('') : '<div class="empty">No games in play right now.</div>') +
      '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">LINE MOVES</h3>' +
        '<span class="badge b-gold">' + moved.length + '</span></div>' +
      (moved.length ? moved.map(function (e) {
        var o = e.odds;
        var d = o.awaySpread - o.open.awaySpread;
        return '<div class="trend-row" data-action="open-game" data-game="' + esc(e.id) + '" data-league="' +
          esc(e.league) + '" data-gtab="stats">' +
          '<div><div class="trend-name">' + esc(e.away.abbr) + ' @ ' +
            esc(e.home.abbr) + '</div>' +
          '<div class="trend-meta">' + esc(oddsLine(o.open.awaySpread)) + ' → ' + esc(oddsLine(o.awaySpread)) +
            ' · O/U ' + esc(o.total) + '</div></div>' +
          '<span class="trend-val ' + (d > 0 ? 'arrow-up' : 'arrow-down') + '" style="font-size:12px">' +
            (d > 0 ? '▲' : '▼') + Math.abs(d).toFixed(1) + '</span></div>';
      }).join('') : '<div class="empty">No line movement on the board.</div>');
    state.sheet = { type: 'notifications' };
    openSheet(shell('Alerts', 'Push preferences · live games · line moves', body));
  }

  function openProfile() {
    var body = '<div class="wrap" style="text-align:center;padding-bottom:8px">' +
        '<div class="avatar" style="width:62px;height:62px;font-size:20px;margin:0 auto 10px">DR</div>' +
        '<div style="font-size:16px;font-weight:900">degenking_rj</div>' +
        '<div class="muted" style="font-size:11px;font-weight:700">Live board · ' + esc(bookOf(state.book).name) + '</div></div>' +
      '<div class="kpi-grid">' +
        '<div class="kpi"><div class="kpi-k">Games tracked</div><div class="kpi-v">' + (DK.store.counts.total || 0) + '</div><div class="kpi-s">8 leagues</div></div>' +
        '<div class="kpi"><div class="kpi-k">Live now</div><div class="kpi-v" style="color:var(--red)">' + (DK.store.counts.live || 0) + '</div><div class="kpi-s">in play</div></div>' +
        '<div class="kpi"><div class="kpi-k">Poll interval</div><div class="kpi-v">' + pollText() + 's</div><div class="kpi-s">scores + odds</div></div>' +
        '<div class="kpi"><div class="kpi-k">My teams</div><div class="kpi-v" style="font-size:15px">' +
          esc(state.today.myTeams.join(', ') || 'none') + '</div><div class="kpi-s">shortcuts</div></div>' +
      '</div>' +
      '<div class="wrap" style="margin-top:14px;display:flex;flex-direction:column;gap:8px">' +
        '<button class="btn wide" data-action="open-books">PREFERRED SPORTSBOOK</button>' +
        '<button class="btn wide" data-action="toggle-live">' + (DK.store.live ? 'PAUSE LIVE UPDATES' : 'RESUME LIVE UPDATES') + '</button>' +
      '</div>';
    state.sheet = { type: 'profile' };
    openSheet(shell('Profile', 'Your board', body));
  }

  function openCapper(i) {
    var c = CAPPERS[i];
    if (!c) return;
    var body = '<div class="wrap" style="text-align:center;padding-bottom:8px">' +
        '<span class="face" style="width:56px;height:56px;font-size:16px;margin:0 auto 8px;background:' + c.color + '">' +
          esc(initials(c.name)) + '</span>' +
        '<div style="font-size:16px;font-weight:900">' + esc(c.name) + '</div>' +
        '<div class="muted" style="font-size:11px;font-weight:700">' + esc(c.handle) + ' · ' + esc(c.record) + '</div></div>' +
      '<div class="kpi-grid">' +
        '<div class="kpi"><div class="kpi-k">Units</div><div class="kpi-v" style="color:' +
          (c.units < 0 ? 'var(--red)' : 'var(--green)') + '">' + (c.units > 0 ? '+' : '') + c.units + 'u</div><div class="kpi-s">all time</div></div>' +
        '<div class="kpi"><div class="kpi-k">Win rate</div><div class="kpi-v">' + c.winRate + '%</div><div class="kpi-s">' + esc(c.record) + '</div></div>' +
        '<div class="kpi"><div class="kpi-k">ROI</div><div class="kpi-v">' + c.roi + '%</div><div class="kpi-s">per unit</div></div>' +
        '<div class="kpi"><div class="kpi-k">Recent</div><div class="kpi-v" style="font-size:15px">' +
          c.streak.slice(-4).join('').toUpperCase() + '</div><div class="kpi-s">last 4</div></div>' +
      '</div>' +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10.5px">Sample capper record for this build. Live grading needs a picks API.</p></div>';
    state.sheet = { type: 'capper' };
    openSheet(shell(esc(c.name), esc(c.handle), body));
  }

  function openAddTeam() {
    var seen = {}, opts = [];
    DK.store.events.forEach(function (e) {
      [e.away, e.home].forEach(function (t) {
        if (!t.abbr || seen[t.abbr]) return;
        seen[t.abbr] = 1;
        opts.push({ abbr: t.abbr, name: t.name || t.abbr, logo: t.logo, league: e.league });
      });
    });
    opts.sort(function (a, b) { return a.name.localeCompare(b.name); });
    var body = opts.length ? opts.slice(0, 80).map(function (o) {
      return '<div class="board-row tap" data-action="add-team-pick" data-v="' + esc(o.abbr) + '">' +
        '<span class="rank">' + leagueLogo(o.league, 'xs') + '</span>' +
        '<div class="who">' + logoImg(o.logo, 'mini-logo', o.abbr) +
        '<div><div class="who-name">' + esc(o.name) + '</div><div class="who-meta">' + esc(o.abbr) + '</div></div></div>' +
        '<span class="badge b-cyan">ADD</span></div>';
    }).join('') : '<div class="empty">No teams on the board yet.</div>';
    state.sheet = { type: 'add-team' };
    openSheet(shell('Add a team', 'Shortcuts for the Today board', body));
  }

  /* ------------------------------------------------------------------ ROUTER */
  var VIEWS = {
    today: viewToday, feed: viewFeed, sports: viewSports,
    stats: viewStats, plus: viewPlus, cappers: viewCappers, bets: viewBets
  };

  var lastViewHtml = null;
  var lastViewTab = null;

  /* A poll usually changes only a clock, a score or a price. Replacing the
     whole HTML for that threw away every logo and canvas on the page, which
     re-decoded and redrew them every 2.5s. morphHtml() patches the existing
     DOM in place, so everything that did not change keeps its node. */
  function morphAttrs(cur, next) {
    var i, attr;
    for (i = cur.attributes.length - 1; i >= 0; i--) {
      attr = cur.attributes[i];
      /* A canvas bitmap size lives in these two attributes and is set by the
         chart code, not by the markup. Never clear it. */
      if (cur.tagName === 'CANVAS' && (attr.name === 'width' || attr.name === 'height')) continue;
      if (!next.hasAttribute(attr.name)) cur.removeAttribute(attr.name);
    }
    for (i = 0; i < next.attributes.length; i++) {
      attr = next.attributes[i];
      if (cur.getAttribute(attr.name) !== attr.value) cur.setAttribute(attr.name, attr.value);
    }
  }

  function morphEl(cur, next) {
    var tag = cur.tagName;
    morphAttrs(cur, next);
    if (tag === 'CANVAS') return;
    if (tag === 'INPUT') {
      var want = next.getAttribute('value') || '';
      if (cur !== document.activeElement && cur.value !== want) cur.value = want;
      return;
    }
    if (tag === 'TEXTAREA') {
      var tv = next.textContent || '';
      if (cur !== document.activeElement && cur.value !== tv) cur.value = tv;
      return;
    }
    if (tag === 'SELECT') {
      morphChildren(cur, next);
      if (cur !== document.activeElement && cur.value !== next.value) cur.value = next.value;
      return;
    }
    morphChildren(cur, next);
  }

  function morphChildren(cur, next) {
    var c = cur.firstChild;
    var n = next.firstChild;
    while (n) {
      var nNext = n.nextSibling;
      if (!c) {
        cur.appendChild(document.importNode(n, true));
      } else if (c.nodeType !== n.nodeType || (c.nodeType === 1 && c.tagName.toUpperCase() !== n.tagName.toUpperCase())) {
        var fresh = document.importNode(n, true);
        cur.replaceChild(fresh, c);
        c = fresh;
      } else if (n.nodeType === 1) {
        morphEl(c, n);
      } else if (n.nodeType === 3 && c.nodeValue !== n.nodeValue) {
        c.nodeValue = n.nodeValue;
      }
      c = c ? c.nextSibling : null;
      n = nNext;
    }
    while (c) {
      var cNext = c.nextSibling;
      cur.removeChild(c);
      c = cNext;
    }
  }

  function morphHtml(container, html) {
    var tpl = document.createElement('template');
    if (!tpl.content) { container.innerHTML = html; return; }
    tpl.innerHTML = html;
    morphChildren(container, tpl.content);
  }

  function render() {
    persistSlip();
    var viewHtml = (VIEWS[state.tab] || viewToday)();
    /* The 2.5s poll calls this even when the day on screen did not move.
       Identical HTML is not written at all. New HTML for the same tab is
       patched into the existing nodes, so logos and charts stay in place. */
    var sameView = viewHtml === lastViewHtml;
    var sameTab = lastViewTab === state.tab && lastViewHtml !== null;
    lastViewTab = state.tab;
    if (!sameView) {
      lastViewHtml = viewHtml;
      if (sameTab) morphHtml(mainEl, viewHtml);
      else mainEl.innerHTML = viewHtml;
    }
    Array.prototype.forEach.call(tabbarEl.querySelectorAll('.tab'), function (b) {
      b.classList.toggle('active', b.dataset.tab === state.tab);
    });
    var bs = document.getElementById('bookShort');
    if (bs) bs.textContent = bookOf(state.book).short;
    var dot = document.querySelector('#bookBadge .bk-dot');
    if (dot) {
      dot.style.background = bookOf(state.book).color;
      dot.style.boxShadow = '0 0 8px ' + bookOf(state.book).color;
    }
    updateSync();
    renderTicker();
    renderSlipDrawer();
    if (!sameView) mountCharts(mainEl);
    prefetchForTab();
  }

  function softRender() {
    var active = document.activeElement;
    var id = active && active.id;
    var pos = null, posEnd = null;
    try { pos = active && active.selectionStart; posEnd = active && active.selectionEnd; } catch (e) {}
    render();
    if (id) {
      var el = document.getElementById(id);
      /* The morph keeps the same focused node in place. Refocusing it on every
         poll makes a phone scroll or open the keyboard again, so only touch
         focus when the node was actually replaced, and never scroll to it. */
      if (el && el !== active) {
        try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) {} }
        try {
          if (pos != null) {
            var end = posEnd != null ? posEnd : pos;
            if (el.setSelectionRange) el.setSelectionRange(pos, end);
            else { el.selectionStart = pos; el.selectionEnd = end; }
          }
        } catch (e) {}
      }
    }
  }

  function updateSync() {
    var at = DK.store.boardAt;
    var txt = !navigator.onLine || DK.store.boardError
      ? (at ? 'last synced ' + DK.relative(at) + ' · unavailable' : 'feed unavailable')
      : (at ? 'synced ' + DK.relative(at) : 'syncing');
    Array.prototype.forEach.call(document.querySelectorAll('.js-sync'), function (el) {
      el.textContent = txt;
    });
    if (syncChip) {
      syncChip.innerHTML = '<i class="' + (DK.store.live ? 'on' : '') + '"></i>' + txt;
    }
  }

  /* Boxing is a league card too, so it carries the same structure as the rest
     of the grid. Its event count only exists when Boxerbook is connected. */
  function boxingCardHTML() {
    var bx = state.boxing || {};
    var classes = 35;
    var cap = bx.error ? 'Boxing feed unavailable right now'
      : bx.loading ? 'Loading boxing data'
      : 'Rankings, fighters & upcoming cards';
    var slip = bx.error ? 'Tap to try the feed again' : 'Men’s & women’s divisions · photos';
    return '<button class="league-card" data-action="boxing-hub">' +
      '<div class="lc-top">' +
        '<span class="lg-logo is-mono lg-card" style="background:#ffc53d">BOX</span>' +
        '<span class="lc-name">BOXING</span>' +
        '<span class="lc-slips">' + (bx.eventCount != null ? bx.eventCount + ' cards' : '') + '</span>' +
      '</div>' +
      '<div class="lc-nums">' +
        '<div class="n-up"><b>' + classes + '</b><em>classes</em></div>' +
        '<div class="n-up"><b>' + (bx.eventCount != null ? bx.eventCount : (bx.error ? '—' : '…')) + '</b><em>events</em></div>' +
      '</div>' +
      '<div class="lc-cap">' + esc(cap) + '</div>' +
      '<div class="lc-slip">' + esc(slip) + '</div>' +
    '</button>';
  }

  function loadBoxingSummary() {
    if (state.boxing) return;
    state.boxing = { loading: true };
    DK.API.boxingSchedule().then(function (d) {
      state.boxing = { eventCount: (d.events || []).length };
    }).catch(function (err) {
      state.boxing = { error: err.message || 'unavailable' };
    }).then(function () {
      if (state.tab === 'sports' || state.tab === 'today') softRender();
    });
  }

  function prefetchForTab() {
    if (state.tab === 'sports' || state.tab === 'today') loadBoxingSummary();
    if (state.tab === 'stats' && state.stats.mode === 'players') {
      var needKey = state.stats.league + ':' + state.stats.stat;
      if (state.stats.leadersKey !== needKey && !state.stats.leadersLoading) {
        setTimeout(loadStatsLeaders, 0);
      }
    }
    if (state.tab === 'feed') {
      var need = state.feed.league === 'all' ? DK.LEAGUE_IDS.slice(0, 4) : [state.feed.league];
      need.forEach(function (l) {
        if (DK.store.news[l]) return;
        DK.loadNews(l).then(function () { if (state.tab === 'feed') softRender(); }).catch(function () {});
      });
    }
    if (state.tab === 'sports' || (state.tab === 'stats' && state.stats.mode === 'teams')) {
      var lg = state.tab === 'sports' ? state.sports.standingsLeague : state.stats.league;
      if (!DK.store.standings[lg]) {
        DK.loadStandings(lg).then(function () {
          if (state.tab === 'sports' || state.tab === 'stats') softRender();
        }).catch(function () {});
      }
    }
    if (state.tab === 'today') {
      var l2 = state.today.league === 'all' ? 'nba' : state.today.league;
      if (!DK.store.news[l2]) {
        DK.loadNews(l2).then(function () { if (state.tab === 'today') softRender(); }).catch(function () {});
      }
    }
  }

  /* Save the Slip Hub page before moving to another tab. Filters, expanded
     game cards and the hub sub-tab already live in state.slipHub; this keeps
     the page scroll and an open DraftKings props or market-book sheet too. */
  function rememberSlipHubPage() {
    var mem = state.hubReturn;
    mem.valid = true;
    mem.scrollY = window.scrollY || window.pageYOffset || document.documentElement.scrollTop || 0;
    var s = state.sheet;
    if (s && (s.type === 'props' || s.type === 'dkmarkets' || s.type === 'saved-slips')) {
      mem.sheet = s;
      var body = sheetEl.querySelector('.sheet-body');
      mem.sheetScroll = body ? body.scrollTop : 0;
    } else {
      mem.sheet = null;
      mem.sheetScroll = 0;
    }
  }

  function restoreSlipHubPage() {
    var mem = state.hubReturn;
    if (!mem.valid || !mem.sheet) return;
    var s = mem.sheet;
    if (s.type === 'dkmarkets' && !emFindEvent(s.id)) { mem.sheet = null; return; }
    if (watchedGameId) { DK.unwatchGame(watchedGameId); watchedGameId = null; }
    stopTailPoll();
    stopDkPoll();
    state.propDetail = null;
    state.sheet = s;
    sheetTransitionHistory(s);
    state.sheetActive = s;
    sheetEl.__sig = null;
    sheetEl.innerHTML = '';
    if (s.type === 'props') {
      renderProps(false);
      var body = sheetEl.querySelector('.sheet-body');
      if (body) body.scrollTop = mem.sheetScroll || 0;
      if (s.loading) loadProps();
      else if (!s.error) {
        startDkPoll(s);
        if (s.dkGames && s.dkGames.length) {
          dkPrices(s.league, s.dkGames).then(function () {
            if (state.sheet === s && s.type === 'props') renderProps(true);
          }).catch(function () {});
        }
      }
    } else if (s.type === 'dkmarkets') {
      var ev = DK.findEvent(s.id);
      if (ev && EXTRA_PROP_BOOKS[s.book || 'dk']) loadXMarkets(ev, s.book, false);
      renderDkMarketsSheet(false);
      var body2 = sheetEl.querySelector('.sheet-body');
      if (body2) body2.scrollTop = mem.sheetScroll || 0;
      if (ev) {
        if (!state.slipHub.markets[ev.id]) loadHubProps(ev, false, true);
        else if (!state.slipHub.loading[ev.id]) loadHubProps(ev, true, true);
      }
    } else if (s.type === 'saved-slips') {
      renderSavedSlipsSheet(false);
      var body3 = sheetEl.querySelector('.sheet-body');
      if (body3) body3.scrollTop = mem.sheetScroll || 0;
    }
    sheetRoot.classList.add('open');
    sheetRoot.setAttribute('aria-hidden', 'false');
    sheetRoot.setAttribute('data-sheet', s.type);
  }

  function setTab(tab) {
    var wasHub = state.tab === 'plus';
    var leavingHub = wasHub && tab !== 'plus';
    var enteringHub = !wasHub && tab === 'plus';
    if (leavingHub) rememberSlipHubPage();
    state.tab = tab;
    closeSheetAll();
    render();
    if (enteringHub) {
      restoreSlipHubPage();
      window.scrollTo(0, state.hubReturn.valid ? (state.hubReturn.scrollY || 0) : 0);
    } else {
      window.scrollTo(0, 0);
    }
    startHubPropTimer();
    hubEnsureDetails();
  }

  /* ------------------------------------------------------------------ EVENTS */
  document.addEventListener('click', function (e) {
    if (!e.target || !e.target.closest) return;
    var el = e.target.closest('[data-action]');
    if (!el) return;
    if (el.tagName === 'A') return;
    var a = el.dataset.action;
    var v = el.dataset.v;

    switch (a) {
      case 'tab': setTab(el.dataset.tab); break;
      case 'close-sheet': closeSheet(); break;
      case 'sheet-back': closeSheet(); break;
      case 'open-compare':
        openCompare(el.dataset.league, el.dataset.game, el.dataset.away, el.dataset.home);
        break;
      case 'compare-retry':
        if (state.sheet && state.sheet.type === 'compare') {
          openCompare(state.sheet.league, state.sheet.id, state.sheet.a, state.sheet.b);
        }
        break;
      case 'open-line-moves': openLineMoves(); break;
      case 'lk-toggle': {
        /* A disclosure inside a sheet: swap the attribute and the rows it
           controls, so the card opens in place without re-rendering the page
           and throwing away the reader's scroll position. */
        var wasOpen = el.getAttribute('aria-expanded') === 'true';
        el.setAttribute('aria-expanded', wasOpen ? 'false' : 'true');
        var controlled = document.getElementById(el.getAttribute('aria-controls'));
        if (controlled) controlled.classList.toggle('on', !wasOpen);
        break;
      }
      case 'toast-undo': {
        var undoFn = toast._action;
        clearTimeout(toast._t);
        toastEl.classList.remove('show', 'has-action');
        toast._action = null;
        if (undoFn) undoFn();
        break;
      }
      case 'toggle-pin': {
        var pKind = el.dataset.kind === 'team' ? 'team' : 'player';
        var pLeague = el.dataset.league || '';
        var pId = el.dataset.id || '';
        if (!pId || !pLeague) break;
        var pKey = pinKeyOf(pKind, pLeague, pId);
        var pIdx = -1;
        state.pins.forEach(function (p, i) { if (pinKeyOf(p.kind, p.league, p.id) === pKey) pIdx = i; });
        if (pIdx >= 0) {
          state.pins.splice(pIdx, 1);
          toast('Unpinned ' + (el.dataset.name || ''));
        } else {
          state.pins.push({ kind: pKind, id: String(pId), league: pLeague, name: el.dataset.name || '', abbr: el.dataset.abbr || '' });
          toast('Pinned to Today · ' + (el.dataset.name || ''));
        }
        savePins();
        render();
        if (state.sheet && state.sheet.type === 'team') renderTeamSheet(true);
        if (state.sheet && state.sheet.type === 'player') renderPlayerSheet();
        if (state.sheet && state.sheet.type === 'entity-market') renderEntityMarketSheet(true);
        break;
      }
      case 'open-pinned': {
        var opKind = el.dataset.kind === 'team' ? 'team' : 'player';
        var opId = el.dataset.id || '';
        var opLeague = el.dataset.league || '';
        var opName = el.dataset.name || '';
        if (!opId || !opLeague) break;
        if (opKind === 'team') openEntityMarket('team', opLeague, opId, opName, el.dataset.abbr || '');
        else openEntityMarket('player', opLeague, opId, opName, '');
        break;
      }
      case 'em-acc-toggle': {
        var accSec = el.dataset.sec;
        if (!accSec || EM_BOARD_OPEN[accSec] == null) break;
        EM_BOARD_OPEN[accSec] = !EM_BOARD_OPEN[accSec];
        if (state.sheet && state.sheet.type === 'entity-market') renderEntityMarketSheet(true);
        break;
      }
      case 'today-league':
        if (v === 'ufc') { openUfc('hub'); break; }
        state.today.league = v;
        state.today.open = (v && v !== 'all') ? v : null;
        saveUiState({ sport: v || 'all' });
        render();
        break;
      case 'board-prev': stepBoard(-1); break;
      case 'board-next': stepBoard(1); break;
      case 'board-today':
        if (state.today.date) goToDate(ymd(new Date()));
        break;
      case 'board-reload':
        goToDate(state.today.date || ymd(new Date()));
        break;
      case 'today-league-open':
        if (v === 'ufc') { openUfc('hub'); break; }
        state.today.open = state.today.open === v ? null : v;
        render();
        break;
      case 'boxing-hub': openBoxing('hub'); break;
      case 'boxing-back':
        if (state.sheet && state.sheet.previous) { state.sheet = state.sheet.previous; renderBoxing(true); }
        break;
      case 'boxing-tab': {
        var sb = state.sheet;
        if (sb && sb.type === 'boxing') {
          if (sb.page === 'hub') sb.htab = v;
          else if (sb.page === 'fighter') sb.ftab = v;
          else if (sb.page === 'fight') sb.rtab = v;
          renderBoxing(false);
        }
        break;
      }
      case 'boxing-publisher': {
        var sd = state.sheet;
        if (sd && sd.type === 'boxing' && sd.page === 'division' && sd.pub !== v) {
          sd.pub = v;
          loadBoxing(sd);
        }
        break;
      }
      case 'boxing-division': openBoxing('division', el.dataset.id, null, { divisionName: el.dataset.name }); break;
      case 'boxing-event':
        if (state.sheet && state.sheet.page === 'hub' && state.sheet.data && state.sheet.data.schedule && state.sheet.data.schedule.data) {
          var boxingEvent = (state.sheet.data.schedule.data.events || [])[Number(el.dataset.index)];
          if (boxingEvent) openBoxing('event', '', boxingEvent);
        }
        break;
      case 'boxing-fighter': openBoxing('fighter', el.dataset.id, null, { name: el.dataset.name || '' }); break;
      case 'boxing-fight': openBoxing('fight', el.dataset.id); break;
      case 'boxing-more-results':
        if (state.sheet && state.sheet.page === 'hub') {
          state.sheet.resultsLimit = (state.sheet.resultsLimit || 12) + 12;
          renderBoxing(true);
        }
        break;
      case 'boxing-more':
        if (state.sheet && state.sheet.page === 'fighter') loadBoxing(state.sheet, Number(el.dataset.offset));
        break;
      case 'boxing-retry':
        if (state.sheet && state.sheet.type === 'boxing') loadBoxing(state.sheet);
        break;
      case 'ufc-back':
        if (state.sheet && state.sheet.previous) { state.sheet = state.sheet.previous; renderUfc(true); }
        break;
      case 'ufc-hub': openUfc('hub'); break;
      case 'ufc-tab': {
        var su = state.sheet;
        if (su && su.type === 'ufc') {
          if (su.page === 'hub') su.htab = v;
          else if (su.page === 'fighter') su.ftab = v;
          else if (su.page === 'fight') su.rtab = v;
          renderUfc(false);
        }
        break;
      }
      case 'ufc-more-results':
        if (state.sheet && state.sheet.page === 'hub') {
          state.sheet.resultsLimit = (state.sheet.resultsLimit || 12) + 12;
          renderUfc(true);
        }
        break;
      case 'ufc-division': openUfc('division', el.dataset.id, '', el.dataset.name); break;
      case 'ufc-event': openUfc('event', el.dataset.id); break;
      case 'ufc-fighter': openUfc('fighter', el.dataset.id, '', el.dataset.name); break;
      case 'ufc-fight': openUfc('fight', el.dataset.id, el.dataset.event); break;
      case 'ufc-retry':
        if (state.sheet && state.sheet.type === 'ufc') loadUfc(state.sheet);
        break;
      case 'open-book-site':
        launchBookApp(state.book);
        break;
      case 'open-book-app':
        launchBookApp(v);
        break;
      case 'today-status':
        state.today.status = v;
        state.today.statusPicked = true;
        render();
        break;
      case 'today-team': {
        var idxT = state.today.selected.indexOf(v);
        if (idxT === -1) state.today.selected.push(v);
        else state.today.selected.splice(idxT, 1);
        render();
        break;
      }
      case 'clear-teams':
        state.today.selected = [];
        render();
        break;
      case 'add-team': openAddTeam(); break;
      case 'add-team-pick':
        if (state.today.myTeams.indexOf(v) === -1) state.today.myTeams.push(v);
        if (state.today.selected.indexOf(v) === -1) state.today.selected.push(v);
        saveTeams(); closeSheetAll(); render();
        break;
      case 'today-search': runSearch(state.today.q, state.today.league); break;
      case 'refresh':
        DK.refreshBoard(state.today.date)
          .then(function () { toast('Board refreshed'); })
          .catch(function (err) { toast('Feed error: ' + err.message); });
        break;
      case 'toggle-live':
        DK.setLive(!DK.store.live);
        toast(DK.store.live ? 'Live updates on' : 'Live updates paused');
        softRender();
        break;
      case 'open-game': openGame(el.dataset.game, el.dataset.league, el.dataset.gtab, el.dataset.name); break;
      case 'game-tab':
        if (state.sheet && state.sheet.type === 'game') {
          state.sheet.tab = gameTab(v);
          if (el.dataset.sub) {
            state.sheet.gsub = state.sheet.gsub || {};
            state.sheet.gsub[state.sheet.tab] = el.dataset.sub;
          }
          renderGameSheet(true);
        }
        break;
      case 'game-tf':
        if (state.sheet && state.sheet.type === 'game') {
          state.sheet.tf = GAME_TF.indexOf(v) >= 0 ? v : 'Season';
          /* The window belongs to the team analysis, so the tap lands there
             instead of moving a highlight with nothing under it. */
          if (gameTab(state.sheet.tab) !== 'team') state.sheet.tab = 'team';
          renderGameSheet(true);
        }
        break;
      case 'game-sub':
        if (state.sheet && state.sheet.type === 'game') {
          state.sheet.gsub = state.sheet.gsub || {};
          state.sheet.gsub[el.dataset.tab] = v;
          renderGameSheet(true);
        }
        break;
      case 'fold-card':
        if (el.parentNode) el.parentNode.classList.toggle('closed');
        el.setAttribute('aria-expanded', el.parentNode && el.parentNode.classList.contains('closed') ? 'false' : 'true');
        break;
      case 'market-team':
        if (state.sheet && state.sheet.type === 'game') {
          state.sheet.mteam = v === 'b' ? 'b' : 'a';
          renderGameSheet(true);
        }
        break;
      case 'h2h-toggle':
        if (state.sheet && state.sheet.type === 'game' && state.sheet.h2h) {
          var hs = state.sheet;
          hs.h2h.open = !hs.h2h.open;
          if (hs.h2h.open) h2hLoad(hs);
          renderGameSheet(true);
        }
        break;
      case 'h2h-tab':
        if (state.sheet && state.sheet.type === 'game' && state.sheet.h2h) {
          state.sheet.h2h.tab = v;
          renderGameSheet(true);
        }
        break;
      case 'h2h-retry':
        if (state.sheet && state.sheet.type === 'game' && state.sheet.h2h) {
          state.sheet.h2h.data = null;
          state.sheet.h2h.error = null;
          h2hLoad(state.sheet);
          renderGameSheet(true);
        }
        break;
      case 'game-roster-toggle':
        if (state.sheet && state.sheet.type === 'game') {
          var expandedTeams = state.sheet.rosterExpanded || (state.sheet.rosterExpanded = {});
          var currentlyOpen = expandedTeams[el.dataset.id];
          /* Football teams start expanded, so the first tap must collapse
             them instead of setting the map to true again. */
          if (currentlyOpen === undefined) currentlyOpen = isFootballLeague(state.sheet.league);
          expandedTeams[el.dataset.id] = !currentlyOpen;
          renderGameSheet(true);
        }
        break;
      case 'game-roster-retry':
        if (state.sheet && state.sheet.type === 'game' && state.sheet.rosterData) {
          delete state.sheet.rosterData[el.dataset.id];
          renderGameSheet(true);
        }
        break;
      case 'game-retry':
        if (state.sheet && state.sheet.type === 'game') {
          var sg = state.sheet;
          sg.error = null; sg.loading = true;
          renderGameSheet(true);
          DK.refreshGame(sg.league, sg.id)
            .then(function () { sg.loading = false; renderGameSheet(true); })
            .catch(function (err) { sg.loading = false; sg.error = err.message; renderGameSheet(true); });
        }
        break;
      case 'sports-league': openLeague(v); break;
      case 'league-today':
        state.today = {
          league: v,
          status: state.today.status === 'all' ? 'live' : state.today.status,
          q: '',
          open: v,
          myTeams: state.today.myTeams,
          selected: state.today.selected,
          date: state.today.date,
          loading: state.today.loading
        };
        setTab('today');
        break;
      case 'sports-standings':
        state.sports.standingsLeague = v;
        saveUiState({ standingsSport: v });
        render();
        break;
      case 'open-stats-teams':
        state.stats.mode = 'teams';
        setTab('stats');
        break;
      case 'open-team':
        openTeam(el.dataset.league || (state.sheet && state.sheet.league) || 'nba',
          el.dataset.id, el.dataset.abbr, el.dataset.name);
        break;
      case 'team-tab':
        if (state.sheet && state.sheet.type === 'team') {
          state.sheet.tab = v;
          renderTeamSheet();
        }
        break;
      case 'team-retry':
        if (state.sheet && state.sheet.type === 'team') {
          var ts = state.sheet;
          ts.error = null; ts.loading = true;
          renderTeamSheet();
          DK.API.team(ts.league, ts.id).then(function (data) {
            if (state.sheet !== ts) return;
            ts.loading = false; ts.data = data; ts.error = null;
            renderTeamSheet();
          }).catch(function (err) {
            if (state.sheet !== ts) return;
            ts.loading = false; ts.error = err.message;
            renderTeamSheet();
          });
        }
        break;
      case 'player-tab':
        if (state.sheet && state.sheet.type === 'player' && state.sheet.data) {
          state.sheet.tab = v;
          renderPlayerSheet();
        }
        break;
      case 'open-league':
        openLeague(el.dataset.league || (state.sheet && state.sheet.league) || 'nba');
        break;
      case 'open-divisions':
        openDivisions(el.dataset.league || (state.sheet && state.sheet.league) || 'nba', el.dataset.id || '');
        break;
      case 'open-bracket':
        openBracket();
        break;
      case 'stats-mode':
        state.stats.mode = v;
        render();
        if (v === 'teams' && !DK.store.standings[state.stats.league]) {
          DK.loadStandings(state.stats.league)
            .then(function () { if (state.tab === 'stats') softRender(); })
            .catch(function () {});
        }
        break;
      case 'stats-cat':
        state.stats.cat = v;
        render();
        break;
      case 'stats-cat-cycle': {
        var cats = ['general', 'offense', 'defense'];
        var ci = cats.indexOf(state.stats.cat);
        state.stats.cat = cats[(ci + 1) % cats.length];
        toast('Stat filter: ' + state.stats.cat.toUpperCase());
        render();
        break;
      }
      case 'stats-filters':
        openStatFilters();
        break;
      case 'open-stat-key':
        openStatKey();
        break;
      case 'open-props':
        openProps({
          scope: el.dataset.game ? 'matchup' : 'board',
          league: el.dataset.league || (state.sheet && state.sheet.league) || state.stats.league,
          gameId: el.dataset.game || (state.sheet && state.sheet.type === 'game' ? state.sheet.id : null),
          title: el.dataset.title || 'Player props',
          sub: el.dataset.sub || ''
        });
        break;
      case 'open-team-props':
        openProps({
          scope: 'team',
          league: (state.sheet && state.sheet.league) || state.stats.league,
          teamId: el.dataset.id,
          teamAbbr: el.dataset.abbr || '',
          title: (el.dataset.abbr || 'Team') + ' props',
          sub: 'Graded from every game log on the roster'
        });
        break;
      case 'open-player-props':
        openProps({
          scope: 'player',
          league: (state.sheet && state.sheet.league) || state.stats.league,
          players: [{
            id: el.dataset.id,
            name: el.dataset.name || '',
            team: el.dataset.team || '',
            teamId: el.dataset.teamId || '',
            opponent: el.dataset.opp || ''
          }],
          title: (el.dataset.name || 'Player') + ' props',
          sub: 'Graded from the last ten games'
        });
        break;
      case 'open-prop':
        openPropDetail(el.dataset.player, el.dataset.label, el.dataset.id, el.dataset.game);
        break;
      case 'prop-player': {
        var psel = state.sheet;
        if (psel && psel.type === 'props') {
          rememberSheetScroll(psel);
          psel.selKey = el.dataset.key || '';
          psel.selPid = el.dataset.player || '';
          psel.cat = 'all';
          psel.focusNext = 'player';
          if (psel.pdataErr && psel.selPid) delete psel.pdataErr[psel.selPid];
          renderProps();
          restoreSheetScrollFor(sheetNavKey(psel));
        }
        break;
      }
      case 'prop-players':
        propsBackToList();
        break;
      case 'prop-cat':
        if (state.sheet && state.sheet.type === 'props') {
          state.sheet.cat = el.dataset.v || 'all';
          renderProps(true);
        }
        break;
      case 'props-retry':
        if (state.sheet && state.sheet.type === 'props') {
          state.sheet.loading = true;
          state.sheet.error = null;
          renderProps();
          loadProps();
        }
        break;
      case 'props-all':
        if (state.sheet && state.sheet.type === 'props' && state.sheet.list) {
          var allBody = state.sheet.list.map(propRow).join('');
          openSheet(shell(esc(state.sheet.title), 'All ' + state.sheet.list.length + ' graded props', '<div class="wrap"><p class="muted">' +
            'Lines and prices are DraftKings quotes from ESPN\'s odds feed.' +
            ' Availability is not confirmed; check official lineups.</p></div>' + allBody));
        }
        break;
      case 'prop-quick-add': {
        var qs = state.sheet;
        if (!qs || qs.type !== 'props' || !qs.list) break;
        var qp = null;
        for (var qi = 0; qi < qs.list.length; qi++) {
          var qx = qs.list[qi];
          if (qx.playerId === el.dataset.id && qx.gameId === el.dataset.game && qx.label === el.dataset.label) { qp = qx; break; }
        }
        if (!qp) { toast('That prop is no longer on the board'); break; }
        addPropLeg(qp, el.dataset.side === 'under' ? 'under' : 'over', el);
        break;
      }
      case 'stats-cat-pick':
        state.stats.cat = v;
        closeSheetAll();
        render();
        break;
      case 'stats-league': {
        state.stats.league = v;
        saveUiState({ statsSport: v });
        state.stats.results = null;
        state.stats.q = '';
        /* A new league ranks by its own stats, so reset to that league's first
           category and drop the cached board. */
        var firstStat = statsForLeague(v)[0][0];
        state.stats.stat = firstStat;
        state.stats.leaders = null;
        state.stats.leadersKey = null;
        render();
        if (state.stats.mode === 'teams') {
          DK.loadStandings(v).then(function () { if (state.tab === 'stats') softRender(); }).catch(function () {});
        }
        break;
      }
      case 'stats-stat':
        state.stats.stat = v;
        state.stats.results = null;
        state.stats.q = '';
        state.stats.leaders = null;
        state.stats.leadersKey = null;
        loadStatsLeaders();
        break;
      case 'stats-clear-search':
        state.stats.results = null;
        state.stats.q = '';
        state.stats.leadersKey = null;
        render();
        break;
      case 'stats-find': {
        var inp = document.getElementById('statsSearch');
        runSearch(inp ? inp.value : state.stats.q, state.stats.league);
        break;
      }
      case 'open-player':
        openPlayer(el.dataset.id, el.dataset.league || (state.sheet && state.sheet.league) || (state.stats && state.stats.league) || 'nba', el.dataset.name);
        break;
      case 'open-athlete':
        openPlayer(el.dataset.id, el.dataset.league || (state.sheet && state.sheet.league) || (state.stats && state.stats.league) || 'nba', el.dataset.name);
        break;
      case 'open-entity-market':
        openEntityMarket(el.dataset.kind, el.dataset.league, el.dataset.id, el.dataset.name, el.dataset.abbr, el.dataset.stat || '');
        break;
      case 'ii-player': {
        var iis = state.sheet;
        if (iis && (iis.type === 'game' || iis.type === 'team')) {
          iiSelect(iis, el.dataset.league, el.dataset.team, el.dataset.event, el.dataset.player);
          iiRefresh(iis);
        }
        break;
      }
      case 'ii-retry': {
        var iir = state.sheet;
        if (iir && (iir.type === 'game' || iir.type === 'team')) {
          iiRetry(iir, el.dataset.league, el.dataset.team, el.dataset.event, el.dataset.player);
        }
        break;
      }
      case 'em-deep': {
        var ems = state.sheet;
        if (!ems || ems.type !== 'entity-market') break;
        if (ems.kind === 'matchup') openGame(ems.id, ems.league, 'matchup', ems.name || '');
        else if (ems.kind === 'team') openTeam(ems.league, ems.id, ems.teamAbbr || (ems.entity && ems.entity.abbr) || '', ems.name || (ems.entity && ems.entity.name) || '');
        else openPlayer(ems.id, ems.league, ems.name || (ems.entity && ems.entity.name) || '');
        break;
      }
      case 'em-tf':
        if (state.sheet && state.sheet.type === 'entity-market') {
          state.sheet.tf = v || 'L10';
          if (state.sheet.tf === 'Venue' && !state.sheet.venue) state.sheet.venue = state.sheet.teamIsHome ? 'home' : 'away';
          saveUiState({ tf: state.sheet.tf });
          renderEntityMarketSheet(true);
        }
        break;
      case 'em-venue':
        if (state.sheet && state.sheet.type === 'entity-market') {
          state.sheet.venue = v === 'home' ? 'home' : 'away';
          state.sheet.tf = 'Venue';
          renderEntityMarketSheet(true);
        }
        break;
      case 'em-stat':
        if (state.sheet && state.sheet.type === 'entity-market') {
          state.sheet.stat = v || emDefaultStat(state.sheet.kind, state.sheet.league);
          state.sheet.side = 'over';
          state.sheet.line = null;
          state.sheet.lineManual = false;
          renderEntityMarketSheet(true);
        }
        break;
      case 'em-side':
        if (state.sheet && state.sheet.type === 'entity-market') {
          state.sheet.side = v === 'under' ? 'under' : 'over';
          renderEntityMarketSheet(true);
        }
        break;
      case 'em-view':
        if (state.sheet && state.sheet.type === 'entity-market') {
          state.sheet.view = v === 'all' ? 'all' : 'chart';
          renderEntityMarketSheet(true);
        }
        break;
      case 'em-situ':
        if (state.sheet && state.sheet.type === 'entity-market') {
          state.sheet.situ = (v === 'close' || v === 'fullmin') ? v : 'all';
          saveUiState({ situ: state.sheet.situ });
          renderEntityMarketSheet(true);
        }
        break;
      case 'em-step':
        if (state.sheet && state.sheet.type === 'entity-market') {
          var es = state.sheet;
          var evw = emView(es);
          var erungs = evw.rungs || [];
          var eidx = (evw.rungIndex || 0) + (Number(el.dataset.d) || 0);
          var enext = erungs[Math.max(0, Math.min(erungs.length - 1, eidx))];
          if (enext) {
            es.line = enext.line;
            es.lineManual = Math.abs(enext.line - evw.ctx.mainLine) >= 0.01;
            renderEntityMarketSheet(true);
          }
        }
        break;
      case 'em-step-reset':
        if (state.sheet && state.sheet.type === 'entity-market') {
          state.sheet.line = null;
          state.sheet.lineManual = false;
          renderEntityMarketSheet(true);
        }
        break;
      case 'em-setline':
        if (state.sheet && state.sheet.type === 'entity-market') {
          var els = state.sheet;
          var ln = Number(el.dataset.line);
          if (isFinite(ln)) {
            var vctx = emMarketContext(els, els.stat);
            if (Math.abs(ln - vctx.mainLine) < 0.01) { els.line = null; els.lineManual = false; }
            else { els.line = ln; els.lineManual = true; }
            els.view = 'chart';
            renderEntityMarketSheet(true);
          }
        }
        break;
      case 'em-open-stat':
        if (state.sheet && state.sheet.type === 'entity-market') {
          state.sheet.stat = el.dataset.stat || emDefaultStat(state.sheet.kind, state.sheet.league);
          state.sheet.side = 'over';
          state.sheet.line = null;
          state.sheet.lineManual = false;
          state.sheet.view = 'chart';
          renderEntityMarketSheet(true);
        }
        break;
      case 'em-rung-add': {
        var rGame = el.dataset.game;
        var rEv = emFindEvent(rGame);
        var rOdds = Number(el.dataset.odds);
        if (!rEv || !isFinite(rOdds) || rOdds === 0 || Math.abs(rOdds) > 1500) { toast('That price is no longer available'); break; }
        var rBook = el.dataset.book || 'dk';
        var rMkey = el.dataset.mkey || '';
        if (window.DK) {
          var rLow = String(rMkey || '').toLowerCase();
          var rLocked = (DK.eventSuspended && DK.eventSuspended(rEv)) ||
            (DK.selectionSuspended && DK.selectionSuspended({ odds: rOdds })) ||
            ((rLow === 'spread' || rLow === 'total') && DK.marketLocked && DK.marketLocked(rEv, rLow, hubOddsFor(rEv)));
          if (rLocked) { toast('Market locked — that line is temporarily suspended'); break; }
        }
        var rKind = el.dataset.kind || (rMkey === 'Spread' ? 'spread' : 'total');
        var rSide = el.dataset.side === 'under' ? 'under' : 'over';
        var rLine = Number(el.dataset.line);
        if (!isFinite(rLine)) rLine = null;
        var rKey = rGame + ':em:' + rBook + ':' + rMkey + ':' + rSide + ':' + emFmtLine(rLine);
        var rLabel = el.dataset.label || (rMkey + ' ' + emFmtLine(rLine));
        var rSubj = rMkey === 'Spread' ? (el.dataset.team || '') : (rMkey === 'Team Total' ? (el.dataset.team || '') : 'Game Total');
        var rLeg = {
          key: rKey,
          game: rEv.away.abbr + ' @ ' + rEv.home.abbr,
          market: rLabel,
          odds: Math.round(rOdds),
          dec: toDecimal(rOdds),
          showOdds: true,
          kind: rKind,
          side: rSide,
          team: el.dataset.team || '',
          line: rLine,
          xBook: rBook,
          xGame: rGame,
          xLeague: rEv.league,
          xCat: rMkey === 'Team Total' ? 'team' : 'game',
          xFmt: rKind,
          xType: rMkey,
          xLine: rLine,
          xLineText: rLine == null ? '' : emFmtLine(rLine),
          xEntityName: rMkey === 'Team Total' ? (el.dataset.team || '') : '',
          emRung: true, emSubject: rSubj, emStat: rMkey
        };
        emAttachSaferLeg(rLeg);
        var rSnap = slipSnapshot();
        var rRes = addSlipLegGuard(rLeg);
        if (rRes === 'added') {
          showSlipUndoToast('Added · ' + bookOf(rBook).name + ' ' + oddsLine(rOdds), rSnap);
        } else if (rRes === 'removed') {
          showSlipUndoToast('Removed from slip', rSnap);
        } else if (rRes === 'conflict') {
          openSlipDrawer();
          toast('Same market already on the slip — choose Swap or Keep Existing');
        }
        render();
        refreshAddSheets();
        break;
      }
      case 'em-retry':
        if (state.sheet && state.sheet.type === 'entity-market') {
          openEntityMarket(state.sheet.kind, state.sheet.league, state.sheet.id, state.sheet.name, state.sheet.teamAbbr);
        }
        break;
      case 'open-article': openArticle(el.dataset.id); break;
      case 'feed-league':
        state.feed.league = v;
        render();
        if (v !== 'all' && !DK.store.news[v]) {
          DK.loadNews(v).then(function () { if (state.tab === 'feed') softRender(); }).catch(function () {});
        }
        break;
      case 'open-feed': setTab('feed'); break;
      case 'open-books': openBooks(); break;
      case 'open-notifications': openNotifications(); break;
      case 'open-profile': openProfile(); break;
      case 'open-capper': openCapper(Number(el.dataset.i)); break;
      case 'set-book':
        state.book = v;
        try { localStorage.setItem(BOOK_KEY, v); } catch (err2) {}
        toast(bookOf(v).name + ' selected');
        render();
        if (state.sheet && state.sheet.type === 'books') openBooks();
        break;
      case 'bets-filter': state.bets.filter = v; render(); break;
      case 'like-post': {
        var k = el.dataset.key;
        state.feed.likes[k] = !state.feed.likes[k];
        softRender();
        break;
      }
      case 'dk-focus':
        setTab('plus');
        setTimeout(function () {
          var dkFocus = document.getElementById('dkSlipText');
          if (dkFocus) dkFocus.focus();
        }, 60);
        break;
      case 'dk-book': {
        var bookText = document.getElementById('dkSlipText');
        var bookLink = document.getElementById('dkSlipLink');
        state.dkImport = state.dkImport || {};
        if (bookText) state.dkImport.text = bookText.value;
        if (bookLink) state.dkImport.link = bookLink.value;
        state.dkImport.book = v;
        state.dkImport.bookKey = v;
        state.dkImport.bookName = slipBookMeta({ bookKey: v }).name;
        render();
        break;
      }
      case 'dk-parse': {
        var dkText = document.getElementById('dkSlipText');
        var dkLink = document.getElementById('dkSlipLink');
        var dkRaw = dkText ? dkText.value.trim() : '';
        if (!dkRaw) { toast('Paste your legs first'); break; }
        var importState = {
          busy: true,
          text: dkRaw,
          link: dkLink ? dkLink.value.trim() : '',
          book: (state.dkImport && state.dkImport.book) || 'dk',
          stake: state.dkImport && state.dkImport.stake != null ? Number(state.dkImport.stake) : 25,
          customStake: !!(state.dkImport && state.dkImport.customStake),
          customText: (state.dkImport && state.dkImport.customText) || ''
        };
        state.dkImport = importState;
        render();
        DK.API.parseSlip({
          text: importState.text,
          stake: importState.stake,
          link: importState.link,
          book: importState.book
        }).then(function (d) {
          importState.busy = false;
          importState.legs = d.legs || [];
          importState.title = d.title;
          importState.odds = d.odds;
          importState.oddsText = d.oddsText;
          importState.book = d.bookKey || importState.book;
          importState.bookKey = importState.book;
          importState.bookName = d.bookName || importState.bookName;
          importState.link = d.link || '';
          importState.linkLegs = d.linkLegs || 0;
          importState.warnings = d.warnings || [];
          if (!importState.legs.length) {
            importState.error = 'No legs found. Paste one selection per line with its odds, like “LeBron James Over 27.5 Points -115”.';
          }
          render();
        }).catch(function (err) {
          importState.busy = false;
          importState.error = err.message;
          render();
        });
        break;
      }
      case 'dk-remove-leg': {
        var importLegs = state.dkImport && state.dkImport.legs;
        if (!importLegs) break;
        importLegs.splice(Number(v), 1);
        render();
        break;
      }
      case 'stake-other': {
        var otherTarget = el.dataset.target || 'slip';
        var otherCtx = stakeContext(otherTarget);
        if (!otherCtx) break;
        otherCtx.customStake = true;
        if (otherCtx.customText == null || otherCtx.customText === '') otherCtx.customText = otherCtx.stake > 0 ? String(otherCtx.stake) : '';
        renderStakeContext(otherTarget, el.dataset.input || stakeInputIdFor(otherTarget), true);
        break;
      }
      case 'dk-stake':
        if (state.dkImport) {
          state.dkImport.stake = Number(v) || 25;
          state.dkImport.customStake = false;
          state.dkImport.customText = '';
          render();
        }
        break;
      case 'dk-post': {
        var toPost = state.dkImport;
        if (!toPost || !toPost.legs || !toPost.legs.length) { toast('Generate the slip first'); break; }
        if (!(Number(toPost.stake) > 0)) { toast('Enter a custom bet amount first'); break; }
        var postText = toPost.legs.map(function (l) {
          return (l.game ? l.game + '\n' : '') + l.market + (l.odds != null ? ' ' + l.odds : '');
        }).join('\n');
        DK.API.postSlip({
          text: postText,
          link: toPost.link,
          stake: toPost.stake,
          book: toPost.bookKey || toPost.book || 'dk',
          author: 'degenking_rj'
        }).then(function (d) {
          state.feed.shared.unshift(d.slip);
          state.feed.sharedAt = Date.now();
          state.dkImport = null;
          toast('Slip posted');
          setTab('feed');
          render();
        }).catch(function (err) { toast('Post failed: ' + err.message); });
        break;
      }
      case 'tail-slip': openTail(el.dataset.id); break;
      case 'tail-book':
        if (state.tail) {
          state.tail.book = v;
          state.tail.done = false;
          renderTail(true);
        }
        break;
      case 'tail-stake':
        if (state.tail) {
          state.tail.stake = Number(v) || 25;
          state.tail.customStake = false;
          state.tail.customText = '';
          renderTail(true);
        }
        break;
      case 'tail-copy':
        if (state.tail) copySlip(state.tail.slip);
        break;
      case 'tail-confirm': {
        var tailState = state.tail;
        if (!tailState) break;
        if (!(Number(tailState.stake) > 0)) { toast('Enter a custom bet amount first'); break; }
        var liveDec = 1, livePriced = 0;
        tailState.slip.legs.forEach(function (l) {
          var lp = tailLegPrice(l);
          var price = lp ? lp.price : l.odds;
          if (price != null) { livePriced++; liveDec *= toDecimal(price); }
        });
        var allPriced = livePriced === tailState.slip.legs.length;
        state.tickets.unshift({
          at: Date.now(),
          book: tailState.book,
          title: slipBookMeta(tailState.slip).short + ' tail · ' + (tailState.slip.title || 'slip'),
          legs: tailState.slip.legs.length,
          total: tailState.slip.legs.length,
          odds: allPriced ? toAmerican(liveDec) : null,
          stake: tailState.stake,
          pays: allPriced ? tailState.stake * liveDec : null
        });
        tailState.done = true;
        copySlip(tailState.slip);
        DK.API.tailSlip(tailState.slip.id).then(function (d) {
          tailState.slip.tails = d.tails;
        }).catch(function () {});
        renderTail(true);
        if (appPlatform()) launchBookApp(tailState.book);
        break;
      }
      case 'post-slip': {
        var t = document.getElementById('composerText');
        var text = t ? t.value.trim() : '';
        if (!text) { toast('Write a pick first'); break; }
        var built = state.slip.legs.slice();
        state.feed.posts.unshift({
          key: 'me' + Date.now(),
          name: 'degenking_rj', handle: '@degenking_rj', time: 'now',
          initials: 'DR', color: '#ff3d9a', verified: true, text: text,
          slip: built.length
            ? {
                title: built.length + '-LEG SLIP', book: bookOf(state.book).name,
                odds: oddsLine(combinedOdds(built)), stake: '$' + state.slip.stake,
                legs: built.map(function (l) { return { n: l.game + ' · ' + l.market, o: oddsLine(l.odds) }; })
              }
            : {
                title: 'MY SLIP', book: bookOf(state.book).name, odds: '+540', stake: '$' + state.slip.stake,
                legs: [{ n: 'Posted from the app', o: '—' }]
              },
          likes: 0, tails: 0
        });
        /* Posting to the feed keeps the bet slip: only the X confirm clears it. */
        toast('Posted to the feed');
        setTab('feed');
        break;
      }
      case 'slip-hub-tab':
        state.slipHub.tab = v === 'post' ? 'post' : 'book';
        render();
        window.scrollTo(0, 0);
        startHubPropTimer();
        hubEnsureDetails();
        break;
      case 'slip-hub-league':
        state.slipHub.league = v || 'all';
        render();
        hubEnsureDetails();
        break;
      case 'slip-hub-view': {
        var hv = el.dataset.v === 'futures' ? 'futures' : 'games';
        if (state.slipHub.view !== hv) {
          state.slipHub.view = hv;
          if (hv === 'futures') loadHubFutures(state.slipHub.futuresLeague || 'nba', false);
          render();
          window.scrollTo(0, 0);
        }
        break;
      }
      case 'slip-hub-futures-league': {
        var flg = el.dataset.v || 'nba';
        if (HUB_FUTURE_LEAGUES.indexOf(flg) === -1) flg = 'nba';
        state.slipHub.futuresLeague = flg;
        loadHubFutures(flg, false);
        render();
        window.scrollTo(0, 0);
        break;
      }
      case 'slip-hub-futures-retry': {
        var rlg = state.slipHub.futuresLeague || 'nba';
        delete state.slipHub.futures[rlg];
        loadHubFutures(rlg, false);
        render();
        break;
      }
      case 'slip-hub-all': {
        var allEv = emFindEvent(el.dataset.game);
        if (!allEv) { toast('That game left the board'); break; }
        openDkMarketsSheet(allEv, state.book);
        break;
      }
      case 'open-book-odds':
        openBookOdds();
        break;
      case 'dk-market-cat': {
        if (state.sheet && state.sheet.type === 'dkmarkets') {
          state.sheet.category = el.dataset.v || 'all';
          state.sheet.limit = 30;
          renderDkMarketsSheet(false);
        }
        break;
      }
      case 'dk-market-more': {
        if (state.sheet && state.sheet.type === 'dkmarkets') {
          state.sheet.limit = (state.sheet.limit || 30) + 40;
          renderDkMarketsSheet(true);
        }
        break;
      }
      case 'dk-market-book': {
        if (state.sheet && state.sheet.type === 'dkmarkets') {
          var nextBook = el.dataset.v || 'dk';
          if (!BOOKS.some(function (x) { return x.id === nextBook; })) nextBook = 'dk';
          state.sheet.book = nextBook;
          state.sheet.category = 'all';
          state.sheet.q = '';
          state.sheet.limit = 30;
          if (state.book !== nextBook) {
            state.book = nextBook;
            try { localStorage.setItem(BOOK_KEY, nextBook); } catch (err3) {}
            renderSlipDrawer();
          }
          var tabEv = emFindEvent(state.sheet.id);
          if (tabEv) {
            if (EXTRA_PROP_BOOKS[nextBook]) loadXMarkets(tabEv, nextBook, false);
            if (!state.slipHub.markets[tabEv.id] && !state.slipHub.loading[tabEv.id]) loadHubProps(tabEv, false, true);
          }
          renderDkMarketsSheet(false);
        }
        break;
      }
      case 'dk-market-retry': {
        if (state.sheet && state.sheet.type === 'dkmarkets') {
          var retryEv = emFindEvent(state.sheet.id);
          var retryBook = state.sheet.book || 'dk';
          if (retryEv) {
            if (EXTRA_PROP_BOOKS[retryBook]) {
              var rk = xKey(retryBook, retryEv.id);
              state.slipHub.xerrors[rk] = null;
              if (state.slipHub.xmeta[rk]) state.slipHub.xmeta[rk].at = 0;
              loadXMarkets(retryEv, retryBook, false);
              renderDkMarketsSheet(true);
            } else {
              state.slipHub.errors[retryEv.id] = null;
              loadHubProps(retryEv, false, true);
            }
          }
        }
        break;
      }
      case 'slip-x-add': {
        var xb = el.dataset.book || '';
        var xgid2 = el.dataset.game;
        var xev2 = emFindEvent(xgid2);
        var xk2 = xKey(xb, xgid2);
        var xgroups = state.slipHub.xmarkets[xk2];
        if (!EXTRA_PROP_BOOKS[xb] || !xev2 || !xgroups) { toast('That market is no longer available'); break; }
        var xg2 = null, xs2 = null;
        xgroups.forEach(function (g) {
          if (g.key !== el.dataset.market) return;
          xg2 = g;
          (g.selections || []).forEach(function (sel) { if (sel.key === el.dataset.sel) xs2 = sel; });
        });
        if (!xg2 || !xs2) { toast('That price is no longer available'); break; }
        if (window.DK && ((DK.eventSuspended && DK.eventSuspended(xev2)) || (DK.selectionSuspended && DK.selectionSuspended(xs2)))) {
          toast('Market locked — that book suspended the line');
          break;
        }
        var xlegKey = xb + ':' + xgid2 + ':' + xg2.key + ':' + xs2.key;
        var xOdds = Math.round(Number(xs2.odds));
        if (!isFinite(xOdds) || xOdds === 0 || Math.abs(xOdds) > 1500) { toast('That price is no longer available'); break; }
        var xLeg = {
          key: xlegKey,
          game: xev2.away.abbr + ' @ ' + xev2.home.abbr,
          market: xs2.legText || ((xg2.title || xg2.entityName || xg2.type || '') + ' ' + (xs2.label || '')).trim(),
          odds: xOdds,
          dec: toDecimal(xOdds),
          showOdds: true,
          kind: 'xprop',
          estimated: false,
          xBook: xb,
          xGame: xgid2,
          xLeague: xev2.league,
          xMarket: xg2.key,
          xSel: xs2.key,
          xSelLabel: xs2.label || '',
          xCat: xg2.category,
          xFmt: xg2.format,
          xType: xg2.type,
          xStat: xg2.statKey || xStatKeyFromType(xg2.type || ''),
          xEntityName: xg2.entityName || xg2.title || '',
          xLine: xg2.line != null ? xg2.line : (xs2.line != null ? xs2.line : null),
          xLineText: xg2.lineText || xs2.lineText || ''
        };
        emAttachSaferLeg(xLeg);
        var xSnap = slipSnapshot();
        var xRes = addSlipLegGuard(xLeg);
        if (xRes === 'added') {
          loadXMarkets(xev2, xb, true);
          showSlipUndoToast('Added · ' + bookOf(xb).name + ' ' + (xs2.text || oddsLine(xOdds)), xSnap);
        } else if (xRes === 'removed') {
          showSlipUndoToast('Removed from slip', xSnap);
        } else if (xRes === 'conflict') {
          openSlipDrawer();
          toast('Same market already on the slip — choose Swap or Keep Existing');
        }
        render();
        refreshAddSheets();
        break;
      }
      case 'slip-dk-add': {
        var dkGid = el.dataset.game;
        var dkEv = emFindEvent(dkGid);
        var dkGroups = state.slipHub.markets[dkGid];
        if (!dkEv || !dkGroups) { toast('That market is no longer available'); break; }
        var dkMg = null, dkMs = null;
        dkGroups.forEach(function (g) {
          if (g.key !== el.dataset.market) return;
          dkMg = g;
          g.selections.forEach(function (x) { if (x.key === el.dataset.sel) dkMs = x; });
        });
        if (!dkMg || !dkMs) { toast('That price is no longer available'); break; }
        if (window.DK && ((DK.eventSuspended && DK.eventSuspended(dkEv)) || (DK.selectionSuspended && DK.selectionSuspended(dkMs)))) {
          toast('Market locked — DraftKings suspended that line');
          break;
        }
        var dkKey = 'dk:' + dkGid + ':' + dkMg.key + ':' + dkMs.key;
        var dkOdds = Math.round(Number(dkMs.odds));
        if (!isFinite(dkOdds) || dkOdds === 0 || Math.abs(dkOdds) > 1500) { toast('That price is no longer available'); break; }
        var dkLeg = {
          key: dkKey,
          game: dkEv.away.abbr + ' @ ' + dkEv.home.abbr,
          market: dkLegText(dkEv, dkMg, dkMs),
          odds: dkOdds,
          dec: toDecimal(dkOdds),
          showOdds: true,
          kind: 'dk',
          estimated: false,
          onlyBook: 'dk',
          dkGame: dkGid,
          dkLeague: dkEv.league,
          dkMarket: dkMg.key,
          dkSel: dkMs.key,
          dkCat: dkMg.category,
          dkFmt: dkMg.format,
          dkGroupType: dkMg.type,
          dkEntityType: dkMg.entityType,
          dkEntityId: dkMg.entityId || '',
          dkLine: dkMg.line != null ? dkMg.line : (dkMs.line != null ? dkMs.line : null),
          dkLineText: dkMg.lineText || dkMs.lineText || '',
          dkType: dkMg.type
        };
        emAttachSaferLeg(dkLeg);
        var dkSnap = slipSnapshot();
        var dkRes = addSlipLegGuard(dkLeg);
        if (dkRes === 'added') {
          loadHubProps(dkEv, true, true);
          showSlipUndoToast('Added · DraftKings ' + (dkMs.text || oddsLine(dkOdds)), dkSnap);
        } else if (dkRes === 'removed') {
          showSlipUndoToast('Removed from slip', dkSnap);
        } else if (dkRes === 'conflict') {
          openSlipDrawer();
          toast('Same market already on the slip — choose Swap or Keep Existing');
        }
        render();
        refreshAddSheets();
        break;
      }
      case 'slip-dk-future-add': {
        var fLg = el.dataset.league;
        var fCur = state.slipHub.futures[fLg];
        var fData = fCur && fCur.data;
        var fGrp = null, fSel = null;
        ((fData && fData.groups) || []).forEach(function (g) {
          if (g.key !== el.dataset.group) return;
          fGrp = g;
          g.selections.forEach(function (x) { if (x.key === el.dataset.sel) fSel = x; });
        });
        if (!fGrp || !fSel) { toast('That future is no longer available'); break; }
        var fKey = 'dkf:' + fLg + ':' + fGrp.key + ':' + fSel.key;
        var fOdds = Math.round(Number(fSel.odds));
        if (!isFinite(fOdds) || fOdds === 0) { toast('That future is no longer available'); break; }
        var fLeg = {
          key: fKey,
          game: lgOf(fLg).name + ' FUTURES',
          market: fGrp.name + ' · ' + fSel.label,
          odds: fOdds,
          dec: toDecimal(fOdds),
          showOdds: true,
          kind: 'future',
          estimated: false,
          onlyBook: 'dk',
          dkFuture: true,
          futureLeague: fLg,
          futureGroup: fGrp.key,
          futureSel: fSel.key
        };
        var fSnap = slipSnapshot();
        var fRes = addSlipLegGuard(fLeg);
        if (fRes === 'added') {
          loadHubFutures(fLg, true);
          showSlipUndoToast('Added · DraftKings future ' + (fSel.text || oddsLine(fOdds)), fSnap);
        } else if (fRes === 'removed') {
          showSlipUndoToast('Removed from slip', fSnap);
        } else if (fRes === 'conflict') {
          openSlipDrawer();
          toast('Same market already on the slip — choose Swap or Keep Existing');
        }
        render();
        break;
      }
      case 'slip-hub-props': {
        var hubGid = el.dataset.game;
        var hubEv = DK.findEvent(hubGid);
        if (!hubEv) { toast('That game left the board'); break; }
        if (state.slipHub.open[hubGid]) {
          delete state.slipHub.open[hubGid];
          render();
        } else {
          state.slipHub.open[hubGid] = true;
          render();
          loadHubProps(hubEv, false, true);
          startHubPropTimer();
        }
        break;
      }
      case 'slip-hub-props-retry': {
        var rGid = el.dataset.game;
        var rEv = DK.findEvent(rGid);
        if (!rEv) { toast('That game left the board'); break; }
        state.slipHub.errors[rGid] = null;
        loadHubProps(rEv, false, true);
        break;
      }
      case 'slip-hub-prop': {
        var propGid = el.dataset.game;
        var propEv = emFindEvent(propGid);
        var propSide = el.dataset.side === 'under' ? 'under' : 'over';
        var propOdds = Number(el.dataset.odds);
        if (!propEv || !isFinite(propOdds) || propOdds === 0 || Math.abs(propOdds) > 1500) { toast('That price is no longer available'); break; }
        if (window.DK && ((DK.eventSuspended && DK.eventSuspended(propEv)) || (DK.selectionSuspended && DK.selectionSuspended({ odds: propOdds })))) {
          toast('Market locked — that prop is temporarily suspended');
          break;
        }
        var propType = el.dataset.type || 'Prop';
        var propLine = el.dataset.line || '';
        var propPid = el.dataset.player || '';
        var propKey = 'dk:' + propGid + ':' + propPid + ':' + propType + ':' + propLine + ':' + propSide;
        var propNames = state.slipHub.names[propGid] || {};
        var propWho = (propNames[propPid] && propNames[propPid].name) || ('Athlete ' + propPid);
        var propLeg = {
          key: propKey,
          game: propEv.away.abbr + ' @ ' + propEv.home.abbr,
          market: propWho + ' ' + (propSide === 'over' ? 'Over' : 'Under') + ' ' + propLine + ' ' + propType + ' (DraftKings)',
          odds: Math.round(propOdds),
          dec: toDecimal(propOdds),
          showOdds: true,
          kind: 'prop',
          estimated: false,
          onlyBook: 'dk',
          propGame: propGid,
          propId: propPid,
          propType: propType,
          propLine: Number(propLine),
          propSide: propSide,
          emSubject: propWho,
          emStat: emStatKeyFromType(propType || '')
        };
        emAttachSaferLeg(propLeg);
        var propSnap2 = slipSnapshot();
        var propRes = addSlipLegGuard(propLeg);
        if (propRes === 'added') {
          loadHubProps(propEv, true, true);
          showSlipUndoToast('Added · DraftKings price ' + oddsLine(propOdds), propSnap2);
        } else if (propRes === 'removed') {
          showSlipUndoToast('Removed from slip', propSnap2);
        } else if (propRes === 'conflict') {
          openSlipDrawer();
          toast('Same market already on the slip — choose Swap or Keep Existing');
        }
        render();
        break;
      }
      case 'slip-add': {
        var sEv = emFindEvent(el.dataset.game);
        if (!sEv) { toast('That game left the board'); break; }
        if (window.DK && DK.marketLocked && DK.marketLocked(sEv, el.dataset.kind, hubOddsFor(sEv))) {
          toast('Market locked — that live line is temporarily suspended');
          break;
        }
        var sLeg = legFrom(sEv, el.dataset.kind, el.dataset.side, hubOddsFor(sEv));
        if (!sLeg) { toast('No line for that market'); break; }
        var sSnap = slipSnapshot();
        var sRes = addSlipLegGuard(sLeg);
        if (sRes === 'added') {
          hubEnsureDetails();
          showSlipUndoToast(sLeg.market + ' added', sSnap);
        } else if (sRes === 'removed') {
          showSlipUndoToast('Removed from slip', sSnap);
        } else if (sRes === 'conflict') {
          openSlipDrawer();
          toast('Same market already on the slip — choose Swap or Keep Existing');
        }
        render();
        refreshAddSheets();
        break;
      }
      case 'em-smart-toggle': {
        var est = state.sheet;
        if (!est || est.type !== 'entity-market' || est.kind !== 'matchup') break;
        est.smartOpen = !est.smartOpen;
        renderEntityMarketSheet(true);
        break;
      }
      case 'smart-add': {
        var ssa = state.sheet;
        if (!ssa || ssa.type !== 'entity-market' || !ssa.smart || !ssa.smart.picks) break;
        var saPick = ssa.smart.picks[Number(el.dataset.idx)];
        if (!saPick) { toast('That smart pick is gone'); break; }
        var saSnap = slipSnapshot();
        var saRes = addSlipLegGuard(saPick);
        if (saRes === 'added') {
          showSlipUndoToast('Added · ' + (saPick.market || 'Smart pick'), saSnap);
        } else if (saRes === 'removed') {
          showSlipUndoToast('Removed from slip', saSnap);
        } else if (saRes === 'conflict') {
          openSlipDrawer();
          toast('Same market already on the slip — choose Swap or Keep Existing');
        }
        render();
        refreshAddSheets();
        break;
      }
      case 'smart-load': {
        var ssl = state.sheet;
        if (!ssl || ssl.type !== 'entity-market' || !ssl.smart || !ssl.smart.picks || !ssl.smart.picks.length) break;
        var slSnap = slipSnapshot();
        var slMerge = mergeSmartPicks(ssl.smart.picks);
        var slAdded = slMerge.added, slConflict = slMerge.conflict;
        if (slConflict) openSlipDrawer();
        render();
        refreshAddSheets();
        if (slConflict && slAdded) showSlipUndoToast('Added ' + slAdded + ' leg' + (slAdded === 1 ? '' : 's') + ' · choose Swap or Keep Existing', slSnap);
        else if (slConflict) toast('Same market already on the slip — choose Swap or Keep Existing');
        else if (slAdded) showSlipUndoToast((ssl.smart.ctaLabel || 'Smart slip loaded') + ' · ' + slAdded + ' leg' + (slAdded === 1 ? '' : 's'), slSnap);
        else toast('All smart picks are already on the slip');
        break;
      }
      case 'slip-conflict-swap': {
        var scf = state.slipDrawer.conflict;
        if (!scf || !scf.pending) break;
        var swSnap = slipSnapshot();
        var scIdx = -1;
        state.slip.legs.forEach(function (l, i) { if (l.key === scf.existingKey) scIdx = i; });
        var swLeg = JSON.parse(JSON.stringify(scf.pending));
        if (scIdx >= 0) state.slip.legs[scIdx] = swLeg;
        else state.slip.legs.push(swLeg);
        state.slipDrawer.conflict = null;
        persistSlip();
        openSlipDrawer();
        render();
        refreshAddSheets();
        showSlipUndoToast('Leg swapped', swSnap);
        break;
      }
      case 'slip-conflict-keep':
        state.slipDrawer.conflict = null;
        renderSlipDrawer();
        toast('Kept existing leg');
        break;
      case 'slip-safer-line': {
        var sfKey = el.dataset.key;
        var sfIdx = -1;
        state.slip.legs.forEach(function (l, i) { if (l.key === sfKey) sfIdx = i; });
        if (sfIdx < 0) break;
        var sfOld = state.slip.legs[sfIdx];
        var sfNext = sfOld && sfOld.safer;
        if (!sfNext || !sfNext.key || !isFinite(Number(sfNext.odds)) || Number(sfNext.odds) === 0) {
          toast('No safer line is posted for this leg');
          break;
        }
        var sfDup = false;
        state.slip.legs.forEach(function (l, i) { if (i !== sfIdx && l.key === sfNext.key) sfDup = true; });
        if (sfDup) { toast('That safer line is already on the slip'); break; }
        var sfCopy = JSON.parse(JSON.stringify(sfNext));
        delete sfCopy.safer;
        var sfSnap = slipSnapshot();
        state.slip.legs[sfIdx] = sfCopy;
        persistSlip();
        render();
        refreshAddSheets();
        renderSlipDrawer();
        showSlipUndoToast('Safer line loaded · ' + (sfCopy.market || ''), sfSnap);
        break;
      }
      case 'slip-save-later':
        saveSlipForLater();
        break;
      case 'open-saved-slips':
        openSavedSlips();
        break;
      case 'saved-slip-load': {
        var lsp = findSavedSlip(el.dataset.id);
        if (!lsp) { toast('That saved slip is gone'); break; }
        var activeSig = savedSlipSignature(state.slip.legs, state.slip.stake || 100);
        var savedSig = savedSlipSignature(lsp.legs, Number(lsp.stake) || 100);
        if (state.slip.legs.length && activeSig !== savedSig) {
          state.sheet.loadId = el.dataset.id;
          state.sheet.removeId = null;
          renderSavedSlipsSheet(true);
          break;
        }
        loadSavedSlip(lsp);
        break;
      }
      case 'saved-slip-load-yes': {
        var ysp = findSavedSlip(el.dataset.id);
        if (!ysp) { toast('That saved slip is gone'); break; }
        loadSavedSlip(ysp);
        break;
      }
      case 'saved-slip-load-no':
        if (state.sheet && state.sheet.type === 'saved-slips') {
          state.sheet.loadId = null;
          renderSavedSlipsSheet(true);
        }
        break;
      case 'saved-slip-tail': {
        var tsp = findSavedSlip(el.dataset.id);
        if (!tsp) { toast('That saved slip is gone'); break; }
        openTransfer({
          title: tsp.legs.length + '-leg parlay',
          capper: 'you',
          handle: '@degenking_rj',
          stake: savedSlipStake(tsp),
          legs: copyLegs(tsp.legs)
        });
        break;
      }
      case 'saved-slip-remove':
        if (state.sheet && state.sheet.type === 'saved-slips') {
          state.sheet.removeId = el.dataset.id;
          state.sheet.loadId = null;
          renderSavedSlipsSheet(true);
        }
        break;
      case 'saved-slip-remove-no':
        if (state.sheet && state.sheet.type === 'saved-slips') {
          state.sheet.removeId = null;
          renderSavedSlipsSheet(true);
        }
        break;
      case 'saved-slip-remove-yes': {
        var remId = el.dataset.id;
        var nextList = state.savedSlips.filter(function (sp) { return String(sp.id) !== String(remId); });
        if (!persistSavedSlips(nextList)) { toast('Could not update saved slips'); break; }
        state.savedSlips = nextList;
        if (state.sheet && state.sheet.type === 'saved-slips') {
          state.sheet.removeId = null;
          state.sheet.loadId = null;
          renderSavedSlipsSheet(true);
        }
        softRender();
        toast('Saved slip removed');
        break;
      }
      case 'slip-remove': {
        var rmSnap = slipSnapshot();
        state.slip.legs = state.slip.legs.filter(function (l) { return l.key !== el.dataset.key; });
        if (state.slipDrawer.conflict && state.slipDrawer.conflict.existingKey === el.dataset.key) state.slipDrawer.conflict = null;
        persistSlip();
        render();
        refreshAddSheets();
        renderSlipDrawer();
        showSlipUndoToast('Leg removed', rmSnap);
        break;
      }
      case 'slip-clear':
      case 'slip-clear-open':
        openClearSlipModal();
        break;
      case 'slip-clear-cancel':
        closeClearSlipModal();
        break;
      case 'slip-clear-confirm': {
        if (!state.slipDrawer.clearOpen || !state.slip.legs.length) break;
        state.slip.legs = [];
        state.slipDrawer.clearOpen = false;
        state.slipDrawer.conflict = null;
        persistSlip();
        render();
        refreshAddSheets();
        hubTick();
        renderSlipDrawer();
        renderClearModal();
        toast('Bet slip cleared');
        break;
      }
      case 'slip-drawer-open':
        openSlipDrawer();
        hubTick();
        renderSlipDrawer();
        break;
      case 'slip-drawer-view': {
        var nv = v === 'import' || v === 'sweat' ? v : 'slip';
        state.slipDrawer.open = true;
        state.slipDrawer.clearOpen = false;
        state.slipDrawer.view = nv;
        if (nv !== 'sweat') state.slipDrawer.sweatFocus = '';
        if (nv === 'sweat') { hubTick(); sweatEnsureAll(); }
        renderSlipDrawer();
        var nvBody = document.getElementById('slipDrawerBody');
        if (nvBody) nvBody.scrollTop = 0;
        break;
      }
      case 'open-live-sweat': {
        state.slipDrawer.open = true;
        state.slipDrawer.clearOpen = false;
        state.slipDrawer.view = 'sweat';
        state.slipDrawer.sweatFocus = el.dataset.game || '';
        hubTick();
        sweatEnsureAll();
        renderSlipDrawer();
        var swBody = document.getElementById('slipDrawerBody');
        if (swBody) swBody.scrollTop = 0;
        break;
      }
      case 'slip-sweat-all':
        state.slipDrawer.sweatFocus = '';
        renderSlipDrawer();
        var saBody = document.getElementById('slipDrawerBody');
        if (saBody) saBody.scrollTop = 0;
        break;
      case 'slip-import-convert':
        convertSlipImport();
        break;
      case 'slip-import-clear':
        state.slipDrawer.importToken++;
        state.slipDrawer.importText = '';
        state.slipDrawer.importResult = null;
        state.slipDrawer.importError = '';
        state.slipDrawer.importBusy = false;
        renderSlipDrawer();
        var icBody = document.getElementById('slipDrawerBody');
        if (icBody) icBody.scrollTop = 0;
        break;
      case 'slip-import-merge': {
        var mergeRes = state.slipDrawer.importResult;
        if (!mergeRes || !mergeRes.mergeLegs || !mergeRes.mergeLegs.length) { toast('No converted legs to merge'); break; }
        var mergeSnap = slipSnapshot();
        var mergeOut = mergeSmartPicks(mergeRes.mergeLegs);
        state.slipDrawer.view = 'slip';
        state.slipDrawer.sweatFocus = '';
        render();
        refreshAddSheets();
        renderSlipDrawer();
        var mgBody = document.getElementById('slipDrawerBody');
        if (mgBody) mgBody.scrollTop = 0;
        hubTick();
        if (mergeOut.conflict) toast('Same market already on the slip — choose Swap or Keep Existing');
        else if (mergeOut.added) showSlipUndoToast('Merged ' + mergeOut.added + ' converted leg' + (mergeOut.added === 1 ? '' : 's'), mergeSnap);
        else toast('Those converted legs are already on your slip');
        break;
      }
      case 'slip-import-tail': {
        var tailRes = state.slipDrawer.importResult;
        if (!tailRes || !tailRes.mergeLegs || !tailRes.mergeLegs.length) { toast('No converted legs to tail'); break; }
        var tailSnap = slipSnapshot();
        state.slip.legs = copyLegs(tailRes.mergeLegs);
        state.slipDrawer.conflict = null;
        state.slipDrawer.view = 'slip';
        state.slipDrawer.sweatFocus = '';
        persistSlip();
        render();
        refreshAddSheets();
        hubTick();
        showSlipUndoToast('Converted slip loaded · ' + tailRes.mergeLegs.length + (tailRes.mergeLegs.length === 1 ? ' leg' : ' legs'), tailSnap);
        renderSlipDrawer();
        break;
      }
      case 'slip-track-active': {
        var trLegs = copyLegs(state.slip.legs);
        if (!trLegs.length) { toast('Add a leg first'); break; }
        var trStake = savedSlipStake(state.slip);
        var trSig = savedSlipSignature(trLegs, trStake);
        var trExists = state.trackedTickets.some(function (t) { return savedSlipSignature(t.legs, savedSlipStake(t)) === trSig; });
        if (trExists) { toast('This ticket is already tracked for Live Sweat'); break; }
        var trTicket = {
          id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          at: Date.now(), stake: trStake, legs: stampLegStarts(trLegs)
        };
        var trNext = [trTicket].concat(state.trackedTickets).slice(0, 12);
        if (!persistTrackedTickets(trNext)) { toast('Could not track this ticket. Device storage is full.'); break; }
        state.trackedTickets = trNext;
        render();
        renderSlipDrawer();
        toast('Tracking active ticket · ' + trLegs.length + (trLegs.length === 1 ? ' leg' : ' legs'));
        break;
      }
      case 'slip-track-remove': {
        var trId = el.dataset.id;
        var trList = state.trackedTickets.filter(function (t) { return String(t.id) !== String(trId); });
        if (trList.length === state.trackedTickets.length) break;
        persistTrackedTickets(trList);
        state.trackedTickets = trList;
        render();
        renderSlipDrawer();
        toast('Stopped tracking ticket');
        break;
      }
      case 'slip-drawer-min':
        state.slipDrawer.open = false;
        state.slipDrawer.clearOpen = false;
        state.slipDrawer.conflict = null;
        renderSlipDrawer();
        renderClearModal();
        break;
      case 'slip-drawer-x':
        if (!state.slip.legs.length) {
          state.slipDrawer.open = false;
          state.slipDrawer.clearOpen = false;
        } else if (state.slipDrawer.clearOpen) {
          closeClearSlipModal();
        } else {
          openClearSlipModal();
        }
        renderSlipDrawer();
        break;
      case 'slip-goto-hub':
        state.slipDrawer.open = false;
        state.slipDrawer.clearOpen = false;
        state.slipDrawer.conflict = null;
        setTab('plus');
        break;
      case 'slip-stake':
        state.slip.stake = Number(v) || 100;
        state.slip.customStake = false;
        state.slip.customText = '';
        persistSlip();
        render();
        break;
      case 'slip-best-launch': {
        if (!state.slip.legs.length) { toast('Add a leg first'); break; }
        var slBookId = el.dataset.v || state.book;
        var slBook = bookOf(slBookId);
        var slTotals = slipBookTotals();
        var slTotal = null;
        slTotals.forEach(function (t) { if (t.id === slBook.id) slTotal = t; });
        var slSummary = slipCopySummaryFor(slBook.id, slTotal);
        copyToClipboard(slSummary, function (ok) {
          toast(ok ? 'Slip copied · Opening ' + slBook.name : 'Copy blocked · Opening ' + slBook.name);
        });
        state.book = slBook.id;
        try { localStorage.setItem(BOOK_KEY, slBook.id); } catch (eError) {}
        renderSlipDrawer();
        launchBookApp(slBook.id, true);
        break;
      }
      case 'import-open-leg': {
        var ires = state.slipDrawer.importResult;
        var irLegs = ires && ires.legs ? ires.legs : [];
        var irow = irLegs[Number(el.dataset.idx)];
        if (!irow || !irow.navKind || !irow.navId) { toast('That matched leg has no linked hub'); break; }
        state.slipDrawer.open = false;
        renderSlipDrawer();
        openEntityMarket(irow.navKind, irow.navLeague || 'nba', irow.navId, irow.navName || '', irow.navAbbr || '', irow.navStat || '');
        break;
      }
      case 'em-smart-open': {
        var esm = state.sheet;
        if (!esm || esm.type !== 'entity-market' || !esm.smart || !esm.smart.picks) break;
        var epick = esm.smart.picks[Number(el.dataset.idx)];
        if (!epick) { toast('That smart leg is no longer available'); break; }
        var enKind = epick.navKind;
        var enLeague = epick.navLeague || esm.league;
        var enId = epick.navId;
        if (!enKind || !enId) { toast('No linked hub for that smart leg'); break; }
        if (enKind === esm.kind && String(enId) === String(esm.id) && enLeague === esm.league) {
          esm.stat = epick.navStat || esm.stat;
          if (epick.side === 'over' || epick.side === 'under') esm.side = epick.side;
          if (epick.line != null && isFinite(Number(epick.line))) {
            esm.line = Number(epick.line);
            esm.lineManual = true;
          } else { esm.line = null; esm.lineManual = false; }
          esm.view = 'chart';
          renderEntityMarketSheet(true);
        } else {
          openEntityMarket(enKind, enLeague, enId, epick.navName || epick.subject || epick.team || '', epick.navAbbr || epick.team || '', epick.navStat || '');
        }
        break;
      }
      case 'open-slip-builder':
        setTab('plus');
        break;
      case 'slip-tail':
        if (!state.slip.legs.length) { toast('Add a leg first'); break; }
        openTransfer({
          title: state.slip.legs.length + '-leg parlay',
          capper: 'you',
          handle: '@degenking_rj',
          stake: state.slip.stake,
          legs: state.slip.legs.slice(),
          activeSlip: true
        });
        break;
      case 'slip-tail-post': {
        var pKey = el.dataset.key, found = null;
        allPosts().forEach(function (p) { if (p.key === pKey) found = p; });
        if (!found || !found.slip) { toast('That slip is gone'); break; }
        openTransfer(postSlip(found));
        break;
      }
      case 'transfer-book':
        if (state.transfer) {
          state.transfer.book = v;
          state.transfer.done = false;
          renderTransfer(true);
        }
        break;
      case 'transfer-copy':
        if (state.transfer) copySlip(state.transfer.slip);
        break;
      case 'transfer-stake':
        if (state.transfer) {
          state.transfer.stake = Number(v) || 100;
          state.transfer.customStake = false;
          state.transfer.customText = '';
          renderTransfer(true);
        }
        break;
      case 'transfer-confirm':
        if (state.transfer) {
          var tf = state.transfer;
          if (!(Number(tf.stake) > 0)) { toast('Enter a custom bet amount first'); break; }
          var tfBook = bookOf(tf.book);
          var carried = tf.slip.legs.filter(function (l) { return legAvailable(l, tfBook.id); });
          state.transfer.done = true;
          copySlip(tf.slip);
          if (carried.length) {
            var tfTotal = transferBookTotal(tf, carried);
            var dec2 = tfTotal ? tfTotal.dec : combinedDecimal(carried);
            state.tickets.unshift({
              at: Date.now(),
              book: tfBook.id,
              title: tf.slip.title,
              legs: carried.length,
              total: tf.slip.legs.length,
              odds: toAmerican(dec2),
              stake: tf.stake,
              pays: tf.stake * dec2
            });
          }
          renderTransfer(true);
          toast(carried.length
            ? 'Legs copied for ' + tfBook.name
            : 'No legs carried by ' + tfBook.name);
          if (appPlatform()) launchBookApp(tf.book);
        }
        break;
      case 'notif-save':
        savePrefs();
        toast(prefsOnCount() + ' of ' + PREF_ROWS.length + ' alerts on');
        closeSheetAll();
        break;
      default: break;
    }
  });

  document.addEventListener('change', function (e) {
    var t = e.target;
    if (t && t.id === 'emStickyStat') {
      var ss = state.sheet;
      if (!ss || ss.type !== 'entity-market') return;
      ss.stat = t.value || emDefaultStat(ss.kind, ss.league);
      ss.side = 'over';
      ss.line = null;
      ss.lineManual = false;
      renderEntityMarketSheet(true);
      return;
    }
    if (!t || !t.dataset || t.dataset.action !== 'notif-toggle') return;
    state.notif[t.dataset.key] = !!t.checked;
    var head = sheetEl.querySelector('.sec-head .badge');
    if (head && state.sheet && state.sheet.type === 'notifications') {
      head.textContent = prefsOnCount() + ' OF ' + PREF_ROWS.length + ' ON';
    }
  });

  /* Sticky Entity Hub bar is driven by the sheet scroll position. Scroll does
     not bubble, so listen in the capture phase on the sheet root. */
  sheetEl.addEventListener('scroll', function (e) {
    if (e.target && e.target.classList && e.target.classList.contains('sheet-body')) syncEmStickyBar();
  }, true);

  window.addEventListener('pagehide', function () { persistSlip(); });
  window.addEventListener('storage', function (e) {
    if (e.key !== ACTIVE_SLIP_KEY) return;
    var next = loadActiveSlip();
    state.slip.legs = next.legs;
    state.slip.stake = next.stake;
    state.slip.customStake = next.customStake;
    state.slip.customText = next.customText;
    render();
    refreshAddSheets();
    renderSlipDrawer();
    renderClearModal();
  });

  document.addEventListener('input', function (e) {
    var stakeTarget = e.target && (e.target.id === 'slipStakeInput' || e.target.id === 'slipCardStakeInput') ? 'slip'
      : e.target && e.target.id === 'tailStakeInput' ? 'tail'
      : e.target && e.target.id === 'transferStakeInput' ? 'transfer'
      : e.target && e.target.id === 'importStakeInput' ? 'import' : '';
    if (stakeTarget) {
      var sCtx = stakeContext(stakeTarget);
      if (sCtx) {
        var cleaned = cleanStakeText(e.target.value);
        sCtx.customStake = true;
        sCtx.customText = cleaned;
        sCtx.stake = parseStakeValue(cleaned);
        renderStakeContext(stakeTarget);
      }
      return;
    }
    if (e.target && e.target.id === 'slipImportText') { state.slipDrawer.importText = e.target.value; return; }
    if (e.target && e.target.id === 'statsSearch') state.stats.q = e.target.value;
    if (e.target && e.target.id === 'dkMarketSearch' && state.sheet && state.sheet.type === 'dkmarkets') {
      state.sheet.q = e.target.value;
      state.sheet.limit = 30;
      renderDkMarketsSheet(true);
    }
    if (e.target && e.target.id === 'propSearch' && state.sheet && state.sheet.type === 'props') {
      state.sheet.q = e.target.value;
      renderProps(true);
    }
  });

  document.addEventListener('input', function (e) {
    if (!e.target || !e.target.classList || !e.target.classList.contains('em-range')) return;
    var s = state.sheet;
    if (!s || s.type !== 'entity-market') return;
    var view = emView(s);
    var rungs = view.rungs || [];
    if (!rungs.length) return;
    var idx = Math.max(0, Math.min(rungs.length - 1, Math.round(Number(e.target.value) || 0)));
    var rung = rungs[idx];
    if (!rung) return;
    s.line = rung.line;
    s.lineManual = Math.abs(rung.line - view.ctx.mainLine) >= 0.01;
    renderEntityMarketSheet(true);
  });

  document.addEventListener('input', function (e) {
    if (!e.target || !e.target.classList || !e.target.classList.contains('pp-range')) return;
    var s = state.sheet;
    if (!s || s.type !== 'props') return;
    var wrap = e.target.closest ? e.target.closest('[data-pp-slide]') : null;
    if (!wrap) return;
    propSliderApply(s, wrap, Number(e.target.value) || 0);
  });

  /* v135: an open drawer slides away on a right swipe. The rail handles its
     own tap, vertical drag and left swipe in one pointer binding below. */
  (function initSlipSwipe() {
    var drawer = document.getElementById('slipDrawer');
    function swipeClose() {
      if (!state.slipDrawer.open) return;
      state.slipDrawer.open = false;
      state.slipDrawer.clearOpen = false;
      state.slipDrawer.conflict = null;
      renderSlipDrawer();
      renderClearModal();
    }
    function bindSwipe(el, onSwipe) {
      if (!el) return;
      var sx = 0, sy = 0, tracking = false;
      function start(x, y) { sx = x; sy = y; tracking = true; }
      function end(x, y) {
        if (!tracking) return;
        tracking = false;
        var dx = x - sx, dy = y - sy;
        if (Math.abs(dx) < 44 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
        onSwipe(dx, dy);
      }
      el.addEventListener('touchstart', function (e) {
        if (!e.touches || e.touches.length !== 1) { tracking = false; return; }
        start(e.touches[0].clientX, e.touches[0].clientY);
      }, { passive: true });
      el.addEventListener('touchend', function (e) {
        var t = e.changedTouches && e.changedTouches[0];
        if (t) end(t.clientX, t.clientY);
      }, { passive: true });
      el.addEventListener('pointerdown', function (e) {
        if (e.pointerType !== 'mouse') return;
        start(e.clientX, e.clientY);
      }, { passive: true });
      el.addEventListener('pointerup', function (e) {
        if (e.pointerType !== 'mouse') return;
        end(e.clientX, e.clientY);
      }, { passive: true });
    }
    bindSwipe(drawer, function (dx) {
      if (dx > 0) swipeClose();
    });
  })();

  /* v143: drag the side slip rail up or down; it snaps to the top or bottom
     of the usable screen and keeps that choice for the next visit. */
  var SLIP_RAIL_POS_KEY = 'dk_slip_rail_pos';
  function slipRailStoredPos() {
    try {
      var v = localStorage.getItem(SLIP_RAIL_POS_KEY);
      return v === 'top' || v === 'bottom' ? v : '';
    } catch (e) { return ''; }
  }
  function slipRailSavePos(pos) {
    try { localStorage.setItem(SLIP_RAIL_POS_KEY, pos); } catch (e) {}
  }
  function slipRailApplyPos(rail, pos) {
    rail.classList.toggle('rail-top', pos === 'top');
    rail.classList.toggle('rail-bottom', pos === 'bottom');
    rail.classList.remove('dragging');
    rail.style.removeProperty('top');
    rail.style.removeProperty('bottom');
    rail.style.removeProperty('transform');
  }
  function slipRailBounds(rail) {
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var sheetOpen = !!document.querySelector('.sheet-root.open');
    var top = 8;
    if (sheetOpen) {
      /* The sheet covers the top bar. Start just below its floating back and
         close buttons so the rail can travel nearly the whole screen. */
      top = Math.round(vh * 0.08) + 64;
    } else {
      var head = document.querySelector('.topbar');
      if (head && head.getBoundingClientRect) {
        var hr = head.getBoundingClientRect();
        if (hr.height > 0 && hr.bottom > 0) top = Math.max(top, hr.bottom + 12);
      }
    }
    var notice = document.getElementById('pwaUpdateNotice');
    if (notice && !notice.hidden) {
      var nr = notice.getBoundingClientRect();
      if (nr.height > 0 && nr.bottom > 0) top = Math.max(top, nr.bottom + 8);
    }
    var bottom = sheetOpen ? vh - 14 : vh - 10;
    if (!sheetOpen) {
      var tab = document.getElementById('tabbar');
      if (tab && tab.getBoundingClientRect) {
        var tr = tab.getBoundingClientRect();
        if (tr.height > 0 && tr.top > top) bottom = Math.min(bottom, tr.top - 12);
      }
    }
    var h = rail ? (rail.offsetHeight || 96) : 96;
    if (bottom - h < top) top = Math.max(8, bottom - h);
    return { top: Math.max(8, top), bottom: Math.min(vh - 8, bottom) };
  }
  (function initSlipRailDrag() {
    var rail = document.getElementById('slipRail');
    if (!rail) return;
    var storedPos = slipRailStoredPos();
    if (storedPos) slipRailApplyPos(rail, storedPos);
    var drag = { active: false, mode: '', pointerId: null, startX: 0, startY: 0, startTop: 0, height: 0, lastTop: 0, lastX: 0 };
    var suppressClick = false;
    function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
    function release(e) {
      if (!drag.active) return;
      var mode = drag.mode;
      var pointerId = drag.pointerId;
      drag.active = false;
      drag.mode = '';
      drag.pointerId = null;
      if (pointerId != null) { try { rail.releasePointerCapture(pointerId); } catch (err) {} }
      if (!mode) return;
      suppressClick = true;
      window.setTimeout(function () { suppressClick = false; }, 400);
      if (mode === 'swipe') {
        if (drag.lastX - drag.startX <= -44 && !state.slipDrawer.open && state.slip.legs.length >= 1) {
          openSlipDrawer();
          hubTick();
          renderSlipDrawer();
        }
        return;
      }
      var b = slipRailBounds(rail);
      var maxTop = Math.max(b.top, b.bottom - drag.height);
      var mid = b.top + (maxTop - b.top) / 2;
      var pos = drag.lastTop <= mid ? 'top' : 'bottom';
      slipRailApplyPos(rail, pos);
      slipRailSavePos(pos);
    }
    rail.addEventListener('pointerdown', function (e) {
      if (state.slipDrawer && state.slipDrawer.open) return;
      if (e.button != null && e.button !== 0) return;
      var r = rail.getBoundingClientRect();
      drag.active = true;
      drag.mode = '';
      drag.pointerId = e.pointerId;
      drag.startX = e.clientX;
      drag.startY = e.clientY;
      drag.startTop = r.top;
      drag.height = r.height;
      drag.lastTop = r.top;
      drag.lastX = e.clientX;
    });
    rail.addEventListener('pointermove', function (e) {
      if (!drag.active || e.pointerId !== drag.pointerId) return;
      var dx = e.clientX - drag.startX;
      var dy = e.clientY - drag.startY;
      drag.lastX = e.clientX;
      if (!drag.mode) {
        if (Math.abs(dy) >= 8 && Math.abs(dy) > Math.abs(dx)) {
          drag.mode = 'drag';
          rail.classList.add('dragging');
          try { rail.setPointerCapture(e.pointerId); } catch (err) {}
        } else if (Math.abs(dx) >= 10 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          drag.mode = 'swipe';
          try { rail.setPointerCapture(e.pointerId); } catch (err) {}
        } else {
          return;
        }
      }
      if (drag.mode === 'swipe') {
        if (e.cancelable) e.preventDefault();
        return;
      }
      var b = slipRailBounds(rail);
      var maxTop = Math.max(b.top, b.bottom - drag.height);
      var top = clamp(drag.startTop + dy, b.top, maxTop);
      drag.lastTop = top;
      rail.style.top = top + 'px';
      rail.style.bottom = 'auto';
      rail.style.transform = 'translate3d(0,0,0)';
      if (e.cancelable) e.preventDefault();
    });
    rail.addEventListener('pointerup', release);
    rail.addEventListener('pointercancel', release);
    rail.addEventListener('click', function (e) {
      if (!suppressClick) return;
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
  })();

  window.addEventListener('popstate', function () {
    if (state.sheetIgnorePop) { state.sheetIgnorePop = false; return; }
    var wasDepth = state.sheetHistoryDepth;
    var targetDepth = history.state && history.state.dkSheet ? Number(history.state.dkSheet) || 0 : 0;
    state.sheetHistoryDepth = Math.max(0, targetDepth);
    /* Browser Back from one player's lines returns to the Player Props list
       at its old scroll offset before it closes the sheet. Re-push the sheet
       marker so the next Back still closes normally. */
    if (state.sheet && state.sheet.type === 'props' && state.sheet.selKey) {
      propsBackToList();
      try { history.pushState({ dkSheet: wasDepth }, '', location.href); } catch (e) {}
      state.sheetHistoryDepth = wasDepth;
      state.sheetActive = state.sheet;
      return;
    }
    if (state.sheetStack.length) { restoreSheetFromStack(); return; }
    if (state.sheet) closeSheet('history');
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (state.slipDrawer.clearOpen) { closeClearSlipModal(); return; }
      if (state.slipDrawer.open) { state.slipDrawer.open = false; state.slipDrawer.conflict = null; renderSlipDrawer(); return; }
      closeSheet();
    }
    if (e.key === 'Enter' && e.target && e.target.id === 'statsSearch') runSearch(e.target.value, state.stats.league);

    /* Name links and cards are spans/divs, so give them Enter/Space too. */
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.closest) {
      var tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      var host = e.target.closest('[data-action]');
      if (host && host.tagName !== 'BUTTON' && host.tagName !== 'A') {
        e.preventDefault();
        host.click();
      }
    }
  });

  /* The top bar is sticky and its height depends on the safe area and the
     icons, so the ticker has to be told where the bar ends. A fixed 53px slid
     the strip a few pixels under the bar on some phones and cut the text. */
  function syncBarHeights() {
    var bar = document.querySelector('.topbar');
    if (!bar) return;
    var h = Math.round(bar.getBoundingClientRect().height);
    if (h > 0) document.documentElement.style.setProperty('--topbar-h', h + 'px');
  }
  syncBarHeights();

  window.addEventListener('resize', function () {
    syncBarHeights();
    mountCharts(mainEl);
    if (sheetRoot.classList.contains('open')) mountCharts(sheetEl);
  });
  window.addEventListener('orientationchange', function () {
    setTimeout(syncBarHeights, 250);
  });

  /* -------------------------------------------------------------------- BOOT */
  /* The top bar follows the board: live games first, then the next matchups.
     Rebuilding it only when its text changes keeps the scroll from restarting
     on every 5-second poll. */
  /* The strip is keyed by the games it shows. When only a score or a clock
     changes, each item gets new words and keeps its place, so the ticker
     never jumps back to the start on a poll. */
  var tickerIds = null;
  var tickerEmpty = null;

  function tickerBox() { return document.querySelector('.ticker'); }

  function tickerText(ev) {
    var live = ev.status.state === 'live';
    var a = ev.away, h = ev.home;
    var when = DK.clockLabel(ev.status);
    return live
      ? '<i>LIVE</i> ' + esc(a.abbr) + ' <b>' + esc(a.score == null ? '–' : a.score) + '</b> @ ' +
        esc(h.abbr) + ' <b>' + esc(h.score == null ? '–' : h.score) + '</b>' +
        (when ? ' <em>' + esc(when) + '</em>' : '')
      : esc(a.abbr) + ' @ ' + esc(h.abbr) + (when ? ' <em>' + esc(when) + '</em>' : '');
  }

  function tickerItem(ev) {
    var live = ev.status.state === 'live';
    var name = ev.away.abbr + ' @ ' + ev.home.abbr;
    return '<button type="button" class="tick-item' + (live ? ' is-live' : '') + '" data-action="open-game" data-game="' +
      esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-name="' + esc(name) + '" title="' + esc(name) + '">' +
      tickerText(ev) + '</button>';
  }

  /* The strip never scrolls by itself. It stays still like the rest of the
     screen and the reader can swipe it sideways for the other games. */
  function renderTicker() {
    var track = document.getElementById('tickerTrack');
    if (!track) return;
    var events = DK.store.events || [];
    var live = events.filter(function (e) { return e.status && e.status.state === 'live'; }).slice(0, 10);
    var up = events.filter(function (e) { return e.status && e.status.state === 'up'; }).slice(0, 10);
    var list = live.concat(up);
    var items = list.map(tickerItem);
    if (!items.length) {
      var empty = '<span class="tick-empty">' + esc(DK.store.boardError ? 'Schedule unavailable' : 'No games scheduled right now') + '</span>';
      if (empty === tickerEmpty) return;
      tickerEmpty = empty;
      tickerIds = null;
      track.innerHTML = empty;
      return;
    }
    tickerEmpty = null;
    var ids = list.map(function (e) { return e.id; }).join('|');
    if (ids === tickerIds) {
      var kids = track.children;
      if (kids.length === items.length) {
        for (var i = 0; i < kids.length; i++) {
          var ev = list[i];
          var text = tickerText(ev);
          var cls = 'tick-item' + (ev.status.state === 'live' ? ' is-live' : '');
          if (kids[i].__tickText !== text) { kids[i].__tickText = text; kids[i].innerHTML = text; }
          if (kids[i].className !== cls) kids[i].className = cls;
        }
        return;
      }
    }
    tickerIds = ids;
    var tbox = tickerBox();
    if (tbox) tbox.scrollLeft = 0;
    track.innerHTML = items.join('');
  }

  /* The board opens on the live games. When the day has none, the page moves
     to the next matchups, then to the finals, so nobody lands on an empty
     list. A status the reader tapped is left alone. */
  function settleTodayStatus() {
    var t = state.today;
    if (t.statusPicked || t.loading || DK.store.boardError) return;
    var c = DK.store.counts || {};
    if (!c[t.status]) t.status = c.live ? 'live' : c.up ? 'up' : c.final ? 'final' : t.status;
  }

  renderTicker();
  setInterval(function () { updateFreshPills(); }, 1000);

  window.addEventListener('offline', updateSync);
  window.addEventListener('online', updateSync);

  DK.on(function (evt, payload) {
    if (evt === 'board-error') {
      tickerIds = null;
      tickerEmpty = null;
      updateSync();
      renderTicker();
      return;
    }
    if (evt === 'board') {
      settleTodayStatus();
      DK.store.events.forEach(recordProb);
      pruneSavedSlips();
      /* A board poll patches only the numbers that moved and leaves every
         unchanged chart alone, so the live board and an open live game page
         have nothing moving or redrawing needlessly between polls. */
      if (state.sheet && state.sheet.type === 'game') renderGameSheet(true);
      if (state.sheet && state.sheet.type === 'entity-market' && state.sheet.ev && state.sheet.ev.status && state.sheet.ev.status.state === 'live') {
        var freshEntEv = DK.findEvent(state.sheet.id);
        if (freshEntEv) state.sheet.ev = freshEntEv;
        renderEntityMarketSheet(true);
      }
      updateFreshPills();
      softRender();
      return;
    }
    if (evt === 'game' && payload) {
      if (state.sheet && state.sheet.type === 'game' && state.sheet.id === payload.id) {
        state.sheet.loading = false;
        renderGameSheet(true);
      }
      if (state.tab === 'today' || state.tab === 'sports') softRender();
      renderSlipDrawer();
      updateFreshPills();
      return;
    }
    if (evt === 'game-error' && payload) {
      if (state.sheet && state.sheet.type === 'game' && state.sheet.id === payload.id) {
        state.sheet.error = payload.error;
        state.sheet.loading = false;
        renderGameSheet(true);
      }
    }
  });

  /* v138: route/button integrity helper. Returns a plain report so it can be
     read from the console or automated checks. */
  var DK_UI_HANDLED_ACTIONS = {
    'add-team': 1,
    'add-team-pick': 1,
    'bets-filter': 1,
    'board-next': 1,
    'board-prev': 1,
    'board-reload': 1,
    'board-today': 1,
    'boxing-back': 1,
    'boxing-division': 1,
    'boxing-event': 1,
    'boxing-fight': 1,
    'boxing-fighter': 1,
    'boxing-hub': 1,
    'boxing-more': 1,
    'boxing-more-results': 1,
    'boxing-publisher': 1,
    'boxing-retry': 1,
    'boxing-tab': 1,
    'clear-teams': 1,
    'close-sheet': 1,
    'compare-retry': 1,
    'dk-book': 1,
    'dk-focus': 1,
    'dk-market-book': 1,
    'dk-market-cat': 1,
    'dk-market-more': 1,
    'dk-market-retry': 1,
    'dk-parse': 1,
    'dk-post': 1,
    'dk-remove-leg': 1,
    'dk-stake': 1,
    'em-acc-toggle': 1,
    'em-deep': 1,
    'em-open-stat': 1,
    'em-retry': 1,
    'em-rung-add': 1,
    'em-setline': 1,
    'em-side': 1,
    'em-situ': 1,
    'em-smart-open': 1,
    'em-smart-toggle': 1,
    'em-stat': 1,
    'em-step': 1,
    'em-step-reset': 1,
    'em-tf': 1,
    'em-venue': 1,
    'em-view': 1,
    'feed-league': 1,
    'fold-card': 1,
    'game-retry': 1,
    'game-roster-retry': 1,
    'game-roster-toggle': 1,
    'game-sub': 1,
    'game-tab': 1,
    'game-tf': 1,
    'h2h-retry': 1,
    'h2h-tab': 1,
    'h2h-toggle': 1,
    'ii-player': 1,
    'ii-retry': 1,
    'import-open-leg': 1,
    'league-today': 1,
    'like-post': 1,
    'lk-toggle': 1,
    'market-team': 1,
    'notif-save': 1,
    'notif-toggle': 1,
    'open-article': 1,
    'open-athlete': 1,
    'open-book-app': 1,
    'open-book-odds': 1,
    'open-book-site': 1,
    'open-books': 1,
    'open-bracket': 1,
    'open-capper': 1,
    'open-compare': 1,
    'open-divisions': 1,
    'open-entity-market': 1,
    'open-feed': 1,
    'open-game': 1,
    'open-league': 1,
    'open-line-moves': 1,
    'open-live-sweat': 1,
    'open-notifications': 1,
    'open-pinned': 1,
    'open-player': 1,
    'open-player-props': 1,
    'open-profile': 1,
    'open-prop': 1,
    'open-props': 1,
    'open-saved-slips': 1,
    'open-slip-builder': 1,
    'open-stat-key': 1,
    'open-stats-teams': 1,
    'open-team': 1,
    'open-team-props': 1,
    'player-tab': 1,
    'post-slip': 1,
    'prop-cat': 1,
    'prop-player': 1,
    'prop-players': 1,
    'prop-quick-add': 1,
    'props-all': 1,
    'props-retry': 1,
    'refresh': 1,
    'saved-slip-load': 1,
    'saved-slip-load-no': 1,
    'saved-slip-load-yes': 1,
    'saved-slip-remove': 1,
    'saved-slip-remove-no': 1,
    'saved-slip-remove-yes': 1,
    'saved-slip-tail': 1,
    'set-book': 1,
    'sheet-back': 1,
    'slip-add': 1,
    'slip-best-launch': 1,
    'slip-clear': 1,
    'slip-clear-cancel': 1,
    'slip-clear-confirm': 1,
    'slip-clear-open': 1,
    'slip-conflict-keep': 1,
    'slip-conflict-swap': 1,
    'slip-dk-add': 1,
    'slip-dk-future-add': 1,
    'slip-drawer-min': 1,
    'slip-drawer-open': 1,
    'slip-drawer-view': 1,
    'slip-drawer-x': 1,
    'slip-goto-hub': 1,
    'slip-hub-all': 1,
    'slip-hub-futures-league': 1,
    'slip-hub-futures-retry': 1,
    'slip-hub-league': 1,
    'slip-hub-prop': 1,
    'slip-hub-props': 1,
    'slip-hub-props-retry': 1,
    'slip-hub-tab': 1,
    'slip-hub-view': 1,
    'slip-import-clear': 1,
    'slip-import-convert': 1,
    'slip-import-merge': 1,
    'slip-import-tail': 1,
    'slip-remove': 1,
    'slip-safer-line': 1,
    'slip-save-later': 1,
    'slip-stake': 1,
    'slip-sweat-all': 1,
    'slip-tail': 1,
    'slip-tail-post': 1,
    'slip-track-active': 1,
    'slip-track-remove': 1,
    'slip-x-add': 1,
    'smart-add': 1,
    'smart-load': 1,
    'sports-league': 1,
    'sports-standings': 1,
    'stake-other': 1,
    'stats-cat': 1,
    'stats-cat-cycle': 1,
    'stats-cat-pick': 1,
    'stats-clear-search': 1,
    'stats-filters': 1,
    'stats-find': 1,
    'stats-league': 1,
    'stats-mode': 1,
    'stats-stat': 1,
    'tab': 1,
    'tail-book': 1,
    'tail-confirm': 1,
    'tail-copy': 1,
    'tail-slip': 1,
    'tail-stake': 1,
    'team-retry': 1,
    'team-tab': 1,
    'toast-undo': 1,
    'today-league': 1,
    'today-league-open': 1,
    'today-search': 1,
    'today-status': 1,
    'today-team': 1,
    'toggle-live': 1,
    'toggle-pin': 1,
    'transfer-book': 1,
    'transfer-confirm': 1,
    'transfer-copy': 1,
    'transfer-stake': 1,
    'ufc-back': 1,
    'ufc-division': 1,
    'ufc-event': 1,
    'ufc-fight': 1,
    'ufc-fighter': 1,
    'ufc-hub': 1,
    'ufc-more-results': 1,
    'ufc-retry': 1,
    'ufc-tab': 1
  };
  window.DK_AUDIT_UI = function (opts) {
    opts = opts || {};
    var handlers = DK_UI_HANDLED_ACTIONS || {};
    var drawerEl = document.getElementById('slipDrawer');
    var scope = null;
    if (opts.scope === 'drawer' || (!opts.scope && slipDrawerRoot.classList.contains('open'))) scope = drawerEl;
    else if (opts.scope === 'sheet' || (!opts.scope && sheetRoot.classList.contains('open'))) scope = sheetEl;
    else scope = opts.root || document;
    if (!scope) return { ok: false, failures: [{ reason: 'no-scope' }] };
    function shown(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      if (r.width <= 0.5 || r.height <= 0.5) return false;
      var p = el;
      while (p && p !== document.documentElement) {
        if (p.hidden) return false;
        if (p.getAttribute && p.getAttribute('aria-hidden') === 'true') return false;
        var cs = getComputedStyle(p);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        p = p.parentElement;
      }
      return true;
    }
    var nodes = Array.prototype.slice.call(scope.querySelectorAll('button, [role="button"], [data-action]'));
    if (scope.matches && scope.matches('button, [role="button"], [data-action]')) nodes.unshift(scope);
    var failures = [], checked = 0, seen = [];
    nodes.forEach(function (el) {
      if (seen.indexOf(el) >= 0) return;
      seen.push(el);
      if (!shown(el)) return;
      checked += 1;
      var action = el.getAttribute('data-action') || '';
      var tag = el.tagName.toLowerCase();
      var cls = String(el.className && el.className.baseVal != null ? el.className.baseVal : el.className || '').slice(0, 80);
      var text = String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      var label = el.getAttribute('aria-label') || text || tag;
      var r = el.getBoundingClientRect();
      var disabled = !!(el.disabled || el.getAttribute('aria-disabled') === 'true');
      var rec = { action: action || '(none)', tag: tag, cls: cls, label: label, width: Math.round(r.width), height: Math.round(r.height), disabled: disabled };
      if (!disabled) {
        var hasHandler = !!(action && (handlers[action] || action === 'notif-toggle'));
        if (!action) {
          var direct = el.id === 'slipRail' || el.id === 'pwaUpdateButton' || el.id === 'pwaOfflineNotice';
          hasHandler = !!direct;
        }
        if (!hasHandler) failures.push(Object.assign({ reason: 'no-handler' }, rec));
      }
      if (r.width <= 0.5 || r.height <= 0.5) failures.push(Object.assign({ reason: 'zero-box' }, rec));
      if (r.height < 39.5) failures.push(Object.assign({ reason: 'small-touch', need: 40 }, rec));
      var tabEl = document.getElementById('tabbar');
      var dockTop = tabEl && getComputedStyle(tabEl).display !== 'none' ? tabEl.getBoundingClientRect().top : window.innerHeight;
      var visL = r.left, visR = r.right, visT = r.top, visB = r.bottom;
      var anc = el.parentElement;
      while (anc && anc !== document.body) {
        var acs = getComputedStyle(anc);
        if (/(hidden|auto|scroll|clip)/.test(acs.overflowX + ' ' + acs.overflowY)) {
          var ar = anc.getBoundingClientRect();
          if (ar.width > 0 && ar.height > 0) {
            visL = Math.max(visL, ar.left); visR = Math.min(visR, ar.right);
            visT = Math.max(visT, ar.top); visB = Math.min(visB, ar.bottom);
          }
        }
        anc = anc.parentElement;
      }
      var topClip = 0;
      if (scope === document) {
        var tbEl = document.querySelector('.topbar');
        if (tbEl) {
          var tbCs = getComputedStyle(tbEl);
          if (tbCs.position === 'sticky' || tbCs.position === 'fixed') {
            var tbR = tbEl.getBoundingClientRect();
            if (tbR.bottom > 0 && tbR.bottom < dockTop) topClip = tbR.bottom;
          }
        }
      }
      var inView = visB > topClip && visT < dockTop && visR > 0 && visL < window.innerWidth;
      if (inView && !disabled) {
        var cx = visL + (visR - visL) / 2;
        var top = Math.max(visT, topClip), bot = Math.min(visB, dockTop);
        var left = Math.max(visL, 0), right = Math.min(visR, window.innerWidth);
        var fractions = [0.5, 0.25, 0.75, 0.1, 0.9];
        var reached = false, sawHit = false;
        if (bot - top >= 4 && right - left >= 4) {
          fractions.forEach(function (f) {
            if (reached) return;
            var py = top + (bot - top) * f;
            if (py <= 0 || py >= window.innerHeight) return;
            var hit = document.elementFromPoint(cx, py);
            if (!hit) return;
            sawHit = true;
            if (hit === el || el.contains(hit)) {
              var hitAct = hit.closest ? hit.closest('[data-action], button, [role="button"]') : null;
              if (!hitAct || hitAct === el) reached = true;
            }
          });
          if (sawHit && !reached) failures.push(Object.assign({ reason: 'blocked-hit' }, rec));
        }
      }
    });
    var docEl = document.documentElement;
    var pageOverflow = Math.max(0, docEl.scrollWidth - window.innerWidth);
    var scopeOverflow = Math.max(0, scope.scrollWidth - scope.clientWidth);
    if (pageOverflow > 1 || (scope !== document && scopeOverflow > 1)) {
      failures.push({ reason: 'horizontal-overflow', pageOverflow: pageOverflow, scopeOverflow: scopeOverflow, viewport: window.innerWidth });
    }
    var counts = {};
    failures.forEach(function (f) { counts[f.reason] = (counts[f.reason] || 0) + 1; });
    var report = {
      ok: failures.length === 0,
      scope: scope === sheetEl ? 'sheet' : (scope === drawerEl ? 'drawer' : 'document'),
      checked: checked,
      width: window.innerWidth,
      height: window.innerHeight,
      overflowX: pageOverflow,
      summary: counts,
      failures: failures
    };
    return report;
  };

  /* The launch splash holds still for a moment, then hides itself. Freeze
     the CSS clock at once, then start it after the first real painted frame
     so slow script parsing or a service-worker reload can never eat the
     hold time and make the splash flash past. */
  var splashEl = document.getElementById('splash');
  if (splashEl) {
    splashEl.classList.add('splash-hold');
    var splashStarted = false;
    var runSplash = function () {
      if (splashStarted || !splashEl.parentNode) return;
      /* A hidden tab or preview frame does not paint. Wait until it is seen
         so the splash cannot run and finish before the reader looks at it. */
      if (document.visibilityState === 'hidden') return;
      splashStarted = true;
      splashEl.classList.remove('splash-hold');
      splashEl.classList.add('splash-go');
      var reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      window.setTimeout(function () {
        if (splashEl.parentNode) splashEl.parentNode.removeChild(splashEl);
      }, reduced ? 2000 : 2600);
    };
    var splashRaf = window.requestAnimationFrame || function (fn) { return window.setTimeout(fn, 16); };
    splashRaf(function () { splashRaf(runSplash); });
    /* A background tab does not paint frames. Start anyway so the splash is
       gone by the time the reader looks at the app. */
    window.setTimeout(runSplash, 700);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') splashRaf(function () { splashRaf(runSplash); });
    });
  }

  /* Keep the page at its real size: no pinch zoom can leave the UI magnified,
     soft and panning too fast. touch-action above handles double taps; these
     listeners cover iOS Safari's gesture events and multi-touch pinch. */
  function blockZoom(e) {
    if (e.cancelable) e.preventDefault();
  }
  document.addEventListener('gesturestart', blockZoom, { passive: false });
  document.addEventListener('gesturechange', blockZoom, { passive: false });
  document.addEventListener('gestureend', blockZoom, { passive: false });
  document.addEventListener('touchstart', function (e) {
    if (e.touches && e.touches.length > 1 && e.cancelable) e.preventDefault();
  }, { passive: false });
  document.addEventListener('touchmove', function (e) {
    if (e.touches && e.touches.length > 1 && e.cancelable) e.preventDefault();
  }, { passive: false });

  /* iPhone Safari and a home-screen PWA can drop the mobile viewport after
     the phone sleeps, the app is backgrounded or the screen rotates (WebKit
     bug 262207). WebKit then lays the page out at the ~980px desktop width
     and scales it down to fit the phone: text looks pixelated and one swipe
     scrolls several screens. A pinch or page zoom below 100% looks the same.
     Track the real screen width and the visual zoom, and repair any drift:
     first toggle the viewport tag so WebKit lays the page out again at device
     size, then as a last resort do one throttled full reload (which also
     resets a stuck pinch zoom). Never react to height changes: on iPhone
     Safari documentElement.clientHeight stays at the toolbar-open height
     while window.innerHeight grows by ~60px when the toolbar hides, so a
     height check would misfire on every scroll. */
  (function guardPhoneViewport() {
    var meta = document.querySelector('meta[name="viewport"]');
    if (!meta) return;
    var ua = navigator.userAgent || '';
    var plat = navigator.platform || '';
    var sw = Number(window.screen && window.screen.width) || 0;
    var sh = Number(window.screen && window.screen.height) || 0;
    var sMin = Math.min(sw, sh), sMax = Math.max(sw, sh);
    var isPhone = /iPhone|iPod/.test(ua) || /iPhone|iPod/.test(plat) ||
      (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1 && sMin <= 500);
    var coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    if (!isPhone && !(coarse && sMin && sMin <= 500 && sMax <= 1024)) return;
    var BASE = meta.getAttribute('content') || 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover';
    /* Drop both maximum-scale and viewport-fit for one layout pass. WebKit
       queues a fresh device-width layout when viewport-fit changes; putting
       it back restores the full-bleed safe-area layout. */
    var FLAT = 'width=device-width, initial-scale=1';
    var repairing = false, tries = 0, timer = 0, checkTimer = 0, okTimer = 0, cooldownUntil = 0, healthyW = 0;

    function layoutW() {
      return Math.round(window.innerWidth || document.documentElement.clientWidth || 0);
    }
    function zoomScale() {
      var vv = window.visualViewport;
      return vv && typeof vv.scale === 'number' ? vv.scale : 1;
    }
    function expectedW() {
      var w = layoutW();
      var ih = Number(window.innerHeight) || 0;
      /* Portrait uses the short screen side, landscape the long one. A spike
         well past that is WebKit's 980px desktop fallback. Legitimately
         narrower layouts (split view, display zoom) are never flagged. */
      if (sMin && sMax) return w <= ih ? sMin : sMax;
      return healthyW || 0;
    }
    function widthBad() {
      var w = layoutW();
      if (!w) return false;
      var cap = Math.max(expectedW(), healthyW);
      return !!(cap && w > cap + 10);
    }
    function zoomBad() {
      return Math.abs(zoomScale() - 1) > 0.02;
    }
    function drift() {
      return widthBad() || zoomBad();
    }
    function markHealthy() {
      healthyW = layoutW();
      tries = 0;
      if (okTimer) return;
      /* After a few healthy seconds the next incident may reload again. */
      okTimer = window.setTimeout(function () {
        okTimer = 0;
        if (drift()) return;
        try {
          sessionStorage.removeItem('dk_vp_reload');
          sessionStorage.removeItem('dk_vp_reloads');
        } catch (e) {}
      }, 3500);
    }
    function reloadOnce() {
      /* Pause repairs for a while even when the reload is skipped, so a
         focused field or a throttle cannot leave the meta toggling fast. */
      cooldownUntil = Date.now() + 15000;
      try {
        var last = Number(sessionStorage.getItem('dk_vp_reload') || 0);
        var count = Number(sessionStorage.getItem('dk_vp_reloads') || 0);
        if (last && Date.now() - last < 30000) return;
        if (count >= 2 && last && Date.now() - last < 120000) return;
        var ae = document.activeElement;
        if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName || '')) return;
        sessionStorage.setItem('dk_vp_reload', String(Date.now()));
        sessionStorage.setItem('dk_vp_reloads', String(last && Date.now() - last < 120000 ? count + 1 : 1));
      } catch (e) { return; }
      window.location.reload();
    }
    function repair() {
      if (repairing || Date.now() < cooldownUntil) return;
      if (document.visibilityState === 'hidden') return;
      repairing = true;
      tries += 1;
      window.clearTimeout(timer);
      meta.setAttribute('content', FLAT);
      void document.documentElement.offsetWidth;
      timer = window.setTimeout(function () {
        meta.setAttribute('content', BASE);
        void document.documentElement.offsetWidth;
        repairing = false;
        window.clearTimeout(timer);
        timer = window.setTimeout(function () {
          if (!drift()) { markHealthy(); return; }
          if (tries < 2) { repair(); return; }
          /* The viewport meta toggle did not clear it (or the reader pinched
             below 100%). A full reload is the last resort: it reads the
             viewport fresh and resets zoom. Throttled so it cannot loop. */
          reloadOnce();
        }, 240);
      }, 80);
    }
    function check() {
      if (document.visibilityState === 'hidden' || repairing) return;
      if (drift()) repair();
      else markHealthy();
    }
    function scheduleCheck(delay) {
      window.clearTimeout(checkTimer);
      checkTimer = window.setTimeout(check, delay || 90);
    }
    if (!widthBad()) healthyW = layoutW();
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        scheduleCheck(90);
        window.setTimeout(check, 700);
      }
    });
    window.addEventListener('pageshow', function () {
      scheduleCheck(90);
      window.setTimeout(check, 700);
    });
    window.addEventListener('focus', function () {
      scheduleCheck(140);
      window.setTimeout(check, 650);
    });
    window.addEventListener('orientationchange', function () {
      scheduleCheck(380);
      window.setTimeout(check, 1100);
    });
    window.addEventListener('resize', function () { if (!repairing) scheduleCheck(140); });
    window.addEventListener('gestureend', function () { scheduleCheck(140); });
    document.addEventListener('touchend', function () {
      if (zoomBad()) scheduleCheck(200);
    }, { passive: true });
    document.addEventListener('focusin', function () {
      window.setTimeout(check, 260);
      window.setTimeout(check, 900);
    }, true);
    document.addEventListener('focusout', function () {
      window.setTimeout(check, 260);
      window.setTimeout(check, 900);
    }, true);
    if (window.visualViewport && window.visualViewport.addEventListener) {
      /* Pinch zoom and input-focus zoom fire visualViewport resize, not window
         resize, so listen there too. */
      window.visualViewport.addEventListener('resize', function () {
        if (!repairing) scheduleCheck(180);
      });
      window.visualViewport.addEventListener('scroll', function () {
        if (!repairing && zoomBad()) scheduleCheck(180);
      });
    }
    /* Slow watchdog: even if iOS swallows an event, drift is caught within a
       second and healed. It only reads numbers, so it costs almost nothing. */
    window.setInterval(function () {
      if (document.visibilityState === 'visible') check();
    }, 1500);
    scheduleCheck(120);
    window.setTimeout(check, 900);
  })();

  /* Keep the right-edge slip rail clear of the PWA update banner and give
     the Today league chip bar a safe right gutter for the rail handle. */
  function syncUpdateBannerState() {
    var notice = document.getElementById('pwaUpdateNotice');
    var visible = !!(notice && !notice.hidden && notice.getAttribute('aria-hidden') !== 'true' && notice.offsetParent !== null);
    document.body.classList.toggle('has-update-banner', visible);
    if (visible) {
      var cs = getComputedStyle(notice);
      var shift = Math.ceil(notice.getBoundingClientRect().height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0));
      document.documentElement.style.setProperty('--dk-update-shift', shift + 'px');
    } else {
      document.documentElement.style.removeProperty('--dk-update-shift');
    }
  }
  var updateNoticeEl = document.getElementById('pwaUpdateNotice');
  if (updateNoticeEl) {
    if (window.MutationObserver) {
      new MutationObserver(syncUpdateBannerState).observe(updateNoticeEl, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
    }
    window.addEventListener('resize', syncUpdateBannerState);
  }
  syncUpdateBannerState();

  startHubPropTimer();

  render();
  DK.refreshBoard().then(function () {
    state.today.loading = false;
    settleTodayStatus();
    DK.startPolling();
    DK.store.events.forEach(recordProb);
    softRender();
  }).catch(function (err) {
    state.today.loading = false;
    DK.store.boardError = err.message || 'feed unavailable';
    DK.startPolling();
    softRender();
  });
})();
