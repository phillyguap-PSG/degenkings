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
const slipsStore = require('./slips');

const PORT = Number(process.env.PORT || 8080);
const HOST = '0.0.0.0';
const ROOT = __dirname;

const LEAGUES = [
  { id: 'nba', sport: 'basketball', slug: 'nba', name: 'NBA', label: 'NBA Basketball', color: '#ffc53d', icon: 'NBA' },
  { id: 'nfl', sport: 'football', slug: 'nfl', name: 'NFL', label: 'NFL Football', color: '#22e1ff', icon: 'NFL', wx: true },
  { id: 'cfb', sport: 'football', slug: 'college-football', name: 'CFB', label: 'College Football', color: '#8b6bff', icon: 'CFB', wx: true },
  { id: 'nhl', sport: 'hockey', slug: 'nhl', name: 'NHL', label: 'NHL Hockey', color: '#ff3d9a', icon: 'NHL' },
  { id: 'cbb', sport: 'basketball', slug: 'mens-college-basketball', name: 'CBB', label: 'College Hoops', color: '#25e07d', icon: 'CBB' },
  { id: 'mlb', sport: 'baseball', slug: 'mlb', name: 'MLB', label: 'MLB Baseball', color: '#4da3ff', icon: 'MLB', wx: true },
  { id: 'soccer', sport: 'soccer', slug: 'eng.1', name: 'Soccer', label: 'Premier League', color: '#7cf2a0', icon: 'SOC', wx: true, openAir: true },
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

function cached(key, ttl, fn, options) {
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
      if (entry.data && !(options && options.noStale)) return entry.data;
      throw err;
    } finally {
      entry.pending = null;
    }
  })();
  cache.set(key, entry);
  pruneCache();
  return entry.pending;
}

async function fetchOnce(url, timeout) {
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

/* ESPN's edge intermittently refuses site.api.espn.com from some hosts (403
   "Access Denied", an HTML error page rather than a sports payload) while the
   identical response is served by its web-API mirror. Every upstream read goes
   through fetchJson, so retrying the mirror here keeps a blocked front door
   from being reported to users as "no games" on every league at once. Normal
   answers such as a 400 or 404 are left alone; the mirror would repeat them. */
const ESPN_MIRROR_HOST = 'site.web.api.espn.com';

function edgeRefused(err) {
  const msg = String((err && err.message) || '');
  if (/upstream (403|429|451|5\d\d)\b/.test(msg)) return true;
  if (msg.indexOf('upstream returned non-JSON') >= 0) return true;
  return !!(err && (err.name === 'TimeoutError' || err.name === 'AbortError'));
}

async function fetchJson(url, timeout) {
  try {
    return await fetchOnce(url, timeout);
  } catch (err) {
    const mirror = String(url).split('//site.api.espn.com/').join('//' + ESPN_MIRROR_HOST + '/');
    if (mirror === url || !edgeRefused(err)) throw err;
    console.log('[fetch] front door refused (' + String((err && err.message) || err) + '), retrying mirror');
    return await fetchOnce(mirror, timeout);
  }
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

/* A finished game's closing line turned into a grade: did each side cover, and
   did the total go over or under. It is derived from the same odds object the
   card prints, so the number shown and the result can never disagree.
   Half-point lines cannot push; whole-number lines can, which is why the cover
   flags are three-state (true = covered, false = missed, null = push). */
function lineResult(odds, away, home) {
  if (!odds || !away || !home) return null;
  const aScore = num(away.score);
  const hScore = num(home.score);
  if (aScore == null || hScore == null) return null;

  const margin = hScore - aScore;
  const total = aScore + hScore;
  const homeLine = num(odds.homeSpread) != null ? num(odds.homeSpread)
    : (num(odds.awaySpread) != null ? -num(odds.awaySpread) : null);
  const awayLine = num(odds.awaySpread) != null ? num(odds.awaySpread)
    : (homeLine != null ? -homeLine : null);
  const totalLine = num(odds.total);

  const out = {
    awayScore: aScore,
    homeScore: hScore,
    margin: margin,
    total: total,
    awayLine: awayLine,
    homeLine: homeLine,
    totalLine: totalLine,
    ats: null,
    ou: null
  };

  if (homeLine != null) {
    const homeAdj = Math.round((margin + homeLine) * 10) / 10;
    out.ats = {
      awayCover: homeAdj < 0 ? true : homeAdj > 0 ? false : null,
      homeCover: homeAdj > 0 ? true : homeAdj < 0 ? false : null,
      awayMargin: Math.round(-homeAdj * 10) / 10,
      homeMargin: homeAdj
    };
  }

  if (totalLine != null) {
    const diff = Math.round((total - totalLine) * 10) / 10;
    out.ou = {
      result: diff > 0 ? 'over' : diff < 0 ? 'under' : 'push',
      diff: Math.abs(diff)
    };
  }

  return out;
}

/* Per-event odds feed: small, one entry per book, with open/current lines. */
function coreOddsUrl(lg, id) {
  return 'https://sports.core.api.espn.com/v2/sports/' + lg.sport + '/leagues/' + lg.slug +
    '/events/' + encodeURIComponent(id) + '/competitions/' + encodeURIComponent(id) + '/odds?lang=en&region=us';
}

function oddsFor(lg, id, opts) {
  const preferCurrent = !!(opts && opts.live);
  const load = async function () {
    const data = await fetchJson(coreOddsUrl(lg, id), 8000);
    const items = (data.items || []).map(function (it) {
      return normOddsCore(it, preferCurrent);
    }).filter(Boolean);
    items.sort(function (a, b) {
      return (Number(a.providerId) || 999) - (Number(b.providerId) || 999);
    });
    return items;
  };
  /* A full season of closing lines runs to dozens of entries; those have
     their own cache, so they bypass the shared payload cache instead of
     pushing the board's day payloads out of it. */
  if (opts && opts.raw) return load();
  const key = 'odds:' + lg.id + ':' + id + (preferCurrent ? ':live' : '');
  /* A live line has to move, so it is cached far more briefly than a
     pre-game one — below the client's 5s game poll. */
  const ttl = preferCurrent ? 4000 : 30000;
  return cached(key, ttl, load);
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
  const delayed = /postpon|cancel|suspend|delay/i.test([type.name, type.description, type.detail].join(' '));
  const state = type.completed === true ? 'final' : type.state === 'in' ? 'live' : type.state === 'pre' && !delayed ? 'up' : 'other';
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

/* -------------------------------------------------------- weather and roof */

/* Football and baseball are played under a roof and under the sky, so a card
   that says nothing leaves the reader unable to tell whether wind, rain or cold
   are part of the game. Basketball, college hoops, UFC and the NHL never ask:
   those venues are all sealed. Premier League grounds are open-air even though
   ESPN omits the roof flag for soccer, so that league's flag is filled in. */
const WX_TTL = 20 * 60 * 1000;

/* ESPN passes AccuWeather condition ids through, and sends a word in
   displayValue for most readings; the word is preferred where present. */
const WX_CODES = {
  1: 'Sunny', 2: 'Mostly sunny', 3: 'Partly cloudy', 4: 'Partly cloudy', 5: 'Hazy sun',
  6: 'Mostly cloudy', 7: 'Cloudy', 8: 'Overcast', 11: 'Fog',
  12: 'Showers', 13: 'Mostly cloudy', 14: 'Partly cloudy', 15: 'Thunderstorms',
  16: 'Scattered storms', 17: 'Scattered storms', 18: 'Rain', 19: 'Flurries',
  20: 'Mostly cloudy', 21: 'Partly sunny', 22: 'Snow', 23: 'Windy', 24: 'Windy',
  25: 'Sleet', 26: 'Freezing rain', 29: 'Rain and snow', 30: 'Cold', 31: 'Clear',
  32: 'Clear', 33: 'Clear', 34: 'Clear', 35: 'Partly cloudy', 36: 'Partly cloudy',
  37: 'Hazy', 38: 'Hazy', 39: 'Showers', 40: 'Rain', 41: 'Showers', 42: 'Rain',
  43: 'Snow', 44: 'Snow'
};

function normWeather(w) {
  if (!w) return null;
  const temp = num(w.temperature);
  if (temp == null) return null;
  /* displayValue holds the sky when ESPN knows it and the bare temperature when
     it only has a reading, so conditionId is the fallback. */
  const shown = String(w.displayValue || '');
  const raw = /[a-z]/i.test(shown) ? shown : String(w.conditionId || '');
  const condition = /[a-z]/i.test(raw)
    ? raw.replace(/^[a-z]/, function (c) { return c.toUpperCase(); })
    : (WX_CODES[num(raw)] || '');
  return {
    temp: Math.round(temp),
    condition: condition,
    precip: num(w.precipitation),
    wind: num(w.windSpeed),
    gust: num(w.gust),
    forecast: /forecast/i.test(String(w.type || '')),
    updated: w.lastUpdated || null
  };
}

/* true = fixed or closed roof, false = open air, null = the feed did not say. */
function indoorFor(lg, comp) {
  if (!lg || !lg.wx) return null;
  const venue = (comp && comp.venue) || {};
  if (typeof venue.indoor === 'boolean') return venue.indoor;
  return lg.openAir ? false : null;
}

/* The scoreboard says whether a venue has a roof but never carries a reading.
   ESPN's per-event core feed does: a light (~13 KB) payload forecasting the
   game-hour conditions, so only a game actually played outdoors pays for a
   call. The result is wrapped so a game with no reading is cached as well
   instead of being asked for again on every poll. */
function weatherFor(lg, id) {
  return cached('wx:' + lg.id + ':' + id, WX_TTL, async function () {
    const url = 'https://sports.core.api.espn.com/v2/sports/' + lg.sport + '/leagues/' + lg.slug +
      '/events/' + encodeURIComponent(id);
    const data = await fetchJson(url, 6000);
    return { weather: normWeather(data && data.weather) };
  }, { noStale: true }).catch(function () { return { weather: null }; });
}

/* A game sheet opened from a past schedule has no board card to borrow the roof
   flag from, and the summary's venue omits it, so the venue record is read
   once per game and kept for hours. */
function roofFor(lg, id) {
  return cached('roof:' + lg.id + ':' + id, 6 * 60 * 60 * 1000, async function () {
    const base = 'https://sports.core.api.espn.com/v2/sports/' + lg.sport + '/leagues/' + lg.slug +
      '/events/' + encodeURIComponent(id);
    const event = await fetchJson(base, 6000);
    const ref = event && event.venues && event.venues[0] && event.venues[0].$ref;
    if (!ref) return { indoor: null };
    const venue = await fetchJson(String(ref).replace(/^http:/, 'https:'), 6000);
    return { indoor: typeof venue.indoor === 'boolean' ? venue.indoor : null };
  }, { noStale: true }).catch(function () { return { indoor: null }; });
}

function normEvent(ev, leagueId) {
  const comp = (ev.competitions || [])[0] || {};
  const league = BY_ID[leagueId];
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
    venueId: String((comp.venue && comp.venue.id) || ''),
    indoor: indoorFor(league, comp),
    weather: league && league.wx ? normWeather(comp.weather) : null,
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

function easternDate() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const value = {};
  parts.forEach(function (part) { value[part.type] = part.value; });
  return value.year + value.month + value.day;
}

async function leagueBoard(lg, day, today, timezone) {
  const target = day || today || easternDate();
  const key = 'board:day:' + lg.id + ':' + target + ':' + timezone + (day ? ':picked' : ':today');
  return cached(key, day ? 15000 : 4000, async function () {
    /* ESPN's date parameter uses its own schedule day. Adjacent days are
       needed when the viewer's local date differs from ESPN's schedule date. */
    const start = new Date(Date.UTC(Number(target.slice(0, 4)), Number(target.slice(4, 6)) - 1, Number(target.slice(6, 8))));
    const dates = [-1, 0, 1].map(function (n) { return yyyymmdd(new Date(start.getTime() + n * 86400000)); });
    /* Only the selected day's own request is essential. The neighbours exist to
       catch games that start on this date in the viewer's time zone, so a failed
       neighbour must not blank a league that does have games: that turned one
       flaky upstream call into "no games on this day" for the whole board. */
    const payloads = await Promise.all(dates.map(function (date, i) {
      return fetchJson(scoreboardUrl(lg, date), day ? 19000 : 8000).catch(function (err) {
        if (i === 1) throw err;
        return null;
      });
    }));
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const seen = new Set();
    const events = [];
    payloads.forEach(function (payload) {
      ((payload && payload.events) || []).forEach(function (event) {
        const when = new Date(event.date || ((event.competitions || [])[0] || {}).date);
        if (!isFinite(when.getTime())) return;
        const parts = {};
        formatter.formatToParts(when).forEach(function (part) { parts[part.type] = part.value; });
        if (parts.year + parts.month + parts.day !== target || seen.has(String(event.id))) return;
        seen.add(String(event.id));
        events.push(normEvent(event, lg.id));
      });
    });
    return { league: lg.id, date: day || null, offset: day ? 'picked' : 'today', week: weekOf(payloads[1]), events: events };
  }, { noStale: true });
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
  /* The selected date is a calendar day in the viewer's time zone. */
  const day = /^\d{8}$/.test(String(query.date || '')) ? String(query.date) : null;
  const today = /^\d{8}$/.test(String(query.today || '')) ? String(query.today) : null;
  const timezone = String(query.timezone || 'America/New_York');
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); }
  catch (e) { throw httpError(400, 'invalid time zone'); }
  /* A requested day gets a longer budget than the rolling board: a Saturday
     college slate is a big payload, and cutting it short returned an empty day
     that looked like the games were missing. The client waits 30s for this
     route, so the budget below stays comfortably inside that. */
  const budget = day ? 20000 : 9000;
  const results = await Promise.all(list.map(function (lg) {
    return withDeadline(
      leagueBoard(lg, day, today, timezone).catch(function (err) {
        /* A silent empty day is what made a failed feed look like a cancelled
           slate, so the log names the league and the day that did not answer. */
        console.warn('[board] ' + lg.id + ' ' + (day || 'today') + ' failed: ' + ((err && err.message) || err));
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
  /* Finals come first: their closing line is what the ATS and over/under grade
     needs, so a busy slate must never starve them behind unstarted games in
     another league. The cap stays generous but finite, and anything the
     deadline misses lands in the odds cache for the next refresh. */
  const prio = { final: 0, live: 1 };
  const missing = events.filter(function (e) { return !e.odds; })
    .sort(function (a, b) {
      const ra = prio[a.status.state] == null ? 2 : prio[a.status.state];
      const rb = prio[b.status.state] == null ? 2 : prio[b.status.state];
      return ra - rb;
    })
    .slice(0, day ? 64 : 40);
  if (missing.length) {
    const fetched = await withDeadline(
      pool(missing, 6, function (ev) {
        return oddsFor(BY_ID[ev.league], ev.id).then(function (items) {
          return { id: ev.id, items: items };
        });
      }),
      day ? 7000 : 4000,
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

  /* A finished game's closing line is graded once here, so the card and the
     game sheet read the same cover and over/under result. */
  events.forEach(function (e) {
    if (e.status && e.status.state === 'final') {
      e.lineResult = lineResult(e.odds, e.away, e.home);
    }
  });

  /* Conditions for games played outside. The short budget is deliberate: a
     reading that misses lands in the weather cache and shows up on the next
     poll, so the whole board is never held up waiting for a forecast. Finals
     are skipped because the feed keeps no reading for them and the result is
     already in. */
  const wxWanted = events.filter(function (e) {
    const lg = BY_ID[e.league];
    /* Only the leagues where the sky is part of the game: a sealed venue's
       reading would be a chip on a basketball card nobody can use, and asking
       for it spends a request per game on every mixed board. */
    return !!(lg && lg.wx) && e.indoor !== true && !e.weather && e.status && e.status.state !== 'final';
    /* A full Saturday slate runs past fifty games, so the cap sits above that:
       the cap is a bound on the work, not a guess at the slate size. */
  }).slice(0, day ? 60 : 24);
  if (wxWanted.length) {
    const wxAt = Date.now();
    const wx = await withDeadline(
      pool(wxWanted, 6, function (ev) {
        return weatherFor(BY_ID[ev.league], ev.id).then(function (r) {
          return { id: ev.id, weather: r && r.weather };
        });
      }),
      day ? 5000 : 2500,
      []
    );
    const byId = {};
    (wx || []).forEach(function (r) { if (r && r.weather) byId[r.id] = r.weather; });
    events.forEach(function (e) { if (!e.weather && byId[e.id]) e.weather = byId[e.id]; });
    /* Says what the conditions phase cost on this board, so a slow slate can be
       told apart from a slow upstream feed. */
    console.log('[wx] ' + Object.keys(byId).length + '/' + wxWanted.length +
      ' readings in ' + (Date.now() - wxAt) + 'ms');
  }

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

    /* The sheet wants the conditions at the game itself. The summary keeps the
       kickoff temperature even after the game is over, which the scoreboard
       never does; the core feed fills in when the summary has no reading. */
    let indoor = indoorFor(lg, comp);
    if (indoor == null && lg.wx && !lg.openAir) {
      indoor = (await roofFor(lg, id)).indoor;
    }
    /* The forecast feed carries the wind and the "forecast" flag; the summary's
       reading is the game-time fallback once the forecast is gone (a finished
       game keeps what the weather was, not what it will be). */
    let wx = null;
    if (lg.wx && indoor !== true) wx = (await weatherFor(lg, id)).weather;
    if (lg.wx && !wx && indoor !== true) {
      wx = normWeather(data.gameInfo && data.gameInfo.weather) || normWeather(comp.weather);
    }

    return {
      id: id,
      league: lg.id,
      fetchedAt: Date.now(),
      status: status,
      venue: (comp.venue && comp.venue.fullName) ||
        (data.gameInfo && data.gameInfo.venue && data.gameInfo.venue.fullName) || '',
      city: (comp.venue && comp.venue.address && comp.venue.address.city) ||
        (data.gameInfo && data.gameInfo.venue && data.gameInfo.venue.address && data.gameInfo.venue.address.city) || '',
      indoor: indoor,
      weather: wx,
      broadcast: (comp.broadcasts && comp.broadcasts[0] && (comp.broadcasts[0].names || []).join(', ')) || '',
      away: awayTeam,
      home: homeTeam,
      winProb: wp,
      predictor: predictor,
      odds: pick.length ? pick[0]
        : (liveLine ? { provider: 'Live model', open: {}, liveLine: liveLine } : null),
      oddsAll: pick,
      lineResult: status.state === 'final'
        ? lineResult((pick.length ? pick[0] : null), awayTeam, homeTeam)
        : null,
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

/* The team schedule feed carries no odds, so each completed game's closing
   line is read from the same per-event feed the game card uses, then graded
   with the shared lineResult. The schedule and the card therefore can never
   disagree about the number or the cover. */
/* A closing line never changes once a game is final, and a season page is
   read again on every visit, so graded lines live in their own bounded map
   with no expiry rather than in the short-lived payload cache. */
const lineCache = new Map();
const LINE_CACHE_MAX = 4000;

function pruneLines() {
  while (lineCache.size > LINE_CACHE_MAX) {
    const oldest = lineCache.keys().next();
    if (oldest.done) return;
    lineCache.delete(oldest.value);
  }
}

function closingLine(lg, id) {
  const key = lg.id + ':' + id;
  const hit = lineCache.get(key);
  if (hit) {
    /* Refresh the entry so a long season page does not evict its own games. */
    lineCache.delete(key);
    lineCache.set(key, hit);
    return hit;
  }
  const p = oddsFor(lg, id, { raw: true }).then(function (items) {
    const o = (items && items[0]) || null;
    return o ? {
      provider: o.provider || 'ESPN',
      details: o.details || null,
      awaySpread: o.awaySpread,
      homeSpread: o.homeSpread,
      total: o.total,
      open: o.open || null
    } : null;
  }).catch(function () {
    lineCache.delete(key);
    return null;
  });
  lineCache.set(key, p);
  pruneLines();
  return p;
}

async function attachTeamLines(lg, games) {
  if (!games || !games.length) return;
  const map = {};
  const work = pool(games, 8, function (g) {
    const line = g.state === 'final'
      ? closingLine(lg, g.id)
      : oddsFor(lg, g.id).then(function (items) { return (items && items[0]) || null; });
    return line.then(function (o) { if (o) map[g.id] = o; });
  });
  /* Apply whatever has arrived in time. The rest keeps loading into the
     closing-line cache, so the next read of this team grades the full season
     without another round of upstream requests. */
  await withDeadline(work, 12000, null);

  games.forEach(function (g) {
    const o = map[g.id];
    if (!o) return;
    g.line = {
      provider: o.provider || 'ESPN',
      details: o.details || null,
      awaySpread: o.awaySpread,
      homeSpread: o.homeSpread,
      total: o.total,
      open: o.open || null
    };
    if (g.state !== 'final' || g.mineScore == null || g.oppScore == null) return;

    /* lineResult grades from the home team's point of view, so the two sides
       are rebuilt from this team's score and home/away flag. */
    const awaySide = { score: g.home ? g.oppScore : g.mineScore };
    const homeSide = { score: g.home ? g.mineScore : g.oppScore };
    const r = lineResult(o, awaySide, homeSide);
    if (!r) return;
    g.lineResult = r;
    g.myLine = g.home ? r.homeLine : r.awayLine;
    g.myCover = r.ats ? (g.home ? r.ats.homeCover : r.ats.awayCover) : null;
    g.myMargin = r.ats ? (g.home ? r.ats.homeMargin : r.ats.awayMargin) : null;
    g.ouResult = r.ou ? r.ou.result : null;
    g.ouDiff = r.ou ? r.ou.diff : null;
  });
}

/* ATS and over/under record from every game that has a graded closing line.
   Cover flags are three state, so a whole-number push is counted apart from a
   cover and a miss and kept out of the ATS percentage. */
function atsSummary(games) {
  const s = { games: 0, covers: 0, misses: 0, pushes: 0, overs: 0, unders: 0, ouPushes: 0, atsPct: null };
  (games || []).forEach(function (g) {
    if (!g.lineResult) return;
    s.games += 1;
    if (g.myCover === true) s.covers += 1;
    else if (g.myCover === false) s.misses += 1;
    else if (g.myLine != null) s.pushes += 1;
    if (g.ouResult === 'over') s.overs += 1;
    else if (g.ouResult === 'under') s.unders += 1;
    else if (g.ouResult === 'push') s.ouPushes += 1;
  });
  const decided = s.covers + s.misses;
  s.atsPct = decided ? Math.round((s.covers / decided) * 1000) / 10 : null;
  return s;
}

/* A football box score writes several team stats as two numbers in one value:
   completions and attempts ("18/34"), third downs ("5-15"), sacks and yards
   lost ("1-1"), penalties and yards ("6-45"). Reading only a numeric value
   dropped those lines entirely, which is why passing attempts never reached
   the stat boxes. Both halves of a pair are kept and averaged separately, a
   clock value like "33:20" becomes seconds so it can average, and a number
   that only exists in the display string ("295" total yards) is read from it. */
function statParts(s) {
  const shown = String(s.displayValue != null ? s.displayValue : '').trim();
  const pair = /^(\d+(?:\.\d+)?)\s*[\/-]\s*(\d+(?:\.\d+)?)$/.exec(shown);
  if (pair) return { a: Number(pair[1]), b: Number(pair[2]) };
  const clock = /^(\d+):([0-5]\d)$/.exec(shown);
  if (clock) return { seconds: Number(clock[1]) * 60 + Number(clock[2]) };
  const v = num(s.value != null ? s.value : shown.replace(/,/g, ''));
  if (v != null) return { v: v };
  return null;
}

function oneDecimal(v) {
  return (Math.round(v * 10) / 10).toFixed(1);
}

function clockText(seconds) {
  const t = Math.max(0, Math.round(seconds));
  const m = Math.floor(t / 60);
  const sec = t % 60;
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}

/* Average a set of box-score team lines into one displayable stat line. */
function averageStats(lines) {
  const acc = {};
  const order = [];
  lines.forEach(function (stats) {
    (stats || []).forEach(function (s) {
      if (!s || !s.name) return;
      const parts = statParts(s);
      if (!parts) return;
      if (!acc[s.name]) {
        acc[s.name] = {
          name: s.name,
          label: s.label || s.abbreviation || s.name,
          abbr: s.abbreviation || '',
          sum: 0, sumB: 0, n: 0,
          pair: false, clock: false,
          pct: /pct|percent|%/i.test(s.name + ' ' + (s.label || ''))
        };
        order.push(s.name);
      }
      const a = acc[s.name];
      if (parts.b != null) { a.pair = true; a.sum += parts.a; a.sumB += parts.b; }
      else if (parts.seconds != null) { a.clock = true; a.sum += parts.seconds; }
      else a.sum += parts.v;
      a.n += 1;
    });
  });

  const out = [];
  order.forEach(function (name) {
    const a = acc[name];
    if (!a.n) return;
    const avg = a.sum / a.n;
    const row = { name: a.name, label: a.label, abbr: a.abbr, pct: false };

    if (a.clock) {
      row.value = clockText(avg);
    } else if (a.pair) {
      const avgB = a.sumB / a.n;
      if (/^(thirdDownEff|fourthDownEff)$/.test(name)) {
        /* A made-attempts pair for down efficiency reads as a rate. */
        row.value = avgB ? Math.round((avg / avgB) * 100) + '%' : '—';
      } else {
        row.value = oneDecimal(avg) + (name === 'completionAttempts' ? '/' : '-') + oneDecimal(avgB);
        if (name === 'completionAttempts') {
          row.label = 'Completions / attempts';
          row.abbr = 'C/ATT';
          out.push(row);
          /* The attempt half of the pair is the number people look for, so it
             gets its own box on every football stat line. */
          out.push({ name: 'passAttempts', label: 'Pass attempts', abbr: 'ATT', value: oneDecimal(avgB), pct: false });
          return;
        }
      }
    } else if (a.pct) {
      row.value = (avg <= 1 ? avg * 100 : avg).toFixed(1);
      row.pct = true;
    } else if (Math.abs(avg) >= 100) {
      row.value = String(Math.round(avg));
    } else {
      row.value = oneDecimal(avg);
    }

    out.push(row);
  });
  return out;
}

/* Per-game team stat lines from the box score of each completed game. A
   football season is short enough to read every game, which is what the season
   view averages; every other sport keeps the ten-game sample. */
function teamStatLines(lg, teamId, games) {
  const list = lg.sport === 'football' ? games : games.slice(0, 10);
  if (!list.length) return Promise.resolve([]);
  return withDeadline(
    pool(list, 4, function (g) {
      const gid = g.id;
      const url = 'https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/summary?event=' + encodeURIComponent(gid);
      return cached('teamline:' + lg.id + ':' + gid + ':' + teamId, 240000, async function () {
        const data = await fetchJson(url, 10000);
        const teams = (data.boxscore && data.boxscore.teams) || [];
        const mine = teams.filter(function (t) { return String(t.team && t.team.id) === String(teamId); })[0];
        if (!mine) return null;
        return {
          id: gid,
          stats: (mine.statistics || []).map(function (s) {
            return {
              name: s.name,
              label: s.label || s.abbreviation || s.name,
              abbreviation: s.abbreviation || '',
              value: s.value != null ? s.value : null,
              displayValue: s.displayValue != null ? s.displayValue : null
            };
          })
        };
      });
    }),
    13000,
    []
  ).then(function (lines) {
    return (lines || []).filter(Boolean);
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
    let statJob = null;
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
      statsSeason: [],
      sampleSeason: 0,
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

      /* Closing lines for every completed game of the season, plus the current
         line on the next few games, then the ATS / over-under record built
         from all of them. A light request (records and game list only) skips
         this. */
      if (!light) {
        /* Box scores are read in the background while the closing lines load,
           so a full football season does not add its latency on top of them. */
        statJob = teamStatLines(lg, id, done);
        await attachTeamLines(lg, done.concat(up.slice(0, 5)));
        out.betting = atsSummary(done);
        out.betting.season = out.season;
      }
    } catch (e) {
      out.scheduleError = e.message;
    }

    /* 2. roster */
    try {
      const ros = await fetchJson(base + '/roster', 10000);
      const rosterAthletes = (ros.athletes || []).reduce(function (players, entry) {
        return players.concat(Array.isArray(entry.items) ? entry.items : [entry]);
      }, []);
      out.roster = rosterAthletes.map(function (a) {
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

    /* 3. team stat lines averaged from each completed game's box score (the
          schedule feed has no team totals). Football reads the whole season so
          the season tab can average every game; other sports keep last ten. */
    const sampled = statJob ? await statJob : [];
    if (sampled.length) {
      const lists = sampled.map(function (l) { return l.stats; });
      out.stats10 = averageStats(lists.slice(0, 10));
      out.stats5 = averageStats(lists.slice(0, 5));
      out.sample10 = Math.min(lists.length, 10);
      if (lg.sport === 'football') {
        out.statsSeason = averageStats(lists);
        out.sampleSeason = lists.length;
      }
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
       ESPN sends the rows under `seasonTypes[].categories[].events` (older
       payloads use a top-level `categories`). Two things matter for the Last 5
       / Last 10 tabs: only regular-season games count, and the games must be
       sorted newest-first. Picking the last season type used to return the
       PRESEASON log, and the events arrive in separate chunks, so both are
       handled explicitly here. Columns are only merged when the label sets
       match, which keeps sports with per-category columns (NFL passing vs
       rushing) aligned. */
    try {
      const log = await fetchJson(base + '/gamelog', 9000);
      const evs = log.events || {};
      const groups = [];

      const collect = function (cats, seasonName) {
        (cats || []).forEach(function (c) {
          if (!c || !c.events || !c.events.length) return;
          groups.push({
            season: String(seasonName || ''),
            labels: (c.labels && c.labels.length) ? c.labels : (log.labels || []),
            events: c.events
          });
        });
      };

      if (Array.isArray(log.categories) && log.categories.length) {
        const seasonName = (log.season && (log.season.displayName || log.season.name)) || '';
        collect(log.categories, seasonName);
      }
      (log.seasonTypes || []).forEach(function (st) {
        collect(st && st.categories, (st && (st.displayName || st.name)) || '');
      });

      /* Regular season only; preseason, postseason and all-star games are not
         what "last 5" means on a player page. */
      const isRegular = function (g) {
        return /regular/i.test(g.season) && !/pre\s*-?\s*season|post\s*-?\s*season|all.?star/i.test(g.season);
      };
      const regular = groups.filter(isRegular);
      const pool = regular.length ? regular : groups;

      if (pool.length) {
        pool.sort(function (a, b) { return b.events.length - a.events.length; });
        const chosen = pool[0];
        const signature = JSON.stringify(chosen.labels);
        const events = [];
        const seen = {};
        pool.forEach(function (g) {
          if (JSON.stringify(g.labels) !== signature) return;
          g.events.forEach(function (e) {
            const key = String(e.eventId || '');
            if (!key || seen[key]) return;
            seen[key] = true;
            events.push(e);
          });
        });
        const when = function (e) {
          const meta = evs[e.eventId] || evs[String(e.eventId)] || {};
          return Date.parse(meta.gameDate || '') || 0;
        };
        events.sort(function (a, b) { return when(b) - when(a); });

        out.gameLabels = chosen.labels;
        out.gameSeason = chosen.season;
        out.games = events.slice(0, 10).map(function (e) {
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

/* Football is the odd one out. Its leaderboard endpoint rejects the dotted
   basketball keys with an upstream 400 and only sorts on group:stat
   ("passing:passingYards"), which is why every NFL stat screen used to fall
   back to an error. Football categories also keep their published order, so
   the sorted stat is read by name instead of assumed to be first. */
const FOOTBALL_CONCEPTS = {
  passYards: ['passing:passingYards'],
  passTD: ['passing:passingTouchdowns'],
  rushYards: ['rushing:rushingYards'],
  receptions: ['receiving:receptions'],
  recYards: ['receiving:receivingYards'],
  tackles: ['defensive:totalTackles'],
  sacks: ['defensive:sacks'],
  points: ['scoring:totalPoints']
};

/* Hockey also sorts on group:stat against its published stat names; its
   "avgGoals" style keys are accepted but ignored, which put a one-goal player
   at the top of the goals board. */
const HOCKEY_CONCEPTS = {
  goals: ['offensive:goals'],
  assists: ['offensive:assists'],
  points: ['offensive:points'],
  shots: ['offensive:shotsTotal'],
  saves: ['defensive:saves']
};

/* One spec is "group.stat" (basketball, baseball) or "group:stat" (football,
   hockey); both halves are needed to build the sort and to find the value. */
function leaderSpec(spec) {
  const text = String(spec || '');
  const parts = text.split(/[:.]/);
  const group = parts[0] || 'general';
  const stat = parts[1] || '';
  return {
    group: group,
    stat: stat,
    sort: group + (text.indexOf(':') >= 0 ? ':' : '.') + stat + ':desc'
  };
}

async function fetchLeadersBySort(lg, spec, limit) {
  const s = leaderSpec(spec);
  const url = 'https://site.web.api.espn.com/apis/common/v3/sports/' + lg.sport + '/' + lg.slug +
    '/statistics/byathlete?region=us&lang=en&contentorigin=espn&isqualified=true&page=1&limit=' +
    encodeURIComponent(limit) + '&sort=' + encodeURIComponent(s.sort);
  const data = await fetchJson(url, 10000);
  const group = s.group;
  /* The response lists each category's stat names in the same order as the
     athlete values, so the sorted stat is located by name. */
  const names = {};
  (data.categories || []).forEach(function (c) {
    if (c && c.name) names[c.name] = c.names || [];
  });
  const at = Math.max(0, (names[group] || []).indexOf(s.stat));
  const athletes = data.athletes || [];
  const out = [];

  athletes.forEach(function (row) {
    const a = row.athlete || {};
    const cats = row.categories || [];
    let cat = cats.filter(function (c) { return c.name === group; })[0];
    if (!cat) {
      cat = cats.filter(function (c) {
        return c && Array.isArray(c.values) && c.values.length && c.values[0] != null;
      })[0];
    }
    if (!cat || !Array.isArray(cat.values)) return;
    const value = cat.values[at] != null ? cat.values[at] : cat.values[0];
    if (value == null) return;

    const team = (a.teams && a.teams[0]) || {};
    /* The athlete record's teamShortName can lag a trade (a Raider still
       listed under his old club), so the current teams entry wins. */
    const teamName = team.abbreviation || a.teamShortName || '';
    const rankRaw = ((cat.ranks && (cat.ranks[at] != null ? cat.ranks[at] : cat.ranks[0])) || '');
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
      value: Math.round(value * 100) / 100,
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
  const table = lg.sport === 'football' ? FOOTBALL_CONCEPTS
    : lg.sport === 'hockey' ? HOCKEY_CONCEPTS
    : STAT_CONCEPTS;
  const candidates = table[concept] || table.points || STAT_CONCEPTS.points;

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

/* Slip posts are small JSON bodies. Cap them so a bad client cannot stream an
   unbounded request into memory. */
function readJsonBody(req, limit) {
  return new Promise(function (resolve, reject) {
    const max = limit || 64 * 1024;
    let size = 0;
    const chunks = [];
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > max) {
        reject(httpError(413, 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      if (!chunks.length) return resolve({});
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(body && typeof body === 'object' && !Array.isArray(body) ? body : {});
      } catch (e) {
        reject(httpError(400, 'body must be JSON'));
      }
    });
    req.on('error', function (err) { reject(err); });
  });
}

/* Folders that are development material, never part of the published site:
   reference/ holds the screenshots the app is matched against. */
const PRIVATE_DIRS = ['/reference/'];

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  /* Never serve hidden files or folders: this tree is the server root, so a
     dotfile such as .env / .env.local would otherwise be downloadable. */
  if (rel.split('/').some(function (segment) { return segment.charAt(0) === '.'; })) {
    send(req, res, 404, 'Not found', 'text/plain; charset=utf-8');
    return;
  }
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
    const cacheFor = ext === '.html' || rel === '/service-worker.js' || ext === '.webmanifest'
      ? 'no-cache' : 'public, max-age=300';
    res.writeHead(200, { 'content-type': type, 'cache-control': cacheFor, 'content-length': st.size });
    fs.createReadStream(file).pipe(res);
  });
}

/* --------------------------------------------------------------- UFC hub */
const UFC_SITE = 'https://site.api.espn.com/apis/site/v2/sports/mma/ufc';
const UFC_CORE = 'https://sports.core.api.espn.com/v2/sports/mma/leagues/ufc';

function ufcId(value) {
  const id = String(value || '');
  if (!/^\d{1,16}$/.test(id)) throw httpError(400, 'invalid UFC identifier');
  return id;
}

/* ESPN stopped refreshing its MMA rankings years ago, so the hub reads the
   official UFC media rankings instead. Wikipedia's "UFC rankings" article
   republishes that exact board (sourced from ufc.com after every card) and is
   the current list that can be read without an API key; the release date the
   article prints travels with the data so the app can show how fresh it is. */
const UFC_RANKINGS_URL = 'https://en.wikipedia.org/w/api.php?action=parse&page=UFC_rankings&format=json&prop=text&formatversion=2&redirects=1';
const UFC_SEARCH_URL = 'https://site.api.espn.com/apis/search/v2?query=';

function ufcText(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(Number(d)); })
    .replace(/\s+/g, ' ')
    .trim();
}

function ufcSlug(text) {
  return String(text || '').toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/* One division table: the first cell is the rank (C for the champion), the
   fighter is the first linked cell after the flag, and the record is the first
   score-shaped cell after the name. */
function ufcRankRows(tableHtml) {
  const rows = String(tableHtml || '').split(/<tr\b[^>]*>/i).slice(1);
  const out = [];
  rows.forEach(function (row) {
    const cells = [];
    const cellRe = /<t([hd])\b[^>]*>([\s\S]*?)<\/t\1>/gi;
    let cell;
    while ((cell = cellRe.exec(row))) cells.push(cell[2]);
    if (!cells.length) return;
    const rankHtml = cells[0];
    const rankText = ufcText(rankHtml);
    const champion = /^c$/i.test(rankText) || /champion/i.test(rankHtml);
    const rank = champion ? 0 : num(rankText);
    if (rank == null) return;
    let name = '';
    let record = '';
    for (let i = 1; i < cells.length; i++) {
      const text = ufcText(cells[i]);
      if (!text) continue;
      if (!name) {
        const link = /<a\b[^>]*href="\/wiki\/[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(cells[i]);
        if (link) { name = ufcText(link[1]); continue; }
      }
      if (name && !record && /^\d+\s*[–-]\s*\d+/.test(text)) record = text;
    }
    if (!name) return;
    out.push({ id: '', name: name, rank: rank, record: record, headshot: null, champion: champion });
  });
  return out;
}

function ufcRankSections(html, from, to) {
  const slice = html.slice(from, to);
  const heads = [];
  const headRe = /<h3\b[^>]*>([\s\S]*?)<\/h3>/gi;
  let head;
  while ((head = headRe.exec(slice))) heads.push({ at: head.index, end: headRe.lastIndex, label: ufcText(head[1]) });
  const out = [];
  heads.forEach(function (h, i) {
    /* Pound-for-pound lists are not weight classes, so they stay out of the
       weight-class grid. */
    if (!h.label || /pound-for-pound/i.test(h.label)) return;
    const segment = slice.slice(h.end, i + 1 < heads.length ? heads[i + 1].at : slice.length);
    const table = /<table\b[\s\S]*?<\/table>/i.exec(segment);
    if (!table) return;
    const fighters = ufcRankRows(table[0]);
    if (!fighters.length) return;
    out.push({ id: ufcSlug(h.label), name: h.label, fighters: fighters });
  });
  return out;
}

async function apiUfcRankings() {
  return cached('ufc:rankings', 1800000, async function () {
    const data = await fetchJson(UFC_RANKINGS_URL, 15000);
    const html = data && data.parse && data.parse.text;
    if (!html) throw new Error('UFC rankings unavailable');
    const menAt = html.search(/id="Men(?:'|&#39;)s_media_rankings"/);
    const womenAt = html.search(/id="Women(?:'|&#39;)s_media_rankings"/);
    const seeAt = html.search(/id="See_also"/);
    if (menAt < 0) throw new Error('UFC rankings unavailable');
    const menEnd = womenAt > menAt ? womenAt : (seeAt > menAt ? seeAt : html.length);
    const divisions = ufcRankSections(html, menAt, menEnd).concat(
      womenAt > 0 ? ufcRankSections(html, womenAt, seeAt > womenAt ? seeAt : html.length) : []
    );
    if (!divisions.length) throw new Error('UFC rankings unavailable');
    const released = /Rankings released on ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(html.slice(menAt, menEnd));
    return {
      source: 'UFC media rankings',
      updated: released ? released[1] : '',
      fetchedAt: Date.now(),
      divisions: divisions
    };
  }, { noStale: true });
}

/* Rankings carry no ESPN athlete id, and the fighter page is keyed by one, so a
   fighter opened by name is resolved through ESPN's search once and remembered
   for a day. The numeric id comes from the result's uid or athlete link. */
async function ufcAthlete(name) {
  const clean = String(name || '').trim().slice(0, 80);
  if (!clean) return null;
  return cached('ufc:athlete:' + clean.toLowerCase(), 86400000, async function () {
    const data = await fetchJson(UFC_SEARCH_URL + encodeURIComponent(clean) + '&limit=10&region=us&lang=en', 9000);
    const hits = [];
    (function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.type === 'player' && node.sport === 'mma' && node.displayName) hits.push(node);
      Object.keys(node).forEach(function (k) { if (node[k] && typeof node[k] === 'object') walk(node[k]); });
    })(data);
    const hit = hits.filter(function (h) { return h.displayName.toLowerCase() === clean.toLowerCase(); })[0] || hits[0];
    if (!hit) return null;
    const fromUid = /~a:(\d{1,16})/.exec(hit.uid || '');
    const fromLink = /\/id\/(\d{1,16})/.exec((hit.link && hit.link.web) || '');
    const id = (fromUid && fromUid[1]) || (fromLink && fromLink[1]) || '';
    if (!id) return null;
    return { id: id, headshot: (hit.image && hit.image.default) || null };
  });
}

function ufcCard(event) {
  const venue = (event.venues && event.venues[0]) || (event.competitions && event.competitions[0] && event.competitions[0].venue) || {};
  return {
    id: String(event.id), name: event.name || 'UFC event', date: event.date || null,
    venue: venue.fullName || '', city: (venue.address && venue.address.city) || '',
    fights: (event.competitions || []).map(function (c) {
      return {
        id: String(c.id), eventId: String(event.id), date: c.date || event.date,
        division: (c.type && (c.type.text || c.type.abbreviation)) || '',
        state: (c.status && c.status.type && c.status.type.state) || '',
        fighters: (c.competitors || []).map(function (p) {
          return { id: String(p.id || ''), name: (p.athlete && (p.athlete.displayName || p.athlete.fullName)) || 'TBA',
            record: (p.records && p.records[0] && p.records[0].summary) || '' };
        })
      };
    })
  };
}

async function apiUfcEvents() {
  return cached('ufc:upcoming', 300000, async function () {
    const now = new Date();
    const end = new Date(now.getTime() + 183 * 86400000);
    const payload = await fetchJson(UFC_SITE + '/scoreboard?dates=' + yyyymmdd(now) + '-' + yyyymmdd(end) + '&limit=100', 12000);
    if (!Array.isArray(payload.events)) throw new Error('UFC schedule unavailable');
    return { source: 'ESPN', fetchedAt: Date.now(), through: end.toISOString(), events: payload.events.filter(function (event) {
      return !event.status || !event.status.type || event.status.type.state !== 'post';
    }).map(ufcCard).sort(function (a, b) { return new Date(a.date) - new Date(b.date); }) };
  }, { noStale: true });
}

async function apiUfcFighter(query) {
  let id = String(query.id || '');
  if (!id && query.name) {
    const hit = await ufcAthlete(query.name);
    if (!hit) throw httpError(404, 'fighter not found');
    id = hit.id;
  }
  id = ufcId(id);
  return cached('ufc:fighter:' + id, 300000, async function () {
    const url = 'https://site.web.api.espn.com/apis/common/v3/sports/mma/ufc/athletes/' + id;
    const data = await fetchJson(url, 12000);
    if (!data.athlete || !Array.isArray(data.events) || !data.eventsMap) throw new Error('UFC fighter history unavailable');
    const a = data.athlete;
    const history = data.events.filter(function (uid) { return /~l:3321~/.test(uid); }).map(function (uid) {
      const f = data.eventsMap[uid];
      const match = uid.match(/~e:(\d+)~c:(\d+)/);
      if (!f || !match) return null;
      return { eventId: match[1], id: match[2], event: f.name || 'UFC event', date: f.gameDate,
        opponent: (f.opponent && f.opponent.displayName) || 'Opponent unavailable',
        result: f.gameResult || '', method: (f.status && f.status.result && f.status.result.displayName) || '',
        round: (f.status && f.status.period) || null };
    }).filter(Boolean);
    let upcoming = null;
    let scheduleError = false;
    try {
      const schedule = await apiUfcEvents();
      upcoming = schedule.events.flatMap(function (event) {
        return event.fights.filter(function (fight) {
          return fight.state !== 'post' && fight.fighters.some(function (fighter) { return fighter.id === id; });
        }).map(function (fight) { return { event: event.name, eventId: event.id, fight: fight }; });
      }).sort(function (x, y) { return new Date(x.fight.date) - new Date(y.fight.date); })[0] || null;
    } catch (e) { scheduleError = true; }
    return { id: id, name: a.displayName || '', nickname: a.nickname || '',
      headshot: (a.headshot && a.headshot.href) || null,
      record: (a.statsSummary && a.statsSummary.statistics && a.statsSummary.statistics[0] && a.statsSummary.statistics[0].displayValue) || '',
      division: (a.weightClass && a.weightClass.text) || '', upcoming: upcoming, scheduleError: scheduleError, history: history };
  }, { noStale: true });
}

async function apiUfcFight(query) {
  const eventId = ufcId(query.event), id = ufcId(query.id);
  const base = UFC_CORE + '/events/' + eventId;
  return cached('ufc:fight:' + eventId + ':' + id, 60000, async function () {
    const results = await Promise.all([fetchJson(base, 12000), fetchJson(base + '/competitions/' + id, 12000)]);
    const event = results[0], competition = results[1];
    const status = await fetchJson(base + '/competitions/' + id + '/status', 9000).catch(function () { return null; });
    const fighters = await Promise.all((competition.competitors || []).map(async function (p) {
      const fighterId = ufcId(p.id);
      const details = await Promise.all([
        fetchJson('https://sports.core.api.espn.com/v2/sports/mma/athletes/' + fighterId, 9000).catch(function () { return null; }),
        fetchJson(base + '/competitions/' + id + '/competitors/' + fighterId + '/statistics', 9000).catch(function () { return null; })
      ]);
      const categories = details[1] && details[1].splits && details[1].splits.categories || [];
      const stats = [];
      categories.forEach(function (category) { (category.stats || []).forEach(function (stat) {
        if (stat.name && stat.displayValue != null) stats.push({ key: stat.name, label: stat.displayName || stat.name, value: stat.displayValue });
      }); });
      return { id: fighterId, name: (details[0] && details[0].displayName) || 'Fighter ' + fighterId,
        winner: !!p.winner, stats: stats };
    }));
    return { id: id, eventId: eventId, event: event.name || 'UFC event', date: competition.date || event.date,
      division: (competition.type && (competition.type.text || competition.type.abbreviation)) || '',
      venue: (competition.venue && competition.venue.fullName) || '',
      round: status && status.period || null, clock: status && status.displayClock || '',
      status: (status && status.type && status.type.description) || '',
      method: (status && status.result && status.result.displayName) || '', fighters: fighters };
  }, { noStale: true });
}

/* Player props use a separate, short-lived availability check. Absence from
   an injury report is not confirmation that a player will be in the lineup. */
async function apiPropAvailability(query) {
  const lg = BY_ID[query.league];
  if (!lg || ['nba', 'nfl', 'nhl', 'mlb'].indexOf(lg.id) === -1) {
    throw httpError(503, 'Reliable availability reports are not supported for this league; props are withheld.');
  }
  const ids = String(query.ids || '').split(',').filter(Boolean);
  if (!ids.length || ids.length > 20 || ids.some(function (id) { return !/^\d{1,16}$/.test(id); })) {
    throw httpError(400, 'Provide up to 20 valid athlete IDs.');
  }
  const gameId = String(query.game || '');
  if (!/^\d{1,16}$/.test(gameId)) throw httpError(400, 'A valid game ID is required.');
  const base = 'https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug;
  const fetches = [fetchJson(base + '/injuries', 10000)];
  if (gameId) fetches.push(fetchJson(base + '/summary?event=' + gameId, 10000));
  const upstream = await Promise.all(fetches);
  const report = upstream[0];
  if (report.status !== 'success' || !Array.isArray(report.injuries) || !report.injuries.length || !report.timestamp ||
      !isFinite(Date.parse(report.timestamp)) || Date.now() - Date.parse(report.timestamp) > 15 * 60 * 1000 ||
      Date.parse(report.timestamp) - Date.now() > 5 * 60 * 1000 || !report.injuries.some(function (team) {
        return Array.isArray(team.injuries) && team.injuries.some(function (inj) {
          const age = Date.now() - Date.parse(inj.date);
          return isFinite(age) && age >= -5 * 60 * 1000 && age < 30 * 86400000;
        });
      })) {
    throw httpError(503, 'Availability report is missing or stale; props are withheld.');
  }
  const unavailable = {};
  function flagged(status) {
    const value = String(status || '').trim();
    return !!value && !/^(active|available)$/i.test(value);
  }
  report.injuries.forEach(function (team) {
    if (!Array.isArray(team.injuries)) throw httpError(503, 'Availability report is incomplete; props are withheld.');
    team.injuries.forEach(function (inj) {
      if (!inj.status) throw httpError(503, 'An injury status is missing; props are withheld.');
      if (!flagged(inj.status)) return;
      const athlete = inj.athlete || {};
      const link = (athlete.links || []).map(function (l) { return l.href || ''; }).find(function (url) { return /\/id\/\d+/.test(url); }) || '';
      const match = link.match(/\/id\/(\d+)/);
      const athleteId = String(athlete.id || (match && match[1]) || '');
      if (!athleteId) throw httpError(503, 'An injury report entry could not be identified; props are withheld.');
      unavailable[athleteId] = inj.status;
    });
  });
  let game = null;
  if (gameId) {
    const data = upstream[1];
    const competition = data.header && data.header.competitions && data.header.competitions[0];
    if (!competition || String((data.header && data.header.id) || '') !== gameId) throw httpError(503, 'Game availability could not be verified.');
    const status = competition.status && competition.status.type;
    if (!status || (status.state !== 'pre' && status.state !== 'in') || /postpon|cancel|suspend|delay/i.test(status.name || status.description || '')) throw httpError(503, 'Props are unavailable for completed or unscheduled games.');
    game = { id: gameId, teamIds: (competition.competitors || []).map(function (c) { return String(c.id || (c.team && c.team.id) || ''); }) };
    if (game.teamIds.length !== 2 || game.teamIds.some(function (id) { return !id; })) throw httpError(503, 'Game teams could not be verified.');
    normInjuries(data).forEach(function (inj) {
      if (flagged(inj.status)) {
        if (!inj.id) throw httpError(503, 'A game injury could not be identified; props are withheld.');
        unavailable[inj.id] = inj.status;
      }
    });
    normBoxPlayers(data).forEach(function (team) { team.groups.forEach(function (group) { group.athletes.forEach(function (p) {
      if (p.id && p.dnp) unavailable[p.id] = p.note || 'Did not play';
    }); }); });
  }
  const athletes = await pool(ids, 6, async function (id) {
    const profile = await fetchJson('https://site.web.api.espn.com/apis/common/v3/sports/' + lg.sport + '/' + lg.slug + '/athletes/' + id, 10000);
    const a = profile.athlete;
    if (!a || String(a.id) !== id) return null;
    const teamId = String(a.team && a.team.id || '');
    let reason = unavailable[id] || '';
    if (a.active === false || (a.status && flagged(a.status.type || a.status.name))) reason = reason || 'Inactive';
    (a.injuries || []).forEach(function (inj) { if (flagged(inj.status)) reason = reason || inj.status; });
    if (game && (!teamId || game.teamIds.indexOf(teamId) === -1)) reason = reason || 'Not on a game roster';
    return { id: id, eligible: !reason, reason: reason, teamId: teamId };
  });
  return { checkedAt: Date.now(), reportAt: report.timestamp, players: ids.map(function (id, i) {
    return athletes[i] || { id: id, eligible: false, reason: 'Player availability could not be verified' };
  }) };
}

/* ------------------------------------------------------------ Boxing hub */
const BOXING_DIVISIONS = [
  ['hea','Heavyweight'], ['bri','Bridgerweight'], ['cru','Cruiserweight'], ['lhea','Light heavyweight'],
  ['smid','Super middleweight'], ['mid','Middleweight'], ['swel','Super welterweight'], ['wel','Welterweight'],
  ['slig','Super lightweight'], ['lig','Lightweight'], ['sfea','Super featherweight'], ['fea','Featherweight'],
  ['sban','Super bantamweight'], ['ban','Bantamweight'], ['sfly','Super flyweight'], ['fly','Flyweight'],
  ['lfly','Light flyweight'], ['min','Minimumweight']
];
const BOXING_WOMEN = BOXING_DIVISIONS.filter(function (d) { return d[0] !== 'bri' && d[0] !== 'cru'; }).map(function (d) {
  return ['w_' + d[0], "Women's " + d[1]];
}).concat([['w_atom', "Women's Atomweight"]]);
const BOXING_CLASSES = BOXING_DIVISIONS.concat(BOXING_WOMEN).map(function (d) { return { id: d[0], name: d[1] }; });

async function boxingFetch(path) {
  const key = process.env.BOXERBOOK_API_KEY;
  if (!key) throw httpError(503, 'Boxing data requires BOXERBOOK_API_KEY on the server.');
  const response = await fetch('https://boxerbook.com/v1' + path, {
    headers: { accept: 'application/json', authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    if (response.status === 401) throw httpError(503, 'Boxing API key is invalid or unavailable.');
    if (response.status === 429) throw httpError(503, 'Boxing data rate limit reached; please try again later.');
    throw httpError(502, 'Boxing feed unavailable (HTTP ' + response.status + ').');
  }
  return response.json();
}

/* Boxerbook carries no fighter images, so portraits come from Wikipedia.
   Up to 20 names are resolved in ONE batched query (not one request each,
   which tripped the upstream rate limit), and each name is memoised for the
   life of the process. A name with no page, no image, or a description that
   is not clearly a boxer simply gets no photo — never a mismatched one. */
const WIKI_API = 'https://en.wikipedia.org/w/api.php';
const wikiPhotoMemo = new Map();

function cleanBoxerName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim();
}

function isBoxerPage(page) {
  return !!(page && page.thumbnail && page.thumbnail.source &&
    /^https:\/\/(upload|thumb)\.wikimedia\.org\//.test(page.thumbnail.source) &&
    /box(er|ing)|pugilist|fighter/i.test(page.description || ''));
}

function wikiKey(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[.'\u2019]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
}
function wikiTokens(value) {
  return wikiKey(value).split(/\s+/).filter(Boolean);
}
function withoutSuffix(value) {
  return value.replace(/\s+(jr|sr|ii|iii|iv)\.?$/i, '').trim();
}
/* Alternative page titles worth trying: the bare name, without a suffix, without
   diacritics, and first+last / first+middle forms used for longer names. */
function titleVariants(name) {
  const base = withoutSuffix(name);
  const ascii = base.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const words = ascii.split(/\s+/).filter(Boolean);
  const out = [base, ascii];
  if (words.length > 2) {
    const first = words[0], second = words[1], last = words[words.length - 1];
    out.push(first + ' ' + last, first + ' ' + second);
  }
  /* Wikipedia disambiguates common names with a parenthetical role. */
  out.slice().forEach(function (v) { out.push(v + ' (boxer)'); });
  return out.filter(function (v, i, all) { return v && all.indexOf(v) === i; });
}
/* A variant only counts when every word on the page title appears in the name
   we asked for, so "Andy Cruz" is accepted for "Andy Cruz Gómez" while a
   different boxer sharing one word is not. */
function variantBelongsTo(pageTitle, requested) {
  const want = wikiTokens(withoutSuffix(requested)).filter(function (t) { return !/^(jr|sr|ii|iii|iv)$/.test(t); });
  const got = wikiTokens(String(pageTitle).replace(/\([^)]*\)/g, ' '));
  if (got.length < 2 || !got.length) return false;
  return got.every(function (t) { return want.indexOf(t) !== -1; });
}

async function wikiPages(titles) {
  const url = WIKI_API + '?action=query&format=json&redirects=1&prop=pageimages%7Cdescription' +
    '&piprop=thumbnail&pithumbsize=240&titles=' + encodeURIComponent(titles.join('|'));
  const data = await fetchJson(url, 12000);
  if (!data.query) throw httpError(502, 'Fighter photo lookup unavailable.');
  const alias = {};
  (data.query.normalized || []).forEach(function (x) { alias[x.from] = x.to; });
  (data.query.redirects || []).forEach(function (x) { alias[x.from] = x.to; });
  const byTitle = {};
  Object.keys(data.query.pages || {}).forEach(function (id) {
    const page = data.query.pages[id];
    if (page && page.title) byTitle[page.title] = page;
  });
  return { alias: alias, byTitle: byTitle };
}

async function wikipediaBoxerPhotos(names) {
  const photos = {};
  const pending = [];
  names.forEach(function (name) {
    const key = cleanBoxerName(name).toLowerCase();
    if (!key || /^tba$/i.test(key)) return;
    if (wikiPhotoMemo.has(key)) {
      const hit = wikiPhotoMemo.get(key);
      if (hit) photos[name] = hit;
      return;
    }
    if (pending.length < 20) pending.push(name);
  });
  if (!pending.length) return photos;

  const first = await wikiPages(pending);
  const unresolved = [];
  pending.forEach(function (name) {
    let title = name;
    for (let hops = 0; first.alias[title] && hops < 4; hops++) title = first.alias[title];
    const page = first.byTitle[title] || first.byTitle[name];
    if (isBoxerPage(page)) {
      const photo = {
        url: page.thumbnail.source,
        page: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(page.title.replace(/ /g, '_')),
        title: page.title
      };
      wikiPhotoMemo.set(name.toLowerCase(), photo);
      photos[name] = photo;
    } else {
      unresolved.push(name);
    }
  });
  if (!unresolved.length) return photos;

  /* One guarded second pass using name variants, batched into one query. */
  const variants = [];
  const wanted = {};
  unresolved.forEach(function (name) {
    titleVariants(name).forEach(function (v) {
      const key = wikiKey(v);
      if (!key || wanted[key] || variants.length >= 45) return;
      wanted[key] = name;
      variants.push(v);
    });
  });
  if (!variants.length) return photos;

  const second = await wikiPages(variants);
  unresolved.forEach(function (name) {
    let chosen = null;
    variants.forEach(function (v) {
      if (chosen || wanted[wikiKey(v)] !== name) return;
      let title = v;
      for (let hops = 0; second.alias[title] && hops < 4; hops++) title = second.alias[title];
      const page = second.byTitle[title] || second.byTitle[v];
      if (isBoxerPage(page) && variantBelongsTo(page.title, name)) chosen = page;
    });
    const photo = chosen ? {
      url: chosen.thumbnail.source,
      page: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(chosen.title.replace(/ /g, '_')),
      title: chosen.title
    } : null;
    wikiPhotoMemo.set(name.toLowerCase(), photo);
    if (photo) photos[name] = photo;
  });
  return photos;
}

async function apiBoxingPhotos(query) {
  const names = String(query.names || '').split('|').map(cleanBoxerName).filter(Boolean).slice(0, 20);
  if (!names.length) return { source: 'Wikipedia', photos: {} };
  return { source: 'Wikipedia', photos: await wikipediaBoxerPhotos(names) };
}

async function apiBoxingRankings(query) {
  const division = String(query.division || '');
  if (!BOXING_CLASSES.some(function (d) { return d.id === division; })) throw httpError(400, 'unknown boxing division');
  return cached('boxing:rankings:' + division, 300000, async function () {
    return boxingFetch('/rankings/' + encodeURIComponent(division) + '?publisher=boxerbook');
  }, { noStale: true });
}

async function apiBoxingSchedule() {
  return cached('boxing:schedule', 300000, async function () {
    return boxingFetch('/schedule?when=30d');
  }, { noStale: true });
}

async function apiBoxingFighter(query) {
  const id = ufcId(query.id);
  const offset = Number(query.offset || 0);
  if (!Number.isInteger(offset) || offset < 0 || offset > 1000) throw httpError(400, 'invalid history offset');
  return cached('boxing:fighter:' + id + ':' + offset, 300000, async function () {
    const data = await Promise.all([
      boxingFetch('/boxers/' + id),
      boxingFetch('/boxers/' + id + '/bouts?limit=50&offset=' + offset)
    ]);
    return { fighter: data[0], history: data[1] };
  }, { noStale: true });
}

async function apiBoxingFight(query) {
  const id = ufcId(query.id);
  return cached('boxing:fight:' + id, 60000, async function () {
    return boxingFetch('/bouts/' + id);
  }, { noStale: true });
}

/* ------------------------------------------------------------------- router */

const ROUTES = {
  '/api/prop-availability': apiPropAvailability,
  '/api/boxing/divisions': async function () { return { divisions: BOXING_CLASSES }; },
  '/api/boxing/photos': apiBoxingPhotos,
  '/api/boxing/rankings': apiBoxingRankings,
  '/api/boxing/schedule': apiBoxingSchedule,
  '/api/boxing/fighter': apiBoxingFighter,
  '/api/boxing/fight': apiBoxingFight,
  '/api/ufc/rankings': apiUfcRankings,
  '/api/ufc/events': apiUfcEvents,
  '/api/ufc/fighter': apiUfcFighter,
  '/api/ufc/fight': apiUfcFight,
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

  if (pathname === '/api/slips' || pathname.indexOf('/api/slips/') === 0) {
    try {
      if (pathname === '/api/slips' && (req.method === 'GET' || req.method === 'HEAD')) {
        send(req, res, 200, { slips: slipsStore.list() });
        return;
      }
      if (req.method !== 'POST') {
        send(req, res, 405, { error: 'method not allowed' });
        return;
      }
      const body = await readJsonBody(req);
      if (pathname === '/api/slips/parse') {
        send(req, res, 200, slipsStore.preview(body));
        return;
      }
      if (pathname === '/api/slips/tail') {
        send(req, res, 200, slipsStore.tail(body.id));
        return;
      }
      if (pathname === '/api/slips') {
        send(req, res, 201, { slip: slipsStore.create(body) });
        return;
      }
      send(req, res, 404, { error: 'unknown endpoint' });
    } catch (err) {
      send(req, res, err.status || 400, { error: err.message || 'bad slip' });
    }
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
