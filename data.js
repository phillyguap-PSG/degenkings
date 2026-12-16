/* DEGENKINGS — static bits that are not live data.
   Everything score/odds/stat related now comes from /api (see live.js).
   These are the app's own books list, ticker copy and sample community content. */

/* Sportsbook links. On phones, OPEN and TAIL launch the book's own app rather
   than its mobile website. appScheme is a verified custom scheme; appLink is a
   verified iOS Universal Link / Android App Link host; iosApp and androidApp
   are the official store listings used when the app is not installed. */
var BOOKS = [
  { id: 'dk', short: 'DK', name: 'DraftKings', color: '#22e1ff', url: 'https://sportsbook.draftkings.com',
    appScheme: 'dksb://home', appLink: 'https://sportsbook.draftkings.com/',
    iosApp: 'https://apps.apple.com/us/app/draftkings-sports-casino/id1375031369',
    androidApp: 'https://play.google.com/store/apps/details?id=com.draftkings.sportsbook',
    androidPackage: 'com.draftkings.sportsbook' },
  { id: 'fd', short: 'FD', name: 'FanDuel', color: '#25e07d', url: 'https://www.fanduel.com/sportsbook',
    appScheme: '', appLink: 'https://sportsbook.fanduel.com/',
    iosApp: 'https://apps.apple.com/us/app/fanduel-sportsbook-casino/id1413721906',
    androidApp: 'https://play.google.com/store/apps/details?id=com.fanduel.sportsbook',
    androidPackage: 'com.fanduel.sportsbook' },
  { id: 'czr', short: 'CZR', name: 'Caesars', color: '#8b6bff', url: 'https://www.caesars.com/sportsbook',
    appScheme: 'williamhillus://', appLink: '',
    iosApp: 'https://apps.apple.com/us/app/caesars-sportsbook-casino/id1413099571',
    androidApp: 'https://play.google.com/store/apps/details?id=com.williamhill.us.nj.sports',
    androidPackage: 'com.williamhill.us.nj.sports' },
  { id: 'novig', short: 'NV', name: 'Novig', color: '#b06bff', url: 'https://novig.com',
    appScheme: 'novigapp://', appLink: '',
    iosApp: 'https://apps.apple.com/us/app/novig-prediction-market/id6443958997',
    androidApp: 'https://play.google.com/store/apps/details?id=us.novig.app',
    androidPackage: 'us.novig.app' },
  { id: 'mgm', short: 'MGM', name: 'BetMGM', color: '#ffc53d', url: 'https://sports.betmgm.com',
    appScheme: 'playmgmsportswrp://', appLink: '',
    iosApp: 'https://apps.apple.com/us/app/betmgm-sportsbook-casino/id1430875409',
    androidApp: 'https://play.google.com/store/apps/details?id=com.playmgm.nj.sports',
    androidPackage: 'com.playmgm.nj.sports' },
  { id: 'poly', short: 'POLY', name: 'Polymarket', color: '#2d9cdb', url: 'https://polymarket.com',
    appScheme: '', appLink: 'https://polymarket.us/',
    iosApp: 'https://apps.apple.com/us/app/polymarket/id6648798962',
    androidApp: 'https://play.google.com/store/apps/details?id=com.polymarket.android',
    androidPackage: 'com.polymarket.android' },
  { id: 'kalshi', short: 'KALSHI', name: 'Kalshi', color: '#16c79a', url: 'https://kalshi.com',
    appScheme: '', appLink: 'https://kalshi.com/',
    iosApp: 'https://apps.apple.com/us/app/kalshi/id1632713844',
    androidApp: 'https://play.google.com/store/apps/details?id=com.kalshi.mobile',
    androidPackage: 'com.kalshi.mobile' }
];

var TICKER = [
  '20+ <b>0 tails</b>',
  'NBA FanDuel bet <b>0 tails</b>',
  'NFL FanDuel slip <b>0 tails</b>',
  'NBA Shared slip <b>0 tails</b>',
  'NHL TB Lightning ML <b>0 tails</b>',
  'CBB <b>0 open picks</b>',
  'Soccer <i>live lines</i>',
  'UFC <b>card posted</b>'
];

/* Sample community slips — clearly sample, no public API grades cappers.
   Legs carry a game and a market but no individual price: the card shows the
   slip's total odds only, and the book decides what it can carry. */
var FEED = [
  {
    name: 'Sharp Steve', handle: '@sharpsteve', time: '12m', initials: 'SS', color: '#22e1ff', verified: true,
    text: 'Live board is the only way to bet in-game. Pull any game up, check the win probability curve against the live spread, and take the side the market has not caught up to yet.',
    slip: {
      title: 'SAMPLE 2-LEG', book: 'DraftKings', odds: '+540', stake: '$250',
      legs: [{ g: 'OKC @ POR', n: 'Over 226.5 total points' }, { g: 'LAL @ GSW', n: 'LeBron James Over 27.5 points' }]
    },
    likes: 412, tails: 128
  },
  {
    name: 'Degen Dana', handle: '@degen.dana', time: '38m', initials: 'DD', color: '#ff3d9a', verified: true,
    text: 'Open the LINES tab on any game: it shows the opener, the current number and the movement in between. If the number moved against the public, that is the side worth a second look.',
    slip: {
      title: 'SAMPLE SINGLE', book: 'FanDuel', odds: '-110', stake: '$1,100',
      legs: [{ g: 'KC @ BUF', n: 'Alternate line 31.5 points' }]
    },
    likes: 288, tails: 341
  },
  {
    name: 'Unit Counter', handle: '@unitcounter', time: '1h', initials: 'UC', color: '#ffc53d', verified: false,
    text: 'WIN PROB tab gives you the whole curve. Compare it with the live line and you can see exactly when the market is slow.',
    slip: {
      title: 'SAMPLE CARD', book: 'BetMGM', odds: '+1150', stake: '$100',
      legs: [{ g: 'COL @ EDM', n: 'Under 6.5 goals' }, { g: 'BOS @ NYR', n: 'Boston moneyline' }]
    },
    likes: 96, tails: 54
  },
  {
    name: 'Parlay Pete', handle: '@parlaypete', time: '2h', initials: 'PP', color: '#8b6bff', verified: false,
    text: 'Injuries tab is the one people skip. Tap it before you bet — the feed lists who is out, who is day-to-day and when they are expected back.',
    slip: {
      title: 'SAMPLE 3-LEG', book: 'Caesars', odds: '+4800', stake: '$20',
      legs: [
        { g: 'DEN @ LAL', n: 'Denver -3.5' },
        { g: 'PHX @ DAL', n: 'Luka Doncic Over 32.5 points' },
        { g: 'TOR @ MIA', n: 'Over 218.5 total points' }
      ]
    },
    likes: 1042, tails: 12
  }
];

/* Fallback full names for the default my-teams, used before the live board
   has loaded that team. The board and standings are always preferred. */
var TEAM_NAMES = {
  KC: 'Kansas City Chiefs', DEN: 'Denver Nuggets', COL: 'Colorado Avalanche',
  LAL: 'Los Angeles Lakers', GSW: 'Golden State Warriors', BOS: 'Boston Celtics',
  NY: 'New York Knicks', IND: 'Indiana Pacers', MIL: 'Milwaukee Bucks',
  PHI: 'Philadelphia 76ers', LAC: 'LA Clippers', PHX: 'Phoenix Suns',
  OKC: 'Oklahoma City Thunder', POR: 'Portland Trail Blazers',
  SA: 'San Antonio Spurs', MIA: 'Miami Heat', DAL: 'Dallas Mavericks',
  TOR: 'Toronto Raptors', BUF: 'Buffalo Bills', DET: 'Detroit Lions',
  NE: 'New England Patriots', ATL: 'Atlanta Falcons', TB: 'Tampa Bay Lightning',
  EDM: 'Edmonton Oilers', NYR: 'New York Rangers', HOU: 'Houston Texans'
};

/* League marks, served from the app's own assets folder.
   ESPN does not publish a college mark at this path, so CFB and CBB render
   a monogram badge in the league's colour instead. */
var LEAGUE_LOGOS = {
  nba: 'assets/leagues/nba.png',
  nfl: 'assets/leagues/nfl.png',
  nhl: 'assets/leagues/nhl.png',
  mlb: 'assets/leagues/mlb.png',
  soccer: 'assets/leagues/soccer.png',
  ufc: 'assets/leagues/ufc.png'
};

var CAPPERS = [
  { name: 'Sharp Steve', handle: '@sharpsteve', units: 42.8, record: '148-102-6', winRate: 59.2, roi: 11.4, streak: ['w', 'w', 'l', 'w', 'w', 'w', 'l', 'w', 'w', 'l'], color: '#22e1ff' },
  { name: 'Line Maven', handle: '@linemaven', units: 36.1, record: '131-96-4', winRate: 57.7, roi: 9.8, streak: ['w', 'l', 'w', 'w', 'l', 'w', 'w', 'w', 'l', 'w'], color: '#ffc53d' },
  { name: 'Degen Dana', handle: '@degen.dana', units: 28.4, record: '96-71-2', winRate: 57.5, roi: 8.2, streak: ['w', 'w', 'w', 'l', 'l', 'w', 'w', 'l', 'w', 'w'], color: '#ff3d9a' },
  { name: 'Unit Counter', handle: '@unitcounter', units: 19.7, record: '88-74-3', winRate: 54.3, roi: 4.6, streak: ['l', 'w', 'w', 'l', 'w', 'l', 'w', 'w', 'l', 'w'], color: '#25e07d' },
  { name: 'Totals Tony', handle: '@totalstony', units: 12.2, record: '74-68-1', winRate: 52.1, roi: 2.1, streak: ['w', 'l', 'l', 'w', 'w', 'l', 'w', 'l', 'w', 'l'], color: '#8b6bff' },
  { name: 'Parlay Pete', handle: '@parlaypete', units: -24.6, record: '41-79-0', winRate: 34.2, roi: -18.4, streak: ['l', 'l', 'w', 'l', 'l', 'l', 'w', 'l', 'l', 'l'], color: '#ff4d63' }
];

/* Sample tickets. `team` is matched against the live board so each ticket is
   graded against the real score of that team's game. */
var MY_BETS = [
  { name: 'Kansas City ML', team: 'KC', market: 'ml', type: 'Moneyline · DraftKings', odds: '-135', stake: 250 },
  { name: 'Denver -3.5', team: 'DEN', market: 'spread', type: 'Spread · FanDuel', odds: '-110', stake: 300 },
  { name: 'Colorado ML', team: 'COL', market: 'ml', type: 'Moneyline · BetMGM', odds: '+105', stake: 200 },
  { name: 'Buffalo -2.5', team: 'BUF', market: 'spread', type: 'Spread · Caesars', odds: '-110', stake: 400 },
  { name: 'Boston ML', team: 'BOS', market: 'ml', type: 'Moneyline · DraftKings', odds: '-158', stake: 150 },
  { name: 'Los Angeles ML', team: 'LAL', market: 'ml', type: 'Moneyline · DraftKings', odds: '+120', stake: 100 }
];

/* Conference and division membership for the four leagues that use divisions.
   The ESPN standings feed stops at the conference level, so this table is what
   the TEAMS & DIVISIONS sheet splits a conference with. Each team is
   [display name, ESPN abbreviation]. College feeds already send one group per
   conference and soccer sends one league table, so those sports read their
   groups straight from /api/standings and ignore this map. */
var DIVISIONS = {
  nba: [
    { name: 'Eastern Conference', divisions: [
      { name: 'Atlantic', teams: [['Boston Celtics', 'BOS'], ['Brooklyn Nets', 'BKN'], ['New York Knicks', 'NY'], ['Philadelphia 76ers', 'PHI'], ['Toronto Raptors', 'TOR']] },
      { name: 'Central', teams: [['Chicago Bulls', 'CHI'], ['Cleveland Cavaliers', 'CLE'], ['Detroit Pistons', 'DET'], ['Indiana Pacers', 'IND'], ['Milwaukee Bucks', 'MIL']] },
      { name: 'Southeast', teams: [['Atlanta Hawks', 'ATL'], ['Charlotte Hornets', 'CHA'], ['Miami Heat', 'MIA'], ['Orlando Magic', 'ORL'], ['Washington Wizards', 'WAS']] }
    ] },
    { name: 'Western Conference', divisions: [
      { name: 'Northwest', teams: [['Denver Nuggets', 'DEN'], ['Minnesota Timberwolves', 'MIN'], ['Oklahoma City Thunder', 'OKC'], ['Portland Trail Blazers', 'POR'], ['Utah Jazz', 'UTA']] },
      { name: 'Pacific', teams: [['Golden State Warriors', 'GS'], ['LA Clippers', 'LAC'], ['Los Angeles Lakers', 'LAL'], ['Phoenix Suns', 'PHX'], ['Sacramento Kings', 'SAC']] },
      { name: 'Southwest', teams: [['Dallas Mavericks', 'DAL'], ['Houston Rockets', 'HOU'], ['Memphis Grizzlies', 'MEM'], ['New Orleans Pelicans', 'NO'], ['San Antonio Spurs', 'SA']] }
    ] }
  ],
  nfl: [
    { name: 'American Football Conference', divisions: [
      { name: 'AFC East', teams: [['Buffalo Bills', 'BUF'], ['Miami Dolphins', 'MIA'], ['New England Patriots', 'NE'], ['New York Jets', 'NYJ']] },
      { name: 'AFC North', teams: [['Baltimore Ravens', 'BAL'], ['Cincinnati Bengals', 'CIN'], ['Cleveland Browns', 'CLE'], ['Pittsburgh Steelers', 'PIT']] },
      { name: 'AFC South', teams: [['Houston Texans', 'HOU'], ['Indianapolis Colts', 'IND'], ['Jacksonville Jaguars', 'JAX'], ['Tennessee Titans', 'TEN']] },
      { name: 'AFC West', teams: [['Denver Broncos', 'DEN'], ['Kansas City Chiefs', 'KC'], ['Las Vegas Raiders', 'LV'], ['Los Angeles Chargers', 'LAC']] }
    ] },
    { name: 'National Football Conference', divisions: [
      { name: 'NFC East', teams: [['Dallas Cowboys', 'DAL'], ['New York Giants', 'NYG'], ['Philadelphia Eagles', 'PHI'], ['Washington Commanders', 'WAS']] },
      { name: 'NFC North', teams: [['Chicago Bears', 'CHI'], ['Detroit Lions', 'DET'], ['Green Bay Packers', 'GB'], ['Minnesota Vikings', 'MIN']] },
      { name: 'NFC South', teams: [['Atlanta Falcons', 'ATL'], ['Carolina Panthers', 'CAR'], ['New Orleans Saints', 'NO'], ['Tampa Bay Buccaneers', 'TB']] },
      { name: 'NFC West', teams: [['Arizona Cardinals', 'ARI'], ['Los Angeles Rams', 'LAR'], ['San Francisco 49ers', 'SF'], ['Seattle Seahawks', 'SEA']] }
    ] }
  ],
  nhl: [
    { name: 'Eastern Conference', divisions: [
      { name: 'Atlantic', teams: [['Boston Bruins', 'BOS'], ['Buffalo Sabres', 'BUF'], ['Detroit Red Wings', 'DET'], ['Florida Panthers', 'FLA'], ['Montreal Canadiens', 'MTL'], ['Ottawa Senators', 'OTT'], ['Tampa Bay Lightning', 'TB'], ['Toronto Maple Leafs', 'TOR']] },
      { name: 'Metropolitan', teams: [['Carolina Hurricanes', 'CAR'], ['Columbus Blue Jackets', 'CBJ'], ['New Jersey Devils', 'NJ'], ['New York Islanders', 'NYI'], ['New York Rangers', 'NYR'], ['Philadelphia Flyers', 'PHI'], ['Pittsburgh Penguins', 'PIT'], ['Washington Capitals', 'WSH']] }
    ] },
    { name: 'Western Conference', divisions: [
      { name: 'Central', teams: [['Chicago Blackhawks', 'CHI'], ['Colorado Avalanche', 'COL'], ['Dallas Stars', 'DAL'], ['Minnesota Wild', 'MIN'], ['Nashville Predators', 'NSH'], ['St. Louis Blues', 'STL'], ['Utah Mammoth', 'UTAH'], ['Winnipeg Jets', 'WPG']] },
      { name: 'Pacific', teams: [['Anaheim Ducks', 'ANA'], ['Calgary Flames', 'CGY'], ['Edmonton Oilers', 'EDM'], ['Los Angeles Kings', 'LA'], ['San Jose Sharks', 'SJ'], ['Seattle Kraken', 'SEA'], ['Vancouver Canucks', 'VAN'], ['Vegas Golden Knights', 'VGK']] }
    ] }
  ],
  mlb: [
    { name: 'American League', divisions: [
      { name: 'AL East', teams: [['Baltimore Orioles', 'BAL'], ['Boston Red Sox', 'BOS'], ['New York Yankees', 'NYY'], ['Tampa Bay Rays', 'TB'], ['Toronto Blue Jays', 'TOR']] },
      { name: 'AL Central', teams: [['Chicago White Sox', 'CHW'], ['Cleveland Guardians', 'CLE'], ['Detroit Tigers', 'DET'], ['Kansas City Royals', 'KC'], ['Minnesota Twins', 'MIN']] },
      { name: 'AL West', teams: [['Athletics', 'ATH'], ['Houston Astros', 'HOU'], ['Los Angeles Angels', 'LAA'], ['Seattle Mariners', 'SEA'], ['Texas Rangers', 'TEX']] }
    ] },
    { name: 'National League', divisions: [
      { name: 'NL East', teams: [['Atlanta Braves', 'ATL'], ['Miami Marlins', 'MIA'], ['New York Mets', 'NYM'], ['Philadelphia Phillies', 'PHI'], ['Washington Nationals', 'WSH']] },
      { name: 'NL Central', teams: [['Chicago Cubs', 'CHC'], ['Cincinnati Reds', 'CIN'], ['Milwaukee Brewers', 'MIL'], ['Pittsburgh Pirates', 'PIT'], ['St. Louis Cardinals', 'STL']] },
      { name: 'NL West', teams: [['Arizona Diamondbacks', 'ARI'], ['Colorado Rockies', 'COL'], ['Los Angeles Dodgers', 'LAD'], ['San Diego Padres', 'SD'], ['San Francisco Giants', 'SF']] }
    ] }
  ]
};

/* v136: stale-while-revalidate cache for previously viewed player and team
   logs. Each entry holds the last live entity lookup and game log so the
   Entity Hub can paint right away on the next visit while fresh logs and live
   odds load in the background. Bad or expired entries are ignored safely. */
var DK_LOG_CACHE = (function () {
  'use strict';
  var KEY = 'dk_log_cache_v1';
  var MAX_ENTRIES = 12;
  var MAX_AGE = 7 * 24 * 60 * 60 * 1000;
  var memory = null;

  function keyFor(kind, league, id) {
    var k = kind === 'team' ? 'team' : 'player';
    return k + ':' + String(league || '') + ':' + String(id || '');
  }
  function read() {
    if (memory) return memory;
    try {
      var raw = localStorage.getItem(KEY);
      var data = raw ? JSON.parse(raw) : {};
      memory = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch (e) { memory = {}; }
    return memory;
  }
  function write(map) {
    try { localStorage.setItem(KEY, JSON.stringify(map)); } catch (e) {}
  }
  function get(kind, league, id) {
    var map = read();
    var k = keyFor(kind, league, id);
    var hit = map[k];
    if (!hit || typeof hit !== 'object' || !hit.at) return null;
    if (Date.now() - Number(hit.at) > MAX_AGE) {
      delete map[k];
      write(map);
      return null;
    }
    if (!hit.log || typeof hit.log !== 'object') return null;
    return hit;
  }
  function set(kind, league, id, payload) {
    if (!payload || !payload.log) return;
    var map = read();
    map[keyFor(kind, league, id)] = {
      at: Date.now(),
      entity: payload.entity && typeof payload.entity === 'object' ? payload.entity : null,
      log: payload.log
    };
    var keys = Object.keys(map);
    if (keys.length > MAX_ENTRIES) {
      keys.sort(function (a, b) { return Number(map[a] && map[a].at || 0) - Number(map[b] && map[b].at || 0); });
      while (keys.length > MAX_ENTRIES) delete map[keys.shift()];
    }
    write(map);
  }
  return { get: get, set: set, keyFor: keyFor };
})();
