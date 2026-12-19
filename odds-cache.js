'use strict';
/*
 * Shared in-memory caches for the live server.
 * Scores, odds, props and stats stay in separate LRU maps so a burst of
 * one kind cannot evict the rolling board. A failed refresh returns the
 * last good payload marked stale instead of a blank slate.
 */

const BUCKETS = {
  scores: { max: 480 },
  odds: { max: 900 },
  props: { max: 480 },
  stats: { max: 480 }
};

const maps = {
  scores: new Map(),
  odds: new Map(),
  props: new Map(),
  stats: new Map()
};

const backoffUntil = new Map();
const leagueTouched = new Map();

function bucketName(key) {
  const k = String(key || '');
  if (/^(board:|sb:|wx:|roof:|game:)/.test(k)) return 'scores';
  if (/^(odds:|bookodds:|fdpage:|teamline:)/.test(k)) return 'odds';
  if (/^(dkprops:|dkfutures:|bookprops:|fdprops:|propavail:)/.test(k)) return 'props';
  return 'stats';
}

function storeFor(key) {
  return maps[bucketName(key)];
}

function touch(map, key, entry) {
  if (map.has(key)) map.delete(key);
  map.set(key, entry);
}

function prune(name) {
  const map = maps[name];
  const max = BUCKETS[name].max;
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) return;
    map.delete(oldest.value);
  }
}

function iso(at) {
  return new Date(at || Date.now()).toISOString();
}

function markStale(data, entry, source) {
  if (data == null || typeof data !== 'object') return data;
  const copy = Array.isArray(data) ? data.slice() : Object.assign({}, data);
  copy.stale = true;
  copy.staleAt = iso(entry.at);
  copy.stale_at = copy.staleAt;
  copy.source = source || entry.source || 'cache';
  copy.ageMs = Math.max(0, Date.now() - (entry.at || Date.now()));
  return copy;
}

function freshnessOf(data, fallbackSource) {
  const at = data && data.fetchedAt ? data.fetchedAt : Date.now();
  const stale = !!(data && data.stale);
  return {
    stale: stale,
    staleAt: stale ? (data.staleAt || data.stale_at || iso(at)) : null,
    source: (data && data.source) || fallbackSource || 'espn',
    ageMs: data && data.ageMs != null ? data.ageMs : Math.max(0, Date.now() - at),
    fetchedAt: at
  };
}

function attachFreshness(payload, source) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const fresh = freshnessOf(payload, source);
  payload.stale = fresh.stale;
  payload.staleAt = fresh.staleAt;
  payload.source = payload.source || fresh.source;
  payload.ageMs = fresh.ageMs;
  if (!payload.fetchedAt) payload.fetchedAt = fresh.fetchedAt;
  return payload;
}

function peek(key) {
  const map = storeFor(key);
  const hit = map.get(key);
  if (!hit) return null;
  touch(map, key, hit);
  return hit;
}

function cached(key, ttl, fn, options) {
  const map = storeFor(key);
  const hit = map.get(key);
  if (hit && hit.data && Date.now() - hit.at < ttl) {
    touch(map, key, hit);
    return Promise.resolve(hit.data);
  }
  if (hit && hit.pending) return hit.pending;
  const entry = {
    at: hit ? hit.at : 0,
    data: hit ? hit.data : null,
    pending: null,
    source: (options && options.source) || (hit && hit.source) || null
  };
  entry.pending = (async function () {
    try {
      const data = await fn();
      entry.at = Date.now();
      entry.data = data;
      if (data && typeof data === 'object' && !Array.isArray(data) && !data.fetchedAt) {
        data.fetchedAt = entry.at;
      }
      return data;
    } catch (err) {
      if (entry.data && !(options && options.noStale)) {
        return markStale(entry.data, entry, options && options.source);
      }
      throw err;
    } finally {
      entry.pending = null;
    }
  })();
  touch(map, key, entry);
  prune(bucketName(key));
  return entry.pending;
}

function hostOf(url) {
  try { return new URL(url).host; } catch (e) { return String(url || ''); }
}

function noteBackoff(url, err) {
  const status = err && (err.status || err.statusCode);
  const msg = String((err && err.message) || '');
  const is429 = status === 429 || /\b429\b/.test(msg);
  if (!is429) return;
  let waitMs = 15000;
  const raw = err && (err.retryAfter || err.retryAfterSec);
  if (raw != null && raw !== '') {
    const n = Number(raw);
    if (isFinite(n) && n >= 0) waitMs = n > 1000 ? n : n * 1000;
    else {
      const when = Date.parse(String(raw));
      if (isFinite(when)) waitMs = Math.max(1000, when - Date.now());
    }
  }
  waitMs = Math.min(Math.max(waitMs, 1000), 120000);
  const host = hostOf(url);
  const until = Date.now() + waitMs;
  const prev = backoffUntil.get(host) || 0;
  if (until > prev) backoffUntil.set(host, until);
}

function backoffRemaining(url) {
  const until = backoffUntil.get(hostOf(url)) || 0;
  return Math.max(0, until - Date.now());
}

function throwIfBackoff(url) {
  const left = backoffRemaining(url);
  if (!left) return;
  const err = new Error('upstream 429 for ' + url + ' (backoff ' + left + 'ms)');
  err.status = 429;
  err.retryAfter = Math.ceil(left / 1000);
  throw err;
}

function touchLeague(id) {
  if (!id) return;
  leagueTouched.set(String(id), Date.now());
}

function recentLeagues(maxAgeMs) {
  const cut = Date.now() - (maxAgeMs || 120000);
  const out = [];
  leagueTouched.forEach(function (at, id) {
    if (at >= cut) out.push(id);
  });
  return out;
}

function sizes() {
  return {
    scores: maps.scores.size,
    odds: maps.odds.size,
    props: maps.props.size,
    stats: maps.stats.size,
    total: maps.scores.size + maps.odds.size + maps.props.size + maps.stats.size
  };
}

module.exports = {
  cached: cached,
  peek: peek,
  markStale: markStale,
  attachFreshness: attachFreshness,
  freshnessOf: freshnessOf,
  noteBackoff: noteBackoff,
  backoffRemaining: backoffRemaining,
  throwIfBackoff: throwIfBackoff,
  touchLeague: touchLeague,
  recentLeagues: recentLeagues,
  sizes: sizes,
  bucketName: bucketName
};
