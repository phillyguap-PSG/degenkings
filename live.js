/* DEGENKINGS — live data client.
   Talks to the local /api endpoints, which proxy the public ESPN feeds.
   Everything here is plain ES5-style JS so it runs in the preview webview. */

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
    postSlip: function (payload) { return post('/api/slips', payload); },
    tailSlip: function (id) { return post('/api/slips/tail', { id: id }); }
  };

  /* `timeout` must be longer than the server's own budget for that route, or
     the client gives up first and a slow day looks like an empty one. A picked
     date gets the server 15s per league plus 4s for the odds fill, so the
     board call is given 30s. */
  function get(url, timeout) {
    var limit = timeout || 14000;
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, limit);
    return fetch(url, { signal: ctl ? ctl.signal : undefined, headers: { accept: 'application/json' } })
      .then(function (r) {
        if (!r.ok) return r.json().catch(function () { return {}; }).then(function (b) {
          throw new Error((b && b.error) || ('HTTP ' + r.status));
        });
        return r.json();
      })
      .then(function (data) { clearTimeout(timer); return data; })
      .catch(function (err) { clearTimeout(timer); throw err; });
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
    findEvent: findEvent,
    eventsFor: eventsFor,
    liveCountFor: liveCountFor,
    winProbSeries: winProbSeries,
    estimatedWinProb: estimatedWinProb,
    american: american,
    spreadText: spreadText,
    clockLabel: clockLabel,
    relative: relative,
    LEAGUE_IDS: LEAGUE_IDS
  };
})();
