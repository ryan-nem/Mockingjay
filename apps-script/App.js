// ================================================================
// MOCKINGJAY APP API (Round 1)
// The Home Screen app on GitHub Pages talks to this script with POST
// requests. Every request carries the player's private link token and
// is checked here, on the server. The old picks page (doGet) keeps
// working unchanged until everyone has switched.
//
// Add this as a new script file named "App" (Files → + → Script).
// Deploy: Deploy → Manage deployments → edit the existing web app →
// Version: New version → Deploy. The /exec URL stays the same.
// ================================================================


const APP_DEFAULT_URL = 'https://ryan-nem.github.io/Mockingjay/';
const STANDINGS_CACHE_KEY = 'standings:v1';


/** Entry point for the app. Body is JSON: {action, token, ...}. */
function doPost(e) {
  let out;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    out = { ok: true, data: handleApi_(req) };
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out))
    .setMimeType(ContentService.MimeType.JSON);
}


function handleApi_(req) {
  const action = String(req.action || '');
  const token = String(req.token || '');
  const pub = handlePublicApi_(action, req); // joining and "lost your link" only
  if (pub !== null) return pub;
  const player = requirePlayer_(token); // every other action needs a valid private link
  touchLastSeen_(player);
  if (req.tz) { try { saveTimeZone_(player, req.tz); } catch (e) { Logger.log('Time zone: ' + e.message); } }
  const social = handleSocialApi_(action, req, player);
  if (social !== undefined) return social;
  const fb = handleFirebaseApi_(action, req, player);
  if (fb !== undefined) return fb;


  if (action === 'bootstrap') return appBootstrap_(player, token);


  if (action === 'save') {
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      writeBet_(player, req.gameId, req.betType, req.side, req.wager, !!req.relock);
    } finally { lock.releaseLock(); }
    return appBootstrap_(player, token, { skipStandings: true });
  }


  if (action === 'remove') {
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      clearBet_(player, req.gameId, req.betType);
    } finally { lock.releaseLock(); }
    return appBootstrap_(player, token, { skipStandings: true });
  }


  if (action === 'standings') return cachedStandings_();


  throw new Error('Unknown request.');
}


/** Everything the app shows, in one round trip. */
function appBootstrap_(player, token, opts) {
  opts = opts || {};
  const board = getBoardData(token);
  const week = Number(board.week);
  const out = {
    player: player.name,
    week: week,
    weekLabel: weekLabel_(week),
    board: board,
    funds: fundsFor_(player),
    isAdmin: isAdmin_(player),
    me: myProfileState_(player),
    profilesVersion: profilesVersion_(),
    thisWeek: thisWeekFor_(player, week),
    chat: fbClientInfo_(),
    serverNow: Date.now()
  };
  if (!opts.skipStandings) out.standings = cachedStandings_();
  return out;
}


// ---------------- week labels (playoffs) ----------------


/** Regular season weeks 1-18, then the playoff rounds. The week numbers come
 *  from SEASON_START_DATE (Tuesday Sep 8, 2026): Wild Card weekend lands in
 *  week 19 and the Super Bowl (Feb 14, 2027) in week 23. */
function weekLabel_(week) {
  const w = Number(week);
  const labels = { 19: 'Wild Card', 20: 'Divisional Round', 21: 'Conference Championships', 22: 'Super Bowl break', 23: 'Super Bowl' };
  return labels[w] || ('Week ' + w);
}


// ---------------- bankroll and available funds ----------------


/** History net for one player, plus every open (ungraded) wager they have. */
function bankrollParts_(player) {
  const cfg = getConfig();
  const start = Number(cfg.STARTING_BANKROLL) || 10000;
  const history = getHistoryRows();
  let net = 0;
  const graded = new Set();
  history.forEach(function (r) {
    if (String(r[1]) !== player.name) return;
    net += Number(r[10]) || 0;
    graded.add(String(r[2]) + '|' + String(r[4]));
  });
  const open = [];
  const sheet = getSS().getSheetByName(player.sheetName);
  if (sheet && sheet.getLastRow() > 1) {
    const width = Math.max(sheet.getLastColumn(), PICKS_COL.OU_LOCKED_ODDS);
    const data = sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues();
    data.forEach(function (row) {
      const gameId = String(row[PICKS_COL.GAME_ID - 1]);
      BET_TYPES.forEach(function (bt) {
        const w = Number(row[WAGER_COLS[bt] - 1]);
        const pick = row[PICK_COLS[bt] - 1];
        if (!(w > 0) || !pick) return;
        if (graded.has(gameId + '|' + bt)) return;
        open.push({ gameId: gameId, betType: bt, wager: round2(w) });
      });
    });
  }
  return { start: start, net: round2(net), open: open };
}


/** Pure: how much a player can put on one bet. A bet being changed doesn't count against itself. */
function computeAvailable_(start, net, open, gameId, betType) {
  const bankroll = start + net;
  let tied = 0;
  open.forEach(function (o) {
    if (String(o.gameId) === String(gameId) && o.betType === betType) return;
    tied += o.wager;
  });
  return Math.round((bankroll - tied) * 100) / 100;
}


function availableToWager_(player, gameId, betType) {
  const parts = bankrollParts_(player);
  return computeAvailable_(parts.start, parts.net, parts.open, gameId, betType);
}


function fundsFor_(player) {
  const parts = bankrollParts_(player);
  const openTotal = parts.open.reduce(function (s, o) { return s + o.wager; }, 0);
  const bankroll = round2(parts.start + parts.net);
  return { start: parts.start, bankroll: bankroll, open: round2(openTotal), available: round2(bankroll - openTotal) };
}


// ---------------- This Week ----------------


/** My wagers for the week with status, plus everyone's picks for games that
 *  have kicked off (blind picks: nothing is revealed before kickoff). */
function thisWeekFor_(viewer, week) {
  const players = getPlayers();
  const games = readWeekGames(week);
  const now = Date.now();
  const revealAll = !lockAtKickoffOn();
  const results = {};
  getHistoryRows().forEach(function (r) {
    if (String(r[0]) !== String(week)) return;
    results[String(r[1]) + '|' + String(r[2]) + '|' + String(r[4])] = { outcome: String(r[9]), net: round2(Number(r[10]) || 0) };
  });
  const betsBy = {};
  players.forEach(function (p) { betsBy[p.name] = readPlayerBets_(p, week); });


  const out = { mine: [], games: [] };
  games.forEach(function (g) {
    const started = g.tsMs !== null && now >= g.tsMs;
    const label = g.awayTeam + ' @ ' + g.homeTeam;
    const when = g.tsMs !== null ? Utilities.formatDate(new Date(g.tsMs), DISPLAY_TZ, 'EEE h:mm a') : g.kickoffText;
    const entry = { id: g.id, matchup: label, away: g.awayTeam, home: g.homeTeam, when: when, tsMs: g.tsMs, started: started, picks: [] };


    players.forEach(function (p) {
      const rec = betsBy[p.name].byGame[g.id];
      if (!rec) return;
      BET_TYPES.forEach(function (bt) {
        const b = rec.bets[bt];
        if (!b || !(b.wager > 0) || !b.pickText) return;
        const res = results[p.name + '|' + g.id + '|' + bt] || null;
        const odds = Number(b.lockedOdds);
        const toWin = isFinite(odds) && odds !== 0 ? round2(b.wager * paysOut_(odds)) : null;
        const status = res ? res.outcome.toLowerCase() : (started ? 'live' : 'locked');
        const item = { player: p.name, betType: bt, pickText: b.pickText, wager: b.wager, toWin: toWin, status: status, net: res ? res.net : null };
        if (p.name === viewer.name) out.mine.push(Object.assign({ gameId: g.id, matchup: label, when: when, tsMs: g.tsMs }, item));
        if (started || revealAll) entry.picks.push(item);
      });
    });
    entry.hiddenCount = (started || revealAll) ? 0 : players.filter(function (p) {
      const rec = betsBy[p.name].byGame[g.id];
      return p.name !== viewer.name && rec && BET_TYPES.some(function (bt) { return rec.bets[bt].wager > 0; });
    }).length;
    out.games.push(entry);
  });
  return out;
}


// ---------------- Standings (cached) ----------------


/** Standings for everyone. Uses Standings.gs' computeStandings_, cached until
 *  the next grading run so the Standings and Stats tabs open instantly. */
function cachedStandings_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get(STANDINGS_CACHE_KEY);
  if (hit) { try { return JSON.parse(hit); } catch (e) { /* recompute */ } }
  const rows = getHistoryRows();
  const names = getPlayers().map(function (p) { return p.name; });
  const start = Number(getConfig().STARTING_BANKROLL) || 10000;
  const data = computeStandings_(rows, names, start);
  data.updated = Utilities.formatDate(new Date(), SCHEDULE_TIME_ZONE, 'EEE MMM d, h:mm a');
  data.updatedMs = Date.now(); // the app shows this in the phone's own time zone
  data.weekLabels = {};
  (data.weeks || []).forEach(function (w) { data.weekLabels[w] = weekLabel_(w); });
  try { cache.put(STANDINGS_CACHE_KEY, JSON.stringify(data), 21600); } catch (e) { Logger.log('Standings cache skipped: ' + e.message); }
  return data;
}


function clearStandingsCache_() {
  CacheService.getScriptCache().remove(STANDINGS_CACHE_KEY);
}


// ---------------- Odds API key in Script Properties ----------------


/** The key lives in Script Properties; the Config cell is a fallback for older setups. */
function getOddsApiKey_() {
  const fromProps = PropertiesService.getScriptProperties().getProperty('ODDS_API_KEY');
  if (fromProps) return fromProps;
  const v = String(getConfig().ODDS_API_KEY || '').trim();
  return (v && v.indexOf('Script Properties') === -1) ? v : '';
}


/** Menu: copies the key out of the Config tab into Script Properties and blanks the cell. */
function moveApiKeyToProperties() {
  const sheet = getSS().getSheetByName(SHEETS.CONFIG);
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] !== 'ODDS_API_KEY') continue;
    const v = String(data[i][1] || '').trim();
    if (v && v.indexOf('Script Properties') === -1) {
      PropertiesService.getScriptProperties().setProperty('ODDS_API_KEY', v);
    }
    if (!PropertiesService.getScriptProperties().getProperty('ODDS_API_KEY')) {
      safeAlert('No key found to move. Paste your Odds API key into Config › ODDS_API_KEY first, then run this again.');
      return;
    }
    sheet.getRange(i + 1, 2).setValue('(stored in Script Properties)');
    safeAlert('Done. The Odds API key is now in Script Properties and no longer visible in the Sheet.\n\n' +
      'Next: create a new key at the-odds-api.com (the old one was visible in the Sheet), paste it into Config › ODDS_API_KEY, and run this menu item again.');
    return;
  }
  safeAlert('Config has no ODDS_API_KEY row.');
}


// ---------------- personal app links ----------------


function getAppUrl_() {
  const v = String(getConfig().APP_URL || '').trim();
  return v || APP_DEFAULT_URL;
}


function personalAppLink(p) {
  const t = getToken_(p);
  if (!t) return '';
  const base = getAppUrl_();
  return base + (base.indexOf('?') === -1 ? '?' : '&') + 't=' + t;
}


/** Menu: shows each player's link to the new Mockingjay app. */
function showAppLinks() {
  ensurePlayerTokens();
  const lines = getPlayers().map(function (p) { return p.name + ':\n' + personalAppLink(p); });
  const html = HtmlService.createHtmlOutput(
    '<div style="font-family:Arial,sans-serif;font-size:13px;line-height:1.5">' +
    '<p>Each link is private. Open yours on your phone, then add it to your Home Screen.</p>' +
    lines.map(function (l) { return '<p style="word-break:break-all">' + escapeHtml_(l).replace('\n', '<br>') + '</p>'; }).join('') +
    '</div>'
  ).setWidth(520).setHeight(360);
  SpreadsheetApp.getUi().showModalDialog(html, 'Mockingjay app links');
}