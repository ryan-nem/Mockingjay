/**
 * NFL BETTING CHALLENGE — Apps Script
 * ------------------------------------------------------------
 * Tabs: Config, Games, History, Bankroll, Summary, Analytics,
 *       plus one Picks tab per player (named after them, e.g. "Ryan").
 * Data source: The Odds API (https://the-odds-api.com) — free tier
 *
 * PLAYERS: defined entirely in Config as PLAYER_1/PLAYER_1_EMAIL,
 * PLAYER_2/PLAYER_2_EMAIL, PLAYER_3/PLAYER_3_EMAIL, etc. To add a new
 * player later, use the "Add New Player" menu item — no code changes needed.
 *
 * SCHEDULE (assumes script project timezone = America/Denver — check
 * Project Settings → "Show appsscript.json" → timeZone):
 *   Daily  6:00 AM MT — dailyOddsRefresh (advances CURRENT_WEEK to match
 *                        today's date, then refreshes odds; the new NFL week
 *                        goes live every Tuesday morning)
 *   Daily  6:00 AM MT — dailyGrading (grades every finished game, so Thursday
 *                        games grade Friday morning; emails the owner if any
 *                        started game is still ungraded)
 *   Wed    6:00 AM MT — weeklyPicksReminder (email: get your picks in)
 *   Thu/Sat 10 AM MT  — weeklyPicksNudge (players with unused wagers)
 *   Every 15 min      — updateThisWeek (reveal picks at kickoff)
 *   Mon   11:30 PM MT — weeklyGradingAndEmail (grade + email results;
 *                        lists any still-ungraded bets in the email)
 *
 * ODDS LOCKING: the moment a player has both a Pick and a Wager entered for
 * a bet, the odds/line shown in that Pick cell are captured into hidden
 * "Locked" columns. Grading always uses the locked value if present, so
 * later odds movement (including from more frequent refreshes) never
 * changes what an already-placed bet is graded against. A pick's dropdown
 * options also stop refreshing once that cell has a value, so the visible
 * text always matches what was actually locked in.
 *
 * GAMES TAB (A:N): Week|Game_ID|Away_Team|Home_Team|Kickoff|ML_Away|ML_Home|
 *   Spread_Away|Spread_Away_Price|Spread_Home|Spread_Home_Price|Total|Over_Price|Under_Price
 * EACH PLAYER'S PICKS TAB (A:P): Week|Game_ID|Away_Team|Home_Team|Kickoff|
 *   ML_Pick|ML_Wager|Spread_Pick|Spread_Wager|OU_Pick|OU_Wager|
 *   ML_Locked_Odds|Spread_Locked_Line|Spread_Locked_Odds|OU_Locked_Line|OU_Locked_Odds
 *   Pick cell values look like "Cowboys (-150)" / "Cowboys +5.5 (-110)" / "Over 47.5 (-110)".
 * HISTORY TAB (A:L) — script-only, append-only: Week|Player|Game_ID|Matchup|
 *   Bet_Type|Selection|Line|Odds|Wager|Outcome|Net|Graded_Date
 *
 * SETUP:
 * 1. Extensions > Apps Script, paste this file in as Code.gs
 * 2. Run `setupSheets` once (or use the custom menu after reload)
 * 3. Fill in Config: API key, player names + emails, season year
 * 4. Run `createTriggers` once to schedule weekly automation
 * ------------------------------------------------------------
 */


const SHEETS = {
  CONFIG: 'Config',
  GAMES: 'Games',
  HISTORY: 'History',
  BANKROLL: 'Bankroll',
  SUMMARY: 'Summary',
  ANALYTICS: 'Analytics',
  THIS_WEEK: 'This Week'
};


const SPORT_KEY = 'americanfootball_nfl';
const TIME_ZONE = 'America/New_York'; // used only for kickoff-date / week-bucketing math
const SCHEDULE_TIME_ZONE = 'America/Denver'; // used to detect "is it Wednesday" for the daily trigger
const CURRENCY_FORMAT = '$#,##0.00';


const GAMES_HEADER = [
  'Week', 'Game_ID', 'Away_Team', 'Home_Team', 'Kickoff',
  'ML_Away', 'ML_Home',
  'Spread_Away', 'Spread_Away_Price', 'Spread_Home', 'Spread_Home_Price',
  'Total', 'Over_Price', 'Under_Price', 'Kickoff_TS'
];
const GAMES_COL = {
  WEEK: 1, GAME_ID: 2, AWAY_TEAM: 3, HOME_TEAM: 4, KICKOFF: 5,
  ML_AWAY: 6, ML_HOME: 7,
  SPREAD_AWAY: 8, SPREAD_AWAY_PRICE: 9, SPREAD_HOME: 10, SPREAD_HOME_PRICE: 11,
  TOTAL: 12, OVER_PRICE: 13, UNDER_PRICE: 14, KICKOFF_TS: 15
};


const PICKS_HEADER = [
  'Week', 'Game_ID', 'Away_Team', 'Home_Team', 'Kickoff',
  'ML_Pick', 'ML_Wager', 'Spread_Pick', 'Spread_Wager', 'OU_Pick', 'OU_Wager',
  'ML_Locked_Odds', 'Spread_Locked_Line', 'Spread_Locked_Odds', 'OU_Locked_Line', 'OU_Locked_Odds',
  'Kickoff_TS'
];
const PICKS_COL = {
  WEEK: 1, GAME_ID: 2, AWAY_TEAM: 3, HOME_TEAM: 4, KICKOFF: 5,
  ML_PICK: 6, ML_WAGER: 7, SPREAD_PICK: 8, SPREAD_WAGER: 9, OU_PICK: 10, OU_WAGER: 11,
  ML_LOCKED_ODDS: 12, SPREAD_LOCKED_LINE: 13, SPREAD_LOCKED_ODDS: 14, OU_LOCKED_LINE: 15, OU_LOCKED_ODDS: 16, KICKOFF_TS: 17
};
const PICK_COLS = { ML: PICKS_COL.ML_PICK, Spread: PICKS_COL.SPREAD_PICK, OU: PICKS_COL.OU_PICK };
const WAGER_COLS = { ML: PICKS_COL.ML_WAGER, Spread: PICKS_COL.SPREAD_WAGER, OU: PICKS_COL.OU_WAGER };
const LOCK_COLS = {
  ML: { odds: PICKS_COL.ML_LOCKED_ODDS, line: null },
  Spread: { odds: PICKS_COL.SPREAD_LOCKED_ODDS, line: PICKS_COL.SPREAD_LOCKED_LINE },
  OU: { odds: PICKS_COL.OU_LOCKED_ODDS, line: PICKS_COL.OU_LOCKED_LINE }
};


const HISTORY_HEADER = [
  'Week', 'Player', 'Game_ID', 'Matchup', 'Bet_Type', 'Selection',
  'Line', 'Odds', 'Wager', 'Outcome', 'Net', 'Graded_Date'
];


// ----------------------------------------------------------------
// MENU
// ----------------------------------------------------------------
function onOpen(e) {
  if (e && e.source) { SS_CACHE_ = e.source; rememberSpreadsheetId(); }
  SpreadsheetApp.getUi()
    .createMenu('NFL Challenge')
    .addItem('1. Set up sheets', 'setupSheets')
    .addItem('2. Fetch/refresh this week\'s games', 'fetchOdds')
    .addItem('Set current week from today\'s date', 'setCurrentWeekToToday')
    .addItem('Show current week only', 'applyWeekFilter')
    .addSeparator()
    .addItem('Add New Player', 'promptAddPlayer')
    .addItem('Lock Unlocked Picks (using current odds)', 'lockAllUnlockedPicks')
    .addItem('Refresh This Week tab', 'updateThisWeek')
    .addItem('Hide gridlines on all tabs', 'hideGridlinesEverywhere')
    .addItem('Show / hide player tabs', 'togglePlayerTabs')
    .addSeparator()
    .addItem('Show Player Links', 'showPlayerLinks')
    .addItem('Email Each Player Their Link', 'emailEveryoneTheirLink')
    .addItem('Regenerate a Player Link', 'regeneratePlayerLink')
    .addItem('Show Mockingjay App Links', 'showAppLinks')
    .addItem('Send Mockingjay app emails to players', 'sendSwitchoverEmails')
    .addItem('Reset a player avatar', 'resetPlayerAvatar')
    .addItem('Move Odds API key to Script Properties', 'moveApiKeyToProperties')
    .addItem('Set up chat + notifications', 'setupChatAndNotifications')
    .addItem('Test chat + notifications', 'testChatAndNotifications')
    .addSeparator()
    .addItem('Grade completed games', 'gradeBets')
    .addItem('Check for ungraded bets', 'showUngradedBets')
    .addItem('Recalculate Summary + Analytics', 'recalculateAll')
    .addSeparator()
    .addItem('Send Test Weekly Email (Player 1 only)', 'sendTestWeeklySummaryEmail')
    .addItem('Send Test Picks Reminder (Player 1 only)', 'sendTestPicksReminderEmail')
    .addItem('Send Test Nudge (Player 1 only)', 'sendTestNudgeEmail')
    .addSeparator()
    .addItem('Enable weekly automation', 'createTriggers')
    .addToUi();
}


// ----------------------------------------------------------------
// CONFIG / PLAYERS
// ----------------------------------------------------------------
function setupSheets() {
  const ss = getSS();
  rememberSpreadsheetId();


  ensureSheet(ss, SHEETS.CONFIG, [
    ['Setting', 'Value'],
    ['ODDS_API_KEY', ''],
    ['SEASON_YEAR', new Date().getFullYear()],
    ['CURRENT_WEEK', 1],
    ['PICKS_PER_PLAYER', 3],
    ['STARTING_BANKROLL', 10000],
    ['PLAYER_1', 'Player One'],
    ['PLAYER_1_EMAIL', ''],
    ['PLAYER_2', 'Player Two'],
    ['PLAYER_2_EMAIL', ''],
    ['SEASON_START_DATE', '2026-09-08']
  ]);


  ensureBaselineConfig();


  ensureSheet(ss, SHEETS.GAMES, [GAMES_HEADER]);


  const historySheet = ensureSheet(ss, SHEETS.HISTORY, [HISTORY_HEADER]);
  historySheet.getRange(2, 9, 500, 1).setNumberFormat(CURRENCY_FORMAT); // Wager
  historySheet.getRange(2, 11, 500, 1).setNumberFormat(CURRENCY_FORMAT); // Net
  reapplyHistoryFilter();


  ensureSheet(ss, SHEETS.BANKROLL, [[
    'Player', 'Week', 'Starting_Bankroll', 'Net_This_Week', 'Ending_Bankroll'
  ]]);


  ensureSheet(ss, SHEETS.SUMMARY, [[
    'Player', 'Current_Bankroll', 'Wins', 'Losses', 'Pushes', 'Win_Pct', 'Total_Wagered', 'Net_Profit'
  ]]);


  ensureSheetExists(ss, SHEETS.ANALYTICS); // built entirely by updateAnalytics()
  ensureSheetExists(ss, SHEETS.THIS_WEEK);  // built entirely by updateThisWeek()


  syncPlayerTabs();


  safeAlert(
    'Sheets created. Fill in the Config tab (API key, player names + emails), then use ' +
    '"Fetch/refresh this week\'s games". IMPORTANT: for the schedule to fire at the right ' +
    'time, set this project\'s timezone to America/Denver under Project Settings.'
  );
}


/** Adds baseline Config rows this project currently expects. Safe to call repeatedly. */
function ensureBaselineConfig() {
  ensureConfigDefault('ODDS_API_KEY', '');
  ensureConfigDefault('SEASON_YEAR', new Date().getFullYear());
  ensureConfigDefault('CURRENT_WEEK', 1);
  ensureConfigDefault('PICKS_PER_PLAYER', 3);
  ensureConfigDefault('STARTING_BANKROLL', 10000);
  ensureConfigDefault('SEASON_START_DATE', '2026-09-08');
  ensureConfigDefault('PLAYER_1', 'Player One');
  ensureConfigDefault('PLAYER_1_EMAIL', '');
  ensureConfigDefault('PLAYER_2', 'Player Two');
  ensureConfigDefault('PLAYER_2_EMAIL', '');
  ensureConfigDefault('PLAYER_3', 'Dan');
  ensureConfigDefault('PLAYER_3_EMAIL', '');
  ensureConfigDefault('HIDE_PLAYER_TABS', 'TRUE'); // TRUE = player tabs stay hidden (script still uses them)
  ensureConfigDefault('WEB_APP_URL', '');          // paste the deployed web app URL here
  ensureConfigDefault('LOCK_AT_KICKOFF', 'TRUE');  // each game locks at its own kickoff
  ensureConfigDefault('TEST_MODE', 'FALSE');       // TRUE = every email goes to Player 1 only; automation can't be enabled
}


function ensureSheet(ss, name, headerRows) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, headerRows.length, headerRows[0].length).setValues(headerRows);
    sheet.getRange(1, 1, 1, headerRows[0].length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}


function ensureSheetExists(ss, name) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  return sheet;
}


function getConfig() {
  const sheet = getSS().getSheetByName(SHEETS.CONFIG);
  const data = sheet.getDataRange().getValues();
  const config = {};
  for (let i = 1; i < data.length; i++) config[data[i][0]] = data[i][1];
  return config;
}


/** Adds a Config row only if that key doesn't already exist (safe to call repeatedly). */
function ensureConfigDefault(key, defaultValue) {
  const sheet = getSS().getSheetByName(SHEETS.CONFIG);
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] === key) return;
  }
  sheet.appendRow([key, defaultValue]);
}


/** Returns every player currently defined in Config, in PLAYER_1, PLAYER_2, ...
 *  order. Their Picks tab is named exactly after them (player.sheetName). */
function getPlayers() {
  const config = getConfig();
  const players = [];
  let i = 1;
  while (config['PLAYER_' + i]) {
    players.push({
      name: config['PLAYER_' + i],
      email: config['PLAYER_' + i + '_EMAIL'] || '',
      sheetName: config['PLAYER_' + i],
      index: i
    });
    i++;
  }
  return players;
}


/** One-time migration (renames legacy "P1 Picks"/"P2 Picks" tabs), creates any
 *  missing player tabs, and upgrades existing tabs' header row if new columns
 *  (like the locked-odds columns) were added since they were created. */
function syncPlayerTabs() {
  const ss = getSS();
  const config = getConfig();


  [{ legacyName: 'P1 Picks', key: 'PLAYER_1' }, { legacyName: 'P2 Picks', key: 'PLAYER_2' }].forEach(function (l) {
    const legacySheet = ss.getSheetByName(l.legacyName);
    const targetName = config[l.key];
    if (legacySheet && targetName && !ss.getSheetByName(targetName)) {
      legacySheet.setName(targetName);
    }
  });


  const gamesSheetForHeader = ss.getSheetByName(SHEETS.GAMES);
  if (gamesSheetForHeader && gamesSheetForHeader.getLastColumn() < GAMES_HEADER.length) {
    const startCol = gamesSheetForHeader.getLastColumn() + 1;
    const missingGames = GAMES_HEADER.slice(startCol - 1);
    gamesSheetForHeader.getRange(1, startCol, 1, missingGames.length).setValues([missingGames]).setFontWeight('bold');
  }


  getPlayers().forEach(function (p) {
    let sheet = ss.getSheetByName(p.sheetName);
    if (!sheet) {
      sheet = ss.insertSheet(p.sheetName);
      sheet.getRange(1, 1, 1, PICKS_HEADER.length).setValues([PICKS_HEADER]);
      sheet.getRange(1, 1, 1, PICKS_HEADER.length).setFontWeight('bold');
      sheet.setFrozenRows(1);
      sheet.setFrozenColumns(5);
      applyPicksCurrencyFormat(sheet);
    } else {
      const currentLastCol = sheet.getLastColumn();
      if (currentLastCol < PICKS_HEADER.length) {
        const missing = PICKS_HEADER.slice(currentLastCol);
        sheet.getRange(1, currentLastCol + 1, 1, missing.length).setValues([missing]);
        sheet.getRange(1, currentLastCol + 1, 1, missing.length).setFontWeight('bold');
      }
    }
  });


  hideInternalColumns();
  applyHistoryColors();
  applyPlayerTabVisibility();
  hideGridlinesEverywhere();
  updateThisWeek();
}


/** Menu-driven flow to add a new player: prompts for name + email, adds the
 *  Config rows, creates their tab, and refreshes Summary/Analytics. */
function promptAddPlayer() {
  const ui = SpreadsheetApp.getUi();
  const nameResp = ui.prompt('Add New Player', 'Enter the new player\'s name (this becomes their tab name):', ui.ButtonSet.OK_CANCEL);
  if (nameResp.getSelectedButton() !== ui.Button.OK) return;
  const name = nameResp.getResponseText().trim();
  if (!name) return;


  const emailResp = ui.prompt('Add New Player', 'Enter ' + name + '\'s email address:', ui.ButtonSet.OK_CANCEL);
  if (emailResp.getSelectedButton() !== ui.Button.OK) return;
  const email = emailResp.getResponseText().trim();


  addPlayerSlot(name, email);
  ensurePlayerTokens();
  syncPlayerTabs();
  recalculateAll();
  safeAlert('Added ' + name + '. Run "Fetch/refresh this week\'s games" to populate their Picks tab with the current week\'s games.');
}


/** Appends the next PLAYER_N / PLAYER_N_EMAIL rows to Config. */
function addPlayerSlot(name, email) {
  const sheet = getSS().getSheetByName(SHEETS.CONFIG);
  const data = sheet.getDataRange().getValues();
  let maxIndex = 0;
  for (let i = 1; i < data.length; i++) {
    const m = String(data[i][0]).match(/^PLAYER_(\d+)$/);
    if (m) maxIndex = Math.max(maxIndex, Number(m[1]));
  }
  const nextIndex = maxIndex + 1;
  sheet.appendRow(['PLAYER_' + nextIndex, name]);
  sheet.appendRow(['PLAYER_' + nextIndex + '_EMAIL', email]);
  return nextIndex;
}


function round2(x) {
  return Math.round((Number(x) + Number.EPSILON) * 100) / 100;
}


/** Shows a popup when called from the spreadsheet's own menu; falls back to a
 *  toast (or just a log entry) when run directly from the Apps Script editor
 *  or from a trigger, where getUi() isn't available. */
function safeAlert(message) {
  try {
    SpreadsheetApp.getUi().alert(message);
  } catch (e) {
    try {
      getSS().toast(message, 'Notice', 10);
    } catch (e2) {
      Logger.log(message);
    }
  }
}


// ----------------------------------------------------------------
// UPSERT HELPER (used by Games + every player's Picks tab)
// ----------------------------------------------------------------
function upsertRow(sheet, values, gameIdColIndex, existingRowWriteLen) {
  const data = sheet.getDataRange().getValues();
  const gameId = values[gameIdColIndex - 1];
  for (let r = 1; r < data.length; r++) {
    if (String(data[r][gameIdColIndex - 1]) === String(gameId)) {
      // existingRowWriteLen lets callers refresh only the leading columns
      // (e.g. teams/kickoff) so blank odds never overwrite odds already there.
      const len = existingRowWriteLen || values.length;
      sheet.getRange(r + 1, 1, 1, len).setValues([values.slice(0, len)]);
      return { row: r + 1, isNew: false };
    }
  }
  const newRow = sheet.getLastRow() + 1;
  sheet.getRange(newRow, 1, 1, values.length).setValues([values]);
  return { row: newRow, isNew: true };
}


/** Builds "smart" dropdown options (team name + live odds) for a game, and
 *  applies them ONLY to Pick cells that are still blank — once a cell has a
 *  value, its list is left alone so the visible text never drifts away from
 *  whatever was actually locked in. */
function applyPickValidation(sheet, row, game) {
  if (game.mlAway !== '' && game.mlHome !== '') {
    const mlOptions = [
      game.awayTeam + ' (' + formatOdds(game.mlAway) + ')',
      game.homeTeam + ' (' + formatOdds(game.mlHome) + ')'
    ];
    setValidationIfEmpty(sheet, row, PICKS_COL.ML_PICK, mlOptions);
  }
  if (game.spreadAway !== '' && game.spreadHome !== '') {
    const spreadOptions = [
      game.awayTeam + ' ' + formatSpread(game.spreadAway) + ' (' + formatOdds(game.spreadAwayPrice) + ')',
      game.homeTeam + ' ' + formatSpread(game.spreadHome) + ' (' + formatOdds(game.spreadHomePrice) + ')'
    ];
    setValidationIfEmpty(sheet, row, PICKS_COL.SPREAD_PICK, spreadOptions);
  }
  if (game.total !== '') {
    const ouOptions = [
      'Over ' + game.total + ' (' + formatOdds(game.overPrice) + ')',
      'Under ' + game.total + ' (' + formatOdds(game.underPrice) + ')'
    ];
    setValidationIfEmpty(sheet, row, PICKS_COL.OU_PICK, ouOptions);
  }
}


function setValidationIfEmpty(sheet, row, col, options) {
  const cell = sheet.getRange(row, col);
  if (cell.getValue() !== '') return; // already picked — never disturb it
  const rule = SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build();
  cell.setDataValidation(rule);
}


function formatOdds(x) {
  const n = Number(x);
  return (n > 0 ? '+' : '') + n;
}
function formatSpread(x) {
  const n = Number(x);
  return (n > 0 ? '+' : '') + n;
}


/** Given a pick cell's descriptive text (e.g. "Cowboys +5.5 (-110)"), figures
 *  out which side was picked: 'Away'/'Home' for ML & Spread, 'Over'/'Under' for O/U. */
function resolvePickSide(pickText, game, betType) {
  if (!pickText) return null;
  const text = String(pickText);
  if (betType === 'OU') {
    if (text.indexOf('Over') === 0) return 'Over';
    if (text.indexOf('Under') === 0) return 'Under';
    return null;
  }
  if (text.indexOf(game.awayTeam) === 0) return 'Away';
  if (text.indexOf(game.homeTeam) === 0) return 'Home';
  return null;
}


/** Parses the odds (and, for Spread/O-U, the line) directly out of a pick
 *  cell's descriptive text, e.g. "Cowboys +5.5 (-110)" → {line: 5.5, odds: -110}. */
function parsePickText(pickText, betType) {
  const text = String(pickText);
  const oddsMatch = text.match(/\(([+-]?\d+)\)\s*$/);
  const odds = oddsMatch ? Number(oddsMatch[1]) : null;
  let line = null;
  if (betType !== 'ML') {
    const lineMatch = text.match(/([+-]?\d+(?:\.\d+)?)\s*\(/);
    line = lineMatch ? Number(lineMatch[1]) : null;
  }
  return { odds: odds, line: line };
}


function applyPicksCurrencyFormat(sheet) {
  sheet.getRange(2, PICKS_COL.ML_WAGER, 500, 1).setNumberFormat(CURRENCY_FORMAT);
  sheet.getRange(2, PICKS_COL.SPREAD_WAGER, 500, 1).setNumberFormat(CURRENCY_FORMAT);
  sheet.getRange(2, PICKS_COL.OU_WAGER, 500, 1).setNumberFormat(CURRENCY_FORMAT);
}


// ----------------------------------------------------------------
// FETCH / REFRESH GAMES (upserts by Game_ID — never wipes existing picks)
// ----------------------------------------------------------------
function fetchOdds() {
  rememberSpreadsheetId();
  ensureBaselineConfig();
  syncPlayerTabs();


  const config = getConfig();
  const apiKey = getOddsApiKey_();
  if (!apiKey) throw new Error('Odds API key not found. Run "Move Odds API key to Script Properties" or add ODDS_API_KEY in Config.');
  const seasonStart = config.SEASON_START_DATE;


  const url = 'https://api.the-odds-api.com/v4/sports/' + SPORT_KEY + '/odds/' +
    '?apiKey=' + apiKey + '&regions=us&markets=h2h,spreads,totals&oddsFormat=american&dateFormat=iso';


  const resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) throw new Error('Odds API error: ' + resp.getContentText());
  const oddsGames = JSON.parse(resp.getContentText());


  // The schedule comes from /events (free, no quota cost), which lists every
  // upcoming game even before sportsbooks post lines. /odds only returns games
  // that already have lines, so on its own it can miss early-week games (like
  // a Thursday night game on Tuesday morning). Lines from /odds are attached
  // wherever they exist.
  let scheduled = [];
  try {
    const evResp = UrlFetchApp.fetch(
      'https://api.the-odds-api.com/v4/sports/' + SPORT_KEY + '/events?apiKey=' + apiKey + '&dateFormat=iso',
      { muteHttpExceptions: true }
    );
    if (evResp.getResponseCode() === 200) scheduled = JSON.parse(evResp.getContentText());
    else Logger.log('Events call failed: ' + evResp.getContentText());
  } catch (err) {
    Logger.log('Events call error: ' + err);
  }


  const mergedById = {};
  scheduled.forEach(function (ev) { mergedById[ev.id] = ev; });
  oddsGames.forEach(function (g) { mergedById[g.id] = g; }); // odds version wins when present
  const games = Object.keys(mergedById)
    .map(function (id) { return mergedById[id]; })
    .sort(function (a, b) { return new Date(a.commence_time) - new Date(b.commence_time); });


  const ss = getSS();
  const gamesSheet = ss.getSheetByName(SHEETS.GAMES);
  const players = getPlayers();


  let added = 0, updated = 0, noLines = 0;
  const tsById = {};
  const validationById = {};


  games.forEach(function (game) {
    const week = getNflWeek(game.commence_time, seasonStart);
    const bookmaker = game.bookmakers && game.bookmakers[0];
    let mlAway = '', mlHome = '';
    let spreadAway = '', spreadAwayPrice = '', spreadHome = '', spreadHomePrice = '';
    let total = '', overPrice = '', underPrice = '';


    if (bookmaker) {
      bookmaker.markets.forEach(function (market) {
        if (market.key === 'h2h') {
          market.outcomes.forEach(function (o) {
            if (o.name === game.away_team) mlAway = o.price;
            if (o.name === game.home_team) mlHome = o.price;
          });
        }
        if (market.key === 'spreads') {
          market.outcomes.forEach(function (o) {
            if (o.name === game.away_team) { spreadAway = o.point; spreadAwayPrice = o.price; }
            if (o.name === game.home_team) { spreadHome = o.point; spreadHomePrice = o.price; }
          });
        }
        if (market.key === 'totals') {
          market.outcomes.forEach(function (o) {
            if (o.name === 'Over') { total = o.point; overPrice = o.price; }
            if (o.name === 'Under') { underPrice = o.price; }
          });
        }
      });
    }


    const kickoff = formatKickoff(game.commence_time);


    const gamesInfo = [
      week, game.id, game.away_team, game.home_team, kickoff,
      mlAway, mlHome, spreadAway, spreadAwayPrice, spreadHome, spreadHomePrice,
      total, overPrice, underPrice
    ];
    const hasLines = (mlAway !== '' || spreadAway !== '' || total !== '');
    if (!hasLines) noLines++;
    // No lines yet: on existing rows refresh only teams/kickoff (first 5 cols),
    // so odds already on the sheet are never blanked out.
    const res = upsertRow(gamesSheet, gamesInfo, GAMES_COL.GAME_ID, hasLines ? null : 5);
    if (res.isNew) added++; else updated++;


    const picksInfo = [week, game.id, game.away_team, game.home_team, kickoff];
    tsById[game.id] = new Date(game.commence_time);
    validationById[game.id] = {
      awayTeam: game.away_team, homeTeam: game.home_team,
      mlAway: mlAway, mlHome: mlHome,
      spreadAway: spreadAway, spreadAwayPrice: spreadAwayPrice,
      spreadHome: spreadHome, spreadHomePrice: spreadHomePrice,
      total: total, overPrice: overPrice, underPrice: underPrice
    };


    players.forEach(function (p) {
      const sheet = ss.getSheetByName(p.sheetName);
      if (!sheet) return;
      upsertRow(sheet, picksInfo, PICKS_COL.GAME_ID);
    });
  });


  // Put every tab in kickoff order (earliest game first), then add the pick
  // dropdowns. Dropdowns are applied AFTER sorting so they always land on the
  // right row regardless of how rows moved.
  stampAndSortByKickoff(gamesSheet, GAMES_COL.GAME_ID, GAMES_COL.KICKOFF_TS, tsById);
  players.forEach(function (p) {
    const sheet = ss.getSheetByName(p.sheetName);
    if (!sheet) return;
    stampAndSortByKickoff(sheet, PICKS_COL.GAME_ID, PICKS_COL.KICKOFF_TS, tsById);
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return;
    const ids = sheet.getRange(2, PICKS_COL.GAME_ID, lastRow - 1, 1).getValues();
    ids.forEach(function (idRow, i) {
      const g = validationById[idRow[0]];
      if (g) applyPickValidation(sheet, i + 2, g);
    });
  });


  applyWeekFilter();
  hideInternalColumns();
  clearGamesCache_();


  getSS().toast(
    added + ' games added, ' + updated + ' updated across all weeks (' + noLines +
    ' with no lines posted yet). Showing Week ' + getConfig().CURRENT_WEEK + ' only.'
  );
}


/** Writes each game's real kickoff timestamp into the hidden Kickoff_TS column
 *  (keeping any timestamp already stored for games the API no longer returns),
 *  then sorts the whole tab earliest-kickoff-first. Rows without a timestamp
 *  (old, already-played games) sort to the bottom. */
function stampAndSortByKickoff(sheet, gameIdCol, tsCol, tsById) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  sheet.showRows(2, lastRow - 1); // sort every row; the week filter re-hides afterwards
  const ids = sheet.getRange(2, gameIdCol, lastRow - 1, 1).getValues();
  const existing = sheet.getRange(2, tsCol, lastRow - 1, 1).getValues();
  const stamped = ids.map(function (r, i) {
    return [tsById[r[0]] || existing[i][0]];
  });
  sheet.getRange(2, tsCol, lastRow - 1, 1).setValues(stamped);
  const lastCol = Math.max(sheet.getLastColumn(), tsCol);
  sheet.getRange(2, 1, lastRow - 1, lastCol).sort({ column: tsCol, ascending: true });
}


/** Week, Game_ID and the locked-odds columns are kept in the data (needed for
 *  filtering and grading) but hidden from view. */
function hideInternalColumns() {
  const ss = getSS();
  // Week (col 1) + Game_ID (col 2) are hidden to save room on phone screens.
  // They stay in the data — the week filter and grading read them directly.
  ss.getSheetByName(SHEETS.GAMES).hideColumns(GAMES_COL.WEEK, 2);
  ss.getSheetByName(SHEETS.GAMES).hideColumns(GAMES_COL.KICKOFF_TS);
  getPlayers().forEach(function (p) {
    const sheet = ss.getSheetByName(p.sheetName);
    if (!sheet) return;
    sheet.hideColumns(PICKS_COL.WEEK, 2);
    sheet.hideColumns(PICKS_COL.ML_LOCKED_ODDS, 6); // cols 12-17 (locked odds + kickoff timestamp)
  });
}


/** Computes the NFL week number for a game from its kickoff date, using
 *  Eastern-time calendar days so late-night ET games (which are already the
 *  next UTC day) don't get bucketed into the wrong week. Accepts seasonStart
 *  as either a Date object (Sheets auto-converts date-like strings) or a
 *  plain 'YYYY-MM-DD' string. */
function getNflWeek(commenceTimeIso, seasonStart) {
  const gameDay = easternDayIndex(new Date(commenceTimeIso));
  // A real date from the sheet is read as its Eastern calendar day. Text like
  // '2026-09-08' is read as that exact calendar day, never shifted by time zones
  // (shifting it would push Monday night games into the next week).
  let startDay;
  if (seasonStart instanceof Date) {
    startDay = easternDayIndex(seasonStart);
  } else {
    const m = String(seasonStart).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (!m) throw new Error('SEASON_START_DATE must look like 2026-09-08.');
    startDay = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000;
  }
  const week = Math.floor((gameDay - startDay) / 7) + 1;
  return week < 1 ? 1 : week;
}


/** Returns a timezone-agnostic day index (days since epoch) for a date's Eastern calendar day. */
function easternDayIndex(date) {
  const s = Utilities.formatDate(date, TIME_ZONE, 'yyyy-MM-dd');
  const parts = s.split('-');
  return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) / 86400000;
}


/** Human-readable Eastern-time kickoff date (no time-of-day), e.g. "Mon, Sep 14". */
function formatKickoff(commenceTimeIso) {
  return Utilities.formatDate(new Date(commenceTimeIso), TIME_ZONE, "EEE, MMM d");
}


/** Sets Config!CURRENT_WEEK based on today's date and re-applies the filter. */
function setCurrentWeekToToday() {
  ensureConfigDefault('SEASON_START_DATE', '2026-09-08');
  const seasonStart = getConfig().SEASON_START_DATE;
  const week = getNflWeek(new Date().toISOString(), seasonStart);


  const sheet = getSS().getSheetByName(SHEETS.CONFIG);
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] === 'CURRENT_WEEK') {
      sheet.getRange(i + 1, 2).setValue(week);
      break;
    }
  }


  applyWeekFilter();
  getSS().toast('Current week set to ' + week);
}


// ----------------------------------------------------------------
// SHOW CURRENT WEEK ONLY
// ----------------------------------------------------------------
function applyWeekFilter() {
  const ss = getSS();
  const config = getConfig();
  const week = config.CURRENT_WEEK;
  const sheetNames = [SHEETS.GAMES].concat(getPlayers().map(function (p) { return p.sheetName; }));


  sheetNames.forEach(function (name) {
    const sheet = ss.getSheetByName(name);
    if (!sheet) return;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return;


    sheet.showRows(2, lastRow - 1);


    const weekValues = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < weekValues.length; i++) {
      if (String(weekValues[i][0]) !== String(week)) {
        sheet.hideRows(i + 2);
      }
    }
  });
}


// ----------------------------------------------------------------
// GRADE BETS — reads Games + every player's Picks tab, appends to History
// ----------------------------------------------------------------
function gradeBets() {
  ensureBaselineConfig();
  const config = getConfig();
  const apiKey = getOddsApiKey_();
  if (!apiKey) throw new Error('Odds API key not found.');
  const url = 'https://api.the-odds-api.com/v4/sports/' + SPORT_KEY + '/scores/' +
    '?apiKey=' + apiKey + '&daysFrom=3';


  const resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) throw new Error('Odds API error: ' + resp.getContentText());
  const results = JSON.parse(resp.getContentText());
  const resultsById = {};
  results.forEach(function (g) { resultsById[g.id] = g; });


  const ss = getSS();
  const gamesData = ss.getSheetByName(SHEETS.GAMES).getDataRange().getValues();
  const gamesById = {};
  for (let r = 1; r < gamesData.length; r++) {
    const row = gamesData[r];
    gamesById[row[GAMES_COL.GAME_ID - 1]] = {
      awayTeam: row[GAMES_COL.AWAY_TEAM - 1],
      homeTeam: row[GAMES_COL.HOME_TEAM - 1],
      mlAway: Number(row[GAMES_COL.ML_AWAY - 1]),
      mlHome: Number(row[GAMES_COL.ML_HOME - 1]),
      spreadAway: Number(row[GAMES_COL.SPREAD_AWAY - 1]),
      spreadAwayPrice: Number(row[GAMES_COL.SPREAD_AWAY_PRICE - 1]),
      spreadHome: Number(row[GAMES_COL.SPREAD_HOME - 1]),
      spreadHomePrice: Number(row[GAMES_COL.SPREAD_HOME_PRICE - 1]),
      total: Number(row[GAMES_COL.TOTAL - 1]),
      overPrice: Number(row[GAMES_COL.OVER_PRICE - 1]),
      underPrice: Number(row[GAMES_COL.UNDER_PRICE - 1])
    };
  }


  const historySheet = ss.getSheetByName(SHEETS.HISTORY);
  const historyData = historySheet.getDataRange().getValues();
  const existingKeys = new Set();
  for (let r = 1; r < historyData.length; r++) {
    const row = historyData[r];
    existingKeys.add(row[0] + '|' + row[1] + '|' + row[2] + '|' + row[4]);
  }


  const players = getPlayers();
  const newRows = [];


  const betTypes = [
    { type: 'ML', pickCol: PICKS_COL.ML_PICK, wagerCol: PICKS_COL.ML_WAGER, lockedOddsCol: PICKS_COL.ML_LOCKED_ODDS, lockedLineCol: null },
    { type: 'Spread', pickCol: PICKS_COL.SPREAD_PICK, wagerCol: PICKS_COL.SPREAD_WAGER, lockedOddsCol: PICKS_COL.SPREAD_LOCKED_ODDS, lockedLineCol: PICKS_COL.SPREAD_LOCKED_LINE },
    { type: 'OU', pickCol: PICKS_COL.OU_PICK, wagerCol: PICKS_COL.OU_WAGER, lockedOddsCol: PICKS_COL.OU_LOCKED_ODDS, lockedLineCol: PICKS_COL.OU_LOCKED_LINE }
  ];


  players.forEach(function (p) {
    const sheet = ss.getSheetByName(p.sheetName);
    if (!sheet) return;
    const data = sheet.getDataRange().getValues();


    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      const week = row[PICKS_COL.WEEK - 1];
      const gameId = row[PICKS_COL.GAME_ID - 1];
      const away = row[PICKS_COL.AWAY_TEAM - 1];
      const home = row[PICKS_COL.HOME_TEAM - 1];


      const game = gamesById[gameId];
      const result = resultsById[gameId];
      if (!game || !result || !result.completed || !result.scores) continue;


      const awayScoreObj = result.scores.find(function (s) { return s.name === away; });
      const homeScoreObj = result.scores.find(function (s) { return s.name === home; });
      if (!awayScoreObj || !homeScoreObj) continue;
      const awayScore = Number(awayScoreObj.score);
      const homeScore = Number(homeScoreObj.score);


      betTypes.forEach(function (bt) {
        const pickText = row[bt.pickCol - 1];
        const wager = Number(row[bt.wagerCol - 1]);
        if (!pickText || !wager || wager <= 0) return;


        const key = week + '|' + p.name + '|' + gameId + '|' + bt.type;
        if (existingKeys.has(key)) return;


        const storedOdds = row[bt.lockedOddsCol - 1];
        const storedLine = bt.lockedLineCol ? row[bt.lockedLineCol - 1] : '';
        const resolved = resolveGradingValues(pickText, storedOdds, storedLine, game, bt.type);
        if (!resolved) return;


        const outcome = determineOutcome(bt.type, resolved.pick, resolved.line, homeScore, awayScore);
        const net = calculatePayout(wager, resolved.odds, outcome);


        newRows.push([
          week, p.name, gameId, away + ' @ ' + home, bt.type, pickText,
          resolved.line, resolved.odds, round2(wager), outcome, net, new Date()
        ]);
        existingKeys.add(key);
      });
    }
  });


  if (newRows.length > 0) {
    historySheet.getRange(historySheet.getLastRow() + 1, 1, newRows.length, HISTORY_HEADER.length).setValues(newRows);
  }


  if (historySheet.getLastRow() > 1) {
    historySheet.getRange(2, 9, historySheet.getLastRow() - 1, 1).setNumberFormat(CURRENCY_FORMAT);
    historySheet.getRange(2, 11, historySheet.getLastRow() - 1, 1).setNumberFormat(CURRENCY_FORMAT);
  }
  reapplyHistoryFilter();
  clearStandingsCache_();


  recalculateAll();
  try { afterGrading_(newRows); } catch (e) { Logger.log('Chat/push after grading: ' + e.message); }
  getSS().toast('Graded ' + newRows.length + ' new bets.');
}


/** Resolves what a pick should be graded against, in priority order:
 *  1) the locked odds/line stored on the row (normal case)
 *  2) parsed directly out of the pick's descriptive text (fallback)
 *  3) live current odds from the Games tab (last resort, legacy picks) */
function resolveGradingValues(pickText, storedOdds, storedLine, game, betType) {
  const pick = resolvePickSide(pickText, game, betType);
  if (!pick) return null;


  if (storedOdds !== '' && storedOdds !== null && storedOdds !== undefined) {
    return { pick: pick, odds: Number(storedOdds), line: (betType !== 'ML') ? Number(storedLine) : '' };
  }


  const parsed = parsePickText(pickText, betType);
  if (parsed.odds !== null) {
    return { pick: pick, odds: parsed.odds, line: (betType !== 'ML') ? parsed.line : '' };
  }


  return {
    pick: pick,
    odds: getOddsForPick(game, betType, pick),
    line: (betType !== 'ML') ? getLineForPick(game, betType, pick) : ''
  };
}


function getOddsForPick(game, betType, pick) {
  if (betType === 'ML') return pick === 'Away' ? game.mlAway : game.mlHome;
  if (betType === 'Spread') return pick === 'Away' ? game.spreadAwayPrice : game.spreadHomePrice;
  if (betType === 'OU') return pick === 'Over' ? game.overPrice : game.underPrice;
}


function getLineForPick(game, betType, pick) {
  if (betType === 'Spread') return pick === 'Away' ? game.spreadAway : game.spreadHome;
  if (betType === 'OU') return game.total;
  return '';
}


/** line: for Spread, the number relevant to whichever side was picked
 *  (already resolved by the caller); for O/U, the total. */
function determineOutcome(betType, pick, line, homeScore, awayScore) {
  if (betType === 'ML') {
    if (homeScore === awayScore) return 'Push';
    const winner = homeScore > awayScore ? 'Home' : 'Away';
    return (pick === winner) ? 'Win' : 'Loss';
  }
  if (betType === 'Spread') {
    const myScore = (pick === 'Away') ? awayScore : homeScore;
    const oppScore = (pick === 'Away') ? homeScore : awayScore;
    const adjusted = myScore + Number(line);
    if (adjusted === oppScore) return 'Push';
    return adjusted > oppScore ? 'Win' : 'Loss';
  }
  if (betType === 'OU') {
    const actualTotal = homeScore + awayScore;
    if (actualTotal === Number(line)) return 'Push';
    if (pick === 'Over') return actualTotal > Number(line) ? 'Win' : 'Loss';
    return actualTotal < Number(line) ? 'Win' : 'Loss';
  }
}


/** American-odds payout. Returns NET profit/loss (not including returned stake), rounded to cents. */
function calculatePayout(wager, americanOdds, outcome) {
  if (outcome === 'Push') return 0;
  if (outcome === 'Loss') return round2(-wager);
  let profit;
  if (americanOdds > 0) profit = wager * (americanOdds / 100);
  else profit = wager * (100 / Math.abs(americanOdds));
  return round2(profit);
}


// ----------------------------------------------------------------
// ODDS LOCKING (fires from onEdit as picks are entered) + manual backfill
// ----------------------------------------------------------------
function betTypeForColumn(col) {
  if (col === PICKS_COL.ML_PICK || col === PICKS_COL.ML_WAGER) return 'ML';
  if (col === PICKS_COL.SPREAD_PICK || col === PICKS_COL.SPREAD_WAGER) return 'Spread';
  if (col === PICKS_COL.OU_PICK || col === PICKS_COL.OU_WAGER) return 'OU';
  return null;
}


/** Locks the odds/line the FIRST time a bet becomes complete (Pick + Wager
 *  both present). Never re-locks automatically afterward — to change a pick,
 *  clear the wager first (which also clears the lock), then re-enter both. */
function handlePickLock(sheet, row, betType) {
  const pickCol = PICK_COLS[betType];
  const wagerCol = WAGER_COLS[betType];
  const pickText = sheet.getRange(row, pickCol).getValue();
  const wager = sheet.getRange(row, wagerCol).getValue();
  const lockCols = LOCK_COLS[betType];


  if (!pickText || !wager || Number(wager) <= 0) {
    if (lockCols.line) sheet.getRange(row, lockCols.line).setValue('');
    sheet.getRange(row, lockCols.odds).setValue('');
    return;
  }


  const existingLockOdds = sheet.getRange(row, lockCols.odds).getValue();
  if (existingLockOdds !== '' && existingLockOdds !== null) return; // already locked


  const parsed = parsePickText(pickText, betType);
  if (parsed.odds === null) return; // shouldn't happen with a valid dropdown selection


  sheet.getRange(row, lockCols.odds).setValue(parsed.odds);
  if (lockCols.line && parsed.line !== null) {
    sheet.getRange(row, lockCols.line).setValue(parsed.line);
  }
}


/** One-time utility: locks every currently-unlocked, already-placed bet
 *  across every player's tab. Prefers parsing the pick's own text (accurate
 *  regardless of when run); falls back to live Games odds only for legacy
 *  plain "Away"/"Home" picks made before this feature existed. */
function lockAllUnlockedPicks() {
  const ss = getSS();
  const players = getPlayers();
  let count = 0;


  players.forEach(function (p) {
    const sheet = ss.getSheetByName(p.sheetName);
    if (!sheet) return;
    const data = sheet.getDataRange().getValues();


    for (let r = 1; r < data.length; r++) {
      ['ML', 'Spread', 'OU'].forEach(function (betType) {
        const pickCol = PICK_COLS[betType], wagerCol = WAGER_COLS[betType];
        const pickText = data[r][pickCol - 1];
        const wager = data[r][wagerCol - 1];
        if (!pickText || !wager || Number(wager) <= 0) return;


        const lockCols = LOCK_COLS[betType];
        const existingLock = data[r][lockCols.odds - 1];
        if (existingLock !== '' && existingLock !== null) return;


        const gameId = data[r][PICKS_COL.GAME_ID - 1];
        const game = getGameById(gameId);
        if (!game) return;


        const resolved = resolveGradingValues(pickText, '', '', game, betType);
        if (!resolved) return;


        sheet.getRange(r + 1, lockCols.odds).setValue(resolved.odds);
        if (lockCols.line && resolved.line !== '' && resolved.line !== null) {
          sheet.getRange(r + 1, lockCols.line).setValue(resolved.line);
        }
        count++;
      });
    }
  });


  safeAlert('Locked ' + count + ' previously-unlocked picks.');
}


function getGameById(gameId) {
  const data = getSS().getSheetByName(SHEETS.GAMES).getDataRange().getValues();
  for (let r = 1; r < data.length; r++) {
    if (String(data[r][GAMES_COL.GAME_ID - 1]) === String(gameId)) {
      const row = data[r];
      return {
        awayTeam: row[GAMES_COL.AWAY_TEAM - 1],
        homeTeam: row[GAMES_COL.HOME_TEAM - 1],
        mlAway: Number(row[GAMES_COL.ML_AWAY - 1]),
        mlHome: Number(row[GAMES_COL.ML_HOME - 1]),
        spreadAway: Number(row[GAMES_COL.SPREAD_AWAY - 1]),
        spreadAwayPrice: Number(row[GAMES_COL.SPREAD_AWAY_PRICE - 1]),
        spreadHome: Number(row[GAMES_COL.SPREAD_HOME - 1]),
        spreadHomePrice: Number(row[GAMES_COL.SPREAD_HOME_PRICE - 1]),
        total: Number(row[GAMES_COL.TOTAL - 1]),
        overPrice: Number(row[GAMES_COL.OVER_PRICE - 1]),
        underPrice: Number(row[GAMES_COL.UNDER_PRICE - 1])
      };
    }
  }
  return null;
}


/** Re-creates the History filter over the full current data range so newly
 *  appended rows are included (filters don't auto-expand on their own). */
function reapplyHistoryFilter() {
  const sheet = getSS().getSheetByName(SHEETS.HISTORY);
  const existing = sheet.getFilter();
  if (existing) existing.remove();
  const lastRow = Math.max(sheet.getLastRow(), 1);
  const lastCol = sheet.getLastColumn();
  sheet.getRange(1, 1, lastRow, lastCol).createFilter();
}


// ----------------------------------------------------------------
// SHARED STATS HELPER (used by Summary, Analytics, and both emails)
// ----------------------------------------------------------------
function getHistoryRows() {
  const ss = getSS();
  return ss.getSheetByName(SHEETS.HISTORY).getDataRange().getValues().slice(1);
  // columns: 0 Week, 1 Player, 2 Game_ID, 3 Matchup, 4 Bet_Type, 5 Selection,
  //          6 Line, 7 Odds, 8 Wager, 9 Outcome, 10 Net, 11 Graded_Date
}


function computePlayerStats(player, history, betTypeFilter) {
  const config = getConfig();
  const startingBankroll = Number(config.STARTING_BANKROLL);
  const rows = history.filter(function (r) {
    return r[1] === player && (!betTypeFilter || r[4] === betTypeFilter);
  });
  const wins = rows.filter(function (r) { return r[9] === 'Win'; }).length;
  const losses = rows.filter(function (r) { return r[9] === 'Loss'; }).length;
  const pushes = rows.filter(function (r) { return r[9] === 'Push'; }).length;
  const totalWagered = round2(rows.reduce(function (s, r) { return s + Number(r[8] || 0); }, 0));
  const netProfit = round2(rows.reduce(function (s, r) { return s + Number(r[10] || 0); }, 0));
  const winPct = (wins + losses) > 0 ? round2((wins / (wins + losses)) * 100) : 0;
  const allPlayerRows = betTypeFilter ? history.filter(function (r) { return r[1] === player; }) : rows;
  const allNet = round2(allPlayerRows.reduce(function (s, r) { return s + Number(r[10] || 0); }, 0));
  const currentBankroll = round2(startingBankroll + allNet);
  return { wins: wins, losses: losses, pushes: pushes, totalWagered: totalWagered, netProfit: netProfit, winPct: winPct, currentBankroll: currentBankroll };
}


// ----------------------------------------------------------------
// RECALCULATE BANKROLL + SUMMARY + ANALYTICS (all sourced from History)
// ----------------------------------------------------------------
function recalculateAll() {
  updateBankroll();
  updateSummary();
  updateAnalytics();
}


function updateBankroll() {
  const ss = getSS();
  const config = getConfig();
  const startingBankroll = Number(config.STARTING_BANKROLL);
  const playerNames = getPlayers().map(function (p) { return p.name; });
  const history = getHistoryRows();


  const bankrollSheet = ss.getSheetByName(SHEETS.BANKROLL);
  if (bankrollSheet.getLastRow() > 1) {
    bankrollSheet.getRange(2, 1, bankrollSheet.getLastRow() - 1, 5).clearContent();
  }


  const weeks = Array.from(new Set(history.map(function (r) { return r[0]; })))
    .sort(function (a, b) { return a - b; });


  const output = [];
  playerNames.forEach(function (player) {
    let running = startingBankroll;
    weeks.forEach(function (week) {
      const weekNet = round2(history
        .filter(function (r) { return r[1] === player && String(r[0]) === String(week); })
        .reduce(function (sum, r) { return sum + Number(r[10] || 0); }, 0));
      const startBal = round2(running);
      running = round2(running + weekNet);
      output.push([player, week, startBal, weekNet, running]);
    });
  });


  if (output.length > 0) {
    bankrollSheet.getRange(2, 1, output.length, 5).setValues(output);
    bankrollSheet.getRange(2, 3, output.length, 3).setNumberFormat(CURRENCY_FORMAT);
  }
}


function updateSummary() {
  const ss = getSS();
  const playerNames = getPlayers().map(function (p) { return p.name; });
  const history = getHistoryRows();


  const summarySheet = ss.getSheetByName(SHEETS.SUMMARY);
  if (summarySheet.getLastRow() > 1) {
    summarySheet.getRange(2, 1, summarySheet.getLastRow() - 1, 8).clearContent().setBackground(null).setFontWeight('normal');
  }


  const rows = [];
  const bankrolls = {};
  playerNames.forEach(function (player) {
    const s = computePlayerStats(player, history, null);
    bankrolls[player] = s.currentBankroll;
    rows.push([player, s.currentBankroll, s.wins, s.losses, s.pushes, s.winPct.toFixed(1) + '%', s.totalWagered, s.netProfit]);
  });


  summarySheet.getRange(2, 1, rows.length, 8).setValues(rows);
  summarySheet.getRange(2, 2, rows.length, 1).setNumberFormat(CURRENCY_FORMAT);
  summarySheet.getRange(2, 7, rows.length, 2).setNumberFormat(CURRENCY_FORMAT);


  const maxBankroll = Math.max.apply(null, playerNames.map(function (n) { return bankrolls[n]; }));
  const leaders = playerNames.filter(function (n) { return bankrolls[n] === maxBankroll; });
  const leaderText = leaders.length > 1 ? 'Tied: ' + leaders.join(', ') : leaders[0];
  const totalPot = round2(playerNames.reduce(function (s, n) { return s + bankrolls[n]; }, 0));


  playerNames.forEach(function (player, idx) {
    const rowRange = summarySheet.getRange(2 + idx, 1, 1, 8);
    if (leaders.indexOf(player) !== -1 && leaders.length === 1) {
      rowRange.setFontWeight('bold').setBackground('#d9ead3');
    } else {
      rowRange.setFontWeight('normal').setBackground(null);
    }
  });


  const totalPotRow = 2 + playerNames.length;
  const leaderRow = totalPotRow + 1;
  summarySheet.getRange(totalPotRow, 1, 2, 2).setValues([
    ['Total Pot', totalPot],
    ['Current Leader', leaderText]
  ]);
  summarySheet.getRange(totalPotRow, 2, 1, 1).setNumberFormat(CURRENCY_FORMAT);
  summarySheet.getRange(leaderRow, 1, 1, 1).setFontWeight('bold');
  summarySheet.getRange(leaderRow, 2, 1, 1).setFontWeight('bold').setFontSize(14).setFontColor('#38761d');
}


// ----------------------------------------------------------------
// ANALYTICS — one full-width row-section per player (stacked vertically),
// each with 3 pie charts side by side (Moneyline / Spread / Over-Under)
// ----------------------------------------------------------------
// ================================================================
// ANALYTICS TAB — scoreboard, bankroll chart, bet-type breakdown,
// win % chart, results donuts, highlights. Rebuilt from History each time.
// ================================================================
const ANALYTICS_ACCENTS = ['#1a73e8', '#e8710a', '#188038', '#a142f4', '#d9a400', '#129eaf'];
const AN_COLS = 8;            // content spans columns B..I
const AN_NAVY = '#14213d';
const AN_GOOD = '#188038';
const AN_BAD = '#d93025';
const AN_MUTED = '#6b7280';
const AN_BET_TYPES = [
  { key: 'ML', label: 'Moneyline' },
  { key: 'Spread', label: 'Spread' },
  { key: 'OU', label: 'Over/Under' }
];


function an_accent_(p) { return ANALYTICS_ACCENTS[(p.index - 1) % ANALYTICS_ACCENTS.length]; }


function an_stats_(rows) {
  const wins = rows.filter(function (r) { return r[9] === 'Win'; }).length;
  const losses = rows.filter(function (r) { return r[9] === 'Loss'; }).length;
  const pushes = rows.filter(function (r) { return r[9] === 'Push'; }).length;
  const wagered = round2(rows.reduce(function (t, r) { return t + Number(r[8] || 0); }, 0));
  const net = round2(rows.reduce(function (t, r) { return t + Number(r[10] || 0); }, 0));
  const decided = wins + losses;
  return {
    n: rows.length, wins: wins, losses: losses, pushes: pushes, wagered: wagered, net: net,
    winPct: decided ? wins / decided : null,
    roi: wagered ? net / wagered : null,
    avg: rows.length ? round2(wagered / rows.length) : null
  };
}
function an_rec_(st) { return st.wins + '-' + st.losses + '-' + st.pushes; }
function an_dash_(v) { return v === null || v === undefined ? '—' : v; }
function an_color_(v) { return (typeof v !== 'number' || v === 0) ? AN_MUTED : (v > 0 ? AN_GOOD : AN_BAD); }


function an_section_(sh, row, text) {
  const band = sh.getRange(row, 2, 1, AN_COLS);
  band.setBackground(AN_NAVY).setFontColor('#ffffff').setFontWeight('bold').setFontSize(13).setVerticalAlignment('middle');
  sh.getRange(row, 2).setValue(text);
  sh.setRowHeight(row, 30);
}
function an_head_(sh, row, labels) {
  const r = sh.getRange(row, 2, 1, labels.length);
  r.setValues([labels]).setFontWeight('bold').setBackground('#e8eaee').setFontColor('#1f2937');
  r.setBorder(false, false, true, false, false, false, '#9aa0a6', SpreadsheetApp.BorderStyle.SOLID);
}
function an_note_(sh, row, text) {
  sh.getRange(row, 2).setValue(text).setFontStyle('italic').setFontColor(AN_MUTED);
}
function an_fonts_(sh, row, col, colors) {
  sh.getRange(row, col, colors.length, 1).setFontColors(colors.map(function (c) { return [c]; }));
}


function updateAnalytics() {
  const ss = getSS();
  const sh = ss.getSheetByName(SHEETS.ANALYTICS) || ss.insertSheet(SHEETS.ANALYTICS);
  const players = getPlayers();
  const history = getHistoryRows().filter(function (r) { return r[1] !== '' && r[9] !== ''; });
  const start = Number(getConfig().STARTING_BANKROLL) || 0;


  sh.getCharts().forEach(function (c) { sh.removeChart(c); });
  sh.clear();
  sh.setFrozenRows(0);      // nothing stays pinned while scrolling
  sh.setFrozenColumns(0);
  sh.setHiddenGridlines(true);
  sh.setColumnWidth(1, 18);
  sh.setColumnWidth(2, 150);
  for (let c = 3; c <= 9; c++) sh.setColumnWidth(c, 112);
  sh.getRange(1, 1, 400, 12).setFontFamily('Arial').setVerticalAlignment('middle');


  const weeks = [];
  history.forEach(function (r) { const w = Number(r[0]); if (weeks.indexOf(w) === -1) weeks.push(w); });
  weeks.sort(function (a, b) { return a - b; });
  const hasData = history.length > 0;


  sh.getRange(1, 2).setValue('NFL Challenge Analytics').setFontSize(22).setFontWeight('bold').setFontColor(AN_NAVY);
  sh.setRowHeight(1, 38);
  sh.getRange(2, 2).setValue(
    (hasData ? 'Through Week ' + weeks[weeks.length - 1] + '  ·  ' + history.length + ' graded bets' : 'No graded bets yet') +
    '  ·  updated ' + Utilities.formatDate(new Date(), SCHEDULE_TIME_ZONE, 'EEE MMM d, h:mm a z')
  ).setFontColor(AN_MUTED).setFontSize(10);


  const perPlayer = players.map(function (p) {
    const rows = history.filter(function (r) { return r[1] === p.name; });
    return { p: p, rows: rows, all: an_stats_(rows) };
  });


  // ---------- 1. SCOREBOARD ----------
  let row = 4;
  an_section_(sh, row, 'Scoreboard');
  row++;
  an_head_(sh, row, ['Player', 'Bankroll', 'Net profit', 'Record', 'Win %', 'Wagered', 'ROI']);
  row++;
  const ranked = perPlayer.slice().sort(function (a, b) { return (start + b.all.net) - (start + a.all.net); });
  const medals = ['🥇', '🥈', '🥉'];
  const sbRows = ranked.map(function (x, i) {
    return [(medals[i] || (i + 1) + '.') + '  ' + x.p.name, round2(start + x.all.net), x.all.net, an_rec_(x.all),
      an_dash_(x.all.winPct), x.all.wagered, an_dash_(x.all.roi)];
  });
  if (sbRows.length) {
    sh.getRange(row, 5, sbRows.length, 1).setNumberFormat('@'); // keep 2-4-0 as text, not a date
    const r = sh.getRange(row, 2, sbRows.length, 7);
    r.setValues(sbRows).setFontSize(12);
    sh.getRange(row, 3, sbRows.length, 1).setNumberFormat(CURRENCY_FORMAT);
    sh.getRange(row, 4, sbRows.length, 1).setNumberFormat('+$#,##0.00;-$#,##0.00;$0.00');
    sh.getRange(row, 6, sbRows.length, 1).setNumberFormat('0.0%');
    sh.getRange(row, 7, sbRows.length, 1).setNumberFormat(CURRENCY_FORMAT);
    sh.getRange(row, 8, sbRows.length, 1).setNumberFormat('+0.0%;-0.0%;0.0%');
    sh.getRange(row, 3, sbRows.length, 7).setHorizontalAlignment('right');
    sh.getRange(row, 2, sbRows.length, 1).setHorizontalAlignment('left');
    an_fonts_(sh, row, 4, ranked.map(function (x) { return an_color_(x.all.net); }));
    an_fonts_(sh, row, 8, ranked.map(function (x) { return an_color_(x.all.roi === null ? 0 : x.all.roi); }));
    ranked.forEach(function (x, i) { sh.setRowHeight(row + i, 30); });
    if (hasData && ranked.length > 1 && ranked[0].all.net !== ranked[1].all.net) {
      sh.getRange(row, 2, 1, 7).setBackground('#fff3c4').setFontWeight('bold').setFontSize(14);
    }
    sh.getRange(row + sbRows.length - 1, 2, 1, 7).setBorder(false, false, true, false, false, false, '#d5d9e0', SpreadsheetApp.BorderStyle.SOLID);
  }
  row += sbRows.length + 2;


  // ---------- 2. BANKROLL OVER TIME ----------
  an_section_(sh, row, 'Bankroll by week');
  row++;
  if (!hasData) {
    an_note_(sh, row, 'Fills in after the first Monday grading.');
    row += 3;
  } else {
    const CH_ROWS = 16;
    const chartRow = row;
    row += CH_ROWS;
    an_head_(sh, row, ['Week'].concat(players.map(function (p) { return p.name; })));
    const tableTop = row;
    row++;
    const lines = [['Start'].concat(players.map(function () { return start; }))];
    const running = players.map(function () { return start; });
    weeks.forEach(function (w) {
      const line = ['Week ' + w];
      players.forEach(function (p, i) {
        const net = history.filter(function (r) { return r[1] === p.name && Number(r[0]) === w; })
          .reduce(function (t, r) { return t + Number(r[10] || 0); }, 0);
        running[i] = round2(running[i] + net);
        line.push(running[i]);
      });
      lines.push(line);
    });
    sh.getRange(row, 2, lines.length, 1 + players.length).setValues(lines);
    sh.getRange(row, 3, lines.length, players.length).setNumberFormat(CURRENCY_FORMAT).setHorizontalAlignment('right');
    const tableRange = sh.getRange(tableTop, 2, lines.length + 1, 1 + players.length);
    sh.insertChart(sh.newChart()
      .setChartType(Charts.ChartType.LINE)
      .addRange(tableRange)
      .setPosition(chartRow, 2, 0, 4)
      .setOption('title', 'Bankroll by week')
      .setOption('width', 780).setOption('height', 320)
      .setOption('colors', players.map(an_accent_))
      .setOption('legend', { position: 'bottom' })
      .setOption('lineWidth', 3).setOption('pointSize', 5)
      .setOption('vAxis', { format: '$#,##0' })
      .build());
    row += lines.length + 2;
  }


  // ---------- 3. BET-TYPE BREAKDOWN ----------
  an_section_(sh, row, 'Results by bet type');
  row++;
  an_head_(sh, row, ['Player', 'Bet type', 'Record', 'Win %', 'Wagered', 'Net profit', 'ROI', 'Avg wager']);
  sh.getRange(row, 4, 1, 7).setHorizontalAlignment('right');
  sh.getRange(row, 3).setHorizontalAlignment('left');
  row++;
  perPlayer.forEach(function (x) {
    const block = [];
    const nets = [];
    const rois = [];
    AN_BET_TYPES.forEach(function (bt, i) {
      const st = an_stats_(x.rows.filter(function (r) { return r[4] === bt.key; }));
      block.push([i === 0 ? x.p.name : '', bt.label, an_rec_(st), an_dash_(st.winPct), st.wagered, st.net, an_dash_(st.roi), an_dash_(st.avg)]);
      nets.push(an_color_(st.net)); rois.push(an_color_(st.roi === null ? 0 : st.roi));
    });
    const a = x.all;
    block.push(['', 'All bets', an_rec_(a), an_dash_(a.winPct), a.wagered, a.net, an_dash_(a.roi), an_dash_(a.avg)]);
    nets.push(an_color_(a.net)); rois.push(an_color_(a.roi === null ? 0 : a.roi));


    sh.getRange(row, 4, block.length, 1).setNumberFormat('@'); // keep 1-0-0 as text, not a date
    const rng = sh.getRange(row, 2, block.length, 8);
    rng.setValues(block).setBackground(playerColor_(x.p) + '');
    sh.getRange(row, 2, block.length, 1).setFontWeight('bold');
    sh.getRange(row + block.length - 1, 2, 1, 8).setFontWeight('bold')
      .setBorder(true, false, false, false, false, false, '#9aa0a6', SpreadsheetApp.BorderStyle.SOLID);
    sh.getRange(row, 4, block.length, 7).setHorizontalAlignment('right');
    sh.getRange(row, 3, block.length, 1).setHorizontalAlignment('left');
    sh.getRange(row, 5, block.length, 1).setNumberFormat('0.0%');
    sh.getRange(row, 6, block.length, 1).setNumberFormat(CURRENCY_FORMAT);
    sh.getRange(row, 7, block.length, 1).setNumberFormat('+$#,##0.00;-$#,##0.00;$0.00');
    sh.getRange(row, 8, block.length, 1).setNumberFormat('+0.0%;-0.0%;0.0%');
    sh.getRange(row, 9, block.length, 1).setNumberFormat(CURRENCY_FORMAT);
    an_fonts_(sh, row, 7, nets);
    an_fonts_(sh, row, 8, rois);
    row += block.length + 1; // blank spacer row between players
  });
  row += 1;


  // ---------- 4. WIN % BY BET TYPE (bar chart) ----------
  an_section_(sh, row, 'Win % by bet type');
  row++;
  if (!hasData) {
    an_note_(sh, row, 'Fills in after the first Monday grading.');
    row += 3;
  } else {
    const CH_ROWS = 15;
    const chartRow = row;
    row += CH_ROWS;
    an_head_(sh, row, ['Bet type'].concat(players.map(function (p) { return p.name; })));
    const tableTop = row;
    row++;
    const wl = AN_BET_TYPES.map(function (bt) {
      const line = [bt.label];
      perPlayer.forEach(function (x) {
        const st = an_stats_(x.rows.filter(function (r) { return r[4] === bt.key; }));
        line.push(st.winPct === null ? 0 : st.winPct);
      });
      return line;
    });
    sh.getRange(row, 2, wl.length, 1 + players.length).setValues(wl);
    sh.getRange(row, 3, wl.length, players.length).setNumberFormat('0.0%').setHorizontalAlignment('right');
    sh.insertChart(sh.newChart()
      .setChartType(Charts.ChartType.COLUMN)
      .addRange(sh.getRange(tableTop, 2, wl.length + 1, 1 + players.length))
      .setPosition(chartRow, 2, 0, 4)
      .setOption('title', 'Win % by bet type (pushes excluded)')
      .setOption('width', 780).setOption('height', 300)
      .setOption('colors', players.map(an_accent_))
      .setOption('legend', { position: 'bottom' })
      .setOption('vAxis', { format: '0%', minValue: 0, maxValue: 1 })
      .build());
    row += wl.length + 2;
  }


  // ---------- 5. RESULTS MIX (one donut per player) ----------
  an_section_(sh, row, 'Win / loss / push mix');
  row++;
  if (!hasData) {
    an_note_(sh, row, 'Fills in after the first Monday grading.');
    row += 3;
  } else {
    const CH_ROWS = 12;
    const chartRow = row;
    row += CH_ROWS;
    an_head_(sh, row, ['Result'].concat(players.map(function (p) { return p.name; })));
    const tableTop = row;
    row++;
    sh.getRange(row, 2, 3, 1 + players.length).setValues([
      ['Win'].concat(perPlayer.map(function (x) { return x.all.wins; })),
      ['Loss'].concat(perPlayer.map(function (x) { return x.all.losses; })),
      ['Push'].concat(perPlayer.map(function (x) { return x.all.pushes; }))
    ]);
    sh.getRange(row, 3, 3, players.length).setHorizontalAlignment('right');
    players.forEach(function (p, i) {
      if (perPlayer[i].all.n === 0) return;
      sh.insertChart(sh.newChart()
        .setChartType(Charts.ChartType.PIE)
        .addRange(sh.getRange(tableTop + 1, 2, 3, 1))
        .addRange(sh.getRange(tableTop + 1, 3 + i, 3, 1))
        .setPosition(chartRow, 2, i * 250, 4)
        .setOption('title', p.name)
        .setOption('width', 240).setOption('height', 230)
        .setOption('pieHole', 0.55)
        .setOption('pieSliceText', 'value')
        .setOption('colors', [AN_GOOD, AN_BAD, '#9aa0a6'])
        .setOption('legend', { position: 'bottom' })
        .build());
    });
    row += 5;
  }


  // ---------- 6. HIGHLIGHTS ----------
  an_section_(sh, row, 'Highlights');
  row++;
  an_head_(sh, row, ['Player', 'Biggest win', 'Biggest loss', 'Best bet type', 'Worst bet type', 'Current streak']);
  sh.getRange(row, 3, 1, 5).setHorizontalAlignment('left');
  row++;
  const money = function (v) { return (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(2); };
  perPlayer.forEach(function (x) {
    let bw = null, bl = null;
    x.rows.forEach(function (r) {
      const n = Number(r[10] || 0);
      if (n > 0 && (!bw || n > Number(bw[10]))) bw = r;
      if (n < 0 && (!bl || n < Number(bl[10]))) bl = r;
    });
    const typeStats = AN_BET_TYPES.map(function (bt) {
      return { label: bt.label, st: an_stats_(x.rows.filter(function (r) { return r[4] === bt.key; })) };
    }).filter(function (t) { return t.st.wagered > 0; });
    typeStats.sort(function (a, b) { return b.st.roi - a.st.roi; });
    const best = typeStats.length ? typeStats[0] : null;
    const worst = typeStats.length > 1 ? typeStats[typeStats.length - 1] : null;
    const fmtRoi = function (t) { return t.label + '\n' + (t.st.roi >= 0 ? '+' : '') + (t.st.roi * 100).toFixed(1) + '% ROI'; };
    const fmtBet = function (r) { return money(Number(r[10])) + '\n' + r[5] + ' (Wk ' + r[0] + ')'; };
    let last = null, count = 0;
    x.rows.forEach(function (r) {
      if (r[9] !== 'Win' && r[9] !== 'Loss') return;
      if (r[9] === last) count++; else { last = r[9]; count = 1; }
    });
    const streak = last ? (last === 'Win' ? 'W' : 'L') + count : '—';
    const r = sh.getRange(row, 2, 1, 6);
    r.setValues([[x.p.name, bw ? fmtBet(bw) : '—', bl ? fmtBet(bl) : '—', best ? fmtRoi(best) : '—', worst ? fmtRoi(worst) : '—', streak]])
      .setWrap(true).setVerticalAlignment('top').setBackground(playerColor_(x.p));
    sh.getRange(row, 2).setFontWeight('bold');
    sh.getRange(row, 7).setFontWeight('bold').setFontColor(last === 'Win' ? AN_GOOD : last === 'Loss' ? AN_BAD : AN_MUTED);
    sh.setRowHeight(row, 48);
    row++;
  });
  an_note_(sh, row + 1, 'Win % excludes pushes. ROI = net profit ÷ amount wagered. Streaks skip pushes.');
}


// ----------------------------------------------------------------
// EMAIL: WEEKLY RESULTS SUMMARY (sent after Monday-night grading)
// ----------------------------------------------------------------
function sendTestWeeklySummaryEmail() { sendWeeklySummaryEmail(true); }


function sendWeeklySummaryEmail(testMode) {
  ensureBaselineConfig();
  const config = getConfig();
  const week = config.CURRENT_WEEK;
  const ss = getSS();
  const url = ss.getUrl();
  const history = getHistoryRows();
  const weekHistory = history.filter(function (r) { return String(r[0]) === String(week); });
  const players = getPlayers();
  const ungraded = findUngradedBets(0).filter(function (m) { return String(m.week) === String(week); });


  let html = '<div style="font-family:Arial,sans-serif;">';
  html += '<h2>🏈 NFL Betting Challenge — Week ' + week + ' Results</h2>';


  const bankrolls = {};
  players.forEach(function (p) {
    const stats = computePlayerStats(p.name, history, null);
    bankrolls[p.name] = stats.currentBankroll;
    const weekRows = weekHistory.filter(function (r) { return r[1] === p.name; });
    const pending = ungraded.filter(function (m) { return m.player === p.name; });


    html += '<h3>' + p.name + ' — Bankroll: $' + stats.currentBankroll.toFixed(2) + '</h3>';
    if (weekRows.length === 0 && pending.length === 0) {
      html += '<p><em>No graded bets this week.</em></p>';
    } else {
      html += '<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px;">';
      html += '<tr style="background:#f0f0f0;"><th>Matchup</th><th>Bet</th><th>Pick</th><th>Wager</th><th>Result</th><th>Net</th></tr>';
      weekRows.forEach(function (r) {
        const net = Number(r[10]);
        const color = net > 0 ? '#38761d' : (net < 0 ? '#cc0000' : '#000000');
        html += '<tr><td>' + r[3] + '</td><td>' + r[4] + '</td><td>' + r[5] + '</td>' +
          '<td>$' + Number(r[8]).toFixed(2) + '</td><td>' + r[9] + '</td>' +
          '<td style="color:' + color + ';font-weight:bold;">$' + net.toFixed(2) + '</td></tr>';
      });
      pending.forEach(function (m) {
        html += '<tr style="background:#fff8e1;"><td>' + m.matchup + '</td><td>' + m.betType + '</td><td>' + m.pick + '</td>' +
          '<td>$' + m.wager.toFixed(2) + '</td><td><b>Ungraded</b></td><td>—</td></tr>';
      });
      html += '</table>';
    }
  });


  const playerNames = players.map(function (p) { return p.name; });
  const maxBankroll = Math.max.apply(null, playerNames.map(function (n) { return bankrolls[n]; }));
  const leaders = playerNames.filter(function (n) { return bankrolls[n] === maxBankroll; });
  const leaderText = leaders.length > 1 ? 'Tied: ' + leaders.join(', ') : leaders[0];
  const totalPot = round2(playerNames.reduce(function (s, n) { return s + bankrolls[n]; }, 0));


  if (ungraded.length) {
    html += '<p style="color:#8a6d00;font-size:12px;">Rows marked Ungraded have no final score yet. ' +
      'Bankrolls above don\'t include them; they\'ll be added once graded.</p>';
  }
  html += '<h3>Standings</h3>';
  html += '<p>Total Pot: $' + totalPot.toFixed(2) + '<br>Current Leader: <b>' + leaderText + '</b></p>';
  html += '<p><a href="' + url + '" style="display:inline-block;padding:10px 18px;background:#1155cc;color:#fff;' +
    'text-decoration:none;font-weight:bold;border-radius:4px;">Open the Spreadsheet →</a></p>';
  html += '</div>';


  const subject = (testMode ? '[TEST] ' : '') + '🏈 NFL Challenge — Week ' + week + ' Results';
  const recipients = testMode ? [players[0].email] : players.map(function (p) { return p.email; }).filter(Boolean);


  deliverEmail(recipients.join(','), subject, html, 'everyone');
  getSS().toast('Weekly summary email sent' + (testMode ? ' (test, ' + players[0].name + ' only)' : '') + '.');
}


// ----------------------------------------------------------------
// EMAIL: WEEKLY PICKS REMINDER (sent Wednesdays after games refresh)
// ----------------------------------------------------------------
function sendTestPicksReminderEmail() { sendPicksReminderEmail(true); }


function sendPicksReminderEmail(testMode) {
  ensureBaselineConfig();
  const config = getConfig();
  const week = config.CURRENT_WEEK;
  const ss = getSS();
  const url = ss.getUrl();
  const players = getPlayers();


  const gamesSheet = ss.getSheetByName(SHEETS.GAMES);
  const data = gamesSheet.getDataRange().getValues();
  const weekGames = data.slice(1).filter(function (r) { return String(r[GAMES_COL.WEEK - 1]) === String(week); });


  if (!testMode && weekGames.length === 0) return; // e.g. the open week before the Super Bowl
  let gamesListHtml;
  if (weekGames.length === 0) {
    gamesListHtml = '<p><em>No games loaded yet for this week.</em></p>';
  } else {
    gamesListHtml = '<ul>';
    weekGames.forEach(function (r) {
      gamesListHtml += '<li>' + r[GAMES_COL.AWAY_TEAM - 1] + ' @ ' + r[GAMES_COL.HOME_TEAM - 1] +
        ' — ' + r[GAMES_COL.KICKOFF - 1] + '</li>';
    });
    gamesListHtml += '</ul>';
  }


  // One email PER player, each with only that player's personal link.
  const targets = testMode ? [players[0]] : players;
  targets.forEach(function (p) {
    const link = personalLink(p);
    const status = getPlayerPickStatus(p);
    const primaryUrl = link || url;
    const primaryLabel = link ? 'Open my picks →' : 'Open the Spreadsheet →';


    let html =
      '<div style="font-family:Arial,sans-serif;max-width:520px;">' +
      '<p style="font-size:17px;">🏈 <b>' + p.name + ', Week ' + week + ' picks are open — get your ' + status.max + ' wagers in!</b></p>' +
      '<p style="font-size:15px;">' + pickStatusHtml(status) + '</p>' +
      '<p><a href="' + primaryUrl + '" style="display:inline-block;padding:16px 28px;background:#1155cc;color:#fff;' +
      'text-decoration:none;font-weight:bold;font-size:17px;border-radius:8px;">' + primaryLabel + '</a></p>';
    if (link) {
      html += '<p style="font-size:13px;color:#555;">This link is yours alone — please don\'t forward it. ' +
        'Prefer the spreadsheet? <a href="' + url + '">Open it here</a>.</p>';
    }
    html +=
      '<h3>This Week\'s Games</h3>' + gamesListHtml +
      '<h3>Research</h3>' +
      '<ul>' +
      '<li><a href="https://www.covers.com/nfl">Covers.com</a> — odds, lines, and betting analysis</li>' +
      '<li><a href="https://www.actionnetwork.com/nfl">Action Network</a> — betting insights and expert picks</li>' +
      '</ul>' +
      '<p style="font-size:13px;">Spreadsheet: <a href="' + url + '">' + url + '</a></p>' +
      '</div>';


    const subject = '🏈 Week ' + week + ' Picks Due — NFL Challenge';
    deliverEmail(p.email, subject, html, p.name);
  });


  getSS().toast('Picks reminder email sent' + (testMode ? ' (test, ' + players[0].name + ' only)' : ' to ' + targets.length + ' players') + '.');
}


/** Summarises what a player has placed this week (count + list), for emails. */
function getPlayerPickStatus(player) {
  const cfg = getConfig();
  const week = cfg.CURRENT_WEEK;
  const max = Number(cfg.PICKS_PER_PLAYER) || 3;
  const sheet = getSS().getSheetByName(player.sheetName);
  const items = [];
  let used = 0;
  if (sheet && sheet.getLastRow() > 1) {
    const data = sheet.getDataRange().getValues();
    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      if (String(row[PICKS_COL.WEEK - 1]) !== String(week)) continue;
      ['ML', 'Spread', 'OU'].forEach(function (bt) {
        const wager = Number(row[WAGER_COLS[bt] - 1]);
        if (wager > 0) {
          used++;
          const pick = row[PICK_COLS[bt] - 1];
          if (pick) items.push(pick + ' — $' + round2(wager).toFixed(2));
        }
      });
    }
  }
  return { used: used, max: max, items: items };
}


function pickStatusHtml(status) {
  let h = 'You\'ve used <b>' + status.used + ' of ' + status.max + '</b> wagers this week.';
  if (status.items.length) h += '<br>' + status.items.join('<br>');
  return h;
}


// ----------------------------------------------------------------
// EMAIL: THURSDAY NUDGE (only players who haven't used all their wagers)
// ----------------------------------------------------------------
function sendTestNudgeEmail() { sendPicksNudgeEmail(true); }


function sendPicksNudgeEmail(testMode) {
  ensureBaselineConfig();
  const config = getConfig();
  const week = config.CURRENT_WEEK;
  const url = getSS().getUrl();
  const players = getPlayers();
  const now = Date.now();


  const upcoming = readWeekGames(week).filter(function (g) { return g.tsMs !== null && g.tsMs > now; });
  // Next kickoff in each player's own time zone (last seen in the app), else Mountain time.
  const nextKickFor = function (p) {
    if (!upcoming.length) return null;
    const tz = typeof playerTimeZone_ === 'function' ? playerTimeZone_(p.name) : SCHEDULE_TIME_ZONE;
    return Utilities.formatDate(new Date(upcoming[0].tsMs), tz, "EEEE h:mm a z") + ' (' + upcoming[0].awayTeam + ' @ ' + upcoming[0].homeTeam + ')';
  };


  if (!testMode && !upcoming.length) return; // every game has kicked off — nothing left to bet on
  const targets = testMode ? [players[0]] : players;
  let sent = 0;
  targets.forEach(function (p) {
    const status = getPlayerPickStatus(p);
    if (!testMode && status.used >= status.max) return; // all wagers placed — no nudge needed
    const link = personalLink(p);
    const primaryUrl = link || url;
    const nextKick = nextKickFor(p);
    let html =
      '<div style="font-family:Arial,sans-serif;max-width:520px;">' +
      '<p style="font-size:17px;">⏰ <b>' + p.name + ', you still have wagers to place for Week ' + week + '.</b></p>' +
      '<p style="font-size:15px;">' + pickStatusHtml(status) + '</p>' +
      (nextKick ? '<p style="font-size:15px;">Next kickoff: <b>' + nextKick + '</b></p>' : '') +
      '<p><a href="' + primaryUrl + '" style="display:inline-block;padding:16px 28px;background:#1155cc;color:#fff;' +
      'text-decoration:none;font-weight:bold;font-size:17px;border-radius:8px;">' + (link ? 'Open my picks →' : 'Open the Spreadsheet →') + '</a></p>' +
      '<p style="font-size:13px;">Spreadsheet: <a href="' + url + '">' + url + '</a></p>' +
      '</div>';
    deliverEmail(p.email, '⏰ Week ' + week + ' — picks still open', html, p.name);
    sent++;
  });
  getSS().toast('Nudge email: ' + sent + ' sent.');
}


// ----------------------------------------------------------------
// TRIGGERS
// ----------------------------------------------------------------
/** Runs every day at ~6 AM MT. First syncs CURRENT_WEEK to today's real date
 *  (the NFL week rolls over on Tuesday, so the new week appears Tuesday
 *  morning), then refreshes the odds. Because the week check runs daily, a
 *  failed run self-heals the next morning. */
function dailyOddsRefresh() {
  setCurrentWeekToToday();
  fetchOdds();
  updateThisWeek();
}


function weeklyGradingAndEmail() {
  withScriptLock_(function () { gradeBets(); });
  sendWeeklySummaryEmail(false);
}


// ----------------------------------------------------------------
// DAILY GRADING (added Nov 2026)
// The Odds API /scores endpoint only returns games from the last 3 days,
// so a once-a-week Monday run misses Thursday games. Grading every morning
// catches each game the day after it ends. gradeBets() already skips bets
// that are in History, so running it daily never creates duplicates.
// ----------------------------------------------------------------
const UNGRADED_GRACE_HOURS = 30; // a game this old should have a final score


/** Sunday 2:30 PM and 6 PM MT: grade whatever has finished so the app's
 *  standings update the same afternoon. Quiet: no ungraded-bet email. */
function sundayGrading() {
  withScriptLock_(function () { gradeBets(); });
}


function dailyGrading() {
  withScriptLock_(function () { gradeBets(); });
  try { sendSwitchoverReminders_(); } catch (e) { Logger.log('Switch-over reminders: ' + e.message); }
  const late = findUngradedBets(UNGRADED_GRACE_HOURS);
  if (late.length) emailUngradedAlert_(late);
}


/** Runs fn while holding the script lock, so the daily run, the Monday run
 *  and a manual "Grade completed games" can never write History at once. */
function withScriptLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5 * 60 * 1000)) {
    Logger.log('Another grading run is in progress; skipped.');
    return;
  }
  try { fn(); } finally { lock.releaseLock(); }
}


/** Every pick (with a wager) whose game kicked off more than `minHoursAgo`
 *  hours ago but has no History row. Matches on Player + Game_ID + Bet_Type. */
function findUngradedBets(minHoursAgo) {
  const ss = getSS();
  const graded = new Set(getHistoryRows().map(function (r) {
    return r[1] + '|' + r[2] + '|' + r[4];
  }));
  const cutoff = new Date(Date.now() - (minHoursAgo || 0) * 3600 * 1000);
  const missing = [];


  getPlayers().forEach(function (p) {
    const sheet = ss.getSheetByName(p.sheetName);
    if (!sheet) return;
    const data = sheet.getDataRange().getValues();
    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      const ts = row[PICKS_COL.KICKOFF_TS - 1];
      const kickoff = ts instanceof Date ? ts : (ts ? new Date(ts) : null);
      if (!kickoff || isNaN(kickoff) || kickoff > cutoff) continue;
      const gameId = row[PICKS_COL.GAME_ID - 1];
      BET_TYPES.forEach(function (bt) {
        const pick = row[PICK_COLS[bt] - 1];
        const wager = Number(row[WAGER_COLS[bt] - 1]);
        if (!pick || !wager || wager <= 0) return;
        if (graded.has(p.name + '|' + gameId + '|' + bt)) return;
        missing.push({
          week: row[PICKS_COL.WEEK - 1],
          player: p.name,
          matchup: row[PICKS_COL.AWAY_TEAM - 1] + ' @ ' + row[PICKS_COL.HOME_TEAM - 1],
          kickoff: Utilities.formatDate(kickoff, SCHEDULE_TIME_ZONE, 'EEE MMM d'),
          betType: bt,
          pick: pick,
          wager: wager
        });
      });
    }
  });
  return missing;
}


function emailUngradedAlert_(missing) {
  const owner = getPlayers()[0];
  if (!owner || !owner.email) return;
  let html = '<div style="font-family:Arial,sans-serif;"><h3>⚠️ Ungraded bets</h3>' +
    '<p>These games kicked off more than ' + UNGRADED_GRACE_HOURS + ' hours ago but the bets are not in History. ' +
    'Grading retries every morning. After 3 days The Odds API stops returning the score, so these may need to be entered by hand.</p><ul>';
  missing.forEach(function (m) {
    html += '<li>Wk ' + m.week + ' · ' + escapeHtml_(m.player) + ' · ' + escapeHtml_(m.matchup) +
      ' (' + m.kickoff + ') · ' + m.betType + ' ' + escapeHtml_(m.pick) + ' · $' + m.wager.toFixed(2) + '</li>';
  });
  html += '</ul></div>';
  deliverEmail(owner.email, '⚠️ NFL Challenge — ' + missing.length + ' ungraded bet(s)', html, owner.name);
}


/** Menu item: shows any bet past kickoff that isn't graded yet. */
function showUngradedBets() {
  const missing = findUngradedBets(0);
  if (!missing.length) { safeAlert('No ungraded bets. Everything that has kicked off is in History.'); return; }
  safeAlert('Bets past kickoff with no result yet (games still in progress show here too):\n\n' +
    missing.map(function (m) {
      return '• Wk ' + m.week + ' ' + m.player + ': ' + m.matchup + ' (' + m.kickoff + ') — ' +
        m.betType + ' ' + m.pick + ' $' + m.wager.toFixed(2);
    }).join('\n'));
}


function weeklyPicksReminder() {
  sendPicksReminderEmail(false);
  try { pushPicksReminder_(false); } catch (e) { Logger.log('Reminder push: ' + e.message); }
}


function weeklyPicksNudge() {
  sendPicksNudgeEmail(false);
  try { pushPicksReminder_(true); } catch (e) { Logger.log('Nudge push: ' + e.message); }
}


function createTriggers() {
  if (isTrue(getConfig().TEST_MODE)) {
    safeAlert('TEST_MODE is ON in Config, so automation was NOT enabled. (This protects the live schedule and emails.)');
    return;
  }
  // Also clears handler names left over from earlier daily-grading patches.
  const managed = ['fetchOdds', 'dailyOddsRefresh', 'weeklyGradingAndEmail', 'weeklyPicksReminder', 'weeklyPicksNudge',
    'gradeBets', 'updateThisWeek', 'dailyGrading', 'dailyGradingRun', 'gradeResults', 'sundayGrading'];
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (managed.indexOf(t.getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(t);
  });


  // Refresh runs at 5 AM so fresh odds are in place before the 6 AM reminder.
  ScriptApp.newTrigger('dailyOddsRefresh').timeBased().everyDays(1).atHour(5).create();
  // Grades every finished game each morning (Thursday games grade Friday).
  ScriptApp.newTrigger('dailyGrading').timeBased().everyDays(1).atHour(6).create();
  // Sunday afternoon/evening grading so standings update the same day:
  // ~2:30 PM (early games final) and ~6:00 PM (late afternoon games final).
  ScriptApp.newTrigger('sundayGrading').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(14).nearMinute(30).create();
  ScriptApp.newTrigger('sundayGrading').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(18).create();
  ScriptApp.newTrigger('weeklyPicksReminder').timeBased().onWeekDay(ScriptApp.WeekDay.WEDNESDAY).atHour(6).create();
  ScriptApp.newTrigger('weeklyPicksNudge').timeBased().onWeekDay(ScriptApp.WeekDay.THURSDAY).atHour(10).create();
  ScriptApp.newTrigger('weeklyPicksNudge').timeBased().onWeekDay(ScriptApp.WeekDay.SATURDAY).atHour(10).create();
  ScriptApp.newTrigger('updateThisWeek').timeBased().everyMinutes(15).create(); // reveals picks as games kick off
  ScriptApp.newTrigger('weeklyGradingAndEmail').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(23).nearMinute(30).create();


  safeAlert(
    'Automation enabled:\n' +
    '- Advance week + refresh odds: every day ~5:00 AM (new week goes live Tuesday morning)\n' +
    '- Grade finished games: every day ~6:00 AM (emails you if anything is still ungraded)\n' +
    '- Extra Sunday grading: ~2:30 PM and ~6:00 PM\n' +
    '- Picks reminder email (personal links): Wednesdays ~6:00 AM\n' +
    '- Nudge email (only players with unused wagers): Thursdays and Saturdays ~10:00 AM\n' +
    '- This Week tab refresh (reveals picks as games kick off, posts them to chat): every 15 minutes\n' +
    '- Grade + results email: Monday nights ~11:30 PM (lists any ungraded bets)\n\n' +
    'These times use the script project\'s timezone — confirm it\'s set to America/Denver under Project Settings.'
  );
}


// ----------------------------------------------------------------
// HARD BLOCK: max N wagers per player per week, + odds locking
// ----------------------------------------------------------------
function onEdit(e) {
  if (e && e.source) SS_CACHE_ = e.source;
  const sheet = e.range.getSheet();
  const sheetName = sheet.getName();


  if (sheetName === SHEETS.CONFIG) {
    const row = e.range.getRow();
    if (sheet.getRange(row, 1).getValue() === 'CURRENT_WEEK') {
      applyWeekFilter();
    }
    return;
  }


  const players = getPlayers();
  const isPlayerSheet = players.some(function (p) { return p.sheetName === sheetName; });
  if (!isPlayerSheet) return;


  const row = e.range.getRow();
  const col = e.range.getColumn();
  if (row === 1) return;


  // Per-game lock: once a game has kicked off, its pick/wager cells can't be edited.
  if (betTypeForColumn(col) && lockAtKickoffOn()) {
    const ts = sheet.getRange(row, PICKS_COL.KICKOFF_TS).getValue();
    if (ts instanceof Date && Date.now() >= ts.getTime()) {
      if (e.range.getNumRows() * e.range.getNumColumns() === 1) {
        e.range.setValue(e.oldValue !== undefined ? e.oldValue : '');
      }
      safeAlert('This game has already kicked off — its picks are locked.');
      return;
    }
  }


  const wagerCols = [PICKS_COL.ML_WAGER, PICKS_COL.SPREAD_WAGER, PICKS_COL.OU_WAGER];
  if (wagerCols.indexOf(col) !== -1) {
    const config = getConfig();
    const maxPicks = Number(config.PICKS_PER_PLAYER);


    const data = sheet.getDataRange().getValues();
    const week = data[row - 1][PICKS_COL.WEEK - 1];
    if (week === '' || week === null) return;


    let count = 0;
    for (let r = 1; r < data.length; r++) {
      if (String(data[r][PICKS_COL.WEEK - 1]) === String(week)) {
        wagerCols.forEach(function (c) {
          const val = data[r][c - 1];
          if (val !== '' && val !== null && Number(val) > 0) count++;
        });
      }
    }


    if (count > maxPicks) {
      e.range.setValue(e.oldValue !== undefined ? e.oldValue : '');
      safeAlert('Max ' + maxPicks + ' wagers per week already reached for week ' + week + '. Edit reverted.');
      return;
    }
  }


  const betType = betTypeForColumn(col);
  if (betType) handlePickLock(sheet, row, betType);
}


// ================================================================
// HELPERS — spreadsheet access, flags, TEST-copy guard, email delivery
// ================================================================


/** The spreadsheet, whether we're running from the menu, a trigger, or the web app. */
let SS_CACHE_ = null; // set from trigger events (onOpen/onEdit), which always know their spreadsheet
function getSS() {
  if (SS_CACHE_) return SS_CACHE_;
  let ss = null;
  try { ss = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { ss = null; }
  if (!ss) { try { ss = SpreadsheetApp.getActive(); } catch (e) { ss = null; } }
  if (ss) { SS_CACHE_ = ss; return ss; }
  let id = null;
  try { id = PropertiesService.getScriptProperties().getProperty('SS_ID'); } catch (e) { id = null; }
  if (!id) throw new Error('Spreadsheet not found. Open the sheet and run NFL Challenge → 1. Set up sheets once.');
  SS_CACHE_ = SpreadsheetApp.openById(id);
  return SS_CACHE_;
}


function rememberSpreadsheetId() {
  try {
    PropertiesService.getScriptProperties().setProperty('SS_ID', getSS().getId());
  } catch (e) { /* best effort */ }
}


function isTrue(v) {
  return v === true || String(v).trim().toUpperCase() === 'TRUE';
}


/** True for a TEST copy: Config TEST_MODE = TRUE, or the spreadsheet's name contains
 *  the word TEST. In test mode every email goes only to the person running it,
 *  and weekly automation can't be switched on. */
function isTestMode() {
  try {
    if (isTrue(getConfig().TEST_MODE)) return true;
    return /\bTEST\b/i.test(getSS().getName());
  } catch (e) {
    return false;
  }
}


/** Per-game pick lock (each game locks at its own kickoff). On unless Config says otherwise. */
function lockAtKickoffOn() {
  const v = getConfig().LOCK_AT_KICKOFF;
  return (v === undefined || v === '' || v === null) ? true : isTrue(v);
}


function escapeHtml_(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}


/** Single place every email leaves the script. In a TEST copy the message is
 *  redirected to whoever is running the script and labelled, so nothing can
 *  reach the real players. `label` names who it was meant for. */
function deliverEmail(to, subject, htmlBody, label) {
  let recipient = to;
  let subj = subject;
  let body = htmlBody;
  if (isTestMode()) {
    let me = '';
    try { me = Session.getEffectiveUser().getEmail(); } catch (e) { me = ''; }
    if (!me) {
      const p1 = getPlayers()[0];
      me = p1 ? p1.email : '';
    }
    recipient = me;
    subj = '[TEST → ' + label + '] ' + subject;
    body = '<p style="background:#fff3cd;border:1px solid #e6d28a;padding:8px;font:12px Arial,sans-serif;">' +
      'TEST copy: in the live sheet this email goes to <b>' + escapeHtml_(to) + '</b>.</p>' + htmlBody;
  }
  if (!recipient) {
    Logger.log('Email skipped (no recipient): ' + subject);
    return;
  }
  MailApp.sendEmail({ to: recipient, subject: subj, htmlBody: body });
}


// ================================================================
// PLAYER LINKS — each player gets a private, bookmarkable link.
// Tokens live in Script Properties (NOT in the sheet), so they aren't
// visible in the Config tab.
// ================================================================
function tokenKey_(p) { return 'PLAYER_' + p.index + '_TOKEN'; }
function getToken_(p) { return PropertiesService.getScriptProperties().getProperty(tokenKey_(p)) || ''; }
function setToken_(p, t) { PropertiesService.getScriptProperties().setProperty(tokenKey_(p), t); }
function newToken_() { return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''); }


/** Gives every player without a token a fresh one. Safe to call repeatedly. */
function ensurePlayerTokens() {
  getPlayers().forEach(function (p) {
    if (!getToken_(p)) setToken_(p, newToken_());
  });
}


function getPlayerByToken(token) {
  if (!token || String(token).length < 32) return null;
  const players = getPlayers();
  for (let i = 0; i < players.length; i++) {
    const t = getToken_(players[i]);
    if (t && t === String(token)) return players[i];
  }
  return null;
}


function requirePlayer_(token) {
  const p = getPlayerByToken(token);
  if (!p) throw new Error('This link is no longer valid. Ask for your current link.');
  return p;
}


/** The deployed web app's /exec URL: Config!WEB_APP_URL if filled in, else asked from Apps Script. */
function getWebAppUrl() {
  const fromConfig = String(getConfig().WEB_APP_URL || '').trim();
  if (fromConfig) return fromConfig;
  try { return ScriptApp.getService().getUrl() || ''; } catch (e) { return ''; }
}


function personalLink(p) {
  const base = getWebAppUrl();
  const t = getToken_(p);
  if (!base || !t) return '';
  return base + (base.indexOf('?') === -1 ? '?' : '&') + 't=' + t;
}


function showPlayerLinks() {
  ensureBaselineConfig();
  ensurePlayerTokens();
  const base = getWebAppUrl();
  if (!base) {
    safeAlert('No web app URL yet. In Apps Script: Deploy → New deployment → Web app (Execute as: Me, Access: Anyone). ' +
      'Then paste the URL ending in /exec into Config → WEB_APP_URL and run this again.');
    return;
  }
  const lines = getPlayers().map(function (p) { return p.name + ':\n' + personalLink(p); });
  let msg = 'Personal links — each one is private to that player:\n\n' + lines.join('\n\n');
  if (/\/dev(\?|$)/.test(base)) {
    msg += '\n\nNOTE: this is a /dev test URL, which only works for the script owner. Use the /exec URL from a real deployment.';
  }
  safeAlert(msg);
}


function emailEveryoneTheirLink() {
  ensureBaselineConfig();
  ensurePlayerTokens();
  if (!getWebAppUrl()) {
    safeAlert('No web app URL yet — deploy the web app and paste its /exec URL into Config → WEB_APP_URL first.');
    return;
  }
  if (!isTestMode()) {
    const ui = SpreadsheetApp.getUi();
    const ans = ui.alert('Email every player their personal link?', ui.ButtonSet.YES_NO);
    if (ans !== ui.Button.YES) return;
  }
  getPlayers().forEach(function (p) { emailPlayerLink_(p); });
  safeAlert(isTestMode() ? 'TEST copy: sent each player\'s link email to you only.' : 'Sent each player their link.');
}


function emailPlayerLink_(p) {
  const link = personalLink(p);
  if (!link) return;
  const html =
    '<div style="font-family:Arial,sans-serif;max-width:520px;">' +
    '<p style="font-size:17px;">🏈 <b>' + escapeHtml_(p.name) + ', here is your personal NFL Challenge picks link.</b></p>' +
    '<p><a href="' + link + '" style="display:inline-block;padding:16px 28px;background:#1155cc;color:#fff;' +
    'text-decoration:none;font-weight:bold;font-size:17px;border-radius:8px;">Open my picks →</a></p>' +
    '<p style="font-size:14px;">Bookmark it, or add it to your phone\'s home screen. ' +
    'It\'s yours alone — please don\'t forward it.</p>' +
    '<p style="font-size:13px;color:#555;">Spreadsheet: <a href="' + getSS().getUrl() + '">' + getSS().getUrl() + '</a></p>' +
    '</div>';
  deliverEmail(p.email, '🏈 Your NFL Challenge picks link', html, p.name);
}


/** Menu: issue a brand-new link for one player (the old one stops working immediately). */
function regeneratePlayerLink() {
  ensureBaselineConfig();
  ensurePlayerTokens();
  const ui = SpreadsheetApp.getUi();
  const names = getPlayers().map(function (p) { return p.name; }).join(', ');
  const resp = ui.prompt('Regenerate a link', 'Whose link? (' + names + ')', ui.ButtonSet.OK_CANCEL);
  if (resp.getSelectedButton() !== ui.Button.OK) return;
  const wanted = resp.getResponseText().trim().toLowerCase();
  const p = getPlayers().filter(function (x) { return x.name.toLowerCase() === wanted; })[0];
  if (!p) { safeAlert('No player named "' + resp.getResponseText().trim() + '".'); return; }
  setToken_(p, newToken_());
  const ans = ui.alert(p.name + '\'s old link no longer works. Email them the new one now?', ui.ButtonSet.YES_NO);
  if (ans === ui.Button.YES) {
    emailPlayerLink_(p);
    safeAlert('New link emailed to ' + (isTestMode() ? 'you (TEST copy)' : p.name) + '.');
  } else {
    safeAlert('New link for ' + p.name + ':\n' + personalLink(p));
  }
}


// ================================================================
// SHEET READERS (used by emails and the web app)
// ================================================================
function numOrNull_(v) {
  return (v === '' || v === null || v === undefined || isNaN(Number(v))) ? null : Number(v);
}


/** Every game for `week` from the Games tab, earliest kickoff first. Missing values are null. */
function readWeekGames(week) {
  const cache = CacheService.getScriptCache();
  const key = 'games:' + week;
  const hit = cache.get(key);
  if (hit) { try { return JSON.parse(hit); } catch (e) { /* fall through */ } }
  const games = readWeekGamesFromSheet_(week);
  try { cache.put(key, JSON.stringify(games), 300); } catch (e) { Logger.log('Games cache skipped: ' + e.message); }
  return games;
}


/** Clears cached game lists (after odds refresh). */
function clearGamesCache_() {
  const cfg = getConfig();
  const w = Number(cfg.CURRENT_WEEK) || 0;
  const keys = [];
  for (let i = Math.max(1, w - 2); i <= w + 2; i++) keys.push('games:' + i);
  CacheService.getScriptCache().removeAll(keys);
}


function readWeekGamesFromSheet_(week) {
  const sheet = getSS().getSheetByName(SHEETS.GAMES);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).getValues();
  const games = [];
  data.forEach(function (r) {
    if (String(r[GAMES_COL.WEEK - 1]) !== String(week)) return;
    const ts = r[GAMES_COL.KICKOFF_TS - 1];
    const k = r[GAMES_COL.KICKOFF - 1];
    games.push({
      id: r[GAMES_COL.GAME_ID - 1],
      awayTeam: r[GAMES_COL.AWAY_TEAM - 1],
      homeTeam: r[GAMES_COL.HOME_TEAM - 1],
      kickoffText: (k instanceof Date) ? Utilities.formatDate(k, TIME_ZONE, 'EEE, MMM d') : String(k),
      tsMs: (ts instanceof Date) ? ts.getTime() : null,
      mlAway: numOrNull_(r[GAMES_COL.ML_AWAY - 1]),
      mlHome: numOrNull_(r[GAMES_COL.ML_HOME - 1]),
      spreadAway: numOrNull_(r[GAMES_COL.SPREAD_AWAY - 1]),
      spreadAwayPrice: numOrNull_(r[GAMES_COL.SPREAD_AWAY_PRICE - 1]),
      spreadHome: numOrNull_(r[GAMES_COL.SPREAD_HOME - 1]),
      spreadHomePrice: numOrNull_(r[GAMES_COL.SPREAD_HOME_PRICE - 1]),
      total: numOrNull_(r[GAMES_COL.TOTAL - 1]),
      overPrice: numOrNull_(r[GAMES_COL.OVER_PRICE - 1]),
      underPrice: numOrNull_(r[GAMES_COL.UNDER_PRICE - 1])
    });
  });
  games.sort(function (a, b) {
    if (a.tsMs === null && b.tsMs === null) return 0;
    if (a.tsMs === null) return 1;
    if (b.tsMs === null) return -1;
    return a.tsMs - b.tsMs;
  });
  return games;
}


/** The player's rows for `week`: { byGame: {gameId: {row, bets:{ML,Spread,OU}}}, used, wagered }. */
function readPlayerBets_(player, week) {
  const out = { byGame: {}, used: 0, wagered: 0 };
  const sheet = getSS().getSheetByName(player.sheetName);
  if (!sheet || sheet.getLastRow() < 2) return out;
  const width = Math.max(sheet.getLastColumn(), PICKS_COL.OU_LOCKED_ODDS);
  const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues();
  data.forEach(function (row, i) {
    if (String(row[PICKS_COL.WEEK - 1]) !== String(week)) return;
    const rec = { row: i + 2, bets: {} };
    BET_TYPES.forEach(function (bt) {
      const lc = LOCK_COLS[bt];
      const pickText = row[PICK_COLS[bt] - 1];
      const wager = Number(row[WAGER_COLS[bt] - 1]);
      rec.bets[bt] = {
        pickText: (pickText === '' || pickText === null || pickText === undefined) ? '' : String(pickText),
        wager: wager > 0 ? round2(wager) : 0,
        lockedOdds: row[lc.odds - 1],
        lockedLine: lc.line ? row[lc.line - 1] : ''
      };
      if (rec.bets[bt].wager > 0) {
        out.used++;
        out.wagered += rec.bets[bt].wager;
      }
    });
    out.byGame[row[PICKS_COL.GAME_ID - 1]] = rec;
  });
  out.wagered = round2(out.wagered);
  return out;
}


// ================================================================
// MOBILE WEB APP
// Deploy: Deploy → New deployment → Web app → Execute as: Me, Access: Anyone.
// Each player opens their own link:  <web app URL>?t=<their token>
// The page reads/writes the same player tabs the sheet uses, so grading,
// History, odds locking and the wager cap all keep working unchanged.
// ================================================================
const DISPLAY_TZ = SCHEDULE_TIME_ZONE;
const BET_TYPES = ['ML', 'Spread', 'OU'];


function doGet(e) {
  if (e && e.parameter && e.parameter.act) return handleEmailAction_(e); // Approve / Decline buttons in emails
  const token = (e && e.parameter && e.parameter.t) ? String(e.parameter.t) : '';
  const player = getPlayerByToken(token);
  if (!player) {
    return HtmlService.createHtmlOutput(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<body style="font-family:system-ui,sans-serif;padding:32px;max-width:420px;margin:auto;line-height:1.5">' +
      '<h2>Link not recognized</h2><p>This picks link is missing or no longer valid. Ask for your current link.</p></body>'
    ).setTitle('NFL Challenge');
  }
  const t = HtmlService.createTemplateFromFile('Picks');
  t.token = token;
  t.playerName = player.name;
  return t.evaluate()
    .setTitle('NFL Challenge — ' + player.name)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}


// ---- pure helpers (no spreadsheet access; unit-tested offline) ----


/** Dollars won per $1 staked at American odds. */
function paysOut_(odds) {
  const o = Number(odds);
  return o > 0 ? o / 100 : 100 / Math.abs(o);
}


/** The line + price currently offered for one side of one bet, or null if not posted. */
function currentFor_(game, betType, side) {
  if (betType === 'ML') {
    const price = side === 'Away' ? game.mlAway : game.mlHome;
    return price === null ? null : { line: null, price: price };
  }
  if (betType === 'Spread') {
    const away = side === 'Away';
    const line = away ? game.spreadAway : game.spreadHome;
    const price = away ? game.spreadAwayPrice : game.spreadHomePrice;
    return (line === null || price === null) ? null : { line: line, price: price };
  }
  const price = side === 'Over' ? game.overPrice : game.underPrice;
  return (game.total === null || price === null) ? null : { line: game.total, price: price };
}


/** Pick-cell text in exactly the format the sheet's dropdowns use. */
function buildPickText_(game, betType, side, cur) {
  const team = side === 'Away' ? game.awayTeam : game.homeTeam;
  if (betType === 'ML') return team + ' (' + formatOdds(cur.price) + ')';
  if (betType === 'Spread') return team + ' ' + formatSpread(cur.line) + ' (' + formatOdds(cur.price) + ')';
  return side + ' ' + cur.line + ' (' + formatOdds(cur.price) + ')';
}


function sideOf_(pickText, game, betType) {
  return resolvePickSide(pickText, { awayTeam: game.awayTeam, homeTeam: game.homeTeam }, betType);
}


/** Compares a locked bet with what's offered now for the SAME side.
 *  Returns null if nothing changed, else {direction:'better'|'worse'|'mixed', deltaText}.
 *  Spread: more points is better for the side you hold. Over: a lower total is better.
 *  Under: a higher total is better. Moneyline (and price-only moves): bigger payout is better. */
function computeMovement_(betType, side, lockedLine, lockedOdds, cur) {
  if (!cur || lockedOdds === '' || lockedOdds === null || lockedOdds === undefined) return null;
  const lo = Number(lockedOdds);
  const co = Number(cur.price);
  let pointsBetter = 0;
  if (betType !== 'ML') {
    const ll = Number(lockedLine);
    const cl = Number(cur.line);
    if (isFinite(ll) && isFinite(cl) && lockedLine !== '' && lockedLine !== null) {
      pointsBetter = (betType === 'Spread') ? (cl - ll) : (side === 'Over' ? (ll - cl) : (cl - ll));
    }
  }
  const lineChanged = pointsBetter !== 0;
  const priceChanged = lo !== co;
  if (!lineChanged && !priceChanged) return null;


  const priceDiff = paysOut_(co) - paysOut_(lo);
  const lineBetter = pointsBetter > 0;
  const priceBetter = priceDiff > 0;
  let direction;
  if (lineChanged && priceChanged && lineBetter !== priceBetter) direction = 'mixed';
  else direction = (lineChanged ? lineBetter : priceBetter) ? 'better' : 'worse';


  const parts = [];
  if (lineChanged) {
    const pts = Math.round(Math.abs(pointsBetter) * 10) / 10;
    parts.push(pts + ' pt' + (pts === 1 ? '' : 's') + ' ' + (lineBetter ? 'better' : 'worse') + ' for you');
  }
  if (priceChanged) {
    parts.push((lineChanged ? 'price ' : 'payout ') + formatOdds(lo) + ' → ' + formatOdds(co));
  }
  return { direction: direction, deltaText: parts.join(' · ') };
}


function validationGame_(g) {
  const b = function (v) { return v === null ? '' : v; };
  return {
    awayTeam: g.awayTeam, homeTeam: g.homeTeam,
    mlAway: b(g.mlAway), mlHome: b(g.mlHome),
    spreadAway: b(g.spreadAway), spreadAwayPrice: b(g.spreadAwayPrice),
    spreadHome: b(g.spreadHome), spreadHomePrice: b(g.spreadHomePrice),
    total: b(g.total), overPrice: b(g.overPrice), underPrice: b(g.underPrice)
  };
}


// ---- data for the page ----


/** Everything the page needs in one call. */
function getBoardData(token) {
  const player = requirePlayer_(token);
  const cfg = getConfig();
  const week = cfg.CURRENT_WEEK;
  const max = Number(cfg.PICKS_PER_PLAYER) || 3;
  const lockOn = lockAtKickoffOn();
  const now = Date.now();
  const games = readWeekGames(week);
  const mine = readPlayerBets_(player, week);
  let movedCount = 0;


  const outGames = games.map(function (g) {
    const rec = mine.byGame[g.id];
    const started = lockOn && g.tsMs !== null && now >= g.tsMs;
    const og = {
      id: g.id, away: g.awayTeam, home: g.homeTeam, tsMs: g.tsMs, started: started,
      timeLabel: g.tsMs !== null ? Utilities.formatDate(new Date(g.tsMs), DISPLAY_TZ, 'h:mm a z') : '',
      dayLabel: g.tsMs !== null ? Utilities.formatDate(new Date(g.tsMs), DISPLAY_TZ, 'EEEE, MMM d') : g.kickoffText,
      markets: { ML: null, Spread: null, OU: null }, bets: { ML: null, Spread: null, OU: null },
      anyBet: false, anyMoved: false
    };


    if (g.mlAway !== null && g.mlHome !== null) {
      og.markets.ML = { options: [
        { side: 'Away', label: g.awayTeam, lineText: '', priceText: formatOdds(g.mlAway) },
        { side: 'Home', label: g.homeTeam, lineText: '', priceText: formatOdds(g.mlHome) }
      ] };
    }
    if (g.spreadAway !== null && g.spreadHome !== null && g.spreadAwayPrice !== null && g.spreadHomePrice !== null) {
      og.markets.Spread = { options: [
        { side: 'Away', label: g.awayTeam, lineText: formatSpread(g.spreadAway), priceText: formatOdds(g.spreadAwayPrice) },
        { side: 'Home', label: g.homeTeam, lineText: formatSpread(g.spreadHome), priceText: formatOdds(g.spreadHomePrice) }
      ] };
    }
    if (g.total !== null && g.overPrice !== null && g.underPrice !== null) {
      og.markets.OU = { options: [
        { side: 'Over', label: 'Over', lineText: String(g.total), priceText: formatOdds(g.overPrice) },
        { side: 'Under', label: 'Under', lineText: String(g.total), priceText: formatOdds(g.underPrice) }
      ] };
    }


    BET_TYPES.forEach(function (bt) {
      const b = rec ? rec.bets[bt] : null;
      if (!b || !(b.wager > 0) || !b.pickText) return;
      const side = sideOf_(b.pickText, g, bt);
      const hasLock = !(b.lockedOdds === '' || b.lockedOdds === null || b.lockedOdds === undefined);
      const bet = { pickText: b.pickText, side: side, wager: b.wager, locked: hasLock, movement: null };
      if (hasLock && side) {
        const cur = currentFor_(g, bt, side);
        const mv = computeMovement_(bt, side, b.lockedLine, b.lockedOdds, cur);
        if (mv) {
          mv.nowText = buildPickText_(g, bt, side, cur);
          bet.movement = mv;
          og.anyMoved = true;
          movedCount++;
        }
      }
      og.bets[bt] = bet;
      og.anyBet = true;
    });
    return og;
  });


  return {
    playerName: player.name, week: week, max: max, used: mine.used, wagered: mine.wagered,
    lockOn: lockOn, movedCount: movedCount, games: outGames, serverNow: now
  };
}


// ---- actions from the page ----


/** Place or change one bet. `relock` re-locks at today's line (the "Update" button). */
function saveBet(token, gameId, betType, side, wager, relock) {
  const player = requirePlayer_(token);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    writeBet_(player, gameId, betType, side, wager, !!relock);
  } finally {
    lock.releaseLock();
  }
  return getBoardData(token);
}


function removeBet(token, gameId, betType) {
  const player = requirePlayer_(token);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    clearBet_(player, gameId, betType);
  } finally {
    lock.releaseLock();
  }
  return getBoardData(token);
}


function findGameOrThrow_(week, gameId) {
  const g = readWeekGames(week).filter(function (x) { return String(x.id) === String(gameId); })[0];
  if (!g) throw new Error('That game isn\'t on this week\'s slate.');
  if (lockAtKickoffOn() && g.tsMs !== null && Date.now() >= g.tsMs) {
    throw new Error('This game has kicked off — its picks are locked.');
  }
  return g;
}


function findPickRow_(sheet, gameId) {
  if (sheet.getLastRow() < 2) return -1;
  const ids = sheet.getRange(2, PICKS_COL.GAME_ID, sheet.getLastRow() - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(gameId)) return i + 2;
  }
  return -1;
}


function writeBet_(player, gameId, betType, side, wager, relock) {
  if (BET_TYPES.indexOf(betType) === -1) throw new Error('Unknown bet type.');
  const validSides = betType === 'OU' ? ['Over', 'Under'] : ['Away', 'Home'];
  if (validSides.indexOf(side) === -1) throw new Error('Pick a side first.');


  const w = Number(wager);
  if (!isFinite(w) || w <= 0) throw new Error('Enter a wager above $0.');
  if (w > 1000000000) throw new Error('That wager is too large.');
  const amount = round2(w);


  const cfg = getConfig();
  const week = cfg.CURRENT_WEEK;
  const max = Number(cfg.PICKS_PER_PLAYER) || 3;
  const game = findGameOrThrow_(week, gameId);
  const cur = currentFor_(game, betType, side);
  if (!cur) throw new Error('Lines for that bet aren\'t posted yet.');


  const sheet = getSS().getSheetByName(player.sheetName);
  if (!sheet) throw new Error('Your picks tab is missing.');
  const row = findPickRow_(sheet, gameId);
  if (row === -1) throw new Error('That game isn\'t on your picks tab yet — try again after the next refresh.');


  const mine = readPlayerBets_(player, week);
  const rec = mine.byGame[gameId];
  const existing = rec ? rec.bets[betType] : null;
  const isExisting = !!(existing && existing.wager > 0 && existing.pickText);


  let othersUsed = 0;
  Object.keys(mine.byGame).forEach(function (gid) {
    BET_TYPES.forEach(function (bt) {
      if (String(gid) === String(gameId) && bt === betType) return;
      if (mine.byGame[gid].bets[bt].wager > 0) othersUsed++;
    });
  });
  if (!isExisting && othersUsed >= max) {
    throw new Error('You\'ve already placed all ' + max + ' wagers this week. Remove one to place another.');
  }


  const available = availableToWager_(player, gameId, betType);
  if (amount > available + 0.004) {
    throw new Error('That\'s more than you have available ($' + Math.max(0, available).toFixed(2) + ' after your other open bets).');
  }


  const hasLock = isExisting && !(existing.lockedOdds === '' || existing.lockedOdds === null || existing.lockedOdds === undefined);
  const existingSide = isExisting ? sideOf_(existing.pickText, game, betType) : null;
  const keepLock = hasLock && existingSide === side && !relock;


  const lc = LOCK_COLS[betType];
  if (!keepLock) {
    const cell = sheet.getRange(row, PICK_COLS[betType]);
    cell.clearDataValidations();
    cell.setValue(buildPickText_(game, betType, side, cur));
    sheet.getRange(row, lc.odds).setValue(cur.price);
    if (lc.line) sheet.getRange(row, lc.line).setValue(cur.line);
  }
  sheet.getRange(row, WAGER_COLS[betType]).setValue(amount);
  SpreadsheetApp.flush();
}


function clearBet_(player, gameId, betType) {
  if (BET_TYPES.indexOf(betType) === -1) throw new Error('Unknown bet type.');
  const cfg = getConfig();
  const game = findGameOrThrow_(cfg.CURRENT_WEEK, gameId);
  const sheet = getSS().getSheetByName(player.sheetName);
  if (!sheet) throw new Error('Your picks tab is missing.');
  const row = findPickRow_(sheet, gameId);
  if (row === -1) return;
  const lc = LOCK_COLS[betType];
  sheet.getRange(row, PICK_COLS[betType]).clearContent();
  sheet.getRange(row, WAGER_COLS[betType]).clearContent();
  sheet.getRange(row, lc.odds).clearContent();
  if (lc.line) sheet.getRange(row, lc.line).clearContent();
  applyPickValidation(sheet, row, validationGame_(game)); // bring the sheet dropdown back
  SpreadsheetApp.flush();
}


// ================================================================
// PLAYER COLORS, HIDDEN PLAYER TABS, AND THE "THIS WEEK" TAB
// ================================================================
const PLAYER_COLORS = ['#cfe2ff', '#ffe0b8', '#d4f0d4', '#f1d6f7', '#fff0a8', '#cdeeee'];
function playerColor_(p) { return PLAYER_COLORS[(p.index - 1) % PLAYER_COLORS.length]; }


/** History: each player's rows get their own background color; Win/Loss text is green/red. */
function applyHistoryColors() {
  const sheet = getSS().getSheetByName(SHEETS.HISTORY);
  if (!sheet) return;
  const area = sheet.getRange(2, 1, 1000, HISTORY_HEADER.length);
  const rules = [];
  const outcomeRange = sheet.getRange(2, 10, 1000, 1);
  rules.push(SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('Win')
    .setFontColor('#0b7a35').setBold(true).setRanges([outcomeRange]).build());
  rules.push(SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('Loss')
    .setFontColor('#c0352b').setBold(true).setRanges([outcomeRange]).build());
  getPlayers().forEach(function (p) {
    const safe = String(p.name).replace(/"/g, '""');
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=$B2="' + safe + '"')
      .setBackground(playerColor_(p)).setRanges([area]).build());
  });
  sheet.setConditionalFormatRules(rules);
}


/** Player tabs hold the live picks (the web page and grading use them) but stay hidden. */
function applyPlayerTabVisibility() {
  const hide = String(getConfig().HIDE_PLAYER_TABS).toUpperCase() !== 'FALSE';
  const ss = getSS();
  getPlayers().forEach(function (p) {
    const sh = ss.getSheetByName(p.sheetName);
    if (!sh) return;
    try {
      if (hide && !sh.isSheetHidden()) sh.hideSheet();
      if (!hide && sh.isSheetHidden()) sh.showSheet();
    } catch (e) { Logger.log('Tab visibility: ' + e.message); }
  });
}


/** Menu: flip player tabs between hidden and visible (for troubleshooting). */
function togglePlayerTabs() {
  const sheet = getSS().getSheetByName(SHEETS.CONFIG);
  const data = sheet.getDataRange().getValues();
  const nowHidden = String(getConfig().HIDE_PLAYER_TABS).toUpperCase() !== 'FALSE';
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] === 'HIDE_PLAYER_TABS') sheet.getRange(i + 1, 2).setValue(nowHidden ? 'FALSE' : 'TRUE');
  }
  applyPlayerTabVisibility();
  safeAlert('Player tabs are now ' + (nowHidden ? 'visible' : 'hidden') + '. (Picks stay private only while hidden.)');
}


/** Everyone's picks for the current week, one row per game. A game's picks stay
 *  hidden until that game kicks off, so nobody sees another player's pick early.
 *  Pure formatting of data from the player tabs; runs every 15 minutes. */
function updateThisWeek() {
  const ss = getSS();
  const sheet = ss.getSheetByName(SHEETS.THIS_WEEK) || ss.insertSheet(SHEETS.THIS_WEEK);
  const cfg = getConfig();
  const week = cfg.CURRENT_WEEK;
  const players = getPlayers();
  const games = readWeekGames(week);
  const now = Date.now();
  const revealAll = !lockAtKickoffOn(); // no kickoff lock means no timing to reveal on


  const header = ['Kickoff (MT)', 'Game'].concat(players.map(function (p) { return p.name; }));
  const mine = players.map(function (p) { return readPlayerBets_(p, week); });


  const rows = games.map(function (g) {
    const started = g.tsMs !== null && now >= g.tsMs;
    const when = g.tsMs !== null ? Utilities.formatDate(new Date(g.tsMs), SCHEDULE_TIME_ZONE, 'EEE h:mm a') : g.kickoffText;
    const row = [when, g.awayTeam + ' @ ' + g.homeTeam];
    players.forEach(function (p, i) {
      if (!(started || revealAll)) { row.push('🔒 hidden until kickoff'); return; }
      const rec = mine[i].byGame[g.id];
      const lines = [];
      if (rec) {
        BET_TYPES.forEach(function (bt) {
          const b = rec.bets[bt];
          if (b && b.wager > 0 && b.pickText) {
            lines.push((bt === 'OU' ? 'O/U' : bt === 'Spread' ? 'SPR' : 'ML') + ' ' + b.pickText + ' · $' + round2(b.wager).toFixed(2));
          }
        });
      }
      row.push(lines.length ? lines.join('\n') : '—');
    });
    return row;
  });


  sheet.clear();
  sheet.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold').setFontSize(12);
  players.forEach(function (p, i) { sheet.getRange(1, 3 + i).setBackground(playerColor_(p)); });
  if (rows.length) {
    sheet.getRange(2, 1, rows.length, header.length).setValues(rows).setWrap(true).setVerticalAlignment('top');
  }
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(2);
  sheet.setHiddenGridlines(true);
  sheet.setColumnWidth(1, 110);
  sheet.setColumnWidth(2, 210);
  for (let i = 0; i < players.length; i++) sheet.setColumnWidth(3 + i, 230);
  sheet.getRange(rows.length + 3, 1).setValue('Week ' + week + ' · picks appear here once each game kicks off · updated ' +
    Utilities.formatDate(new Date(), SCHEDULE_TIME_ZONE, 'EEE h:mm a z')).setFontColor('#666666').setFontStyle('italic');
  try { announceKickoffs_(); } catch (e) { Logger.log('Kickoff chat post: ' + e.message); }
}


/** Turns gridlines off on every tab (including hidden player tabs). Safe to repeat. */
function hideGridlinesEverywhere() {
  getSS().getSheets().forEach(function (sh) {
    try { sh.setHiddenGridlines(true); } catch (e) { Logger.log('Gridlines: ' + sh.getName() + ': ' + e.message); }
  });
}