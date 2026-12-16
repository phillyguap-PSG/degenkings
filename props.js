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

  /* No-vig fair probability and +EV edge (v134). Proportional no-vig
     normalization across the two sides, then EV at the book's decimal odds. */
  function noVigImpliedProb(odds) {
    var o = Number(odds);
    if (!isFinite(o) || o === 0) return null;
    return o < 0 ? Math.abs(o) / (Math.abs(o) + 100) : 100 / (o + 100);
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
    var si = noVigImpliedProb(sideOdds);
    var oi = noVigImpliedProb(oppOdds);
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
    generateSmartSlip: generateSmartSlip,
    calcNoVigEdge: calcNoVigEdge,
    evFromFair: evFromFair,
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
