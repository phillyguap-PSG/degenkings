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

/* Display order. Pro leagues always come before college, on every day and
   whatever the size of each slate: the league chips, rows and cards on the
   client render in this order. */
const LEAGUES = [
  { id: 'nba', sport: 'basketball', slug: 'nba', name: 'NBA', label: 'NBA Basketball', color: '#ffc53d', icon: 'NBA' },
  { id: 'nfl', sport: 'football', slug: 'nfl', name: 'NFL', label: 'NFL Football', color: '#22e1ff', icon: 'NFL', wx: true },
  { id: 'nhl', sport: 'hockey', slug: 'nhl', name: 'NHL', label: 'NHL Hockey', color: '#ff3d9a', icon: 'NHL' },
  { id: 'mlb', sport: 'baseball', slug: 'mlb', name: 'MLB', label: 'MLB Baseball', color: '#4da3ff', icon: 'MLB', wx: true },
  { id: 'soccer', sport: 'soccer', slug: 'eng.1', name: 'Soccer', label: 'Premier League', color: '#7cf2a0', icon: 'SOC', wx: true, openAir: true },
  { id: 'ufc', sport: 'mma', slug: 'ufc', name: 'UFC', label: 'UFC / MMA', color: '#ff4d63', icon: 'UFC' },
  { id: 'cfb', sport: 'football', slug: 'college-football', name: 'CFB', label: 'College Football', color: '#8b6bff', icon: 'CFB', wx: true },
  { id: 'cbb', sport: 'basketball', slug: 'mens-college-basketball', name: 'CBB', label: 'College Hoops', color: '#25e07d', icon: 'CBB' }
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

/* The front door can refuse every call for hours from a given host. Trying it
   first on each read costs a failed round trip on every board refresh, which
   is time a live score does not have. Once a refusal is seen, the mirror is
   used directly for the next ten minutes; if the mirror then fails as well,
   the front door is tried again immediately. */
const MIRROR_HOLD_MS = 10 * 60 * 1000;
let mirrorUntil = 0;
let mirrorLoggedAt = 0;

function mirrorOf(url) {
  return String(url).split('//site.api.espn.com/').join('//' + ESPN_MIRROR_HOST + '/');
}

async function fetchJson(url, timeout) {
  const mirror = mirrorOf(url);
  const canMirror = mirror !== url;
  if (canMirror && Date.now() < mirrorUntil) {
    try {
      return await fetchOnce(mirror, timeout);
    } catch (err) {
      /* A normal answer (400, 404) is the real answer and stays here. Only a
         refusal of the mirror itself puts the front door back in front. */
      if (!edgeRefused(err)) throw err;
      mirrorUntil = 0;
    }
  }
  try {
    return await fetchOnce(url, timeout);
  } catch (err) {
    if (!canMirror || !edgeRefused(err)) throw err;
    mirrorUntil = Date.now() + MIRROR_HOLD_MS;
    if (Date.now() - mirrorLoggedAt > MIRROR_HOLD_MS) {
      mirrorLoggedAt = Date.now();
      console.log('[fetch] ESPN front door busy; using mirror for 10 minutes');
    }
    return await fetchOnce(mirror, timeout);
  }
}

/* Wikipedia refuses a request that carries a sports-site referer, which is why
   the shared ESPN fetch was answered with 429. Wiki reads use their own small
   client header and no referer. */
async function fetchWiki(url, timeout) {
  const res = await fetch(url, {
    headers: {
      'user-agent': 'DegenKings/1.0 (open sports data client)',
      'accept': 'application/json'
    },
    signal: AbortSignal.timeout(timeout || 12000)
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
    var cur = american(side.current && side.current.moneyLine);
    if (preferCurrent && cur != null) return cur;
    if (side.moneyLine != null) return num(side.moneyLine);
    return cur;
  }
  function spreadOddsOf(side) {
    if (!side) return null;
    var cur = american(side.current && side.current.spread);
    var listed = num(side.spreadOdds);
    return preferCurrent
      ? (cur != null ? cur : listed)
      : (listed != null ? listed : cur);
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
    awaySpreadOdds: spreadOddsOf(away),
    homeSpreadOdds: spreadOddsOf(home),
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

/* ESPN provider 100 is DraftKings. All main lines and prices shown by the app
   must come from that provider so the screen matches the DraftKings book. */
function isDkOdds(o) {
  return !!(o && (String(o.providerId || '') === '100' || /draft\s*kings?/i.test(String(o.provider || ''))));
}

/* A complete main-line quote needs a price for every side the slip can take. */
function oddsComplete(o) {
  return !!(o && o.awayML != null && o.homeML != null &&
    o.awaySpread != null && o.homeSpread != null &&
    o.awaySpreadOdds != null && o.homeSpreadOdds != null &&
    o.total != null && o.overOdds != null && o.underOdds != null);
}

/* Fill missing fields from the per-event DraftKings quote without dropping
   values the scoreboard already gave. Newer non-null values win. */
function mergeOdds(base, fresh) {
  if (!fresh) return base;
  if (!base) return fresh;
  function pick(a, b) { return a != null ? a : b; }
  return Object.assign({}, base, fresh, {
    provider: fresh.provider || base.provider,
    providerId: pick(fresh.providerId, base.providerId),
    details: pick(fresh.details, base.details),
    spread: pick(fresh.spread, base.spread),
    awaySpread: pick(fresh.awaySpread, base.awaySpread),
    homeSpread: pick(fresh.homeSpread, base.homeSpread),
    total: pick(fresh.total, base.total),
    overOdds: pick(fresh.overOdds, base.overOdds),
    underOdds: pick(fresh.underOdds, base.underOdds),
    awayML: pick(fresh.awayML, base.awayML),
    homeML: pick(fresh.homeML, base.homeML),
    awaySpreadOdds: pick(fresh.awaySpreadOdds, base.awaySpreadOdds),
    homeSpreadOdds: pick(fresh.homeSpreadOdds, base.homeSpreadOdds),
    open: (fresh.open && (fresh.open.awaySpread != null || fresh.open.total != null || fresh.open.awayML != null))
      ? fresh.open : (base.open || {})
  });
}

function oddsFor(lg, id, opts) {
  const preferCurrent = !!(opts && opts.live);
  const load = async function () {
    const data = await fetchJson(coreOddsUrl(lg, id), 8000);
    const items = (data.items || []).map(function (it) {
      return normOddsCore(it, preferCurrent);
    }).filter(Boolean);
    /* DraftKings first, then the other books in provider order. */
    items.sort(function (a, b) {
      var ad = isDkOdds(a) ? 0 : 1, bd = isDkOdds(b) ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return (Number(a.providerId) || 999) - (Number(b.providerId) || 999);
    });
    return items;
  };
  /* A full season of closing lines runs to dozens of entries; those have
     their own cache, so they bypass the shared payload cache instead of
     pushing the board's day payloads out of it. */
  if (opts && opts.raw) return load();
  const key = 'odds:' + lg.id + ':' + id + (preferCurrent ? ':live' : '');
  /* Live lines refresh below the client polls; pre-game prices move too, so
     they stay fresh for only a few seconds. */
  const ttl = preferCurrent ? 1500 : 5000;
  return cached(key, ttl, load);
}

/* The pickcenter block in the game summary is the pre-game market and does not
   move once the game starts, so it cannot be the "now" line for a live game.
   When a game is in play the core odds feed is the source of truth: it carries
   current spread and total alongside the opening number. */
function liveOdds(lg, id, status, pick) {
  const isLive = status && status.state === 'live';
  return oddsFor(lg, id, { live: isLive }).then(function (core) {
    var dkCore = core.filter(isDkOdds);
    var dkPick = (pick || []).filter(isDkOdds);
    if (!isLive) {
      /* The per-event DraftKings quote has every price; pickcenter is the
         fallback when the event feed has no DraftKings entry. */
      if (dkCore.length) return dkCore;
      if (dkPick.length) return dkPick;
      return (pick && pick.length) ? pick : core;
    }
    if (!dkCore.length) return dkPick.length ? dkPick : (pick || core);

    /* Keep the opening line even if this book omits it: the oldest number we
       have is better than a blank. */
    const opening = (pick && pick.length) ? pick[0] : null;
    return dkCore.map(function (o) {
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
  /* Some ESPN items carry app-only links (sportscenter://…), which a browser
     cannot load: each render fired a failed request for them. Keep http(s)
     URLs only, and let the client show its letter thumbnail instead. */
  const webUrl = function (v) { return v && /^https?:\/\//i.test(v) ? v : null; };
  return arts.slice(0, 24).map(function (a) {
    const web = a.links && a.links.web;
    const img = webUrl(a.images && a.images[0] && a.images[0].url);
    const cats = (a.categories || []).filter(function (c) { return c.type === 'team' || c.type === 'league'; });
    return {
      id: String(a.id || ''),
      headline: a.headline || a.title || '',
      description: a.description || '',
      published: a.published || a.lastModified || '',
      image: img,
      url: webUrl((web && web.href) || (a.links && a.links.mobile && a.links.mobile.href) || null),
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
  /* The rolling board is the hot path: a live score has to reach the screen in
     seconds, so it is cached for 2.5s. A picked day is settled and stays longer. */
  return cached(key, day ? 15000 : 2500, async function () {
    /* ESPN's date parameter uses its own schedule day. Adjacent days are
       needed when the viewer's local date differs from ESPN's schedule date. */
    const start = new Date(Date.UTC(Number(target.slice(0, 4)), Number(target.slice(4, 6)) - 1, Number(target.slice(6, 8))));
    const dates = [-1, 0, 1].map(function (n) { return yyyymmdd(new Date(start.getTime() + n * 86400000)); });
    /* Only the selected day's own request is essential. The neighbours exist to
       catch games that start on this date in the viewer's time zone, so a failed
       neighbour must not blank a league that does have games: that turned one
       flaky upstream call into "no games on this day" for the whole board.
       Neighbours change only when the schedule does, so they are cached for 45s
       and the target day is the only request made on every 2.5s refresh. That is
       7 upstream reads per refresh instead of 21. */
    const payloads = await Promise.all(dates.map(function (date, i) {
      if (i === 1) return fetchJson(scoreboardUrl(lg, date), day ? 19000 : 8000);
      const nKey = 'sb:near:' + lg.id + ':' + date;
      return cached(nKey, 45000, function () {
        return fetchJson(scoreboardUrl(lg, date), 8000);
      }).catch(function () { return null; });
    }));
    /* The middle day carries the fresh copy of every game it shares with a
       neighbour, so it is read first: an older neighbour payload must not
       overwrite a live score with one from up to 45s earlier. */
    payloads.push(payloads.shift());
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
    /* The middle payload was moved to the front, so it is the week/round
       source now; reading index 1 would name the day before. */
    return { league: lg.id, date: day || null, offset: day ? 'picked' : 'today', week: weekOf(payloads[0], target), events: events };
  }, { noStale: true });
}

/* The scoreboard payload names the week/round for sports that use one
   ("Week 10", "Regular Season Week 11"), and carries a plain date otherwise. */
function weekOf(payload, day) {
  const w = payload && payload.week;
  if (w && (w.number != null || w.text)) {
    return {
      number: w.number != null ? w.number : null,
      label: w.text || (w.number != null ? 'Week ' + w.number : '')
    };
  }
  const lw = payload && payload.leagues && payload.leagues[0] && payload.leagues[0].calendar;
  if (Array.isArray(lw) && lw.length) {
    /* With no games on the day the feed sends no week, so the season phase has
       to be read from the calendar. Taking the first entry labelled it
       "Preseason" in December, which is why the phase is matched to the day
       being shown before anything else is used. */
    const key = day || easternDate();
    const at = new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(4, 6)) - 1, Number(key.slice(6, 8)), 12));
    const phase = lw.filter(function (c) {
      if (!c || !c.label || !c.startDate || !c.endDate) return false;
      const a = new Date(c.startDate).getTime(), b = new Date(c.endDate).getTime();
      return isFinite(a) && isFinite(b) && at.getTime() >= a && at.getTime() <= b;
    })[0];
    if (phase) return { number: null, label: phase.detail ? phase.label + ' · ' + phase.detail : phase.label };
    const cur = lw.filter(function (c) { return c && c.week != null; })[0];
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
  /* The scoreboard often lists the line with no spread or total price, so
     every game whose quote is incomplete (or not from DraftKings) reads its
     per-event DraftKings quote. */
  const missing = events.filter(function (e) {
    return !oddsComplete(e.odds) || !isDkOdds(e.odds);
  })
    .sort(function (a, b) {
      const ra = prio[a.status.state] == null ? 2 : prio[a.status.state];
      const rb = prio[b.status.state] == null ? 2 : prio[b.status.state];
      return ra - rb;
    })
    .slice(0, day ? 120 : 80);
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
      const list = map[e.id];
      if (!list || !list.length) return;
      const best = list.filter(isDkOdds)[0] || list[0];
      e.odds = mergeOdds(e.odds, best);
      e.oddsAll = list.slice(0, 5);
      e.oddsAll[0] = e.odds;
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
        const list = f.items.filter(isDkOdds);
        const freshPick = list[0] || f.items[0];
        e.odds = mergeOdds(e.odds, freshPick);
        e.oddsAll = f.items.slice(0, 5);
        e.oddsAll[0] = e.odds;
      });
    });
  }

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
    /* Only report a slow weather phase; a normal 0ms lookup is not an error
       and repeating it on every poll filled the server log. */
    const wxCost = Date.now() - wxAt;
    if (wxCost > 1500) console.log('[wx] ' + Object.keys(byId).length + '/' + wxWanted.length +
      ' readings in ' + wxCost + 'ms');
  }

  /* Live games first, then up next, then finals. Inside each group the league
     order wins, so a mixed list such as the ticker keeps pro games ahead of
     college games on every poll. */
  const rank = { live: 0, up: 1, final: 2 };
  const leagueOrder = {};
  LEAGUES.forEach(function (l, i) { leagueOrder[l.id] = i; });
  events.sort(function (a, b) {
    if (rank[a.status.state] !== rank[b.status.state]) return rank[a.status.state] - rank[b.status.state];
    const la = leagueOrder[a.league] == null ? LEAGUES.length : leagueOrder[a.league];
    const lb = leagueOrder[b.league] == null ? LEAGUES.length : leagueOrder[b.league];
    if (la !== lb) return la - lb;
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

/* Real multi-book main lines for the slip's overall odds by book. TheRundown's
   keyless public snapshot exposes DraftKings (19), BetMGM (22) and FanDuel
   (23) moneyline, handicap and total prices with a 10-minute delay. It does
   not carry player props, alternate lines or futures, so those legs stay on
   the DraftKings feed and no other book's price is guessed. */
const RUNDOWN_SPORT_IDS = { cfb: 1, nfl: 2, mlb: 3, nba: 4, cbb: 5, nhl: 6, soccer: 10 };
const RUNDOWN_BOOK_AFF = { fd: '23', mgm: '22', dk: '19' };
const RUNDOWN_BOOK_ORDER = ['fd', 'mgm', 'dk'];

function rundownPrice(prices, aff) {
  if (!prices || !prices[aff]) return null;
  const p = num(prices[aff].price);
  if (p == null || p === 0 || Math.abs(p - 0.0001) < 0.00001) return null;
  return Math.round(p);
}

function normRundownPublic(data, leagueId) {
  const meta = (data && data.meta) || {};
  const delay = Number(meta.delay_seconds) || 600;
  const events = [];
  (data && data.events || []).forEach(function (e) {
    const teams = e.teams_normalized || [];
    const away = teams.filter(function (t) { return t.is_away; })[0] || null;
    const home = teams.filter(function (t) { return t.is_home; })[0] || null;
    if (!away || !home) return;
    const row = {
      id: String(e.event_id || ''), date: e.event_date || '',
      awayAbbr: away.abbreviation || '', homeAbbr: home.abbreviation || '',
      awayName: [away.name, away.mascot].filter(Boolean).join(' '),
      homeName: [home.name, home.mascot].filter(Boolean).join(' '),
      books: {}
    };
    RUNDOWN_BOOK_ORDER.forEach(function (bid) {
      row.books[bid] = { ml: {}, spreads: [], totals: [] };
    });
    (e.markets || []).forEach(function (m) {
      if (Number(m.period_id || 0) !== 0) return;
      const mid = Number(m.market_id);
      if (mid !== 1 && mid !== 2 && mid !== 3) return;
      (m.participants || []).forEach(function (p) {
        (p.lines || []).forEach(function (ln) {
          RUNDOWN_BOOK_ORDER.forEach(function (bid) {
            const aff = RUNDOWN_BOOK_AFF[bid];
            const price = rundownPrice(ln.prices, aff);
            if (price == null) return;
            const target = row.books[bid];
            if (mid === 1) {
              const side = (away.team_id != null && String(p.id) === String(away.team_id)) ? 'away'
                : ((home.team_id != null && String(p.id) === String(home.team_id)) ? 'home' : null);
              if (side) target.ml[side] = price;
            } else if (mid === 2) {
              const side = (away.team_id != null && String(p.id) === String(away.team_id)) ? 'away'
                : ((home.team_id != null && String(p.id) === String(home.team_id)) ? 'home' : null);
              const line = num(ln.value);
              if (!side || line == null) return;
              if (target.spreads.some(function (x) { return x.side === side && x.line === line; })) return;
              target.spreads.push({ side: side, line: line, price: price, main: !!(ln.prices[aff] && ln.prices[aff].is_main_line) });
            } else {
              const name = String(p.name || '').toLowerCase();
              const side = name.indexOf('over') === 0 ? 'over' : (name.indexOf('under') === 0 ? 'under' : null);
              const line = num(ln.value);
              if (!side || line == null) return;
              if (target.totals.some(function (x) { return x.side === side && x.line === line; })) return;
              target.totals.push({ side: side, line: line, price: price, main: !!(ln.prices[aff] && ln.prices[aff].is_main_line) });
            }
          });
        });
      });
    });
    events.push(row);
  });
  return {
    league: leagueId, supported: true, asOf: meta.as_of || '', delaySeconds: delay,
    books: RUNDOWN_BOOK_ORDER.map(function (bid) {
      return { id: bid, delaySeconds: delay };
    }),
    events: events
  };
}

/* Convert a prediction-market or exchange ask price (cents on the dollar) to
   American odds. Invalid prices return null so a missing quote stays blank. */
function americanFromProbability(p) {
  p = Number(p);
  if (!isFinite(p) || p <= 0 || p >= 1) return null;
  return p >= 0.5 ? -Math.round(100 * p / (1 - p)) : Math.round(100 * (1 - p) / p);
}
function probability(v) {
  const p = Number(v);
  return isFinite(p) && p > 0 && p < 1 ? p : null;
}
function addUniqueLine(list, side, line, price) {
  if (!side || line == null || !isFinite(line) || price == null || !isFinite(price) || price === 0) return;
  if (list.some(function (x) { return x.side === side && Math.abs(Number(x.line) - line) < 0.01; })) return;
  list.push({ side: side, line: line, price: Math.round(price) });
}

/* Novig exchange: keyless public catalog. Each outcome lists its best bid;
   the taker price for one side is 1 minus the best bid on the other side.
   Pregame trading has no fee; live asks are shown before any live fee. */
const NOVIG_LEAGUES = { nba: 'NBA', nfl: 'NFL', nhl: 'NHL', mlb: 'MLB', cfb: 'NCAAF', cbb: 'NCAAB' };
async function fetchNovigOdds(leagueId) {
  const code = NOVIG_LEAGUES[leagueId];
  if (!code) return { events: [] };
  const base = 'https://api.novig.com/v3/public/catalog';
  const q = function (path, extra) {
    return fetchJson(base + path + '?league=' + encodeURIComponent(code) + extra, 12000).catch(function () { return { items: [] }; });
  };
  const [evRes, moneyRes, spreadRes, totalRes] = await Promise.all([
    q('/events', '&limit=200'),
    q('/markets', '&marketType=MONEY&limit=1000'),
    q('/markets', '&marketType=SPREAD&limit=1000'),
    q('/markets', '&marketType=TOTAL&limit=1000')
  ]);
  const rows = [], byId = {};
  (evRes.items || []).forEach(function (e) {
    const desc = String(e.description || '');
    const ix = desc.lastIndexOf(' @ ');
    if (ix < 0) return;
    const row = {
      id: String(e.eventId || ''), date: e.startsTs ? new Date(e.startsTs).toISOString() : '',
      awayAbbr: '', homeAbbr: '',
      awayName: desc.slice(0, ix).trim(), homeName: desc.slice(ix + 3).trim(),
      ml: {}, spreads: [], totals: []
    };
    byId[row.id] = row;
    rows.push(row);
  });
  function outcomeAsk(outs, i) {
    const other = outs[i === 0 ? 1 : 0];
    const bid = probability(other && other.bid && other.bid.price);
    if (bid == null) return null;
    return americanFromProbability(1 - bid);
  }
  function outcomeSide(o, kind) {
    const raw = String(o && o.side || '').toUpperCase();
    if (kind === 'TOTAL') {
      if (raw === 'OVER' || /^over\b/i.test(o.name || '')) return 'over';
      if (raw === 'UNDER' || /^under\b/i.test(o.name || '')) return 'under';
      return '';
    }
    if (raw === 'HOME') return 'home';
    if (raw === 'AWAY') return 'away';
    return '';
  }
  function process(markets, kind) {
    (markets || []).forEach(function (m) {
      if (m.status && m.status !== 'OPEN') return;
      const row = byId[m.eventId];
      if (!row) return;
      const outs = m.outcomes || [];
      if (outs.length < 2) return;
      outs.forEach(function (o, i) {
        const side = outcomeSide(o, kind);
        const price = outcomeAsk(outs, i);
        if (!side || price == null) return;
        if (kind === 'MONEY') {
          row.ml[side] = price;
          if (side === 'away' && !row.awayAbbr && o.name) row.awayAbbr = String(o.name);
          if (side === 'home' && !row.homeAbbr && o.name) row.homeAbbr = String(o.name);
        } else if (kind === 'SPREAD') {
          const mm = String(o.name || '').match(/([+-]\d+(?:\.\d+)?)\s*$/);
          const line = mm ? Number(mm[1]) : null;
          addUniqueLine(row.spreads, side, line, price);
        } else {
          const mm = String(o.name || '').match(/(\d+(?:\.\d+)?)\s*$/);
          const line = num(m.strike) != null ? num(m.strike) : (mm ? Number(mm[1]) : null);
          addUniqueLine(row.totals, side, line, price);
        }
      });
    });
  }
  process(moneyRes.items, 'MONEY');
  process(spreadRes.items, 'SPREAD');
  process(totalRes.items, 'TOTAL');
  return {
    events: rows.filter(function (r) { return r.ml.away != null || r.ml.home != null || r.spreads.length || r.totals.length; })
  };
}

/* Polymarket Gamma public markets: executable ask for outcome one, and
   1 minus the best bid for the other side of the binary market. */
const POLY_TAGS = { nba: '745', nfl: '450', nhl: '899', mlb: '100381', cfb: '100351', cbb: '102114' };
function polyDate(raw) {
  if (!raw) return '';
  const d = new Date(String(raw).trim().replace(' ', 'T').replace(/\+00$/, '+00:00'));
  return isFinite(d.getTime()) ? d.toISOString() : '';
}
function polyEventSlug(m) {
  const e = m && m.events && m.events[0];
  let slug = typeof e === 'string' ? e : (e && e.slug) || (m && m.eventSlug) || '';
  return String(slug || '').replace(/-(?:more-markets|player-props|halftime-result)$/, '');
}
async function fetchPolyMarkets(tag, type, maxPages) {
  let out = [], cursor = '';
  for (let page = 0; page < maxPages; page++) {
    const url = 'https://gamma-api.polymarket.com/markets/keyset?closed=false&sports_market_types=' + type +
      '&tag_id=' + tag + '&limit=100&order=endDate&ascending=true' + (cursor ? '&after_cursor=' + encodeURIComponent(cursor) : '');
    const data = await fetchJson(url, 15000).catch(function () { return null; });
    const arr = (data && data.markets) || [];
    out = out.concat(arr);
    cursor = data && data.next_cursor;
    if (!cursor || arr.length < 100) break;
    const last = arr[arr.length - 1];
    const lastT = polyDate(last && last.gameStartTime);
    if (lastT && new Date(lastT).getTime() > Date.now() + 72 * 3600 * 1000) break;
  }
  return out;
}
async function fetchPolyOdds(leagueId) {
  const tag = POLY_TAGS[leagueId];
  if (!tag) return { events: [] };
  const [ml, spreads, totals] = await Promise.all([
    fetchPolyMarkets(tag, 'moneyline', 1),
    fetchPolyMarkets(tag, 'spreads', 3),
    fetchPolyMarkets(tag, 'totals', 3)
  ]);
  const rows = {}, list = [];
  const now = Date.now();
  function inWindow(m) {
    const t = Date.parse(polyDate(m && m.gameStartTime));
    return isFinite(t) && t >= now - 24 * 3600 * 1000 && t <= now + 72 * 3600 * 1000;
  }
  function ensureRow(m, outs) {
    const slug = polyEventSlug(m);
    if (!slug) return null;
    if (rows[slug]) return rows[slug];
    const row = {
      id: slug, date: polyDate(m.gameStartTime), awayAbbr: '', homeAbbr: '',
      awayName: outs && outs.length ? String(outs[0] || '') : '',
      homeName: outs && outs.length ? String(outs[1] || '') : '',
      ml: {}, spreads: [], totals: []
    };
    rows[slug] = row;
    list.push(row);
    return row;
  }
  ml.forEach(function (m) {
    if (!inWindow(m)) return;
    const outs = (function (v) { try { return JSON.parse(v || '[]'); } catch (e) { return []; } })(m.outcomes);
    if (outs.length !== 2) return;
    const ask0 = probability(m.bestAsk), bid0 = probability(m.bestBid);
    if (ask0 == null || bid0 == null) return;
    const ask1 = 1 - bid0;
    const p0 = americanFromProbability(ask0), p1 = americanFromProbability(ask1);
    if (p0 == null || p1 == null) return;
    const row = ensureRow(m, outs);
    if (!row) return;
    row.ml.away = p0;
    row.ml.home = p1;
  });
  spreads.forEach(function (m) {
    if (!inWindow(m)) return;
    const outs = (function (v) { try { return JSON.parse(v || '[]'); } catch (e) { return []; } })(m.outcomes);
    const line = num(m.line);
    if (outs.length !== 2 || line == null) return;
    const ask0 = probability(m.bestAsk), bid0 = probability(m.bestBid);
    if (ask0 == null || bid0 == null) return;
    const p0 = americanFromProbability(ask0), p1 = americanFromProbability(1 - bid0);
    if (p0 == null || p1 == null) return;
    const row = ensureRow(m, outs);
    if (!row) return;
    addUniqueLine(row.spreads, 'away', line, p0);
    addUniqueLine(row.spreads, 'home', -line, p1);
  });
  totals.forEach(function (m) {
    if (!inWindow(m)) return;
    const slug = polyEventSlug(m);
    const line = num(m.line);
    if (!slug || line == null) return;
    const ask0 = probability(m.bestAsk), bid0 = probability(m.bestBid);
    if (ask0 == null || bid0 == null) return;
    const pOver = americanFromProbability(ask0), pUnder = americanFromProbability(1 - bid0);
    if (pOver == null || pUnder == null) return;
    const row = rows[slug];
    if (!row) return;
    addUniqueLine(row.totals, 'over', line, pOver);
    addUniqueLine(row.totals, 'under', line, pUnder);
  });
  return { events: list.filter(function (r) { return r.ml.away != null || r.ml.home != null || r.spreads.length || r.totals.length; }) };
}

/* Kalshi public trade API. Game markets give yes asks for each team; spread
   markets are "Team wins by over X" binaries, so YES is Team -X and NO is the
   opponent +X; total markets are Over with NO as Under. All asks are before
   Kalshi trading fees. */
const KALSHI_SERIES = {
  nba: { game: 'KXNBAGAME', spread: 'KXNBASPREAD', total: 'KXNBATOTAL' },
  nfl: { game: 'KXNFLGAME', spread: 'KXNFLSPREAD', total: 'KXNFLTOTAL' },
  nhl: { game: 'KXNHLGAME', spread: 'KXNHLSPREAD', total: 'KXNHLTOTAL' },
  mlb: { game: 'KXMLBGAME', spread: 'KXMLBSPREAD', total: 'KXMLBTOTAL' },
  cfb: { game: 'KXNCAAFGAME', spread: 'KXNCAAFSPREAD', total: 'KXNCAAFTOTAL' },
  cbb: { game: 'KXNCAAMBGAME', spread: 'KXNCAAMBSPREAD', total: 'KXNCAAMBTOTAL' }
};
function kalshiGroup(ticker) {
  const s = String(ticker || '');
  const i = s.indexOf('-');
  return i >= 0 ? s.slice(i + 1) : s;
}
function kalshiSide(row, m) {
  const suffix = String(m && m.ticker || '').split('-').pop().replace(/\d+$/, '').toUpperCase();
  const aAb = String(row.awayAbbr || '').toUpperCase(), hAb = String(row.homeAbbr || '').toUpperCase();
  if (suffix && suffix === aAb) return 'away';
  if (suffix && suffix === hAb) return 'home';
  const txt = (String(m.title || '') + ' ' + String(m.yes_sub_title || '')).toLowerCase();
  const a = String(row.awayName || '').toLowerCase(), h = String(row.homeName || '').toLowerCase();
  if (a && txt.indexOf(a) === 0) return 'away';
  if (h && txt.indexOf(h) === 0) return 'home';
  const as = a && txt.indexOf(a) >= 0, hs = h && txt.indexOf(h) >= 0;
  if (as && !hs) return 'away';
  if (hs && !as) return 'home';
  return '';
}
async function fetchKalshiOdds(leagueId) {
  const set = KALSHI_SERIES[leagueId];
  if (!set) return { events: [] };
  const url = function (series) {
    return 'https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=' + series +
      '&status=open&limit=200&with_nested_markets=true';
  };
  const [gameRes, spreadRes, totalRes] = await Promise.all([
    fetchJson(url(set.game), 12000).catch(function () { return { events: [] }; }),
    fetchJson(url(set.spread), 12000).catch(function () { return { events: [] }; }),
    fetchJson(url(set.total), 12000).catch(function () { return { events: [] }; })
  ]);
  const rows = {}, list = [];
  function rowFor(e) {
    const key = kalshiGroup(e && e.event_ticker);
    if (!key) return null;
    if (rows[key]) return rows[key];
    const title = String(e.title || '').split(':')[0];
    const parts = title.split(/\s+vs\.?\s+/i);
    const sub = String(e.sub_title || '');
    const abbrs = sub.replace(/\s*\([^)]*\)\s*$/, '').split(/\s+vs\.?\s+/i);
    const first = (e.markets || [])[0] || {};
    const when = first.occurrence_datetime || first.expected_expiration_time || '';
    const row = {
      id: set.game + '-' + key, date: when ? new Date(when).toISOString() : '',
      awayAbbr: abbrs[0] || '', homeAbbr: abbrs[1] || '',
      awayName: parts[0] || '', homeName: parts[1] || '',
      ml: {}, spreads: [], totals: []
    };
    rows[key] = row;
    list.push(row);
    return row;
  }
  (gameRes.events || []).forEach(function (e) {
    const row = rowFor(e);
    if (!row) return;
    (e.markets || []).forEach(function (m) {
      const ask = probability(m.yes_ask_dollars);
      if (ask == null) return;
      const price = americanFromProbability(ask);
      const side = kalshiSide(row, m);
      if (price != null && side) row.ml[side] = price;
    });
  });
  (spreadRes.events || []).forEach(function (e) {
    const row = rowFor(e);
    if (!row) return;
    (e.markets || []).forEach(function (m) {
      const line = Math.abs(num(m.floor_strike));
      if (!isFinite(line) || line <= 0) return;
      const side = kalshiSide(row, m);
      if (!side) return;
      const yesAsk = probability(m.yes_ask_dollars), noAsk = probability(m.no_ask_dollars);
      if (yesAsk != null) addUniqueLine(row.spreads, side, -line, americanFromProbability(yesAsk));
      if (noAsk != null) addUniqueLine(row.spreads, side === 'away' ? 'home' : 'away', line, americanFromProbability(noAsk));
    });
  });
  (totalRes.events || []).forEach(function (e) {
    const row = rowFor(e);
    if (!row) return;
    (e.markets || []).forEach(function (m) {
      const line = num(m.floor_strike);
      if (line == null) return;
      const overAsk = probability(m.yes_ask_dollars), underAsk = probability(m.no_ask_dollars);
      if (overAsk != null) addUniqueLine(row.totals, 'over', line, americanFromProbability(overAsk));
      if (underAsk != null) addUniqueLine(row.totals, 'under', line, americanFromProbability(underAsk));
    });
  });
  return {
    events: list.filter(function (r) { return r.ml.away != null || r.ml.home != null || r.spreads.length || r.totals.length; })
  };
}

/* FanDuel public web feed. Event lists come from the public content page and
   the per-event popular tab carries FanDuel's real player prop lines. The
   event id is only used on the server to read one game's markets. */
const FD_APP_KEY = 'FhMFpcPWXMeyZxOx';
const FD_API_BASE = 'https://sbapi.nj.sportsbook.fanduel.com/api';
const FD_PAGE_IDS = { nba: 'nba', nfl: 'nfl', nhl: 'nhl', mlb: 'mlb', cfb: 'ncaaf', cbb: 'ncaab' };

async function fanDuelJson(url, timeout) {
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      'accept': 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      'origin': 'https://sportsbook.fanduel.com',
      'referer': 'https://sportsbook.fanduel.com/'
    },
    signal: AbortSignal.timeout(timeout || 15000)
  });
  if (!res.ok) throw new Error('FanDuel upstream ' + res.status);
  const text = await res.text();
  if (text.charAt(0) !== '{' && text.charAt(0) !== '[') throw new Error('FanDuel returned non-JSON');
  return JSON.parse(text);
}
function fdTeamName(raw) {
  return String(raw || '').replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+/g, ' ').trim();
}
function fdEventsFromPage(data) {
  const events = (data && data.attachments && data.attachments.events) || {};
  const rows = [];
  Object.keys(events).forEach(function (key) {
    const e = events[key];
    const parts = String(e && e.name || '').split(' @ ');
    if (parts.length !== 2) return;
    rows.push({
      id: String(e.eventId || key), date: e.openDate || '',
      awayAbbr: '', homeAbbr: '',
      awayName: fdTeamName(parts[0]), homeName: fdTeamName(parts[1])
    });
  });
  return rows;
}
async function fetchFanDuelEvents(leagueId) {
  const pageId = FD_PAGE_IDS[leagueId];
  if (!pageId) return { events: [], updated: '' };
  return cached('fdpage:' + leagueId, 60000, async function () {
    const data = await fanDuelJson(FD_API_BASE + '/content-managed-page?page=CUSTOM&customPageId=' + encodeURIComponent(pageId) +
      '&_ak=' + FD_APP_KEY + '&timezone=America%2FNew_York', 15000);
    return { events: fdEventsFromPage(data), updated: new Date().toISOString() };
  });
}

async function apiBookOdds(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  return cached('bookodds:' + lg.id, 60000, async function () {
    const sid = RUNDOWN_SPORT_IDS[lg.id];
    const [rd, fd, novig, poly, kalshi] = await Promise.all([
      sid ? fetchJson('https://therundown.io/api/v2/public/odds/' + sid, 12000)
        .then(function (d) { return normRundownPublic(d, lg.id); }).catch(function () { return null; }) : Promise.resolve(null),
      fetchFanDuelEvents(lg.id).catch(function () { return null; }),
      fetchNovigOdds(lg.id).catch(function () { return null; }),
      fetchPolyOdds(lg.id).catch(function () { return null; }),
      fetchKalshiOdds(lg.id).catch(function () { return null; })
    ]);
    const base = rd || { league: lg.id, supported: false, asOf: '', delaySeconds: 600, books: [], events: [] };
    base.league = lg.id;
    base.fd = fd || { events: [], updated: '' };
    base.novig = novig || { events: [] };
    base.poly = poly || { events: [] };
    base.kalshi = kalshi || { events: [] };
    base.books = (base.books || []).concat([
      { id: 'novig', delaySeconds: 0 }, { id: 'poly', delaySeconds: 0 }, { id: 'kalshi', delaySeconds: 0 }
    ]);
    return base;
  });
}

async function apiGame(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const id = String(query.id || '');
  if (!id) throw httpError(400, 'missing id');
  const key = 'game:' + lg.id + ':' + id;
  /* Below the client's 2s game poll, so an open game always gets a fresh
     score, clock and live line rather than a cached one. */
  return cached(key, 1500, async function () {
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
      odds: pick.length ? pick[0] : null,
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
/* A graded line is final, but a blank one is not: ESPN publishes the closing
   odds shortly after the whistle, so a game priced too early is asked again
   rather than staying blank for the life of the process. */
const LINE_RETRY_MS = 5 * 60 * 1000;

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
  /* A line that was found is kept; a blank answer is only trusted for a few
     minutes, because the feed can still be settling a game that just ended. */
  if (hit && (hit.value || Date.now() - hit.at < LINE_RETRY_MS)) {
    /* Refresh the entry so a long season page does not evict its own games. */
    lineCache.delete(key);
    lineCache.set(key, hit);
    return hit.p;
  }
  const entry = { at: Date.now(), value: undefined, p: null };
  entry.p = oddsFor(lg, id, { raw: true }).then(function (items) {
    const o = (items && items[0]) || null;
    entry.value = o ? {
      provider: o.provider || 'ESPN',
      details: o.details || null,
      awaySpread: o.awaySpread,
      homeSpread: o.homeSpread,
      total: o.total,
      open: o.open || null
    } : null;
    return entry.value;
  }).catch(function () {
    lineCache.delete(key);
    return null;
  });
  lineCache.set(key, entry);
  pruneLines();
  return entry.p;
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

/* ------------------------------------------------ betting tab breakdown */

/* How far a closing total actually travels depends on the sport: two points is
   a real move in football, ten in basketball, half a goal in hockey. */
const TOTAL_STEP = { football: 2, basketball: 10, baseball: 1, hockey: 0.5, soccer: 0.5 };

/* A one-score game is decided by a possession, so the threshold follows the
   sport's own scoring, not a single fixed number. */
const ONE_SCORE = { football: 8, basketball: 5 };

function numLabel(n, step) {
  const v = step < 1 ? Number(n).toFixed(1) : String(Math.round(n));
  return v.replace(/\.0$/, '');
}

/* Cover state as one word, so the strip tile, the split tally and the totals
   tally all read the same three-state answer (a whole number can push). */
function bettingCover(g) {
  if (!g.lineResult) return null;
  if (g.myCover === true) return 'cover';
  if (g.myCover === false) return 'miss';
  return g.myLine != null ? 'push' : null;
}

/* The last ten completed games with the closing number each was graded
   against, plus the next games, which have no close yet and are drawn as
   pending rather than left out of the strip. */
function bettingStrip(done, upcoming, league) {
  const rows = done.slice(0, 10).map(function (g) {
    return {
      id: g.id,
      date: g.date || null,
      home: !!g.home,
      abbr: (g.opp && (g.opp.abbr || g.opp.name)) || '',
      logo: (g.opp && g.opp.logo) || null,
      league: league,
      line: g.myLine != null ? g.myLine : null,
      cover: bettingCover(g)
    };
  });
  /* A game whose opponent is still undecided (a playoff place, a TBD slot) has
     no mark to draw, so it would be an empty ring on the strip. */
  (upcoming || []).filter(function (g) { return g.opp && (g.opp.abbr || g.opp.name); })
    .slice(0, 2).forEach(function (g) {
    rows.push({
      id: g.id,
      date: g.date || null,
      home: !!g.home,
      abbr: (g.opp && (g.opp.abbr || g.opp.name)) || '',
      logo: (g.opp && g.opp.logo) || null,
      league: league,
      line: null,
      cover: null,
      pending: true,
      state: g.state || 'up'
    });
  });
  return rows;
}

/* Situational splits. The count next to each situation is the number of graded
   games in it, so the column adds up to the graded total and nothing is padded
   with games that never had a close. */
function bettingSplits(done, league) {
  const oneScore = ONE_SCORE[league.sport] || 1;
  const rows = [
    ['all', 'All games', done],
    ['home', 'Home', done.filter(function (g) { return g.home; })],
    ['away', 'Away', done.filter(function (g) { return !g.home; })],
    ['fav', 'Favourite', done.filter(function (g) { return g.lineResult && g.myLine != null && g.myLine < 0; })],
    ['dog', 'Underdog', done.filter(function (g) { return g.lineResult && g.myLine != null && g.myLine > 0; })],
    ['close', 'One-score', done.filter(function (g) {
      return g.mineScore != null && g.oppScore != null &&
        Math.abs(Number(g.mineScore) - Number(g.oppScore)) <= oneScore;
    })]
  ];
  return rows.map(function (r) {
    const t = atsSummary(r[2]);
    return {
      key: r[0],
      label: r[1],
      games: t.games,
      covers: t.covers,
      misses: t.misses,
      pushes: t.pushes,
      overs: t.overs,
      unders: t.unders,
      ouPushes: t.ouPushes
    };
  });
}

/* Closing totals in fixed buckets, because a season's shape is easier to read
   as a distribution than as a list. A bucket with no games stays on the list at
   zero: hiding it would quietly reshape the season around what is missing. */
function bettingTotals(done, league) {
  const step = TOTAL_STEP[league.sport] || 1;
  const graded = done.filter(function (g) { return g.lineResult && g.line && g.line.total != null; });
  if (!graded.length) return { step: step, buckets: [] };

  const lo = graded.reduce(function (m, g) { return Math.min(m, Number(g.line.total)); }, Infinity);
  const anchor = Math.floor(lo / step) * step;
  const buckets = [];
  for (let i = 0; i < 4; i++) {
    const from = anchor + i * step;
    const to = step >= 1 ? from + step - 1 : from + step;
    buckets.push({
      label: numLabel(from, step) + '–' + numLabel(to, step),
      from: from,
      to: from + step,
      games: 0, overs: 0, unders: 0, pushes: 0
    });
  }
  buckets.push({
    label: numLabel(anchor + 4 * step, step) + '+',
    from: anchor + 4 * step,
    to: Infinity,
    games: 0, overs: 0, unders: 0, pushes: 0
  });

  graded.forEach(function (g) {
    const t = Number(g.line.total);
    let bucket = buckets[buckets.length - 1];
    for (let i = 0; i < buckets.length; i++) {
      if (t >= buckets[i].from && t < buckets[i].to) { bucket = buckets[i]; break; }
    }
    bucket.games += 1;
    if (g.ouResult === 'over') bucket.overs += 1;
    else if (g.ouResult === 'under') bucket.unders += 1;
    else if (g.ouResult === 'push') bucket.pushes += 1;
  });
  return { step: step, buckets: buckets };
}

/* Everything the BETTING tab draws, built from the same graded games the rest of
   the sheet uses, so the strip, the splits and the buckets can never disagree. */
function bettingBreakdown(league, done, upcoming, season) {
  const out = atsSummary(done);
  out.season = season;
  out.played = done.length;
  out.noClose = done.filter(function (g) { return !g.lineResult && g.mineScore != null; }).length;
  out.strip = bettingStrip(done, upcoming, league.id);
  out.splits = bettingSplits(done, league);
  out.totals = bettingTotals(done, league);
  return out;
}

/* --------------------------------------------------- head-to-head history */

/* A matchup panel asks the two team schedules the same question the team page
   already asks, and prices the games through the same closing-line cache, so
   a past result and the number it covered by can never disagree. A schedule
   is the season in progress unless a year is named. */
function teamSchedule(lg, id, season) {
  const key = 'sched:' + lg.id + ':' + id + ':' + (season || 'now');
  return cached(key, 4 * 60 * 60 * 1000, async function () {
    const url = 'https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug +
      '/teams/' + encodeURIComponent(id) + '/schedule' +
      (season ? '?season=' + encodeURIComponent(season) : '');
    const sch = await fetchJson(url, 16000);
    const t = sch.team || {};
    /* A season request answers with the season it was given, while `season`
       stays the season in progress, so the requested year comes first. */
    const year = num(sch.requestedSeason && sch.requestedSeason.year) ||
      num(sch.season && sch.season.year) || null;
    return {
      year: year,
      team: {
        id: String(t.id || id),
        abbr: t.abbreviation || '',
        name: t.shortDisplayName || t.name || '',
        full: t.displayName || '',
        logo: t.logo || (t.logos && t.logos[0] && t.logos[0].href) || null,
        color: color(t.color)
      },
      events: (sch.events || []).map(function (ev) { return teamGameFrom(ev, id); })
    };
  }, { noStale: true });
}

/* One row per completed game, read from one team's side of it but written from
   neither: home and away stay where they were, so the same row feeds the
   meeting list and the selected team's own list. */
function historyRow(g, me) {
  const opp = g.opp || {};
  const mine = { id: String(me.id || ''), abbr: me.abbr || '', name: me.name || '', logo: me.logo || null, color: me.color || null, score: g.mineScore };
  const other = { id: String(opp.id || ''), abbr: opp.abbr || '', name: opp.name || '', logo: opp.logo || null, color: opp.color || null, score: g.oppScore };
  return {
    id: g.id,
    date: g.date || null,
    home: g.home ? mine : other,
    away: g.home ? other : mine,
    won: g.won === true
  };
}

/* Closing lines for the games on show, graded with the shared lineResult. A
   game the feed kept no number for keeps its score and shows no line, which
   is what the panel says rather than inventing one. The same game is listed
   in the meeting list and in each team's own list as three separate rows, so
   the price is applied to every copy of it: pricing one left the others blank
   and quietly shortened the ATS and over/under tallies. */
async function priceHistory(lg, rows) {
  const groups = {};
  rows.forEach(function (r) { (groups[r.id] = groups[r.id] || []).push(r); });
  const ids = Object.keys(groups);
  const lines = {};
  await withDeadline(pool(ids, 8, function (id) {
    return closingLine(lg, id).then(function (o) { if (o) lines[id] = o; });
  }), 12000, null);
  ids.forEach(function (id) {
    const o = lines[id];
    if (!o) return;
    groups[id].forEach(function (r) {
      if (!r.home || !r.away || r.home.score == null || r.away.score == null) return;
      const res = lineResult(o, { score: r.away.score }, { score: r.home.score });
      if (!res) return;
      r.line = o;
      r.totalPoints = res.total;
      r.spread = { away: res.awayLine, home: res.homeLine };
      r.total = res.totalLine;
      r.cover = { away: res.ats ? res.ats.awayCover : null, home: res.ats ? res.ats.homeCover : null };
      r.ou = res.ou ? res.ou.result : null;
    });
  });
  return rows;
}

/* Recent meetings live inside a team schedule, which the feed publishes one
   season at a time, so earlier seasons are read until ten meetings are found
   or the archive runs out. Both teams are asked because one schedule can lag
   a day behind the other. */
async function apiMatchup(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const aId = String(query.a || '');
  const bId = String(query.b || '');
  if (!aId || !bId) throw httpError(400, 'missing teams');
  const key = 'matchup:' + lg.id + ':' + aId + ':' + bId;
  return cached(key, 30 * 60 * 1000, async function () {
    const now = await Promise.all([teamSchedule(lg, aId), teamSchedule(lg, bId)]);
    const found = { h2h: [], a: [], b: [] };
    const seen = { h2h: {}, a: {}, b: {} };

    function addRow(bucket, g, me) {
      if (!g || !g.id || g.state !== 'final' || seen[bucket][g.id]) return;
      seen[bucket][g.id] = true;
      found[bucket].push(historyRow(g, me));
    }
    function collect(pair) {
      const a = pair[0];
      const b = pair[1];
      a.events.forEach(function (g) {
        addRow('a', g, a.team);
        if (String((g.opp || {}).id) === bId) addRow('h2h', g, a.team);
      });
      b.events.forEach(function (g) {
        addRow('b', g, b.team);
        if (String((g.opp || {}).id) === aId) addRow('h2h', g, b.team);
      });
    }
    collect(now);

    const year = now[0].year || now[1].year || null;
    /* A meeting is not on every season schedule, and two clubs can go a few
       seasons without one, so the archive is read back five seasons. Each
       team's own last-ten list is filled from the same reads, so a matchup in
       the first weeks of a season still shows ten games for both clubs. */
    const SEASONS_BACK = 5;
    for (let back = 1; back <= SEASONS_BACK && year &&
      (found.h2h.length < 10 || found.a.length < 10 || found.b.length < 10); back++) {
      let older;
      try {
        older = await Promise.all([teamSchedule(lg, aId, year - back), teamSchedule(lg, bId, year - back)]);
      } catch (err) {
        console.warn('[matchup] ' + lg.id + ' ' + (year - back) + ' failed: ' + ((err && err.message) || err));
        break;
      }
      /* A season the archive does not hold answers empty; nothing older will
         be there either. */
      if (!older[0].events.length && !older[1].events.length) break;
      collect(older);
    }

    const recent = function (list) {
      return list.sort(function (x, y) { return new Date(y.date || 0) - new Date(x.date || 0); });
    };
    const out = {
      league: lg.id,
      a: now[0].team,
      b: now[1].team,
      season: year,
      h2h: recent(found.h2h).slice(0, 10),
      aGames: recent(found.a).slice(0, 10),
      bGames: recent(found.b).slice(0, 10)
    };
    await priceHistory(lg, out.h2h.concat(out.aGames).concat(out.bGames));
    return out;
  });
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
        out.betting = bettingBreakdown(lg, done, up.slice(0, 2), out.season);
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
    /* The standings rows carry no team colour, so the team list is fetched
       alongside them and merged in. It is optional: a failed call leaves the
       default colour in place. */
    const pair = await Promise.all([
      fetchJson(url, 12000),
      fetchJson('https://site.api.espn.com/apis/site/v2/sports/' + lg.sport + '/' + lg.slug + '/teams?limit=100', 12000)
        .catch(function () { return null; })
    ]);
    const data = pair[0];
    const tint = {};
    ((pair[1] && pair[1].sports && pair[1].sports[0] && pair[1].sports[0].leagues &&
      pair[1].sports[0].leagues[0] && pair[1].sports[0].leagues[0].teams) || []).forEach(function (x) {
      const t = (x && x.team) || {};
      if (t.id && t.color) tint[String(t.id)] = '#' + String(t.color).replace(/^#/, '');
    });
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
              color: tint[String(team.id || '')] || color(team.color)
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

/* College Football Playoff bracket. ESPN posts every playoff game on the
   postseason scoreboard, and each game's note headline names its round. Games
   that are still waiting on an earlier result arrive with a TBD team, so the
   whole bracket can be drawn before it is played. */
const CFP_ROUNDS = [
  { key: 'first', label: 'First Round', match: /first round/i },
  { key: 'quarter', label: 'Quarterfinals', match: /quarterfinal/i },
  { key: 'semi', label: 'Semifinals', match: /semifinal/i },
  { key: 'final', label: 'National Championship', match: /national championship/i }
];

async function apiCfbBracket() {
  const url = 'https://site.api.espn.com/apis/site/v2/sports/football/college-football/scoreboard?seasontype=3&limit=100';
  return cached('cfb:bracket', 300000, async function () {
    const data = await fetchJson(url, 15000);
    const events = data.events || [];
    const rounds = CFP_ROUNDS.map(function (r) { return { key: r.key, label: r.label, games: [] }; });

    events.forEach(function (e) {
      const comp = e.competitions && e.competitions[0];
      if (!comp) return;
      const note = (comp.notes && comp.notes[0] && comp.notes[0].headline) || '';
      const idx = CFP_ROUNDS.findIndex(function (r) { return r.match.test(note); });
      if (idx < 0) return;

      const teams = (comp.competitors || []).map(function (c) {
        const t = c.team || {};
        const known = t.shortDisplayName && t.abbreviation && t.abbreviation !== 'TBD';
        return {
          id: String(t.id || ''),
          abbr: known ? t.abbreviation : '',
          name: known ? (t.shortDisplayName || t.name || '') : 'TBD',
          full: known ? (t.displayName || t.name || '') : 'To be decided',
          /* Playoff rows carry no logo list, so fall back to ESPN's college
             mark for that team id. */
          logo: known ? ((t.logos && t.logos[0] && t.logos[0].href) ||
            (t.id ? 'https://a.espncdn.com/i/teamlogos/ncaa/500/' + String(t.id) + '.png' : null)) : null,
          color: known ? color(t.color) : null,
          score: c.score != null && c.score !== '' ? String(c.score) : null,
          winner: !!c.winner,
          home: c.homeAway === 'home',
          /* Playoff rows carry the CFP seed in curatedRank (1 to 12); other
             bowl games carry a poll rank there, so only ranks that are part
             of a real bracket are kept. */
          seed: known && c.curatedRank && c.curatedRank.current > 0 && c.curatedRank.current < 13
            ? c.curatedRank.current : null,
          known: !!known
        };
      });

      /* "... Quarterfinal at the Vrbo Fiesta Bowl" carries the bowl name. */
      const bowl = (note.match(/ at the (.+)$/i) || [])[1] || '';
      rounds[idx].games.push({
        id: String(e.id),
        bowl: bowl.replace(/ Presented by .*$/i, ''),
        date: e.date || '',
        state: (e.status && e.status.type && e.status.type.state) || 'pre',
        detail: (e.status && e.status.type && e.status.type.detail) || '',
        clock: (e.status && e.status.displayClock) || '',
        teams: teams
      });
    });

    rounds.forEach(function (r) {
      r.games.sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); });
    });
    const filled = rounds.filter(function (r) { return r.games.length; });
    return {
      season: (data.season && (data.season.displayName || data.season.year)) || '',
      rounds: filled,
      games: filled.reduce(function (n, r) { return n + r.games.length; }, 0)
    };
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
  const limit = Math.max(10, Math.min(82, parseInt(query.log, 10) || 10));
  const key = 'player:' + lg.id + ':' + id + ':' + limit;
  return cached(key, 300000, async function () {
    const base = 'https://site.web.api.espn.com/apis/common/v3/sports/' + lg.sport + '/' + lg.slug + '/athletes/' + encodeURIComponent(id);
    const out = { id: id, league: lg.id, labels: [], seasons: [], totals: null, games: null, gameLabels: [], bio: null };
    let statsOk = false, logOk = false;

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
      statsOk = true;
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
        out.games = events.slice(0, limit).map(function (e) {
          const meta = evs[e.eventId] || evs[String(e.eventId)] || {};
          const opp = meta.opponent || {};
          return {
            eventId: e.eventId,
            date: meta.gameDate || '',
            opponent: opp.abbreviation || opp.displayName || '',
            opponentId: opp.id || '',
            result: meta.gameResult || '',
            score: meta.score || '',
            homeAway: meta.atVs === '@' ? 'away' : (meta.atVs === 'vs' ? 'home' : ''),
            stats: e.stats || []
          };
        }).filter(function (g) { return g.stats && g.stats.length; });
        if (!out.games.length) out.games = null;
      }
      logOk = true;
    } catch (e) {
      out.logError = e.message;
    }

    if (!out.seasons.length && !(out.games && out.games.length)) {
      if (!statsOk || !logOk) {
        throw new Error(out.statsError || out.logError || 'no stats published for this athlete');
      }
      /* A rostered player can have no published averages or game log yet.
         That is an empty page, not a server error. Keep the bio and team so
         the player sheet and the team link still work. */
      out.noStats = true;
      try {
        const bio = await fetchJson(base, 9000);
        const a = (bio && bio.athlete) || {};
        out.displayName = a.displayName || a.fullName || '';
        out.position = (a.position && a.position.abbreviation) || '';
        out.jersey = a.jersey || '';
        out.headshot = (a.headshot && a.headshot.href) || '';
        out.teamId = (a.team && a.team.id) ? String(a.team.id) : '';
      } catch (e) {}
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
    .replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(Number(d)); })
    .replace(/\[\d+\]/g, '')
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
   flag cell holds the country, the fighter is the first linked name after it,
   and the record is the first score-shaped cell after the name. The following
   cells hold the movement marker, win streak, last fight and next fight. */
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
    let name = '', nameAt = -1;
    for (let i = 1; i < cells.length; i++) {
      if (/flagicon/i.test(cells[i])) continue;
      const linkRe = /<a\b[^>]*href="\/wiki\/[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
      let link, found = '';
      while ((link = linkRe.exec(cells[i]))) {
        if (/^<a\b[^>]*title="File:/i.test(link[0])) continue;
        const text = ufcText(link[1]);
        if (text) { found = text; break; }
      }
      if (found) { name = found; nameAt = i; break; }
    }
    if (!name) return;
    const flagAlt = /alt="([^"]+)"/i.exec(cells[1] || '');
    let record = '', recordAt = nameAt;
    for (let i = nameAt + 1; i < cells.length; i++) {
      const text = ufcText(cells[i]);
      if (/^\d+\s*[–-]\s*\d+/.test(text)) { record = text; recordAt = i; break; }
    }
    const base = recordAt;
    const moveHtml = cells[base + 1] || '';
    const move = (/title="([^"]+)"/i.exec(moveHtml) || /alt="([^"]+)"/i.exec(moveHtml) || [])[1] || '';
    let nextEvent = ufcText(cells[base + 7] || '');
    if (/^tbd$/i.test(nextEvent)) nextEvent = '';
    out.push({ id: '', name: name, rank: rank, record: record, headshot: null, champion: champion,
      country: flagAlt ? flagAlt[1] : '', move: move, streak: ufcText(cells[base + 2] || ''),
      lastResult: ufcText(cells[base + 3] || ''), lastEvent: ufcText(cells[base + 4] || ''),
      lastOpponent: ufcText(cells[base + 5] || ''), nextEvent: nextEvent });
  });
  return out;
}

function ufcRankSections(html, from, to, gender) {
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
    const tableAt = segment.search(/<table\b/i);
    const table = /<table\b[\s\S]*?<\/table>/i.exec(segment);
    if (!table) return;
    const intro = ufcText(tableAt >= 0 ? segment.slice(0, tableAt) : '');
    const limitM = /Weight limit:\s*(.+?)(?:Rankings released|$)/i.exec(intro);
    const limit = limitM ? limitM[1].split('•')[0].replace(/\s+to\s+/i, '–').replace(/\s+/g, ' ').trim() : '';
    const dateM = /Rankings released on ([A-Z][a-z]+ \d{1,2}, \d{4})/i.exec(intro);
    const fighters = ufcRankRows(table[0]);
    if (!fighters.length) return;
    out.push({ id: ufcSlug(h.label), name: h.label, gender: gender || 'men',
      limit: limit, updated: dateM ? dateM[1] : '', fighters: fighters });
  });
  return out;
}

async function apiUfcRankings() {
  return cached('ufc:rankings', 1800000, async function () {
    const data = await fetchWiki(UFC_RANKINGS_URL, 15000);
    const html = data && data.parse && data.parse.text;
    if (!html) throw new Error('UFC rankings unavailable');
    const menAt = html.search(/id="Men(?:'|&#39;)s_media_rankings"/);
    const womenAt = html.search(/id="Women(?:'|&#39;)s_media_rankings"/);
    const seeAt = html.search(/id="See_also"/);
    if (menAt < 0) throw new Error('UFC rankings unavailable');
    const menEnd = womenAt > menAt ? womenAt : (seeAt > menAt ? seeAt : html.length);
    const men = ufcRankSections(html, menAt, menEnd, 'men');
    const women = womenAt > 0 ? ufcRankSections(html, womenAt, seeAt > womenAt ? seeAt : html.length, 'women') : [];
    const divisions = men.concat(women);
    if (!divisions.length) throw new Error('UFC rankings unavailable');
    const released = /Rankings released on ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(html.slice(menAt, menEnd));
    return {
      source: 'UFC media rankings',
      sourceUrl: 'https://www.ufc.com/rankings',
      updated: released ? released[1] : (divisions[0].updated || ''),
      fetchedAt: Date.now(),
      divisions: divisions
    };
  }, { noStale: true });
}

function ufcHeadshot(id) {
  return id ? 'https://a.espncdn.com/i/headshots/mma/players/full/' + id + '.png' : null;
}
function ufcStance(value) {
  if (!value) return '';
  return typeof value === 'object' ? (value.text || value.name || '') : String(value);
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
    return { id: id, headshot: (hit.image && hit.image.default) || ufcHeadshot(id) };
  });
}

async function apiUfcPhotos(query) {
  const names = String(query.names || '').split('|').map(function (n) { return n.replace(/\s+/g, ' ').trim(); })
    .filter(Boolean).slice(0, 32);
  const photos = {};
  await pool(names, 4, async function (name) {
    const hit = await ufcAthlete(name).catch(function () { return null; });
    if (hit) photos[name] = hit;
  });
  return { source: 'ESPN', photos: photos };
}

function ufcCard(event) {
  const venue = (event.venues && event.venues[0]) || (event.competitions && event.competitions[0] && event.competitions[0].venue) || {};
  /* ESPN lists the preliminary bouts first, so the main event is the last
     competition. Reversing puts the headliner at the top of the card. */
  const fights = (event.competitions || []).slice().reverse().map(function (c) {
    const st = (c.status && c.status.type) || {};
    const broadcast = c.broadcast || ((c.broadcasts || []).map(function (b) {
      return (b.names && b.names.join(', ')) || '';
    }).filter(Boolean)[0] || '');
    const fighters = (c.competitors || []).map(function (p) {
      const a = p.athlete || {};
      const id = String(p.id || a.id || '');
      const flag = a.flag || {};
      return {
        id: id, name: a.displayName || a.fullName || a.name || 'TBA',
        shortName: a.shortName || '',
        record: (p.records && p.records[0] && p.records[0].summary) || '',
        headshot: ufcHeadshot(id), winner: !!p.winner,
        country: flag.alt || '', flag: flag.href || ''
      };
    });
    return {
      id: String(c.id), eventId: String(event.id), date: c.date || event.date,
      division: (c.type && (c.type.text || c.type.abbreviation)) || '',
      state: st.state || '', status: st.description || '', detail: st.detail || st.shortDetail || '',
      round: (c.status && c.status.period) || null, clock: (c.status && c.status.displayClock) || '',
      broadcast: broadcast, fighters: fighters,
      winner: fighters.filter(function (f) { return f.winner; })[0] || null
    };
  });
  const evState = (event.status && event.status.type) || {};
  const broadcast = (fights.filter(function (f) { return f.broadcast; })[0] || {}).broadcast || '';
  return {
    id: String(event.id), name: event.name || 'UFC event', shortName: event.shortName || '',
    date: event.date || null, state: evState.state || '', status: evState.description || '',
    detail: evState.detail || evState.shortDetail || '',
    venue: venue.fullName || venue.name || '', city: (venue.address && venue.address.city) || '',
    region: (venue.address && (venue.address.state || venue.address.country)) || '',
    broadcast: broadcast, fights: fights, mainEvent: fights[0] || null
  };
}

async function ufcEventsData() {
  return cached('ufc:events', 300000, async function () {
    const now = new Date();
    const start = new Date(now.getTime() - 180 * 86400000);
    const end = new Date(now.getTime() + 183 * 86400000);
    const payload = await fetchJson(UFC_SITE + '/scoreboard?dates=' + yyyymmdd(start) + '-' + yyyymmdd(end) + '&limit=100', 15000);
    if (!Array.isArray(payload.events)) throw new Error('UFC schedule unavailable');
    const cards = payload.events.map(ufcCard);
    const upcoming = cards.filter(function (e) {
      return e.state !== 'post' && Date.parse(e.date) >= Date.now() - 6 * 3600000;
    }).sort(function (a, b) { return new Date(a.date) - new Date(b.date); });
    const past = cards.filter(function (e) { return e.state === 'post'; })
      .sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
    return { source: 'ESPN', fetchedAt: Date.now(), through: end.toISOString(),
      events: upcoming, past: past };
  }, { noStale: true });
}

/* The hub list only needs the card and its headliner, so the full undercard
   stays on the server and is sent when an event is opened. */
function compactUfcEvent(e) {
  return {
    id: e.id, name: e.name, shortName: e.shortName, date: e.date, state: e.state,
    status: e.status, detail: e.detail, venue: e.venue, city: e.city, region: e.region,
    broadcast: e.broadcast, fightCount: (e.fights || []).length, mainEvent: e.mainEvent || null
  };
}

async function apiUfcEvents() {
  const data = await ufcEventsData();
  return { source: data.source, fetchedAt: data.fetchedAt, through: data.through,
    events: data.events.map(compactUfcEvent), past: data.past.map(compactUfcEvent) };
}

async function apiUfcEvent(query) {
  const id = ufcId(query.id);
  const data = await ufcEventsData();
  const hit = (data.events || []).concat(data.past || []).filter(function (e) { return e.id === id; })[0];
  if (!hit) throw httpError(404, 'UFC event not found in the current window.');
  return hit;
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
      const opp = f.opponent || {};
      return { eventId: match[1], id: match[2], event: f.name || 'UFC event', date: f.gameDate,
        opponent: opp.displayName || opp.fullName || 'Opponent unavailable',
        opponentId: opp.id ? String(opp.id) : '', opponentHeadshot: ufcHeadshot(opp.id),
        result: f.gameResult || '', method: '', round: null, titleFight: !!f.titleFight };
    }).filter(Boolean).sort(function (a, b) { return new Date(b.date) - new Date(a.date); });
    const stats = (a.statsSummary && a.statsSummary.statistics) || [];
    function statOf(name) {
      const hit = stats.filter(function (s) { return s.name === name; })[0];
      return hit ? (hit.displayValue || '') : '';
    }
    let record = statOf('wins-losses-draws');
    if (!record && history.length) {
      let w = 0, l = 0, d = 0;
      history.forEach(function (f) {
        if (f.result === 'W') w++; else if (f.result === 'L') l++; else if (f.result === 'D') d++;
      });
      record = w + '-' + l + '-' + d;
    }
    let upcoming = null;
    let scheduleError = false;
    try {
      const schedule = await ufcEventsData();
      upcoming = schedule.events.flatMap(function (event) {
        return event.fights.filter(function (fight) {
          return fight.state !== 'post' && fight.fighters.some(function (fighter) { return fighter.id === id; });
        }).map(function (fight) { return { event: event.name, eventId: event.id, fight: fight }; });
      }).sort(function (x, y) { return new Date(x.fight.date) - new Date(y.fight.date); })[0] || null;
    } catch (e) { scheduleError = true; }
    return { id: id, name: a.displayName || a.fullName || '', shortName: a.shortName || '',
      nickname: a.nickname || '', headshot: (a.headshot && a.headshot.href) || ufcHeadshot(id),
      record: record, ko: statOf('tkos-tkoLosses'), sub: statOf('submissions-submissionLosses'),
      division: (a.weightClass && a.weightClass.text) || '',
      country: (a.flag && a.flag.alt) || '', flag: (a.flag && a.flag.href) || '',
      age: a.age || null, height: a.displayHeight || '', weight: a.displayWeight || '',
      reach: a.displayReach || '', stance: ufcStance(a.stance), dob: a.displayDOB || '',
      active: a.active !== false, upcoming: upcoming, scheduleError: scheduleError, history: history };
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
        apiUfcFighter({ id: fighterId }).catch(function () { return null; }),
        fetchJson(base + '/competitions/' + id + '/competitors/' + fighterId + '/statistics', 9000).catch(function () { return null; })
      ]);
      const profile = details[0];
      const categories = details[1] && details[1].splits && details[1].splits.categories || [];
      const stats = [];
      categories.forEach(function (category) { (category.stats || []).forEach(function (stat) {
        if (stat.name && stat.displayValue != null) stats.push({ key: stat.name, label: stat.displayName || stat.name, value: stat.displayValue });
      }); });
      return { id: fighterId, name: (profile && profile.name) || 'Fighter ' + fighterId,
        winner: !!p.winner, headshot: (profile && profile.headshot) || ufcHeadshot(fighterId),
        record: (profile && profile.record) || '', nickname: (profile && profile.nickname) || '',
        country: (profile && profile.country) || '', flag: (profile && profile.flag) || '',
        age: profile && profile.age, height: profile && profile.height, weight: profile && profile.weight,
        reach: profile && profile.reach, stance: profile && profile.stance,
        history: ((profile && profile.history) || []).slice(0, 5), stats: stats };
    }));
    const st = (status && status.type) || {};
    const evVenue = event.venues && event.venues[0];
    let venue = (evVenue && evVenue.fullName) || '';
    if (!venue) venue = (competition.venue && competition.venue.fullName) || '';
    return { id: id, eventId: eventId, event: event.name || 'UFC event', eventShort: event.shortName || '',
      date: competition.date || event.date,
      division: (competition.type && (competition.type.text || competition.type.abbreviation)) || '',
      venue: venue, round: (status && status.period) || null, clock: (status && status.displayClock) || '',
      status: st.description || '', state: st.state || '',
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

/* ------------------------------------------------ DraftKings markets */
/* ESPN's public odds feed files every market under the sportsbook that priced
   it, and provider 100 on ESPN is "Draft Kings". So these numbers ARE
   DraftKings prices: nothing here is modelled or filled in. Two rules keep the
   labels honest. First, an item is only used when its provider really is 100.
   Second, a two-way total must have both prices on one line, and the first
   item is the over — checked against the single-sided milestone markets, where
   "Points 1+" carries exactly the same price as the over of "Total Points
   0.5". A market that fails either rule is left out instead of guessed at.

   The feed is paged at 100 items per page (a busy NBA game runs past 1,200
   items across props, milestones, scorer specials, team totals, quarter and
   half markets). Every page is read so the board carries the full DraftKings
   card, not just the first page. */
const DK_STATS = {
  nba: {
    'total points': ['PTS'], 'total assists': ['AST'], 'total rebounds': ['REB'],
    'total 3-point field goals': ['3PM', '3PT'], 'total steals': ['STL'], 'total blocks': ['BLK']
  },
  nhl: {
    'total points': ['PTS'], 'total assists': ['A'], 'total shots on goal': ['SOG'], 'total saves': ['SV']
  },
  nfl: {
    'total passing yards': ['PYDS'], 'total rushing yards': ['RYDS'], 'total receiving yards': ['RECYDS'],
    'total receptions': ['REC'], 'total carries': ['CAR'], 'total passing touchdowns': ['PTD']
  },
  mlb: {
    'total strikeouts': ['K'], 'total hits': ['H'], 'total bases': ['TB'], 'total home runs': ['HR'],
    'total runs': ['R'], 'total rbis': ['RBI'], 'total stolen bases': ['SB']
  }
};
const DK_PROP_PAGES_MAX = 60;

/* American odds keep their sign when they are shown, so the text is built from
   the number once and reused by every view. */
function americanText(v) {
  if (v == null || !isFinite(v)) return '';
  return v > 0 ? '+' + v : String(v);
}

function dkRefId(ref, kind) {
  const m = String(ref || '').match(new RegExp('\\/' + kind + '\\/(\\d+)'));
  return m ? m[1] : '';
}

/* A missing status means a network failure, timeout or broken JSON. Those and
   a brief 403/408/429/5xx are worth one retry; other answers are final. */
function dkRetryable(err) {
  const status = err && err.status;
  return !status || status === 403 || status === 408 || status === 429 || status >= 500;
}

/* A 404 from the core feed means "this event has no DraftKings prop card",
   which is an empty answer rather than a server error. */
async function dkJson(url, timeout) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': UA,
          'accept': 'application/json, text/plain, */*',
          'accept-language': 'en-US,en;q=0.9',
          'referer': 'https://www.espn.com/'
        },
        signal: AbortSignal.timeout(timeout || 12000)
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        const err = new Error('DraftKings feed unavailable (HTTP ' + res.status + ')');
        err.status = res.status;
        throw err;
      }
      const text = await res.text();
      if (text.charAt(0) !== '{' && text.charAt(0) !== '[') throw new Error('DraftKings feed returned non-JSON');
      return JSON.parse(text);
    } catch (err) {
      if (attempt === 0 && dkRetryable(err)) {
        await new Promise(function (resolve) { setTimeout(resolve, 250); });
        continue;
      }
      throw err;
    }
  }
}

async function dkPropItems(lg, game) {
  const base = 'https://sports.core.api.espn.com/v2/sports/' + lg.sport + '/leagues/' + lg.slug +
    '/events/' + game + '/competitions/' + game + '/odds/100/propBets';
  const first = await dkJson(base + '?limit=100&page=1', 12000);
  if (!first) return { items: [], paged: false };
  const pages = Math.max(1, Number(first.pageCount) || 1);
  const cap = Math.min(pages, DK_PROP_PAGES_MAX);
  let items = Array.isArray(first.items) ? first.items.slice() : [];
  if (cap > 1) {
    const rest = await pool(Array.from({ length: cap - 1 }, function (_, i) { return i + 2; }), 6, function (p) {
      return dkJson(base + '?limit=100&page=' + p, 12000).then(function (d) {
        return (d && Array.isArray(d.items)) ? d.items : [];
      });
    });
    rest.forEach(function (part) { if (part && part.length) items = items.concat(part); });
  }
  return { items: items, paged: pages > cap };
}

/* Turn every DraftKings prop item into one normalized market group. Each group
   carries the exact wording the feed gave, a stable key (so a slip leg keeps
   pointing at the same market when prices move), and selections with prices.
   Categories: props (two-way player totals), milestones, specials (scorer and
   one-sided player bets), team (team totals), game (quarters, halves, periods
   and game specials). */
function normalizeDkItems(items, lg) {
  const groups = new Map();
  let updated = '';
  let unpaired = 0;

  function group(key, meta) {
    let g = groups.get(key);
    if (!g) {
      g = { key: key, category: meta.category, format: meta.format, type: meta.type,
        entityType: meta.entityType || 'game', entityId: meta.entityId || '',
        line: meta.line != null ? meta.line : null, lineText: meta.lineText || '', selections: [] };
      groups.set(key, g);
    }
    return g;
  }
  function addTwoWay(g, price, stamp) {
    if (g.selections.length >= 2) return;
    let sel;
    if (!g.selections.length) sel = { key: 'over', label: 'Over', odds: Math.round(price), text: americanText(Math.round(price)) };
    else sel = { key: 'under', label: 'Under', odds: Math.round(price), text: americanText(Math.round(price)) };
    g.selections.push(sel);
  }

  items.forEach(function (it) {
    const providerRef = (it.provider && it.provider.$ref) || '';
    if (providerRef && !/\/(casinos|providers)\/100\b/.test(providerRef)) return;
    const price = num(it.odds && it.odds.american && it.odds.american.value);
    if (price == null || price === 0) return;
    const stamp = String(it.lastUpdated || '');
    if (stamp > updated) updated = stamp;
    const type = String((it.type && it.type.name) || 'Prop').replace(/\s+/g, ' ').trim();
    const athleteId = dkRefId(it.athlete && it.athlete.$ref, 'athletes');
    const teamId = dkRefId(it.team && it.team.$ref, 'teams');
    const entityType = athleteId ? 'athlete' : (teamId ? 'team' : 'game');
    const entityId = athleteId || teamId || '';
    const rawLine = (it.current && it.current.target && it.current.target.value != null)
      ? it.current.target.value : (it.odds && it.odds.total ? it.odds.total.value : null);
    const line = num(rawLine);
    const lineText = (it.current && it.current.target && it.current.target.displayValue != null)
      ? String(it.current.target.displayValue) : (rawLine != null ? String(rawLine) : '');
    const px = Math.round(price);
    const txt = americanText(px);
    let g;

    if (/milestone/i.test(type) || (lineText && /\+$/.test(lineText.trim()))) {
      /* One price per threshold (10+, 20+, ...). Group them under the player
         or team and the market; each threshold is its own selection. */
      const mcat = athleteId ? 'milestones' : (teamId ? 'team' : 'game');
      g = group('ms|' + entityType + '|' + entityId + '|' + type, {
        category: mcat, format: 'milestone', type: type, entityType: entityType, entityId: entityId
      });
      const sk = 'l:' + lineText;
      if (!g.selections.some(function (s) { return s.key === sk; })) {
        g.selections.push({ key: sk, label: lineText, odds: px, text: txt, line: line, lineText: lineText });
      }
    } else if (/spread/i.test(type) && teamId) {
      g = group('sp|' + type, { category: 'game', format: 'spread', type: type, entityType: 'team' });
      const sk = 't:' + teamId;
      if (!g.selections.some(function (s) { return s.key === sk; })) {
        g.selections.push({ key: sk, label: '', entityType: 'team', entityId: teamId, line: line, lineText: lineText, odds: px, text: txt });
      }
    } else if (/moneyline/i.test(type)) {
      /* Two-way moneylines list both teams; hockey period moneylines add a
         third price with no team reference, which is the tie. */
      g = group('ml|' + type, { category: 'game', format: 'moneyline', type: type, entityType: 'team' });
      const sk = teamId ? 't:' + teamId : 'tie';
      if (!g.selections.some(function (s) { return s.key === sk; })) {
        if (teamId) g.selections.push({ key: sk, label: '', entityType: 'team', entityId: teamId, odds: px, text: txt });
        else g.selections.push({ key: 'tie', label: 'Tie', odds: px, text: txt });
      }
    } else if (/first team to score/i.test(type) && teamId) {
      g = group('ml|' + type, { category: 'game', format: 'moneyline', type: type, entityType: 'team' });
      const sk = 't:' + teamId;
      if (!g.selections.some(function (s) { return s.key === sk; })) {
        g.selections.push({ key: sk, label: '', entityType: 'team', entityId: teamId, odds: px, text: txt });
      }
    } else if (/both teams to score/i.test(type)) {
      g = group('yn|' + type, { category: 'game', format: 'yesno', type: type });
      if (g.selections.length < 2) g.selections.push({ key: 'o:' + g.selections.length, label: '', odds: px, text: txt });
    } else if (/will there be overtime/i.test(type)) {
      g = group('yn|' + type, { category: 'game', format: 'yesno', type: type });
      if (!g.selections.length) g.selections.push({ key: 'yes', label: 'Yes', odds: px, text: txt });
    } else if (line != null && /total/i.test(type) && (teamId || !athleteId)) {
      const cat = teamId ? 'team' : 'game';
      g = group('ou|' + cat + '|' + entityId + '|' + type + '|' + line, {
        category: cat, format: 'ou', type: type, entityType: teamId ? 'team' : 'game', entityId: entityId, line: line, lineText: lineText
      });
      addTwoWay(g, price, stamp);
    } else if (line != null && athleteId) {
      g = group('ou|props|' + athleteId + '|' + type + '|' + line, {
        category: 'props', format: 'ou', type: type, entityType: 'athlete', entityId: athleteId, line: line, lineText: lineText
      });
      addTwoWay(g, price, stamp);
    } else if (line != null && teamId) {
      g = group('ou|team|' + teamId + '|' + type + '|' + line, {
        category: 'team', format: 'ou', type: type, entityType: 'team', entityId: teamId, line: line, lineText: lineText
      });
      addTwoWay(g, price, stamp);
    } else if (athleteId) {
      /* One-sided player specials (first basket, anytime goalscorer, first
         team scorer, 2+ goals, double double) group by market type so every
         player's price sits on one card. */
      g = group('one|athlete|' + type, { category: 'specials', format: 'single', type: type, entityType: 'athlete' });
      const sk = 'a:' + athleteId;
      if (!g.selections.some(function (s) { return s.key === sk; })) {
        g.selections.push({ key: sk, label: '', entityType: 'athlete', entityId: athleteId, odds: px, text: txt });
      }
    } else if (teamId) {
      g = group('one|team|' + type, { category: 'game', format: 'single', type: type, entityType: 'team' });
      const sk = 't:' + teamId;
      if (!g.selections.some(function (s) { return s.key === sk; })) {
        g.selections.push({ key: sk, label: '', entityType: 'team', entityId: teamId, odds: px, text: txt });
      }
    } else {
      g = group('yn|' + type, { category: 'game', format: 'yesno', type: type });
      if (g.selections.length < 2) g.selections.push({ key: 'o:' + g.selections.length, label: '', odds: px, text: txt });
    }
  });

  /* Knock out incomplete two-way pairs and give the no-line game questions
     their labels. A pair that only has one price is not shown as a market. */
  const all = [];
  groups.forEach(function (g) {
    if (g.format === 'ou') {
      if (g.selections.length !== 2) { unpaired++; return; }
      g.selections.forEach(function (s) {
        s.entityType = g.entityType; s.entityId = g.entityId;
        if (g.lineText) s.lineText = g.lineText;
      });
    }
    if (g.format === 'yesno') {
      if (/both teams to score/i.test(g.type)) {
        /* The NHL feed lists the short price first (No) and the long price
           second (Yes). Label by that order so the favorite stays No. */
        const order = lg.id === 'nhl' ? ['No', 'Yes'] : ['Yes', 'No'];
        g.selections.forEach(function (s, i) { s.label = order[i] || ''; s.key = order[i] === 'Yes' ? 'yes' : (order[i] === 'No' ? 'no' : s.key); });
      } else if (g.selections.length === 1) {
        if (!g.selections[0].label) g.selections[0].label = 'Yes';
        g.selections[0].key = 'yes';
      } else {
        g.selections.forEach(function (s, i) { if (!s.label) s.label = 'Option ' + (i + 1); });
      }
    }
    all.push(g);
  });

  /* The legacy two-way player rows keep the game-sheet prop cards working. */
  const known = DK_STATS[lg.id] || {};
  const markets = [];
  all.forEach(function (g) {
    if (g.category !== 'props' || g.format !== 'ou' || g.entityType !== 'athlete') return;
    const baseName = g.type.toLowerCase().replace(/\s*\(.*?\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const stats = known[baseName] || [];
    const over = g.selections[0], under = g.selections[1];
    if (!over || !under) return;
    markets.push({
      id: g.entityId, stat: stats[0] || '', stats: stats, type: g.type, line: g.line,
      over: over.odds, overText: over.text, under: under.odds, underText: under.text
    });
  });

  const offerCount = all.reduce(function (n, g) { return n + g.selections.length; }, 0);
  return { updated: updated, all: all, markets: markets, offerCount: offerCount, unpaired: unpaired };
}

async function apiDkProps(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const game = String(query.game || '');
  if (!/^\d{1,16}$/.test(game)) throw httpError(400, 'A valid game ID is required.');
  const key = 'dkprops:' + lg.id + ':' + game;
  /* Prices move, so this is a short cache: the client asks for it while a
     market sheet or slip leg is open and must not be shown an old number. */
  const data = await cached(key, 10000, async function () {
    const res = await dkPropItems(lg, game);
    if (!res.items.length) {
      return { updated: '', all: [], markets: [], offerCount: 0, unpaired: 0, empty: true, truncated: false };
    }
    const out = normalizeDkItems(res.items, lg);
    out.empty = false;
    out.truncated = !!res.paged;
    return out;
  });
  const base = {
    league: lg.id, game: game, provider: 'Draft Kings', source: 'DraftKings',
    updated: data.updated, count: data.markets.length, markets: data.markets,
    groupCount: data.all.length, offerCount: data.offerCount,
    empty: !!data.empty, truncated: !!data.truncated
  };
  if (String(query.full || '') === '1') base.all = data.all;
  return base;
}

/* ------------------------------------------------ DraftKings futures */
/* ESPN files league futures under seasons/{year}/futures with provider 100
   (DraftKings). Each future list (championship, conference, division, awards)
   names its teams or athletes only by $ref, so those names are resolved once
   and kept for six hours. The price list itself stays cached for 30 seconds. */
const dkNameCache = new Map();
const DK_NAME_TTL = 6 * 60 * 60 * 1000;

async function dkEntityName(ref, kind, leagueKey) {
  const base = String(ref || '').split('?')[0];
  if (!base) return '';
  const hit = dkNameCache.get(base);
  if (hit && Date.now() - hit.at < DK_NAME_TTL) return hit.name;
  let name = '';
  try {
    const d = await dkJson(base + '?lang=en&region=us', 10000);
    if (d) {
      name = kind === 'team'
        ? (d.shortDisplayName || d.displayName || d.name || d.abbreviation || '')
        : (d.displayName || d.fullName || d.shortName || '');
    }
  } catch (e) { name = ''; }
  if (name) {
    if (dkNameCache.size > 1500) dkNameCache.clear();
    dkNameCache.set(base, { at: Date.now(), name: name });
  }
  return name;
}

async function apiDkFutures(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const key = 'dkfutures:' + lg.id;
  return cached(key, 30000, async function () {
    const year = new Date().getUTCFullYear();
    let seasonYear = null;
    let list = [];
    for (const yr of [year + 1, year, year - 1]) {
      let d = null;
      try {
        d = await dkJson('https://sports.core.api.espn.com/v2/sports/' + lg.sport + '/leagues/' + lg.slug +
          '/seasons/' + yr + '/futures?limit=100', 12000);
      } catch (e) { d = null; }
      const items = (d && Array.isArray(d.items)) ? d.items : [];
      if (items.length) { seasonYear = yr; list = items; break; }
    }
    if (!list.length) {
      return { league: lg.id, seasonYear: null, provider: 'Draft Kings', source: 'DraftKings', updated: '', count: 0, marketCount: 0, groups: [] };
    }
    const full = await pool(list, 6, function (it) {
      const ref = it && it.$ref ? String(it.$ref).split('?')[0] : '';
      if (!ref) return null;
      return dkJson(ref + '?lang=en&region=us', 12000);
    });
    const groups = [];
    full.forEach(function (it) {
      if (!it) return;
      const provs = Array.isArray(it.futures) ? it.futures : [];
      const dk = provs.filter(function (f) {
        return String((f.provider && f.provider.id) || '') === '100' || /draft\s*kings?/i.test(String((f.provider && f.provider.name) || ''));
      })[0];
      if (!dk || !Array.isArray(dk.books) || !dk.books.length) return;
      const sels = [];
      const seen = {};
      dk.books.forEach(function (b) {
        const price = num(b && b.value);
        if (price == null || price === 0) return;
        let eType = '', eId = '', ref = '';
        if (b.team && b.team.$ref) { eType = 'team'; ref = String(b.team.$ref).split('?')[0]; eId = dkRefId(ref, 'teams'); }
        else if (b.athlete && b.athlete.$ref) { eType = 'athlete'; ref = String(b.athlete.$ref).split('?')[0]; eId = dkRefId(ref, 'athletes'); }
        if (!eType || !eId || seen[ref]) return;
        seen[ref] = 1;
        const px = Math.round(price);
        sels.push({ ref: ref, entityType: eType, entityId: eId, odds: px, text: americanText(px) });
      });
      if (!sels.length) return;
      groups.push({
        key: 'f:' + String(it.id || ''), id: String(it.id || ''),
        name: it.name || it.displayName || 'Futures', displayName: it.displayName || it.name || 'Futures',
        format: 'future', category: 'futures', selections: sels
      });
    });
    const refs = [];
    groups.forEach(function (g) {
      g.selections.forEach(function (s) { if (refs.indexOf(s.ref) === -1) refs.push(s.ref); });
    });
    const names = await pool(refs, 8, function (ref) {
      const kind = ref.indexOf('/teams/') >= 0 ? 'team' : 'athlete';
      return dkEntityName(ref, kind);
    });
    const nameByRef = {};
    refs.forEach(function (ref, i) { nameByRef[ref] = names[i] || ''; });
    groups.forEach(function (g) {
      g.selections.forEach(function (s) {
        const nm = nameByRef[s.ref] || '';
        s.label = nm || ('Selection ' + s.entityId);
        s.key = 'f:' + g.id + ':' + s.entityType + ':' + s.entityId;
        delete s.ref;
      });
      g.selections.sort(function (a, b) { return a.odds - b.odds; });
    });
    return {
      league: lg.id, seasonYear: seasonYear, provider: 'Draft Kings', source: 'DraftKings',
      updated: new Date().toISOString(), count: groups.length,
      marketCount: groups.reduce(function (n, g) { return n + g.selections.length; }, 0), groups: groups
    };
  });
}

/* ------------------------------------------------------------ Boxing hub */
const BOXING_DIVISIONS = [
  ['hea','Heavyweight','200+ lb'], ['bri','Bridgerweight','224 lb'], ['cru','Cruiserweight','200 lb'],
  ['lhea','Light heavyweight','175 lb'], ['smid','Super middleweight','168 lb'], ['mid','Middleweight','160 lb'],
  ['swel','Super welterweight','154 lb'], ['wel','Welterweight','147 lb'], ['slig','Super lightweight','140 lb'],
  ['lig','Lightweight','135 lb'], ['sfea','Super featherweight','130 lb'], ['fea','Featherweight','126 lb'],
  ['sban','Super bantamweight','122 lb'], ['ban','Bantamweight','118 lb'], ['sfly','Super flyweight','115 lb'],
  ['fly','Flyweight','112 lb'], ['lfly','Light flyweight','108 lb'], ['min','Minimumweight','105 lb']
];
const BOXING_WOMEN = BOXING_DIVISIONS.filter(function (d) { return d[0] !== 'bri' && d[0] !== 'cru'; }).map(function (d) {
  return ['w_' + d[0], "Women's " + d[1], d[2]];
}).concat([['w_atom', "Women's Atomweight", '102 lb']]);
const BOXING_CLASSES = BOXING_DIVISIONS.concat(BOXING_WOMEN).map(function (d) {
  return { id: d[0], name: d[1], limit: d[2] || '', sex: /^w_/.test(d[0]) ? 'female' : 'male' };
});
const BOXING_PUBLISHERS = [
  { id: 'boxerbook', name: 'Boxerbook', label: 'Boxerbook Rating', womenOnly: false },
  { id: 'wbc', name: 'WBC', label: 'WBC', womenOnly: false },
  { id: 'wba', name: 'WBA', label: 'WBA', womenOnly: false },
  { id: 'ibf', name: 'IBF', label: 'IBF', womenOnly: false },
  { id: 'wbo', name: 'WBO', label: 'WBO', womenOnly: false },
  { id: 'ring', name: 'Ring', label: 'The Ring', womenOnly: false },
  { id: 'tbrb', name: 'TBRB', label: 'TBRB', womenOnly: false },
  { id: 'wban', name: 'WBAN', label: 'WBAN (women)', womenOnly: true }
];

/* Boxerbook keeps schedule, results, rankings and boxer search open without a
   key. Every lookup by id needs a key. Note that apps and websites share a
   small keyless quota, so a key in BOXERBOOK_API_KEY is still the production
   path for history and high traffic. */
let boxingRateLimitedUntil = 0;

async function boxingFetch(path, needsKey) {
  const key = process.env.BOXERBOOK_API_KEY;
  if (needsKey && !key) throw httpError(503, 'Boxing data requires BOXERBOOK_API_KEY on the server.');
  const headers = { accept: 'application/json', 'user-agent': 'DegenKings/1.0 (open sports data client)' };
  if (key) headers.authorization = 'Bearer ' + key;
  const response = await fetch('https://boxerbook.com/v1' + path, {
    headers: headers,
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    if (response.status === 401) throw httpError(503, key ? 'Boxing API key is invalid or unavailable.' : 'Boxing data requires BOXERBOOK_API_KEY on the server.');
    if (response.status === 429) {
      boxingRateLimitedUntil = Date.now() + 60000;
      const err = httpError(503, 'Boxing data rate limit reached; please try again later.');
      err.rateLimited = true;
      throw err;
    }
    throw httpError(502, 'Boxing feed unavailable (HTTP ' + response.status + ').');
  }
  return response.json();
}

/* The open schedule, results and rankings feeds stay usable through a 429:
   the last good copy is served with a stale marker and its save time, and a
   short cooldown keeps repeated page loads from hitting the limit again.
   The saved copy sits in a hidden runtime file (never served) so a server
   restart during a rate limit does not lose it. */
const BOXING_FEED_FILE = path.join(__dirname, '.boxing.cache.json');
const BOXING_FEED_MAX = 60;
let boxingFeedStore = {};
let boxingFeedWriteTimer = null;

(function loadBoxingFeeds() {
  try {
    const raw = JSON.parse(fs.readFileSync(BOXING_FEED_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      Object.keys(raw).forEach(function (key) {
        const item = raw[key];
        if (item && item.data && typeof item.at === 'number') boxingFeedStore[key] = item;
      });
    }
  } catch (e) {
    boxingFeedStore = {};
  }
})();

function saveBoxingFeeds() {
  if (boxingFeedWriteTimer) return;
  boxingFeedWriteTimer = setTimeout(function () {
    boxingFeedWriteTimer = null;
    try {
      fs.writeFileSync(BOXING_FEED_FILE, JSON.stringify(boxingFeedStore));
    } catch (e) {
      /* A read-only filesystem only loses persistence, not the fallback. */
    }
  }, 300);
  if (boxingFeedWriteTimer.unref) boxingFeedWriteTimer.unref();
}

function rememberBoxingFeed(key, data) {
  boxingFeedStore[key] = { data: data, at: Date.now() };
  const keys = Object.keys(boxingFeedStore);
  if (keys.length > BOXING_FEED_MAX) {
    keys.sort(function (a, b) { return (boxingFeedStore[a].at || 0) - (boxingFeedStore[b].at || 0); });
    keys.slice(0, keys.length - BOXING_FEED_MAX).forEach(function (k) { delete boxingFeedStore[k]; });
  }
  saveBoxingFeeds();
}

function boxingSavedFeed(key) {
  const hit = cache.get(key);
  if (hit && hit.data && hit.at) return { data: hit.data, at: hit.at };
  const saved = boxingFeedStore[key];
  if (saved && saved.data) return saved;
  return null;
}

function boxingStaleCopy(data, at) {
  const copy = Object.assign({}, data);
  copy.stale = true;
  copy.stale_at = new Date(at || Date.now()).toISOString();
  copy.stale_reason = 'Boxerbook rate limit';
  return copy;
}

async function boxingCachedFeed(key, ttl, fn) {
  const saved = boxingSavedFeed(key);
  if (saved && Date.now() < boxingRateLimitedUntil) return boxingStaleCopy(saved.data, saved.at);
  try {
    return await cached(key, ttl, async function () {
      const data = await fn();
      rememberBoxingFeed(key, data);
      return data;
    }, { noStale: true });
  } catch (err) {
    if (!err || !err.rateLimited) throw err;
    const last = boxingSavedFeed(key);
    if (!last) throw err;
    return boxingStaleCopy(last.data, last.at);
  }
}

/* Keyless profile and bout lookups use the public Boxerbook MCP endpoint. It
   returns the boxer card, the bout file and the latest-fight list without a
   key; the full career page list still comes from the REST API when the key
   is present. */
let boxingMcpBlockedUntil = 0;

async function boxerbookMcp(tool, args) {
  if (Date.now() < boxingMcpBlockedUntil) throw httpError(503, 'Boxerbook lookup is cooling down; try again shortly.');
  const response = await fetch('https://mcp.boxerbook.com/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json, text/event-stream',
      'user-agent': 'DegenKings/1.0 (open sports data client)'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args || {} } }),
    signal: AbortSignal.timeout(16000)
  });
  if (response.status === 429) {
    boxingMcpBlockedUntil = Date.now() + 60000;
    throw httpError(503, 'Boxerbook lookup is cooling down; try again shortly.');
  }
  if (!response.ok) throw httpError(502, 'Boxerbook lookup unavailable (HTTP ' + response.status + ').');
  const data = await response.json();
  if (data.error) throw new Error(data.error.message || 'Boxerbook lookup unavailable.');
  const result = data.result || {};
  if (result.structuredContent) return result.structuredContent;
  const text = result.content && result.content[0] && result.content[0].text;
  if (text) {
    const at = text.indexOf('{');
    if (at >= 0) {
      try { return JSON.parse(text.slice(at)); } catch (e) {}
    }
    throw new Error(text.replace(/^Source:[^\n]*\n+/, '').slice(0, 200));
  }
  throw new Error('Boxerbook lookup returned no data.');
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
  const data = await fetchWiki(url, 12000);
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
  const names = String(query.names || '').split('|').map(cleanBoxerName).filter(Boolean).slice(0, 40);
  if (!names.length) return { source: 'Wikipedia', photos: {} };
  return { source: 'Wikipedia', photos: await wikipediaBoxerPhotos(names) };
}

async function apiBoxingRankings(query) {
  const division = String(query.division || '');
  const cls = BOXING_CLASSES.filter(function (d) { return d.id === division; })[0];
  if (!cls) throw httpError(400, 'unknown boxing division');
  const publisher = String(query.publisher || 'boxerbook').toLowerCase();
  const pub = BOXING_PUBLISHERS.filter(function (p) { return p.id === publisher; })[0];
  if (!pub) throw httpError(400, 'unknown boxing rankings publisher');
  if (pub.womenOnly && cls.sex !== 'female') throw httpError(400, 'this ranking list covers women only');
  return boxingCachedFeed('boxing:rankings:' + division + ':' + pub.id, 1800000, async function () {
    const data = await boxingFetch('/rankings/' + encodeURIComponent(division) + '?publisher=' + encodeURIComponent(pub.id), false);
    data.publisherLabel = pub.label;
    return data;
  });
}

async function apiBoxingSchedule() {
  return boxingCachedFeed('boxing:schedule', 300000, async function () {
    return boxingFetch('/schedule?when=30d', false);
  });
}

async function apiBoxingResults(query) {
  let days = Number(query.days || 14);
  if (!Number.isFinite(days) || days < 1) days = 14;
  days = Math.min(14, Math.floor(days));
  return boxingCachedFeed('boxing:results:' + days, 300000, async function () {
    return boxingFetch('/results?days=' + days, false);
  });
}

async function apiBoxingSearch(query) {
  const q = cleanBoxerName(query.q || '').slice(0, 80);
  if (q.length < 2) throw httpError(400, 'type at least two letters');
  return cached('boxing:search:' + q.toLowerCase(), 600000, async function () {
    return boxingFetch('/boxers/search?q=' + encodeURIComponent(q), false);
  }, { noStale: true });
}

function boxingBoutFromMcp(f, fallbackId) {
  const opp = f.opponent && typeof f.opponent === 'object' ? f.opponent : { name: f.opponent || 'Opponent' };
  return {
    id: f.id || f.bout_id || fallbackId || '', date: f.date || '', status: f.status || 'completed',
    opponent: opp, result: f.result || '', method: f.method || '', round: f.round || null,
    scheduled_rounds: f.scheduled_rounds || null, title_text: f.title_text || null, url: f.url || ''
  };
}

function boxerNameKey(v) {
  return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

function boxingRecordObject(rec) {
  if (!rec) return null;
  if (typeof rec === 'object') return rec;
  const m = /^(\d+)\s*[-–]\s*(\d+)\s*[-–]\s*(\d+)/.exec(String(rec));
  if (!m) return null;
  return { w: Number(m[1]), l: Number(m[2]), d: Number(m[3]), ko: null, text: String(rec) };
}

/* Without a key the open schedule and results feeds still hold every current
   card and the last two weeks of bouts. A bout page is assembled from that
   real data; the keyed REST lookup adds model data and full history. */
async function boxingBoutContext(id) {
  try {
    const sched = await apiBoxingSchedule();
    for (const ev of (sched.events || [])) {
      for (const b of (ev.bouts || [])) {
        if (String(b.id) === String(id)) {
          return Object.assign({}, b, {
            venue: ev.venue || null, city: ev.city || null, country: ev.country || null,
            promoter: ev.promoter || null, broadcasts: ev.broadcasts || [],
            start_utc: b.start_utc || ev.start_utc || null,
            event: { id: ev.id, date: ev.date, venue: ev.venue || null, city: ev.city || null,
              country: ev.country || null, promoter: ev.promoter || null, url: ev.url || '' },
            source: 'Boxerbook'
          });
        }
      }
    }
  } catch (e) {}
  try {
    const res = await apiBoxingResults({ days: 14 });
    const hit = (res.bouts || []).filter(function (b) { return String(b.id) === String(id); })[0];
    if (hit) return Object.assign({}, hit, { source: 'Boxerbook' });
  } catch (e) {}
  return null;
}

async function boxingRecentForBoxer(name, id) {
  const key = boxerNameKey(name);
  const out = { bouts: [], next: null };
  if (!key) return out;
  try {
    const res = await apiBoxingResults({ days: 14 });
    (res.bouts || []).forEach(function (b) {
      ['a', 'b'].forEach(function (side) {
        const p = b[side] || {};
        if (boxerNameKey(p.name) !== key) return;
        if (p.id && id && String(p.id) !== String(id)) return;
        const opponent = b[side === 'a' ? 'b' : 'a'] || {};
        const result = b.winner === 'draw' ? 'D' : b.winner === 'nc' ? 'NC' : (b.winner === side ? 'W' : 'L');
        out.bouts.push({ id: b.id, date: b.date, status: 'completed', opponent: opponent,
          result: result, method: b.method || '', round: b.round || null,
          title_text: b.title_text || null, division: b.division || '', url: b.url || '' });
      });
    });
  } catch (e) {}
  try {
    const sched = await apiBoxingSchedule();
    (sched.events || []).forEach(function (ev) {
      (ev.bouts || []).forEach(function (b) {
        if (out.next) return;
        ['a', 'b'].forEach(function (side) {
          if (out.next) return;
          const p = b[side] || {};
          if (boxerNameKey(p.name) !== key) return;
          if (p.id && id && String(p.id) !== String(id)) return;
          const opponent = b[side === 'a' ? 'b' : 'a'] || {};
          out.next = { bout_id: b.id, date: b.date, start_utc: b.start_utc || ev.start_utc || null,
            opponent: opponent, venue: ev.venue || null, city: ev.city || null, country: ev.country || null,
            title_text: b.title_text || null, division: b.division || '', url: b.url || '' };
        });
      });
    });
  } catch (e) {}
  const seen = {};
  out.bouts = out.bouts.filter(function (b) {
    const k = String(b.id);
    if (seen[k]) return false;
    seen[k] = 1;
    return true;
  }).sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); });
  return out;
}

async function boxingFighterKeyless(id, name) {
  let boxer = null;
  let attribution = null;
  if (name) {
    try {
      const got = await boxerbookMcp('boxer', { query: name, lang: 'en' });
      if (got && got.name) boxer = got;
    } catch (e) {}
  }
  if (!boxer) {
    const q = name || '';
    if (!q) throw httpError(400, 'open this boxer from a ranking, card or result so the name is known');
    let found;
    try {
      found = await boxingFetch('/boxers/search?q=' + encodeURIComponent(q), false);
    } catch (e) {
      throw httpError(502, e.message || 'Boxerbook search unavailable.');
    }
    attribution = found.attribution || null;
    const list = found.results || [];
    const hit = list.filter(function (x) { return boxerNameKey(x.name) === boxerNameKey(q); })[0] || list[0];
    if (!hit) {
      return {
        fighter: { name: q || ('Boxer ' + id), id: id || null, country: '', division: '', record: null,
          record_source: 'none', url: '' },
        history: { bouts: [], total: 0, limit: 50, offset: 0, partial: true, url: '', as_of: '',
          note: 'No Boxerbook profile found for this fighter yet.' },
        fullHistory: false, source: 'Boxerbook', profileMissing: true
      };
    }
    boxer = { id: hit.id, slug: hit.slug, name: hit.name, country: hit.country,
      division: hit.division, record: boxingRecordObject(hit.record), url: hit.url,
      record_source: 'search', attribution: attribution };
  }
  const realName = boxer.name || name;
  const realId = boxer.id || id;
  const recent = await boxingRecentForBoxer(realName, realId);
  if (boxer.last_result && boxer.last_result.bout_id) {
    const last = boxingBoutFromMcp(boxer.last_result, boxer.last_result.bout_id);
    if (!recent.bouts.some(function (b) { return String(b.id) === String(last.id); })) recent.bouts.unshift(last);
  }
  if (!boxer.next_fight && recent.next) boxer.next_fight = recent.next;
  if (!boxer.record) {
    const rec = await boxingFetch('/boxers/search?q=' + encodeURIComponent(realName), false).catch(function () { return null; });
    const hit = rec && (rec.results || []).filter(function (x) { return boxerNameKey(x.name) === boxerNameKey(realName); })[0];
    if (hit) boxer.record = boxingRecordObject(hit.record);
  }
  return {
    fighter: boxer,
    history: { bouts: recent.bouts, total: recent.bouts.length, limit: 50, offset: 0, partial: true,
      url: boxer.url || '', as_of: boxer.as_of || '',
      note: 'Recent fights and next bout from Boxerbook. Full career history needs a BOXERBOOK_API_KEY on the server.' },
    fullHistory: false, source: 'Boxerbook'
  };
}

async function apiBoxingFighter(query) {
  let id = String(query.id || '');
  const name = cleanBoxerName(query.name || '');
  if (id && !/^\d{1,16}$/.test(id)) throw httpError(400, 'invalid boxer identifier');
  const offset = Number(query.offset || 0);
  if (!Number.isInteger(offset) || offset < 0 || offset > 1000) throw httpError(400, 'invalid history offset');
  const key = process.env.BOXERBOOK_API_KEY;
  const cacheKey = 'boxing:fighter:' + (id || 'n:' + name.toLowerCase()) + ':' + offset;
  return cached(cacheKey, 300000, async function () {
    if (key) {
      let rid = id;
      if (!rid && name) {
        try {
          const found = await boxingFetch('/boxers/search?q=' + encodeURIComponent(name), false);
          const hit = found.results && found.results[0];
          if (hit) rid = String(hit.id);
        } catch (e) {}
      }
      if (rid) {
        try {
          const data = await Promise.all([
            boxingFetch('/boxers/' + rid, true),
            boxingFetch('/boxers/' + rid + '/bouts?limit=50&offset=' + offset, true)
          ]);
          return { fighter: data[0], history: data[1], fullHistory: true, source: 'Boxerbook' };
        } catch (e) { /* fall through to the keyless path */ }
      }
    }
    if (offset > 0) throw httpError(400, 'paging full history needs BOXERBOOK_API_KEY on the server');
    return boxingFighterKeyless(id, name);
  }, { noStale: true });
}

async function apiBoxingFight(query) {
  const id = ufcId(query.id);
  return cached('boxing:fight:' + id, 300000, async function () {
    const key = process.env.BOXERBOOK_API_KEY;
    if (key) {
      try {
        const data = await boxingFetch('/bouts/' + id, true);
        data.source = 'Boxerbook';
        return data;
      } catch (e) { /* fall through to the keyless card */ }
    }
    const context = await boxingBoutContext(id);
    if (context) {
      try {
        const a = context.a || null, b = context.b || null;
        const lists = await Promise.all([
          a ? boxingRecentForBoxer(a.name, a.id) : Promise.resolve({ bouts: [] }),
          b ? boxingRecentForBoxer(b.name, b.id) : Promise.resolve({ bouts: [] })
        ]);
        const strip = function (list) { return (list || []).filter(function (x) { return String(x.id) !== String(id); }); };
        context.recent = { a: strip(lists[0].bouts), b: strip(lists[1].bouts) };
      } catch (e) { /* recent form is optional */ }
      return context;
    }
    throw httpError(404, 'Bout not found in the current schedule or results window.');
  }, { noStale: true });
}

/* ------------------------------------------------ other-book prop feeds */
/* Novig, Polymarket and Kalshi publish keyless prop catalogs. They are
   normalized into the same market-group shape as DraftKings, with real ask
   prices only. A market with no valid ask is not shown. */
const NOVIG_PROP_LABELS = {
  POINTS: 'Points', REBOUNDS: 'Rebounds', ASSISTS: 'Assists', THREE_POINTERS_MADE: '3-Pointers Made',
  POINTS_REBOUNDS_ASSISTS: 'Points + Rebounds + Assists', POINTS_REBOUNDS: 'Points + Rebounds',
  POINTS_ASSISTS: 'Points + Assists', REBOUNDS_ASSISTS: 'Rebounds + Assists',
  STEALS: 'Steals', BLOCKS: 'Blocks', STEALS_BLOCKS: 'Steals + Blocks', STEALS_AND_BLOCKS: 'Steals + Blocks',
  DOUBLE_DOUBLE: 'Double Double', TRIPLE_DOUBLE: 'Triple Double',
  TEAM_TOTAL: 'Team Total', MONEY: 'Moneyline', MONEYLINE: 'Moneyline', SPREAD: 'Spread', TOTAL: 'Total',
  PASSING_YARDS: 'Passing Yards', PASSING_TOUCHDOWNS: 'Passing Touchdowns', PASSING_COMPLETIONS: 'Completions',
  PASSING_ATTEMPTS: 'Passing Attempts', PASSING_AND_RUSHING_YARDS: 'Passing + Rushing Yards',
  RUSHING_YARDS: 'Rushing Yards', RUSHING_ATTEMPTS: 'Rushing Attempts',
  RUSHING_AND_RECEIVING_YARDS: 'Rushing + Receiving Yards', RECEIVING_YARDS: 'Receiving Yards',
  RECEPTIONS: 'Receptions', TOUCHDOWNS: 'Touchdowns', ANYTIME_TOUCHDOWN_SCORER: 'Anytime Touchdown Scorer',
  FIRST_TOUCHDOWN_SCORER: 'First Touchdown Scorer', LONGEST_RECEPTION: 'Longest Reception', LONGEST_RUSH: 'Longest Rush',
  KICKING_POINTS: 'Kicking Points', FIELD_GOALS_MADE: 'Field Goals Made', TACKLES_ASSISTS: 'Tackles + Assists',
  SAVES: 'Saves', SHOTS_ON_GOAL: 'Shots on Goal', SHOTS_ON_TARGET: 'Shots on Target',
  GOALS: 'Goals', GOALS_ASSISTS: 'Goals + Assists', FIRST_GOAL_SCORER: 'First Goal Scorer', PLAYER_GOALS: 'Player Goals',
  PITCHER_STRIKEOUTS: 'Pitcher Strikeouts', HOME_RUNS: 'Home Runs', TOTAL_BASES: 'Total Bases', HITS: 'Hits',
  HITS_RUNS_RBIS: 'Hits + Runs + RBIs', PITCHER_OUTS: 'Pitcher Outs', HITS_ALLOWED: 'Hits Allowed',
  BATTING_STRIKEOUTS: 'Batter Strikeouts', STOLEN_BASES: 'Stolen Bases', TOTAL_HOME_RUNS: 'Total Home Runs',
  BOTH_TEAMS_TO_SCORE: 'Both Teams To Score', TOTAL_CORNERS: 'Total Corners', TEAM_TOTAL_CORNERS: 'Team Total Corners'
};
const KALSHI_PROP_SERIES = {
  nba: [
    ['KXNBAPTS', 'Points'], ['KXNBAREB', 'Rebounds'], ['KXNBA3PT', '3-Pointers Made'], ['KXNBAAST', 'Assists'],
    ['KXNBAPRA', 'Points + Rebounds + Assists'], ['KXNBAPR', 'Points + Rebounds'], ['KXNBAPA', 'Points + Assists'],
    ['KXNBARA', 'Rebounds + Assists'], ['KXNBASTL', 'Steals'], ['KXNBASTOCK', 'Steals + Blocks'],
    ['KXNBASTOCKS', 'Steals + Blocks'], ['KXNBABLK', 'Blocks'], ['KXNBA2D', 'Double Double'],
    ['KXNBA3D', 'Triple Double'], ['KXNBAFTM', 'Free Throws Made']
  ],
  nfl: [
    ['KXNFLPASSYDS', 'Passing Yards'], ['KXNFLPASSTDS', 'Passing Touchdowns'], ['KXNFLPASSCOMP', 'Completions'],
    ['KXNFLPASSATT', 'Passing Attempts'], ['KXNFLPASSINT', 'Interceptions Thrown'], ['KXNFLRSHYDS', 'Rushing Yards'],
    ['KXNFLRSHATT', 'Rushing Attempts'], ['KXNFLRECYDS', 'Receiving Yards'], ['KXNFLREC', 'Receptions'],
    ['KXNFLRRYDS', 'Rushing + Receiving Yards'], ['KXNFLTD', 'Touchdowns'], ['KXNFLANYTD', 'Anytime Touchdown Scorer'],
    ['KXNFLFIRSTTD', 'First Touchdown Scorer'], ['KXNFL2TD', '2+ Touchdowns'], ['KXNFLFG', 'Field Goals'],
    ['KXNFL1HTD', '1st Half Touchdowns'], ['KXNFLTEAMTOTAL', 'Team Total'], ['KXNFLTEAMYDS', 'Team Yards']
  ],
  nhl: [
    ['KXNHLGOAL', 'Goals'], ['KXNHLANYGOAL', 'Anytime Goal Scorer'], ['KXNHLAST', 'Assists'], ['KXNHLPTS', 'Points'],
    ['KXNHLSAVE', 'Goalie Saves'], ['KXNHLSAVES', 'Goalie Saves'], ['KXNHLFIRSTGOAL', 'First Goal Scorer']
  ],
  mlb: [
    ['KXMLBKS', 'Pitcher Strikeouts'], ['KXMLBHIT', 'Hits'], ['KXMLBHR', 'Home Runs'], ['KXMLBRBI', 'RBIs'],
    ['KXMLBTB', 'Total Bases'], ['KXMLBHRR', 'Hits + Runs + RBIs'], ['KXMLBWA', 'Walks'], ['KXMLBHA', 'Hits Allowed']
  ]
};
function xPropStatKey(text) {
  const s = String(text || '').toLowerCase().replace(/\+/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const map = [
    ['points rebounds assists', 'pra'], ['points and rebounds and assists', 'pra'], ['points rebounds and assists', 'pra'], ['pts reb ast', 'pra'],
    ['points rebounds', 'pr'], ['points and rebounds', 'pr'], ['points assists', 'pa'], ['points and assists', 'pa'], ['rebounds assists', 'ra'], ['rebounds and assists', 'ra'], ['assists and rebounds', 'ra'], ['assists and points', 'pa'], ['rebounds and points', 'pr'],
    ['free throws made', 'free_throws'], ['field goals made', 'field_goals'], ['carries', 'rushing_attempts'],
    ['steals blocks', 'steals_blocks'], ['steals and blocks', 'steals_blocks'], ['steals + blocks', 'steals_blocks'],
    ['double double', 'double_double'], ['triple double', 'triple_double'],
    ['points and rebounds and assists', 'pra'], ['pts rebs asts', 'pra'], ['pts reb ast', 'pra'],
    ['3 pointers made', 'threes'], ['three pointers made', 'threes'], ['3 point field goals', 'threes'], ['3 pointers', 'threes'], ['three pointers', 'threes'], ['threes', 'threes'], ['three point', 'threes'],
    ['passing and rushing yards', 'pass_rush_yards'], ['passing yds', 'passing_yards'], ['passing yards', 'passing_yards'], ['passing touchdowns', 'passing_tds'], ['passing td', 'passing_tds'],
    ['rushing yds', 'rushing_yards'], ['receiving yds', 'receiving_yards'], ['rec yds', 'receiving_yards'],
    ['passing completions', 'completions'], ['completions', 'completions'], ['passing attempts', 'passing_attempts'],
    ['interceptions thrown', 'passing_ints'], ['interceptions', 'passing_ints'], ['rushing and receiving yards', 'rush_rec_yards'], ['rushing receiving yards', 'rush_rec_yards'],
    ['rushing yards', 'rushing_yards'], ['rushing attempts', 'rushing_attempts'], ['receiving yards', 'receiving_yards'], ['receptions', 'receptions'],
    ['anytime touchdown scorer', 'anytime_td'], ['anytime touchdown', 'anytime_td'], ['first touchdown scorer', 'first_td'], ['first touchdown', 'first_td'], ['touchdowns', 'touchdowns'],
    ['goals assists', 'goals_assists'], ['goals and assists', 'goals_assists'], ['first goal scorer', 'first_goal'], ['shots on goal', 'shots_on_goal'], ['shots on target', 'shots_on_target'], ['shots', 'shots'], ['goals', 'goals'], ['assists', 'assists'], ['saves', 'saves'],
    ['hits runs rbis', 'hrr'], ['hits runs and rbis', 'hrr'], ['pitcher strikeouts', 'strikeouts'], ['strikeouts', 'strikeouts'], ['home runs', 'home_runs'], ['total bases', 'total_bases'], ['hits allowed', 'hits_allowed'], ['hits', 'hits'], ['rbis', 'rbis'], ['runs batted in', 'rbis'], ['walks', 'walks'], ['stolen bases', 'stolen_bases'], ['batter strikeouts', 'batter_strikeouts'], ['earned runs', 'earned_runs'], ['pitcher outs', 'pitching_outs'],
    ['points', 'points'], ['rebounds', 'rebounds'], ['blocks', 'blocks'], ['steals', 'steals'],
    ['team total', 'team_total']
  ];
  for (let i = 0; i < map.length; i++) if (s.indexOf(map[i][0]) >= 0) return map[i][1];
  return s.replace(/ /g, '_');
}
function xGroup(groups, key, meta) {
  if (groups.has(key)) return groups.get(key);
  const g = {
    key: key, category: meta.category || 'props', format: meta.format || 'ou',
    type: meta.type || '', statKey: meta.statKey || xPropStatKey(meta.type || ''),
    entityType: meta.entityType || '', entityId: meta.entityId || '', entityName: meta.entityName || '',
    line: meta.line != null && isFinite(Number(meta.line)) ? Number(meta.line) : null,
    lineText: meta.lineText != null ? String(meta.lineText) : '',
    title: meta.title || meta.entityName || meta.type || '',
    subtitle: meta.subtitle || '', selections: []
  };
  groups.set(key, g);
  return g;
}
function xAddSelection(g, key, label, odds, legText) {
  if (odds == null || !isFinite(odds) || odds === 0) return;
  odds = Math.round(odds);
  if (g.selections.some(function (s) { return s.key === key; })) return;
  g.selections.push({ key: key, label: label, odds: odds, text: americanText(odds), legText: legText || label });
}
function xEscapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function xCoordinated(groups, label, filterKey) {
  const out = [];
  groups.forEach(function (g) {
    if (!g.selections.length) return;
    if (filterKey && g.category !== filterKey) return;
    out.push(g);
  });
  return out;
}

async function fetchNovigProps(lg, eventId) {
  const code = NOVIG_LEAGUES[lg.id];
  if (!code) return { groups: [], updated: '' };
  const data = await fetchJson('https://api.novig.com/v3/public/catalog/markets?league=' + encodeURIComponent(code) +
    '&event=' + encodeURIComponent(eventId) + '&limit=5000', 18000);
  const groups = new Map();
  (data && data.items || []).forEach(function (m) {
    if (m.status && m.status !== 'OPEN') return;
    const outs = m.outcomes || [];
    if (outs.length !== 2) return;
    const rawType = String(m.marketType || '').toUpperCase();
    const isProtected = /_PROTECTED$/.test(rawType);
    let baseKey = rawType.replace(/_PROTECTED$/, '');
    let period = '';
    const pm = baseKey.match(/_(1H|2H|1Q|2Q|3Q|4Q)$/);
    if (pm) { period = pm[1]; baseKey = baseKey.slice(0, -pm[0].length); }
    const label = NOVIG_PROP_LABELS[baseKey] || baseKey.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
    let type = label;
    if (period) type = (/^(MONEY|MONEYLINE|SPREAD|TOTAL|TEAM_TOTAL)$/.test(baseKey) ? period + ' ' + label : label + ' ' + period);
    if (isProtected) type += ' (Protected)';
    const strike = m.strike != null && m.strike !== '' ? String(m.strike) : '';
    const line = num(strike);
    const desc = String(m.description || '').replace(/\s+/g, ' ').trim();
    const isTeamTotal = baseKey === 'TEAM_TOTAL';
    const isGame = /^(MONEY|MONEYLINE|SPREAD|TOTAL)$/.test(baseKey) || /^MONEYLINE_/.test(baseKey);
    const isOU = outs.every(function (o) { const s = String(o.side || '').toUpperCase(); return s === 'OVER' || s === 'UNDER' || /^(over|under)\b/i.test(String(o.name || '')); });
    let category = 'specials', format = 'single', entityName = '', title = '', subtitle = '', lineText = strike;
    if (isTeamTotal) {
      category = 'team'; format = 'ou';
      entityName = desc.replace(new RegExp('\\s*' + xEscapeRe(strike) + '\\s*' + xEscapeRe(rawType) + '\\s*$', 'i'), '').trim();
      if (!entityName || entityName === desc) entityName = desc.replace(new RegExp('\\s*' + xEscapeRe(rawType) + '\\s*$', 'i'), '').trim();
      title = entityName || 'Team Total'; subtitle = type + (strike ? ' · ' + strike : '');
    } else if (isGame) {
      category = 'game';
      format = baseKey === 'SPREAD' ? 'spread' : (baseKey === 'TOTAL' ? 'ou' : 'moneyline');
      title = type; subtitle = desc && !/@/.test(desc) && desc.toLowerCase() !== type.toLowerCase() ? desc : '';
      if (format === 'ou') lineText = strike || (String(m.description || '').match(/(\d+(?:\.\d+)?)/) || [])[1] || '';
    } else if (isOU) {
      category = 'props'; format = 'ou';
      let ent = desc.replace(new RegExp('\\s*' + xEscapeRe(strike) + '\\s*' + xEscapeRe(rawType) + '\\s*$', 'i'), '').trim();
      if (!ent || ent === desc) ent = desc.replace(new RegExp('\\s*' + xEscapeRe(rawType) + '\\s*$', 'i'), '').trim();
      entityName = ent || desc; title = entityName; subtitle = type + (strike ? ' · ' + strike : '');
    } else {
      category = 'specials'; format = 'single'; title = desc || type; subtitle = type;
    }
    const g = xGroup(groups, String(m.marketId || (rawType + '|' + desc)), {
      category: category, format: format, type: type, statKey: category === 'team' ? 'team_total' : xPropStatKey(type),
      entityType: category === 'team' ? 'team' : (category === 'props' ? 'athlete' : ''), entityId: '', entityName: entityName,
      line: line, lineText: lineText, title: title, subtitle: subtitle
    });
    outs.forEach(function (o, i) {
      const other = outs[i === 0 ? 1 : 0];
      const bid = probability(other && other.bid && other.bid.price);
      if (bid == null) return;
      const ask = 1 - bid;
      const odds = americanFromProbability(ask);
      if (odds == null) return;
      const sideRaw = String(o.side || '').toUpperCase();
      const name = String(o.name || '').trim();
      const selLabel = sideRaw === 'OVER' || /^over\b/i.test(name) ? 'Over' : sideRaw === 'UNDER' || /^under\b/i.test(name) ? 'Under' :
        sideRaw === 'YES' ? 'Yes' : sideRaw === 'NO' ? 'No' : (name || sideRaw || ('Option ' + (i + 1)));
      const selKey = sideRaw === 'OVER' ? 'over' : sideRaw === 'UNDER' ? 'under' : sideRaw === 'YES' ? 'yes' : sideRaw === 'NO' ? 'no' : sideRaw === 'HOME' ? 'home' : sideRaw === 'AWAY' ? 'away' : (i === 0 ? 'a' : 'b');
      let legText;
      if (format === 'ou') {
        const prefix = category === 'game' ? '' : (entityName ? entityName + ' ' : '');
        const suffix = category === 'game' ? type : type;
        legText = (prefix + selLabel + ' ' + (lineText || '') + ' ' + suffix).replace(/\s+/g, ' ').trim();
      } else if (format === 'spread') {
        legText = (selLabel + ' ' + type).replace(/\s+/g, ' ').trim();
      } else if (format === 'moneyline') {
        legText = (selLabel + ' ' + type).replace(/\s+/g, ' ').trim();
      } else {
        legText = (title && title.toLowerCase() !== type.toLowerCase() ? title + ' · ' + selLabel : type + ' · ' + selLabel);
      }
      xAddSelection(g, selKey, selLabel, odds, legText);
    });
  });
  return { groups: xCoordinated(groups), updated: new Date().toISOString() };
}

const POLY_PROP_LABELS = {
  points: 'Points', rebounds: 'Rebounds', assists: 'Assists', threes: '3-Pointers Made', steals: 'Steals', blocks: 'Blocks',
  points_rebounds_assists: 'Points + Rebounds + Assists', points_rebounds: 'Points + Rebounds', points_assists: 'Points + Assists',
  rebounds_assists: 'Rebounds + Assists', double_double: 'Double Double', triple_double: 'Triple Double'
};
async function fetchPolyProps(lg, slug) {
  const data = await fetchJson('https://gamma-api.polymarket.com/events?slug=' + encodeURIComponent(slug), 20000);
  const ev = Array.isArray(data) ? data[0] : data;
  const groups = new Map();
  const ms = (ev && ev.markets) || [];
  function askFor(m, i) {
    if (i === 0) return probability(m.bestAsk);
    const bid = probability(m.bestBid);
    return bid != null ? 1 - bid : null;
  }
  ms.forEach(function (m) {
    if (m.closed || m.active === false || m.acceptingOrders === false) return;
    let outs;
    try { outs = JSON.parse(m.outcomes || '[]'); } catch (e) { outs = []; }
    if (!Array.isArray(outs) || outs.length !== 2) return;
    const rawType = String(m.sportsMarketType || '').toLowerCase();
    const period = /^first_half_/.test(rawType) ? '1H' : /^second_half_/.test(rawType) ? '2H' :
      (/^(q[1-4])_/.test(rawType) ? rawType.slice(0, 2).toUpperCase() : '');
    const baseType = rawType.replace(/^(first_half_|second_half_|q[1-4]_)/, '');
    const question = String(m.question || '').replace(/\s+/g, ' ').trim();
    const propMatch = question.match(/^(.+?):\s*(.+?)\s+O\/U\s+([\d.]+)$/i);
    const teamTotalMatch = question.match(/^(.+?)\s+Team Total(?:\s+([\d.]+))?:?\s*(?:O\/U\s*)?([\d.]+)?$/i);
    let category = 'specials', format = 'single', type = baseType ? baseType.replace(/_/g, ' ') : 'Market';
    let entityName = '', title = question, subtitle = '', line = num(m.line), lineText = '', statKey = xPropStatKey(type);
    let labels = outs.map(function (o, i) { return String(o); }), keys = ['a', 'b'];
    if (teamTotalMatch || baseType === 'team_totals') {
      category = 'team'; format = 'ou';
      entityName = teamTotalMatch ? teamTotalMatch[1].trim() : (question.split(':')[0] || '').replace(/\b(1H|2H|1Q|2Q|3Q|4Q)\b/ig, '').replace(/\bTeam Total\b/ig, '').trim();
      if (line == null) line = num(teamTotalMatch ? (teamTotalMatch[3] || teamTotalMatch[2]) : (question.match(/([\d.]+)\s*$/) || [])[1]);
      lineText = line != null ? String(line) : (teamTotalMatch ? (teamTotalMatch[3] || teamTotalMatch[2] || '') : '');
      type = (period ? period + ' ' : '') + 'Team Total';
      title = entityName || 'Team Total'; subtitle = type + (lineText ? ' · ' + lineText : '');
      statKey = 'team_total'; labels = ['Over', 'Under']; keys = ['over', 'under'];
    } else if (baseType === 'spreads') {
      category = 'game'; format = 'spread';
      if (line == null) { const lm = question.match(/\(([+-]?[\d.]+)\)/); line = lm ? num(lm[1]) : null; }
      if (line == null) return;
      const neg = -Math.abs(line), pos = Math.abs(line);
      const firstLine = line < 0 ? neg : pos, secondLine = line < 0 ? pos : neg;
      labels = [outs[0] + ' ' + (firstLine > 0 ? '+' : '') + firstLine, outs[1] + ' ' + (secondLine > 0 ? '+' : '') + secondLine];
      keys = ['a', 'b']; type = (period ? period + ' ' : '') + 'Spread';
      title = type; subtitle = labels[0]; lineText = String(line); statKey = 'spread';
    } else if (baseType === 'totals') {
      category = 'game'; format = 'ou';
      if (line == null) { const lm = question.match(/O\/U\s*([\d.]+)/i); line = lm ? num(lm[1]) : null; }
      if (line == null) return;
      lineText = String(line); type = (period ? period + ' ' : '') + 'Total';
      title = type; subtitle = lineText; entityName = ''; statKey = 'total';
      labels = ['Over', 'Under']; keys = ['over', 'under'];
    } else if (baseType === 'moneyline') {
      category = 'game'; format = 'moneyline'; type = (period ? period + ' ' : '') + 'Moneyline';
      title = type; subtitle = question; labels = outs.map(String); keys = ['a', 'b']; statKey = 'moneyline';
    } else if (propMatch) {
      category = 'props'; format = 'ou';
      entityName = propMatch[1].trim();
      const statRaw = propMatch[2].trim();
      type = POLY_PROP_LABELS[baseType] || POLY_PROP_LABELS[xPropStatKey(statRaw)] || statRaw.replace(/\b\w/g, function (c) { return c.toUpperCase(); });
      if (line == null) line = num(propMatch[3]);
      lineText = line != null ? String(line) : propMatch[3];
      title = entityName; subtitle = type + (lineText ? ' · ' + lineText : '');
      statKey = xPropStatKey(type);
      labels = ['Over', 'Under']; keys = ['over', 'under'];
    } else {
      category = 'specials'; format = 'single'; type = baseType ? baseType.replace(/_/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); }) : 'Market';
      title = question; subtitle = type; labels = outs.map(String); keys = ['a', 'b']; statKey = xPropStatKey(type);
    }
    const g = xGroup(groups, String(m.slug || m.id || (question + '|' + lineText)), {
      category: category, format: format, type: type, statKey: statKey,
      entityType: category === 'team' ? 'team' : (category === 'props' ? 'athlete' : ''), entityId: '', entityName: entityName,
      line: line, lineText: lineText, title: title, subtitle: subtitle
    });
    outs.forEach(function (o, i) {
      const ask = askFor(m, i);
      if (ask == null) return;
      const odds = americanFromProbability(ask);
      if (odds == null) return;
      const selLabel = labels[i] || String(o);
      let legText;
      if (format === 'ou' && category === 'props') legText = (entityName + ' ' + selLabel + ' ' + lineText + ' ' + type).trim();
      else if (format === 'ou' && category === 'team') legText = (entityName + ' ' + selLabel + ' ' + lineText + ' ' + type).trim();
      else if (format === 'ou') legText = (selLabel + ' ' + lineText + ' ' + type).trim();
      else if (format === 'spread' || format === 'moneyline') legText = (selLabel + ' ' + type).trim();
      else legText = (question + ' · ' + selLabel).trim();
      xAddSelection(g, keys[i] || (i === 0 ? 'a' : 'b'), selLabel, odds, legText);
    });
  });
  return { groups: xCoordinated(groups), updated: new Date().toISOString() };
}

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
async function kalshiPropJson(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, 'accept': 'application/json' },
        signal: AbortSignal.timeout(14000)
      });
      if (res.status === 429) { if (attempt === 0) { await sleep(1500); continue; } return null; }
      if (!res.ok) return null;
      return await res.json();
    } catch (e) { if (attempt === 0) { await sleep(300); continue; } return null; }
  }
  return null;
}
async function fetchKalshiProps(lg, eventId) {
  const rawId = String(eventId || '');
  const groupKey = rawId.indexOf('-') >= 0 ? rawId.split('-').slice(1).join('-') : rawId;
  const seriesList = KALSHI_PROP_SERIES[lg.id] || [];
  const groups = new Map();
  for (let i = 0; i < seriesList.length; i++) {
    const series = seriesList[i][0], typeLabel = seriesList[i][1];
    if (i > 0) await sleep(110);
    const eventTicker = series + '-' + groupKey;
    const data = await kalshiPropJson('https://api.elections.kalshi.com/trade-api/v2/events/' + encodeURIComponent(eventTicker) + '?with_nested_markets=true');
    const ev = data && data.event;
    if (!ev || !Array.isArray(ev.markets)) continue;
    ev.markets.forEach(function (m) {
      if (m.status && m.status !== 'open' && m.status !== 'active') return;
      const yesAsk = probability(m.yes_ask_dollars), noAsk = probability(m.no_ask_dollars);
      if (yesAsk == null && noAsk == null) return;
      const titleRaw = String(m.title || m.yes_sub_title || '').replace(/\s+/g, ' ').trim();
      const ci = titleRaw.indexOf(':');
      let entityName = ci > 0 ? titleRaw.slice(0, ci).trim() : String(ev.title || typeLabel).split(':')[0].trim();
      const line = num(m.floor_strike);
      const lineText = line != null ? String(line) : '';
      const category = typeLabel === 'Team Total' || typeLabel === 'Team Yards' ? 'team' : 'props';
      if (category === 'team') {
        const tm = titleRaw.match(/^(.+?)\s+(?:over|under)\s+[\d.]+\s+(.*)$/i);
        if (tm && tm[1]) entityName = tm[1].trim();
      }
      const g = xGroup(groups, String(m.ticker || (entityName + '|' + lineText + '|' + typeLabel)), {
        category: category, format: line != null ? 'ou' : 'yesno', type: typeLabel, statKey: xPropStatKey(typeLabel),
        entityType: category === 'team' ? 'team' : 'athlete', entityId: '', entityName: entityName,
        line: line, lineText: lineText, title: entityName,
        subtitle: typeLabel + (lineText ? ' · ' + lineText : '')
      });
      if (line != null) {
        if (yesAsk != null) xAddSelection(g, 'over', 'Over', americanFromProbability(yesAsk), (entityName + ' Over ' + lineText + ' ' + typeLabel).trim());
        if (noAsk != null) xAddSelection(g, 'under', 'Under', americanFromProbability(noAsk), (entityName + ' Under ' + lineText + ' ' + typeLabel).trim());
      } else {
        if (yesAsk != null) xAddSelection(g, 'yes', 'Yes', americanFromProbability(yesAsk), (entityName + ' ' + typeLabel + ' Yes').trim());
        if (noAsk != null) xAddSelection(g, 'no', 'No', americanFromProbability(noAsk), (entityName + ' ' + typeLabel + ' No').trim());
      }
    });
  }
  return { groups: xCoordinated(groups), updated: new Date().toISOString() };
}
function fdRunnerOdds(r) {
  const a = num(r && r.winRunnerOdds && r.winRunnerOdds.americanDisplayOdds && r.winRunnerOdds.americanDisplayOdds.americanOdds);
  if (a != null && a !== 0) return Math.round(a);
  const dec = num(r && r.winRunnerOdds && r.winRunnerOdds.trueOdds && r.winRunnerOdds.trueOdds.decimalOdds && r.winRunnerOdds.trueOdds.decimalOdds.decimalOdds);
  if (dec != null && dec > 1) return dec >= 2 ? Math.round((dec - 1) * 100) : -Math.round(100 / (dec - 1));
  return null;
}
function fdRunnerSide(r) {
  const t = String(r && r.result && r.result.type || '').toUpperCase();
  if (t === 'OVER' || t === 'UNDER') return t.toLowerCase();
  const nm = String(r && r.runnerName || '');
  if (/\bover\b/i.test(nm)) return 'over';
  if (/\bunder\b/i.test(nm)) return 'under';
  return '';
}
function normalizeFanDuelEventPage(data) {
  const groups = new Map();
  const raw = (data && data.attachments && data.attachments.markets) || {};
  Object.keys(raw).forEach(function (mid) {
    const m = raw[mid];
    if (!m) return;
    if (m.marketStatus && m.marketStatus !== 'OPEN') return;
    const name = String(m.marketName || '').replace(/\s+/g, ' ').trim();
    const typeRaw = String(m.marketType || '').toUpperCase();
    const runners = (m.runners || []).filter(function (r) {
      return r && (!r.runnerStatus || r.runnerStatus === 'ACTIVE') && fdRunnerOdds(r) != null;
    });
    if (!name || !runners.length) return;
    const sides = runners.map(fdRunnerSide);
    const isOU = runners.length === 2 && sides[0] && sides[1] && sides[0] !== sides[1];
    let category = 'specials', format = 'single', type = name, statKey = xPropStatKey(name);
    let entityName = '', entityType = '', line = null, lineText = '', title = name, subtitle = '';
    if (isOU) {
      line = num(runners[0].handicap);
      if (line == null) line = num(runners[1].handicap);
      if (line == null) return;
      lineText = String(line);
      const dash = name.lastIndexOf(' - ');
      if (dash > 0) {
        const left = name.slice(0, dash).trim();
        const right = name.slice(dash + 3).trim();
        if (/^(?:1st|2nd|3rd|4th)\s+Quarter|^(?:1st|2nd)\s+Half/i.test(left)) {
          category = 'specials'; format = 'single'; subtitle = lineText;
        } else if (/team total/i.test(right) || /team total/i.test(left)) {
          category = 'team'; format = 'ou'; type = 'Team Total';
          entityName = left.replace(/\s*[-\u2013]\s*Team Total$/i, '').trim();
          entityType = 'team'; statKey = 'team_total';
          title = entityName || 'Team Total'; subtitle = 'Team Total \u00b7 ' + lineText;
        } else {
          category = 'props'; format = 'ou'; type = right;
          entityName = left; entityType = 'athlete';
          statKey = xPropStatKey(right);
          title = entityName; subtitle = right + ' \u00b7 ' + lineText;
        }
      } else if (/^Total\b/i.test(name) && !/team/i.test(name)) {
        category = 'game'; format = 'ou'; type = name; statKey = 'total';
        title = name; subtitle = lineText; entityName = '';
      } else {
        category = 'specials'; format = 'single';
      }
    } else if (/MONEY[_ ]LINE/.test(typeRaw) || /^Moneyline$/i.test(name)) {
      category = 'game'; format = 'moneyline'; type = 'Moneyline'; statKey = 'moneyline';
      title = 'Moneyline'; subtitle = ''; entityName = '';
    } else if (/HANDICAP|SPREAD/.test(typeRaw) || /^Spread$/i.test(name)) {
      category = 'game'; format = 'spread'; type = 'Spread'; statKey = 'spread';
      title = 'Spread'; subtitle = ''; entityName = '';
    } else {
      category = 'specials'; format = 'single'; type = name; statKey = xPropStatKey(name);
      title = name; subtitle = '';
    }
    const g = xGroup(groups, String(m.marketId || mid), {
      category: category, format: format, type: type, statKey: statKey,
      entityType: entityType, entityId: '', entityName: entityName,
      line: line, lineText: lineText, title: title, subtitle: subtitle
    });
    if (format === 'ou') {
      runners.forEach(function (r) {
        const side = fdRunnerSide(r);
        const odds = fdRunnerOdds(r);
        if (!side || odds == null) return;
        const label = side === 'over' ? 'Over' : 'Under';
        let legText;
        if (category === 'props') legText = (entityName + ' ' + label + ' ' + lineText + ' ' + type).replace(/\s+/g, ' ').trim();
        else if (category === 'team') legText = (entityName + ' ' + label + ' ' + lineText + ' Team Total').replace(/\s+/g, ' ').trim();
        else legText = (label + ' ' + lineText + ' ' + type).replace(/\s+/g, ' ').trim();
        xAddSelection(g, side, label, odds, legText);
      });
    } else {
      runners.forEach(function (r, i) {
        const odds = fdRunnerOdds(r);
        if (odds == null) return;
        const rawName = String(r.runnerName || '').trim();
        if (format === 'moneyline') {
          const label = rawName || ('Option ' + (i + 1));
          xAddSelection(g, i === 0 ? 'a' : 'b', label, odds, label + ' Moneyline');
        } else if (format === 'spread') {
          const h = num(r.handicap);
          const label = (rawName + (h != null ? ' ' + (h > 0 ? '+' : '') + h : '')).trim();
          xAddSelection(g, i === 0 ? 'a' : 'b', label, odds, label + ' Spread');
        } else {
          let label = rawName || ('Option ' + (i + 1));
          if (line != null && /^(over|under)$/i.test(rawName)) label = rawName + ' ' + lineText;
          const key = r.selectionId != null ? 's' + r.selectionId : ('a' + i);
          xAddSelection(g, key, label, odds, (name + ' \u00b7 ' + label).trim());
        }
      });
    }
  });
  return xCoordinated(groups);
}
async function fetchFanDuelProps(leagueId, eventId) {
  return cached('fdprops:' + leagueId + ':' + eventId, 12000, async function () {
    const page = await fanDuelJson(FD_API_BASE + '/event-page?eventId=' + encodeURIComponent(eventId) +
      '&tab=popular&_ak=' + FD_APP_KEY, 16000);
    return { groups: normalizeFanDuelEventPage(page), updated: new Date().toISOString() };
  });
}

async function apiBookProps(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const book = String(query.book || '').toLowerCase();
  if (book !== 'novig' && book !== 'poly' && book !== 'kalshi' && book !== 'fd') throw httpError(400, 'props feed is not available for that book');
  const eventId = String(query.event || '').trim();
  if (!eventId || eventId.length > 240) throw httpError(400, 'A valid event ID is required.');
  const provider = book === 'novig' ? 'Novig' : book === 'poly' ? 'Polymarket' : book === 'fd' ? 'FanDuel' : 'Kalshi';
  const ttl = book === 'kalshi' ? 20000 : 12000;
  const data = await cached('bookprops:' + book + ':' + lg.id + ':' + eventId, ttl, async function () {
    if (book === 'novig') return await fetchNovigProps(lg, eventId);
    if (book === 'poly') return await fetchPolyProps(lg, eventId);
    if (book === 'fd') return await fetchFanDuelProps(lg.id, eventId);
    return await fetchKalshiProps(lg, eventId);
  });
  const groups = data.groups || [];
  const offerCount = groups.reduce(function (n, g) { return n + g.selections.length; }, 0);
  return {
    league: lg.id, book: book, provider: provider, event: eventId,
    updated: data.updated || new Date().toISOString(),
    groups: groups, groupCount: groups.length, offerCount: offerCount, empty: !groups.length
  };
}

/* ------------------------------------------------------- entity hub lookup
 * One lightweight call for the Entity Live Market Hub: a player's team,
 * position, jersey, headshot and next fixture, or a team's next fixture.
 * The season log stays on /api/player and the market feeds on the prop routes.
 */
async function apiEntity(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const id = String(query.id || '');
  if (!id) throw httpError(400, 'missing id');
  const kind = query.kind === 'team' ? 'team' : 'player';
  const key = 'entity:' + lg.id + ':' + kind + ':' + id;
  return cached(key, 120000, async function () {
    if (kind === 'team') {
      const t = await apiTeam({ league: lg.id, id: id, light: '1' });
      const tm = t.team || {};
      const team = { id: String(tm.id || id), abbr: tm.abbr || query.abbr || '', name: tm.name || query.name || '', full: tm.full || tm.name || query.name || '', logo: tm.logo || '', color: tm.color || '' };
      const upcoming = t.upcoming || [];
      return {
        kind: 'team', league: lg.id, id: id, name: team.full || team.name || 'Team', abbr: team.abbr,
        logo: team.logo, color: team.color, position: '', jersey: '', headshot: '',
        team: team, record: t.record || '', standing: t.standing || '',
        upcoming: upcoming, event: upcoming[0] || null
      };
    }
    const p = await apiPlayer({ league: lg.id, id: id, log: '82', name: query.name || '' });
    const seasons = (p.seasons || []).filter(function (s) { return s && s.teamId; });
    const cur = seasons.length ? seasons[seasons.length - 1] : null;
    const teamId = String((cur && cur.teamId) || p.teamId || '');
    let team = { id: teamId, abbr: '', name: '', full: '', logo: '', color: '' };
    let upcoming = [];
    let rp = null;
    if (teamId) {
      try {
        const t = await apiTeam({ league: lg.id, id: teamId, light: '1' });
        const tm = t.team || {};
        team = { id: String(tm.id || teamId), abbr: tm.abbr || '', name: tm.name || '', full: tm.full || tm.name || '', logo: tm.logo || '', color: tm.color || '' };
        upcoming = t.upcoming || [];
        rp = (t.roster || []).filter(function (r) { return String(r.id) === id; })[0] || null;
      } catch (e) {}
    }
    return {
      kind: 'player', league: lg.id, id: id,
      name: (rp && rp.name) || p.displayName || query.name || ('Player ' + id),
      short: (rp && rp.short) || '',
      position: (rp && rp.pos) || (cur && cur.position) || p.position || '',
      jersey: (rp && rp.jersey) || p.jersey || '', headshot: (rp && rp.headshot) || p.headshot || '',
      team: team, upcoming: upcoming, event: upcoming[0] || null,
      gameSeason: p.gameSeason || ''
    };
  });
}

/* ------------------------------------------- injury & lineup impact
 * Conditional team and teammate splits built only from games that were
 * actually played. A player's game log holds the games they appeared in, so
 * every completed team game in the same window that is missing from the log
 * is a game they sat out. Nothing is filled in when a sample is empty.
 */

function iiNum(v) {
  if (v == null) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s || s === '-' || s === '—') return null;
  if (/^\d+:\d+$/.test(s)) {
    const parts = s.split(':');
    return Number(parts[0]) + Number(parts[1]) / 60;
  }
  const n = parseFloat(s);
  return isFinite(n) ? n : null;
}

function iiRound(v, digits) {
  if (v == null || !isFinite(v)) return null;
  const p = Math.pow(10, digits == null ? 1 : digits);
  return Math.round(v * p) / p;
}

function iiMean(list) {
  const values = (list || []).filter(function (v) { return v != null && isFinite(v); });
  if (!values.length) return null;
  return iiRound(values.reduce(function (a, b) { return a + b; }, 0) / values.length);
}

function iiInjury(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^(active|in|available)$/i.test(s)) return null;
  if (/injured reserve|^ir\b|^out\b|\bout$|suspend/i.test(s)) {
    return { key: 'OUT', label: 'OUT', raw: s, tone: 'out', returning: false };
  }
  if (/doubt/i.test(s)) {
    return { key: 'DOUBTFUL', label: 'DOUBTFUL', raw: s, tone: 'gtd', returning: false };
  }
  if (/day.?to.?day|gtd|game.?time/i.test(s)) {
    return { key: 'QUESTIONABLE', label: 'GTD', raw: s, tone: 'gtd', returning: false };
  }
  if (/question/i.test(s)) {
    return { key: 'QUESTIONABLE', label: 'QUESTIONABLE', raw: s, tone: 'gtd', returning: false };
  }
  return null;
}

function iiSplit(games) {
  const out = {
    games: (games || []).length, wins: 0, losses: 0,
    ppg: null, oppPpg: null, avgTotal: null, avgDiff: null,
    ats: { games: 0, covers: 0, misses: 0, pushes: 0, pct: null, avgMargin: null },
    ou: { games: 0, overs: 0, unders: 0, pushes: 0, pct: null }
  };
  let pf = 0, pa = 0, totalN = 0, diffSum = 0, marginSum = 0, marginN = 0;
  (games || []).forEach(function (g) {
    if (g.won) out.wins += 1; else out.losses += 1;
    if (g.mineScore != null && g.oppScore != null) {
      const mine = Number(g.mineScore), opp = Number(g.oppScore);
      if (isFinite(mine) && isFinite(opp)) {
        pf += mine;
        pa += opp;
        diffSum += mine - opp;
        totalN += 1;
      }
    }
    if (g.lineResult) {
      out.ats.games += 1;
      if (g.myCover === true) out.ats.covers += 1;
      else if (g.myCover === false) out.ats.misses += 1;
      else if (g.myLine != null) out.ats.pushes += 1;
      const margin = iiNum(g.myMargin);
      if (margin != null) { marginSum += margin; marginN += 1; }
      if (g.ouResult === 'over') out.ou.overs += 1;
      else if (g.ouResult === 'under') out.ou.unders += 1;
      else if (g.ouResult === 'push') out.ou.pushes += 1;
    }
  });
  if (totalN) {
    out.ppg = iiRound(pf / totalN);
    out.oppPpg = iiRound(pa / totalN);
    out.avgTotal = iiRound((pf + pa) / totalN);
    out.avgDiff = iiRound(diffSum / totalN);
  }
  const decided = out.ats.covers + out.ats.misses;
  out.ats.pct = decided ? iiRound((out.ats.covers / decided) * 100) : null;
  out.ats.avgMargin = marginN ? iiRound(marginSum / marginN) : null;
  const ouDecided = out.ou.overs + out.ou.unders;
  out.ou.pct = ouDecided ? iiRound((out.ou.overs / ouDecided) * 100) : null;
  out.ou.games = out.ats.games;
  return out;
}

function iiPlayerLog(leagueId, playerId) {
  return apiPlayer({ league: leagueId, id: String(playerId), log: '82' }).catch(function () { return null; });
}

/* Event-keyed PTS, REB, AST, PRA and MIN values from one player's log. */
function iiLogIndex(player) {
  const labels = (player && ((player.gameLabels && player.gameLabels.length) ? player.gameLabels : player.labels)) || [];
  const idx = {};
  labels.forEach(function (l, i) {
    const k = String(l || '').toUpperCase();
    if (!(k in idx)) idx[k] = i;
  });
  function cell(g, k) {
    if (idx[k] == null) return null;
    const st = g && g.stats;
    return st ? iiNum(st[idx[k]]) : null;
  }
  const byEvent = {};
  const games = (player && player.games) || [];
  games.forEach(function (g) {
    const id = String(g.eventId || '');
    if (!id) return;
    const PTS = cell(g, 'PTS'), REB = cell(g, 'REB'), AST = cell(g, 'AST'), MIN = cell(g, 'MIN');
    byEvent[id] = {
      PTS: PTS, REB: REB, AST: AST, MIN: MIN,
      PRA: (PTS != null && REB != null && AST != null) ? PTS + REB + AST : null
    };
  });
  return { byEvent: byEvent, games: games };
}

function iiWindowGames(teamDone, log) {
  const games = (log && log.games) || [];
  let list = teamDone || [];
  /* The player feed is capped at 82 games. Once the cap is reached, older
     team games fell outside the feed and must not be counted as missed. */
  if (games.length >= 82) {
    const stamps = games.map(function (g) { return Date.parse(g.date || ''); }).filter(function (n) { return !!n; });
    if (stamps.length) {
      const cut = Math.min.apply(null, stamps);
      list = list.filter(function (g) { return (Date.parse(g.date || '') || 0) >= cut; });
    }
  }
  if (!list.length) list = (teamDone || []).slice(0, 82);
  return list;
}

function iiStatAverages(rows) {
  const keys = ['PTS', 'REB', 'AST', 'PRA', 'MIN'];
  const out = {};
  keys.forEach(function (k) {
    out[k] = iiMean((rows || []).map(function (r) { return r ? r[k] : null; }));
  });
  return out;
}

function iiBoxParticipants(game, teamId) {
  if (!game || !game.boxPlayers) return [];
  const box = game.boxPlayers.filter(function (p) { return p.team && String(p.team.id) === String(teamId); })[0];
  if (!box) return [];
  const seen = {}, out = [];
  (box.groups || []).forEach(function (group) {
    const labels = group.labels || [];
    let minIdx = -1;
    for (let i = 0; i < labels.length; i++) if (String(labels[i] || '').toUpperCase() === 'MIN') { minIdx = i; break; }
    (group.athletes || []).forEach(function (a) {
      if (!a || !a.id || a.dnp) return;
      let p = seen[a.id];
      if (!p) {
        p = seen[a.id] = {
          id: String(a.id), name: a.name || '', pos: a.pos || '', headshot: a.headshot || null,
          jersey: a.jersey || '', starter: !!a.starter, groups: 0, order: out.length,
          minutes: null
        };
        out.push(p);
      }
      p.groups += 1;
      if (a.starter) p.starter = true;
      if (minIdx >= 0 && a.stats && a.stats[minIdx] != null) {
        const mins = iiNum(a.stats[minIdx]);
        if (mins != null) p.minutes = Math.max(p.minutes == null ? 0 : p.minutes, mins);
      }
    });
  });
  return out;
}

async function iiMainLines(league, eventId) {
  if (!eventId || !/^\d{1,16}$/.test(String(eventId))) return {};
  try {
    const d = await apiDkProps({ league: league.id, game: String(eventId) });
    const out = {};
    (d.markets || []).forEach(function (m) {
      const pid = String(m.id || '');
      const line = iiNum(m.line);
      if (!pid || line == null) return;
      const type = String(m.type || '').trim();
      let stat = '', label = '', rank = 9;
      if (/points.*rebounds.*assists/i.test(type)) { stat = 'PRA'; label = 'PRA'; rank = 1; }
      else if (/^total points\s*$/i.test(type)) { stat = 'PTS'; label = 'PTS'; rank = 0; }
      else if (/^total rebounds\s*$/i.test(type)) { stat = 'REB'; label = 'REB'; rank = 2; }
      else if (/^total assists\s*$/i.test(type)) { stat = 'AST'; label = 'AST'; rank = 3; }
      else return;
      const cur = out[pid];
      if (!cur || rank < cur.rank) out[pid] = { stat: stat, label: label, line: line, rank: rank };
    });
    return out;
  } catch (e) {
    return {};
  }
}

function iiCandidateSummary(c) {
  return {
    id: c.id, name: c.name, pos: c.pos, jersey: c.jersey, headshot: c.headshot,
    status: c.statusKey, statusLabel: c.statusLabel, statusRaw: c.statusRaw,
    tone: c.statusTone, returning: !!c.returning,
    playedGames: c.playedGames, missedGames: c.missedGames, sampleGames: c.sampleGames,
    seasonAvgMin: c.seasonAvgMin
  };
}

async function iiDiscovery(lg, teamId) {
  const team = await apiTeam({ league: lg.id, id: teamId });
  const teamMeta = team.team || { id: String(teamId), abbr: '', name: '', full: '', logo: null, color: null };
  const done = (team.games || []).filter(function (g) {
    return g.state === 'final' && g.mineScore != null && g.oppScore != null;
  }).sort(function (a, b) { return (Date.parse(b.date || '') || 0) - (Date.parse(a.date || '') || 0); });
  const roster = team.roster || [];
  const rosterById = {};
  roster.forEach(function (r) { rosterById[String(r.id)] = r; });

  function build(r, log, info) {
    const vals = iiLogIndex(log);
    const played = {};
    Object.keys(vals.byEvent).forEach(function (id) { played[id] = 1; });
    const windowGames = iiWindowGames(done, log);
    const withGames = windowGames.filter(function (g) { return !!played[String(g.id)]; });
    const withoutGames = windowGames.filter(function (g) { return !played[String(g.id)]; });
    const mins = Object.keys(vals.byEvent).map(function (id) { return vals.byEvent[id].MIN; });
    return {
      id: String(r.id), name: r.name || '', pos: r.pos || '', jersey: r.jersey || '', headshot: r.headshot || null,
      statusKey: info.key, statusLabel: info.label, statusRaw: info.raw, statusTone: info.tone,
      returning: !!info.returning,
      seasonAvgMin: iiMean(mins),
      playedGames: withGames.length, missedGames: withoutGames.length, sampleGames: windowGames.length,
      _log: log, _vals: vals, _with: withGames, _without: withoutGames
    };
  }

  const out = [];
  const statusRoster = roster.filter(function (r) { return !!iiInjury(r.injury); });
  const statusLogs = await pool(statusRoster, 6, function (r) { return iiPlayerLog(lg.id, r.id); });
  statusRoster.forEach(function (r, i) {
    const info = iiInjury(r.injury);
    const log = statusLogs[i];
    if (!log || !log.games || !log.games.length) return;
    const c = build(r, log, info);
    /* A player with no games in the log has no with-player side to compare. */
    if (!c.playedGames) return;
    out.push(c);
  });

  /* Recently returning: an active player who played the latest completed
     game but sat out one of the team's last eight games. Only rotation
     players in the latest box score are checked so a whole roster is never
     fetched on every sheet open. */
  if (done.length) {
    try {
      const latest = await apiGame({ league: lg.id, id: String(done[0].id) });
      const parts = iiBoxParticipants(latest, teamId).filter(function (p) {
        const r = rosterById[p.id];
        return r && !iiInjury(r.injury);
      }).slice(0, 8);
      const logs = await pool(parts, 5, function (p) { return iiPlayerLog(lg.id, p.id); });
      const recent = [];
      const latestId = String(done[0].id);
      parts.forEach(function (p, i) {
        const log = logs[i];
        if (!log || !log.games || !log.games.length) return;
        const vals = iiLogIndex(log);
        if (!vals.byEvent[latestId]) return;
        let recentMiss = false;
        done.slice(0, 8).forEach(function (g) { if (!vals.byEvent[String(g.id)]) recentMiss = true; });
        if (!recentMiss) return;
        const mins = Object.keys(vals.byEvent).map(function (id) { return vals.byEvent[id].MIN; });
        const avgMin = iiMean(mins);
        if (lg.sport === 'basketball' && !p.starter && !(avgMin != null && avgMin >= 18)) return;
        const r = rosterById[p.id];
        const c = build(r, log, { key: 'IN', label: 'IN', raw: 'Active', tone: 'in', returning: true });
        if (!c.missedGames) return;
        recent.push(c);
      });
      recent.sort(function (a, b) {
        return (b.seasonAvgMin || 0) - (a.seasonAvgMin || 0) || b.missedGames - a.missedGames;
      });
      recent.slice(0, 2).forEach(function (c) { out.push(c); });
    } catch (e) { /* leave returning list empty */ }
  }

  out.sort(function (a, b) {
    if ((a.returning ? 0 : 1) !== (b.returning ? 0 : 1)) return (a.returning ? 1 : 0) - (b.returning ? 1 : 0);
    const am = a.seasonAvgMin, bm = b.seasonAvgMin;
    if (am != null && bm != null && am !== bm) return bm - am;
    if (am != null && bm == null) return -1;
    if (am == null && bm != null) return 1;
    if (b.playedGames !== a.playedGames) return b.playedGames - a.playedGames;
    return b.missedGames - a.missedGames;
  });

  const up = (team.upcoming || []).filter(function (g) { return g && g.id; })[0] || null;
  return {
    team: team, meta: teamMeta, done: done, rosterById: rosterById,
    defaultEventId: up ? String(up.id) : '',
    players: out.slice(0, 6)
  };
}

async function iiFocus(lg, disc, cand, eventId) {
  const teamMeta = disc.meta || {};
  const played = cand._vals.byEvent;
  const withGames = cand._with, withoutGames = cand._without;
  const withSplit = iiSplit(withGames), withoutSplit = iiSplit(withoutGames);
  const focus = {
    player: {
      id: cand.id, name: cand.name, pos: cand.pos, jersey: cand.jersey, headshot: cand.headshot,
      status: cand.statusKey, statusLabel: cand.statusLabel, statusRaw: cand.statusRaw,
      tone: cand.statusTone, returning: !!cand.returning
    },
    sample: { games: cand.sampleGames, played: withGames.length, missed: withoutGames.length, seasonAvgMin: cand.seasonAvgMin },
    teamImpact: {
      without: withoutSplit,
      with: withSplit,
      ppgDelta: (withoutSplit.ppg != null && withSplit.ppg != null) ? iiRound(withoutSplit.ppg - withSplit.ppg) : null,
      totalDelta: (withoutSplit.avgTotal != null && withSplit.avgTotal != null) ? iiRound(withoutSplit.avgTotal - withSplit.avgTotal) : null,
      diffDelta: (withoutSplit.avgDiff != null && withSplit.avgDiff != null) ? iiRound(withoutSplit.avgDiff - withSplit.avgDiff) : null
    },
    empty: withoutGames.length === 0,
    replacement: null,
    teammates: []
  };
  if (!withoutGames.length) return focus;

  const missedId = String(withoutGames[0].id);
  const linesP = iiMainLines(lg, eventId);
  const boxP = apiGame({ league: lg.id, id: missedId }).catch(function () { return null; });
  const res = await Promise.all([boxP, linesP]);
  const box = res[0], lines = res[1] || {};
  if (!box) return focus;

  const rosterById = disc.rosterById || {};
  const allParts = iiBoxParticipants(box, teamMeta.id || '').filter(function (p) { return p.id !== cand.id; });
  function samePos(p) {
    return !!(cand.pos && p.pos && String(p.pos).toUpperCase() === String(cand.pos).toUpperCase());
  }
  allParts.sort(function (a, b) {
    return (samePos(b) ? 1 : 0) - (samePos(a) ? 1 : 0) ||
      (b.starter ? 1 : 0) - (a.starter ? 1 : 0) ||
      (b.minutes || 0) - (a.minutes || 0) || a.order - b.order;
  });
  const picked = allParts.slice(0, lg.sport === 'basketball' ? 14 : 10);
  const logs = await pool(picked, 5, function (p) { return iiPlayerLog(lg.id, p.id); });
  const rows = [];
  const withoutIdSet = {};
  withoutGames.forEach(function (g) { withoutIdSet[String(g.id)] = 1; });

  picked.forEach(function (p, i) {
    const log = logs[i];
    if (!log || !log.games || !log.games.length) return;
    const vals = iiLogIndex(log);
    const allRows = Object.keys(vals.byEvent).map(function (id) { return vals.byEvent[id]; });
    const withoutRows = Object.keys(vals.byEvent).filter(function (id) { return !!withoutIdSet[id]; }).map(function (id) { return vals.byEvent[id]; });
    if (!withoutRows.length) return;
    const season = iiStatAverages(allRows);
    const wAvg = iiStatAverages(withoutRows);
    const delta = {};
    ['PTS', 'REB', 'AST', 'PRA', 'MIN'].forEach(function (k) {
      delta[k] = (wAvg[k] != null && season[k] != null) ? iiRound(wAvg[k] - season[k]) : null;
    });
    const lineInfo = lines[p.id] || null;
    let prop = null;
    if (lineInfo && lineInfo.line != null) {
      const key = lineInfo.stat;
      const hitVals = withoutRows.map(function (r) { return r[key]; }).filter(function (v) { return v != null; });
      const hits = hitVals.filter(function (v) { return v >= lineInfo.line; }).length;
      prop = {
        stat: key, label: lineInfo.label || key, line: lineInfo.line, source: 'DraftKings',
        hits: hits, of: hitVals.length,
        hitRate: hitVals.length ? Math.round((hits / hitVals.length) * 100) : null
      };
    } else {
      /* No book line posted yet: fall back to the same median-of-last-ten
         model line props.js uses, and label its source as model. */
      const key = season.PTS != null ? 'PTS' : (season.PRA != null ? 'PRA' : (season.REB != null ? 'REB' : (season.AST != null ? 'AST' : '')));
      const recent = key ? allRows.slice(0, 10).map(function (r) { return r[key]; }).filter(function (v) { return v != null; }) : [];
      if (recent.length >= 3) {
        const sorted = recent.slice().sort(function (a, b) { return a - b; });
        const mid = Math.floor(sorted.length / 2);
        const med = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
        const line = Math.max(0.5, Math.round(med * 2) / 2);
        const hitVals = withoutRows.map(function (r) { return r[key]; }).filter(function (v) { return v != null; });
        const hits = hitVals.filter(function (v) { return v >= line; }).length;
        prop = {
          stat: key, label: key, line: line, source: 'model',
          hits: hits, of: hitVals.length,
          hitRate: hitVals.length ? Math.round((hits / hitVals.length) * 100) : null
        };
      }
    }
    const r = rosterById[p.id] || {};
    rows.push({
      id: String(p.id), name: r.name || p.name || '', pos: p.pos || r.pos || '', jersey: r.jersey || p.jersey || '',
      headshot: r.headshot || p.headshot || null,
      games: withoutRows.length, season: season, without: wAvg, delta: delta, prop: prop,
      startedMissed: !!p.starter, boxMinutes: p.minutes != null ? iiRound(p.minutes) : null,
      _order: p.order, _minutes: p.minutes, _isSamePos: samePos(p)
    });
  });

  const poolRep = rows.filter(function (r) { return r._isSamePos; });
  const repList = (poolRep.length ? poolRep : rows).slice().sort(function (a, b) {
    return (b.startedMissed ? 1 : 0) - (a.startedMissed ? 1 : 0) ||
      ((b.delta.MIN != null ? b.delta.MIN : -999) - (a.delta.MIN != null ? a.delta.MIN : -999)) ||
      (b._minutes || 0) - (a._minutes || 0) || a._order - b._order;
  });
  let repl = repList[0] || null;
  if (!repl) {
    const rawRep = picked.filter(samePos)[0] || picked.filter(function (p) { return p.starter; })[0] || picked[0];
    if (rawRep) {
      const r = rosterById[rawRep.id] || {};
      focus.replacement = {
        id: String(rawRep.id), name: r.name || rawRep.name || '', pos: rawRep.pos || r.pos || '',
        jersey: r.jersey || rawRep.jersey || '', headshot: r.headshot || rawRep.headshot || null,
        games: 0, started: !!rawRep.starter, deltaMin: null, withoutMin: null
      };
    }
  }
  const marked = {};
  if (repl) {
    marked[repl.id] = 1;
    focus.replacement = {
      id: repl.id, name: repl.name, pos: repl.pos, jersey: repl.jersey, headshot: repl.headshot,
      games: repl.games, started: repl.startedMissed,
      deltaMin: repl.delta.MIN, withoutMin: repl.without.MIN
    };
  }

  function impactScore(r) {
    return (r.delta.PRA || 0) * 1.0 + (r.delta.PTS || 0) * 0.6 + (r.delta.MIN || 0) * 0.25 + (r.without.PTS || 0) * 0.04;
  }
  const teammates = rows.filter(function (r) {
    return r.without.PTS != null || r.without.REB != null || r.without.AST != null;
  }).sort(function (a, b) { return impactScore(b) - impactScore(a); }).slice(0, 4);
  focus.teammates = teammates.map(function (r) {
    return {
      id: r.id, name: r.name, pos: r.pos, jersey: r.jersey, headshot: r.headshot,
      teamAbbr: teamMeta.abbr || '', teamName: teamMeta.name || teamMeta.full || '',
      games: r.games, season: r.season, without: r.without, delta: r.delta, prop: r.prop,
      startedMissed: r.startedMissed, isReplacement: !!marked[r.id]
    };
  });
  return focus;
}

async function apiInjuryImpact(query) {
  const lg = BY_ID[query.league];
  if (!lg) throw httpError(400, 'unknown league');
  const teamId = String(query.team || query.id || '').trim();
  if (!teamId) throw httpError(400, 'missing team');
  const eventRaw = String(query.event || '').trim();
  const eventId = /^\d{1,16}$/.test(eventRaw) ? eventRaw : '';
  const wanted = String(query.player || '').trim();
  const key = 'injuryimpact:' + lg.id + ':' + teamId + ':' + eventId + ':' + wanted;
  return cached(key, 120000, async function () {
    const disc = await cached('injurydisc:' + lg.id + ':' + teamId, 180000, function () {
      return iiDiscovery(lg, teamId);
    });
    const ev = eventId || disc.defaultEventId || '';
    const players = disc.players || [];
    const sel = players.filter(function (p) { return p.id === wanted; })[0] || players[0] || null;
    let focus = null;
    if (sel) {
      focus = await cached('injuryfocus:' + lg.id + ':' + teamId + ':' + sel.id + ':' + ev, 120000, function () {
        return iiFocus(lg, disc, sel, ev);
      });
    }
    return {
      league: lg.id, team: disc.meta, eventId: ev || null,
      players: players.map(iiCandidateSummary), selected: sel ? sel.id : null, focus: focus
    };
  });
}

/* ------------------------------------------------------------------- router */

const ROUTES = {
  '/api/prop-availability': apiPropAvailability,
  '/api/boxing/divisions': async function () { return { divisions: BOXING_CLASSES, publishers: BOXING_PUBLISHERS }; },
  '/api/boxing/photos': apiBoxingPhotos,
  '/api/boxing/rankings': apiBoxingRankings,
  '/api/boxing/schedule': apiBoxingSchedule,
  '/api/boxing/results': apiBoxingResults,
  '/api/boxing/search': apiBoxingSearch,
  '/api/boxing/fighter': apiBoxingFighter,
  '/api/boxing/fight': apiBoxingFight,
  '/api/ufc/rankings': apiUfcRankings,
  '/api/ufc/events': apiUfcEvents,
  '/api/ufc/event': apiUfcEvent,
  '/api/ufc/photos': apiUfcPhotos,
  '/api/ufc/fighter': apiUfcFighter,
  '/api/ufc/fight': apiUfcFight,
  '/api/leagues': async function () { return { leagues: LEAGUES }; },
  '/api/board': apiBoard,
  '/api/game': apiGame,
  '/api/team': apiTeam,
  '/api/injury-impact': apiInjuryImpact,
  '/api/entity': apiEntity,
  '/api/matchup': apiMatchup,
  '/api/odds': apiOdds,
  '/api/book-odds': apiBookOdds,
  '/api/news': apiNews,
  '/api/standings': apiStandings,
  '/api/cfb/bracket': apiCfbBracket,
  '/api/search': apiSearch,
  '/api/player': apiPlayer,
  '/api/dk-props': apiDkProps,
  '/api/dk-futures': apiDkFutures,
  '/api/book-props': apiBookProps,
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
      if (pathname === '/api/slips/resolve') {
        send(req, res, 200, await slipsStore.resolveLink(body));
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
