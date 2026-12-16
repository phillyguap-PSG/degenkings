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
    SB: 'Stolen bases', TKL: 'Tackles', SACK: 'Sacks', MIN: 'Minutes', FG: 'Field goals'
  };

  /* Only counting stats make sense as over/under props. Percentages, +/- and
     made-attempted pairs are skipped. */
  var GRADEABLE = ['PTS', 'REB', 'AST', '3PM', '3PT', 'STL', 'BLK', 'YDS', 'PYDS', 'RYDS',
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
