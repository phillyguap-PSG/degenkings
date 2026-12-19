# DegenKings analytics redesign — three concepts

Derived from the live repository: `server.js` routes and caches, `live.js` board/game/team/player/matchup clients, `props.js` hit-rate engine, `data.js` league and division maps, and the four `localStorage` keys (`dk_my_teams`, `dk_book`, `dk_prefs`, `dk_saved_slips`). No prior design briefs were used.

The product is an extended stats platform. There is no betting slip, no stake row, and no book-tail flow in any concept. Market numbers that the feeds already publish (open vs current line, closing lines on a team schedule) appear only as research context.

---

## Concept A — Obsidian Lab

**Name:** Obsidian Lab

**Palette**

| Role | Hex |
| --- | --- |
| Canvas | `#07090E` |
| Raised panel | `#10151E` |
| Inset well | `#161D29` |
| Hairline | `#243044` |
| Primary text | `#E7EEF6` |
| Secondary text | `#8B9BB0` |
| Ice (live / selected) | `#7EE0D6` |
| Copper (research accent) | `#D4A574` |
| Iris (derived / model) | `#9B8CFF` |
| Mint (positive / IN) | `#6FDBA0` |
| Rose (OUT / miss) | `#E36B7A` |
| Amber (GTD / watch) | `#E8B86D` |

**Visual layout**

A research terminal. The canvas is near-black with a single ice wash at the top. Every surface is a card: KPI tiles, game tiles, roster tiles, heatmap cells. Charts sit in the first viewport of each view. Numbers are large; labels are small and uppercase. Injury state is a colored chip (OUT rose, GTD amber, IN mint), never a table row.

**Chart / graph types per feature**

- Live board: score cards with a two-tone win-probability bar and a sparkline once a game sheet has been opened.
- Teammate / injury splits: three status gauges (OUT / GTD / IN counts) plus a delta bar for a player’s primary stat with a teammate in the box vs DNP.
- Starters-then-bench: two roster grids, starters first, bench second, each tile showing position, injury chip, and a tap target into the player sheet.
- Historical schedules: a season heatmap of W/L tiles; each tile opens that game.
- Team notifications: team chips bound to `dk_my_teams` and three preference switches bound to `dk_prefs`.
- Hit rates: radial gauges for last-5 and last-10 clear rates from `props.js`.
- Matchup grades: letter-grade tiles colored by `PROPS.gradeTone`.
- Trends: streak heat strips (filled cells for consecutive overs / wins).
- Correlations: pairwise heatmap of a player’s counting stats across the last ten games.
- Defense vs position: heatmap of opponent points / yards / goals allowed vs league peers, built from team last-10 averages.
- Game simulation: histogram of derived score outcomes from team scoring averages, labeled DERIVED.
- What-if: before/after projection bars when a listed player is toggled OUT.
- Smart money: open-to-current line spark from board odds, labeled LINE MOVE (not a betting-split feed).
- AI Q&A: a prompt card whose answers are assembled from loaded feed numbers and labeled as a local research reader, not a hosted model.

**Navigation**

- Desktop (~1440px): left rail with Pulse, Research, Lab, Teams, Alerts. Top bar holds brand, search, alerts, profile. Main canvas is a 12-column card grid. Sheets slide from the right.
- Mobile (390px): sticky top bar, still ticker, bottom five-tab bar (Pulse / Research / Lab / Teams / Alerts). Sheets are full-height. Safe-area padding on the tab bar.

**File / feature map**

- Pulse reads `DK.store` from `/api/board` via `live.js`.
- Research uses `/api/game`, `/api/player`, `/api/team`, `/api/matchup`, `/api/leaders`, and `PROPS.build`.
- Lab derives simulations and what-if from team last-5 / last-10 scoring and player logs; Q&A reads the same caches.
- Teams uses `/api/team` roster + schedule, `/api/standings`, `/api/cfb/bracket`.
- Alerts writes `dk_my_teams` and `dk_prefs` only.
- UFC / boxing stay on the existing `/api/ufc/*` and `/api/boxing/*` routes.
- `server.js`, `slips.js` routes, and cache TTLs stay untouched. `dk_saved_slips` and `dk_book` remain readable and writable in the same format; the slip UI is not shown.

---

## Concept B — Atlas Grid

**Name:** Atlas Grid

**Palette**

| Role | Hex |
| --- | --- |
| Canvas | `#0A0C10` |
| Map tile | `#12161D` |
| Grid line | `#2A3140` |
| Primary text | `#F2F4F7` |
| Secondary text | `#9AA3B2` |
| Signal blue | `#5B8CFF` |
| Field green | `#3DDC97` |
| Heat low | `#1B3A4B` |
| Heat mid | `#3D7A8C` |
| Heat high | `#F0C14A` |
| Alert | `#FF6B4A` |

**Visual layout**

A command map. The home view is a league atlas: eight league tiles, each a mini heatmap of that day’s games (live = pulsing-free static glow, upcoming = empty well, final = result tint). Drill-in replaces the atlas with a matchup canvas: left team column, center charts, right injury / roster column. Almost no stacked cards; the page is a mosaic of equal tiles.

**Chart / graph types per feature**

- Live board: league mosaic + per-game result tiles.
- Injury splits: three-column status mosaic per team.
- Roster: position heatmap (depth at each spot).
- Schedules: calendar heatmap, click a day-cell to open the game.
- Notifications: team mosaic with on/off heat.
- Hit rates: filled waffle charts (10 cells = last 10 games).
- Matchup grades: diverging bar vs opponent average.
- Trends: calendar streak map.
- Correlations: full correlation matrix.
- DvP: position × opponent heatmap.
- Simulation: contour of score pairs (home vs away).
- What-if: mosaic cells that recolor when a player is toggled.
- Smart money: line-move vector on the mosaic.
- Q&A: a docked query tile that highlights the mosaic cells it used.

**Navigation**

- Desktop: top atlas bar (leagues as a horizontal map). No left rail. Detail is a three-pane split.
- Mobile: league mosaic becomes a 2-column grid; drill-in is a full-screen pane with a back chevron. Bottom bar is Atlas / Research / Map / Teams / Alerts.

**File / feature map**

Same routes and keys as Concept A. The mosaic is a different presentation of `/api/board`, `/api/standings`, and `/api/team` schedules. Heavier on heatmaps; weaker on a persistent research rail.

---

## Concept C — Pulse Deck

**Name:** Pulse Deck

**Palette**

| Role | Hex |
| --- | --- |
| Canvas | `#06070B` |
| Deck | `#0E1118` |
| Raised | `#171B26` |
| Primary text | `#F5F7FB` |
| Secondary text | `#A0A8B8` |
| Live cyan | `#3EE0FF` |
| Broadcast gold | `#F5C451` |
| Home mint | `#5EE0B5` |
| Away coral | `#FF7A6E` |
| Neutral | `#6E7788` |

**Visual layout**

A live broadcast desk. The first screen is a scorebug wall: large clocks, scores, and win-probability arcs. Research lives one tap deeper on each game. Charts are broadcast graphics: arcs, needles, and lower-third stat chips. Feels closest to a live sports app; research density is secondary to the live pulse.

**Chart / graph types per feature**

- Live board: scorebug cards with win-prob arcs.
- Injury: lower-third chips on the scorebug.
- Roster: two-row starter / bench filmstrip.
- Schedules: horizontal filmstrip of recent games.
- Notifications: scorebug watchlist.
- Hit rates: needle gauges.
- Matchup grades: letter bugs.
- Trends: sparkline under each player bug.
- Correlations: small multiples.
- DvP: opponent allowed bars.
- Simulation: win-prob needle plus score range.
- What-if: needle that moves when a player is OUT.
- Smart money: line bug with open vs now.
- Q&A: a broadcast chyron that answers from the open game.

**Navigation**

- Desktop: top scorebug strip always visible; left game list is a vertical filmstrip of cards; right pane is the open game’s charts.
- Mobile: scorebug wall, bottom bar Live / Games / Research / Teams / Alerts. Game opens as a full deck.

**File / feature map**

Same data layer. Strongest for live `/api/board` and `/api/game` win probability. Weakest for season-long research (DvP, correlations, teammate deltas), which get pushed below the fold.

---

## Recommendation

**Build Concept A — Obsidian Lab**, and borrow Atlas Grid’s heatmaps for schedules, correlations, and defense-vs-position, plus Pulse Deck’s win-probability bars on live cards.

Why:

1. The brief asks for a chart-first research platform, not a live betting desk. Obsidian Lab puts hit rates, grades, splits, simulations, and Q&A on the primary navigation. Pulse Deck buries those behind a scorebug wall. Atlas Grid is strong visually but the three-pane mosaic is cramped at 390px.
2. The repo already has the research inputs: player game logs, `PROPS` hit rates and matchup grades, team schedules with clickable game ids, roster injury strings, box-score `starter` flags, game injury reports, open vs current lines, and team last-5 / last-10 averages. Obsidian Lab maps each of those to a card or chart without inventing a new backend.
3. Desktop left rail + mobile five-tab bar keeps every research surface one tap away. The existing sheet pattern (`#sheetRoot`) still works for game, team, and player drill-in.
4. The palette is original (ice / copper / iris on near-black) and reads as a lab, not a sportsbook menu.

Where the feeds do not yet publish a number (true teammate on/off across a season, betting-split “smart money”, a hosted language model, Monte Carlo play-by-play), the Lab labels the value **DERIVED** or **PLACEHOLDER** and shows the formula or the missing source.
