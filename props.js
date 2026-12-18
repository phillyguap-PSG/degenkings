/* DEGENKINGS — graded props engine.
 *
 * Everything here is computed from a player's real game log (the last ten
 * games the feed publishes), so every hit rate and projection shown in the
 * app is a number that actually happened. There is no invented "AI pick".
 *
 * For each gradeable stat column we derive:
 *   line        a sportsbook-style number near the player's median
 *   projection  a recency-weighted average of the same games
 *   hit5/hit10  how many of those games cleared the line
 *   matchup     how the player has actually done against this opponent
 *   read        one sentence built from those same numbers, so the wording
 *               can never drift away from the maths behind it.
 */

var PROPS = (function () {
  'use strict';

  var NAMES = {
    PTS: 'Points', REB: 'Rebounds', AST: 'Assists', '3PM': 'Threes', '3PT': 'Threes',
    STL: 'Steals', BLK: 'Blocks', YDS: 'Yards', PYDS: 'Pass yards', RYDS: 'Rush yards',
    REC: 'Receptions', RECYDS: 'Rec yards', TD: 'Touchdowns', G: 'Goals', A: 'Assists',
    SOG: 'Shots on goal', SOT: 'Shots on target', SV: 'Saves', K: 'Strikeouts',
    H: 'Hits', RBI: 'RBIs', HR: 'Home runs', R: 'Runs', TB: 'Total bases',
    SB: 'Stolen bases', TKL: 'Tackles', SACK: 'Sacks', MIN: 'Minutes', FG: 'Field goals',
    TO: 'Turnovers'
  };

  /* Only counting stats make sense as over/under props. Percentages, +/- and
     made-attempted pairs are skipped. */
  var GRADEABLE = ['PTS', 'REB', 'AST', '3PM', '3PT', 'STL', 'BLK', 'TO', 'YDS', 'PYDS', 'RYDS',
    'REC', 'RECYDS', 'TD', 'G', 'A', 'SOG', 'SOT', 'SV', 'K', 'H', 'RBI', 'HR', 'R',
    'TB', 'SB', 'TKL', 'SACK'];

  function sum(a) {
    var s = 0;
    for (var i = 0; i < a.length; i++) s += a[i];
    return s;
  }
  function mean(a) {
    return a.length ? sum(a) / a.length : 0;
  }
  function median(a) {
    if (!a.length) return 0;
    var b = a.slice().sort(function (x, y) { return x - y; });
    var mid = Math.floor(b.length / 2);
    return b.length % 2 ? b[mid] : (b[mid - 1] + b[mid]) / 2;
  }
  function stdev(a) {
    if (a.length < 2) return 0;
    var m = mean(a), v = 0;
    for (var i = 0; i < a.length; i++) v += (a[i] - m) * (a[i] - m);
    return Math.sqrt(v / (a.length - 1));
  }
  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }
  function round1(v) {
    return Math.round(v * 10) / 10;
  }
  function lineText(v) {
    return (Math.round(v * 10) % 10 === 0) ? String(Math.round(v)) : v.toFixed(1);
  }

  /* Situational filters (v134). Close keeps competitive games only; Full Min
     keeps games where the player logged at least 80% of their season-average
     minutes, or 28 MIN when no season average is present. */
  function closeLimit(league) {
    var lg = String(league || '').toLowerCase();
    return (lg === 'nfl' || lg === 'cfb') ? 10 : 12;
  }
  function minutesCutoff(rows) {
    var total = 0, n = 0;
    (rows || []).forEach(function (r) {
      var m = r && r.min != null ? Number(r.min) : NaN;
      if (isFinite(m) && m > 0) { total += m; n++; }
    });
    if (!n) return null;
    var avg = total / n;
    return { avg: round1(avg), value: avg > 0 ? avg * 0.8 : 28 };
  }
  function situAvailability(rows, kind) {
    var close = false, fullmin = false;
    (rows || []).forEach(function (r) {
      if (!r) return;
      if (r.margin != null && isFinite(Number(r.margin))) close = true;
      if (kind !== 'team' && r.min != null && isFinite(Number(r.min)) && Number(r.min) > 0) fullmin = true;
    });
    return { close: close, fullmin: fullmin };
  }
  function filterSitu(rows, mode, opts) {
    rows = rows || [];
    opts = opts || {};
    if (mode === 'close') {
      var lim = closeLimit(opts.league);
      return rows.filter(function (r) {
        return r && r.margin != null && isFinite(Number(r.margin)) && Number(r.margin) <= lim;
      });
    }
    if (mode === 'fullmin') {
      if (opts.kind === 'team') return rows.slice();
      var cut = minutesCutoff(rows);
      if (!cut) return rows.slice();
      return rows.filter(function (r) {
        return r && r.min != null && isFinite(Number(r.min)) && Number(r.min) >= cut.value;
      });
    }
    return rows.slice();
  }

  /* Break-even probability for one posted price. It includes the book margin,
     so callers must label it as break-even, not as a no-vig probability. */
  function breakEvenProb(odds) {
    var o = Number(odds);
    if (!isFinite(o) || o === 0) return null;
    return o < 0 ? Math.abs(o) / (Math.abs(o) + 100) : 100 / (o + 100);
  }
  /* Kept for existing callers that still use the v134 name. This is the raw
     implied probability of one price; use calcNoVigEdge for two-sided no-vig. */
  function noVigImpliedProb(odds) {
    return breakEvenProb(odds);
  }
  function oddsDecimal(odds) {
    var o = Number(odds);
    if (!isFinite(o) || o === 0) return null;
    return o < 0 ? 1 + 100 / Math.abs(o) : 1 + o / 100;
  }
  function evFromFair(fairProb, bookOdds) {
    var f = Number(fairProb), dec = oddsDecimal(bookOdds);
    if (!isFinite(f) || dec == null) return null;
    return (f * dec - 1) * 100;
  }
  function calcNoVigEdge(sideOdds, oppOdds, bookOdds) {
    var si = breakEvenProb(sideOdds);
    var oi = breakEvenProb(oppOdds);
    if (si == null || oi == null || si + oi <= 0) return null;
    var fairProb = si / (si + oi);
    var dec = oddsDecimal(bookOdds);
    if (dec == null) return null;
    return {
      sideImplied: si, oppImplied: oi, fairProb: fairProb,
      decimalOdds: dec, evPct: evFromFair(fairProb, bookOdds)
    };
  }

  /* One column of the game log, most recent game first. Returns null when the
     column is not a plain number or there are too few games to grade. */
  function column(games, idx) {
    var out = [];
    for (var i = 0; i < games.length; i++) {
      var st = games[i] && games[i].stats;
      if (!st || st[idx] == null) break;
      var s = String(st[idx]);
      if (/^\d+-\d+$/.test(s)) return null;      /* made-attempted pair */
      var n = parseFloat(s);
      if (!isFinite(n)) return null;
      out.push(n);
    }
    return out.length >= 3 ? out : null;
  }

  function gradeLetter(score) {
    if (score >= 82) return 'A+';
    if (score >= 76) return 'A';
    if (score >= 70) return 'A-';
    if (score >= 64) return 'B+';
    if (score >= 58) return 'B';
    if (score >= 52) return 'B-';
    if (score >= 45) return 'C+';
    if (score >= 38) return 'C';
    return 'D';
  }

  function gradeTone(score) {
    if (score >= 70) return 'good';
    if (score >= 52) return 'ok';
    return 'bad';
  }

  /* Build every gradable prop for one player's log.
     data = the shape /api/player returns: { gameLabels, games, ... }
     ctx  = { name, team, opponent, league } */
  function build(data, ctx, lines) {
    var games = (data && data.games) || [];
    var labels = (data && data.gameLabels) || [];
    if (!games.length || !labels.length) return [];

    ctx = ctx || {};
    var out = [];

    for (var i = 0; i < labels.length; i++) {
      var label = String(labels[i] || '').toUpperCase();
      if (GRADEABLE.indexOf(label) === -1) continue;

      var values = column(games, i);
      if (!values) continue;

      var n = values.length;
      var m = mean(values);
      if (m <= 0) continue;

      /* Recency weighting: the newest game counts most. */
      var wsum = 0, wval = 0;
      for (var j = 0; j < n; j++) {
        var w = 1 + (n - j) * 0.15;
        wsum += w;
        wval += values[j] * w;
      }
      var projection = wval / wsum;

      /* A real sportsbook line wins over the median estimate. When one is
         supplied every number that depends on the line — hit rate, edge and
         the grade — is measured against that same real number, so a card can
         never mix a sportsbook line with a model hit rate. */
      var base = median(values);
      var modelLine = Math.max(0.5, Math.round(base * 2) / 2);
      var marketLine = lines && lines[label] != null ? Number(lines[label]) : null;
      if (marketLine != null && !(marketLine > 0)) marketLine = null;
      var line = marketLine != null ? marketLine : modelLine;

      var last5 = values.slice(0, Math.min(5, n));
      var hit5 = last5.filter(function (v) { return v >= line; }).length;
      var hit10 = values.filter(function (v) { return v >= line; }).length;
      var rate5 = last5.length ? hit5 / last5.length : 0;
      var rate10 = values.length ? hit10 / values.length : 0;

      var edge = projection - line;
      var sd = stdev(values);
      var consistency = clamp(1 - (sd / (m + 0.001)), 0, 1);

      /* Matchup: how this player has actually done against this opponent. */
      var vsOpp = [];
      if (ctx.opponent) {
        for (var g = 0; g < games.length; g++) {
          var opp = String(games[g].opponent || '').toUpperCase();
          if (!opp) continue;
          if (opp === String(ctx.opponent).toUpperCase() || opp.indexOf(String(ctx.opponent).toUpperCase()) !== -1) {
            var cell = (games[g].stats || [])[i];
            var num = parseFloat(String(cell));
            if (isFinite(num)) vsOpp.push(num);
          }
        }
      }
      var matchupDelta = vsOpp.length ? mean(vsOpp) - m : null;
      var matchupScore = matchupDelta == null ? null
        : clamp(0.5 + (matchupDelta / (sd + Math.abs(m) * 0.25 + 0.001)) * 0.35, 0, 1);

      var hitScore = rate5 * 0.6 + rate10 * 0.4;
      var edgeScore = clamp(0.5 + edge / (Math.abs(line) * 0.55 + 2.2), 0, 1);
      var score = 100 * (
        hitScore * 0.45 +
        edgeScore * 0.28 +
        consistency * 0.17 +
        (matchupScore == null ? 0.5 : matchupScore) * 0.10
      );
      score = Math.round(clamp(score, 0, 100));

      out.push({
        label: label,
        name: NAMES[label] || label,
        values: values,
        line: line,
        lineText: lineText(line),
        lineSource: marketLine != null ? 'DraftKings' : 'model',
        modelLine: modelLine,
        projection: round1(projection),
        seasonAvg: round1(m),
        hit5: hit5,
        of5: last5.length,
        hit10: hit10,
        of10: values.length,
        rate5: Math.round(rate5 * 100),
        rate10: Math.round(rate10 * 100),
        edge: round1(edge),
        consistency: Math.round(consistency * 100),
        matchupDelta: matchupDelta == null ? null : round1(matchupDelta),
        matchupScore: matchupScore,
        matchupGrade: matchupScore == null ? null : gradeLetter(matchupScore * 100),
        vsOppGames: vsOpp.length,
        score: score,
        grade: gradeLetter(score),
        tone: gradeTone(score),
        player: ctx.name || '',
        playerId: ctx.id || '',
        gameId: ctx.gameId || '',
        number: ctx.number || '',
        team: ctx.team || '',
        opponent: ctx.opponent || '',
        league: ctx.league || ''
      });
    }

    return out;
  }

  /* A market line can move while a sheet is open. Recompute everything that
     depends on it, straight from the sample already on the card, so the hit
     rate and the grade keep matching the number on screen. */
  function retarget(p, line) {
    var v = Number(line);
    if (!isFinite(v) || !(v > 0)) return p;
    p.line = v;
    p.lineText = lineText(v);
    p.lineSource = 'DraftKings';

    var last5 = p.values.slice(0, Math.min(5, p.values.length));
    p.hit5 = last5.filter(function (x) { return x >= v; }).length;
    p.hit10 = p.values.filter(function (x) { return x >= v; }).length;
    p.of5 = last5.length;
    p.of10 = p.values.length;
    p.rate5 = Math.round((p.hit5 / (p.of5 || 1)) * 100);
    p.rate10 = Math.round((p.hit10 / (p.of10 || 1)) * 100);
    p.edge = round1(p.projection - v);

    var hitScore = (p.rate5 / 100) * 0.6 + (p.rate10 / 100) * 0.4;
    var edgeScore = clamp(0.5 + p.edge / (Math.abs(v) * 0.55 + 2.2), 0, 1);
    var score = 100 * (
      hitScore * 0.45 +
      edgeScore * 0.28 +
      (p.consistency / 100) * 0.17 +
      (p.matchupScore == null ? 0.5 : p.matchupScore) * 0.10
    );
    p.score = Math.round(clamp(score, 0, 100));
    p.grade = gradeLetter(p.score);
    p.tone = gradeTone(p.score);
    return p;
  }

  /* A short, plain description of the sample, so the card never implies ten
     games when the log only has four. */
  function sampleText(p) {
    return p.of10 + (p.of10 === 1 ? ' game' : ' games');
  }

  /* The plain read. Every clause is generated from the same numbers the card
     displays, so the sentence cannot claim something the maths does not. */
  function read(p) {
    var bits = [];

    if (p.hit5 === p.of5 && p.of5 >= 3) {
      bits.push('Cleared ' + p.lineText + ' in all ' + p.of5 + ' of the last ' + p.of5);
    } else if (p.hit5 >= Math.ceil(p.of5 * 0.6)) {
      bits.push('Cleared ' + p.lineText + ' in ' + p.hit5 + ' of the last ' + p.of5);
    } else if (p.hit5 <= 1) {
      bits.push('Cleared ' + p.lineText + ' just ' + p.hit5 + ' of the last ' + p.of5);
    } else {
      bits.push('Cleared ' + p.lineText + ' in ' + p.hit5 + ' of the last ' + p.of5);
    }

    bits.push('projected at ' + p.projection);

    if (Math.abs(p.edge) >= 0.5) {
      bits.push('a ' + Math.abs(p.edge) + (p.edge > 0 ? ' above the line' : ' below the line'));
    }

    if (p.matchupDelta != null) {
      bits.push((p.matchupDelta >= 0 ? '+' : '') + p.matchupDelta + ' vs ' + p.opponent + ' in ' +
        p.vsOppGames + (p.vsOppGames === 1 ? ' game' : ' games'));
    } else if (p.opponent) {
      bits.push('no prior games against ' + p.opponent);
    }

    return bits.join(' · ') + '.';
  }

  /* Build one sorted rung array for a market. Posted lines from every book
     stay exact; when only a main line exists, standard half-point steps are
     added around it so the hub slider always has valid sportsbook rungs. */
  function getMarketRungs(entityType, marketKey, data) {
    data = data || {};
    var main = Number(data.mainLine);
    if (!isFinite(main)) main = null;
    var step = Number(data.step);
    if (!isFinite(step) || step <= 0) {
      /* Keep new rungs on the same half-point grid as the main line:
         a 25.5 main steps to 24.5 / 26.5, a 25 main steps to 24.5 / 25.5. */
      step = (main != null && Math.abs(main - Math.round(main)) > 0.01) ? 1 : 0.5;
    }
    var isSpread = marketKey === 'Spread';
    var minLine = (isSpread) ? null : 0.5;
    var maxSpread = 60;
    function norm(v) {
      var n = Number(v);
      return isFinite(n) ? round1(n) : null;
    }
    function valid(v) {
      if (v == null) return false;
      if (isSpread) return v >= -maxSpread && v <= maxSpread;
      if (minLine != null) return v >= minLine;
      return true;
    }
    var map = {};
    function add(line) {
      var v = norm(line);
      if (!valid(v)) return null;
      if (!map[v]) map[v] = { line: v, main: false, posted: false, quotes: [] };
      return map[v];
    }
    if (main != null) {
      var mr = add(main);
      if (mr) mr.main = true;
    }
    (data.quotes || []).forEach(function (q) {
      var ln = Number(q && q.line);
      if (!isFinite(ln)) return;
      var r = add(ln);
      if (!r) return;
      r.posted = true;
      r.quotes.push(q);
      if (main != null && Math.abs(r.line - main) < 0.01) r.main = true;
    });
    if (main != null) {
      var n = 1;
      while (Object.keys(map).length < 5 && n <= 20) {
        add(main + step * n);
        add(main - step * n);
        n++;
      }
    }
    return Object.keys(map).map(Number).sort(function (a, b) { return a - b; }).map(function (ln) {
      var r = map[ln];
      var books = {
        dk: { over: null, under: null }, novig: { over: null, under: null },
        fd: { over: null, under: null }, czr: { over: null, under: null }
      };
      var hasAlternate = false;
      var hasMilestone = false;
      r.quotes.forEach(function (q) {
        if (q.milestone) hasMilestone = true;
        else hasAlternate = true;
        var bk = q.book || '';
        if (!books[bk]) books[bk] = { over: null, under: null };
        if (q.over && (!books[bk].over || (books[bk].over.milestone && !q.milestone))) books[bk].over = q;
        if (q.under && (!books[bk].under || (books[bk].under.milestone && !q.milestone))) books[bk].under = q;
      });
      return {
        line: ln, main: !!r.main, posted: r.posted, milestone: hasMilestone && !hasAlternate,
        books: books, quotes: r.quotes
      };
    });
  }

  /* v135: deterministic local smart slip scoring. It reads only the numbers
     passed in (L10 hit rate, Close and Full-Min splits, and the no-vig
     consensus edge) and never calls an external model or service. */
  function smartPct(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    if (!isFinite(n)) return null;
    if (n > 0 && n <= 1) n *= 100;
    return clamp(n, 0, 100);
  }
  function smartLinePct(vals, line, side, milestone) {
    var arr = (vals || []).map(Number).filter(function (x) { return isFinite(x); });
    if (!arr.length || line == null || !isFinite(Number(line))) return null;
    var ln = Number(line), hits = 0;
    arr.forEach(function (v) {
      if (side === 'under') { if (v < ln) hits++; }
      else if (v > ln || (milestone && v === ln)) hits++;
    });
    return Math.round((hits / arr.length) * 1000) / 10;
  }
  function smartMetrics(c) {
    c = c || {};
    var side = c.side === 'under' ? 'under' : 'over';
    var line = c.line != null ? Number(c.line) : null;
    var hit = smartPct(c.hitPct != null ? c.hitPct : (c.rate10 != null ? c.rate10 : c.hitRate));
    if (hit == null && c.l10 && c.l10.length) hit = smartLinePct(c.l10, line, side, !!c.milestone);
    if (hit == null && c.values && c.values.length) hit = smartLinePct(c.values.slice(0, 10), line, side, !!c.milestone);
    if (hit == null && c.hit && c.of10) hit = smartPct((Number(c.hit) / Math.max(1, Number(c.of10))) * 100);
    if (hit == null) hit = 50;
    var close = smartPct(c.closePct != null ? c.closePct : c.closeHitPct);
    var full = smartPct(c.fullMinPct != null ? c.fullMinPct : c.fullPct);
    if (close == null && c.closeValues && c.closeValues.length) close = smartLinePct(c.closeValues, line, side, !!c.milestone);
    if (full == null && c.fullMinValues && c.fullMinValues.length) full = smartLinePct(c.fullMinValues, line, side, !!c.milestone);
    if (close == null) close = hit;
    if (full == null) full = hit;
    var fair = c.fairProb != null ? Number(c.fairProb) : (c.fair != null ? Number(c.fair) : null);
    if (fair != null && fair > 1) fair = fair / 100;
    var ev = c.evPct != null ? Number(c.evPct) : (c.ev != null ? Number(c.ev) : null);
    if ((ev == null || !isFinite(ev)) && c.sideOdds != null && c.oppOdds != null) {
      var bookOdds = c.bookOdds != null ? c.bookOdds : (c.odds != null ? c.odds : c.sideOdds);
      var edge = calcNoVigEdge(c.sideOdds, c.oppOdds, bookOdds);
      if (edge) {
        if (fair == null || !isFinite(fair)) fair = edge.fairProb;
        ev = edge.evPct;
      }
    }
    if ((ev == null || !isFinite(ev)) && fair != null && isFinite(fair) && c.odds != null) {
      ev = evFromFair(fair, c.odds);
    }
    if (ev == null || !isFinite(ev)) ev = 0;
    if (fair == null || !isFinite(fair)) fair = null;
    ev = clamp(ev, -30, 30);
    var evScore = clamp((ev + 8) / 24, 0, 1) * 100;
    var boost = clamp(Number(c.boost || 0), -10, 10) * 4;
    var score = hit * 0.40 + close * 0.18 + full * 0.12 + evScore * 0.22 + boost;
    /* Reward a positive no-vig edge alongside a real hit-rate sample, and
       penalise a clearly negative edge so a high hit rate alone cannot hide it. */
    if (ev > 0) score += clamp(ev, 0, 10) * 0.8;
    else if (ev < -5) score += clamp(ev, -30, 0) * 0.8;
    if (c.lowSample || hit === null) score -= 12;
    return {
      hit: Math.round(clamp(hit, 0, 100) * 10) / 10,
      close: Math.round(clamp(close, 0, 100) * 10) / 10,
      full: Math.round(clamp(full, 0, 100) * 10) / 10,
      ev: Math.round(ev * 10) / 10,
      fair: fair,
      score: Math.round(clamp(score, 0, 100) * 10) / 10
    };
  }
  function smartClone(c, m) {
    var o = {};
    for (var k in c) if (Object.prototype.hasOwnProperty.call(c, k)) o[k] = c[k];
    o.hitPct = m.hit;
    o.closePct = m.close;
    o.fullMinPct = m.full;
    o.evPct = m.ev;
    o.fairProb = m.fair;
    o.smartScore = m.score;
    o.score = m.score;
    return o;
  }
  function smartSort(list) {
    return list.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      var ka = String(a.key || a.id || a.market || a.label || '');
      var kb = String(b.key || b.id || b.market || b.label || '');
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  }
  function smartAvg(list, key) {
    if (!list.length) return 0;
    var s = 0;
    list.forEach(function (x) { s += Number(x[key]) || 0; });
    return Math.round((s / list.length) * 10) / 10;
  }
  function smartAngle(c) {
    var t = String(c.angle || c.marketType || c.statKey || c.kind || '').toLowerCase();
    if (/moneyline|money line|\bml\b/.test(t)) return 'Moneyline';
    if (/team total/.test(t)) return 'Team Total';
    if (/spread/.test(t)) return 'Alternate Spread';
    return c.angle || c.label || 'Team Angle';
  }

  /* generateSmartSlip(entityType, contextData)
     entityType: 'player' | 'team' | 'matchup'
     contextData: { name, candidates: [{ key, label, market, side, line, odds,
       book, team, statKey/marketType/angle, hitPct, closePct, fullMinPct,
       evPct/fairProb or sideOdds+oppOdds, ... }], coHitPct? }
     Returns { entityType, title, ctaLabel, picks, avgHitPct, avgEvPct, coHitPct }.
     It is pure and deterministic: the same inputs always return the same slip. */
  function generateSmartSlip(entityType, contextData) {
    contextData = contextData || {};
    var et = String(entityType || contextData.entityType || 'player').toLowerCase();
    if (et !== 'team' && et !== 'matchup') et = 'player';
    var raw = Array.isArray(contextData) ? contextData :
      (contextData.candidates || contextData.markets || contextData.props || contextData.angles || []);
    var scored = [];
    (Array.isArray(raw) ? raw : []).forEach(function (c) {
      if (!c || typeof c !== 'object') return;
      if (c.available === false) return;
      var m = smartMetrics(c);
      var fresh = smartClone(c, m);
      fresh.angle = smartAngle(c);
      fresh.family = c.family || c.statKey || c.marketType || c.market || c.label || '';
      scored.push(fresh);
    });
    smartSort(scored);
    var picked = [], used = {};
    function keyOf(c) { return String(c.key || c.id || (c.family + '|' + c.side + '|' + c.line) || c.label || ''); }
    if (et === 'team') {
      /* One best angle each for Alternate Spread, Team Total and Moneyline. */
      ['Alternate Spread', 'Team Total', 'Moneyline'].forEach(function (ang) {
        for (var i = 0; i < scored.length; i++) {
          if (scored[i].angle === ang && !used[keyOf(scored[i])]) {
            used[keyOf(scored[i])] = 1;
            picked.push(scored[i]);
            break;
          }
        }
      });
      for (var j = 0; j < scored.length && picked.length < 3; j++) {
        if (!used[keyOf(scored[j])]) { used[keyOf(scored[j])] = 1; picked.push(scored[j]); }
      }
      smartSort(picked);
    } else if (et === 'matchup') {
      /* Correlated same-game parlay: include both teams when the board has them. */
      var teamSeen = {};
      scored.forEach(function (c) { if (c.team) teamSeen[String(c.team)] = 1; });
      var teams = Object.keys(teamSeen);
      var sharedSeen = {};
      function sharedKey(c) {
        if (c.sharedMarket) return String(c.sharedMarket);
        var mt = String(c.marketType || c.statKey || '');
        if (mt === 'Spread' || mt === 'Total' || mt === 'Moneyline') return 'game:' + mt;
        if (mt === 'Team Total' && c.team) return 'teamtotal:' + c.team;
        return '';
      }
      function canTake(c) {
        if (used[keyOf(c)]) return false;
        var sk = sharedKey(c);
        if (sk && sharedSeen[sk]) return false;
        return true;
      }
      function take(c) {
        used[keyOf(c)] = 1;
        var sk = sharedKey(c);
        if (sk) sharedSeen[sk] = 1;
        picked.push(c);
      }
      if (teams.length >= 2 && scored.length) {
        var first = scored[0];
        take(first);
        var firstTeam = String(first.team || '');
        for (var a = 0; a < scored.length; a++) {
          var cand = scored[a];
          if (String(cand.team || '') === firstTeam || !canTake(cand)) continue;
          take(cand);
          break;
        }
      }
      for (var b = 0; b < scored.length && picked.length < 3; b++) {
        if (canTake(scored[b])) take(scored[b]);
      }
      smartSort(picked);
      var overall = picked.length ? picked.reduce(function (acc, p) { return acc * (Math.max(0, Number(p.hitPct) || 0) / 100); }, 1) : 0;
      var coAll = Math.round(overall * 1000) / 10;
      picked.forEach(function (p, idx) {
        var others = picked.filter(function (_, k) { return k !== idx; });
        var otherAvg = others.length ? others.reduce(function (acc, x) { return acc + (Number(x.hitPct) || 0); }, 0) / others.length : (Number(p.hitPct) || 0);
        p.coHitPct = Math.round(((Math.max(0, Number(p.hitPct) || 0) / 100) * (otherAvg / 100)) * 1000) / 10;
        if (contextData.coHitPct != null && isFinite(Number(contextData.coHitPct))) {
          p.coHitPct = Math.round(Number(contextData.coHitPct) * 10) / 10;
        }
        p.sgpCoHitPct = coAll;
      });
    } else {
      for (var i2 = 0; i2 < scored.length && picked.length < 3; i2++) {
        var fam = String(scored[i2].family || '');
        var famHit = false;
        for (var p2 = 0; p2 < picked.length; p2++) {
          if (fam && String(picked[p2].family || '') === fam) { famHit = true; break; }
        }
        if (famHit) continue;
        picked.push(scored[i2]);
      }
      smartSort(picked);
    }
    var title = et === 'matchup' ? 'Smart SGP' : et === 'team' ? 'Team Angles' : 'Smart Props';
    var cta = et === 'matchup' ? 'Load Smart SGP' : et === 'team' ? 'Load Team Slip' : 'Load Smart Slip';
    var co = null;
    if (et === 'matchup' && picked.length) {
      co = Math.round(picked.reduce(function (acc, p) { return acc * (Math.max(0, Number(p.hitPct) || 0) / 100); }, 1) * 1000) / 10;
    }
    return {
      entityType: et, title: title, ctaLabel: cta, picks: picked.slice(0, 3),
      count: picked.slice(0, 3).length,
      avgHitPct: smartAvg(picked.slice(0, 3), 'hitPct'),
      avgEvPct: smartAvg(picked.slice(0, 3), 'evPct'),
      coHitPct: co,
      generatedBy: 'local-deterministic-v135'
    };
  }

  /* v137: deterministic local slip parser for the cross-book converter.
     It reads raw slip text or the leg text carried inside a FanDuel,
     DraftKings, Caesars or Novig share URL. No network call and no random
     value is used, so the same input always returns the same parsed legs. */
  var IMPORT_STATS = [
    { key: 'pra', abbr: 'PRA', label: 'PTS + REB + AST', src: '\\b(?:pra|pts\\s*\\+\\s*reb\\s*\\+\\s*ast|points\\s*(?:\\+|and|\\/)\\s*rebounds\\s*(?:\\+|and|\\/)\\s*assists)\\b' },
    { key: 'steals_blocks', abbr: 'STL+BLK', label: 'Steals + Blocks', src: '\\b(?:stl\\s*\\+\\s*blk|steals?\\s*(?:\\+|and)\\s*blocks?)\\b' },
    { key: 'pr', abbr: 'PR', label: 'PTS + REB', src: '\\b(?:p\\s*\\+\\s*r|pr|pts\\s*\\+\\s*reb|points\\s*(?:\\+|and|\\/)\\s*rebounds)\\b' },
    { key: 'pa', abbr: 'PA', label: 'PTS + AST', src: '\\b(?:p\\s*\\+\\s*a|pa|pts\\s*\\+\\s*ast|points\\s*(?:\\+|and|\\/)\\s*assists)\\b' },
    { key: 'ra', abbr: 'RA', label: 'REB + AST', src: '\\b(?:a\\s*\\+\\s*r|r\\s*\\+\\s*a|ra|reb\\s*\\+\\s*ast|rebounds\\s*(?:\\+|and|\\/)\\s*assists)\\b' },
    { key: 'pass_rush_yards', abbr: 'PASS+RUSH', label: 'Pass + Rush Yards', src: '\\b(?:passing\\s*(?:\\+|and)\\s*rushing\\s*yards?|pass\\s*\\+\\s*rush\\s*yards?)\\b' },
    { key: 'rush_rec_yards', abbr: 'RUSH+REC', label: 'Rush + Rec Yards', src: '\\b(?:rushing\\s*(?:\\+|and)\\s*receiving\\s*yards?|rush\\s*\\+\\s*rec\\s*yards?)\\b' },
    { key: 'passing_yards', abbr: 'PYDS', label: 'Pass Yards', src: '\\b(?:passing\\s*yards?|pass\\s*yards?|passing\\s*yds|pass\\s*yds|pyds)\\b' },
    { key: 'passing_tds', abbr: 'PTD', label: 'Pass TDs', src: '\\b(?:passing\\s*(?:touchdowns?|tds?)|pass\\s*(?:touchdowns?|tds?)|ptd)\\b' },
    { key: 'rushing_yards', abbr: 'RYDS', label: 'Rush Yards', src: '\\b(?:rushing\\s*yards?|rush\\s*yards?|rushing\\s*yds|rush\\s*yds|ryds)\\b' },
    { key: 'rushing_tds', abbr: 'RTD', label: 'Rush TDs', src: '\\b(?:rushing\\s*(?:touchdowns?|tds?)|rush\\s*(?:touchdowns?|tds?)|rtd)\\b' },
    { key: 'receiving_yards', abbr: 'RECYDS', label: 'Rec Yards', src: '\\b(?:receiving\\s*yards?|rec\\s*yards?|receiving\\s*yds|rec\\s*yds|recyds)\\b' },
    { key: 'receiving_tds', abbr: 'RETD', label: 'Rec TDs', src: '\\b(?:receiving\\s*(?:touchdowns?|tds?)|rec\\s*(?:touchdowns?|tds?))\\b' },
    { key: 'receptions', abbr: 'REC', label: 'Receptions', src: '\\b(?:receptions?|recs?|rec)\\b' },
    { key: 'rushing_attempts', abbr: 'CAR', label: 'Carries', src: '\\b(?:rushing\\s*attempts?|carries|carry|car)\\b' },
    { key: 'interceptions', abbr: 'INT', label: 'Interceptions', src: '\\b(?:interceptions?\\s*thrown|interceptions?|ints?)\\b' },
    { key: 'completions', abbr: 'CMP', label: 'Completions', src: '\\b(?:passing\\s*completions?|completions?|cmp)\\b' },
    { key: 'anytime_td', abbr: 'TD', label: 'Anytime TD', src: '\\b(?:anytime\\s*(?:touchdown|td)(?:\\s*scorer)?|atd)\\b' },
    { key: 'touchdowns', abbr: 'TD', label: 'Touchdowns', src: '\\b(?:touchdowns?|tds?)\\b' },
    { key: 'threes', abbr: '3PM', label: 'Threes', src: '\\b(?:3pm|3ptm|3pt|3\\s*-?\\s*point(?:er)?s?|three\\s*-?\\s*point(?:er)?s?|threes?)\\b' },
    { key: 'points', abbr: 'PTS', label: 'Points', src: '\\b(?:points?|pts)\\b' },
    { key: 'rebounds', abbr: 'REB', label: 'Rebounds', src: '\\b(?:rebounds?|rebs?|reb)\\b' },
    { key: 'assists', abbr: 'AST', label: 'Assists', src: '\\b(?:assists?|asts?|ast)\\b' },
    { key: 'steals', abbr: 'STL', label: 'Steals', src: '\\b(?:steals?|stls?|stl)\\b' },
    { key: 'blocks', abbr: 'BLK', label: 'Blocks', src: '\\b(?:blocks?|blks?|blk)\\b' },
    { key: 'turnovers', abbr: 'TO', label: 'Turnovers', src: '\\b(?:turnovers?|tov)\\b' },
    { key: 'sacks', abbr: 'SACK', label: 'Sacks', src: '\\b(?:sacks?|sck)\\b' },
    { key: 'tackles', abbr: 'TKL', label: 'Tackles', src: '\\b(?:tackles?|tkls?|tkl)\\b' },
    { key: 'shots_on_goal', abbr: 'SOG', label: 'Shots on Goal', src: '\\b(?:shots?\\s*on\\s*goal|sog)\\b' },
    { key: 'shots_on_target', abbr: 'SOT', label: 'Shots on Target', src: '\\b(?:shots?\\s*on\\s*target|sot)\\b' },
    { key: 'goals', abbr: 'G', label: 'Goals', src: '\\b(?:goals?)\\b' },
    { key: 'saves', abbr: 'SV', label: 'Saves', src: '\\b(?:saves?|sv)\\b' },
    { key: 'strikeouts', abbr: 'K', label: 'Strikeouts', src: '\\b(?:strikeouts?|ks?)\\b' },
    { key: 'home_runs', abbr: 'HR', label: 'Home Runs', src: '\\b(?:home\\s*runs?|hrs?)\\b' },
    { key: 'total_bases', abbr: 'TB', label: 'Total Bases', src: '\\b(?:total\\s*bases?|tb)\\b' },
    { key: 'stolen_bases', abbr: 'SB', label: 'Stolen Bases', src: '\\b(?:stolen\\s*bases?|sbs?)\\b' },
    { key: 'rbis', abbr: 'RBI', label: 'RBIs', src: '\\b(?:rbis?|runs?\\s*batted\\s*in)\\b' },
    { key: 'hits', abbr: 'H', label: 'Hits', src: '\\b(?:hits?)\\b' },
    { key: 'runs', abbr: 'R', label: 'Runs', src: '\\b(?:runs?)\\b' }
  ];

  function importSideWord(v) {
    return /^(?:u|under)$/i.test(String(v || '').trim()) ? 'under' : 'over';
  }
  function importLooksLegLike(v) {
    var s = String(v || '').trim();
    if (s.length < 4) return false;
    if (/\b(?:over|under|moneyline|money\s*line|ml|spread|total|points?|pts|rebounds?|rebs?|assists?|asts?|threes?|3pm|3pt|steals?|blocks?|touchdowns?|yards?|receptions?)\b/i.test(s)) return true;
    if (/[+-]\d+(?:\.\d+)?/.test(s)) return true;
    if (/\d+\s*\+/.test(s)) return true;
    return false;
  }
  function importSlugText(v) {
    var s = String(v == null ? '' : v);
    try { s = decodeURIComponent(s.replace(/\+/g, ' ')); } catch (e) {}
    s = s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    /* URL slugs join words and numbers with hyphens or underscores; keep a
       signed spread like " -3.5" because that hyphen follows a space. */
    s = s.replace(/([A-Za-z0-9])[-_](?=[A-Za-z0-9])/g, '$1 ').replace(/_/g, ' ');
    s = s.replace(/\s+/g, ' ').trim();
    return s;
  }
  function importWalkUrlValue(v, out, depth) {
    if (v == null || depth > 6) return;
    if (Array.isArray(v)) { v.forEach(function (x) { importWalkUrlValue(x, out, depth + 1); }); return; }
    if (typeof v === 'object') {
      var order = ['legs', 'selections', 'bets', 'picks', 'outcomes', 'markets', 'selection', 'market', 'outcome', 'name', 'title', 'description', 'text'];
      var seen = {};
      order.forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(v, k)) { seen[k] = 1; importWalkUrlValue(v[k], out, depth + 1); }
      });
      Object.keys(v).forEach(function (k) { if (!seen[k]) importWalkUrlValue(v[k], out, depth + 1); });
      return;
    }
    var s = String(v).trim();
    if (!s) return;
    try { s = decodeURIComponent(s); } catch (e) {}
    if (/^[\[{]/.test(s)) {
      try { importWalkUrlValue(JSON.parse(s), out, depth + 1); return; } catch (e) {}
    }
    s = importSlugText(s);
    if (importLooksLegLike(s)) out.push(s);
  }
  function importExtractUrl(rawUrl) {
    var out = [], book = '', url = null;
    try { url = new URL(rawUrl); } catch (e) { return { book: '', text: '', ok: false }; }
    var host = String(url.hostname || '').toLowerCase();
    if (host.indexOf('fanduel') >= 0) book = 'fd';
    else if (host.indexOf('draftkings') >= 0) book = 'dk';
    else if (host.indexOf('caesars') >= 0 || host.indexOf('williamhill') >= 0) book = 'czr';
    else if (host.indexOf('novig') >= 0) book = 'novig';
    var params = {};
    var q = String(url.search || '').replace(/^\?/, '');
    q.split('&').forEach(function (pair) {
      if (!pair) return;
      var at = pair.indexOf('=');
      var k = at < 0 ? pair : pair.slice(0, at);
      var val = at < 0 ? '' : pair.slice(at + 1);
      try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch (e) {}
      if (!Object.prototype.hasOwnProperty.call(params, k)) params[k] = [];
      params[k].push(val);
    });
    var preferred = ['legs', 'selections', 'bets', 'picks', 'outcomes', 'slip', 'bet', 'wager', 'wagers', 'markets', 'selection', 'market', 'outcome', 'text', 'q'];
    var used = {};
    preferred.forEach(function (k) {
      var hit = null;
      Object.keys(params).forEach(function (pk) { if (pk.toLowerCase() === k) hit = pk; });
      if (!hit || used[hit]) return;
      used[hit] = 1;
      params[hit].forEach(function (v) { importWalkUrlValue(v, out, 0); });
    });
    Object.keys(params).forEach(function (k) { if (!used[k]) params[k].forEach(function (v) { importWalkUrlValue(v, out, 0); }); });
    var generic = { sportsbook: 1, bet: 1, bets: 1, betslip: 1, slip: 1, share: 1, shared: 1, s: 1, en: 1, us: 1, home: 1, app: 1, www: 1, com: 1 };
    function addPath(path) {
      String(path || '').split('/').forEach(function (seg) {
        if (!seg) return;
        var s = importSlugText(seg);
        if (!s || generic[s.toLowerCase()] || !importLooksLegLike(s)) return;
        out.push(s);
      });
    }
    addPath(url.pathname);
    if (url.hash) addPath(String(url.hash).replace(/^#/, ''));
    return { book: book, text: out.join('\n'), ok: true };
  }
  function importCleanEntity(v) {
    return String(v || '').replace(/[|,;]+/g, ' ').replace(/\b(?:player\s*prop|player|prop|selection|pick|bet|odds?|line)\b/gi, ' ')
      .replace(/^[\s\-–—:.]+|[\s\-–—:.]+$/g, '').replace(/\s+/g, ' ').trim();
  }
  function importFindStat(s) {
    var best = null;
    IMPORT_STATS.forEach(function (def) {
      var re = new RegExp(def.src, 'ig');
      var m;
      while ((m = re.exec(s))) {
        var idx = m.index, len = m[0].length;
        if (!best || idx < best.index || (idx === best.index && len > best.len)) {
          best = { def: def, index: idx, len: len, text: m[0] };
        }
        if (m.index === re.lastIndex) re.lastIndex++;
      }
    });
    return best;
  }
  function importBaseLeg(raw, hints) {
    return {
      raw: raw, text: raw, entity: '', entityName: '', team: hints.team || '', game: hints.game || '', league: hints.league || '',
      kind: 'prop', stat: 'PTS', statKey: 'points', statLabel: 'Points', statAbbr: 'PTS',
      line: null, side: '', milestone: false, sourceOdds: null, warnings: []
    };
  }
  function importParseLeg(raw) {
    var original = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (!original) return null;
    var s = original.replace(/^[\s•·*–—]+/, '').replace(/^\d+\s*[.)]\s+/, '').trim();
    s = s.replace(/^(?:odds?|price)\s*[:=]?\s*[+-]?\d{2,5}\b/i, '').trim();
    var hints = { team: '', game: '', league: '' };
    var leagueM = s.match(/^\s*(NBA|NFL|NHL|MLB|CFB|CBB|UFC|SOCCER)\s*[:\-]\s+/i);
    if (leagueM) { hints.league = leagueM[1].toLowerCase(); s = s.slice(leagueM[0].length).trim(); }
    s = s.replace(/\[([^\]]+)\]/g, function (_, b) {
      var t = String(b || '').trim();
      if (/^(?:nba|nfl|nhl|mlb|cfb|cbb|ufc|soccer)$/i.test(t)) hints.league = t.toLowerCase();
      else if (/\b(?:@|vs)\b/i.test(t) || /@/.test(t)) hints.game = t;
      else if (!hints.team) hints.team = t;
      return ' ';
    });
    var sourceOdds = null;
    s = s.replace(/\s*\(\s*([+-]\d{2,5})\s*\)\s*$/, function (_, o) { sourceOdds = Number(o); return ''; });
    s = s.replace(/\s+(?:@|at)\s+([+-]\d{3,4})\s*$/i, function (_, o) { sourceOdds = Number(o); return ''; });
    s = s.replace(/\s+([+-]\d{3,4})\s*$/, function (_, o) { sourceOdds = Number(o); return ''; });
    s = s.replace(/\(([^()]+)\)/g, function (_, b) {
      var t = String(b || '').trim();
      if (/@/.test(t)) hints.game = t.replace(/\s+/g, ' ');
      else if (!hints.team && t.length <= 28) hints.team = t;
      return ' ';
    });
    s = s.replace(/\b([A-Z]{2,4})\s*@\s*([A-Z]{2,4})\b/g, function (_, a, b) { hints.game = a + ' @ ' + b; return ' '; });
    s = s.replace(/&/g, ' and ').replace(/[\u2019]/g, "'").replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ').trim();
    if (!s) return null;

    /* Whole-game total: "Over 218.5 total points" or "Under 6.5 goals". */
    var tm = s.match(/^(?:total(?:\s+(?:points|pts))?\s+)?(over|under|o|u)\s+(\d+(?:\.\d+)?)\b(.*)$/i);
    if (tm) {
      var rest = String(tm[3] || '').replace(/^[\s,:;-]+/, '').trim();
      if (!rest || /^(?:total(?:\s+(?:points|pts|goals|runs))?|game\s+total|combined\s+(?:points|pts|goals|runs)?|points|pts|goals|runs|o\/u)\s*$/i.test(rest)) {
        var tot = importBaseLeg(original, hints);
        tot.kind = 'total'; tot.stat = 'Total'; tot.statKey = 'total'; tot.statLabel = 'Total'; tot.statAbbr = 'TOT';
        tot.line = Number(tm[2]); tot.side = importSideWord(tm[1]); tot.sourceOdds = sourceOdds;
        return tot;
      }
    }

    var found = importFindStat(s);
    if (!found) {
      var mlM = s.match(/^(.*?)\s+\b(?:ml|moneyline|money\s*line|to\s+win)\b\.?\s*$/i);
      if (mlM) {
        var me = importCleanEntity(mlM[1]);
        if (me) {
          var ml = importBaseLeg(original, hints);
          ml.entity = me; ml.entityName = me; ml.kind = 'ml'; ml.stat = 'ML'; ml.statKey = 'moneyline'; ml.statLabel = 'Moneyline'; ml.statAbbr = 'ML';
          ml.sourceOdds = sourceOdds;
          return ml;
        }
      }
      var spM = s.match(/^(.*?)\s+([+-]\d+(?:\.\d+)?)\s*$/);
      if (spM) {
        var spN = Number(spM[2]);
        var se = importCleanEntity(spM[1]);
        if (se && isFinite(spN) && spN !== 0 && Math.abs(spN) < 100) {
          var sp = importBaseLeg(original, hints);
          sp.entity = se; sp.entityName = se; sp.kind = 'spread'; sp.stat = 'Spread'; sp.statKey = 'spread'; sp.statLabel = 'Spread'; sp.statAbbr = 'SPREAD';
          sp.line = spN; sp.sourceOdds = sourceOdds;
          return sp;
        }
      }
      return null;
    }

    var def = found.def;
    var teamTotalHint = /\bteam\s+total\b/i.test(s);
    var work = (s.slice(0, found.index) + ' ' + s.slice(found.index + found.len)).replace(/\bteam\s+total\b/ig, ' ').replace(/\b(?:made|thrown)\b/ig, ' ').replace(/\s+/g, ' ').trim();
    var side = '', line = null, milestone = false;
    var sm = work.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/i);
    if (sm) {
      side = importSideWord(sm[1]); line = Number(sm[2]); work = work.replace(sm[0], ' ');
    } else {
      var am = work.match(/\b(\d+(?:\.\d+)?)\s*(over|under)\b/i);
      if (am) {
        line = Number(am[1]); side = importSideWord(am[2]); work = work.replace(am[0], ' ');
      }
    }
    if (!side) {
      var cm = work.match(/\b([ou])\s*(\d+(?:\.\d+)?)\b/i);
      if (cm) { side = importSideWord(cm[1]); line = Number(cm[2]); work = work.replace(cm[0], ' '); }
    }
    if (line == null) {
      var mm = work.match(/(\d+(?:\.\d+)?)\s*\+/);
      if (mm) { line = Number(mm[1]); side = 'over'; milestone = true; work = work.replace(mm[0], ' '); }
    }
    var assumedSide = false;
    if (line == null) {
      var nm = work.match(/\b(\d+(?:\.\d+)?)\b/);
      if (nm) {
        line = Number(nm[1]); work = work.replace(nm[0], ' ');
        if (!side) { side = 'over'; assumedSide = true; }
      }
    }
    if (line == null || !isFinite(line)) {
      var bad = importBaseLeg(original, hints);
      bad.warnings.push('No line was found for "' + original + '".');
      return null;
    }
    if (!side) { side = 'over'; assumedSide = true; }
    var entity = importCleanEntity(work);
    if (!entity && hints.team) entity = importCleanEntity(hints.team);
    if (!entity) {
      // No player or team name: treat a bare line + stat as a game total only
      // when the parser found no entity words at all (e.g. "Over 24.5 PTS" was
      // already handled above), otherwise this line is not usable.
      return null;
    }
    var leg = importBaseLeg(original, hints);
    leg.entity = entity; leg.entityName = entity; leg.line = line; leg.side = side; leg.milestone = !!milestone;
    leg.sourceOdds = sourceOdds;
    if (assumedSide) leg.warnings.push('No Over/Under word was found; assumed Over.');
    if (teamTotalHint) {
      leg.kind = 'team_total'; leg.stat = 'TEAM'; leg.statKey = 'team_total'; leg.statLabel = 'Team Total'; leg.statAbbr = 'TEAM';
    } else {
      leg.kind = 'prop'; leg.stat = def.abbr; leg.statKey = def.key; leg.statLabel = def.label; leg.statAbbr = def.abbr;
    }
    return leg;
  }

  function parseImportedSlip(rawInput) {
    var raw = String(rawInput == null ? '' : rawInput).trim();
    var result = { ok: false, raw: raw, sourceBook: '', sourceUrl: '', legs: [], count: 0, warnings: [] };
    if (!raw) { result.warnings.push('Paste a share link or at least one bet leg.'); return result; }
    var textPieces = [];
    var urls = raw.match(/https?:\/\/[^\s]+/gi) || [];
    var firstUrl = '';
    urls.forEach(function (u) {
      var got = importExtractUrl(u);
      if (got.ok) {
        if (!firstUrl) firstUrl = u;
        if (got.book && !result.sourceBook) result.sourceBook = got.book;
        if (got.text) textPieces.push(got.text);
      }
    });
    result.sourceUrl = firstUrl;
    var rawWithoutUrls = raw.replace(/https?:\/\/[^\s]+/gi, ' ').trim();
    var bookM = rawWithoutUrls.match(/^(fanduel|draftkings|caesars|novig)\s*[:\-]\s*/i);
    if (bookM) {
      var bn = bookM[1].toLowerCase();
      if (!result.sourceBook) result.sourceBook = bn === 'fanduel' ? 'fd' : bn === 'draftkings' ? 'dk' : bn === 'caesars' ? 'czr' : 'novig';
      rawWithoutUrls = rawWithoutUrls.slice(bookM[0].length).trim();
    }
    if (rawWithoutUrls) textPieces.push(rawWithoutUrls);
    var text = textPieces.join('\n').trim();
    if (!text) {
      if (firstUrl) result.warnings.push('This share link does not include readable leg text. Copy the legs from the slip and paste them here.');
      else result.warnings.push('No bet legs were found in that text.');
      return result;
    }
    var parts;
    if (/[\r\n;|]/.test(text)) parts = text.split(/\r?\n|;|\|/);
    else if (/,/.test(text)) parts = text.split(',');
    else parts = [text];
    var seen = {};
    parts.forEach(function (part) {
      var p = String(part || '').trim();
      if (!p) return;
      var leg = importParseLeg(p);
      if (!leg) {
        if (importLooksLegLike(p)) result.warnings.push('Could not read "' + p + '".');
        return;
      }
      var dedupe = [leg.kind, leg.entity.toLowerCase(), leg.statKey, leg.line, leg.side].join('|');
      if (seen[dedupe]) return;
      seen[dedupe] = 1;
      leg.index = result.legs.length;
      result.legs.push(leg);
    });
    result.count = result.legs.length;
    result.ok = result.legs.length > 0;
    if (!result.ok && !result.warnings.length) result.warnings.push('No bet legs were found in that text.');
    return result;
  }

  /* v141: wording for empty-state and offline recovery cards. The UI adds
     the Retry button and keeps every message explicit about what is missing. */
  function recoveryState(opts) {
    opts = opts || {};
    var kind = opts.kind || 'props';
    var offline = !!opts.offline;
    var err = opts.error ? String(opts.error) : '';
    var last = opts.lastKnown != null ? opts.lastKnown : opts.lastAt;
    var stamp = '';
    if (last) {
      var ms = typeof last === 'number' ? last : (/^\d+$/.test(String(last)) ? Number(last) : new Date(last).getTime());
      if (isFinite(ms) && ms > 0) {
        try {
          stamp = 'Last known fetch: ' + new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        } catch (e) { stamp = ''; }
      }
    }
    var title = 'Props are not available right now';
    var body = 'The DraftKings player props feed has no posted markets for this game yet. Main lines and the rest of the board are still available.';
    if (offline) {
      title = 'You are offline';
      body = 'Live feeds need a connection. Previously shown prices may be out of date; reconnect and retry.';
    } else if (kind === 'board') {
      if (err) {
        title = 'Today board did not load';
        body = 'The schedule and odds feeds did not answer. Your slip is unchanged; retry to fetch the latest games.';
      } else {
        title = 'No games on the board right now';
        body = 'The feed has no games scheduled in the next few days for the leagues we track. Retry to check again.';
      }
    } else if (kind === 'markets') {
      if (err) {
        title = 'Game markets did not load';
        body = 'The market feed for this game is temporarily unavailable. Main lines already shown stay on screen; retry for the latest props.';
      } else {
        title = 'No posted markets for this game';
        body = 'This game has no prop, milestone, special or team markets with a live quote right now. Main lines are still live.';
      }
    } else if (kind === 'futures') {
      if (err) {
        title = 'Futures did not load';
        body = 'The DraftKings futures feed for this league did not answer. Retry to fetch the latest prices.';
      } else {
        title = 'No futures posted for this league';
        body = 'DraftKings has no season futures posted for this league right now. Retry to check again.';
      }
    } else if (kind === 'entity') {
      title = 'Market hub did not load';
      body = 'The player or team feed for this hub is temporarily unavailable. Retry to fetch the logs and markets again.';
    } else if (err) {
      title = 'Player props did not load';
      body = 'The DraftKings player props feed is temporarily unavailable. Your slip is unchanged; retry to fetch the latest lines.';
    }
    return { title: title, body: body, error: offline ? '' : err, stamp: stamp, offline: offline };
  }

  /* Sort best-first, keeping one entry per player per stat. */
  function rank(list) {
    var seen = {};
    var out = (list || []).filter(function (p) {
      var k = (p.player || '') + ':' + p.label;
      if (seen[k]) return false;
      seen[k] = 1;
      return true;
    });
    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }

  return {
    build: build,
    retarget: retarget,
    getMarketRungs: getMarketRungs,
    parseImportedSlip: parseImportedSlip,
    generateSmartSlip: generateSmartSlip,
    calcNoVigEdge: calcNoVigEdge,
    recoveryState: recoveryState,
    evFromFair: evFromFair,
    breakEvenProb: breakEvenProb,
    noVigImpliedProb: noVigImpliedProb,
    closeLimit: closeLimit,
    minutesCutoff: minutesCutoff,
    situAvailability: situAvailability,
    filterSitu: filterSitu,
    lineText: lineText,
    read: read,
    rank: rank,
    sampleText: sampleText,
    gradeLetter: gradeLetter,
    gradeTone: gradeTone,
    NAMES: NAMES,
    GRADEABLE: GRADEABLE
  };
})();
