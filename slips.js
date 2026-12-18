'use strict';
/*
 * DEGENKINGS — shared bet slips.
 *
 * Users post a bet link from DraftKings, FanDuel or Novig together with the
 * slip's legs. No book exposes readable legs to a link (DraftKings and FanDuel
 * have no public slip API; Novig's catalog needs signed partner keys and its
 * share links carry only outcome IDs), so the legs are pasted. This module
 * parses them into structured legs, keeps the validated link, and stores the
 * result for the community feed so other users can view every leg and tail it.
 * Storage is a small JSON file on the server: durable across restarts on a
 * normal host, wiped when a container is rebuilt.
 */

const fs = require('node:fs');
const path = require('node:path');

const STORE_FILE = path.join(__dirname, '.slips.store.json');
const MAX_SLIPS = 200;
const MAX_LEGS = 20;
const MAX_TEXT = 4000;

let slips = [];

(function load() {
  try {
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const list = JSON.parse(raw);
    if (Array.isArray(list)) slips = list.slice(0, MAX_SLIPS);
  } catch (e) {
    slips = [];
  }
})();

let writeTimer = null;
function persist() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(function () {
    writeTimer = null;
    try {
      fs.writeFileSync(STORE_FILE, JSON.stringify(slips.slice(0, MAX_SLIPS)));
    } catch (e) {
      /* A read-only filesystem only loses persistence, not the feature. */
    }
  }, 300);
  if (writeTimer.unref) writeTimer.unref();
}

function bad(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function clean(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 200);
}

function decimalOf(american) {
  const n = Number(american);
  if (!isFinite(n) || n === 0) return null;
  return n > 0 ? 1 + n / 100 : 1 + 100 / Math.abs(n);
}

function americanOf(decimal) {
  const d = Number(decimal);
  if (!isFinite(d) || d <= 1) return 0;
  return d >= 2 ? Math.round((d - 1) * 100) : -Math.round(100 / (d - 1));
}

function cleanLine(line) {
  return String(line)
    /* Bullets and list numbers only, and only when followed by a space: a
       leading "-115" is a price, not a bullet. */
    .replace(/^\s*(?:\d+[.)]\s+|[-*•·]\s+)/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGameLine(line) {
  if (!/@|\bvs\.?\b|\bv\.?\b/i.test(line)) return false;
  const words = line.split(/\s+/);
  if (words.length > 9) return false;
  if (/(over|under|moneyline|\bml\b|points|rebounds|assists|yards|goals)/i.test(line)) return false;
  return /^[A-Za-z0-9.'’ -]{2,28}\s+(?:@|vs\.?|v\.?)\s+[A-Za-z0-9.'’ -]{2,28}$/i.test(line);
}

/* Odds are the trailing token, optionally in parentheses. A bare spread such as
   "-3.5" is not odds, so American prices need at least two digits. */
function splitOdds(line) {
  const m = line.match(/^(.*?)\s*\(?([+-]\d{2,4}|[1-9]\d*\.\d{1,2})\)?\s*$/);
  if (!m) return null;
  const rest = m[1].trim();
  if (!rest) return null;
  const token = m[2];
  let odds;
  if (token.charAt(0) === '+' || token.charAt(0) === '-') odds = Number(token);
  else {
    const dec = Number(token);
    if (!(dec > 1 && dec <= 100)) return null;
    odds = americanOf(dec);
  }
  if (!isFinite(odds) || odds === 0) return null;
  return { rest: rest, odds: odds };
}

const SIDE_RE = /^(.+?)\s+(over|under)\s+(\d+(?:\.\d+)?)\s*(.*)$/i;
const BARE_TOTAL_RE = /^(over|under)\s+(\d+(?:\.\d+)?)\s*(.*)$/i;
const STAT_HINT = /(point|rebound|assist|three|3-?point|steal|block|turnover|yard|pass|rush|reception|catch|target|shot|sog|goal|save|strikeout|hit|base|out|run|rbi|ace|double|kill|dig|map|round|ko|takedown|submission|touchdown|td|int|completion|carry|save|card|corner|foul)/i;

function makeLeg(text, odds, game) {
  const t = clean(text, 120);
  if (!t) return null;
  let kind = 'other';
  let side = '';
  let line = null;
  let team = '';
  let player = '';
  let stat = '';
  let m;

  if ((m = t.match(SIDE_RE))) {
    const subject = m[1].trim();
    line = Number(m[3]);
    side = m[2].toLowerCase();
    const statText = (m[4] || '').trim();
    const looksLikePlayer = subject.split(/\s+/).length >= 2 &&
      !/^(team|game|total|match|points?|goals?)$/i.test(subject);
    if (looksLikePlayer || statText) {
      kind = 'prop';
      player = subject;
      stat = statText;
    } else {
      kind = 'total';
      team = subject;
    }
  } else if ((m = t.match(BARE_TOTAL_RE))) {
    kind = 'total';
    side = m[1].toLowerCase();
    line = Number(m[2]);
    if ((m[3] || '').trim()) stat = m[3].trim();
  } else if (/\b(ml|moneyline)\b/i.test(t)) {
    kind = 'ml';
    team = t.replace(/\b(ml|moneyline)\b.*$/i, '').trim();
  } else if ((m = t.match(/^(.*?)\s*([+-]\d+(?:\.\d+)?)\s*(.*)$/))) {
    kind = 'spread';
    team = m[1].trim();
    line = Number(m[2]);
    const extra = (m[3] || '').trim();
    if (extra && !/^(points?|runs?|goals?)$/i.test(extra)) stat = extra;
  } else {
    /* Props without a line — "Anytime Touchdown", "To Win", etc. */
    if (STAT_HINT.test(t) || /\b(anytime|to score|to win)\b/i.test(t)) {
      kind = 'prop';
      player = t.replace(/\b(anytime|to score|to win|over|under)\b.*$/i, '').trim() || t;
      stat = t;
    }
  }

  return {
    game: clean(game, 80),
    market: t,
    kind: kind,
    side: side,
    line: line,
    team: clean(team, 60),
    player: clean(player, 60),
    stat: clean(stat, 60),
    odds: odds == null ? null : Number(odds)
  };
}

function parseSlip(rawText) {
  const raw = String(rawText || '').slice(0, MAX_TEXT);
  const lines = raw.split(/\r?\n|;/).map(cleanLine).filter(Boolean);
  const legs = [];
  let game = '';
  let carry = '';
  let declared = null;
  let stake = null;
  let title = '';

  lines.forEach(function (line) {
    if (/^(draftkings|sportsbook|bet slip|slip id|bet id|status|placed)\b/i.test(line)) return;

    const stakeHit = line.match(/\b(?:bet|wager|stake|risk)\s*:?\s*\$?\s*([\d,]+(?:\.\d{1,2})?)/i);
    if (stakeHit) {
      const n = Number(stakeHit[1].replace(/,/g, ''));
      if (isFinite(n) && n > 0) stake = n;
      return;
    }
    const oddsHit = line.match(/\b(?:total\s+)?odds\s*:?\s*([+-]\d{2,4})\b/i);
    if (oddsHit) {
      declared = Number(oddsHit[1]);
      return;
    }
    if (/^(potential\s+(?:payout|win)|to\s+win|payout|returns?)\b/i.test(line)) {
      const winHit = line.match(/\$\s*([\d,]+(?:\.\d{1,2})?)/);
      if (winHit && title === '') title = '';
      return;
    }
    if (isGameLine(line)) {
      game = line.replace(/\s+/g, ' ');
      carry = '';
      return;
    }
    if (/^(same[\s-]*game\s+parlay|parlay|sgp|\d+\s*-?\s*leg)/i.test(line) && !/[+-]\d{2,4}\s*$/.test(line)) {
      title = line;
      return;
    }

    const od = splitOdds(line);
    if (!od) {
      if (/^[+-]\d{2,4}$/.test(line)) {
        if (carry) {
          const leg = makeLeg(carry, Number(line), game);
          if (leg) legs.push(leg);
          carry = '';
        }
        return;
      }
      carry = carry ? carry + ' ' + line : line;
      return;
    }

    const selection = (carry ? carry + ' ' : '') + od.rest;
    carry = '';
    const leg = makeLeg(selection, od.odds, game);
    if (leg) legs.push(leg);
  });

  /* A trailing selection with no price is only useful alongside priced legs. */
  if (carry && legs.some(function (l) { return l.odds != null; })) {
    const leg = makeLeg(carry, null, game);
    if (leg) legs.push(leg);
  }

  const trimmed = legs.slice(0, MAX_LEGS);
  const priced = trimmed.filter(function (l) { return l.odds != null; });
  const product = priced.reduce(function (p, l) {
    const d = decimalOf(l.odds);
    return d ? p * d : p;
  }, 1);
  const odds = priced.length ? americanOf(product) : null;

  return {
    legs: trimmed,
    game: game,
    title: clean(title, 60),
    stake: stake,
    declaredOdds: declared,
    odds: odds,
    partial: priced.length !== trimmed.length,
    warnings: (function () {
      const out = [];
      if (!trimmed.length) out.push('No legs found. Paste one selection per line, ending with its odds.');
      if (priced.length && priced.length !== trimmed.length) out.push('Some legs have no price, so the total odds only cover the priced legs.');
      if (declared != null && odds != null && Math.abs(declared - odds) > 5) {
        out.push('The slip stated ' + (declared > 0 ? '+' : '') + declared + ', but the legs multiply to ' + (odds > 0 ? '+' : '') + odds + '.');
      }
      return out;
    })()
  };
}

/* Posted slips can come from more than one book. Each entry lists the hosts
   its share links may use; anything else is refused, so a stored slip can
   never point somewhere unexpected. */
const SLIP_BOOKS = {
  dk: { name: 'DraftKings', label: 'DK', source: 'dk-link', hosts: ['draftkings.com', 'dkng.co'] },
  fd: { name: 'FanDuel', label: 'FD', source: 'fd-link', hosts: ['fanduel.com'] },
  czr: { name: 'Caesars', label: 'CZR', source: 'czr-link', hosts: ['caesars.com'] },
  novig: { name: 'Novig', label: 'NOVIG', source: 'novig-link', hosts: ['novig.com', 'novig.us'] },
  mgm: { name: 'BetMGM', label: 'MGM', source: 'mgm-link', hosts: ['betmgm.com'] },
  poly: { name: 'Polymarket', label: 'POLY', source: 'poly-link', hosts: ['polymarket.com'] },
  kalshi: { name: 'Kalshi', label: 'KALSHI', source: 'kalshi-link', hosts: ['kalshi.com'] }
};

function bookKey(value) {
  const key = clean(value, 20).toLowerCase();
  return SLIP_BOOKS[key] ? key : null;
}

/* Returns { key, url } for a known book's share link, or null. The Novig app
   hands out novigapp:// links, which are rewritten to the web form so the
   stored link opens for everyone. */
function linkBook(value) {
  let raw = clean(value, 500);
  if (!raw) return null;
  const app = raw.match(/^novigapp:\/\/(.*)$/i);
  if (app) raw = 'https://novig.com/' + app[1];
  if (!/^https?:\/\//i.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch (e) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const keys = Object.keys(SLIP_BOOKS);
  for (let i = 0; i < keys.length; i++) {
    const hosts = SLIP_BOOKS[keys[i]].hosts;
    for (let j = 0; j < hosts.length; j++) {
      const h = hosts[j];
      if (host === h || host.slice(-(h.length + 1)) === '.' + h) return { key: keys[i], url: url.toString() };
    }
  }
  return null;
}

/* A Novig order link carries its outcome IDs in the path:
   novig.com/events/<id>,<id>,<id>/<partner>/<amount>. They cannot be turned
   back into leg names without a signed partner key, but the count is a useful
   check against the legs the poster pasted. */
function novigOutcomes(link) {
  let url;
  try {
    url = new URL(String(link || ''));
  } catch (e) {
    return [];
  }
  const parts = url.pathname.split('/').filter(Boolean);
  let raw = '';
  const at = parts.indexOf('events');
  if (at >= 0 && parts[at + 1]) raw = parts[at + 1];
  if (!raw) {
    const deep = url.searchParams.get('deep_link_value') || '';
    const m = deep.match(/\/events\/([^/]+)/);
    if (m) raw = m[1];
  }
  return raw.split(',').map(function (id) { return id.trim(); }).filter(Boolean);
}

function stakeOf(value, fallback) {
  const n = Number(String(value == null ? '' : value).replace(/[^0-9.]/g, ''));
  if (!isFinite(n) || n <= 0) return fallback;
  return Math.min(100000, Math.round(n * 100) / 100);
}

function list() {
  return slips.slice(0, 60);
}

function preview(payload) {
  const parsed = parseSlip(payload && payload.text);
  const link = linkBook(payload && payload.link);
  /* The link is authoritative: a pasted Novig link makes this a Novig slip
     even if the book picker was left on DraftKings. */
  const key = (link && link.key) || bookKey(payload && payload.book) || 'dk';
  const book = SLIP_BOOKS[key];
  const outcomes = link && link.key === 'novig' ? novigOutcomes(link.url) : [];
  const warnings = parsed.warnings.slice();
  if (payload && String(payload.link || '').trim() && !link) {
    warnings.push('That link is not from a supported sportsbook or prediction market, so it was not saved.');
  }
  if (outcomes.length && parsed.legs.length && outcomes.length !== parsed.legs.length) {
    warnings.push('The Novig link carries ' + outcomes.length + ' outcome' + (outcomes.length === 1 ? '' : 's') +
      ' but ' + parsed.legs.length + ' leg' + (parsed.legs.length === 1 ? '' : 's') + ' were pasted.');
  }
  return {
    legs: parsed.legs,
    title: parsed.title || (parsed.legs.length + '-LEG ' + book.label + ' SLIP'),
    game: parsed.game,
    odds: parsed.odds,
    oddsText: parsed.odds == null ? '—' : (parsed.odds > 0 ? '+' : '') + parsed.odds,
    stake: stakeOf(payload && payload.stake, parsed.stake || 25),
    book: key,
    bookKey: key,
    bookName: book.name,
    link: link ? link.url : null,
    linkLegs: outcomes.length,
    warnings: warnings
  };
}

function create(payload) {
  const p = preview(payload);
  if (!p.legs.length) throw bad(400, 'No legs found. Paste your ' + p.bookName + ' selections one per line, with odds.');
  const book = SLIP_BOOKS[p.bookKey];
  const slip = {
    id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    at: Date.now(),
    author: clean(payload.author, 32) || 'degenking_rj',
    title: clean(payload.title, 60) || p.title,
    caption: clean(payload.caption, 280),
    book: book.name,
    bookKey: p.bookKey,
    source: book.source,
    link: p.link,
    linkLegs: p.linkLegs,
    stake: p.stake,
    odds: p.odds,
    oddsText: p.oddsText,
    legs: p.legs,
    likes: 0,
    tails: 0
  };
  slips.unshift(slip);
  slips = slips.slice(0, MAX_SLIPS);
  persist();
  return slip;
}

function tail(id) {
  const key = String(id || '');
  for (let i = 0; i < slips.length; i++) {
    if (slips[i].id === key) {
      slips[i].tails = (slips[i].tails || 0) + 1;
      persist();
      return { id: key, tails: slips[i].tails };
    }
  }
  throw bad(404, 'slip not found');
}

/* DraftKings social post links render the bet legs in the page itself. The
   book blocks direct server requests, so the public reader endpoint supplies
   the page text; the legs are then normalised and handled by the local slip
   converter like any other pasted slip. */
const DK_SOCIAL_CACHE = new Map();
const DK_SOCIAL_TTL = 5 * 60 * 1000;

function dkSocialLink(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch (e) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!/(^|\.)draftkings\.com$/i.test(host)) return null;
  const m = url.pathname.match(/^\/social\/post\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i);
  if (!m) return null;
  return 'https://sportsbook.draftkings.com/social/post/' + m[1].toLowerCase() + '?slipAdd';
}

function extractDkSocialSlip(markdown) {
  const lines = String(markdown || '').split(/\r?\n/).map(function (line) {
    return line
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s*(?:[*•-]\s+)+/, '')
      .replace(/\s+/g, ' ')
      .trim();
  }).filter(Boolean);
  const betAt = lines.findIndex(function (line) { return /^Bet Details$/i.test(line); });
  if (betAt < 0) return [];

  function isStop(line) {
    return /People Placed This Bet/i.test(line) ||
      /^(?:Odds are subject to change|Login or Register to respond|GAMBLING PROBLEM|BET SLIP)/i.test(line);
  }
  let endAt = lines.length;
  for (let i = betAt + 1; i < lines.length; i++) {
    if (isStop(lines[i])) { endAt = i; break; }
  }
  let picksAt = -1;
  for (let i = betAt + 1; i < endAt; i++) {
    if (/^\d+\s+Picks?$/i.test(lines[i])) { picksAt = i; break; }
  }
  if (picksAt < 0) picksAt = betAt;

  function isSkip(line) {
    if (/^(?:Wager:|Paid:|\$[\d,.]+|\d+%\s+PROFIT BOOST|Final(?:\/(?:OT|SO))?|Open|Won|Lost|Pending|Settled|Live|Canceled|Postponed|Delayed|Void|Avatar)$/i.test(line)) return true;
    if (/^(?:Today|Tomorrow|Yesterday|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2})\b/i.test(line)) return true;
    if (/\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i.test(line)) return true;
    if (/^[+-]\d{3,5}$/.test(line)) return true;
    if (/^[A-Za-z]{1,2}$/.test(line)) return true;
    return false;
  }

  function gameLine(line) {
    if (!/\s@\s/.test(line)) return '';
    if (/\b(?:over|under|moneyline|points|rebounds|assists|yards|receptions|strikeouts|outs)\b/i.test(line)) return '';
    if (line.length > 90) return '';
    const m = line.match(/^(.+?)\s+@\s+(.+)$/);
    if (!m) return '';
    function stripScore(part) { return part.trim().replace(/\s+\d{1,3}$/, '').trim(); }
    const away = stripScore(m[1]);
    const home = stripScore(m[2]);
    if (!/[A-Za-z]{2,}/.test(away) || !/[A-Za-z]{2,}/.test(home)) return '';
    return away + ' @ ' + home;
  }

  function legText(top, sub, game) {
    let text = '';
    if (/^\d+(?:\.\d+)?\+$/.test(top)) {
      text = top + ' ' + sub;
    } else if (/^(?:over|under)\s+\d/i.test(top)) {
      if (/team\s+total/i.test(sub)) text = top + ' ' + sub;
      else if (/total/i.test(sub)) text = top;
      else text = top + ' ' + sub;
    } else if (/\b(?:moneyline|ml)\b/i.test(sub)) {
      text = top + ' Moneyline';
    } else if (/spread/i.test(sub)) {
      text = top;
    } else {
      text = top + ' ' + sub;
    }
    if (game) text += ' (' + game + ')';
    return text;
  }

  const out = [];
  let game = '';
  let tokens = [];
  function flush() {
    for (let i = 0; i + 1 < tokens.length; i += 2) out.push(legText(tokens[i], tokens[i + 1], game));
    tokens = [];
  }
  for (let i = picksAt + 1; i < endAt; i++) {
    const line = lines[i];
    if (isStop(line)) break;
    const nextGame = gameLine(line);
    if (nextGame) { flush(); game = nextGame; continue; }
    if (!game || isSkip(line)) continue;
    tokens.push(line);
  }
  flush();
  return out;
}

async function resolveLink(payload) {
  const rawUrl = String(payload && payload.url || '').trim();
  const linkUrl = dkSocialLink(rawUrl);
  if (!linkUrl) {
    if (/draftkings\.com/i.test(rawUrl)) throw bad(400, 'That DraftKings link is not a social post link. Copy the legs from the slip and paste them here.');
    throw bad(400, 'This share link does not include readable leg text. Copy the legs from the slip and paste them here.');
  }
  const now = Date.now();
  const cached = DK_SOCIAL_CACHE.get(linkUrl);
  if (cached && now - cached.at < DK_SOCIAL_TTL) return cached.data;
  let res;
  try {
    res = await fetch('https://r.jina.ai/' + linkUrl, {
      headers: {
        'accept': 'text/plain',
        'user-agent': 'DegenKings/1.0 (public slip link reader)'
      },
      signal: AbortSignal.timeout(18000)
    });
  } catch (e) {
    throw bad(502, 'Could not open that DraftKings link right now. Try again, or paste the legs as text.');
  }
  if (!res.ok) {
    if (res.status === 429) throw bad(502, 'The link reader is busy right now. Wait a few seconds and try again, or paste the legs as text.');
    if (res.status === 404) throw bad(400, 'That DraftKings post was not found. Copy the legs from the slip and paste them here.');
    throw bad(502, 'Could not open that DraftKings link right now. Try again, or paste the legs as text.');
  }
  const lines = extractDkSocialSlip(await res.text());
  if (!lines.length) throw bad(400, 'That DraftKings post has no readable bet details. It may be private or removed. Copy the legs from the slip and paste them here.');
  const data = { url: linkUrl, text: lines.join('\n'), count: lines.length };
  DK_SOCIAL_CACHE.set(linkUrl, { at: now, data: data });
  if (DK_SOCIAL_CACHE.size > 60) DK_SOCIAL_CACHE.delete(DK_SOCIAL_CACHE.keys().next().value);
  return data;
}

module.exports = {
  list: list,
  preview: preview,
  create: create,
  tail: tail,
  parseSlip: parseSlip,
  resolveLink: resolveLink
};
