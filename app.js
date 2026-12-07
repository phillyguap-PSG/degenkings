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

  var state = {
    tab: 'today',
    book: (function () { try { return localStorage.getItem(BOOK_KEY) || 'espn'; } catch (e) { return 'espn'; } })(),
    today: {
      league: 'all', status: 'up', myTeams: loadTeams(), selected: [], q: '',
      open: null,
      /* null = the live board. A YYYYMMDD string means the reader stepped to
         another day/week with the stepper. */
      date: null,
      loading: false
    },
    stats: {
      mode: 'players', league: 'nba', cat: 'general', q: '', results: null,
      loading: false, error: null,
      stat: 'points', leaders: null, leadersKey: null, leadersLoading: false, leadersError: null
    },
    feed: { league: 'all', likes: {}, posts: [], shared: [], sharedAt: 0, sharedError: null, sharedBusy: false },
    dkImport: null,
    tail: null,
    sports: { standingsLeague: 'nba' },
    bets: { filter: 'all' },
    notif: loadPrefs(),
    slip: { legs: [], stake: 100 },
    transfer: null,
    tickets: [],
    sheet: null,
    probHistory: {},
    lastSeries: {},
    newsIndex: {},
    trends: {}
  };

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
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { toastEl.classList.remove('show'); }, 2200);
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

  function setSeries(canvas, values, opts) {
    if (!canvas) return;
    var key = canvas.dataset.id + ':' + (canvas.dataset.chart || 'card');
    var target = resample(values.length ? values : [50, 50], 60);
    var prev = state.lastSeries[key] || target;
    var from = resample(prev, 60);
    state.lastSeries[key] = target;
    canvas.__anim = { from: from, to: target, t0: (window.performance || Date).now(), dur: 700 };
    if (canvas.__raf) cancelAnimationFrame(canvas.__raf);
    var step = function () {
      var now = (window.performance || Date).now();
      var a = canvas.__anim;
      if (!a) return;
      var p = Math.min(1, (now - a.t0) / a.dur);
      var ease = 1 - Math.pow(1 - p, 3);
      var blended = a.to.map(function (v, i) { return a.from[i] + (v - a.from[i]) * ease; });
      drawChart(canvas, blended, opts || {});
      if (p < 1) canvas.__raf = requestAnimationFrame(step);
      else canvas.__raf = null;
    };
    step();
  }

  function drawChart(canvas, values, opts) {
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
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

  /* If the server could not derive a live line (upstream odds gap), build a
     plain one from the score and the clock rather than showing the closing
     number under a LIVE badge. This is labelled as a model line, never as a
     book quote. */
  function fallbackLiveLine(ev, o) {
    if (!ev || !ev.status || ev.status.state !== 'live') return null;
    var hs = ev.home && ev.home.score, as = ev.away && ev.away.score;
    if (hs == null || as == null) return null;
    var margin = Number(hs) - Number(as);
    if (!isFinite(margin)) return null;

    var periods = ev.league === 'nba' || ev.league === 'cbb' ? 4
      : ev.league === 'nfl' || ev.league === 'cfb' ? 4
        : ev.league === 'nhl' ? 3 : ev.league === 'mlb' ? 9 : 2;
    var p = Number(ev.status.period) || 1;
    var frac = Math.min(1, Math.max(0.02, (p - 1) / periods + 0.12));
    var scored = Number(hs) + Number(as);
    var base = (o && o.open && o.open.total != null) ? Number(o.open.total)
      : (o && o.total != null) ? Number(o.total)
        : (ev.league === 'nba' || ev.league === 'cbb' ? 225
          : ev.league === 'nfl' || ev.league === 'cfb' ? 45
            : ev.league === 'nhl' ? 6 : ev.league === 'mlb' ? 8.5 : 2.5);
    var pace = scored / frac;
    var w = Math.min(0.92, 0.35 + frac * 1.3);
    var total = Math.round((pace * w + base * (1 - w)) * 2) / 2;
    if (total < scored + 0.5) total = scored + 0.5;

    var homeSpread = -Math.round(margin * 2) / 2;
    if (margin > 0 && homeSpread > 0) homeSpread = -0.5;
    if (margin < 0 && homeSpread < 0) homeSpread = 0.5;

    return {
      awaySpread: homeSpread === 0 ? 0 : -homeSpread,
      homeSpread: homeSpread,
      total: total,
      awayML: null,
      homeML: null,
      model: true
    };
  }

  function oddsRow(ev) {
    var o = ev.odds;
    if (!o) return '<div class="odds-none">No line posted for this game yet.</div>';
    var openA = o.open && o.open.awaySpread;

    /* A live game's "now" line is the derived live line, not the book's
       closing number — the feed's current block does not tick during play. */
    var isLive = ev.status.state === 'live';
    var ll = (isLive && o.liveLine) ? o.liveLine : (isLive ? fallbackLiveLine(ev, o) : null);
    var nowAway = ll ? ll.awaySpread : o.awaySpread;
    var nowHome = ll ? ll.homeSpread : o.homeSpread;
    var nowTotal = ll ? ll.total : o.total;
    /* A live game's price moves with the line, so use the live moneyline when
       the model has one instead of repeating the pre-game number. */
    var nowAwayML = (ll && ll.awayML != null) ? ll.awayML : o.awayML;
    var nowHomeML = (ll && ll.homeML != null) ? ll.homeML : o.homeML;

    var moved = openA != null && nowAway != null && openA !== nowAway;
    var totalMoved = o.open && o.open.total != null && nowTotal != null && o.open.total !== nowTotal;
    var liveTag = isLive
      ? '<span class="badge b-mag">LIVE LINE</span>'
      : '<span class="badge b-cyan">' + (ev.status.state === 'final' ? 'CLOSING' : 'PRE-GAME') + '</span>';

    return '<div class="odds-head"><span class="odds-src">' + esc(o.provider || 'ESPN') + '</span>' + liveTag +
        (moved || totalMoved ? '<span class="badge b-gold">MOVED</span>' : '') +
        (ll ? '<span class="badge b-green">UPDATES</span>' : '') + '</div>' +
      '<div class="gc-lines">' +
        marketBox('Spread ' + linkTeam(ev.away.id, ev.away.abbr, ev.league), oddsLine(nowAway), oddsLine(o.awaySpreadOdds),
          moved ? (Math.abs(nowAway) > Math.abs(openA) ? 'var(--red)' : 'var(--green)') : '') +
        marketBox('Total', nowTotal != null ? 'O/U ' + nowTotal : '—', oddsLine(o.overOdds),
          totalMoved ? (nowTotal > o.open.total ? 'var(--red)' : 'var(--green)') : '') +
        marketBox('Moneyline', oddsLine(nowAwayML) + ' / ' + oddsLine(nowHomeML),
          linkTeam(ev.away.id, ev.away.abbr, ev.league) + ' / ' + linkTeam(ev.home.id, ev.home.abbr, ev.league)) +
      '</div>' +
      '<div class="open-row">' +
        '<span>OPEN</span><b>' + linkTeam(ev.away.id, ev.away.abbr, ev.league) + ' ' + oddsLine(openA) + '</b>' +
        '<b>' + (o.open && o.open.total != null ? 'O/U ' + o.open.total : '—') + '</b>' +
        '<b>' + oddsLine(o.open && o.open.awayML) + ' / ' + oddsLine(o.open && o.open.homeML) + '</b>' +
        '<span>' + (isLive ? 'LIVE' : 'NOW') + '</span>' +
        '<b>' + linkTeam(ev.away.id, ev.away.abbr, ev.league) + ' ' + oddsLine(nowAway) + '</b>' +
        '<b>' + (nowTotal != null ? 'O/U ' + nowTotal : '—') + '</b>' +
        '<b>' + oddsLine(nowAwayML) + ' / ' + oddsLine(nowHomeML) + '</b>' +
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
        teamRow(ev.away, ev.home.score, live || final, ev.league) +
        teamRow(ev.home, ev.away.score, live || final, ev.league) +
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
        '<div class="wp-label"><span>' + linkTeam(ev.away.id, ev.away.abbr, ev.league) + ' ' + awayP +
          '%</span><span>WIN PROBABILITY</span><span>' + linkTeam(ev.home.id, ev.home.abbr, ev.league) + ' ' + homeP + '%</span></div>' +
        '<div class="wp-bar"><div class="wp-a" style="width:' + awayP + '%"></div><div class="wp-b" style="width:' + homeP + '%"></div></div>' +
        '<canvas class="wp-canvas" data-id="' + esc(ev.id) + '" data-chart="card"></canvas>' +
      '</div>' +
      '<div class="gc-foot">' +
        '<button class="btn sm" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="stats">TEAM STATS</button>' +
        '<button class="btn sm" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="players">PLAYERS</button>' +
        '<button class="btn sm" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="slips">BET SLIPS</button>' +
        '<button class="btn sm primary" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="trends">TRENDS</button>' +
      '</div>' +
    '</article>';
  }

  function teamRow(t, oppScore, showScore, league) {
    var win = showScore && t.score != null && oppScore != null && t.score > oppScore;
    var ls = (t.linescores || []).filter(function (v) { return v != null; });
    return '<button class="team-row team-row-btn" data-action="open-team" data-id="' + esc(t.id) + '" data-abbr="' + esc(t.abbr) +
        '" data-league="' + esc(league) + '" data-name="' + esc(t.name || t.abbr) + '">' +
      logoImg(t.logo, 'team-logo-img', t.abbr) +
      '<span class="team-name">' + esc(t.name || t.abbr) +
        (t.record ? '<span class="team-rec">' + esc(t.record) + '</span>' : '') + '</span>' +
      '<span style="flex:1"></span>' +
      (ls.length ? '<span class="linescore">' + ls.join(' · ') + '</span>' : '') +
      '<span class="team-score ' + (showScore ? (win ? 'win' : 'lose') : 'lose') + '">' +
        (showScore && t.score != null ? t.score : '–') + '</span>' +
    '</button>';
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

    var rows = leagues.filter(function (l) {
      if (picked && l.id !== picked) return false;
      return DK.eventsFor(l.id).some(function (e) { return e.status.state === active; });
    }).sort(function (a, b) {
      return DK.liveCountFor(b.id) - DK.liveCountFor(a.id);
    });

    /* Picking a league opens its board straight away (set in the handler). */

    return '<section class="hero">' +
        '<div class="hero-k">TODAY IN SPORTS</div>' +
        '<h1 class="hero-t">Every game, <em>one place</em></h1>' +
        '<p class="hero-s">Live scores, upcoming games and completed results for the selected day in your local time.</p>' +
      '</section>' +
      '<div class="chip-row" style="margin-top:14px">' +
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
        '<button class="btn" data-action="refresh">⟳ REFRESH</button>' +
      '</div>' +
      (!state.today.loading && Object.keys(s.byLeague).some(function (id) {
        return (!picked || id === picked) && (s.byLeague[id].offset === 'error' || s.byLeague[id].offset === 'slow');
      }) ? '<div class="banner">Some schedule feeds are unavailable; the selected day may be incomplete. <button class="btn sm" data-action="board-reload">RETRY</button></div>' : '') +
      '<div>' + (state.today.loading ? '<div class="empty">Loading games for ' + esc(fmtDay(boardDate())) + '…</div>' : leagueAccordion(rows, active)) + '</div>' +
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
        return '<div class="empty">Could not load ' + esc(dayName) + '\'s games.<br>' +
          '<span style="font-size:11px;color:var(--muted-2)">' + esc(err) + '</span><br>' +
          '<button class="btn sm" style="margin-top:10px" data-action="board-reload">TRY AGAIN</button></div>';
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
      return '<div class="banner">Live feed unreachable: ' + esc(DK.store.boardError) +
        ' <button class="btn sm" data-action="refresh">RETRY</button></div>';
    }
    if (!DK.store.events.length) {
      return '<div class="banner" style="background:rgba(255,197,61,.08);border-color:rgba(255,197,61,.3);color:#ffd479">' +
        'No games on the board — the feed has nothing scheduled in the next few days for the leagues we track.' +
        ' <button class="btn sm" data-action="refresh">RETRY</button></div>';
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
      '<span class="update-txt">' + (at ? 'updated ' + DK.relative(at) + ' · every ' + Math.round(DK.store.pollMs / 1000) + 's' : 'connecting to feed…') + '</span>' +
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
  var TEAM_COLORS = {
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
  function teamColorForAbbr(abbr) {
    var key = String(abbr || '').toUpperCase();
    var hex = TEAM_COLORS[key];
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
    /* Only near-black club colours need lifting to read on the dark UI. */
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
        '<div class="hero-k">THE SLATE</div>' +
        '<h1 class="hero-t">Every sport, <em>one board</em></h1>' +
        '<p class="hero-s">' + (s.counts.live || 0) + ' live games, ' + (s.counts.up || 0) +
          ' still to come across ' + leagues.length + ' leagues. Tap a league for its card, its scores and its locker room.</p>' +
      '</section>' +
      '<div class="books-card">' +
        '<div class="books-title">YOUR SPORTSBOOK</div>' +
        '<div class="books-name">' + esc(book.name) + '</div>' +
        '<div class="books-actions">' +
          '<button class="btn primary" style="flex:1" data-action="open-book-site">OPEN ' + esc(book.name.toUpperCase()) + '</button>' +
          '<button class="btn ghost" data-action="open-books">CHANGE</button>' +
        '</div>' +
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
          '<div><div class="trend-name">' + linkTeam(ev.away.id, ev.away.abbr, league) + ' @ ' +
            linkTeam(ev.home.id, ev.home.abbr, league) + '</div>' +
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
      '<button class="sec-link" data-action="tab" data-tab="plus">POST</button></div>' +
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

  var SLIP_BOOK_META = {
    dk: { key: 'dk', short: 'DK', name: 'DraftKings', cls: 'bk-dk' },
    fd: { key: 'fd', short: 'FD', name: 'FanDuel', cls: 'bk-fd' },
    novig: { key: 'novig', short: 'NV', name: 'Novig', cls: 'bk-nv' }
  };

  function slipBookMeta(slip) {
    var s = slip || {};
    var key = s.bookKey || s.book || '';
    if (key === 'fd' || key === 'FanDuel') return SLIP_BOOK_META.fd;
    if (key === 'novig' || key === 'Novig') return SLIP_BOOK_META.novig;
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
        '<div class="chip-row" style="padding:0 0 8px">' +
          [['dk', 'DRAFTKINGS'], ['fd', 'FANDUEL'], ['novig', 'NOVIG']].map(function (b) {
            return '<button class="pill' + (meta.key === b[0] ? ' active' : '') + '" data-action="dk-book" data-v="' + b[0] + '">' + b[1] + '</button>';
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
    var stake = im.stake || 25;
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
      '<div class="chip-row" style="padding:0;margin-top:10px">' +
        SLIP_STAKES.map(function (s) {
          return '<button class="pill' + (stake === s ? ' active' : '') + '" data-action="dk-stake" data-v="' + s + '">$' + s + '</button>';
        }).join('') +
      '</div>' +
      '<div class="slipcard-foot">' +
        '<div class="slipcard-pay"><span class="slipcard-k">$' + stake + ' pays</span><b>$' + (stake * dec).toFixed(2) + '</b></div>' +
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
        : '<div class="empty" style="padding:14px">No slips posted yet. Post a slip on the POST tab to be first.</div>') +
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
    var ev = legEvent(leg);
    if (!ev || !ev.odds) return null;
    var o = ev.odds;
    /* Side detection looks at the selection only: the game line carries both
       teams, so including it would match both sides of a moneyline. */
    var text = ((leg.team || '') + ' ' + (leg.market || '')).toLowerCase();
    var away = textHasTeam(text, ev.away);
    var home = textHasTeam(text, ev.home);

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
    state.tail = { slip: slip, book: tailBook, stake: slip.stake || 25, done: false };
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
    var stake = Number(t.stake) || 25;
    var pays = complete ? stake * dec : 0;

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
      '<div class="chip-row" style="margin-top:8px">' +
        SLIP_STAKES.map(function (s) {
          return '<button class="pill' + (stake === s ? ' active' : '') + '" data-action="tail-stake" data-v="' + s + '">$' + s + '</button>';
        }).join('') +
      '</div>' +
      '<div class="xfer-sum">' +
        '<div><span class="xfer-k">Priced live</span><b>' + livePriced + '/' + rows.length + '</b></div>' +
        '<div><span class="xfer-k">Current odds</span><b style="color:var(--gold)">' + (complete ? esc(oddsLine(toAmerican(dec))) : '—') + '</b></div>' +
        '<div><span class="xfer-k">$' + stake + ' pays</span><b style="color:var(--green)">' + (complete ? '$' + pays.toFixed(2) : '—') + '</b></div>' +
      '</div>' +
      (complete ? '' : '<div class="wrap"><p class="muted" style="font-size:10px;margin:0">Player props and any leg without a live price keep their posted number; the total only shows when every leg is priced.</p></div>') +
      (t.done
        ? '<div class="xfer-done"><div class="xfer-done-k">TAIL SENT TO ' + esc(bk.name.toUpperCase()) + '</div>' +
            '<div class="xfer-done-t">Legs copied · $' + stake + ' · ' + (complete ? esc(oddsLine(toAmerican(dec))) : 'check the book\'s price') + '</div>' +
            '<div class="xfer-done-s">Paste them into ' + esc(bk.name) + ' — books do not accept prefilled slips from a link.</div></div>' +
          '<div class="wrap" style="margin-top:10px;display:flex;gap:8px">' +
            '<a class="btn primary" style="flex:1" href="' + esc(bk.url) + '" target="_blank" rel="noopener noreferrer">OPEN ' + esc(bk.name.toUpperCase()) + '</a>' +
            '<button class="btn" data-action="close-sheet">DONE</button></div>'
        : '<div class="wrap" style="margin-top:12px;display:flex;gap:8px">' +
            '<button class="btn" style="flex:1" data-action="tail-copy">COPY LEGS</button>' +
            '<button class="btn primary" style="flex:1" data-action="tail-confirm">TAIL &amp; OPEN ' + esc(bk.short) + '</button></div>') +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px;line-height:1.5;margin:0">' +
        'Prices are the live market feed, not a quote from ' + esc(bk.name) + '. A sportsbook cannot be pre-filled from a website, so tailing copies the legs and opens the book for you to place them.</p></div>';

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
  function copySlip(slip) {
    var txt = slipText(slip);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { toast('Legs copied — paste them into your book'); }, function () { copyFallback(txt); });
    } else copyFallback(txt);
  }
  function copyFallback(txt) {
    var ta = document.createElement('textarea');
    ta.value = txt;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    toast(ok ? 'Legs copied — paste them into your book' : 'Copy is blocked in this browser');
  }

  /* ==================================================================
     UNIVERSAL SLIP
     Build a parlay from the live lines on the board, then import it
     into a book. A book that does not list a leg skips that leg and
     the slip is re-priced on what is left: a partial transfer.
     ================================================================== */

  var SLIP_STAKES = [25, 50, 100, 250];
  /* How often a book skips a leg. Real sportsbooks need their own feed,
     so this is a stable sample model, not live book data. */
  var BOOK_SKIP = { espn: 10, dk: 20, fd: 25, mgm: 30, czr: 35, pin: 15, novig: 20 };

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
    var s = String(leg.key || leg.market || '') + '|' + bookId;
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 16777619) >>> 0; }
    var rate = BOOK_SKIP[bookId] != null ? BOOK_SKIP[bookId] : 20;
    return (h % 100) >= rate;
  }

  /* One market from a live game, priced from the feed. */
  function legFrom(ev, kind, side) {
    var o = ev.odds || {};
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
    if (!isFinite(odds) || odds === 0) odds = -110;
    return {
      key: ev.id + ':' + kind + ':' + side,
      game: away + ' @ ' + home,
      market: market,
      odds: odds,
      dec: toDecimal(odds),
      showOdds: true
    };
  }

  function marketPicker(ev) {
    var o = ev.odds || {};
    var inSlip = {};
    state.slip.legs.forEach(function (l) { inSlip[l.key] = 1; });
    function btn(kind, side, label, price) {
      var key = ev.id + ':' + kind + ':' + side;
      var p = Number(price);
      if (!isFinite(p) || p === 0) p = -110;
      return '<button class="mk' + (inSlip[key] ? ' on' : '') + '" data-action="slip-add" data-game="' + esc(ev.id) +
        '" data-kind="' + kind + '" data-side="' + side + '">' + esc(label) + '<i>' + esc(oddsLine(p)) + '</i></button>';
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
    '</div>';
  }

  function slipCardHTML() {
    var legs = state.slip.legs;
    var stake = state.slip.stake || 100;
    var pays = stake * combinedDecimal(legs);
    return '<div class="slipcard">' +
      '<div class="slipcard-top">' +
        '<div><div class="slipcard-k">UNIVERSAL SLIP</div>' +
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
      '<div class="chip-row" style="padding:0;margin-top:10px">' +
        SLIP_STAKES.map(function (s) {
          return '<button class="pill' + (stake === s ? ' active' : '') + '" data-action="slip-stake" data-v="' + s + '">$' + s + '</button>';
        }).join('') +
      '</div>' +
      '<div class="slipcard-foot">' +
        '<div class="slipcard-pay"><span class="slipcard-k">$' + stake + (legs.some(function (l) { return l.estimated; }) ? ' estimated payout' : ' pays') + '</span><b>$' + pays.toFixed(2) + '</b></div>' +
        '<button class="btn sm primary" data-action="slip-tail">TRANSFER TO ' + esc(bookOf(state.book).short) + '</button>' +
      '</div>' +
    '</div>';
  }

  function slipSection() {
    var legs = state.slip.legs;
    var pickers = DK.store.events.filter(function (e) {
      return e.odds && e.status.state !== 'final';
    }).slice(0, 6).map(marketPicker).filter(Boolean).join('');
    return '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">UNIVERSAL SLIP</h2>' +
        '<p class="sec-sub">Build from live lines, then send the legs your book carries</p></div>' +
        (legs.length ? '<button class="sec-link" data-action="slip-clear">CLEAR</button>' : '') + '</div>' +
      (legs.length
        ? slipCardHTML()
        : '<div class="empty" style="padding:14px">No legs yet — add one from the board below.</div>') +
      (pickers
        ? '<div class="sec-head" style="margin-top:14px"><div><h3 class="sec-title" style="font-size:12.5px">ADD A LEG</h3>' +
          '<p class="sec-sub">Live prices · tap again to remove</p></div></div>' + pickers
        : '<div class="empty">No games with lines on the board right now.</div>') +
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
    state.transfer = { slip: slip, book: state.book, stake: slip.stake || 100, done: false };
    state.sheet = { type: 'transfer' };
    renderTransfer();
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
    var dec = combinedDecimal(avail);
    var pays = avail.length ? t.stake * dec : 0;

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
        return '<div class="trend-row"' + (r.ok ? '' : ' style="opacity:.62"') + '>' +
          '<div><div class="trend-name">' + esc(r.leg.game) + '</div>' +
          '<div class="trend-meta">' + esc(r.leg.market) +
            (r.ok
              ? (r.leg.showOdds ? ' · ' + esc(oddsLine(r.leg.odds)) : '')
              : (r.leg.estimated ? ' · model estimate; not a verified sportsbook offer' : ' · not offered on ' + esc(bk.name))) + '</div></div>' +
          '<span class="badge ' + (r.ok ? 'b-green' : 'b-dtd') + '">' + (r.ok ? 'AVAILABLE' : 'SKIPPED') + '</span>' +
        '</div>';
      }).join('') +
      '<div class="chip-row" style="margin-top:8px">' +
        SLIP_STAKES.map(function (s) {
          return '<button class="pill' + (t.stake === s ? ' active' : '') + '" data-action="transfer-stake" data-v="' + s + '">$' + s + '</button>';
        }).join('') +
      '</div>' +
      (avail.length
        ? '<div class="xfer-sum">' +
            '<div><span class="xfer-k">Odds</span><b style="color:var(--gold)">' + esc(oddsLine(toAmerican(dec))) + '</b></div>' +
            '<div><span class="xfer-k">$' + t.stake + ' pays</span><b style="color:var(--green)">$' + pays.toFixed(2) + '</b></div>' +
          '</div>' +
          (t.done
            ? '<div class="xfer-done">' +
                '<div class="xfer-done-k">TRANSFERRED</div>' +
                '<div class="xfer-done-t">' + avail.length + ' of ' + t.slip.legs.length + ' legs on ' + esc(bk.name) + '</div>' +
                '<div class="xfer-done-s">' + esc(oddsLine(toAmerican(dec))) + ' · $' + t.stake + ' pays $' + pays.toFixed(2) + '</div>' +
                (skipped.length
                  ? '<div class="xfer-done-s" style="color:var(--gold)">Left out: ' +
                    skipped.map(function (r) { return esc(r.leg.market); }).join(', ') + '</div>'
                  : '') +
              '</div>' +
              '<div class="wrap" style="margin-top:10px;display:flex;gap:8px">' +
                '<a class="btn primary" style="flex:1" href="' + esc(bk.url) + '" target="_blank" rel="noopener noreferrer">OPEN ' +
                  esc(bk.name.toUpperCase()) + '</a>' +
                '<button class="btn" data-action="close-sheet">DONE</button>' +
              '</div>'
            : '<div class="wrap" style="margin-top:12px"><button class="btn wide primary" data-action="transfer-confirm">' +
                'TRANSFER ' + avail.length + ' OF ' + t.slip.legs.length + ' LEGS TO ' + esc(bk.name.toUpperCase()) + '</button></div>')
        : '<div class="wrap" style="margin-top:12px"><div class="empty" style="padding:16px">None of these legs are offered on ' +
            esc(bk.name) + '. Pick another book above.</div></div>') +
      '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px;line-height:1.5;margin:0">' +
        'Leg availability is a sample model — no sportsbook API is connected. Open the book to place the legs it carries.</p></div>';

    openSheet(shell('Universal slip card', esc(t.slip.legs.length) + ' legs · ' + esc(bk.name), body));
    if (y) {
      var body2 = sheetEl.querySelector('.sheet-body');
      if (body2) body2.scrollTop = y;
    }
  }

  /* ------------------------------------------------------------------- PLUS */
  function viewPlus() {
    loadSharedSlips();
    return '<section class="hero wrap"><div class="hero-k">SHARE</div>' +
        '<h1 class="hero-t">Post a slip</h1>' +
        '<p class="hero-s">Drop a pick and it lands in the community feed</p></section>' +
      '<div class="composer">' +
        '<div class="post-head">' +
          '<span class="face" style="width:34px;height:34px;background:linear-gradient(140deg,var(--gold),var(--magenta))">DR</span>' +
          '<div class="post-who"><div class="post-name">degenking_rj</div><div class="post-sub">Posting to the community feed</div></div>' +
        '</div>' +
        '<textarea id="composerText" class="textarea" rows="4" placeholder="What are you playing tonight?"></textarea>' +
        '<div class="composer-row">' +
          '<button class="btn sm" data-action="open-books">BOOK: ' + esc(bookOf(state.book).short) + '</button>' +
          '<button class="btn primary" data-action="post-slip" style="flex:1">POST TO FEED</button>' +
        '</div>' +
      '</div>' +
      dkImportSection() +
      slipSection() +
      '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">LIVE GAMES TO TAIL</h2>' +
        '<p class="sec-sub">Tap for lines, box score and win probability</p></div></div>' +
        (DK.store.events.filter(function (e) { return e.status.state !== 'final'; }).slice(0, 6).map(function (ev) {
          return '<div class="trend-row" data-action="open-game" data-game="' + esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-gtab="stats">' +
            '<div><div class="trend-name">' + linkTeam(ev.away.id, ev.away.abbr, ev.league) + ' @ ' +
              linkTeam(ev.home.id, ev.home.abbr, ev.league) + '</div>' +
            '<div class="trend-meta">' + esc(DK.clockLabel(ev.status)) + ' · ' +
              (ev.odds && ev.odds.total != null ? 'O/U ' + ev.odds.total : 'no line') + '</div></div>' +
            '<span class="badge b-cyan">' + leagueLogo(ev.league, 'chip') + esc(lgOf(ev.league).name) + '</span></div>';
        }).join('') || '<div class="empty">No games on the board.</div>') +
      '</section>';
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
        ? '<section class="sec"><div class="sec-head"><div><h2 class="sec-title">TRANSFERRED SLIPS</h2>' +
            '<p class="sec-sub">Sent from the universal slip card this session</p></div></div>' +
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
                '<div class="bet-meta" style="margin-top:6px;color:var(--green)">Transferred · $' + tk.stake +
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
        var tId = b.team ? teamIdFor(betLeague, b.team) : null;
        return '<article class="bet"' + (x.s.ev
          ? ' data-action="open-game" data-game="' + esc(x.s.ev.id) + '" data-league="' + esc(betLeague) + '" data-gtab="stats"'
          : '') + '>' +
          '<div class="bet-top">' +
            '<div><div class="bet-name">' + esc(b.name) + '</div><div class="bet-meta">' + esc(b.type) + '</div></div>' +
            '<div class="bet-amt">$' + b.stake.toLocaleString() + '<small style="color:' + x.s.tone + '">' + esc(b.odds) + '</small></div>' +
          '</div>' +
          '<div class="bet-bar"><i style="width:' + pctW + '%;background:' + x.s.tone + '"></i></div>' +
          '<div class="bet-meta" style="margin-top:6px;color:' + x.s.tone + '">' + esc(x.s.label) +
            (b.team ? ' · ' + linkTeam(tId, b.team, betLeague, 'muted') : '') + '</div>' +
        '</article>';
      }).join('') : '<div class="empty">Nothing in this bucket.</div>');
  }

  /* ------------------------------------------------------------------ SHEET */
  var watchedGameId = null;

  function openSheet(html) {
    /* leaving a game for another sheet: stop its live poll */
    if (watchedGameId && !(state.sheet && state.sheet.type === 'game')) {
      DK.unwatchGame(watchedGameId);
      watchedGameId = null;
    }
    sheetEl.innerHTML = html;
    sheetRoot.classList.add('open');
    sheetRoot.setAttribute('aria-hidden', 'false');
    var b = sheetEl.querySelector('.sheet-body');
    if (b) b.scrollTop = 0;
    mountCharts(sheetEl);
  }
  function closeSheet() {
    var sheet = state.sheet;
    /* A drill-down page (a UFC weight class, a boxing card) closes back to the
       list it was opened from instead of all the way out to the board. */
    if (sheet && sheet.previous) {
      state.sheet = sheet.previous;
      if (sheet.type === 'ufc') renderUfc();
      else if (sheet.type === 'boxing') renderBoxing();
      return;
    }
    if (watchedGameId) {
      DK.unwatchGame(watchedGameId);
      watchedGameId = null;
    }
    stopTailPoll();
    sheetRoot.classList.remove('open');
    sheetRoot.setAttribute('aria-hidden', 'true');
    state.sheet = null;
  }
  function shell(title, sub, body, actions) {
    return '<div class="sheet-grab"></div>' +
      '<div class="sheet-head"><div><div class="sheet-title">' + title + '</div>' +
      (sub ? '<div class="sheet-sub">' + sub + '</div>' : '') + '</div>' +
      '<div class="sheet-actions">' + (actions || '') +
      '<button class="sheet-x" data-action="close-sheet" aria-label="Close">✕</button></div></div>' +
      '<div class="sheet-body">' + body + '</div>';
  }

  /* ------------------------------------------------------------- GAME SHEET */
  var GAME_TABS = [
    ['stats', 'TEAM STATS'], ['lines', 'LINES'], ['players', 'PLAYERS'], ['slips', 'BET SLIPS'], ['trends', 'TRENDS'],
    ['matchup', 'MATCHUP'], ['rankings', 'RANKINGS'], ['scout', 'AI SCOUT']
  ];

  function openGame(id, league, tab, name) {
    if (league === 'ufc') { openUfc('hub'); return; }
    if (!id) { toast('Pick a game first'); return; }
    state.sheet = { type: 'game', id: id, league: league, tab: tab || 'stats', name: name || '', loading: true };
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

  function teamLink(base, t) {
    return '<em class="lname" role="button" tabindex="0" data-action="open-team" data-id="' + esc(t.id) +
      '" data-abbr="' + esc(t.abbr) + '" data-league="' + esc(base.league) +
      '" data-name="' + esc(t.name || t.abbr) + '">' + esc(t.abbr) + '</em>';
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

    return '<div class="wp-card preg">' +
        '<div class="wtop"><span class="wk">PRE-GAME PROBABILITY</span>' +
          '<span class="wv">BEFORE ' + esc(startWord(base.league)) + '</span></div>' +
        '<div class="wp-nums">' +
          '<span><b>' + mp.away + '%</b> ' + teamLink(base, base.away) + '</span>' +
          '<span><b>' + mp.home + '%</b> ' + teamLink(base, base.home) + '</span>' +
        '</div>' +
        '<div class="wp-bar"><div class="wp-a" style="width:' + mp.away + '%"></div>' +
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

    return '<div class="wp-card">' +
        '<div class="wtop"><span class="wk">WIN PROBABILITY</span>' +
          '<span class="wv">LIVE</span></div>' +
        '<div class="wp-nums">' +
          '<span><b>' + awayP + '%</b> ' + teamLink(base, base.away) + '</span>' +
          '<span><b>' + homeP + '%</b> ' + teamLink(base, base.home) + '</span>' +
        '</div>' +
        '<div class="wp-bar"><div class="wp-a" style="width:' + awayP + '%"></div>' +
          '<div class="wp-b" style="width:' + homeP + '%"></div></div>' +
        '<canvas class="wp-canvas wp-area" data-id="' + esc(s.id) + '" data-chart="big"></canvas>' +
        '<div class="wp-foot"><span>' + esc(startWord(base.league)) + '</span><span>NOW</span></div>' +
        '<div class="preg-note">' + (fromFeed ? 'Live from the ESPN feed' : 'Live model: score margin and time remaining') +
          ' · ' + esc(DK.clockLabel(base.status)) + ' · updates every 10s</div>' +
      '</div>';
  }

  /* ==================================================================
     PROPS
     Graded props for whoever is on screen. Every number comes from the
     player's real game log (see props.js); the app only decides which
     players belong to the game, team or matchup being looked at.
     ================================================================== */

  var propsCache = {};     /* league:id:matchup -> built prop list */
  var propsPending = {};   /* league:id:matchup -> promise */
  var propsScrollY = 0;    /* scroll position of the props board */

  function propsFor(league, playerId, name, team, opponent, number, gameId) {
    var key = [league, playerId, team, opponent, gameId].join(':');
    if (propsCache[key]) return Promise.resolve(propsCache[key]);
    if (propsPending[key]) return propsPending[key];
    propsPending[key] = DK.API.player(league, playerId).then(function (data) {
      var list = PROPS.build(data, {
        id: playerId, gameId: gameId || '', name: name, team: team, opponent: opponent, league: league, number: number || ''
      });
      propsCache[key] = list;
      delete propsPending[key];
      return list;
    }).catch(function (err) {
      delete propsPending[key];
      return [];
    });
    return propsPending[key];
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
    state.sheet = {
      type: 'props',
      scope: opts.scope || 'matchup',
      league: opts.league || state.stats.league,
      gameId: opts.gameId || null,
      teamId: opts.teamId || null,
      teamAbbr: opts.teamAbbr || '',
      title: opts.title || 'Graded props',
      sub: opts.sub || '',
      players: opts.players || null,
      list: null,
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

  function gradeAvailable(s, players, gameId) {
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
        return propsFor(s.league, p.id, p.name, p.team, p.opponent, p.number, gameId);
      }));
    });
  }

  function loadProps() {
    var s = state.sheet;
    if (!s || s.type !== 'props') return;
    var work;
    if (s.scope === 'player' && s.players && s.players.length) {
      var p = s.players[0];
      var game = propGameForTeam(s.league, p.teamId, p.team);
      work = game ? gradeAvailable(s, [p], game.id) : Promise.reject(new Error('No current game found for this player; props are withheld.'));
    } else if (s.scope === 'team' && s.teamId) {
      var teamGame = propGameForTeam(s.league, s.teamId, s.teamAbbr);
      work = teamGame ? DK.API.team(s.league, s.teamId, true).then(function (d) {
        if (d.rosterError) throw new Error('Roster unavailable: ' + d.rosterError);
        var candidates = (d.roster || []).filter(function (r) { return r.id && !r.injury; }).map(function (r) {
          return { id: r.id, name: r.name, team: s.teamAbbr, number: r.jersey };
        });
        return gradeAvailable(s, candidates, teamGame.id);
      }) : Promise.reject(new Error('No current game found for this team; props are withheld.'));
    } else if (s.scope === 'matchup' && s.gameId) {
      work = DK.refreshGame(s.league, s.gameId).then(function (g) {
        return gamePropCandidates(g, s.league).then(function (players) { return gradeAvailable(s, players, s.gameId); });
      });
    } else if (s.scope === 'board') {
      var events = DK.eventsFor(s.league).filter(function (e) { return e.status.state !== 'final'; }).slice(0, 3);
      work = events.length ? Promise.all(events.map(function (e) {
        return DK.refreshGame(s.league, e.id).then(function (g) {
          return gamePropCandidates(g, s.league).then(function (players) { return gradeAvailable(s, players, e.id); });
        });
      })).then(function (groups) { return [].concat.apply([], groups); }) : Promise.reject(new Error('No current games found; props are withheld.'));
    } else work = Promise.reject(new Error('Nothing to grade here yet.'));
    work.then(function (lists) {
      if (state.sheet !== s) return;
      var flat = [];
      lists.forEach(function (list) { flat = flat.concat(list || []); });
      s.list = PROPS.rank(flat);
      s.loading = false;
      renderProps();
    }).catch(function (err) {
      if (state.sheet !== s) return;
      s.loading = false;
      s.error = err.message || 'Availability or props unavailable';
      renderProps();
    });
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
        '<span class="prop-line">' + esc(p.lineText) + '</span>' +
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

  function renderProps() {
    var s = state.sheet;
    if (!s || s.type !== 'props') return;
    var body = '';

    if (s.loading) {
      body = '<div class="skeleton-row"><span></span><span></span><span></span></div>' +
        '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:11px">' +
        'Reading game logs and grading every market…</p></div>';
    } else if (s.error) {
      body = '<div class="banner" style="margin:12px 14px">' + esc(s.error) +
        ' <button class="btn sm" data-action="props-retry">RETRY</button></div>';
    } else if (!s.list || !s.list.length) {
      body = '<div class="empty">No eligible graded props for this ' + esc(s.scope) + '.<br>' +
        '<span style="font-size:11px">Players with reported availability concerns are excluded; a prop also needs at least three games of data.</span></div>';
    } else {
      var best = s.list.slice(0, 12);
      /* A real count of strong grades, not a threshold that sits at zero. */
      var strong = s.list.filter(function (p) {
        return p.score >= 64;
      });
      body =
        '<div class="wrap" style="padding-bottom:6px">' +
          '<p class="muted" style="font-size:11px;line-height:1.5;margin:0">' +
          'Every number is computed from the player\'s last ' + (s.list[0].of10 || 10) +
          ' real games. Lines are estimates, not sportsbook markets. Players with reported availability concerns are excluded, but an unlisted player is not confirmed to play. Check official lineups and your sportsbook before betting.</p>' +
        '</div>' +
        '<div class="prop-kpis">' +
          '<div class="pk"><span>GRADED</span><b>' + s.list.length + '</b></div>' +
          '<div class="pk"><span>B+ OR BETTER</span><b style="color:var(--mint)">' + strong.length + '</b></div>' +
          '<div class="pk"><span>BEST</span><b style="color:var(--gold)">' + esc(s.list[0].grade) + '</b></div>' +
        '</div>' +
        '<div class="lb-head"><span class="t">TOP GRADED PROPS</span>' +
          '<span class="s">BEST FIRST</span></div>' +
        best.map(propRow).join('') +
        (s.list.length > best.length
          ? '<div class="wrap" style="margin-top:6px"><button class="btn wide" data-action="props-all">' +
            'SHOW ALL ' + s.list.length + ' GRADED PROPS</button></div>'
          : '') +
        '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px;line-height:1.5">' +
          'Grades weigh hit rate, the gap between projection and line, consistency, and how the player ' +
          'has done against this opponent. "NEW" means the log has no prior game against them, so no ' +
          'matchup grade is claimed.</p></div>';
    }

    openSheet(shell(esc(s.title), esc(s.sub || lgOf(s.league).name + ' · graded props'), body));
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
          '<div class="pd-market">' + esc(p.name) + ' over ' + esc(p.lineText) + '</div></div>' +
      '</div>' +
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
        '<button class="btn primary" style="flex:1" data-action="prop-add-leg">CHECK AVAILABILITY &amp; ADD</button>' +
        '<button class="btn" style="flex:1" data-action="close-sheet">DONE</button>' +
      '</div>' +
      '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px;line-height:1.5">' +
        'The line shown is the player\'s own median over these games, not a sportsbook number. Adding to the slip assumes -110 odds; this is not a sportsbook quote. Availability can change; check official lineups.</p></div>';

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
          '<button class="sheet-x gh-x" data-action="close-sheet" aria-label="Close">✕</button>' +
          '<div class="sheet-body"><div class="game-head">' +
            '<div class="gh-k">' + leagueLogo(s.league, 'xs') + '<span>' + esc(lgOf(s.league).name) + '</span></div>' +
            '<h2 class="gh-title">' + esc(s.name || 'Loading matchup…') + '</h2>' +
            '<div class="gh-note">Pulling the box score, lines and analytics for this game.</div>' +
          '</div><div class="skeleton-row"><span></span><span></span><span></span></div></div>';
        sheetRoot.classList.add('open');
        sheetRoot.setAttribute('aria-hidden', 'false');
        return;
      }
      closeSheet();
      toast(s.error ? 'Matchup unavailable: ' + s.error : 'That matchup is no longer available');
      return;
    }
    var L = lgOf(s.league || base.league);
    var away = base.away, home = base.home;
    var isLive = base.status.state === 'live';
    var isUp = base.status.state === 'up';

    var head = '<div class="game-head">' +
        '<div class="gh-k">' + leagueLogo(base.league || s.league, 'xs') + '<span>' + esc(L.name) + '</span></div>' +
        '<h2 class="gh-title">' +
          '<span class="lname" role="button" tabindex="0" data-action="open-team" data-id="' + esc(away.id) +
            '" data-abbr="' + esc(away.abbr) + '" data-league="' + esc(base.league || s.league) +
            '" data-name="' + esc(away.name || away.abbr) + '">' + esc(away.name || away.abbr) + '</span>' +
          ' at ' +
          '<span class="lname" role="button" tabindex="0" data-action="open-team" data-id="' + esc(home.id) +
            '" data-abbr="' + esc(home.abbr) + '" data-league="' + esc(base.league || s.league) +
            '" data-name="' + esc(home.name || home.abbr) + '">' + esc(home.name || home.abbr) + '</span>' +
        '</h2>' +
        '<div class="gh-teams">' +
          '<div class="gh-team away" role="button" tabindex="0" data-action="open-team" data-id="' + esc(away.id) +
            '" data-abbr="' + esc(away.abbr) + '" data-league="' + esc(base.league || s.league) +
            '" data-name="' + esc(away.name || away.abbr) + '">' + logoImg(away.logo, 'gh-logo', away.abbr) +
            '<span class="gh-ab">' + esc(away.abbr) + '</span>' +
            '<span class="gh-sc">' + (away.score == null ? '–' : away.score) + '</span></div>' +
          '<div class="gh-team home" role="button" tabindex="0" data-action="open-team" data-id="' + esc(home.id) +
            '" data-abbr="' + esc(home.abbr) + '" data-league="' + esc(base.league || s.league) +
            '" data-name="' + esc(home.name || home.abbr) + '">' + logoImg(home.logo, 'gh-logo', home.abbr) +
            '<span class="gh-ab">' + esc(home.abbr) + '</span>' +
            '<span class="gh-sc">' + (home.score == null ? '–' : home.score) + '</span></div>' +
        '</div>' +
        '<div class="gh-status">' +
          (isLive ? '<span class="gh-live"><i></i>LIVE</span>' : '') +
          '<span class="gh-clock">' + esc(DK.clockLabel(base.status)) + '</span>' +
        '</div>' +
        '<div class="gh-note">' + (isLive
          ? 'Score, drives and box score refresh every 10 seconds while this is open.'
          : isUp ? 'Lines and matchup detail update with the feed. Tip-off is ' + esc(DK.clockLabel(base.status)) + '.'
          : 'Final. Lines are the closing numbers and the box score is complete.') + '</div>' +
        (function () {
          var bc = base.broadcast || (ev && ev.broadcast) || '';
          var vn = base.venue || (ev && ev.venue) || '';
          var nt = base.note || (ev && ev.note) || '';
          if (!bc && !vn && !nt) return '';
          return '<div class="gh-watch"><span class="wk">WATCH</span>' +
            (bc ? '<span class="wv">' + esc(bc) + '</span>' : '') +
            (nt ? '<span class="wv">' + esc(nt) + '</span>' : '') +
            (vn ? '<span class="wv">' + esc(vn) + '</span>' : '') +
          '</div>';
        })() +
      '</div>';

    var o = (g && g.oddsAll && g.oddsAll[0]) || (ev && ev.odds) || null;
    var ll = (isLive && o && o.liveLine) ? o.liveLine : (isLive ? fallbackLiveLine(base, o) : null);
    var lAway = ll ? ll.awaySpread : (o && o.awaySpread);
    var lHome = ll ? ll.homeSpread : (o && o.homeSpread);
    var lTotal = ll ? ll.total : (o && o.total);
    var lineCard = '<div class="line-card">' +
        '<div class="lk">' + leagueLogo(base.league || s.league, 'xs') +
          (isLive ? 'LIVE LINE' : isUp ? 'CURRENT LINE' : 'FINAL LINE · BEFORE ' + esc(startWord(base.league))) +
          (ll ? '<span class="badge b-green" style="margin-left:auto">UPDATES LIVE</span>' : '') + '</div>' +
        '<div class="line-grid">' +
          '<div class="line-cell"><div class="cl">AWAY</div>' +
            '<div class="cl lname" role="button" tabindex="0" style="color:var(--cyan);margin-top:2px" data-action="open-team" data-id="' + esc(away.id) +
              '" data-abbr="' + esc(away.abbr) + '" data-league="' + esc(base.league || s.league) +
              '" data-name="' + esc(away.name || away.abbr) + '">' + esc(away.abbr) + '</div>' +
            '<div class="cv">' + oddsLine(lAway) + '</div></div>' +
          '<div class="line-cell mid"><div class="cl">TOTAL</div>' +
            '<div class="cv">' + (lTotal != null ? lTotal : '—') + '</div></div>' +
          '<div class="line-cell"><div class="cl">HOME</div>' +
            '<div class="cl lname" role="button" tabindex="0" style="color:var(--mint);margin-top:2px" data-action="open-team" data-id="' + esc(home.id) +
              '" data-abbr="' + esc(home.abbr) + '" data-league="' + esc(base.league || s.league) +
              '" data-name="' + esc(home.name || home.abbr) + '">' + esc(home.abbr) + '</div>' +
            '<div class="cv">' + oddsLine(lHome) + '</div></div>' +
        '</div>' +
        '<div class="line-ml">' +
          '<span class="ml-k">MONEYLINE</span>' +
          '<b>' + esc(away.abbr) + ' ' + oddsLine(ll && ll.awayML != null ? ll.awayML : (o && o.awayML)) + '</b>' +
          '<b>' + esc(home.abbr) + ' ' + oddsLine(ll && ll.homeML != null ? ll.homeML : (o && o.homeML)) + '</b>' +
        '</div>' +
        (ll
          ? '<div class="preg-note">Live model line · ' + ll.scored + ' points on the board, ' +
            ll.progress + '% of the game gone · rebuilds every 10s' +
            (o && o.total != null ? ' · pre-game total was ' + o.total : '') +
            (ll.baselineFrom === 'default' ? ' · no pre-game line posted, using a sport default' : '') +
          '</div>'
          : '') +
      '</div>';

    var wpCard = isLive ? liveProbCard(s, base, ev, g) : preGameCard(base, ev, g, o, L);
    if (isLive && !wpCard) wpCard = '';

    /* Graded props for this matchup: the headline action on the sheet. */
    var propsCard = '<div class="props-cta">' +
        '<div class="pc-left">' +
          '<div class="pc-k">GRADED PROPS</div>' +
          '<div class="pc-t">What is worth a look in this game</div>' +
          '<div class="pc-s">Matchup grade, projection, hit rate and a plain read on every market.</div>' +
        '</div>' +
        '<button class="btn primary pc-go" data-action="open-props" data-game="' + esc(s.id) +
          '" data-title="' + esc(away.abbr + ' at ' + home.abbr + ' props') +
          '" data-sub="' + esc(L.name + ' · graded from real game logs') + '">VIEW PROPS</button>' +
      '</div>';

    var content = head + conditionsCard(base, ev) + lineCard + wpCard + propsCard +
      '<div class="box-head"><span class="bk">ESPN BOX SCORE</span>' +
        '<button class="br" data-action="game-retry">REFRESH</button></div>' +
      '<div class="boxtabs">' + GAME_TABS.map(function (t) {
        return '<button class="boxtab' + (s.tab === t[0] ? ' on' : '') + '" data-action="game-tab" data-v="' + t[0] + '">' + t[1] + '</button>';
      }).join('') + '</div>' +
      (s.error ? '<div class="banner" style="margin:10px 16px">' + esc(s.error) +
        ' <button class="btn sm" data-action="game-retry">RETRY</button></div>' : '') +
      '<div style="padding-bottom:26px">' +
        (s.loading && !g ? '<div class="skeleton-row"><span></span><span></span><span></span></div>' : gameTabHTML(s, g, ev, base)) +
      '</div>';

    sheetEl.innerHTML = '<div class="sheet-grab"></div>' +
      '<button class="sheet-x gh-x" data-action="close-sheet" aria-label="Close">✕</button>' +
      '<div class="sheet-body">' + content + '</div>';
    sheetRoot.classList.add('open');
    sheetRoot.setAttribute('aria-hidden', 'false');
    mountCharts(sheetEl);
    var nb = sheetEl.querySelector('.sheet-body');
    if (nb) nb.scrollTop = keepScroll ? scrollTop : 0;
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

  function gameTabHTML(s, g, ev, base) {
    if (s.tab === 'stats') return tabTeamStats(g);
    if (s.tab === 'lines') return tabLines(s, g, ev, base);
    if (s.tab === 'players') return tabPlayers(g, base);
    if (s.tab === 'slips') return tabSlips(ev, base);
    if (s.tab === 'trends') return tabTrends(g);
    if (s.tab === 'matchup') return tabMatchup(g, ev, base) + tabPlayers(g, base);
    if (s.tab === 'rankings') return tabRankings(base);
    if (s.tab === 'scout') return tabScout(s, g, base);
    return tabTeamStats(g);
  }

  function tabSlips(ev, base) {
    var out = '';
    if (ev) {
      out += '<div class="lb-head"><span class="t">ADD A LEG</span><span class="s">LIVE PRICES</span></div>' +
        marketPicker(ev);
    }
    out += state.slip.legs.length
      ? '<div class="lb-head"><span class="t">YOUR SLIP</span><span class="s">' +
        state.slip.legs.length + ' LEGS</span></div>' + slipCardHTML()
      : '<div class="empty">No legs yet — tap a market above to start a slip.</div>';
    return out;
  }

  function tabMatchup(g, ev, base) {
    var a = base.away, h = base.home;
    var o = (g && g.oddsAll && g.oddsAll[0]) || (ev && ev.odds) || null;
    var rows = [
      ['Record', a.record || '—', h.record || '—'],
      ['Spread', oddsLine(o && o.awaySpread), oddsLine(o && o.homeSpread)],
      ['Moneyline', oddsLine(o && o.awayML), oddsLine(o && o.homeML)],
      ['Total', o && o.total != null ? String(o.total) : '—', o && o.total != null ? String(o.total) : '—'],
      ['Opening spread', oddsLine(o && o.open && o.open.awaySpread), oddsLine(o && o.open && o.open.homeSpread)],
      ['Opening total', o && o.open && o.open.total != null ? String(o.open.total) : '—',
        o && o.open && o.open.total != null ? String(o.open.total) : '—']
    ];
    return '<div class="statcmp">' +
        '<div class="statcmp-head"><span class="st">MATCHUP</span>' +
          '<span class="tm a lname" role="button" tabindex="0" data-action="open-team" data-id="' + esc(a.id) +
            '" data-abbr="' + esc(a.abbr) + '" data-league="' + esc(base.league) +
            '" data-name="' + esc(a.name || a.abbr) + '">' + esc(a.abbr) + '</span>' +
          '<span class="tm h lname" role="button" tabindex="0" data-action="open-team" data-id="' + esc(h.id) +
            '" data-abbr="' + esc(h.abbr) + '" data-league="' + esc(base.league) +
            '" data-name="' + esc(h.name || h.abbr) + '">' + esc(h.abbr) + '</span></div>' +
        rows.map(function (r) {
          return '<div class="statcmp-row"><span class="k">' + esc(r[0]) + '</span>' +
            '<span class="v">' + esc(r[1]) + '</span><span class="v">' + esc(r[2]) + '</span></div>';
        }).join('') +
      '</div>' +
      '<div class="wrap" style="margin-top:12px;display:flex;gap:8px">' +
        '<button class="btn" style="flex:1" data-action="open-team" data-id="' + esc(a.id) + '" data-abbr="' + esc(a.abbr) +
          '" data-league="' + esc(base.league) + '" data-name="' + esc(a.name) + '">' + esc(a.abbr) + ' PAGE</button>' +
        '<button class="btn" style="flex:1" data-action="open-team" data-id="' + esc(h.id) + '" data-abbr="' + esc(h.abbr) +
          '" data-league="' + esc(base.league) + '" data-name="' + esc(h.name) + '">' + esc(h.abbr) + ' PAGE</button>' +
      '</div>';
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

  function tabScout(s, g, base) {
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

    return '<div class="lb-head"><span class="t">AI SCOUT</span><span class="s">' +
        (isLive ? 'LIVE READ' : 'PRE-GAME READ') + '</span></div>' +
      '<div class="lb-list">' +
        '<div class="lb-row"><span class="lb-who"><span class="lb-name">' +
          (isLive ? 'Win probability' : 'Pre-game probability') + '</span>' +
          '<span class="lb-meta">' + (awayP == null ? 'not published'
            : linkTeam(base.home.id, base.home.abbr, base.league) + ' ' + homeP + '% · ' +
              linkTeam(base.away.id, base.away.abbr, base.league) + ' ' + awayP + '%') + '</span></span>' +
          '<span class="lb-val">' + (homeP == null ? '—' : homeP + '%') + '</span></div>' +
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
    var list = (g && g.oddsAll && g.oddsAll.length) ? g.oddsAll : ((ev && ev.oddsAll) || []);
    if (!list.length && ev && ev.odds) list = [ev.odds];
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
            '<td class="mono">' + oddsLine(o.awayML) + ' / ' + oddsLine(o.homeML) + '</td>' +
            '<td class="mono">—</td>' +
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

  function tabTeamStats(g) {
    if (!g || !g.boxTeams || !g.boxTeams.length) return '<div class="empty">Box score not posted yet.</div>';
    var a = g.boxTeams[0], h = g.boxTeams[1] || g.boxTeams[0];
    var mapH = {};
    h.stats.forEach(function (st) { mapH[st.name] = st; });
    var recA = g.away && g.away.record ? g.away.record : '';
    var recH = g.home && g.home.record ? g.home.record : '';
    return '<div class="statcmp">' +
        '<div class="statcmp-head"><span class="st">TEAM STATS</span>' +
          '<span class="tm a lname" role="button" tabindex="0" data-action="open-team" data-id="' + esc(g.away.id) +
            '" data-abbr="' + esc(a.abbr) + '" data-league="' + esc(g.league) +
            '" data-name="' + esc(g.away.name || a.abbr) + '">' + esc(a.abbr) + (recA ? ' ' + esc(recA) : '') + '</span>' +
          '<span class="tm h lname" role="button" tabindex="0" data-action="open-team" data-id="' + esc(g.home.id) +
            '" data-abbr="' + esc(h.abbr) + '" data-league="' + esc(g.league) +
            '" data-name="' + esc(g.home.name || h.abbr) + '">' + esc(h.abbr) + (recH ? ' ' + esc(recH) : '') + '</span></div>' +
        a.stats.map(function (st) {
          var other = mapH[st.name];
          return '<div class="statcmp-row"><span class="k">' + esc(st.label) + '</span>' +
            '<span class="v">' + esc(st.value) + '</span>' +
            '<span class="v">' + esc(other ? other.value : '—') + '</span></div>';
        }).join('') +
      '</div>' +
      '<div class="wrap" style="margin-top:12px;display:flex;gap:8px">' +
        '<button class="btn" style="flex:1" data-action="open-team" data-id="' + esc(g.away.id) + '" data-abbr="' + esc(g.away.abbr) + '" data-league="' + esc(g.league) + '" data-name="' + esc(g.away.name) + '">' + esc(g.away.abbr) + ' PAGE</button>' +
        '<button class="btn" style="flex:1" data-action="open-team" data-id="' + esc(g.home.id) + '" data-abbr="' + esc(g.home.abbr) + '" data-league="' + esc(g.league) + '" data-name="' + esc(g.home.name) + '">' + esc(h.abbr) + ' PAGE</button>' +
      '</div>' +
      '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">Team box score, live from the feed. Updates each poll.</p></div>' +
      (isFootballLeague(g.league)
        ? '<div class="wrap" style="margin-top:6px"><p class="muted" style="font-size:10px;line-height:1.55">' +
          'Comp/Att is completions / attempts, Rushing Attempts is carries, Total Plays is snaps, and Sacks-Yards Lost is sacks for yards lost. ' +
          'Open PLAYERS for every passer, runner and receiver\'s live line.</p></div>'
        : '');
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

  function rosterTeamHead(team, isHome, count, expanded) {
    return '<button type="button" class="roster-head roster-toggle" data-action="game-roster-toggle" data-id="' + esc(team.id) +
      '" aria-expanded="' + (expanded ? 'true' : 'false') + '">' +
      '<span class="rk" style="color:' + (isHome ? 'var(--mint)' : 'var(--cyan)') + '">' + (isHome ? 'HOME' : 'AWAY') + '</span>' +
      '<span class="rn">' + esc(team.name || team.abbr) + '</span>' +
      '<span class="rc">' + (count == null ? '' : count + ' PLAYERS · ') + (expanded ? '▲' : '▼') + '</span></button>';
  }

  /* Player cards from a live/complete box score. Football games open with
     both teams already expanded, because the live stat lines (carries,
     completions, attempts, targets) are the reason to be here. */
  function tabPlayers(g, base) {
    if (!g || !g.boxPlayers || !g.boxPlayers.some(function (team) {
      return team.groups.some(function (group) { return group.athletes.length; });
    })) return rosterPlayers(g || base);
    var football = isFootballLeague(g.league || (base && base.league));
    var expanded = (state.sheet && state.sheet.rosterExpanded) || {};
    return g.boxPlayers.map(function (team) {
      var isHome = g.home && String(team.team.id) === String(g.home.id);
      var open = expanded[team.team.id] === undefined ? football : !!expanded[team.team.id];
      return '<div class="roster-team">' +
        rosterTeamHead(team.team, isHome, team.groups.reduce(function (n, gr) { return n + gr.athletes.length; }, 0), open) +
        (!open ? '' :
        team.groups.map(function (grp) {
          var athletes = (grp.athletes || []).filter(function (p) { return p.dnp || (p.stats && p.stats.length); });
          if (!athletes.length) return '';
          var labels = grp.labels || [];
          var fcols = football ? footballCols(grp.name, labels) : null;
          var cols = fcols || statCols(labels).map(function (ci) { return { i: ci, l: labels[ci] || '' }; });
          var top = groupTopIndex(athletes, cols);
          var cls = cols.length === 5 ? ' five' : cols.length === 6 ? ' six'
            : cols.length === 8 ? ' eight' : cols.length === 9 ? ' nine' : '';
          var note = fcols ? (FOOTBALL_GROUP_NOTES[grp.name] || '') : '';
          var title = String(grp.label || grp.name || 'STATS').toUpperCase();
          return '<div class="pc-group">' +
            '<div class="pcg-head"><span class="pcg-t">' + esc(title) + '</span>' +
              (note ? '<span class="pcg-n">' + esc(note) + '</span>' : '') + '</div>' +
            athletes.map(function (p, i) {
              if (p.dnp) {
                return '<div class="player-card">' +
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
        ? 'Live box score, refreshed every 10 seconds while open. CMP/ATT are completions and attempts, CAR is carries, TGTS is targets. Tap a player for their profile.'
        : 'Tap a team to show its box-score players, then tap a player for their profile.') +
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
      return '<div class="roster-team">' + rosterTeamHead(team, i === 1, data && data.players ? data.players.length : null, open) + content + '</div>';
    }).join('') + '<div class="wrap" style="margin-top:10px"><p class="muted" style="font-size:10px">' +
      'Tap a team to show its current roster. These are not confirmed game-day lineups. Tap a player for their profile.</p></div>';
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

  function tabTrends(g) {
    if (!g) return '<div class="empty">Trends load with the box score.</div>';
    var key = trendsKey(g);
    var store = state.trends[key];
    if (!store) {
      loadGameTrends(g);
      store = state.trends[key];
    }

    var out = '';

    /* head to head from the game feed */
    if (g.series && g.series.length) {
      out += '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">HEAD TO HEAD</h3>' +
        '<span class="badge b-gold">SEASON</span></div>' +
        '<div class="box-grid">' + g.series.map(function (x) {
          return trendBox((x.title ? x.title + ': ' : '') + x.summary, 'mid');
        }).join('') + '</div>';
    }

    if (!store || (!store.done && !store.loading)) {
      out += '<div class="skeleton-row"><span></span><span></span><span></span></div>';
      return out;
    }

    if (store.loading && !Object.keys(store.teams).length) {
      out += '<div class="sec-head" style="padding:0 14px"><h3 class="sec-title">TEAM TRENDS</h3></div>' +
        '<div class="skeleton-row"><span></span><span></span></div>';
      return out;
    }

    /* ---- team trends ---- */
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
    out += '<div class="sec-head" style="padding:0 14px;margin-top:' + (out ? '14px' : '0') + '"><h3 class="sec-title">TEAM TRENDS</h3>' +
      '<span class="badge b-cyan">LIVE FORM</span></div>' +
      (teamHtml || '<div class="empty">No team trends yet — the schedule feed has no completed games.</div>');

    /* ---- player trends ---- */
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

    out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">PLAYER TRENDS</h3>' +
      '<span class="badge b-mag">' + store.players.filter(function (p) { return p.lines && p.lines.length; }).length + ' TRACKED</span></div>' +
      (playerHtml || (store.loading
        ? '<div class="skeleton-row"><span></span><span></span></div>'
        : '<div class="empty">No player logs published for this game yet.</div>'));

    /* ---- ATS ---- */
    var rows = [];
    (g.ats || []).forEach(function (t) {
      (t.records || []).forEach(function (r) {
        rows.push({ team: t.abbr, name: r.name || r.type, summary: r.summary });
      });
    });
    if (rows.length) {
      out += '<div class="sec-head" style="padding:0 14px;margin-top:14px"><h3 class="sec-title">AGAINST THE SPREAD</h3>' +
        '<span class="badge b-gold">SEASON</span></div>' +
        '<div class="box-grid tight">' + rows.map(function (r) {
          return trendBox(r.team + ' · ' + r.name + ': ' + r.summary, 'mid');
        }).join('') + '</div>';
    }

    out += '<div class="wrap" style="margin-top:12px"><p class="muted" style="font-size:10px">' +
      'Trends are computed from each team\'s real schedule and each player\'s real game log, refreshed with the feed.</p></div>';
    return out;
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
      '<span class="gbox-opp">' + (g.home ? 'vs ' : '@ ') + linkTeam(g.opp.id, g.opp.abbr || g.opp.name, league) + '</span>' +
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

  var TEAM_TABS = [['overview', 'OVERVIEW'], ['props', 'PROPS'], ['last5', 'LAST 5'], ['last10', 'LAST 10'], ['season', 'SEASON'], ['roster', 'ROSTER'], ['news', 'NEWS']];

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

  function renderTeamSheet() {
    var s = state.sheet;
    if (!s || s.type !== 'team') return;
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
    '</div>';

    var tabs = '<div class="team-tabs">' + TEAM_TABS.map(function (x) {
      return '<button class="' + (s.tab === x[0] ? 'on' : '') + '" data-action="team-tab" data-v="' + x[0] + '">' + x[1] + '</button>';
    }).join('') + '</div>';

    var body = '';
    if (s.error) {
      body = '<div class="banner" style="margin:12px 14px">' + esc(s.error) + ' <button class="btn sm" data-action="team-retry">RETRY</button></div>';
    } else if (s.loading && !d) {
      body = '<div class="skeleton-row"><span></span><span></span><span></span></div>';
    } else if (d) {
      if (s.tab === 'overview') body = teamOverview(d, s.league);
      else if (s.tab === 'props') body = teamPropsTab(d, s);
      else if (s.tab === 'last5') body = teamGames(d, s.league, 5);
      else if (s.tab === 'last10') body = teamGames(d, s.league, 10);
      else if (s.tab === 'season') body = teamGames(d, s.league, 'all');
      else if (s.tab === 'roster') body = teamRoster(d, s.league);
      else body = teamNews(d);
    }

    openSheet(shell(esc(t.abbr || s.abbr || 'Team'), esc(L.label) + ' · ' + (d && d.season ? esc(d.season) : 'team page'), head + tabs + body));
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
        'average, the line is their median, and the matchup grade compares those games against this opponent. ' +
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
    '</div>';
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

  /* ----------------------------------------------------------- PLAYER SHEET */
  function openPlayer(id, league, name) {
    if (league === 'ufc') { openUfc('fighter', id); return; }
    if (!id) { toast('No athlete id for this player'); return; }
    state.sheet = { type: 'player', id: id, league: league, name: name, tab: 'season' };
    openSheet(shell(esc(name || 'Player'), leagueLogo(league, 'chip') + esc(lgOf(league).name) + ' · loading…',
      '<div class="skeleton-row"><span></span><span></span><span></span></div>'));
    DK.API.player(league, id).then(function (data) {
      if (!state.sheet || state.sheet.type !== 'player' || state.sheet.id !== id) return;
      state.sheet.data = data;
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
    var oppId = gm.opponent ? teamIdFor(league, gm.opponent) : null;
    return '<div class="gbox" role="button" tabindex="0" data-action="open-game" data-game="' + esc(gm.eventId) +
        '" data-league="' + esc(league) + '" data-gtab="stats"' +
        ' data-name="' + esc(gm.opponent ? 'vs ' + gm.opponent : '') + '">' +
      '<span class="gbox-top"><span class="gbox-tag" style="color:' + tone + '">' + esc(gm.result || '—') + '</span></span>' +
      '<span class="gbox-opp">' + (gm.opponent ? 'vs ' + linkTeam(oppId, gm.opponent, league) : '—') + '</span>' +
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

    var teamId = current && current.teamId ? String(current.teamId) : '';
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
    openSheet(shell(esc(s.name), sub, body));
  }

  function boardGameBox(ev, league) {
    var live = ev.status.state === 'live';
    var final = ev.status.state === 'final';
    /* Both teams get their mark AND their abbreviation: a logo that fails to
       load used to leave the tile looking like it only had one team on it. */
    var awayMark = '<span class="gbox-team">' +
      logoImg(ev.away.logo, 'gbox-logo', ev.away.abbr) +
      '<i>' + esc(ev.away.abbr) + '</i></span>';
    var homeMark = '<span class="gbox-team">' +
      logoImg(ev.home.logo, 'gbox-logo', ev.home.abbr) +
      '<i>' + esc(ev.home.abbr) + '</i></span>';
    return '<div class="gbox" role="button" tabindex="0" data-action="open-game" data-game="' + esc(ev.id) +
        '" data-league="' + esc(league) + '" data-gtab="stats"' +
        ' data-name="' + esc(ev.away.abbr + ' at ' + ev.home.abbr) + '">' +
      '<span class="gbox-top">' +
        '<span class="gbox-logos">' + awayMark + homeMark + '</span>' +
        '<span class="gbox-tag" style="color:' + (live ? 'var(--red)' : final ? 'var(--muted)' : 'var(--gold)') + '">' +
        (live ? 'LIVE' : final ? 'FNL' : 'NEXT') + '</span></span>' +
      '<span class="gbox-opp">' + linkTeam(ev.away.id, ev.away.abbr, league) + ' @ ' +
        linkTeam(ev.home.id, ev.home.abbr, league) + '</span>' +
      '<span class="gbox-score">' + (ev.status.state === 'up'
        ? oddsLine(ev.odds ? ev.odds.awaySpread : null)
        : ((ev.away.score == null ? '' : ev.away.score) + '-' + (ev.home.score == null ? '' : ev.home.score))) + '</span>' +
      '<span class="gbox-date">' + esc(DK.clockLabel(ev.status)) + '</span>' +
    '</div>';
  }

  /* ------------------------------------------------------------ BOXING HUB */
  function boxingDate(value) {
    if (!value) return 'Date to be announced';
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      var parts = value.split('-');
      return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    }
    return ufcDate(value);
  }
  function boxingCredit(data) {
    var url = data && (data.url || (data.attribution && data.attribution.url));
    if (!url || !/^https:\/\/boxerbook\.com\//i.test(url)) url = 'https://boxerbook.com/';
    return '<div class="wrap"><p class="muted">Data from <a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">Boxerbook</a>' +
      (data && data.as_of ? ' · fetched ' + esc(boxingDate(data.as_of)) : '') +
      ' · Fighter photos from <a href="https://en.wikipedia.org/" target="_blank" rel="noopener noreferrer">Wikipedia</a></p></div>';
  }

  /* Fighter portraits. Boxerbook sends no images, so photos are looked up by
     name once, cached for the session, and shown with initials as a fallback
     when there is no clearly matching photo. */
  var boxingPhotoCache = {}, boxingPhotoAsked = {};

  function boxingInitials(name) {
    var parts = String(name || '').replace(/[’']/g, '').split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0].charAt(0) + (parts.length > 1 ? parts[parts.length - 1].charAt(0) : '')).toUpperCase();
  }
  function boxingAvatar(name, cls) {
    var p = boxingPhotoCache[name];
    var extra = cls ? ' ' + cls : '';
    if (p && p.url) {
      return '<img class="bz-avatar' + extra + '" src="' + esc(p.url) + '" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />';
    }
    return '<span class="bz-avatar bz-initials' + extra + '" aria-hidden="true">' + esc(boxingInitials(name)) + '</span>';
  }
  function loadBoxingPhotos(names) {
    var want = [];
    (names || []).forEach(function (n) {
      n = String(n || '').trim();
      if (!n || boxingPhotoCache[n] || boxingPhotoAsked[n]) return;
      if (want.indexOf(n) === -1) want.push(n);
    });
    if (!want.length) return;
    want = want.slice(0, 20);
    want.forEach(function (n) { boxingPhotoAsked[n] = true; });
    var s = state.sheet;
    DK.API.boxingPhotos(want).then(function (d) {
      Object.keys(d.photos || {}).forEach(function (n) { boxingPhotoCache[n] = d.photos[n]; });
      /* A name with no matching portrait keeps its initials for this session. */
    }).catch(function () {
      /* A failed lookup is retryable on the next visit, not cached as missing. */
      want.forEach(function (n) { delete boxingPhotoAsked[n]; });
    }).then(function () {
      if (state.sheet === s && s && s.type === 'boxing') renderBoxing();
    });
  }
  function boxingFighterChip(person) {
    if (!person || !person.name) {
      return '<span class="bz-side"><span class="bz-avatar bz-initials">?</span><b>TBA</b></span>';
    }
    return '<span class="bz-side">' + boxingAvatar(person.name, 'sm') + '<b>' + esc(person.name) + '</b></span>';
  }
  function boxingFightRow(f) {
    var meta = [f.title_text, f.division && f.division !== 'other' ? f.division : '', boxingDate(f.start_utc || f.date)].filter(Boolean).join(' · ');
    return '<button class="ufc-row bz-bout" data-action="boxing-fight" data-id="' + esc(f.id) + '">' +
      '<span class="bz-pair">' + boxingFighterChip(f.a) + '<i class="bz-vs">vs</i>' + boxingFighterChip(f.b) + '</span>' +
      '<span class="bz-meta">' + esc(meta) + '</span></button>';
  }
  function openBoxing(pageName, id, event) {
    var previous = state.sheet && state.sheet.type === 'boxing' ? state.sheet : null;
    var page = { type: 'boxing', page: pageName, id: id || '', event: event || null, previous: previous, loading: pageName !== 'event' };
    state.sheet = page;
    if (pageName === 'event') renderBoxing();
    else loadBoxing(page);
  }
  function loadBoxing(page, offset) {
    page.loading = true;
    page.error = null;
    if (state.sheet === page) renderBoxing();
    var request;
    if (page.page === 'hub') {
      request = Promise.all([
        DK.API.boxingDivisions(),
        DK.API.boxingSchedule().then(function (d) { return { data: d }; }, function (e) { return { error: e.message }; })
      ]).then(function (d) { return { divisions: d[0].divisions, schedule: d[1] }; });
    } else if (page.page === 'division') request = DK.API.boxingRankings(page.id);
    else if (page.page === 'fighter') request = DK.API.boxingFighter(page.id, offset || 0);
    else request = DK.API.boxingFight(page.id);
    request.then(function (data) {
      page.data = data;
      page.loading = false;
      if (state.sheet === page) renderBoxing();
    }).catch(function (err) {
      page.error = err.message || 'Feed unavailable';
      page.loading = false;
      if (state.sheet === page) renderBoxing();
    });
  }
  function renderBoxing() {
    var s = state.sheet;
    if (!s || s.type !== 'boxing') return;
    var back = s.previous ? '<button class="btn sm" data-action="boxing-back">← BACK</button>' : '';
    var title = 'BOXING HUB', sub = 'Boxerbook boxing data', body = '';
    var scheduleError = s.page === 'hub' && s.data && s.data.schedule ? s.data.schedule.error : null;
    var feedError = s.error || scheduleError || '';
    var keyMissing = /BOXERBOOK_API_KEY|Boxing API key/i.test(feedError);
    var setupNotice = keyMissing
      ? '<div class="banner" style="margin:8px 16px 4px">' +
          'Boxing rankings and fight cards come from Boxerbook, which needs a server API key. ' +
          'Set <b>BOXERBOOK_API_KEY</b> in the server environment, then retry. The weight classes below are always available.' +
          '<br><button class="btn sm" style="margin-top:9px" data-action="boxing-retry">RETRY FEED</button></div>'
      : '';
    if (s.loading) body = '<div class="empty">Loading boxing data…</div>';
    else if (s.error) body = setupNotice || '<div class="empty">Could not load boxing data: ' + esc(s.error) + '<br><button class="btn sm" data-action="boxing-retry">TRY AGAIN</button></div>';
    else if (s.page === 'hub') {
      var schedule = s.data.schedule;
      body = '<div class="wrap"><p class="muted">Explore men’s and women’s divisions, Boxerbook ratings, upcoming cards and fighter histories.</p></div>' +
        setupNotice +
        ufcHeading('WEIGHT CLASSES') + '<div class="ufc-grid">' + s.data.divisions.map(function (d) {
          return '<button class="ufc-division" data-action="boxing-division" data-id="' + esc(d.id) + '"' +
            (keyMissing ? ' disabled aria-disabled="true"' : '') + '><b>' + esc(d.name) + '</b><span>' +
            (keyMissing ? 'Feed not connected' : 'View rankings') + '</span></button>';
        }).join('') + '</div>' + ufcHeading('UPCOMING BOXING EVENTS · NEXT 30 DAYS');
      if (schedule.error) body += keyMissing ? '' : '<div class="empty">Schedule unavailable: ' + esc(schedule.error) + '<br><button class="btn sm" data-action="boxing-retry">TRY AGAIN</button></div>';
      else {
        var scheduleData = schedule.data;
        body += scheduleData.truncated ? '<div class="wrap"><p class="muted">The provider indicates that this schedule may be incomplete.</p></div>' : '';
        body += scheduleData.events.length ? '<div class="ufc-list">' + scheduleData.events.map(function (e, i) {
          return '<button class="ufc-row" data-action="boxing-event" data-index="' + i + '"><b>' + esc([e.venue || 'Boxing event', e.city, e.country].filter(Boolean).join(' · ')) + '</b><span>' +
            esc(boxingDate(e.start_utc || e.date)) + ' · ' + e.bouts.length + ' announced bouts</span></button>';
        }).join('') + '</div>' : '<div class="empty">No upcoming events listed for the next 30 days.</div>';
        body += boxingCredit(scheduleData);
      }
    } else if (s.page === 'division') {
      var d = s.data;
      title = d.division.name || 'WEIGHT CLASS';
      if (d.division.sex === 'female') title = "Women's " + title;
      sub = 'Boxerbook ratings' + (d.list_date ? ' · list date ' + esc(boxingDate(d.list_date)) : '');
      body = d.items.length ? '<div class="ufc-list">' + d.items.map(function (f) {
        var attrs = f.id ? ' data-action="boxing-fighter" data-id="' + esc(f.id) + '"' : ' disabled';
        return '<button class="ufc-row bz-fighter"' + attrs + '>' + boxingAvatar(f.name) +
          '<span class="bz-who"><b>' + esc('#' + f.position + ' · ' + f.name) + '</b><span class="bz-rec">' +
          esc(f.record || (f.id ? 'View boxer' : 'Profile unavailable')) + '</span></span></button>';
      }).join('') + '</div>' : '<div class="empty">No rankings available for this division.</div>';
      body += boxingCredit(d);
    } else if (s.page === 'event') {
      var event = s.event;
      title = [event.venue || 'BOXING EVENT', event.city].filter(Boolean).join(' · ');
      sub = esc([boxingDate(event.start_utc || event.date), event.country, (event.broadcasts || []).map(function (b) { return b.platform; }).join(', ')].filter(Boolean).join(' · '));
      body = event.bouts.length ? ufcHeading('FIGHT CARD') + '<div class="ufc-list">' + event.bouts.map(boxingFightRow).join('') + '</div>' : '<div class="empty">No fights listed for this event.</div>';
      body += boxingCredit(event);
    } else if (s.page === 'fighter') {
      var f = s.data.fighter, history = s.data.history, record = f.record;
      title = f.name || 'BOXER';
      sub = esc([f.nickname, f.division, record ? record.w + '-' + record.l + '-' + record.d + (record.ko != null ? ' · ' + record.ko + ' KOs' : '') : ''].filter(Boolean).join(' · '));
      body = '<div class="ufc-profile bz-hero">' + boxingAvatar(f.name) + '</div>' +
        '<div class="wrap"><p class="muted">' + esc([f.country, f.stance, f.height_cm ? f.height_cm + ' cm height' : '', f.reach_cm ? f.reach_cm + ' cm reach' : ''].filter(Boolean).join(' · ')) + '</p></div>' + ufcHeading('UPCOMING FIGHT');
      body += f.next_fight ? '<div class="ufc-list"><button class="ufc-row" data-action="boxing-fight" data-id="' + esc(f.next_fight.bout_id) + '"><b>vs ' + esc(f.next_fight.opponent && f.next_fight.opponent.name || 'TBA') + '</b><span>' + esc(boxingDate(f.next_fight.start_utc || f.next_fight.date)) + '</span></button></div>' : '<div class="empty">No upcoming fight listed by Boxerbook.</div>';
      body += ufcHeading('PREVIOUS BOXING FIGHTS');
      var past = history.bouts.filter(function (bout) { return !/scheduled|upcoming/i.test(bout.status || ''); });
      body += past.length ? '<div class="ufc-list">' + past.map(function (bout) {
        return '<button class="ufc-row" data-action="boxing-fight" data-id="' + esc(bout.id) + '"><b>' + esc([bout.result, 'vs ' + (bout.opponent && bout.opponent.name || 'TBA')].filter(Boolean).join(' · ')) + '</b><span>' +
          esc([boxingDate(bout.date), bout.method, bout.round ? 'Round ' + bout.round : ''].filter(Boolean).join(' · ')) + '</span></button>';
      }).join('') + '</div>' : '<div class="empty">No previous fights found in this page of the provider’s history.</div>';
      if (history.offset > 0) body += '<div class="wrap"><button class="btn sm" data-action="boxing-more" data-offset="' + Math.max(0, history.offset - history.limit) + '">PREVIOUS PAGE</button></div>';
      if (history.offset + history.limit < history.total && history.offset + history.limit <= 1000) body += '<div class="wrap"><button class="btn sm" data-action="boxing-more" data-offset="' + (history.offset + history.limit) + '">MORE FIGHTS</button></div>';
      if (history.total > 1050) body += '<div class="wrap"><p class="muted">The provider limits access to the first 1,050 bouts.</p></div>';
      body += boxingCredit(f) + boxingCredit(history);
    } else {
      var fight = s.data;
      title = [fight.a && fight.a.name, fight.b && fight.b.name].filter(Boolean).join(' vs ') || 'BOXING FIGHT';
      sub = esc([boxingDate(fight.start_utc || fight.date), fight.title_text, fight.venue, fight.city].filter(Boolean).join(' · '));
      var outcome = fight.winner === 'a' ? fight.a && fight.a.name : fight.winner === 'b' ? fight.b && fight.b.name : fight.winner;
      body = '<div class="bz-versus">' + boxingFighterChip(fight.a) + '<i class="bz-vs">vs</i>' + boxingFighterChip(fight.b) + '</div>' +
        '<div class="wrap"><p class="muted">' + esc([fight.status, outcome ? 'Result: ' + outcome : '', fight.method, fight.round ? 'Round ' + fight.round : '', fight.time, fight.scheduled_rounds ? fight.scheduled_rounds + ' scheduled rounds' : ''].filter(Boolean).join(' · ')) + '</p></div>' + ufcHeading('BOXERS') + '<div class="ufc-list">' + [fight.a, fight.b].filter(Boolean).map(function (p) {
        var attrs = p.id ? ' data-action="boxing-fighter" data-id="' + esc(p.id) + '"' : ' disabled';
        return '<button class="ufc-row bz-fighter"' + attrs + '>' + boxingAvatar(p.name) +
          '<span class="bz-who"><b>' + esc(p.name) + '</b><span class="bz-rec">' +
          esc(p.record ? 'Record entering bout: ' + p.record : 'Record unavailable') + '</span></span></button>';
      }).join('') + '</div>' + ufcHeading('FIGHT STATISTICS') + '<div class="empty">Punch-by-punch statistics are not provided by this boxing data feed.</div>' + boxingCredit(fight);
    }
    /* Warm the portraits for whatever this page shows, then repaint. */
    var photoNames = [];
    if (s.page === 'hub') photoNames = [];
    else if (s.page === 'division' && s.data && s.data.items) photoNames = s.data.items.map(function (x) { return x.name; });
    else if (s.page === 'event' && s.event) {
      s.event.bouts.forEach(function (b) { [b.a, b.b].forEach(function (p) { if (p && p.name) photoNames.push(p.name); }); });
    } else if (s.page === 'fighter' && s.data) photoNames = [s.data.fighter.name];
    else if (s.data) photoNames = [s.data.a && s.data.a.name, s.data.b && s.data.b.name].filter(Boolean);
    if (photoNames.length && state.sheet === s) setTimeout(function () { loadBoxingPhotos(photoNames); }, 0);
    openSheet(shell(esc(title), sub, body, back));
  }

  /* --------------------------------------------------------------- UFC HUB */
  function ufcDate(value) {
    if (!value) return 'Date to be announced';
    var d = new Date(value);
    return isNaN(d.getTime()) ? 'Date to be announced' : d.toLocaleString(undefined, {
      weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit'
    });
  }

  function ufcHeading(text) {
    return '<div class="sec-head ufc-section"><h3 class="sec-title">' + esc(text) + '</h3></div>';
  }

  function ufcFightRow(fight, eventName) {
    var names = (fight.fighters || []).map(function (f) { return f.name; }).join(' vs ') || 'Fight card to be announced';
    return '<button class="ufc-row" data-action="ufc-fight" data-id="' + esc(fight.id) + '" data-event="' + esc(fight.eventId) + '">' +
      '<b>' + esc(names) + '</b><span>' + esc([fight.division, eventName, ufcDate(fight.date)].filter(Boolean).join(' · ')) + '</span></button>';
  }

  function openUfc(type, id, eventId, name) {
    var previous = state.sheet && state.sheet.type === 'ufc' ? state.sheet : null;
    var page = { type: 'ufc', page: type, id: id || '', eventId: eventId || '', name: name || '', previous: previous, loading: true };
    state.sheet = page;
    renderUfc();
    loadUfc(page);
  }

  function loadUfc(page) {
    page.loading = true;
    page.error = null;
    if (state.sheet === page) renderUfc();
    var request;
    if (page.page === 'hub') {
      request = Promise.all([
        DK.API.ufcRankings().then(function (d) { return { data: d }; }, function (e) { return { error: e.message }; }),
        DK.API.ufcEvents().then(function (d) { return { data: d }; }, function (e) { return { error: e.message }; })
      ]).then(function (results) { return { rankings: results[0], events: results[1] }; });
    } else if (page.page === 'division') request = DK.API.ufcRankings();
    else if (page.page === 'event') request = DK.API.ufcEvents();
    else if (page.page === 'fighter') request = page.id ? DK.API.ufcFighter(page.id) : DK.API.ufcFighterByName(page.name);
    else request = DK.API.ufcFight(page.eventId, page.id);
    request.then(function (data) {
      page.data = data;
      page.loading = false;
      if (state.sheet === page) renderUfc();
    }).catch(function (err) {
      page.error = err.message || 'Feed unavailable';
      page.loading = false;
      if (state.sheet === page) renderUfc();
    });
  }

  function renderUfc() {
    var s = state.sheet;
    if (!s || s.type !== 'ufc') return;
    var back = s.previous ? '<button class="btn sm" data-action="ufc-back">← BACK</button>' : '';
    var title = 'UFC HUB';
    var sub = 'ESPN MMA data';
    var body = '';
    if (s.loading) {
      body = '<div class="empty">Loading UFC data…</div>';
    } else if (s.error) {
      body = '<div class="empty">Could not load UFC data: ' + esc(s.error) + '<br><button class="btn sm" data-action="ufc-retry">TRY AGAIN</button></div>';
    } else if (s.page === 'hub') {
      var ranks = s.data.rankings, events = s.data.events;
      sub = ranks.data && ranks.data.updated ? 'Rankings released ' + esc(ranks.data.updated) : 'UFC rankings';
      body = '<div class="wrap"><p class="muted">Official UFC media rankings for every weight class, upcoming cards and fight histories.' +
          (ranks.data && ranks.data.updated ? ' Rankings released ' + esc(ranks.data.updated) + '.' : '') +
          ' The panel’s list is published by ufc.com and mirrored from Wikipedia’s UFC rankings article.</p></div>' +
        ufcHeading('WEIGHT CLASSES') +
        (ranks.error ? '<div class="empty">Rankings unavailable: ' + esc(ranks.error) + '</div>' :
          ranks.data.divisions.length ? '<div class="ufc-grid">' + ranks.data.divisions.map(function (d) {
            return '<button class="ufc-division" data-action="ufc-division" data-id="' + esc(d.id) + '"><b>' + esc(d.name) + '</b><span>' + d.fighters.length + ' fighters · UFC rankings</span></button>';
          }).join('') + '</div>' : '<div class="empty">No divisional rankings are available right now.</div>') +
        ufcHeading('UPCOMING UFC EVENTS') +
        (events.error ? '<div class="empty">Schedule unavailable: ' + esc(events.error) + '</div>' :
          events.data.events.length ? '<div class="ufc-list">' + events.data.events.map(function (e) {
            return '<button class="ufc-row" data-action="ufc-event" data-id="' + esc(e.id) + '"><b>' + esc(e.name) + '</b><span>' +
              esc([ufcDate(e.date), e.venue, e.city].filter(Boolean).join(' · ')) + '</span><span>' + e.fights.length + ' announced bouts</span></button>';
          }).join('') + '</div>' : '<div class="empty">No upcoming UFC events listed by ESPN in the next six months.</div>') +
        ((ranks.error || events.error) ? '<div class="wrap"><button class="btn wide" data-action="ufc-retry">RETRY FEEDS</button></div>' : '');
    } else if (s.page === 'division') {
      var division = s.data.divisions.filter(function (d) { return d.id === s.id; })[0];
      title = division ? division.name : 'WEIGHT CLASS';
      sub = 'Official UFC media rankings' + (s.data.updated ? ' · released ' + s.data.updated : '');
      body = division && division.fighters.length ? '<div class="ufc-list">' + division.fighters.map(function (f) {
        var label = f.champion ? 'Champion' : '#' + f.rank;
        if (f.record) label += ' · ' + f.record;
        return '<button class="ufc-row ufc-fighter" data-action="ufc-fighter" data-id="' + esc(f.id || '') + '" data-name="' + esc(f.name) + '">' +
          (f.headshot ? '<img src="' + esc(f.headshot) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />' : '') +
          '<span><b>' + esc(f.name) + '</b><span>' + esc(label) + '</span></span></button>';
      }).join('') + '</div>' : '<div class="empty">Rankings unavailable for this class.</div>';
    } else if (s.page === 'event') {
      var event = s.data.events.filter(function (e) { return e.id === s.id; })[0];
      title = event ? event.name : 'UFC EVENT';
      sub = event ? esc([ufcDate(event.date), event.venue, event.city].filter(Boolean).join(' · ')) : 'ESPN schedule';
      body = event && event.fights.length ? ufcHeading('FIGHT CARD') + '<div class="ufc-list">' + event.fights.map(function (f) { return ufcFightRow(f); }).join('') + '</div>' :
        '<div class="empty">No announced fights available for this event.</div>';
    } else if (s.page === 'fighter') {
      var fighter = s.data;
      title = fighter.name || 'FIGHTER';
      sub = esc([fighter.nickname, fighter.division, fighter.record].filter(Boolean).join(' · '));
      body = (fighter.headshot ? '<div class="ufc-profile"><img src="' + esc(fighter.headshot) + '" alt="" onerror="this.style.display=\'none\'" /></div>' : '') +
        ufcHeading('UPCOMING FIGHT') +
        (fighter.scheduleError ? '<div class="empty">Upcoming schedule unavailable. Please retry.</div>' : fighter.upcoming ?
          '<div class="ufc-list">' + ufcFightRow(fighter.upcoming.fight, fighter.upcoming.event) + '</div>' :
          '<div class="empty">No upcoming bout listed by ESPN in the next six months.</div>') +
        ufcHeading('PREVIOUS UFC FIGHTS') +
        (fighter.history.length ? '<div class="ufc-list">' + fighter.history.map(function (f) {
          return '<button class="ufc-row" data-action="ufc-fight" data-event="' + esc(f.eventId) + '" data-id="' + esc(f.id) + '"><b>' +
            esc((f.result ? f.result + ' · ' : '') + 'vs ' + f.opponent) + '</b><span>' + esc([f.event, ufcDate(f.date), f.method, f.round ? 'Round ' + f.round : ''].filter(Boolean).join(' · ')) + '</span></button>';
        }).join('') + '</div>' : '<div class="empty">No previous UFC fights found in ESPN’s history.</div>');
    } else {
      var fight = s.data;
      title = fight.fighters.map(function (f) { return f.name; }).join(' vs ') || 'UFC FIGHT';
      sub = esc([fight.event, fight.division, ufcDate(fight.date)].filter(Boolean).join(' · '));
      body = '<div class="wrap"><p class="muted">' + esc([fight.status, fight.method, fight.round ? 'Round ' + fight.round : '', fight.clock, fight.venue].filter(Boolean).join(' · ')) + '</p></div>' +
        ufcHeading('FIGHTERS') + '<div class="ufc-list">' + fight.fighters.map(function (f) {
          return '<button class="ufc-row" data-action="ufc-fighter" data-id="' + esc(f.id) + '"><b>' + esc(f.name) + (f.winner ? ' · WINNER' : '') + '</b><span>View fighter and UFC history</span></button>';
        }).join('') + '</div>' + ufcHeading('FIGHT STATISTICS');
      var rows = [], labels = {};
      fight.fighters.forEach(function (f) { f.stats.forEach(function (stat) {
        if (!labels[stat.key]) { labels[stat.key] = stat.label; rows.push(stat.key); }
      }); });
      if (rows.length) {
        body += '<div class="ufc-stats"><table><thead><tr><th>Stat</th>' + fight.fighters.map(function (f) { return '<th>' + esc(f.name) + '</th>'; }).join('') +
          '</tr></thead><tbody>' + rows.map(function (key) {
            return '<tr><th>' + esc(labels[key]) + '</th>' + fight.fighters.map(function (f) {
              var stat = f.stats.filter(function (x) { return x.key === key; })[0];
              return '<td>' + esc(stat ? stat.value : '—') + '</td>';
            }).join('') + '</tr>';
          }).join('') + '</tbody></table></div>';
        if (fight.fighters.some(function (f) { return !f.stats.length; })) {
          body += '<div class="wrap"><p class="muted">Statistics for one or more fighters are unavailable from ESPN.</p></div>';
        }
      } else body += '<div class="empty">Fight statistics are unavailable from ESPN.</div>';
    }
    openSheet(shell(esc(title), sub, body, back));
  }

  /* ------------------------------------------------------------- LEAGUE SHEET */
  function openLeague(id) {
    if (id === 'ufc') { openUfc('hub'); return; }
    var L = lgOf(id);
    var evs = DK.eventsFor(id);
    var leagueBoard = DK.store.byLeague[id];
    var unavailable = leagueBoard && (leagueBoard.offset === 'error' || leagueBoard.offset === 'slow');
    var body = evs.length
      ? '<div class="box-grid tight">' + evs.map(function (ev) { return boardGameBox(ev, id); }).join('') + '</div>'
      : '<div class="empty">' + (unavailable ? 'Could not load ' + esc(L.name) + ' games. Please try again.'
        : 'No games posted for ' + esc(L.name) + ' right now.') + '</div>';

    body += '<div class="wrap" style="margin-top:12px"><button class="btn wide primary" data-action="league-today" data-v="' +
      esc(id) + '">OPEN ON THE TODAY BOARD</button></div>';
    state.sheet = { type: 'league', id: id };
    openSheet(shell(leagueLogo(id, 'chip') + esc(L.name), esc(L.label) + ' · ' + evs.length + ' games', body));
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
      '<div class="wrap" style="margin-top:10px"><a class="btn wide primary" href="' + esc(bookOf(state.book).url) +
        '" target="_blank" rel="noopener noreferrer">OPEN ' + esc(bookOf(state.book).name.toUpperCase()) + '</a></div>';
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
          '<div><div class="trend-name">' + linkTeam(e.away.id, e.away.abbr, e.league) + ' ' + (e.away.score == null ? '' : e.away.score) +
            ' – ' + (e.home.score == null ? '' : e.home.score) + ' ' + linkTeam(e.home.id, e.home.abbr, e.league) + '</div>' +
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
          '<div><div class="trend-name">' + linkTeam(e.away.id, e.away.abbr, e.league) + ' @ ' +
            linkTeam(e.home.id, e.home.abbr, e.league) + '</div>' +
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
        '<div class="kpi"><div class="kpi-k">Poll interval</div><div class="kpi-v">' + Math.round(DK.store.pollMs / 1000) + 's</div><div class="kpi-s">scores + odds</div></div>' +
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

  function render() {
    mainEl.innerHTML = (VIEWS[state.tab] || viewToday)();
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
    mountCharts(mainEl);
    prefetchForTab();
  }

  function softRender() {
    var active = document.activeElement;
    var id = active && active.id;
    var pos = null;
    try { pos = active && active.selectionStart; } catch (e) {}
    var y = window.scrollY;
    render();
    window.scrollTo(0, y);
    if (id) {
      var el = document.getElementById(id);
      if (el) {
        el.focus();
        try { el.selectionStart = el.selectionEnd = pos; } catch (e) {}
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
    var cap = bx.error ? 'Boxerbook feed not connected'
      : bx.loading ? 'Loading boxing data'
      : 'Rankings, fighters & upcoming cards';
    var slip = bx.error ? 'Set BOXERBOOK_API_KEY on the server' : 'Men’s and women’s divisions';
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

  function setTab(tab) {
    state.tab = tab;
    closeSheet();
    render();
    window.scrollTo(0, 0);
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
      case 'today-league':
        if (v === 'ufc') { openUfc('hub'); break; }
        state.today.league = v;
        state.today.open = (v && v !== 'all') ? v : null;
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
        if (state.sheet && state.sheet.previous) { state.sheet = state.sheet.previous; renderBoxing(); }
        break;
      case 'boxing-division': openBoxing('division', el.dataset.id); break;
      case 'boxing-event':
        if (state.sheet && state.sheet.page === 'hub' && state.sheet.data.schedule.data) {
          var boxingEvent = state.sheet.data.schedule.data.events[Number(el.dataset.index)];
          if (boxingEvent) openBoxing('event', '', boxingEvent);
        }
        break;
      case 'boxing-fighter': openBoxing('fighter', el.dataset.id); break;
      case 'boxing-fight': openBoxing('fight', el.dataset.id); break;
      case 'boxing-more':
        if (state.sheet && state.sheet.page === 'fighter') loadBoxing(state.sheet, Number(el.dataset.offset));
        break;
      case 'boxing-retry': if (state.sheet) loadBoxing(state.sheet); break;
      case 'ufc-back':
        if (state.sheet && state.sheet.previous) { state.sheet = state.sheet.previous; renderUfc(); }
        break;
      case 'ufc-hub': openUfc('hub'); break;
      case 'ufc-division': openUfc('division', el.dataset.id); break;
      case 'ufc-event': openUfc('event', el.dataset.id); break;
      case 'ufc-fighter': openUfc('fighter', el.dataset.id, '', el.dataset.name); break;
      case 'ufc-fight': openUfc('fight', el.dataset.id, el.dataset.event); break;
      case 'ufc-retry':
        if (state.sheet) loadUfc(state.sheet);
        break;
      case 'open-book-site':
        window.open(bookOf(state.book).url, '_blank', 'noopener');
        break;
      case 'today-status': state.today.status = v; render(); break;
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
        saveTeams(); closeSheet(); render();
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
          state.sheet.tab = v;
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
          league: (state.sheet && state.sheet.league) || state.stats.league,
          gameId: el.dataset.game || (state.sheet && state.sheet.type === 'game' ? state.sheet.id : null),
          title: el.dataset.title || 'Graded props',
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
          openSheet(shell(esc(state.sheet.title), 'All ' + state.sheet.list.length + ' graded props', '<div class="wrap"><p class="muted">Model lines, not sportsbook offers. Availability is not confirmed; check official lineups.</p></div>' + allBody));
        }
        break;
      case 'prop-add-leg': {
        var pd = state.propDetail;
        var propSheet = state.sheet;
        if (!pd || !propSheet || propSheet.type !== 'props' || propSheet.addPending) break;
        propSheet.addPending = true;
        el.disabled = true;
        toast('Checking player availability…');
        DK.API.propAvailability(pd.league, [pd.playerId], pd.gameId).then(function (result) {
          if (state.sheet !== propSheet || state.propDetail !== pd) return;
          if (!result.players[0] || !result.players[0].eligible) {
            propSheet.list = propSheet.list.filter(function (item) { return item.playerId !== pd.playerId || item.gameId !== pd.gameId; });
            renderProps();
            toast('Prop withheld: ' + ((result.players[0] && result.players[0].reason) || 'availability unknown'));
            return;
          }
          var leg = {
            key: 'prop:' + pd.gameId + ':' + pd.playerId + ':' + pd.label,
            game: pd.team + (pd.opponent ? ' vs ' + pd.opponent : ''),
            market: pd.player + ' over ' + pd.lineText + ' ' + pd.name + ' (model line)',
            odds: -110,
            dec: toDecimal(-110),
            showOdds: true,
            estimated: true
          };
          if (state.slip.legs.some(function (l) { return l.key === leg.key; })) { toast('Already on the slip'); return; }
          state.slip.legs.push(leg);
          toast(leg.market + ' added · assumed -110, not a sportsbook quote');
          renderProps();
          var body = sheetEl.querySelector('.sheet-body');
          if (body) body.scrollTop = propsScrollY;
          render();
        }).catch(function (err) {
          if (state.sheet === propSheet) toast('Availability check failed: ' + (err.message || 'try again'));
        }).finally(function () { propSheet.addPending = false; el.disabled = false; });
        break;
      }
      case 'stats-cat-pick':
        state.stats.cat = v;
        closeSheet();
        render();
        break;
      case 'stats-league': {
        state.stats.league = v;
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
      case 'open-player': openPlayer(el.dataset.id, el.dataset.league, el.dataset.name); break;
      case 'open-athlete': openPlayer(el.dataset.id, el.dataset.league, el.dataset.name); break;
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
          stake: (state.dkImport && state.dkImport.stake) || 25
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
      case 'dk-stake':
        if (state.dkImport) {
          state.dkImport.stake = Number(v) || 25;
          render();
        }
        break;
      case 'dk-post': {
        var toPost = state.dkImport;
        if (!toPost || !toPost.legs || !toPost.legs.length) { toast('Generate the slip first'); break; }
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
          renderTail(true);
        }
        break;
      case 'tail-copy':
        if (state.tail) copySlip(state.tail.slip);
        break;
      case 'tail-confirm': {
        var tailState = state.tail;
        if (!tailState) break;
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
        state.slip.legs = [];
        toast('Posted to the feed');
        setTab('feed');
        break;
      }
      case 'slip-add': {
        var sEv = DK.findEvent(el.dataset.game);
        if (!sEv) { toast('That game left the board'); break; }
        var sLeg = legFrom(sEv, el.dataset.kind, el.dataset.side);
        if (!sLeg) { toast('No line for that market'); break; }
        var at = -1;
        state.slip.legs.forEach(function (l, i) { if (l.key === sLeg.key) at = i; });
        if (at === -1) { state.slip.legs.push(sLeg); toast(sLeg.market + ' added'); }
        else state.slip.legs.splice(at, 1);
        render();
        break;
      }
      case 'slip-remove':
        state.slip.legs = state.slip.legs.filter(function (l) { return l.key !== el.dataset.key; });
        render();
        break;
      case 'slip-clear':
        state.slip.legs = [];
        render();
        break;
      case 'slip-stake':
        state.slip.stake = Number(v) || 100;
        render();
        break;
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
          legs: state.slip.legs.slice()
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
      case 'transfer-stake':
        if (state.transfer) {
          state.transfer.stake = Number(v) || 100;
          renderTransfer(true);
        }
        break;
      case 'transfer-confirm':
        if (state.transfer) {
          var tf = state.transfer;
          var tfBook = bookOf(tf.book);
          var carried = tf.slip.legs.filter(function (l) { return legAvailable(l, tfBook.id); });
          state.transfer.done = true;
          if (carried.length) {
            var dec2 = combinedDecimal(carried);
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
            ? 'Slip sent to ' + tfBook.name
            : 'No legs carried by ' + tfBook.name);
        }
        break;
      case 'notif-save':
        savePrefs();
        toast(prefsOnCount() + ' of ' + PREF_ROWS.length + ' alerts on');
        closeSheet();
        break;
      default: break;
    }
  });

  document.addEventListener('change', function (e) {
    var t = e.target;
    if (!t || !t.dataset || t.dataset.action !== 'notif-toggle') return;
    state.notif[t.dataset.key] = !!t.checked;
    var head = sheetEl.querySelector('.sec-head .badge');
    if (head && state.sheet && state.sheet.type === 'notifications') {
      head.textContent = prefsOnCount() + ' OF ' + PREF_ROWS.length + ' ON';
    }
  });

  document.addEventListener('input', function (e) {
    if (e.target && e.target.id === 'statsSearch') state.stats.q = e.target.value;
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeSheet();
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

  window.addEventListener('resize', function () {
    mountCharts(mainEl);
    if (sheetRoot.classList.contains('open')) mountCharts(sheetEl);
  });

  /* -------------------------------------------------------------------- BOOT */
  /* The top bar follows the board: live games first, then the next matchups.
     Rebuilding it only when its text changes keeps the scroll from restarting
     on every 5-second poll. */
  var tickerSig = null;

  function tickerItem(ev) {
    var live = ev.status.state === 'live';
    var a = ev.away, h = ev.home;
    var when = DK.clockLabel(ev.status);
    var text = live
      ? '<i>LIVE</i> ' + esc(a.abbr) + ' <b>' + esc(a.score == null ? '–' : a.score) + '</b> @ ' +
        esc(h.abbr) + ' <b>' + esc(h.score == null ? '–' : h.score) + '</b>' +
        (when ? ' <em>' + esc(when) + '</em>' : '')
      : esc(a.abbr) + ' @ ' + esc(h.abbr) + (when ? ' <em>' + esc(when) + '</em>' : '');
    var name = a.abbr + ' @ ' + h.abbr;
    return '<button type="button" class="tick-item' + (live ? ' is-live' : '') + '" data-action="open-game" data-game="' +
      esc(ev.id) + '" data-league="' + esc(ev.league) + '" data-name="' + esc(name) + '" title="' + esc(name) + '">' + text + '</button>';
  }

  function renderTicker() {
    var track = document.getElementById('tickerTrack');
    if (!track) return;
    var events = DK.store.events || [];
    var live = events.filter(function (e) { return e.status && e.status.state === 'live'; }).slice(0, 10);
    var up = events.filter(function (e) { return e.status && e.status.state === 'up'; }).slice(0, 10);
    var list = live.concat(up);
    var html = list.length
      ? list.map(tickerItem).join('')
      : '<span class="tick-empty">' + esc(DK.store.boardError ? 'Schedule unavailable' : 'No games scheduled right now') + '</span>';
    if (html === tickerSig) return;
    tickerSig = html;
    track.innerHTML = html + (html.length > 420 ? html : '');
    track.classList.toggle('is-static', html.length <= 420);
  }

  renderTicker();

  window.addEventListener('offline', updateSync);
  window.addEventListener('online', updateSync);

  DK.on(function (evt, payload) {
    if (evt === 'board-error') {
      tickerSig = null;
      updateSync();
      renderTicker();
      return;
    }
    if (evt === 'board') {
      DK.store.events.forEach(recordProb);
      if (state.sheet && state.sheet.type === 'game') renderGameSheet(true);
      softRender();
      return;
    }
    if (evt === 'game' && payload) {
      if (state.sheet && state.sheet.type === 'game' && state.sheet.id === payload.id) {
        state.sheet.loading = false;
        renderGameSheet(true);
      }
      if (state.tab === 'today' || state.tab === 'sports') softRender();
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

  render();
  DK.refreshBoard().then(function () {
    DK.startPolling();
    DK.store.events.forEach(recordProb);
    softRender();
  }).catch(function (err) {
    DK.store.boardError = err.message || 'feed unavailable';
    DK.startPolling();
    softRender();
  });
})();
