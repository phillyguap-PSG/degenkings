/* DEGENKINGS — static bits that are not live data.
   Everything score/odds/stat related now comes from /api (see live.js).
   These are the app's own books list, ticker copy and sample community content. */

var BOOKS = [
  { id: 'espn', short: 'ESPN', name: 'ESPN BET', color: '#ff3d9a', url: 'https://espnbet.com' },
  { id: 'dk', short: 'DK', name: 'DraftKings', color: '#22e1ff', url: 'https://sportsbook.draftkings.com' },
  { id: 'fd', short: 'FD', name: 'FanDuel', color: '#25e07d', url: 'https://www.fanduel.com/sportsbook' },
  { id: 'mgm', short: 'MGM', name: 'BetMGM', color: '#ffc53d', url: 'https://sports.betmgm.com' },
  { id: 'czr', short: 'CZR', name: 'Caesars', color: '#8b6bff', url: 'https://www.caesars.com/sportsbook' },
  { id: 'novig', short: 'NV', name: 'Novig', color: '#b06bff', url: 'https://novig.com' },
  { id: 'pin', short: 'PIN', name: 'Pinnacle', color: '#4da3ff', url: 'https://www.pinnacle.com' }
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
  { name: 'Boston ML', team: 'BOS', market: 'ml', type: 'Moneyline · ESPN BET', odds: '-158', stake: 150 },
  { name: 'Los Angeles ML', team: 'LAL', market: 'ml', type: 'Moneyline · DraftKings', odds: '+120', stake: 100 }
];
