'use strict';
/*
 * DEGENKINGS — live data server.
 * Proxies ESPN's public sports feeds (no API key required), normalizes them into
 * a compact shape for the app, and caches everything so the UI can poll hard
 * without hammering the upstream.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PORT = Number(process.env.PORT || 8080);
const HOST = '0.0.0.0';
const ROOT = __dirname;

const LEAGUES = [
  { id: 'nba', sport: 'basketball', slug: 'nba', name: 'NBA', label: 'NBA Basketball', color: '#ffc53d', icon: 'NBA' },
  { id: 'nfl', sport: 'football', slug: 'nfl', name: 'NFL', label: 'NFL Football', color: '#22e1ff', icon: 'NFL' },
  { id: 'cfb', sport: 'football', slug: 'college-football', name: 'CFB', label: 'College Football', color: '#8b6bff', icon: 'CFB' },
  { id: 'nhl', sport: 'hockey', slug: 'nhl', name: 'NHL', label: 'NHL Hockey', color: '#ff3d9a', icon: 'NHL' },
  { id: 'cbb', sport: 'basketball', slug: 'mens-college-basketball', name: 'CBB', label: 'College Hoops', color: '#25e07d', icon: 'CBB' },
  { id: 'mlb', sport: 'baseball', slug: 'mlb', name: 'MLB', label: 'MLB Baseball', color: '#4da3ff', icon: 'MLB' },
  { id: 'soccer', sport: 'soccer', slug: 'eng.1', name: 'Soccer', label: 'Premier League', color: '#7cf2a0', icon: 'SOC' },
  { id: 'ufc', sport: 'mma', slug: 'ufc', name: 'UFC', label: 'UFC / MMA', color: '#ff4d63', icon: 'UFC' }
];

const BY_ID = {};
LEAGUES.forEach(function (l) { BY_ID[l.id] = l; });
const BY_SLUG = {};
LEAGUES.forEach(function (l) { BY_SLUG[l.slug] = l; });

/* ------------------------------------------------------------------ helpers */

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function num(v) {
  if (v == null) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const m = String(v).replace(/[^0-9.+-]/g, '');
  if (m === '' || m === '-' || m === '+') return null;
  const n = Number(m);
  return isFinite(n) ? n : null;
}
function color(c) {
  if (!c) return '#22e1ff';
  return c.charAt(0) === '#' ? c : '#' + c;
}
function clampSeries(arr, max) {
  if (!arr || arr.length <= max) return arr || [];
  const out = [];
  const step = arr.length / max;
  for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
  out.push(arr[arr.length - 1]);
  return out;
}
function yyyymmdd(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return y + m + day;
}

const cache = new Map();

/* The container has a fixed memory budget and every entry here holds a full
   upstream payload (some are large game logs). Without a ceiling the map grows
   for ever and the process gets OOM-killed, which the platform shows as the
   site being unavailable. Oldest entries are dropped first. */
const CACHE_MAX = 220;

function pruneCache() {
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next();
    if (oldest.done) return;
    cache.delete(oldest.value);
  }
}

function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && hit.data && Date.now() - hit.at < ttl) return Promise.resolve(hit.data);
  if (hit && hit.pending) return hit.pending;
  const entry = { at: hit ? hit.at : 0, data: hit ? hit.data : null, pending: null };
  entry.pending = (async function () {
    try {
      const data = await fn();
      entry.at = Date.now();
      entry.data = data;
      return data;
    } catch (err) {
      if (entry.data) return entry.data;
      throw err;
    } finally {
      entry.pending = null;
    }
  })();
  cache.set(key, entry);
  pruneCache();
  return entry.pending;
}

async function fetchJson(url, timeout) {
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      'accept': 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      'referer': 'https://www.espn.com/'
    },
    signal: AbortSignal.timeout(timeout || 9000)
  });
  if (!res.ok) throw new Error('upstream ' + res.status + ' for ' + url);
  const text = await res.text();
  if (text.charAt(0) !== '{' && text.charAt(0) !== '[') throw new Error('upstream returned non-JSON');
  return JSON.parse(text);
}

/* Deep search: ESPN nests win probability and the predictor in different
   places per sport, so find them by shape instead of by path. */
function deepFind(root, test, opts) {
  const skip = new Set((opts && opts.skip) || []);
  const maxNodes = (opts && opts.maxNodes) || 40000;
  const maxDepth = (opts && opts.maxDepth) || 7;
  let seen = 0;
  const queue = [{ v: root, d: 0 }];
  while (queue.length) {
    const item = queue.shift();
    const v = item.v;
    if (!v || typeof v !== 'object') continue;
    if (++seen > maxNodes) break;
    if (test(v)) return v;
    if (item.d >= maxDepth) continue;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length && i < 60; i++) queue.push({ v: v[i], d: item.d + 1 });
    } else {
      for (const k in v) {
        if (skip.has(k)) continue;
        const child = v[k];
        if (child && typeof child === 'object') queue.push({ v: child, d: item.d + 1 });
      }
    }
  }
  return null;
}

/* -------------------------------------------------------------- normalizers */

function teamOf(c) {
  const t = c.team || {};
  const a = c.athlete || {};
  const name = t.shortDisplayName || t.name || a.shortName || a.displayName || t.displayName || '—';
  const full = t.displayName || a.displayName || name;
  return {
    id: String(t.id || a.id || c.id || ''),
    abbr: t.abbreviation || (a.shortName ? a.shortName.replace(/[^A-Za-z.]/g, '').slice(0, 3).toUpperCase() : String(name).slice(0, 3).toUpperCase()),
    name: name,
    full: full,
    /* ESPN puts team marks in a `logos` array on the scoreboard and a single
       `logo` on some other endpoints, so check both or half the board renders
       a monogram instead of the real crest. */
    logo: t.logo || (t.logos && t.logos[0] && t.logos[0].href) || (a.headshot && a.headshot.href) || null,
    color: color(t.color),
    score: num(c.score),
    winner: !!c.winner,
    linescores: (c.linescores || []).map(function (l) { return num(l.displayValue != null ? l.displayValue : l.value); }),
    record: recordOf(c)
  };
}

function recordOf(c) {
  const rs = c.records || [];
  for (let i = 0; i < rs.length; i++) {
    if (rs[i].type === 'total' || rs[i].name === 'overall') return rs[i].summary;
  }
  if (rs.length) return rs[0].summary;
  return '';
}

function normOddsCore(item, preferCurrent) {
  if (!item) return null;
  const away = item.awayTeamOdds || {};
  const home = item.homeTeamOdds || {};
  const cur = item.current || {};
  const open = item.open || {};

  function american(node) {
    if (!node) return null;
    if (node.alternateDisplayValue != null) return num(node.alternateDisplayValue);
    if (node.american != null) return num(node.american);
    if (typeof node === 'number') return node;
    return null;
  }
  function spreadOf(side) {
    const s = side && side.current && side.current.pointSpread;
    return american(s);
  }
  function openSpreadOf(side) {
    const s = side && side.open && side.open.pointSpread;
    return american(s);
  }
  function mlOf(side) {
    if (!side) return null;
    if (side.moneyLine != null) return num(side.moneyLine);
    return american(side.current && side.current.moneyLine);
  }
  function openMlOf(side) {
    return american(side && side.open && side.open.moneyLine);
  }

  const awaySpread = spreadOf(away);
  const homeSpread = spreadOf(home);

  /* item.overUnder / item.spread are the numbers the feed publishes for the
     *listed* line, which for an in-play game can still be the pre-game figure.
     The `current` block is the one that moves with the game, so a live game
     (preferCurrent) reads from there first and only falls back to the listed
     value. */
  const listedTotal = num(item.overUnder);
  const currentTotal = american(cur.total);
  const total = preferCurrent
    ? (currentTotal != null ? currentTotal : listedTotal)
    : (listedTotal != null ? listedTotal : currentTotal);

  const listedOver = num(item.overOdds);
  const listedUnder = num(item.underOdds);
  const currentOver = american(cur.over);
  const currentUnder = american(cur.under);
  const overOdds = preferCurrent
    ? (currentOver != null ? currentOver : listedOver)
    : (listedOver != null ? listedOver : currentOver);
  const underOdds = preferCurrent
    ? (currentUnder != null ? currentUnder : listedUnder)
    : (listedUnder != null ? listedUnder : currentUnder);

  const absSpread = preferCurrent && awaySpread != null
    ? Math.abs(awaySpread)
    : (num(item.spread) != null ? Math.abs(num(item.spread))
      : (awaySpread != null ? Math.abs(awaySpread) : null));

  return {
    provider: (item.provider && item.provider.name) || 'ESPN',
    providerId: (item.provider && item.provider.id) || '',
    details: item.details || null,
    spread: absSpread,
    awaySpread: awaySpread,
    homeSpread: homeSpread,
    total: total,
    overOdds: overOdds,
    underOdds: underOdds,
    awayML: mlOf(away),
    homeML: mlOf(home),
    awaySpreadOdds: num(away.spreadOdds),
    homeSpreadOdds: num(home.spreadOdds),
    open: {
      awaySpread: openSpreadOf(away),
      homeSpread: openSpreadOf(home),
      total: american(open.total),
      awayML: openMlOf(away),
      homeML: openMlOf(home)
    },
    live: !!item.live,
    moneylineWinner: !!item.moneylineWinner,
    spreadWinner: !!item.spreadWinner
  };
}

function normOdds(o) {
  if (!o) return null;
  const ps = o.pointSpread || {};
  const ml = o.moneyline || {};
  const tot = o.total || {};
  const pick = function (obj, side, field) {
    if (!obj || !obj[side] || !obj[side][field]) return null;
    return obj[side][field];
  };
  const openSpread = num(pick(ps, 'away', 'open') && pick(ps, 'away', 'open').line);
  const openTotal = num(pick(tot, 'over', 'open') && pick(tot, 'over', 'open').line);

  const awayML = num(o.awayTeamOdds && o.awayTeamOdds.moneyLine) != null
    ? num(o.awayTeamOdds.moneyLine)
    : num(pick(ml, 'away', 'close') && pick(ml, 'away', 'close').odds);
  const homeML = num(o.homeTeamOdds && o.homeTeamOdds.moneyLine) != null
    ? num(o.homeTeamOdds.moneyLine)
    : num(pick(ml, 'home', 'close') && pick(ml, 'home', 'close').odds);

  let awayFav = null;
  if (o.awayTeamOdds && typeof o.awayTeamOdds.favorite === 'boolean') awayFav = o.awayTeamOdds.favorite;
  if (awayFav == null && awayML != null && homeML != null) awayFav = awayML < homeML;

  const absSpread = num(o.spread) != null ? Math.abs(num(o.spread)) : null;
  let awaySpread = null;
  let homeSpread = null;
  if (absSpread != null && awayFav != null) {
    awaySpread = awayFav ? -absSpread : absSpread;
    homeSpread = awayFav ? absSpread : -absSpread;
  }

  return {
    provider: (o.provider && o.provider.name) || 'ESPN',
    providerId: (o.provider && o.provider.id) || '',
    details: o.details || null,
    spread: absSpread,
    awaySpread: awaySpread,
    homeSpread: homeSpread,
    total: num(o.overUnder) != null ? num(o.overUnder) : num(pick(tot, 'over', 'close') && pick(tot, 'over', 'close').line),
    overOdds: num(o.overOdds),
    underOdds: num(o.underOdds),
    awayML: awayML,
    homeML: homeML,
    awaySpreadOdds: num(o.awayTeamOdds && o.awayTeamOdds.spreadOdds),
    homeSpreadOdds: num(o.homeTeamOdds && o.homeTeamOdds.spreadOdds),
    open: {
      awaySpread: openSpread,
      homeSpread: openSpread != null ? -openSpread : null,
      total: openTotal,
      awayML: num(pick(ml, 'away', 'open') && pick(ml, 'away', 'open').odds),
      homeML: num(pick(ml, 'home', 'open') && pick(ml, 'home', 'open').odds)
    },
    live: !!o.live,
    moneylineWinner: !!o.moneylineWinner,
    spreadWinner: !!o.spreadWinner
  };
}

/* Per-event odds feed: small, one entry per book, with open/current lines. */
function coreOddsUrl(lg, id) {
  return 'https://sports.core.api.espn.com/v2/sports/' + lg.sport + '/leagues/' + lg.slug +
    '/events/' + encodeURIComponent(id) + '/competitions/' + encodeURIComponent(id) + '/odds?lang=en&region=us';
}

function oddsFor(lg, id, opts) {
  const preferCurrent = !!(opts && opts.live);
  const key = 'odds:' + lg.id + ':' + id + (preferCurrent ? ':live' : '');
  /* A live line has to move, so it is cached far more briefly than a
     pre-game one — below the client's 5s game poll. */
  const ttl = preferCurrent ? 4000 : 30000;
  return cached(key, ttl, async function () {
    const data = await fetchJson(coreOddsUrl(lg, id), 8000);
    const items = (data.items || []).map(function (it) {
      return normOddsCore(it, preferCurrent);
    }).filter(Boolean);
    items.sort(function (a, b) {
      return (Number(a.providerId) || 999) - (Number(b.providerId) || 999);
    });
    return items;
  });
}

/* The pickcenter block in the game summary is the pre-game market and does not
   move once the game starts, so it cannot be the "now" line for a live game.
   When a game is in play the core odds feed is the source of truth: it carries
   current spread and total alongside the opening number. */
function liveOdds(lg, id, status, pick) {
  const isLive = status && status.state === 'live';
  return oddsFor(lg, id, { live: isLive }).then(function (core) {
    if (!isLive) return (pick && pick.length) ? pick : core;
    if (!core.length) return pick || [];

    /* Keep the opening line even if this book omits it: the oldest number we
       have is better than a blank. */
    const opening = (pick && pick.length) ? pick[0] : null;
    return core.map(function (o) {
      if (!o.open || o.open.awaySpread == null) {
        if (opening && opening.open) o.open = opening.open;
      }
      return o;
    });
  }).catch(function () {
    return pick || [];
  });
}

/* How far through the game we are, 0..1, from the period and the clock.
   Used by the live-line model so a number moves with the game rather than
   only when a period ends. */
function gameProgress(status, league) {
  const period = num(status && status.period) || 1;
  const periods = league === 'nba' || league === 'cbb' ? 4
    : league === 'nfl' || league === 'cfb' ? 4
      : league === 'nhl' ? 3 : league === 'mlb' ? 9 : 2;

  let left = null;
  const c = status && status.clock;
  if (typeof c === 'number' && isFinite(c)) {
    left = c;
  } else if (typeof c === 'string') {
    const m = c.match(/^(\d+):(\d{1,2})$/);
    if (m) left = Number(m[1]) * 60 + Number(m[2]);
  }
  const len = league === 'nba' ? 720 : league === 'cbb' ? 1200 : league === 'nhl' ? 1200
    : league === 'nfl' || league === 'cfb' ? 900 : league === 'mlb' ? 2700 : 2700;
  const within = left == null ? 0 : Math.max(0, Math.min(1, left / len));
  return Math.min(1, Math.max(0, (period - 1 + (1 - within)) / periods));
}

/* A live spread and total that actually move with the game.
 *
 * ESPN's core odds `current` block is the number the market settled on at the
 * close; it does not tick while the game is in play, so showing it as "now"
 * meant a live card repeated the closing line for the whole game.
 *
 *   live total  = the pace the game is ACTUALLY being played at, extrapolated
 *                 to a full game and blended with the pre-game total (the
 *                 observed pace earns more weight as the sample grows).
 *                 Using the pre-game pace alone ignored the scoreboard, so a
 *                 shootout and a slog produced the same number.
 *
 *   live spread = the current margin plus the pre-game expectation for the
 *                 part of the game still to be played. Scaling the lead up
 *                 instead (the previous model) inflated it — up 10 at halftime
 *                 showed as -12.5 — which is exactly what made a live line look
 *                 wrong beside a correct closing one.
 *
 *   live moneyline = the live spread converted back to a price.
 *
 * Everything is rounded to the half point a book would hang, and the app
 * labels it as a model line so it is never passed off as a book quote. */
function liveLineFor(status, away, home, totals, league) {
  if (!status || status.state !== 'live') return null;
  const aScore = num(away && away.score);
  const hScore = num(home && home.score);
  if (aScore == null || hScore == null) return null;

  const frac = gameProgress(status, league);
  const rem = Math.max(0.02, 1 - frac);
  const margin = hScore - aScore;
  const scored = aScore + hScore;

  /* ---- spread -------------------------------------------------------
     The live spread is the current margin plus what the pre-game line
     expected from the part of the game still to be played. Multiplying the
     lead up instead inflated it, which is what made a live line look wrong
     next to a correct closing one. */
  const preHomeSpread = num(totals && totals.preHomeSpread);
  const preHomeMargin = preHomeSpread != null ? -preHomeSpread : 0;
  const projectedMargin = margin + preHomeMargin * rem;
  let homeSpread = -Math.round(projectedMargin * 2) / 2;

  /* The live number can never disagree with the scoreboard about who is
     ahead: with little time left the spread has to sit on the real margin,
     and a trailing team is never favoured. */
  if (rem < 0.2) {
    const nearFinal = -Math.round(margin * 2) / 2;
    if (margin > 0) homeSpread = Math.min(homeSpread, nearFinal);
    else if (margin < 0) homeSpread = Math.max(homeSpread, nearFinal);
  }
  if (margin > 0 && homeSpread > 0) homeSpread = -0.5;
  if (margin < 0 && homeSpread < 0) homeSpread = 0.5;

  /* ---- total --------------------------------------------------------
     The old model returned the book's `current` total unchanged whenever it
     had no opening number, and that number does not tick during play — so a
     live card repeated the closing total for the whole game. A live total is
     always derived from the pace the game is actually being played at. */
  const openTotal = num(totals && totals.open);
  const curTotal = num(totals && totals.current);
  const fallbackTotal = league === 'nba' || league === 'cbb' ? 225
    : league === 'nfl' || league === 'cfb' ? 45
      : league === 'nhl' ? 6 : league === 'mlb' ? 8.5 : 2.5;

  /* The pre-game number is the pace baseline; the current one is only used
     when there is no pre-game number at all. */
  const baseline = openTotal != null ? openTotal
    : (curTotal != null ? curTotal : fallbackTotal);

  /* Extrapolate the pace the game is actually being played at. */
  const paceTotal = frac > 0.03 ? scored / frac : baseline;
  /* Damp a wild early pace: 4-0 after a minute must not imply a 400-point
     game. The band widens as the sample grows, because a genuine shootout
     should be allowed to show up. */
  const hi = 1.55 + Math.min(0.45, frac * 0.9);
  const lo = 1 - Math.min(0.45, frac * 0.9);
  const paceClamped = Math.max(baseline * lo, Math.min(baseline * hi, paceTotal));

  /* Weight on the observed pace. It starts with real weight rather than zero:
     with the old ramp the live total was almost entirely the pre-game number
     for the first quarter, so the card showed the closing line and looked
     frozen — "the same as the final line pre tip". It now leans on the actual
     pace as soon as the game is a few minutes old. */
  const w = Math.min(0.92, 0.35 + frac * 1.3);
  let liveTotal = paceClamped * w + baseline * (1 - w);

  /* A live total can never be below what has already been scored. */
  if (liveTotal < scored + 0.5) liveTotal = scored + 0.5;
  liveTotal = Math.round(liveTotal * 2) / 2;

  /* ---- moneyline ----------------------------------------------------
     The projected margin is turned into a probability the same way the win
     probability model does it, scaled by how much game is left, so a
     10-point lead in the first quarter is not priced like a 10-point lead
     with two minutes on the clock. */
  const spreadScale = league === 'nba' || league === 'cbb' ? 9
    : league === 'nfl' || league === 'cfb' ? 7
      : league === 'nhl' ? 1.6 : league === 'mlb' ? 2.6 : 1.2;
  const z = projectedMargin / (spreadScale * Math.sqrt(rem) + 0.35);
  const homeProb = Math.max(0.02, Math.min(0.98, 1 / (1 + Math.exp(-z))));
  const toPrice = function (p) {
    if (!isFinite(p) || p <= 0.01 || p >= 0.99) return null;
    return p >= 0.5 ? Math.round(-100 * p / (1 - p)) : Math.round(100 * (1 - p) / p);
  };

  return {
    awaySpread: homeSpread === 0 ? 0 : -homeSpread,
    homeSpread: homeSpread,
    total: liveTotal,
    awayML: toPrice(1 - homeProb),
    homeML: toPrice(homeProb),
    scored: scored,
    progress: Math.round(frac * 100),
    /* Where the pace baseline came from, so the app can be honest about it. */
    baseline: baseline,
    baselineFrom: openTotal != null ? 'opening' : (curTotal != null ? 'closing' : 'default'),
    period: status.period || 0,
    clock: status.clock || ''
  };
}

/* Run promises with a ceiling so a busy board does not open 40 sockets. */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i], i);
      } catch (e) {
        out[i] = null;
      }
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

/* Resolve with `fallback` if `promise` has not settled in time; the slow work
   keeps running and lands in the cache for the next request. */
function withDeadline(promise, ms, fallback) {
  let timer;
  const guard = new Promise(function (resolve) {
    timer = setTimeout(function () { resolve(fallback); }, ms);
  });
  return Promise.race([promise, guard]).finally(function () { clearTimeout(timer); });
}

function statusOf(comp, ev) {
  const st = (comp && comp.status) || (ev && ev.status) || {};
  const type = st.type || {};
  const state = type.state === 'in' ? 'live' : type.state === 'post' ? 'final' : 'up';
  return {
    state: state,
    detail: type.detail || type.shortDetail || '',
    short: type.shortDetail || type.detail || '',
    period: st.period || 0,
    clock: st.displayClock || '',
    completed: !!type.completed,
    start: (ev && ev.date) || (comp && comp.date) || null
  };
}

function normEvent(ev, leagueId) {
  const comp = (ev.competitions || [])[0] || {};
  const competitors = comp.competitors || [];
  const home = competitors.filter(function (c) { return c.homeAway === 'home'; })[0] || competitors[0] || {};
  const away = competitors.filter(function (c) { return c.homeAway === 'away'; })[0] || competitors[1] || {};
  const status = statusOf(comp, ev);
  const broadcast = (comp.broadcasts && comp.broadcasts[0] && (comp.broadcasts[0].names || []).join(', ')) || comp.broadcast || '';
  const leaders = [];
  [['away', away], ['home', home]].forEach(function (pair) {
    const side = pair[0];
    ((pair[1].leaders) || []).forEach(function (cat) {
      const top = (cat.leaders || [])[0];
      if (!top) return;
      const hs = top.athlete && top.athlete.headshot;
      leaders.push({
        side: side,
        cat: cat.abbreviation || cat.name,
        name: (top.athlete && (top.athlete.shortName || top.athlete.displayName)) || '',
        athleteId: String((top.athlete && top.athlete.id) || ''),
        jersey: String((top.athlete && top.athlete.jersey) || ''),
        pos: (top.athlete && top.athlete.position && top.athlete.position.abbreviation) || '',
        headshot: hs ? (typeof hs === 'string' ? hs : hs.href) : null,
        value: top.displayValue || ''
      });
    });
  });
  const oddsList = (comp.odds || []).map(normOdds).filter(Boolean);
  return {
    id: String(ev.id),
    league: leagueId,
    date: ev.date || comp.date || null,
    name: ev.name || (away.full + ' @ ' + home.full),
    shortName: ev.shortName || (away.abbr + ' @ ' + home.abbr),
    venue: (comp.venue && comp.venue.fullName) || '',
    city: (comp.venue && comp.venue.address && comp.venue.address.city) || '',
    broadcast: broadcast,
    note: (comp.notes && comp.notes[0] && comp.notes[0].headline) || '',
    status: status,
    away: teamOf(away),
    home: teamOf(home),
    odds: oddsList[0] || null,
    oddsAll: oddsList.slice(0, 4),
    leaders: leaders.slice(0, 6)
  };
}

function normBoxTeams(data) {
  const box = data.boxscore || {};
  return (box.teams || []).map(function (t) {
    const team = t.team || {};
    return {
      id: String(team.id || ''),
      abbr: team.abbreviation || '',
      name: team.shortDisplayName || team.name || '',
      full: team.displayName || '',
      logo: team.logo || (team.logos && team.logos[0] && team.logos[0].href) || null,
      color: color(team.color),
      stats: (t.statistics || []).map(function (s) {
        return { name: s.name, label: s.label || s.abbreviation || s.name, abbr: s.abbreviation || '', value: s.displayValue };
      })
    };
  });
}

function normBoxPlayers(data) {
  const box = data.boxscore || {};
  return (box.players || []).map(function (p) {
    const team = p.team || {};
    return {
      team: {
        id: String(team.id || ''),
        abbr: team.abbreviation || '',
        name: team.shortDisplayName || team.name || '',
        logo: team.logo || (team.logos && team.logos[0] && team.logos[0].href) || null,
        color: color(team.color)
      },
      groups: (p.statistics || []).map(function (g) {
        return {
          name: g.name || g.type || 'stats',
          label: g.displayName || g.name || 'Stats',
          labels: g.labels || [],
          descriptions: (g.descriptions || []).slice(0, 30),
          athletes: (g.athletes || []).map(function (a) {
            const ath = a.athlete || {};
            return {
              id: String(ath.id || ''),
              name: ath.displayName || ath.fullName || '',
              short: ath.shortName || '',
              headshot: (ath.headshot && ath.headshot.href) || ath.headshot || null,
              pos: (ath.position && ath.position.abbreviation) || '',
              jersey: ath.jersey || '',
              starter: !!a.starter,
              dnp: !!a.didNotPlay,
              note: a.reason || '',
              stats: a.stats || [],
              summary: a.summary || ''
            };
          })
        };
      })
    };
  });
}

function normInjuries(data) {
  const out = [];
  (data.injuries || []).forEach(function (grp) {
    const team = grp.team || {};
    (grp.injuries || []).forEach(function (inj) {
      const ath = inj.athlete || {};
      const details = inj.details || {};
      out.push({
        teamId: String(team.id || ''),
        teamAbbr: team.abbreviation || '',
        team: team.shortDisplayName || team.displayName || '',
        id: String(ath.id || ''),
        name: ath.displayName || ath.fullName || '',
        short: ath.shortName || '',
        headshot: (ath.headshot && ath.headshot.href) || ath.headshot || null,
        pos: (ath.position && ath.position.abbreviation) || '',
        status: inj.status || (inj.type && inj.type.description) || 'Listed',
        fantasy: (details.fantasyStatus && details.fantasyStatus.description) || '',
        body: details.type || '',
        location: details.location || '',
        side: details.side || '',
        detail: details.detail || '',
        returnDate: details.returnDate || '',
        date: inj.date || ''
      });
    });
  });
  return out;
}

function normWinProb(data) {
  const arr = deepFind(data, function (v) {
    return Array.isArray(v) && v.length > 0 && v[0] && typeof v[0] === 'object' && 'homeWinPercentage' in v[0];
  }, { skip: ['news', 'articles', 'links', 'videos', 'images', 'logos', 'headshot', 'glossary', 'descriptions', 'seasonseries', 'againstTheSpread', 'pickcenter', 'injuries', 'boxscore', 'header', 'plays', 'commentary', 'drives', 'leaders', 'broadcasts', 'venue'] });
  if (!arr) return [];
  const series = arr.map(function (p) {
    const h = typeof p.homeWinPercentage === 'number' ? p.homeWinPercentage : num(p.homeWinPercentage);
    const tie = typeof p.tiePercentage === 'number' ? p.tiePercentage : num(p.tiePercentage) || 0;
    const secs = num(p.secondsLeft);
    return { h: h == null ? null : Math.round(h * 1000) / 10, t: tie ? Math.round(tie * 1000) / 10 : 0, s: secs };
  }).filter(function (p) { return p.h != null; });
  return clampSeries(series, 140);
}

function normPredictor(data) {
  const p = deepFind(data, function (v) {
    return v && !Array.isArray(v) && v.homeTeam && v.awayTeam &&
      (v.homeTeam.gameProjection != null || v.awayTeam.gameProjection != null);
  }, { skip: ['news', 'articles', 'links', 'videos', 'images', 'logos', 'headshot', 'glossary', 'descriptions', 'seasonseries', 'againstTheSpread', 'pickcenter', 'injuries', 'boxscore', 'header', 'plays', 'commentary', 'drives', 'leaders', 'broadcasts', 'venue'] });
  if (!p) return null;
  return {
    home: num(p.homeTeam.gameProjection),
    away: num(p.awayTeam.gameProjection)
  };
}

function normAts(data) {
  const rows = data.againstTheSpread || [];
  return rows.map(function (r) {
    const team = r.team || {};
    return {
      teamId: String(team.id || ''),
      abbr: team.abbreviation || '',
      records: (r.records || []).map(function (rec) {
        return {
          name: rec.name || '',
          type: rec.type || '',
          summary: rec.summary || ''
        };
      })
    };
  });
}

function normSeries(data) {
  const s = data.seasonseries || [];
  return s.map(function (x) {
    return { title: x.title || '', summary: x.summary || x.shortSummary || '' };
  }).filter(function (x) { return x.summary; });
}

function normNewsArticles(payload) {
  const arts = (payload && (payload.articles || (payload.news && payload.news.articles))) || [];
  return arts.slice(0, 24).map(function (a) {
    const web = a.links && a.links.web;
    const img = (a.images && a.images[0] && a.images[0].url) || null;
    const cats = (a.categories || []).filter(function (c) { return c.type === 'team' || c.type === 'league'; });
    return {
      id: String(a.id || ''),
      headline: a.headline || a.title || '',
      description: a.description || '',
      published: a.published || a.lastModified || '',
      image: img,
      url: (web && web.href) || (a.links && a.links.mobile && a.links.mobile.href) || null,
      tag: (cats[0] && cats[0].description) || '',
      type: a.type || ''
    };
  }).filter(function (a) { return a.headline; });
}

function normPickcenter(data) {
  const pc = data.pickcenter || [];
  return pc.map(normOdds).filter(Boolean);
}

/* -------------------------------------------------------------- upstream io */

function scoreboardUrl(lg, date) {
  let u = 'https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/scoreboard';
  if (date) u += '?dates=' + date;
  return u;
}

async function leagueBoard(lg, day) {
  const key = 'board:' + lg.id + (day ? ':' + day : '');
  /* The app polls the rolling board every few seconds, so its cache has to
     expire inside that window or the clock, the score and the live line all
     freeze between polls and the line looks like it has stopped moving.
     A requested day is a fixed slate, but it is still held only briefly: the
     user can flip back to it, and a stale copy made the day look wrong. */
  return cached(key, day ? 15000 : 4000, async function () {
    /* A specific day was asked for (the WEEK / DAY stepper): fetch just that
       date and report the week label the feed gives for it. */
    if (day) {
      const payload = await fetchJson(scoreboardUrl(lg, day), 19000);
      const events = (payload.events || []).map(function (e) { return normEvent(e, lg.id); });
      /* An empty day is never cached. One upstream timeout used to be stored
         for the whole TTL, so that day kept coming back empty on every retry
         and a busy Saturday slate looked like it had no games at all. */
      if (!events.length) cache.delete(key);
      return {
        league: lg.id,
        date: day,
        offset: 'picked',
        week: weekOf(payload),
        events: events
      };
    }

    let events = [];
    let probed = null;
    let used = 'today';
    let week = null;
    try {
      const today = await fetchJson(scoreboardUrl(lg));
      events = (today.events || []).map(function (e) { return normEvent(e, lg.id); });
      week = weekOf(today);
    } catch (e) {
      events = [];
    }
    if (!events.length) {
      for (let i = 1; i <= 2 && !events.length; i++) {
        const d = new Date(Date.now() + i * 86400000);
        const ds = yyyymmdd(d);
        try {
          const payload = await fetchJson(scoreboardUrl(lg, ds), 6000);
          const evs = (payload.events || []).map(function (e) { return normEvent(e, lg.id); });
          if (evs.length) { events = evs; probed = ds; used = '+' + i + 'd'; week = weekOf(payload); }
        } catch (e) { /* keep probing */ }
      }
    }
    /* `date` stays null for the rolling board. Returning the probed date here
       made the app treat it as the day being viewed, so it re-requested that
       fixed date on every poll — against a long cache — and the board stopped
       updating and stopped showing today's games at all. */
    /* An empty rolling board is not cached either: today's slate can arrive
       after the first poll, and a stored blank kept the app saying there were
       no games until the cache expired. */
    if (!events.length) cache.delete(key);
    return { league: lg.id, date: null, probed: probed, offset: used, week: week, events: events };
  });
}

/* The scoreboard payload names the week/round for sports that use one
   ("Week 10", "Regular Season Week 11"), and carries a plain date otherwise. */
function weekOf(payload) {
  const w = payload && payload.week;
  if (w) {
    return {
      number: w.number != null ? w.number : null,
      label: w.text || (w.number != null ? 'Week ' + w.number : '')
    };
  }
  const lw = payload && payload.leagues && payload.leagues[0] && payload.leagues[0].calendar;
  if (Array.isArray(lw) && lw.length) {
    const cur = lw.filter(function (c) { return c && (c.week != null || c.label); })[0];
    if (cur) return { number: cur.week != null ? cur.week : null, label: cur.label || ('Week ' + cur.week) };
  }
  return null;
}

/* --------------------------------------------------------------- api routes */

async function apiBoard(query) {
  const wanted = (query.leagues || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  const list = wanted.length ? wanted.map(function (id) { return BY_ID[id]; }).filter(Boolean) : LEAGUES;
  /* The WEEK / DAY stepper passes the date it wants; without one the board is
     today's slate with the usual probe for the next few days. */
  const day = /^\d{8}$/.test(String(query.date || '')) ? String(query.date) : null;
  /* A requested day gets a longer budget than the rolling board: a Saturday
     college slate is a big payload, and cutting it short returned an empty day
     that looked like the games were missing. The client waits 30s for this
     route, so the budget below stays comfortably inside that. */
  const budget = day ? 20000 : 9000;
  const results = await Promise.all(list.map(function (lg) {
    return withDeadline(
      leagueBoard(lg, day).catch(function () {
        return { league: lg.id, date: day, offset: 'error', week: null, events: [] };
      }),
      budget,
      { league: lg.id, date: day, offset: 'slow', week: null, events: [] }
    );
  }));
  const events = [];
  const byLeague = {};
  let week = null;
  results.forEach(function (r) {
    byLeague[r.league] = {
      events: r.events, date: r.date, offset: r.offset,
      week: r.week, count: r.events.length
    };
    if (!week && r.week) week = r.week;
    r.events.forEach(function (e) { events.push(e); });
  });

  /* The scoreboard does not carry lines for every game, so fill the gaps from
     the per-event odds feed. Cached, and capped so a busy board stays quick.
     A picked day is capped harder: a Saturday slate can run to hundreds of
     games, and fetching a line for each one pushed the whole response past the
     point where the app gave up waiting, which is what made a busy Saturday
     look like an empty day. */
  const missing = events.filter(function (e) { return !e.odds; }).slice(0, day ? 8 : 24);
  if (missing.length) {
    const fetched = await withDeadline(
      pool(missing, 6, function (ev) {
        return oddsFor(BY_ID[ev.league], ev.id).then(function (items) {
          return { id: ev.id, items: items };
        });
      }),
      4000,
      []
    );
    const map = {};
    (fetched || []).forEach(function (f) {
      if (f && f.items && f.items.length) map[f.id] = f.items;
    });
    events.forEach(function (e) {
      if (!e.odds && map[e.id]) {
        e.odds = map[e.id][0];
        e.oddsAll = map[e.id].slice(0, 5);
      }
    });
  }

  /* A game already in play carries the pre-game line from the scoreboard, and
     that number does not move. Re-read the live line for those games so the
     card's "now" spread and total are the ones being bet right now. Every live
     game is refreshed, not a sample of them: a card that quietly kept the
     closing number was indistinguishable from a broken one. */
  const liveGames = events.filter(function (e) {
    return e.status && e.status.state === 'live';
  });
  if (liveGames.length) {
    const fresh = await withDeadline(
      pool(liveGames, 8, function (ev) {
        return oddsFor(BY_ID[ev.league], ev.id, { live: true }).then(function (items) {
          return { id: ev.id, items: items };
        });
      }),
      7000,
      []
    );
    (fresh || []).forEach(function (f) {
      if (!f || !f.items || !f.items.length) return;
      events.forEach(function (e) {
        if (e.id !== f.id) return;
        e.odds = f.items[0];
        e.oddsAll = f.items.slice(0, 5);
      });
    });
  }

  /* Every live card needs a "now" line that moves with the game. Attach the
     derived live line to the odds object the card reads. The pre-game total is
     the pace baseline; the current one is only a fallback. */
  events.forEach(function (e) {
    if (!e.status || e.status.state !== 'live') return;
    const o = e.odds || {};
    const ll = liveLineFor(e.status, e.away, e.home, {
      open: (o.open && o.open.total != null) ? o.open.total : null,
      current: o.total != null ? o.total : null,
      preHomeSpread: (o.open && o.open.homeSpread != null) ? o.open.homeSpread : o.homeSpread
    }, e.league);
    if (!ll) return;
    /* Even a game with no book line gets a live line, so the card is never
       blank during play. */
    if (e.odds) e.odds.liveLine = ll;
    else e.odds = { provider: 'Live model', open: {}, liveLine: ll };
    (e.oddsAll || []).forEach(function (x) { x.liveLine = ll; });
  });

  const rank = { live: 0, up: 1, final: 2 };
  events.sort(function (a, b) {
    if (rank[a.status.state] !== rank[b.status.state]) return rank[a.status.state] - rank[b.status.state];
    return new Date(a.date || 0) - new Date(b.date || 0);
  });
  return {
    updatedAt: Date.now(),
    leagues: LEAGUES,
    date: day,
    week: week,
    byLeague: byLeague,
    events: events,
    counts: {
      live: events.filter(function (e) { return e.status.state === 'live'; }).length,
      up: events.filter(function (e) { return e.status.state === 'up'; }).length,
      final: events.filter(function (e) { return e.status.state === 'final'; }).length,
      total: events.length,
      withOdds: events.filter(function (e) { return !!e.odds; }).length
    }
  };
}

async function apiOdds(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const ids = String(query.ids || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 20);
  if (!ids.length) return { league: lg.id, odds: {} };
  const out = {};
  const res = await pool(ids, 6, function (id) {
    return oddsFor(lg, id).then(function (items) { return { id: id, items: items }; });
  });
  res.forEach(function (r) { if (r && r.items && r.items.length) out[r.id] = r.items; });
  return { league: lg.id, odds: out };
}

async function apiGame(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const id = String(query.id || '');
  if (!id) throw httpError(400, 'missing id');
  const key = 'game:' + lg.id + ':' + id;
  /* Below the client's 5s live poll, so an open game always gets a fresh
     score, clock and live line rather than a cached one. */
  return cached(key, 4000, async function () {
    const url = 'https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/summary?event=' + encodeURIComponent(id);
    const data = await fetchJson(url, 11000);
    const comp = (data.header && data.header.competitions && data.header.competitions[0]) || {};
    const competitors = comp.competitors || [];
    const homeC = competitors.filter(function (c) { return c.homeAway === 'home'; })[0] || competitors[0] || {};
    const awayC = competitors.filter(function (c) { return c.homeAway === 'away'; })[0] || competitors[1] || {};
    const status = statusOf(comp, { date: comp.date });
    const wp = normWinProb(data);
    const predictor = normPredictor(data);
    const pick = await liveOdds(lg, id, status, normPickcenter(data));
    const awayTeam = teamOf(awayC);
    const homeTeam = teamOf(homeC);

    /* For a game in play, attach the derived live line to every book entry so
       the card can show a number that moves instead of the closing one. The
       pre-game total is the pace baseline; the current one is a fallback. */
    const liveLine = liveLineFor(status, awayTeam, homeTeam, {
      open: (pick.length && pick[0] && pick[0].open) ? pick[0].open.total : null,
      current: (pick.length && pick[0]) ? pick[0].total : null,
      preHomeSpread: (pick.length && pick[0])
        ? ((pick[0].open && pick[0].open.homeSpread != null) ? pick[0].open.homeSpread : pick[0].homeSpread)
        : null
    }, lg.id);
    if (liveLine) {
      pick.forEach(function (o) { o.liveLine = liveLine; });
    }

    return {
      id: id,
      league: lg.id,
      fetchedAt: Date.now(),
      status: status,
      venue: (comp.venue && comp.venue.fullName) || '',
      city: (comp.venue && comp.venue.address && comp.venue.address.city) || '',
      broadcast: (comp.broadcasts && comp.broadcasts[0] && (comp.broadcasts[0].names || []).join(', ')) || '',
      away: awayTeam,
      home: homeTeam,
      winProb: wp,
      predictor: predictor,
      odds: pick.length ? pick[0]
        : (liveLine ? { provider: 'Live model', open: {}, liveLine: liveLine } : null),
      oddsAll: pick,
      boxTeams: normBoxTeams(data),
      boxPlayers: normBoxPlayers(data),
      injuries: normInjuries(data),
      ats: normAts(data),
      series: normSeries(data),
      news: normNewsArticles(data.news || {}),
      headline: (data.header && data.header.league && data.header.league.name) || lg.label
    };
  });
}

/* -------------------------------------------------------------- team detail */

function teamGameFrom(ev, teamId) {
  const comp = (ev.competitions || [])[0] || {};
  const competitors = comp.competitors || [];
  const mine = competitors.filter(function (c) { return String(c.id) === String(teamId); })[0] || {};
  const other = competitors.filter(function (c) { return String(c.id) !== String(teamId); })[0] || {};
  const st = (comp.status || {}).type || {};
  const state = st.state === 'in' ? 'live' : st.state === 'post' ? 'final' : 'up';
  return {
    id: String(ev.id),
    date: ev.date || comp.date || null,
    name: ev.name || '',
    shortName: ev.shortName || '',
    venue: (comp.venue && comp.venue.fullName) || '',
    state: state,
    detail: st.shortDetail || st.detail || '',
    home: mine.homeAway === 'home',
    mineScore: num(mine.score && mine.score.displayValue != null ? mine.score.displayValue : mine.score),
    oppScore: num(other.score && other.score.displayValue != null ? other.score.displayValue : other.score),
    won: mine.winner === true,
    opp: {
      id: String(other.id || ''),
      abbr: (other.team && other.team.abbreviation) || '',
      name: (other.team && (other.team.shortDisplayName || other.team.name)) || '',
      logo: (other.team && (other.team.logo || (other.team.logos && other.team.logos[0] && other.team.logos[0].href))) || null,
      color: color(other.team && other.team.color)
    }
  };
}

/* Average a set of box-score team lines into one displayable stat line. */
function averageStats(lines) {
  const acc = {};
  const order = [];
  lines.forEach(function (stats) {
    (stats || []).forEach(function (s) {
      if (!s || !s.name) return;
      const shown = s.displayValue != null ? String(s.displayValue) : '';
      if (/^\d+-\d+$/.test(shown) && s.value == null) return; /* makes-attempted pair */
      const raw = s.value != null ? s.value : s.displayValue;
      const v = num(raw);
      if (v == null) return;
      if (!acc[s.name]) {
        acc[s.name] = { name: s.name, label: s.label || s.abbreviation || s.name, abbr: s.abbreviation || '', sum: 0, n: 0, pct: /pct|percent|%/i.test(s.name + ' ' + (s.label || '')) };
        order.push(s.name);
      }
      acc[s.name].sum += v;
      acc[s.name].n += 1;
    });
  });
  return order.map(function (name) {
    const a = acc[name];
    const avg = a.n ? a.sum / a.n : null;
    let display;
    if (avg == null) display = '—';
    else if (a.pct) display = (avg <= 1 ? avg * 100 : avg).toFixed(1);
    else if (Math.abs(avg) >= 100) display = String(Math.round(avg));
    else display = (Math.round(avg * 10) / 10).toFixed(1);
    return { name: a.name, label: a.label, abbr: a.abbr, value: display, pct: a.pct };
  });
}

async function apiTeam(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const id = String(query.id || '');
  if (!id) throw httpError(400, 'missing id');
  const light = query.light === '1';
  const key = 'team:' + (light ? 'l:' : '') + lg.id + ':' + id;
  return cached(key, 240000, async function () {
    const base = 'https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/teams/' + encodeURIComponent(id);
    const out = {
      id: id,
      league: lg.id,
      team: null,
      record: '',
      standing: '',
      games: [],
      last5: [],
      last10: [],
      upcoming: [],
      roster: [],
      stats5: [],
      stats10: [],
      news: [],
      form5: { w: 0, l: 0 },
      form10: { w: 0, l: 0 },
      season: ''
    };

    /* 1. schedule — record, form and the game-by-game list */
    try {
      const sch = await fetchJson(base + '/schedule', 12000);
      const t = sch.team || {};
      out.team = {
        id: String(t.id || id),
        abbr: t.abbreviation || '',
        name: t.name || '',
        full: t.displayName || '',
        location: t.location || '',
        color: color(t.color),
        logo: t.logo || (t.logos && t.logos[0] && t.logos[0].href) || null
      };
      out.record = t.recordSummary || '';
      out.standing = t.standingSummary || '';
      out.season = (sch.season && sch.season.displayName) || '';
      const all = (sch.events || []).map(function (ev) { return teamGameFrom(ev, id); });
      out.games = all;
      const done = all.filter(function (g) { return g.state === 'final'; })
        .sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
      const up = all.filter(function (g) { return g.state !== 'final'; })
        .sort(function (a, b) { return new Date(a.date) - new Date(b.date); });
      out.last10 = done.slice(0, 10);
      out.last5 = done.slice(0, 5);
      out.upcoming = up.slice(0, 5);
      out.form5 = { w: out.last5.filter(function (g) { return g.won; }).length, l: out.last5.filter(function (g) { return !g.won; }).length };
      out.form10 = { w: out.last10.filter(function (g) { return g.won; }).length, l: out.last10.filter(function (g) { return !g.won; }).length };
      out.wins = done.filter(function (g) { return g.won; }).length;
      out.losses = done.filter(function (g) { return !g.won; }).length;
    } catch (e) {
      out.scheduleError = e.message;
    }

    /* 2. roster */
    try {
      const ros = await fetchJson(base + '/roster', 10000);
      out.roster = (ros.athletes || []).map(function (a) {
        const inj = (a.injuries || [])[0] || null;
        return {
          id: String(a.id || ''),
          name: a.displayName || a.fullName || '',
          short: a.shortName || '',
          jersey: a.jersey || '',
          pos: (a.position && a.position.abbreviation) || '',
          headshot: (a.headshot && a.headshot.href) || null,
          age: a.age || null,
          height: a.displayHeight || '',
          weight: a.displayWeight || '',
          exp: (a.experience && a.experience.years) || 0,
          college: (a.college && a.college.name) || '',
          injury: inj ? (inj.status || '') : ''
        };
      }).filter(function (p) { return p.id && p.name; });
    } catch (e) {
      out.rosterError = e.message;
    }

    /* A light request only needs the schedule (records, form, game list). */
    if (light) return out;

    /* 3. team stat lines for the last 5 and last 10 games, averaged from the
          box scores of those games (the schedule feed has no team totals). */
    const ids = out.last10.map(function (g) { return g.id; }).slice(0, 10);
    if (ids.length) {
      const lines = await withDeadline(
        pool(ids, 4, function (gid) {
          const url = 'https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/summary?event=' + encodeURIComponent(gid);
          return cached('teamline:' + lg.id + ':' + gid + ':' + id, 240000, async function () {
            const data = await fetchJson(url, 10000);
            const teams = (data.boxscore && data.boxscore.teams) || [];
            const mine = teams.filter(function (t) { return String(t.team && t.team.id) === String(id); })[0];
            if (!mine) return null;
            return { id: gid, stats: (mine.statistics || []).map(function (s) {
              return { name: s.name, label: s.label || s.abbreviation || s.name, abbreviation: s.abbreviation || '', value: s.value != null ? s.value : s.displayValue };
            }) };
          });
        }),
        13000,
        []
      );
      const got = (lines || []).filter(Boolean);
      out.stats10 = averageStats(got.map(function (l) { return l.stats; }));
      out.stats5 = averageStats(got.slice(0, 5).map(function (l) { return l.stats; }));
      out.sample10 = got.length;
    }

    /* 4. headlines for this team, falling back to the league wire */
    try {
      const nw = await fetchJson('https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/news?limit=12&team=' + encodeURIComponent(id), 9000);
      out.news = normNewsArticles(nw);
    } catch (e) {
      out.news = [];
    }
    if (!out.news.length) {
      try {
        const nw2 = await fetchJson('https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/news?limit=12', 9000);
        out.news = normNewsArticles(nw2);
      } catch (e) { /* leave empty */ }
    }

    return out;
  });
}

async function apiNews(query) {
  const lg = BY_ID[query.league] || LEAGUES[0];
  const key = 'news:' + lg.id;
  return cached(key, 120000, async function () {
    const url = 'https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/news?limit=24';
    const data = await fetchJson(url);
    return { league: lg.id, articles: normNewsArticles(data) };
  });
}

async function apiStandings(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const key = 'standings:' + lg.id;
  return cached(key, 300000, async function () {
    const url = 'https://site.api.espn.com/apis/v2/sports/' + lg.sport + '/' + lg.slug + '/standings?region=us&lang=en&contentorigin=espn';
    const data = await fetchJson(url, 12000);
    const groups = [];
    function pushGroup(name, entries) {
      if (!entries || !entries.length) return;
      groups.push({
        name: name || 'Standings',
        rows: entries.map(function (en) {
          const team = en.team || {};
          const stats = {};
          const order = [];
          (en.stats || []).forEach(function (s) {
            if (!s || !s.name) return;
            stats[s.name] = s.displayValue != null ? s.displayValue : s.value;
            order.push({ key: s.name, label: s.abbreviation || s.name, value: s.displayValue != null ? s.displayValue : s.value });
          });
          return {
            team: {
              id: String(team.id || ''),
              abbr: team.abbreviation || '',
              name: team.shortDisplayName || team.name || '',
              full: team.displayName || '',
              logo: team.logo || (team.logos && team.logos[0] && team.logos[0].href) || null,
              color: color(team.color)
            },
            stats: stats,
            order: order.slice(0, 12)
          };
        })
      });
    }
    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (node.standings && Array.isArray(node.standings.entries) && node.standings.entries.length) {
        pushGroup(node.name || node.abbreviation, node.standings.entries);
      }
      (node.children || []).forEach(walk);
    }
    walk(data);
    return { league: lg.id, groups: groups.slice(0, 8) };
  });
}

async function apiSearch(query) {
  const q = String(query.q || '').trim();
  if (!q) return { query: q, players: [], teams: [] };
  const lg = BY_ID[query.league];
  let url = 'https://site.web.api.espn.com/apis/common/v3/search?query=' + encodeURIComponent(q) + '&type=player&limit=12';
  if (lg) url += '&sport=' + encodeURIComponent(lg.sport) + '&league=' + encodeURIComponent(lg.slug);
  const key = 'search:' + (lg ? lg.id : 'all') + ':' + q.toLowerCase();
  return cached(key, 180000, async function () {
    const data = await fetchJson(url);
    const players = (data.items || []).filter(function (it) { return it.type === 'player'; }).map(function (it) {
      const leagueRel = (it.leagueRelationships || [])[0] || {};
      const core = leagueRel.core || {};
      const teamRel = (it.teamRelationships || [])[0] || {};
      const team = teamRel.core || {};
      const slug = core.slug || '';
      const mapped = BY_SLUG[slug];
      return {
        id: String(it.id),
        name: it.displayName || '',
        short: it.shortName || '',
        pos: (it.position && it.position.abbreviation) || '',
        jersey: String(it.jersey || ''),
        headshot: (it.headshot && it.headshot.href) || null,
        team: team.shortDisplayName || team.name || '',
        teamAbbr: team.abbreviation || '',
        teamColor: color(team.color),
        teamLogo: (team.logos && team.logos[0] && team.logos[0].href) || null,
        league: mapped ? mapped.id : (slug || ''),
        leagueName: core.displayName || ''
      };
    }).filter(function (p) { return p.league && BY_ID[p.league]; });
    return { query: q, players: players };
  });
}

async function apiPlayer(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const id = String(query.id || '');
  if (!id) throw httpError(400, 'missing id');
  const key = 'player:' + lg.id + ':' + id;
  return cached(key, 300000, async function () {
    const base = 'https://site.web.api.espn.com/apis/common/v3/sports/' + lg.sport + '/' + lg.slug + '/athletes/' + encodeURIComponent(id);
    const out = { id: id, league: lg.id, labels: [], seasons: [], totals: null, games: null, gameLabels: [], bio: null };

    /* 1. Season averages / splits */
    try {
      const data = await fetchJson(base + '/stats', 10000);
      const cats = data.categories || [];
      const avgCat = cats.filter(function (c) { return c.name === 'averages'; })[0] || cats[0] || null;
      const totCat = cats.filter(function (c) { return c.name === 'totals'; })[0] || null;
      out.labels = (avgCat && avgCat.labels) || [];
      out.seasons = avgCat ? (avgCat.statistics || []).map(function (s) {
        return {
          year: s.season && s.season.year,
          season: (s.season && s.season.displayName) || '',
          teamSlug: s.teamSlug || '',
          teamId: s.teamId || '',
          position: s.position || '',
          stats: s.stats || []
        };
      }) : [];
      out.totals = totCat ? { labels: totCat.labels || [], stats: totCat.totals || [] } : null;
    } catch (e) {
      out.statsError = e.message;
    }

    /* 2. Recent game log.
       ESPN has moved the rows from a top-level `categories` array to
       `seasonTypes[].categories[].events[]`, with the column labels at the top
       level. Both shapes are handled here, so the player page, the game-log
       tabs and the props engine keep working whichever one the feed returns. */
    try {
      const log = await fetchJson(base + '/gamelog', 9000);
      const evs = log.events || {};

      const pickCategory = function (cats) {
        const list = cats || [];
        const reg = list.filter(function (c) {
          return /regular/i.test(String(c.name || c.displayName || ''));
        })[0];
        const withEvents = list.filter(function (c) { return c && c.events && c.events.length; })[0];
        return reg && reg.events && reg.events.length ? reg : (withEvents || null);
      };

      let cat = null;
      let labels = [];

      const top = pickCategory(log.categories);
      if (top) {
        cat = top;
        labels = top.labels || log.labels || [];
      } else if (Array.isArray(log.seasonTypes) && log.seasonTypes.length) {
        for (let i = log.seasonTypes.length - 1; i >= 0 && !cat; i--) {
          const st = log.seasonTypes[i] || {};
          const found = pickCategory(st.categories);
          if (found) {
            cat = found;
            labels = found.labels || log.labels || st.labels || [];
          }
        }
      }

      if (cat && cat.events && cat.events.length) {
        out.gameLabels = labels;
        out.games = cat.events.slice(-10).reverse().map(function (e) {
          const meta = evs[e.eventId] || evs[String(e.eventId)] || {};
          const opp = meta.opponent || {};
          return {
            eventId: e.eventId,
            date: meta.gameDate || '',
            opponent: opp.abbreviation || opp.displayName || '',
            result: meta.gameResult || '',
            score: meta.score || '',
            stats: e.stats || []
          };
        }).filter(function (g) { return g.stats && g.stats.length; });
        if (!out.games.length) out.games = null;
      }
    } catch (e) {
      out.logError = e.message;
    }

    if (!out.seasons.length && !(out.games && out.games.length)) {
      throw new Error('no stats published for this athlete');
    }
    return out;
  });
}

/* --------------------------------------------------------- league leaders
 * ESPN's byathlete endpoint sorts the whole league by one stat and returns,
 * for each athlete, the sorted stat first in its category's values array with
 * the athlete's league rank alongside. That gives a real season leaderboard
 * for any stat without a bespoke endpoint per sport.
 *
 * The sort keys differ per sport and ESPN does not publish them, so a stat is
 * requested by concept and each concept carries candidate keys; the first one
 * that answers with data wins. A wrong guess therefore costs a retry, never a
 * broken screen.
 */

const STAT_CONCEPTS = {
  points: ['offensive.avgPoints', 'general.avgPoints', 'offensive.totalPoints'],
  rebounds: ['offensive.avgRebounds', 'general.avgRebounds', 'offensive.totalRebounds'],
  assists: ['offensive.avgAssists', 'general.avgAssists', 'offensive.totalAssists'],
  steals: ['defensive.avgSteals', 'general.avgSteals', 'offensive.avgSteals'],
  blocks: ['defensive.avgBlocks', 'general.avgBlocks', 'offensive.avgBlocks'],
  threes: ['offensive.avgThreePointFieldGoalsMade', 'general.avgThreePointFieldGoalsMade'],
  fieldGoalPct: ['offensive.fieldGoalPct', 'general.fieldGoalPct'],
  minutes: ['general.avgMinutes', 'offensive.avgMinutes'],
  passYards: ['offensive.avgPassingYards', 'general.avgPassingYards'],
  passTD: ['offensive.avgPassingTouchdowns', 'general.avgPassingTouchdowns'],
  rushYards: ['offensive.avgRushingYards', 'general.avgRushingYards'],
  receptions: ['offensive.avgReceptions', 'general.avgReceptions'],
  recYards: ['offensive.avgReceivingYards', 'general.avgReceivingYards'],
  tackles: ['defensive.avgTackles', 'general.avgTackles'],
  sacks: ['defensive.avgSacks', 'general.avgSacks'],
  goals: ['offensive.avgGoals', 'general.avgGoals'],
  shots: ['offensive.avgShotsOnGoal', 'general.avgShotsOnGoal'],
  saves: ['defensive.avgSaves', 'general.avgSaves'],
  battingAvg: ['offensive.avgAverage', 'general.avgAverage'],
  homeRuns: ['offensive.avgHomeRuns', 'general.avgHomeRuns'],
  rbi: ['offensive.avgRBIs', 'general.avgRBIs'],
  era: ['defensive.avgEarnedRunAverage', 'general.avgEarnedRunAverage'],
  strikeouts: ['defensive.avgStrikeouts', 'general.avgStrikeouts']
};

async function fetchLeadersBySort(lg, sortKey, limit) {
  const url = 'https://site.web.api.espn.com/apis/common/v3/sports/' + lg.sport + '/' + lg.slug +
    '/statistics/byathlete?region=us&lang=en&contentorigin=espn&isqualified=true&page=1&limit=' +
    encodeURIComponent(limit) + '&sort=' + encodeURIComponent(sortKey + ':desc');
  const data = await fetchJson(url, 10000);
  const group = String(sortKey).split('.')[0];
  const athletes = data.athletes || [];
  const out = [];

  athletes.forEach(function (row) {
    const a = row.athlete || {};
    const cats = row.categories || [];
    /* The sorted category carries the stat at index 0 with its league rank. */
    let cat = cats.filter(function (c) { return c.name === group; })[0];
    if (!cat) {
      cat = cats.filter(function (c) {
        return c && Array.isArray(c.values) && c.values.length && c.values[0] != null;
      })[0];
    }
    if (!cat || !Array.isArray(cat.values) || cat.values[0] == null) return;

    const team = (a.teams && a.teams[0]) || {};
    const teamName = a.teamShortName || team.abbreviation || '';
    const rankRaw = (cat.ranks && cat.ranks[0]) || '';
    out.push({
      id: String(a.id || ''),
      name: a.displayName || '',
      shortName: a.shortName || a.displayName || '',
      headshot: (a.headshot && (a.headshot.href || a.headshot)) || null,
      team: teamName,
      teamFull: team.displayName || a.teamName || teamName,
      teamId: String(a.teamId || team.id || ''),
      teamLogo: (team.logos && team.logos[0] && team.logos[0].href) || null,
      pos: (a.position && a.position.abbreviation) || '',
      jersey: String(a.jersey || ''),
      value: Math.round(cat.values[0] * 100) / 100,
      rank: rankRaw === '-' ? null : Number(rankRaw) || null
    });
  });

  return out;
}

async function apiLeaders(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const concept = String(query.stat || 'points');
  const limit = Math.min(50, Math.max(5, Number(query.limit) || 25));
  const candidates = STAT_CONCEPTS[concept] || STAT_CONCEPTS.points;

  const key = 'leaders:' + lg.id + ':' + concept + ':' + limit;
  return cached(key, 120000, async function () {
    let lastError = null;
    for (let i = 0; i < candidates.length; i++) {
      try {
        const rows = await fetchLeadersBySort(lg, candidates[i], limit);
        if (rows.length) {
          return { league: lg.id, stat: concept, sort: candidates[i], players: rows };
        }
      } catch (e) {
        lastError = e;
      }
    }
    if (lastError) throw lastError;
    return { league: lg.id, stat: concept, sort: candidates[0], players: [] };
  });
}

function httpError(code, message) {
  const e = new Error(message);
  e.status = code;
  return e;
}

/* ------------------------------------------------------------- static files */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};

function send(req, res, status, body, type, cacheFor) {
  const headers = { 'content-type': type || 'application/json; charset=utf-8' };
  headers['cache-control'] = cacheFor || 'no-store';
  let payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const ae = String(req.headers['accept-encoding'] || '');
  if (buf.length > 1024 && /gzip/.test(ae)) {
    zlib.gzip(buf, function (err, zipped) {
      if (err) {
        headers['content-length'] = buf.length;
        res.writeHead(status, headers);
        res.end(buf);
        return;
      }
      headers['content-encoding'] = 'gzip';
      headers['content-length'] = zipped.length;
      res.writeHead(status, headers);
      res.end(zipped);
    });
    return;
  }
  headers['content-length'] = buf.length;
  res.writeHead(status, headers);
  res.end(buf);
}

/* Folders that are development material, never part of the published site:
   reference/ holds the screenshots the app is matched against. */
const PRIVATE_DIRS = ['/reference/'];

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (PRIVATE_DIRS.some(function (d) { return rel.indexOf(d) === 0; })) {
    send(req, res, 404, 'Not found', 'text/plain; charset=utf-8');
    return;
  }
  const file = path.join(ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(ROOT)) { send(req, res, 403, { error: 'forbidden' }); return; }
  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) {
      send(req, res, 404, 'Not found', 'text/plain; charset=utf-8');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const cacheFor = ext === '.html' ? 'no-cache' : 'public, max-age=300';
    res.writeHead(200, { 'content-type': type, 'cache-control': cacheFor, 'content-length': st.size });
    fs.createReadStream(file).pipe(res);
  });
}

/* ------------------------------------------------------------------- router */

const ROUTES = {
  '/api/leagues': async function () { return { leagues: LEAGUES }; },
  '/api/board': apiBoard,
  '/api/game': apiGame,
  '/api/team': apiTeam,
  '/api/odds': apiOdds,
  '/api/news': apiNews,
  '/api/standings': apiStandings,
  '/api/search': apiSearch,
  '/api/player': apiPlayer,
  '/api/leaders': apiLeaders
};

const server = http.createServer(async function (req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch (e) {
    send(req, res, 400, { error: 'bad url' });
    return;
  }
  const pathname = url.pathname;

  if (pathname === '/api/health') {
    send(req, res, 200, { ok: true, uptime: process.uptime(), cache: cache.size });
    return;
  }

  if (ROUTES[pathname]) {
    const query = {};
    url.searchParams.forEach(function (v, k) { query[k] = v; });
    try {
      const data = await ROUTES[pathname](query);
      send(req, res, 200, data);
    } catch (err) {
      const status = err.status || 502;
      send(req, res, status, {
        error: err.message || 'upstream error',
        route: pathname,
        hint: status === 502 ? 'The live feed did not answer. It usually recovers in a few seconds.' : undefined
      });
    }
    return;
  }

  if (pathname.indexOf('/api/') === 0) {
    send(req, res, 404, { error: 'unknown endpoint' });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(req, res, 405, { error: 'method not allowed' });
    return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, function () {
  console.log('DEGENKINGS live server on http://' + HOST + ':' + PORT);
});

process.on('unhandledRejection', function (err) {
  console.error('unhandled rejection', err && err.message);
});

/* A single bad request must never take the whole app down. */
process.on('uncaughtException', function (err) {
  console.error('uncaught exception', err && err.stack ? err.stack : err);
});
