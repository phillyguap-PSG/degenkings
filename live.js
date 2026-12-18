/* DEGENKINGS — live data client.
   Talks to the local /api endpoints, which proxy the public ESPN feeds.
   Everything here is plain ES5-style JS so it runs in the preview webview. */

/* v137: franchise primary and secondary colors for NBA and NFL clubs. Live
   Sweat uses both colors in each progress bar. Dark navy and black shades are
   lifted at render time so every bar stays readable on #0a0c10 obsidian. */
var TEAM_COLORS = {
  nba: {
    ATL: ['#e03a3e', '#c1d32f'], BKN: ['#000000', '#ffffff'], BOS: ['#007a33', '#ba9653'],
    CHA: ['#1d1160', '#00788c'], CHI: ['#ce1141', '#000000'], CLE: ['#860038', '#041e42'],
    DAL: ['#00538c', '#b8c4ca'], DEN: ['#0e2240', '#fec524'], DET: ['#c8102e', '#1d42ba'],
    GS: ['#1d428a', '#ffc72c'], HOU: ['#ce1141', '#000000'], IND: ['#002d62', '#fdbb30'],
    LAC: ['#c8102e', '#1d428a'], LAL: ['#552583', '#fdb927'], MEM: ['#5d76a9', '#12173f'],
    MIA: ['#98002e', '#f9a01b'], MIL: ['#00471b', '#eee1c6'], MIN: ['#0c2340', '#78be20'],
    NO: ['#0c2340', '#c8102e'], NY: ['#006bb6', '#f58426'], OKC: ['#007ac1', '#ef3b24'],
    ORL: ['#0077c0', '#c4ced4'], PHI: ['#006bb6', '#ed174c'], PHX: ['#1d1160', '#e56020'],
    POR: ['#e03a3e', '#000000'], SAC: ['#5a2d81', '#63727a'], SA: ['#c4ced4', '#000000'],
    TOR: ['#ce1141', '#000000'], UTA: ['#002b5c', '#f9a01b'], WSH: ['#002b5c', '#e31837']
  },
  nfl: {
    ARI: ['#97233f', '#000000'], ATL: ['#a71930', '#000000'], BAL: ['#241773', '#9e7c0c'],
    BUF: ['#00338d', '#c60c30'], CAR: ['#0085ca', '#101820'], CHI: ['#0b162a', '#c83803'],
    CIN: ['#fb4f14', '#000000'], CLE: ['#311d00', '#ff3c00'], DAL: ['#003594', '#869397'],
    DEN: ['#fb4f14', '#002244'], DET: ['#0076b6', '#b0b7bc'], GB: ['#203731', '#ffb612'],
    HOU: ['#03202f', '#a71930'], IND: ['#002c5f', '#a2aaad'], JAX: ['#006778', '#d7a22a'],
    KC: ['#e31837', '#ffb81c'], LAC: ['#0080c6', '#ffc20e'], LAR: ['#003594', '#ffa300'],
    LV: ['#000000', '#a5acaf'], MIA: ['#008e97', '#fc4c02'], MIN: ['#4f2683', '#ffc62f'],
    NE: ['#002244', '#c60c30'], NO: ['#101820', '#d3bc8d'], NYG: ['#0b2265', '#a71930'],
    NYJ: ['#125740', '#000000'], PHI: ['#004c54', '#a5acaf'], PIT: ['#101820', '#ffb612'],
    SEA: ['#002244', '#69be28'], SF: ['#aa0000', '#b3995d'], TB: ['#d50a0a', '#34302b'],
    TEN: ['#0c2340', '#4b92db'], WSH: ['#5a1414', '#ffb612']
  }
};

var DK_TEAM_ALIASES = { GSW: 'GS', GS: 'GS', NYK: 'NY', BKN: 'BKN', NOP: 'NO', SAS: 'SA', UTAH: 'UTA', WAS: 'WSH', LAR: 'LAR', LA: 'LAC' };

function dkTeamHexRgb(hex) {
  var h = String(hex || '').replace('#', '');
  if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function dkTeamRgbHex(rgb) {
  return '#' + rgb.map(function (v) {
    var n = Math.max(0, Math.min(255, Math.round(v)));
    return (n < 16 ? '0' : '') + n.toString(16);
  }).join('');
}
function dkTeamRelLum(rgb) {
  if (!rgb) return 0;
  function lin(v) { v = v / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
  return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}
function dkTeamRgbToHsl(rgb) {
  var r = rgb[0] / 255, g = rgb[1] / 255, b = rgb[2] / 255;
  var max = Math.max(r, g, b), min = Math.min(r, g, b);
  var h = 0, s = 0, l = (max + min) / 2;
  var d = max - min;
  if (d) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}
function dkTeamHslToRgb(h, s, l) {
  function hue(p, q, t) {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  }
  if (!s) return [l * 255, l * 255, l * 255];
  var q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255];
}
/* Lift a dark team color toward a readable luminance while keeping its hue.
   Near-black primary colors fall back to the club secondary so the bar does
   not read as a flat grey line on the obsidian surface. */
function dkClampTeamColor(hex, fallbackHex, minLum) {
  var floor = minLum == null ? 0.16 : minLum;
  var rgb = dkTeamHexRgb(hex);
  if (!rgb) rgb = [0, 240, 255];
  var fb = dkTeamHexRgb(fallbackHex);
  if (dkTeamRelLum(rgb) < 0.012 && fb && dkTeamRelLum(fb) > 0.08) rgb = fb;
  if (dkTeamRelLum(rgb) >= floor) return dkTeamRgbHex(rgb);
  var hsl = dkTeamRgbToHsl(rgb);
  var sat = hsl[1];
  if (sat < 0.18 && fb && dkTeamRelLum(fb) > 0.08) {
    var fh = dkTeamRgbToHsl(fb);
    hsl = [fh[0], fh[1], Math.max(fh[2], floor)];
  } else if (sat < 0.12) {
    sat = 0.35;
  }
  var l = hsl[2];
  var out = rgb;
  while (l < 0.78) {
    l += 0.02;
    out = dkTeamHslToRgb(hsl[0], sat, l);
    if (dkTeamRelLum(out) >= floor) break;
  }
  if (dkTeamRelLum(out) < floor) {
    var mix = 1;
    for (var i = 0; i < 16; i++) {
      mix = i / 15;
      out = rgb.map(function (v) { return v + (255 - v) * mix; });
      if (dkTeamRelLum(out) >= floor) break;
    }
  }
  return dkTeamRgbHex(out);
}
function teamColorsFor(league, abbr) {
  var lg = String(league || '').toLowerCase();
  var key = String(abbr || '').toUpperCase();
  key = DK_TEAM_ALIASES[key] || key;
  var pair = (lg === 'nba' || lg === 'nfl') && TEAM_COLORS[lg] && TEAM_COLORS[lg][key];
  if (!pair) {
    pair = (TEAM_COLORS.nba && TEAM_COLORS.nba[key]) || (TEAM_COLORS.nfl && TEAM_COLORS.nfl[key]) || null;
  }
  if (!pair) return { primary: '#00f0ff', secondary: '#ffe600' };
  var primary = dkClampTeamColor(pair[0], pair[1], 0.16);
  var secondary = dkClampTeamColor(pair[1], pair[0], 0.09);
  return { primary: primary, secondary: secondary };
}

var DK = (function () {
  'use strict';

  var API = {
    board: function (leagues, date) {
      var q = [];
      if (leagues && leagues.length) q.push('leagues=' + encodeURIComponent(leagues.join(',')));
      if (date) q.push('date=' + encodeURIComponent(date));
      else {
        /* Send the viewer's calendar date rather than relying on ESPN's
           default scoreboard, which can still show yesterday's results. */
        var now = new Date();
        var today = '' + now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
        q.push('today=' + today);
      }
      var timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (timezone) q.push('timezone=' + encodeURIComponent(timezone));
      /* A picked date fans out to every league, and a Saturday college slate is
         a very large payload, so this route gets a longer leash than the rest. */
      return get('/api/board' + (q.length ? '?' + q.join('&') : ''), date ? 30000 : 20000);
    },
    propAvailability: function (league, ids, gameId) {
      return get('/api/prop-availability?league=' + encodeURIComponent(league) + '&ids=' + encodeURIComponent(ids.join(',')) +
        (gameId ? '&game=' + encodeURIComponent(gameId) : ''), 50000);
    },
    boxingDivisions: function () { return get('/api/boxing/divisions'); },
    boxingRankings: function (division, publisher) {
      return get('/api/boxing/rankings?division=' + encodeURIComponent(division) +
        '&publisher=' + encodeURIComponent(publisher || 'boxerbook'), 18000);
    },
    boxingSchedule: function () { return get('/api/boxing/schedule', 18000); },
    boxingResults: function (days) { return get('/api/boxing/results?days=' + encodeURIComponent(days || 14), 18000); },
    boxingSearch: function (q) { return get('/api/boxing/search?q=' + encodeURIComponent(q), 18000); },
    boxingPhotos: function (names) {
      return get('/api/boxing/photos?names=' + encodeURIComponent(names.join('|')), 30000);
    },
    boxingFighter: function (id, offset, name) {
      return get('/api/boxing/fighter?id=' + encodeURIComponent(id || '') +
        '&offset=' + encodeURIComponent(offset || 0) +
        (name ? '&name=' + encodeURIComponent(name) : ''), 24000);
    },
    boxingFight: function (id) { return get('/api/boxing/fight?id=' + encodeURIComponent(id), 18000); },
    ufcRankings: function () { return get('/api/ufc/rankings', 18000); },
    ufcEvents: function () { return get('/api/ufc/events', 18000); },
    ufcEvent: function (id) { return get('/api/ufc/event?id=' + encodeURIComponent(id), 18000); },
    ufcPhotos: function (names) {
      return get('/api/ufc/photos?names=' + encodeURIComponent(names.join('|')), 30000);
    },
    ufcFighter: function (id) { return get('/api/ufc/fighter?id=' + encodeURIComponent(id), 22000); },
    ufcFighterByName: function (name) { return get('/api/ufc/fighter?name=' + encodeURIComponent(name), 22000); },
    ufcFight: function (event, id) {
      return get('/api/ufc/fight?event=' + encodeURIComponent(event) + '&id=' + encodeURIComponent(id), 22000);
    },
    game: function (league, id) {
      return get('/api/game?league=' + encodeURIComponent(league) + '&id=' + encodeURIComponent(id));
    },
    news: function (league) {
      return get('/api/news?league=' + encodeURIComponent(league));
    },
    standings: function (league) {
      return get('/api/standings?league=' + encodeURIComponent(league));
    },
    cfbBracket: function () {
      return get('/api/cfb/bracket', 20000);
    },
    search: function (q, league) {
      return get('/api/search?q=' + encodeURIComponent(q) + (league ? '&league=' + encodeURIComponent(league) : ''));
    },
    /* Real DraftKings markets for one game, from the same-origin route. Pass
       true for the full card (props, milestones, specials, team and game
       markets); the light form carries the two-way player rows. */
    dkProps: function (league, gameId, full) {
      return get('/api/dk-props?league=' + encodeURIComponent(league) + '&game=' + encodeURIComponent(gameId) +
        (full ? '&full=1' : ''), 20000);
    },
    /* Real DraftKings futures for one league. */
    dkFutures: function (league) {
      return get('/api/dk-futures?league=' + encodeURIComponent(league), 20000);
    },
    /* Real main-line prices from DraftKings (live), FanDuel and BetMGM
       (10m delayed), and Novig, Polymarket and Kalshi (asks) for the slip's
       overall odds by book. */
    bookOdds: function (league) {
      return get('/api/book-odds?league=' + encodeURIComponent(league), 16000);
    },
    /* Real prop catalogs for one game from Novig, Polymarket or Kalshi. */
    bookProps: function (league, book, eventId) {
      return get('/api/book-props?league=' + encodeURIComponent(league) + '&book=' + encodeURIComponent(book) +
        '&event=' + encodeURIComponent(eventId), 26000);
    },
    player: function (league, id, log) {
      return get('/api/player?league=' + encodeURIComponent(league) + '&id=' + encodeURIComponent(id) +
        (log ? '&log=' + encodeURIComponent(log) : ''));
    },
    entity: function (league, kind, id, name) {
      return get('/api/entity?league=' + encodeURIComponent(league) + '&kind=' + encodeURIComponent(kind || 'player') +
        '&id=' + encodeURIComponent(id) + (name ? '&name=' + encodeURIComponent(name) : ''), 20000);
    },
    leaders: function (league, stat, limit) {
      return get('/api/leaders?league=' + encodeURIComponent(league) +
        '&stat=' + encodeURIComponent(stat) + (limit ? '&limit=' + limit : ''), 22000);
    },
    /* A team sheet prices every completed game of the season, so it is given
       more than the default while those closing lines load for the first time. */
    team: function (league, id, light) {
      return get('/api/team?league=' + encodeURIComponent(league) + '&id=' + encodeURIComponent(id) + (light ? '&light=1' : ''), 24000);
    },
    /* Real with/without splits and teammate deltas from team schedules and
       player game logs. The server builds the sample before it answers. */
    injuryImpact: function (league, teamId, eventId, playerId) {
      return get('/api/injury-impact?league=' + encodeURIComponent(league) + '&team=' + encodeURIComponent(teamId) +
        (eventId ? '&event=' + encodeURIComponent(eventId) : '') +
        (playerId ? '&player=' + encodeURIComponent(playerId) : ''), 30000);
    },
    /* Past meetings are read from both teams' schedules and priced through
       the server's closing-line cache, which is a slower first read than a
       single game sheet. */
    matchup: function (league, a, b) {
      return get('/api/matchup?league=' + encodeURIComponent(league) + '&a=' + encodeURIComponent(a) +
        '&b=' + encodeURIComponent(b), 30000);
    },
    slips: function () { return get('/api/slips'); },
    parseSlip: function (payload) { return post('/api/slips/parse', payload); },
    resolveSlip: function (payload) { return post('/api/slips/resolve', payload, 24000); },
    postSlip: function (payload) { return post('/api/slips', payload); },
    tailSlip: function (id) { return post('/api/slips/tail', { id: id }); }
  };

  /* `timeout` must be longer than the server's own budget for that route, or
     the client gives up first and a slow day looks like an empty one. A picked
     date gets the server 15s per league plus 4s for the odds fill, so the
     board call is given 30s. */
  /* A dropped connection, timeout or short 5xx/rate-limit answer usually
     clears at once, so retry those once before a sheet shows an HTTP error. */
  function retryableGetError(err) {
    if (!err) return false;
    if (err.status) return err.status === 408 || err.status === 429 || err.status >= 500;
    return err.name === 'AbortError' || err.name === 'TypeError' || err.name === 'SyntaxError';
  }

  function getOnce(url, timeout) {
    var limit = timeout || 14000;
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, limit);
    return fetch(url, { signal: ctl ? ctl.signal : undefined, headers: { accept: 'application/json' } })
      .then(function (r) {
        if (!r.ok) return r.json().catch(function () { return {}; }).then(function (b) {
          var err = new Error((b && b.error) || ('HTTP ' + r.status));
          err.status = r.status;
          throw err;
        });
        return r.json();
      })
      .then(function (data) { clearTimeout(timer); return data; })
      .catch(function (err) { clearTimeout(timer); throw err; });
  }

  function get(url, timeout) {
    return getOnce(url, timeout).catch(function (err) {
      if (!retryableGetError(err)) throw err;
      return new Promise(function (resolve) { setTimeout(resolve, 300); }).then(function () {
        return getOnce(url, timeout);
      });
    });
  }

  function post(url, payload, timeout) {
    var limit = timeout || 14000;
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, limit);
    return fetch(url, {
      method: 'POST',
      signal: ctl ? ctl.signal : undefined,
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(payload || {})
    })
      .then(function (r) {
        if (!r.ok) return r.json().catch(function () { return {}; }).then(function (b) {
          throw new Error((b && b.error) || ('HTTP ' + r.status));
        });
        return r.json();
      })
      .then(function (data) { clearTimeout(timer); return data; })
      .catch(function (err) { clearTimeout(timer); throw err; });
  }

  /* ------------------------------------------------------------------ state */
  var store = {
    board: null,
    boardAt: 0,
    boardError: null,
    leagues: [],
    byLeague: {},
    events: [],
    week: null,        // { number, label } when the sport uses weeks
    date: null,        // YYYYMMDD carried by the board that is on screen
    wanted: null,      // YYYYMMDD the viewer picked (null = the rolling today board)
    counts: { live: 0, up: 0, final: 0, total: 0 },
    games: {},        // gameId -> full game detail
    gameAt: {},       // gameId -> fetchedAt
    news: {},         // leagueId -> articles
    standings: {},    // leagueId -> groups
    winProbHistory: {}, // gameId -> [{h,t,s}]  (appended as polls arrive)
    live: true,
    /* Fast enough that a live line and the clock visibly move, while staying
       inside what the upstream feed tolerates. The server caches the rolling
       board for 2.5s, so this poll always asks for a number it can refresh. */
    pollMs: 2500,
    listeners: []
  };

  /* Pro leagues first, college last. Matches the server's LEAGUES order. */
  var LEAGUE_IDS = ['nba', 'nfl', 'nhl', 'mlb', 'soccer', 'ufc', 'cfb', 'cbb'];

  function emit(evt) {
    store.listeners.forEach(function (fn) {
      try { fn(evt, store); } catch (e) { /* a bad listener must not break polling */ }
    });
  }
  function on(fn) { store.listeners.push(fn); return function () { store.listeners = store.listeners.filter(function (f) { return f !== fn; }); }; }

  /* -------------------------------------------------------------- board poll */
  var boardTimer = null;
  var boardChain = null;

  /* `date` is YYYYMMDD from the WEEK / DAY stepper, or null for today.
     Requests are QUEUED, never dropped: the board polls every 15 seconds, and
     the old guard returned the stale board whenever a poll happened to be in
     flight. A stepper tap during a poll was therefore swallowed — the label
     moved to the new day while the games stayed on the old one, and the next
     tap skipped that day completely. */
  /* True while a board request is in flight, so the fast interval below skips
     a tick instead of queueing one behind a slow answer. Without this the
     queue grew during a slow minute and the board fell further behind the
     clock, which is the opposite of a live view. */
  var boardBusy = false;

  function refreshBoard(date) {
    /* The day the viewer is asking for, recorded when the request is queued so
       the poll below follows their step instead of the last day that answered. */
    store.wanted = date || null;
    var run = function () {
      boardBusy = true;
      var settle = function (v) { boardBusy = false; return v; };
      var fail = function (e) { boardBusy = false; throw e; };
      return API.board(LEAGUE_IDS, date).then(function (data) {
        /* A slow answer for a day the viewer already left must not replace the
           day on screen: that is how the label came to say one day while the
           games underneath belonged to another. */
        if ((store.wanted || null) !== (date || null)) return data;
        store.board = data;
        store.boardAt = Date.now();
        store.boardError = null;
        store.leagues = data.leagues || [];
        store.byLeague = data.byLeague || {};
        store.events = data.events || [];
        store.week = data.week || null;
        store.date = data.date || null;
        store.counts = data.counts || { live: 0, up: 0, final: 0, total: 0 };
        emit('board');
        return data;
      }).catch(function (err) {
        /* A failure for a day the viewer already left must not blank the day
           they are actually on. */
        if ((store.wanted || null) !== (date || null)) throw err;
        store.boardError = err.message || 'feed unavailable';
        /* When a specific day was asked for, the previous day's games must not
           stay on screen under the new date — that reads as "this day has the
           wrong games". Clearing lets the view show an honest error instead. */
        if (date) {
          store.events = [];
          store.byLeague = {};
          store.counts = { live: 0, up: 0, final: 0, total: 0 };
          store.date = date;
        }
        emit('board-error');
        throw err;
      }).then(settle, fail);
    };

    var next = boardChain ? boardChain.then(run, run) : run();
    /* Keep the chain alive even when a request fails. */
    boardChain = next.then(function () {}, function () {});
    return next;
  }

  function startPolling() {
    stopPolling();
    if (!store.live) return;
    boardTimer = setInterval(function () {
      /* Do not stack board reads: one in flight is enough, and the next tick
         asks again 2.5s later. */
      if (!boardBusy) refreshBoard(store.wanted).catch(function () {});
      // keep any open game detail fresh too
      Object.keys(store.games).forEach(function (id) {
        var g = store.games[id];
        if (g && g.status && g.status.state === 'live') refreshGame(g.league, id).catch(function () {});
      });
    }, store.pollMs);
  }

  /* A hidden tab stops polling and refreshes the moment it is looked at again,
     so the first frame after a return carries the current score and clock
     rather than one from minutes ago. */
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        stopPolling();
        return;
      }
      if (!store.live) return;
      refreshBoard(store.wanted).catch(function () {});
      Object.keys(store.games).forEach(function (id) {
        var g = store.games[id];
        if (g && g.status && g.status.state === 'live') refreshGame(g.league, id).catch(function () {});
      });
      startPolling();
    });
  }
  function stopPolling() {
    if (boardTimer) clearInterval(boardTimer);
    boardTimer = null;
  }
  function setLive(on) {
    store.live = !!on;
    if (store.live) startPolling(); else stopPolling();
    emit('live', store.live);
  }

  /* --------------------------------------------------------- game detail poll */
  var gameTimers = {};
  var gameBusy = {};

  function refreshGame(league, id) {
    /* A 2s poll can overlap a slow summary read. Hand back the read already in
       flight instead of starting a second one for the same game. */
    if (gameBusy[id]) return gameBusy[id];
    gameBusy[id] = API.game(league, id).then(function (data) {
      store.games[id] = data;
      store.gameAt[id] = Date.now();
      if (data.winProb && data.winProb.length) {
        var hist = store.winProbHistory[id] || [];
        var last = data.winProb[data.winProb.length - 1];
        var prev = hist[hist.length - 1];
        if (!prev || prev.h !== last.h || prev.s !== last.s) hist.push(last);
        store.winProbHistory[id] = hist.slice(-120);
      }
      emit('game', { id: id, game: data });
      return data;
    }).catch(function (err) {
      emit('game-error', { id: id, error: err.message });
      throw err;
    }).then(function (d) { delete gameBusy[id]; return d; }, function (e) { delete gameBusy[id]; throw e; });
    return gameBusy[id];
  }

  function watchGame(league, id) {
    if (gameTimers[id]) clearInterval(gameTimers[id]);
    if (!store.live) return;
    /* An open game is the one screen where the score, the clock and the live
       line all have to move together, so it refreshes faster than the board.
       The server caches this route for 1.5s, so every poll returns a new
       score, clock and live line. */
    gameTimers[id] = setInterval(function () { refreshGame(league, id).catch(function () {}); }, 2000);
  }
  function unwatchGame(id) {
    if (gameTimers[id]) clearInterval(gameTimers[id]);
    delete gameTimers[id];
  }

  function loadGame(league, id) {
    var cachedGame = store.games[id];
    if (cachedGame && Date.now() - (store.gameAt[id] || 0) < 2000) return Promise.resolve(cachedGame);
    return refreshGame(league, id);
  }

  function loadNews(league) {
    if (store.news[league]) return Promise.resolve(store.news[league]);
    return API.news(league).then(function (d) {
      store.news[league] = d.articles || [];
      emit('news', { league: league });
      return store.news[league];
    });
  }

  function loadStandings(league) {
    if (store.standings[league]) return Promise.resolve(store.standings[league]);
    return API.standings(league).then(function (d) {
      store.standings[league] = d.groups || [];
      emit('standings', { league: league });
      return store.standings[league];
    });
  }

  /* --------------------------------------------------------------- team detail */
  var teamCache = {};

  function loadTeam(league, id, light) {
    var key = league + ':' + id + (light ? ':light' : '');
    if (teamCache[key]) return Promise.resolve(teamCache[key]);
    return API.team(league, id, light).then(function (d) {
      teamCache[key] = d;
      emit('team', { league: league, id: id, team: d });
      return d;
    });
  }

  /* ------------------------------------------------------------- matchup history */
  var matchupCache = {};

  /* A past meeting is settled, so it is kept for the session: switching
     between the three lists or reopening the sheet never refetches. */
  function loadMatchup(league, a, b) {
    var key = league + ':' + a + ':' + b;
    if (matchupCache[key]) return Promise.resolve(matchupCache[key]);
    return API.matchup(league, a, b).then(function (d) {
      matchupCache[key] = d;
      return d;
    });
  }

  /* ------------------------------------------------------------- player detail */
  var playerCache = {};

  function loadPlayer(league, id) {
    var key = league + ':' + id;
    if (playerCache[key]) return Promise.resolve(playerCache[key]);
    return API.player(league, id).then(function (d) {
      playerCache[key] = d;
      return d;
    });
  }

  /* ------------------------------------------------------------- entity lookup */
  var entityCache = {};
  var ENTITY_CACHE_MS = 120000;

  function loadEntity(league, kind, id, name) {
    var key = league + ':' + kind + ':' + id;
    var hit = entityCache[key];
    if (hit && Date.now() - hit.at < ENTITY_CACHE_MS) return Promise.resolve(hit.data);
    return API.entity(league, kind, id, name).then(function (d) {
      entityCache[key] = { at: Date.now(), data: d };
      return d;
    });
  }

  /* ------------------------------------------- one-shot line-move tracker */
  /* v142: compare each 15s odds snapshot with the previous one. A moved price
     or line gets a short direction flag that the UI fades out once. Nothing
     here loops and nothing changes an API price.
     DraftKings prop keys carry the line (ou|props|id|type|24.5) and milestone
     selection keys carry the threshold (l:20+). Track them by a stable identity
     that drops those values, then write the move under the current raw key so
     the newly rendered line still finds its arrow. */
  var LINE_MOVE_MS = 1500;
  var oddsPrev = {};
  var lineMoves = {};

  function lineMoveKey(scope, groupKey, selKey) {
    return String(scope || '') + '|' + String(groupKey || '') + '|' + String(selKey || '');
  }
  function lineMoveNum(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'string') {
      var s = v.replace(/\+$/, '').trim();
      if (!/^[+-]?\d+(?:\.\d+)?$/.test(s)) return null;
      v = s;
    }
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function lineMoveDir(prev, next) {
    if (!prev || !next) return '';
    if (prev.line != null && next.line != null && Number(prev.line) !== Number(next.line)) {
      return Number(next.line) > Number(prev.line) ? 'up' : 'down';
    }
    if (prev.odds != null && next.odds != null && Number(prev.odds) !== Number(next.odds)) {
      return Number(next.odds) > Number(prev.odds) ? 'up' : 'down';
    }
    return '';
  }
  function trackLineMoveMap(scope, values) {
    scope = String(scope || '');
    if (!scope || !values) return;
    var prev = oddsPrev[scope];
    if (prev) {
      var now = Date.now();
      Object.keys(values).forEach(function (k) {
        var cur = values[k];
        var dir = lineMoveDir(prev[k], cur);
        if (!dir) return;
        var outKey = cur && cur.raw ? cur.raw : k;
        lineMoves[scope + '|' + outKey] = { dir: dir, at: now };
      });
    }
    oddsPrev[scope] = values;
  }
  function lineMoveGroupBase(g) {
    var key = String(g && g.key != null ? g.key : '');
    var line = lineMoveNum(g && g.line);
    if (line == null) return key;
    var parts = key.split('|');
    if (parts.length > 1) {
      var tail = lineMoveNum(parts[parts.length - 1]);
      if (tail != null && Math.abs(tail - line) < 1e-9) return parts.slice(0, -1).join('|');
    }
    return key;
  }
  function trackDkOdds(scope, groups) {
    if (!groups || !groups.length) return;
    var map = {};
    groups.forEach(function (g) {
      if (!g || g.key == null) return;
      var rawBase = String(g.key);
      var base = lineMoveGroupBase(g);
      var groupLine = lineMoveNum(g.line);
      var sels = Array.isArray(g.selections) ? g.selections : [];
      var isMs = g.format === 'milestone' || g.category === 'milestones' || /^ms\|/.test(rawBase);
      var rankOf = null;
      if (isMs) {
        rankOf = {};
        var order = [];
        sels.forEach(function (sel, i) {
          if (!sel || sel.key == null) return;
          var ln = lineMoveNum(sel.line);
          if (ln == null) ln = lineMoveNum(sel.lineText != null ? sel.lineText : sel.label);
          if (ln == null && sel.key != null) ln = lineMoveNum(String(sel.key).replace(/^l:/, ''));
          order.push({ i: i, line: ln });
        });
        order.sort(function (a, b) {
          var al = a.line == null ? Infinity : a.line;
          var bl = b.line == null ? Infinity : b.line;
          if (al !== bl) return al - bl;
          return a.i - b.i;
        });
        order.forEach(function (o, rank) { rankOf[o.i] = rank; });
      }
      sels.forEach(function (sel, i) {
        if (!sel || sel.key == null) return;
        var odds = lineMoveNum(sel.odds);
        var line = groupLine;
        if (line == null) line = lineMoveNum(sel.line);
        if (line == null && isMs) line = lineMoveNum(sel.lineText != null ? sel.lineText : sel.label);
        if (line == null && isMs && sel.key != null) line = lineMoveNum(String(sel.key).replace(/^l:/, ''));
        if (odds == null && line == null) return;
        var selIdentity = isMs ? ('r:' + rankOf[i]) : String(sel.key);
        map[base + '|' + selIdentity] = {
          odds: odds, line: line, raw: rawBase + '|' + String(sel.key)
        };
      });
    });
    trackLineMoveMap(scope, map);
  }
  function trackMainOdds(gid, o) {
    if (!o) return;
    function num(v) { return v != null && v !== '' && isFinite(Number(v)) ? Number(v) : null; }
    var map = {};
    function put(key, odds, line) {
      var od = num(odds), ln = num(line);
      if (od != null || ln != null) map['main|' + key] = { odds: od, line: ln };
    }
    put('ml|away', o.awayML, null);
    put('ml|home', o.homeML, null);
    put('spread|away', o.awaySpreadOdds, o.awaySpread);
    put('spread|home', o.homeSpreadOdds, o.homeSpread);
    put('total|over', o.overOdds, o.total);
    put('total|under', o.underOdds, o.total);
    trackLineMoveMap(String(gid || ''), map);
  }
  function lineMoveFor(scope, groupKey, selKey) {
    var m = lineMoves[lineMoveKey(scope, groupKey, selKey)];
    if (!m) return '';
    if (Date.now() - m.at >= LINE_MOVE_MS) { delete lineMoves[lineMoveKey(scope, groupKey, selKey)]; return ''; }
    return m.dir;
  }
  function pruneLineMoves() {
    var now = Date.now();
    Object.keys(lineMoves).forEach(function (k) {
      if (now - lineMoves[k].at >= LINE_MOVE_MS) delete lineMoves[k];
    });
  }

  /* ---------------------------------------------------------------- selectors */
  function findEvent(id) {
    for (var i = 0; i < store.events.length; i++) if (store.events[i].id === id) return store.events[i];
    return null;
  }
  function eventsFor(league) {
    if (!league || league === 'all') return store.events;
    return store.events.filter(function (e) { return e.league === league; });
  }
  function liveCountFor(league) {
    return eventsFor(league).filter(function (e) { return e.status.state === 'live'; }).length;
  }
  function winProbSeries(id) {
    var hist = store.winProbHistory[id];
    var g = store.games[id];
    if (hist && hist.length) return hist;
    return (g && g.winProb) || [];
  }

  /* ---------------------------------------------------------------- formatting */
  function american(v) {
    if (v == null || isNaN(v)) return '—';
    return v > 0 ? '+' + v : String(v);
  }
  function spreadText(v) {
    if (v == null || isNaN(v)) return '—';
    return v > 0 ? '+' + v : String(v);
  }
  function clockLabel(status) {
    if (!status) return '';
    if (status.state === 'final') return 'FINAL';
    if (status.state === 'up') {
      if (!status.start) return status.detail || 'Scheduled';
      var d = new Date(status.start);
      return d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    }
    var period = status.period || 0;
    return (status.detail || ('P' + period)) + (status.clock ? ' · ' + status.clock : '');
  }
  function relative(ts) {
    if (!ts) return '';
    var s = Math.max(1, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    return Math.round(s / 3600) + 'h ago';
  }

  /* --------------------------------------------------------------- game math */
  /* Live win probability, derived when the feed has not published one yet:
     a logistic on score margin, scaled by how much game is left, plus a home
     edge. Without the home edge a tie game sat at exactly 50% for ever, which
     is why hockey — where ties are common — looked like a frozen chart. */
  function clockFraction(clock, league) {
    if (!clock) return 0;
    var m = String(clock).match(/^(\d+):(\d{1,2})$/);
    if (!m) return 0;
    var left = Number(m[1]) * 60 + Number(m[2]);
    var len = league === 'nba' ? 720 : league === 'cbb' ? 1200 : league === 'nhl' ? 1200
      : league === 'nfl' || league === 'cfb' ? 900 : league === 'soccer' ? 2700 : 720;
    if (!len) return 0;
    return Math.max(0, Math.min(1, left / len));
  }

  function estimatedWinProb(g) {
    if (!g || !g.home || !g.away) return null;
    if (g.status.state === 'up') return 50;
    var hs = g.home.score || 0, as = g.away.score || 0;
    var margin = hs - as;
    var period = g.status.period || 1;
    var periods = g.league === 'nba' || g.league === 'cbb' ? 4 : g.league === 'nfl' || g.league === 'cfb' ? 4 : g.league === 'nhl' ? 3 : g.league === 'mlb' ? 9 : 2;

    /* Progress through the game, refined by the clock inside the period. */
    var within = clockFraction(g.status.clock, g.league);
    var frac = Math.min(1, Math.max(0, (period - 1 + (1 - within)) / periods));
    var left = Math.max(0.04, 1 - frac);

    var scale = g.league === 'nba' || g.league === 'cbb' ? 9 : g.league === 'nfl' || g.league === 'cfb' ? 7 : g.league === 'nhl' ? 1.6 : g.league === 'mlb' ? 2.6 : 1.2;
    /* Home edge, in the same units as the margin. */
    var edge = g.league === 'nhl' ? 0.28 : g.league === 'mlb' ? 0.22 : g.league === 'nba' || g.league === 'cbb' ? 1.6
      : g.league === 'nfl' || g.league === 'cfb' ? 1.3 : 0.15;

    var z = (margin + edge) / (scale * Math.sqrt(left) + 0.001);
    var p = 1 / (1 + Math.exp(-z));
    return Math.round(p * 1000) / 10;
  }

  /* v138: suspended-market guardrail and live freshness helpers. A live market
     is treated as locked when the feed flags it, a sentinel price appears
     (for example -9900), or a main-line price is missing for the live market. */
  function priceSuspended(price) {
    if (price == null || price === '') return false;
    var n = Number(price);
    if (!isFinite(n)) return true;
    return n === 0 || Math.abs(n) > 1500;
  }
  function pricesOk(price) {
    if (price == null || price === '') return false;
    var n = Number(price);
    if (!isFinite(n) || n === 0) return false;
    return Math.abs(n) <= 1500;
  }
  function selectionSuspended(sel) {
    if (!sel) return false;
    if (sel.suspended || sel.locked || sel.isSuspended || sel.available === false) return true;
    var ms = String(sel.marketStatus || sel.status || '').toUpperCase();
    if (ms && ms !== 'OPEN' && ms !== 'LIVE') return true;
    return priceSuspended(sel.odds != null ? sel.odds : sel.price);
  }
  function eventSuspended(ev) {
    if (!ev) return false;
    if (ev.suspended || ev.locked) return true;
    var o = ev.odds || {};
    if (o.suspended || o.locked) return true;
    var ms = String(o.marketStatus || ev.marketStatus || '').toUpperCase();
    if (ms && ms !== 'OPEN' && ms !== 'LIVE') return true;
    return false;
  }
  function marketLocked(ev, market, odds) {
    if (!ev) return false;
    if (eventSuspended(ev)) return true;
    var o = odds || ev.odds || {};
    if (o.suspended || o.locked) return true;
    var ms = String(o.marketStatus || '').toUpperCase();
    if (ms && ms !== 'OPEN' && ms !== 'LIVE') return true;
    if (!ev.status || ev.status.state !== 'live') return false;
    var m = String(market || '').toLowerCase();
    if (m === 'ml' || m === 'moneyline') return !pricesOk(o.awayML) || !pricesOk(o.homeML);
    if (m === 'spread') return !pricesOk(o.awaySpread) || !pricesOk(o.homeSpread) || !pricesOk(o.awaySpreadOdds) || !pricesOk(o.homeSpreadOdds);
    if (m === 'total') return !pricesOk(o.total) || !pricesOk(o.overOdds) || !pricesOk(o.underOdds);
    return false;
  }

  return {
    API: API,
    store: store,
    on: on,
    emit: emit,
    refreshBoard: refreshBoard,
    startPolling: startPolling,
    stopPolling: stopPolling,
    setLive: setLive,
    loadGame: loadGame,
    refreshGame: refreshGame,
    watchGame: watchGame,
    unwatchGame: unwatchGame,
    loadNews: loadNews,
    loadStandings: loadStandings,
    loadTeam: loadTeam,
    loadMatchup: loadMatchup,
    loadPlayer: loadPlayer,
    loadEntity: loadEntity,
    trackDkOdds: trackDkOdds,
    trackMainOdds: trackMainOdds,
    lineMoveFor: lineMoveFor,
    pruneLineMoves: pruneLineMoves,
    lineMoveMs: LINE_MOVE_MS,
    findEvent: findEvent,
    eventsFor: eventsFor,
    liveCountFor: liveCountFor,
    winProbSeries: winProbSeries,
    estimatedWinProb: estimatedWinProb,
    american: american,
    spreadText: spreadText,
    clockLabel: clockLabel,
    relative: relative,
    priceSuspended: priceSuspended,
    pricesOk: pricesOk,
    selectionSuspended: selectionSuspended,
    eventSuspended: eventSuspended,
    marketLocked: marketLocked,
    LEAGUE_IDS: LEAGUE_IDS,
    TEAM_COLORS: TEAM_COLORS,
    teamColorsFor: teamColorsFor,
    clampTeamColor: dkClampTeamColor
  };
})();
