// ================================================================
// MOCKINGJAY ROUND 2B: chat, push notifications and device time zones.
// Add as a new script file named "Firebase". Uses App.gs, Social.gs, Code.gs.
//
// How it fits together:
//  - Chat messages live in Firestore (project mockingjay-ce27e). Phones
//    read and write them directly; Firestore's security rules decide
//    who can do what.
//  - This script vouches for each player: it checks the private link and
//    hands the app a short-lived Firebase sign-in token for that player.
//  - This script sends every push notification (Firebase Cloud Messaging)
//    and posts the automatic chat messages (picks revealed, bets graded,
//    new players).
//  - Both need the Firebase service account key, which only lives in Script
//    Properties (FIREBASE_SERVICE_ACCOUNT). Paste it with the menu item
//    "Set up chat + notifications". Never put it in the Sheet or a file.
// Nothing here runs until the key is saved, so installing this file is safe.
// ================================================================


const FB_PROJECT = 'mockingjay-ce27e';
const FB_SA_PROP = 'FIREBASE_SERVICE_ACCOUNT';
const FB_SYSTEM_UID = 'mockingjay';
const FB_SCOPES = 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging';
const FB_ANNOUNCED_PROP = 'FB_ANNOUNCED_GAMES';
const TZ_COL = 8; // Profiles column H


// ---------------- routing (called from App.gs) ----------------


/** Firebase-related actions for a signed-in player. Undefined when not one of these. */
function handleFirebaseApi_(action, req, player) {
  if (action === 'firebase.token') {
    if (!fbReady_()) throw new Error('Chat isn\'t switched on yet.');
    return { token: fbCustomToken_(fbUid_(player)), uid: fbUid_(player) };
  }
  if (action === 'chat.notify') return chatNotify_(player, req.id);
  if (action === 'push.test') {
    const n = pushToPlayers_([player.name], { title: 'Mockingjay', body: 'Notifications are working. 🏈', tag: 'test', url: './' });
    return { sent: n, message: n ? 'Test sent. It should arrive in a few seconds.' : 'No phone is registered for notifications yet. Turn them on in the app first.' };
  }
  return undefined;
}


/** What the app needs to know at startup. */
function fbClientInfo_() {
  return { enabled: fbReady_() };
}


/** Firebase user id for a player. Player names are unique (they are tab names). */
function fbUid_(player) { return String(player.name); }


// ---------------- service account and tokens ----------------


function fbServiceAccount_() {
  const raw = PropertiesService.getScriptProperties().getProperty(FB_SA_PROP);
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw);
    return (sa && sa.client_email && sa.private_key) ? sa : null;
  } catch (e) { return null; }
}
function fbReady_() { return !!fbServiceAccount_(); }

function b64url_(x) { return Utilities.base64EncodeWebSafe(x).replace(/=+$/, ''); }

function fbSignJwt_(payload, sa) {
  const input = b64url_(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64url_(JSON.stringify(payload));
  const sig = Utilities.computeRsaSha256Signature(input, sa.private_key);
  return input + '.' + b64url_(sig);
}

/** A Firebase Auth custom token (valid 1 hour) that signs the app in as this player. */
function fbCustomToken_(uid) {
  const sa = fbServiceAccount_();
  if (!sa) throw new Error('Chat isn\'t switched on yet.');
  const now = Math.floor(Date.now() / 1000);
  return fbSignJwt_({
    iss: sa.client_email, sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now, exp: now + 3600, uid: uid
  }, sa);
}

/** OAuth access token for Firestore + FCM, cached for 55 minutes. */
function fbAccessToken_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('fb:access');
  if (hit) return hit;
  const sa = fbServiceAccount_();
  if (!sa) throw new Error('Firebase service account not set.');
  const now = Math.floor(Date.now() / 1000);
  const jwt = fbSignJwt_({ iss: sa.client_email, scope: FB_SCOPES, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, sa);
  const resp = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post', muteHttpExceptions: true,
    payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }
  });
  if (resp.getResponseCode() !== 200) throw new Error('Firebase sign-in failed: ' + resp.getContentText().slice(0, 200));
  const tok = JSON.parse(resp.getContentText()).access_token;
  cache.put('fb:access', tok, 3300);
  return tok;
}


// ---------------- Firestore REST ----------------


function fsBase_() { return 'https://firestore.googleapis.com/v1/projects/' + FB_PROJECT + '/databases/(default)/documents/'; }

function fsFetch_(method, url, body) {
  const opts = { method: method, muteHttpExceptions: true, contentType: 'application/json', headers: { Authorization: 'Bearer ' + fbAccessToken_() } };
  if (body) opts.payload = JSON.stringify(body);
  const resp = UrlFetchApp.fetch(url, opts);
  const code = resp.getResponseCode();
  if (code === 404) return null;
  if (code >= 300) throw new Error('Firestore ' + code + ': ' + resp.getContentText().slice(0, 300));
  const txt = resp.getContentText();
  return txt ? JSON.parse(txt) : {};
}

/** Plain JS value → Firestore Value. */
function toFs_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFs_) } };
  if (typeof v === 'object') return { mapValue: { fields: toFsFields_(v) } };
  return { stringValue: String(v) };
}
function toFsFields_(obj) {
  const f = {};
  Object.keys(obj).forEach(function (k) { f[k] = toFs_(obj[k]); });
  return f;
}
/** Firestore Value → plain JS value (timestamps become Date). */
function fromFs_(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFs_);
  if ('mapValue' in v) return fromFsFields_(v.mapValue.fields || {});
  return null;
}
function fromFsFields_(fields) {
  const o = {};
  Object.keys(fields || {}).forEach(function (k) { o[k] = fromFs_(fields[k]); });
  return o;
}


// ---------------- chat ----------------


/** Posts an automatic message (from "Mockingjay") to the league chat. */
function postSystemMessage_(text) {
  if (!fbReady_() || !text) return false;
  fsFetch_('post', fsBase_() + 'messages', {
    fields: toFsFields_({ uid: FB_SYSTEM_UID, kind: 'system', text: String(text).slice(0, 1500), createdAt: new Date(), reactions: {} })
  });
  return true;
}

/** Called by the app right after a player sends a message: pushes it to everyone else. */
function chatNotify_(player, id) {
  id = String(id || '');
  if (!/^[A-Za-z0-9]{10,40}$/.test(id)) throw new Error('Bad message id.');
  if (!fbReady_()) return { sent: 0 };
  const cache = CacheService.getScriptCache();
  if (cache.get('chatpush:' + id)) return { sent: 0 };
  cache.put('chatpush:' + id, '1', 21600);
  const doc = fsFetch_('get', fsBase_() + 'messages/' + id);
  if (!doc) return { sent: 0 };
  const m = fromFsFields_(doc.fields);
  if (m.uid !== fbUid_(player) || m.kind !== 'user') throw new Error('Not your message.');
  if (!(m.createdAt instanceof Date) || Date.now() - m.createdAt.getTime() > 10 * 60 * 1000) return { sent: 0 };
  const others = getPlayers().map(function (p) { return p.name; }).filter(function (n) { return n !== player.name; });
  const body = String(m.text || '').replace(/\s+/g, ' ').slice(0, 160);
  return { sent: pushToPlayers_(others, { title: player.name, body: body, tag: 'chat', url: './#chat' }) };
}


// ---------------- push notifications (FCM HTTP v1) ----------------


/** Every registered phone: {playerName: [{token, name}]}. Each phone saves its own FCM token in
 *  Firestore at pushTokens/{sha256 of the token}: {uid, token, platform, updatedAt}. */
function pushTokensByPlayer_() {
  const out = {};
  let pageToken = '';
  for (let guard = 0; guard < 10; guard++) {
    const res = fsFetch_('get', fsBase_() + 'pushTokens?pageSize=300' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''));
    if (!res) break;
    (res.documents || []).forEach(function (d) {
      const f = fromFsFields_(d.fields);
      const token = String(f.token || '');
      if (!f.uid || !token) return;
      (out[f.uid] = out[f.uid] || []).push({ token: token, name: d.name });
    });
    pageToken = res.nextPageToken || '';
    if (!pageToken) break;
  }
  return out;
}

/** Sends one notification to each phone of the named players. Returns how many phones it reached.
 *  msg: {title, body, tag, url}. Never throws: a failed push must not break grading or emails. */
function pushToPlayers_(names, msg) {
  try {
    if (!fbReady_() || !names || !names.length) return 0;
    const byPlayer = pushTokensByPlayer_();
    const targets = [];
    names.forEach(function (n) { (byPlayer[n] || []).forEach(function (t) { targets.push(t); }); });
    if (!targets.length) return 0;
    const access = fbAccessToken_();
    const url = 'https://fcm.googleapis.com/v1/projects/' + FB_PROJECT + '/messages:send';
    const data = { title: String(msg.title || 'Mockingjay').slice(0, 80), body: String(msg.body || '').slice(0, 240), tag: String(msg.tag || 'mockingjay'), url: String(msg.url || './') };
    const reqs = targets.map(function (t) {
      return {
        url: url, method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + access },
        payload: JSON.stringify({ message: { token: t.token, data: data, webpush: { headers: { Urgency: 'high', TTL: '86400' } } } })
      };
    });
    const resps = UrlFetchApp.fetchAll(reqs);
    let ok = 0;
    resps.forEach(function (r, i) {
      const code = r.getResponseCode();
      if (code === 200) { ok++; return; }
      const txt = r.getContentText();
      // The phone uninstalled the app or turned notifications off: forget its token.
      if (code === 404 || /UNREGISTERED|registration token is not a valid/i.test(txt)) {
        try { fsFetch_('delete', 'https://firestore.googleapis.com/v1/' + targets[i].name); } catch (e) { Logger.log('Token cleanup: ' + e.message); }
      } else {
        Logger.log('Push failed (' + code + '): ' + txt.slice(0, 200));
      }
    });
    return ok;
  } catch (e) {
    Logger.log('Push skipped: ' + e.message);
    return 0;
  }
}

function pushToEveryone_(msg) {
  return pushToPlayers_(getPlayers().map(function (p) { return p.name; }), msg);
}


// ---------------- automatic posts: kickoff reveals ----------------


/** Runs with the 15-minute This Week refresh. When games kick off, posts
 *  everyone's picks for them to the chat and sends one notification. */
function announceKickoffs_() {
  if (!fbReady_()) return;
  const props = PropertiesService.getScriptProperties();
  const week = getConfig().CURRENT_WEEK;
  const games = readWeekGames(week);
  const now = Date.now();
  const started = games.filter(function (g) { return g.tsMs !== null && now >= g.tsMs; });
  const raw = props.getProperty(FB_ANNOUNCED_PROP);
  let done = [];
  try { done = raw ? JSON.parse(raw) : []; } catch (e) { done = []; }
  if (raw === null) {
    // First run: don't flood the chat with games that kicked off before chat existed.
    props.setProperty(FB_ANNOUNCED_PROP, JSON.stringify(started.map(function (g) { return g.id; })));
    return;
  }
  const fresh = started.filter(function (g) { return done.indexOf(g.id) === -1 && now - g.tsMs < 6 * 3600 * 1000; });
  if (!fresh.length) return;
  done = done.concat(fresh.map(function (g) { return g.id; })).slice(-80);
  props.setProperty(FB_ANNOUNCED_PROP, JSON.stringify(done));

  const players = getPlayers();
  const bets = players.map(function (p) { return readPlayerBets_(p, week); });
  const text = revealText_(fresh, players, bets);
  if (!text) return;
  postSystemMessage_(text);
  const matchups = fresh.map(function (g) { return g.awayTeam + ' @ ' + g.homeTeam; });
  pushToEveryone_({
    title: '🔓 Picks revealed',
    body: (matchups.length > 2 ? matchups.length + ' games' : matchups.join(' and ')) + ' kicked off. See who picked what.',
    tag: 'reveal', url: './#chat'
  });
}

/** Pure: the chat text for games that just kicked off, or '' if nobody bet them. */
function revealText_(games, players, bets) {
  const blocks = [];
  games.forEach(function (g) {
    const lines = [];
    players.forEach(function (p, i) {
      const rec = bets[i].byGame[g.id];
      if (!rec) return;
      BET_TYPES.forEach(function (bt) {
        const b = rec.bets[bt];
        if (b && b.wager > 0 && b.pickText) lines.push('• ' + p.name + ': ' + b.pickText + ' · $' + Number(b.wager).toLocaleString('en-US'));
      });
    });
    if (lines.length) blocks.push(g.awayTeam + ' @ ' + g.homeTeam + '\n' + lines.join('\n'));
  });
  return blocks.length ? '🔓 Kickoff! Picks revealed\n\n' + blocks.join('\n\n') : '';
}


// ---------------- automatic posts: grading ----------------


/** Called by gradeBets() with the History rows it just added. */
function afterGrading_(newRows) {
  if (!fbReady_() || !newRows || !newRows.length) return;
  try {
    postSystemMessage_(gradedText_(newRows));
  } catch (e) { Logger.log('Graded post: ' + e.message); }
  const byPlayer = {};
  newRows.forEach(function (r) {
    const name = String(r[1]);
    const s = byPlayer[name] = byPlayer[name] || { w: 0, l: 0, p: 0, net: 0 };
    const o = String(r[9]).toLowerCase();
    if (o === 'win') s.w++; else if (o === 'loss') s.l++; else s.p++;
    s.net += Number(r[10]) || 0;
  });
  Object.keys(byPlayer).forEach(function (name) {
    const s = byPlayer[name];
    const rec = [s.w ? s.w + ' won' : '', s.l ? s.l + ' lost' : '', s.p ? s.p + ' push' : ''].filter(String).join(', ');
    pushToPlayers_([name], {
      title: s.net > 0.004 ? '💰 You\'re up ' + fmtUsd_(s.net) : s.net < -0.004 ? 'Your bets were graded' : 'Your bets were graded',
      body: rec + ' · net ' + (s.net >= 0 ? '+' : '−') + fmtUsd_(Math.abs(s.net)) + '. Tap for standings.',
      tag: 'graded', url: './#standings'
    });
  });
}

/** Pure: the chat text for newly graded bets. */
function gradedText_(rows) {
  const lines = rows.map(function (r) {
    const o = String(r[9]).toLowerCase(), net = Number(r[10]) || 0;
    const verb = o === 'win' ? '✅ ' + r[1] + ' won ' + fmtUsd_(net) : o === 'loss' ? '❌ ' + r[1] + ' lost ' + fmtUsd_(Math.abs(net)) : '➖ ' + r[1] + ' pushed';
    return verb + ' · ' + r[5];
  });
  const shown = lines.slice(0, 15);
  if (lines.length > shown.length) shown.push('…and ' + (lines.length - shown.length) + ' more');
  return '📊 Bets graded\n\n' + shown.join('\n');
}

function fmtUsd_(n) {
  return '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}


// ---------------- automatic posts: reminders, invites, joins ----------------


/** Wednesday: lines are up. Thursday/Saturday: only players with wagers left. */
function pushPicksReminder_(nudgeOnly) {
  if (!fbReady_()) return;
  const week = getConfig().CURRENT_WEEK;
  const now = Date.now();
  const upcoming = readWeekGames(week).filter(function (g) { return g.tsMs !== null && g.tsMs > now; });
  if (!upcoming.length) return;
  getPlayers().forEach(function (p) {
    const st = getPlayerPickStatus(p);
    const left = st.max - st.used;
    if (left <= 0) return;
    if (!nudgeOnly && st.used > 0) return;
    const next = upcoming[0];
    const when = Utilities.formatDate(new Date(next.tsMs), playerTimeZone_(p.name), 'EEE h:mm a z');
    pushToPlayers_([p.name], {
      title: nudgeOnly ? '⏰ ' + left + (left === 1 ? ' wager' : ' wagers') + ' left this week' : '🏈 ' + weekLabel_(week) + ' lines are up',
      body: (nudgeOnly ? 'Next kickoff ' : 'First kickoff ') + when + ' (' + next.awayTeam + ' @ ' + next.homeTeam + ').',
      tag: 'reminder', url: './#picks'
    });
  });
}

function pushAdminRequest_(inv) {
  const admin = adminPlayer_();
  if (!admin) return;
  pushToPlayers_([admin.name], { title: '🙋 Invite request', body: inv.invitedBy + ' wants to invite ' + inv.name + '. Tap to approve or decline.', tag: 'admin', url: './#admin' });
}

function pushRequesterDecision_(inv, approved) {
  pushToPlayers_([inv.invitedBy], {
    title: approved ? '✅ Invite approved' : 'About your invite',
    body: approved ? 'Ryan approved ' + inv.name + '\'s invite. They just got an email.' : 'Ryan passed on this one. ' + inv.name + ' won\'t be contacted.',
    tag: 'invite', url: './'
  });
}

function announceJoin_(name) {
  if (!fbReady_()) return;
  try { postSystemMessage_(name + ' joined the league 👋'); } catch (e) { Logger.log('Join post: ' + e.message); }
  const admin = adminPlayer_();
  if (admin) pushToPlayers_([admin.name], { title: '👋 ' + name + ' joined Mockingjay', body: 'Say hi in the chat.', tag: 'join', url: './#chat' });
}


// ---------------- device time zones ----------------


/** Saves the time zone the player's phone reported, when it changes. */
function saveTimeZone_(player, tz) {
  tz = String(tz || '');
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$/.test(tz) || tz.length > 40) return;
  const cache = CacheService.getScriptCache();
  const key = 'tz:' + player.name;
  if (cache.get(key) === tz) return;
  try { Utilities.formatDate(new Date(), tz, 'z'); } catch (e) { return; }
  const sh = profilesSheet_();
  if (!sh.getRange(1, TZ_COL).getValue()) sh.getRange(1, TZ_COL).setValue('TimeZone').setFontWeight('bold');
  if (profileRowIndex_(player.name) === -1) setProfileField_(player.name, 'LastSeen', new Date());
  const row = profileRowIndex_(player.name);
  if (row !== -1) sh.getRange(row, TZ_COL).setValue(tz);
  cache.put(key, tz, 21600);
}

/** The player's last-seen device time zone, or the league's Mountain time. */
function playerTimeZone_(name) {
  try {
    const row = profileRowIndex_(name);
    if (row === -1) return SCHEDULE_TIME_ZONE;
    const tz = String(profilesSheet_().getRange(row, TZ_COL).getValue() || '');
    return tz || SCHEDULE_TIME_ZONE;
  } catch (e) { return SCHEDULE_TIME_ZONE; }
}


// ---------------- setup (Sheet menu) ----------------


/** Menu: paste the Firebase service account key (stored in Script Properties only). */
function setupChatAndNotifications() {
  const html = HtmlService.createHtmlOutput(
    '<div style="font-family:Arial,sans-serif;font-size:13px;line-height:1.5">' +
    '<p><b>Paste the whole Firebase service account file</b> (the .json you downloaded from Firebase → Project settings → Service accounts). ' +
    'It\'s saved in this script\'s private Script Properties, never in the Sheet.</p>' +
    '<textarea id="k" style="width:100%;height:170px;font-family:monospace;font-size:11px" placeholder="{ &quot;type&quot;: &quot;service_account&quot;, ..."></textarea>' +
    '<p><button id="b" style="padding:8px 16px">Save and test</button> <span id="m"></span></p>' +
    '<script>document.getElementById("b").onclick=function(){var m=document.getElementById("m");m.textContent="Checking…";' +
    'google.script.run.withSuccessHandler(function(r){m.textContent=r;document.getElementById("k").value="";})' +
    '.withFailureHandler(function(e){m.textContent=e.message;}).saveFirebaseServiceAccount(document.getElementById("k").value);};</script>' +
    '</div>').setWidth(560).setHeight(340);
  SpreadsheetApp.getUi().showModalDialog(html, 'Set up chat + notifications');
}

/** Called from the setup dialog. Validates the key, then checks it really works. */
function saveFirebaseServiceAccount(text) {
  let sa;
  try { sa = JSON.parse(String(text || '').trim()); } catch (e) { throw new Error('That isn\'t the JSON file. Open the downloaded .json, copy everything, and paste again.'); }
  if (!sa || sa.type !== 'service_account' || !sa.client_email || !sa.private_key) throw new Error('That JSON isn\'t a service account key.');
  if (sa.project_id !== FB_PROJECT) throw new Error('That key is for project "' + sa.project_id + '", not ' + FB_PROJECT + '.');
  const props = PropertiesService.getScriptProperties();
  const before = props.getProperty(FB_SA_PROP);
  props.setProperty(FB_SA_PROP, JSON.stringify(sa));
  CacheService.getScriptCache().remove('fb:access');
  try {
    fbAccessToken_();
    fsFetch_('get', fsBase_() + 'messages?pageSize=1');
    fbCustomToken_('setup-check');
  } catch (e) {
    if (before) props.setProperty(FB_SA_PROP, before); else props.deleteProperty(FB_SA_PROP);
    throw new Error('Saved key didn\'t work: ' + e.message);
  }
  if (!props.getProperty(FB_ANNOUNCED_PROP)) {
    try { announceKickoffs_(); } catch (e) { Logger.log(e.message); }
  }
  return 'Saved and working. Chat and notifications are on. Close this window.';
}

/** Menu: posts a hello message and sends a test notification to the admin's phone(s). */
function testChatAndNotifications() {
  if (!fbReady_()) { safeAlert('Run "Set up chat + notifications" first.'); return; }
  postSystemMessage_('Mockingjay chat is live. Talk your smack here. 🏈');
  const admin = adminPlayer_();
  const n = admin ? pushToPlayers_([admin.name], { title: 'Mockingjay', body: 'Test notification. 🏈', tag: 'test', url: './#chat' }) : 0;
  safeAlert('Posted a welcome message to the chat.\n\n' + (n ? 'Test notification sent to ' + n + ' phone(s).' :
    'No phones have turned on notifications yet, so no test was sent. Turn them on in the app (Chat tab), then run this again.'));
}