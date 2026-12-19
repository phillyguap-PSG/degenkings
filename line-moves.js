'use strict';
/*
 * Previous odds snapshot per event, book, market and side.
 * The first sighting is stored only; a later change records prev, movedAt
 * and direction so the UI can draw the last move instead of open-vs-now.
 */

const MAX = 8000;
const snaps = new Map();

function snapKey(eventId, book, market, side) {
  return [eventId, book || 'dk', market, side].join('|');
}

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function prune() {
  while (snaps.size > MAX) {
    const oldest = snaps.keys().next();
    if (oldest.done) return;
    snaps.delete(oldest.value);
  }
}

function note(eventId, book, market, side, line, price) {
  if (!eventId || !market || !side) return null;
  const k = snapKey(eventId, book, market, side);
  const nextLine = numOrNull(line);
  const nextPrice = numOrNull(price);
  const prev = snaps.get(k);
  const now = Date.now();
  let move = prev && prev.move ? prev.move : null;
  if (prev) {
    const lineChanged = nextLine != null && prev.line != null && nextLine !== prev.line;
    const priceChanged = nextPrice != null && prev.price != null && nextPrice !== prev.price;
    if (lineChanged || priceChanged) {
      const delta = lineChanged ? nextLine - prev.line : nextPrice - prev.price;
      move = {
        prevLine: prev.line,
        prevPrice: prev.price,
        line: nextLine,
        price: nextPrice,
        movedAt: new Date(now).toISOString(),
        direction: delta > 0 ? 'up' : 'down'
      };
    }
  }
  if (snaps.has(k)) snaps.delete(k);
  snaps.set(k, { line: nextLine, price: nextPrice, at: now, move: move });
  prune();
  return move;
}

function attachOddsMoves(eventId, odds) {
  if (!odds || !eventId) return odds;
  const book = String(odds.providerId || odds.provider || 'dk');
  odds.moves = {
    spreadAway: note(eventId, book, 'spread', 'away', odds.awaySpread, odds.awaySpreadOdds),
    spreadHome: note(eventId, book, 'spread', 'home', odds.homeSpread, odds.homeSpreadOdds),
    totalOver: note(eventId, book, 'total', 'over', odds.total, odds.overOdds),
    totalUnder: note(eventId, book, 'total', 'under', odds.total, odds.underOdds),
    mlAway: note(eventId, book, 'ml', 'away', null, odds.awayML),
    mlHome: note(eventId, book, 'ml', 'home', null, odds.homeML)
  };
  return odds;
}

function attachEventMoves(ev) {
  if (!ev) return ev;
  if (ev.odds) attachOddsMoves(ev.id, ev.odds);
  (ev.oddsAll || []).forEach(function (o) { attachOddsMoves(ev.id, o); });
  return ev;
}

module.exports = {
  note: note,
  attachOddsMoves: attachOddsMoves,
  attachEventMoves: attachEventMoves
};
