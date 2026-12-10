// ================================================================
// MOCKINGJAY ROUND 2A — profiles, welcome tour, invites, admin,
// switch-over emails and link recovery.
// Add as a new script file named "Social". Uses App.gs and Code.gs.
//
// Data lives in two tabs this file creates on first use:
//   Profiles: Player | Emoji | Color | Photo | Tour | Updated | LastSeen
//   Invites:  Id | Email | Name | InvitedBy | Status | Code | Created | Expires | Note | Decided | Joined
// Statuses: requested (a player asked; waiting on Ryan) → pending (invite
// emailed) → joined. Also: declined, cancelled, expired.
// ================================================================


const PROFILES_SHEET = 'Profiles';
const INVITES_SHEET = 'Invites';
const PROFILE_COLORS = ['#3DDC97', '#F5B451', '#7AA7FF', '#F07AB4', '#B79CFF', '#5ED3E6', '#FF8A65', '#C5E063'];
const INVITE_DAYS = 7;
const REQUEST_DAYS = 14;
const MAX_OPEN_REQUESTS = 2;
const MAX_PHOTO_CHARS = 45000; // a Sheet cell holds 50,000 characters


// ---------------- routing (called from App.gs) ----------------


/** Actions anyone can call without a private link. Kept deliberately small. */
function handlePublicApi_(action, req) {
  if (action === 'join.lookup') return joinLookup_(req.code);
  if (action === 'join.accept') return joinAccept_(req);
  if (action === 'recover') return recoverLink_(req.email);
  return null;
}


/** Actions for a signed-in player. Returns undefined when the action isn't one of these. */
function handleSocialApi_(action, req, player) {
  if (action === 'profiles') return allProfiles_();
  if (action === 'profile.save') return saveProfile_(player, req);
  if (action === 'tour') { setProfileField_(player.name, 'Tour', req.state === 'never' ? 'never' : 'done'); return { ok: true }; }
  if (action === 'invite.request') return requestInvite_(player, req);
  if (action.indexOf('admin.') === 0) {
    requireAdmin_(player);
    if (action === 'admin.list') return adminList_();
    if (action === 'admin.invite') return adminInvite_(player, req);
    if (action === 'admin.approve') return decideRequest_(req.id, true, player.name);
    if (action === 'admin.decline') return decideRequest_(req.id, false, player.name);
    if (action === 'admin.resend') return resendInvite_(req.id);
    if (action === 'admin.cancel') return cancelInvite_(req.id);
    if (action === 'admin.switchover') return sendSwitchoverEmails_(false);
  }
  return undefined;
}


// ---------------- admin ----------------


/** The admin is Config ADMIN_PLAYER if set, otherwise PLAYER_1 (Ryan). Checked on the server. */
function adminName_() {
  const v = String(getConfig().ADMIN_PLAYER || '').trim();
  if (v) return v;
  const p = getPlayers()[0];
  return p ? p.name : '';
}
function isAdmin_(player) { return !!player && player.name === adminName_(); }
function requireAdmin_(player) { if (!isAdmin_(player)) throw new Error('Only the league admin can do that.'); }
function adminPlayer_() {
  const n = adminName_();
  return getPlayers().filter(function (p) { return p.name === n; })[0] || null;
}


// ---------------- sheets ----------------


function socialSheet_(name, header) {
  const ss = getSS();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sh.setFrozenRows(1);
    try { sh.hideSheet(); } catch (e) { /* first sheet can't hide */ }
  }
  return sh;
}
function profilesSheet_() { return socialSheet_(PROFILES_SHEET, ['Player', 'Emoji', 'Color', 'Photo', 'Tour', 'Updated', 'LastSeen']); }
function invitesSheet_() { return socialSheet_(INVITES_SHEET, ['Id', 'Email', 'Name', 'InvitedBy', 'Status', 'Code', 'Created', 'Expires', 'Note', 'Decided', 'Joined']); }


const PCOL = { Player: 1, Emoji: 2, Color: 3, Photo: 4, Tour: 5, Updated: 6, LastSeen: 7 };
const ICOL = { Id: 1, Email: 2, Name: 3, InvitedBy: 4, Status: 5, Code: 6, Created: 7, Expires: 8, Note: 9, Decided: 10, Joined: 11 };


function profileRows_() {
  const sh = profilesSheet_();
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 7).getValues();
}
function profileRowIndex_(name) {
  const rows = profileRows_();
  for (let i = 0; i < rows.length; i++) if (String(rows[i][0]) === name) return i + 2;
  return -1;
}
function setProfileField_(name, field, value) {
  const sh = profilesSheet_();
  let row = profileRowIndex_(name);
  if (row === -1) { sh.appendRow([name, '', '', '', '', new Date(), '']); row = sh.getLastRow(); }
  sh.getRange(row, PCOL[field]).setValue(value);
}


function inviteRows_() {
  const sh = invitesSheet_();
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 11).getValues().map(function (r, i) {
    return { row: i + 2, id: String(r[0]), email: String(r[1]), name: String(r[2]), invitedBy: String(r[3]), status: String(r[4]),
      code: String(r[5]), created: r[6], expires: r[7], note: String(r[8] || ''), decided: r[9], joined: r[10] };
  });
}
function setInviteStatus_(row, status, extra) {
  const sh = invitesSheet_();
  sh.getRange(row, ICOL.Status).setValue(status);
  if (extra && extra.decided) sh.getRange(row, ICOL.Decided).setValue(extra.decided);
  if (extra && extra.joined) sh.getRange(row, ICOL.Joined).setValue(extra.joined);
  if (extra && extra.code !== undefined) sh.getRange(row, ICOL.Code).setValue(extra.code);
  if (extra && extra.expires) sh.getRange(row, ICOL.Expires).setValue(extra.expires);
}


// ---------------- pure helpers (unit-tested offline) ----------------


function normEmail_(e) { return String(e || '').trim().toLowerCase(); }
function validEmail_(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail_(e)) && normEmail_(e).length <= 120; }


/** Player names become Sheet tab names: letters, numbers, spaces, - ' . only; 1-20 characters. */
function cleanName_(n) {
  const s = String(n || '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 20) return null;
  if (!/^[A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9 .'\-]*$/.test(s)) return null;
  return s;
}


/** Accepts one emoji (or a short emoji sequence like a flag or skin tone). */
function cleanEmoji_(e) {
  const s = String(e || '').trim();
  if (!s) return '';
  if (s.length > 16) return null;
  if (/[A-Za-z0-9<>"'&]/.test(s)) return null;
  return s;
}


function cleanColor_(c) { return PROFILE_COLORS.indexOf(String(c)) !== -1 ? String(c) : null; }


function cleanPhoto_(p) {
  const s = String(p || '');
  if (!s) return '';
  if (s.length > MAX_PHOTO_CHARS) return null;
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) return null;
  return s;
}


/** Why an invite/request for this email can't go ahead, or '' if it can. */
function inviteBlocker_(email, playerEmails, invites, requesterName) {
  const e = normEmail_(email);
  if (!validEmail_(e)) return 'Enter a valid email address.';
  if (playerEmails.indexOf(e) !== -1) return 'That person is already in the league.';
  const open = invites.filter(function (i) { return normEmail_(i.email) === e && (i.status === 'requested' || i.status === 'pending'); });
  if (open.length) return 'There\'s already an open invite for that email.';
  if (requesterName) {
    const mine = invites.filter(function (i) { return i.invitedBy === requesterName && i.status === 'requested'; });
    if (mine.length >= MAX_OPEN_REQUESTS) return 'You already have ' + MAX_OPEN_REQUESTS + ' requests waiting on Ryan. Try again once he answers.';
  }
  return '';
}


function isExpired_(inv, now) {
  const t = inv.expires instanceof Date ? inv.expires.getTime() : Date.parse(inv.expires);
  return isFinite(t) && now > t;
}


function newCode_() { return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8); }
function newId_() { return 'I' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }


// ---------------- profiles ----------------


function allProfiles_() {
  const out = {};
  profileRows_().forEach(function (r) {
    out[String(r[0])] = { emoji: String(r[1] || ''), color: String(r[2] || ''), photo: String(r[3] || ''), tour: String(r[4] || '') };
  });
  return out;
}


/** The viewer's own profile flags for the bootstrap (no photos: those load separately). */
function myProfileState_(player) {
  const row = profileRowIndex_(player.name);
  if (row === -1) return { exists: false, tour: '' };
  const r = profilesSheet_().getRange(row, 1, 1, 7).getValues()[0];
  return { exists: !!(r[1] || r[2] || r[3]), tour: String(r[4] || ''), emoji: String(r[1] || ''), color: String(r[2] || '') };
}


/** A short fingerprint of everyone's profile so the app only re-downloads photos when something changed. */
function profilesVersion_() {
  const rows = profileRows_();
  return rows.length + '-' + rows.reduce(function (m, r) { return Math.max(m, r[5] instanceof Date ? r[5].getTime() : 0); }, 0);
}


function saveProfile_(player, req) {
  const emoji = cleanEmoji_(req.emoji);
  if (emoji === null) throw new Error('Pick a single emoji.');
  const color = cleanColor_(req.color);
  if (!color) throw new Error('Pick one of the colors.');
  const photo = cleanPhoto_(req.photo);
  if (photo === null) throw new Error('That photo is too large or not an image. Try another.');
  const sh = profilesSheet_();
  let row = profileRowIndex_(player.name);
  if (row === -1) { sh.appendRow([player.name, '', '', '', '', '', '']); row = sh.getLastRow(); }
  sh.getRange(row, PCOL.Emoji, 1, 4).setValues([[emoji ? "'" + emoji : '', color, photo, sh.getRange(row, PCOL.Tour).getValue()]]);
  sh.getRange(row, PCOL.Updated).setValue(new Date());
  return { ok: true };
}


/** Admin can clear anyone's photo (menu item in the Sheet). */
function resetPlayerAvatar() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('Reset an avatar', 'Player name:', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const row = profileRowIndex_(r.getResponseText().trim());
  if (row === -1) { safeAlert('No profile for that name.'); return; }
  const sh = profilesSheet_();
  sh.getRange(row, PCOL.Photo).setValue('');
  sh.getRange(row, PCOL.Emoji).setValue('');
  sh.getRange(row, PCOL.Updated).setValue(new Date());
  safeAlert('Avatar reset. They\'ll show their initial until they pick a new one.');
}


/** Records that the player opened the app (at most once an hour) for switch-over reminders. */
function touchLastSeen_(player) {
  const cache = CacheService.getScriptCache();
  const key = 'seen:' + player.name;
  if (cache.get(key)) return;
  cache.put(key, '1', 3600);
  try { setProfileField_(player.name, 'LastSeen', new Date()); } catch (e) { Logger.log('LastSeen: ' + e.message); }
}


// ---------------- invites ----------------


function playerEmails_() { return getPlayers().map(function (p) { return normEmail_(p.email); }).filter(String); }


function adminInvite_(admin, req) {
  const name = String(req.name || '').trim().slice(0, 40);
  if (!name) throw new Error('Enter their first name.');
  const block = inviteBlocker_(req.email, playerEmails_(), inviteRows_(), null);
  if (block) throw new Error(block);
  const now = new Date();
  const inv = { id: newId_(), email: normEmail_(req.email), name: name, invitedBy: admin.name, code: newCode_() };
  invitesSheet_().appendRow([inv.id, inv.email, inv.name, inv.invitedBy, 'pending', inv.code, now, new Date(now.getTime() + INVITE_DAYS * 864e5), '', now, '']);
  emailInvite_(inv, admin.name);
  return adminList_();
}


function requestInvite_(player, req) {
  const name = String(req.name || '').trim().slice(0, 40);
  if (!name) throw new Error('Enter your friend\'s first name.');
  const block = inviteBlocker_(req.email, playerEmails_(), inviteRows_(), player.name);
  if (block) throw new Error(block);
  const note = String(req.note || '').trim().slice(0, 200);
  const now = new Date();
  const inv = { id: newId_(), email: normEmail_(req.email), name: name, invitedBy: player.name, note: note };
  invitesSheet_().appendRow([inv.id, inv.email, inv.name, inv.invitedBy, 'requested', '', now, new Date(now.getTime() + REQUEST_DAYS * 864e5), note, '', '']);
  emailAdminRequest_(inv);
  pushAdminRequest_(inv);
  return { ok: true, message: 'Sent to Ryan for approval. You\'ll hear back once he decides.' };
}


function decideRequest_(id, approve, adminName) {
  const inv = inviteRows_().filter(function (i) { return i.id === String(id); })[0];
  if (!inv) throw new Error('That request no longer exists.');
  if (inv.status !== 'requested') return { ok: true, message: 'Already ' + inv.status + '.', list: adminList_() };
  const now = new Date();
  if (approve) {
    if (playerEmails_().indexOf(normEmail_(inv.email)) !== -1) throw new Error(inv.name + ' is already in the league.');
    const code = newCode_();
    setInviteStatus_(inv.row, 'pending', { decided: now, code: code, expires: new Date(now.getTime() + INVITE_DAYS * 864e5) });
    inv.code = code;
    emailInvite_(inv, inv.invitedBy);
    notifyRequester_(inv, true);
  } else {
    setInviteStatus_(inv.row, 'declined', { decided: now });
    notifyRequester_(inv, false);
  }
  return { ok: true, message: approve ? 'Approved. ' + inv.name + ' has been invited.' : 'Declined. ' + inv.name + ' won\'t be contacted.', list: adminList_() };
}


function resendInvite_(id) {
  const inv = inviteRows_().filter(function (i) { return i.id === String(id); })[0];
  if (!inv || (inv.status !== 'pending' && inv.status !== 'expired')) throw new Error('Only open invites can be resent.');
  const now = new Date();
  const code = newCode_();
  setInviteStatus_(inv.row, 'pending', { code: code, expires: new Date(now.getTime() + INVITE_DAYS * 864e5) });
  inv.code = code;
  emailInvite_(inv, inv.invitedBy);
  return adminList_();
}


function cancelInvite_(id) {
  const inv = inviteRows_().filter(function (i) { return i.id === String(id); })[0];
  if (!inv) throw new Error('Not found.');
  if (inv.status === 'pending' || inv.status === 'requested') setInviteStatus_(inv.row, 'cancelled', { decided: new Date(), code: '' });
  return adminList_();
}


function adminList_() {
  const now = Date.now();
  const invites = inviteRows_();
  invites.forEach(function (i) {
    if ((i.status === 'pending' || i.status === 'requested') && isExpired_(i, now)) { setInviteStatus_(i.row, 'expired', { code: '' }); i.status = 'expired'; }
  });
  const fmt = function (d) { return d instanceof Date ? Utilities.formatDate(d, SCHEDULE_TIME_ZONE, 'MMM d') : ''; };
  const slim = function (i) { return { id: i.id, name: i.name, email: i.email, invitedBy: i.invitedBy, status: i.status, note: i.note, created: fmt(i.created), expires: fmt(i.expires) }; };
  const props = PropertiesService.getScriptProperties();
  const prof = allProfiles_();
  return {
    requests: invites.filter(function (i) { return i.status === 'requested'; }).map(slim),
    pending: invites.filter(function (i) { return i.status === 'pending' || i.status === 'expired'; }).map(slim),
    players: getPlayers().map(function (p) {
      const seen = prof[p.name] ? profileRowSeen_(p.name) : '';
      return { name: p.name, email: p.email, switchSent: props.getProperty('SWITCH_SENT_' + p.index) ? true : false, lastSeen: seen };
    })
  };
}
function profileRowSeen_(name) {
  const row = profileRowIndex_(name);
  if (row === -1) return '';
  const v = profilesSheet_().getRange(row, PCOL.LastSeen).getValue();
  return v instanceof Date ? Utilities.formatDate(v, SCHEDULE_TIME_ZONE, 'MMM d, h:mm a') : '';
}


// ---------------- joining ----------------


function findInviteByCode_(code) {
  const c = String(code || '');
  if (c.length < 32) return null;
  return inviteRows_().filter(function (i) { return i.code === c; })[0] || null;
}


function joinLookup_(code) {
  const inv = findInviteByCode_(code);
  if (!inv || inv.status !== 'pending' || isExpired_(inv, Date.now())) {
    throw new Error('This invite has expired or was already used. Ask for a new one.');
  }
  return { name: inv.name, invitedBy: inv.invitedBy, colors: PROFILE_COLORS, start: Number(getConfig().STARTING_BANKROLL) || 10000 };
}


function joinAccept_(req) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const inv = findInviteByCode_(req.code);
    if (!inv || inv.status !== 'pending' || isExpired_(inv, Date.now())) throw new Error('This invite has expired or was already used. Ask for a new one.');
    const name = cleanName_(req.name);
    if (!name) throw new Error('Use 1-20 letters, numbers or spaces for your name.');
    const taken = getPlayers().some(function (p) { return p.name.toLowerCase() === name.toLowerCase(); }) ||
      !!getSS().getSheetByName(name);
    if (taken) throw new Error('Someone already goes by ' + name + '. Try adding a last initial.');
    if (playerEmails_().indexOf(normEmail_(inv.email)) !== -1) throw new Error('You\'re already in the league. Use "Lost your link?" to get it again.');
    const emoji = cleanEmoji_(req.emoji); const color = cleanColor_(req.color) || PROFILE_COLORS[getPlayers().length % PROFILE_COLORS.length];
    const photo = cleanPhoto_(req.photo);


    addPlayerSlot(name, inv.email);
    syncPlayerTabs();
    const player = getPlayers().filter(function (p) { return p.name === name; })[0];
    populatePlayerTab_(player);
    try { applyPlayerTabVisibility(); } catch (e) { Logger.log('Tab visibility: ' + e.message); }
    ensurePlayerTokens();
    clearStandingsCache_();


    profilesSheet_().appendRow([name, emoji ? "'" + emoji : '', color, photo || '', '', new Date(), '']);
    setInviteStatus_(inv.row, 'joined', { joined: new Date(), code: '' });


    emailWelcome_(player, inv.invitedBy);
    try { announceJoin_(name); } catch (e) { Logger.log('Join announce: ' + e.message); }
    const admin = adminPlayer_();
    if (admin && admin.email) {
      deliverEmail(admin.email, '👋 ' + name + ' joined Mockingjay',
        emailShell_('<p style="font-size:17px;margin:0 0 8px"><b>' + escapeHtml_(name) + ' joined the league.</b></p>' +
          '<p>Invited by ' + escapeHtml_(inv.invitedBy) + '. They start with $' + (Number(getConfig().STARTING_BANKROLL) || 10000).toLocaleString() + '.</p>'), admin.name);
    }
    return { token: getToken_(player), name: name };
  } finally {
    lock.releaseLock();
  }
}


/** Copies every game from the Games tab into a new player's picks tab so they can bet right away. */
function populatePlayerTab_(player) {
  const ss = getSS();
  const sheet = ss.getSheetByName(player.sheetName);
  const games = ss.getSheetByName(SHEETS.GAMES);
  if (!sheet || !games || games.getLastRow() < 2) return;
  const g = games.getRange(2, 1, games.getLastRow() - 1, GAMES_COL.KICKOFF_TS).getValues();
  const rows = g.map(function (r) {
    const row = new Array(PICKS_HEADER.length).fill('');
    row[PICKS_COL.WEEK - 1] = r[GAMES_COL.WEEK - 1];
    row[PICKS_COL.GAME_ID - 1] = r[GAMES_COL.GAME_ID - 1];
    row[PICKS_COL.AWAY_TEAM - 1] = r[GAMES_COL.AWAY_TEAM - 1];
    row[PICKS_COL.HOME_TEAM - 1] = r[GAMES_COL.HOME_TEAM - 1];
    row[PICKS_COL.KICKOFF - 1] = r[GAMES_COL.KICKOFF - 1];
    row[PICKS_COL.KICKOFF_TS - 1] = r[GAMES_COL.KICKOFF_TS - 1];
    return row;
  });
  if (sheet.getLastRow() > 1) return; // already has rows
  sheet.getRange(2, 1, rows.length, PICKS_HEADER.length).setValues(rows);
}


// ---------------- link recovery ----------------


/** Always answers the same way, so it can't be used to check who's in the league. */
function recoverLink_(email) {
  const e = normEmail_(email);
  const generic = { ok: true, message: 'If that email is in the league, your link is on its way.' };
  if (!validEmail_(e)) return generic;
  const cache = CacheService.getScriptCache();
  const key = 'recover:' + e;
  if (cache.get(key)) return generic; // at most one email per address every 10 minutes
  cache.put(key, '1', 600);
  const p = getPlayers().filter(function (x) { return normEmail_(x.email) === e; })[0];
  if (p) {
    deliverEmail(p.email, '🏈 Your Mockingjay link', emailShell_(
      '<p style="font-size:17px;margin:0 0 8px"><b>Here\'s your Mockingjay link, ' + escapeHtml_(p.name) + '.</b></p>' +
      buttonHtml_(personalAppLink(p), 'Open Mockingjay') + installStepsHtml_() +
      '<p style="font-size:13px;color:#666">Didn\'t ask for this? You can ignore it.</p>'), p.name);
  }
  return generic;
}


// ---------------- switch-over emails (Dylan, Dan) ----------------


/** Menu + admin app: emails every player except the admin their new app link. Skips anyone already sent. */
function sendSwitchoverEmails_(force) {
  const props = PropertiesService.getScriptProperties();
  const admin = adminName_();
  let sent = 0;
  ensurePlayerTokens();
  getPlayers().forEach(function (p) {
    if (p.name === admin || !p.email) return;
    if (!force && props.getProperty('SWITCH_SENT_' + p.index)) return;
    emailSwitchover_(p, false);
    props.setProperty('SWITCH_SENT_' + p.index, String(Date.now()));
    sent++;
  });
  return { ok: true, message: sent ? 'Sent to ' + sent + (sent === 1 ? ' player.' : ' players.') : 'Everyone already has their email.', list: adminList_() };
}
function sendSwitchoverEmails() { safeAlert(sendSwitchoverEmails_(false).message); }


/** Runs with the daily grading: one reminder 2 days after the switch-over email if they haven't opened the app. */
function sendSwitchoverReminders_() {
  const props = PropertiesService.getScriptProperties();
  const prof = profileRows_();
  const seen = {};
  prof.forEach(function (r) { if (r[6]) seen[String(r[0])] = true; });
  getPlayers().forEach(function (p) {
    const sentAt = Number(props.getProperty('SWITCH_SENT_' + p.index) || 0);
    if (!sentAt || seen[p.name] || props.getProperty('SWITCH_REMIND_' + p.index)) return;
    if (Date.now() - sentAt < 2 * 864e5) return;
    emailSwitchover_(p, true);
    props.setProperty('SWITCH_REMIND_' + p.index, String(Date.now()));
  });
}


// ---------------- email actions (Approve / Decline buttons) ----------------


function signingKey_() {
  const props = PropertiesService.getScriptProperties();
  let k = props.getProperty('EMAIL_SIGNING_KEY');
  if (!k) { k = newCode_(); props.setProperty('EMAIL_SIGNING_KEY', k); }
  return k;
}
function signAction_(id, act) {
  const raw = Utilities.computeHmacSha256Signature(id + '|' + act, signingKey_());
  return Utilities.base64EncodeWebSafe(raw).replace(/=+$/, '');
}
function actionUrl_(id, act) {
  const base = getWebAppUrl();
  return base + (base.indexOf('?') === -1 ? '?' : '&') + 'act=' + act + '&id=' + encodeURIComponent(id) + '&sig=' + signAction_(id, act);
}


/** Called from doGet when an email button is tapped. The signature proves the link came from our own email. */
function handleEmailAction_(e) {
  const p = e.parameter;
  let msg;
  try {
    if ((p.act !== 'approve' && p.act !== 'decline') || !p.id || p.sig !== signAction_(String(p.id), p.act)) throw new Error('This link isn\'t valid.');
    const res = decideRequest_(String(p.id), p.act === 'approve', adminName_());
    msg = res.message;
  } catch (err) {
    msg = String(err.message || err);
  }
  return HtmlService.createHtmlOutput(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="font-family:-apple-system,system-ui,sans-serif;background:#0F1318;color:#F2F5F4;padding:40px 24px;text-align:center">' +
    '<h2 style="margin:0 0 8px">Mockingjay</h2><p style="font-size:18px">' + escapeHtml_(msg) + '</p></body>').setTitle('Mockingjay');
}


// ---------------- emails ----------------


function emailShell_(inner) {
  return '<div style="font-family:-apple-system,Arial,sans-serif;max-width:520px;color:#14181d;line-height:1.5">' +
    '<p style="margin:0 0 14px;font-size:20px;font-weight:700">🏈 Mockingjay <span style="font-weight:400;font-style:italic;color:#17734B;font-size:15px">May the odds…</span></p>' +
    inner + '</div>';
}
function buttonHtml_(href, label) {
  return '<p style="margin:18px 0"><a href="' + href + '" style="display:inline-block;padding:15px 26px;background:#3DDC97;color:#0F1318;' +
    'text-decoration:none;font-weight:700;font-size:17px;border-radius:12px">' + escapeHtml_(label) + ' →</a></p>';
}
function installStepsHtml_() {
  return '<p style="margin:14px 0 4px;font-weight:700">Put it on your Home Screen (one time):</p>' +
    '<ol style="margin:0;padding-left:20px;font-size:15px"><li>Open the link above in <b>Safari</b> (iPhone) or <b>Chrome</b> (Android).</li>' +
    '<li>iPhone: tap <b>Share</b> → <b>Add to Home Screen</b> → <b>Add</b>. Android: tap <b>Install app</b>.</li>' +
    '<li>Open Mockingjay from your Home Screen.</li></ol>' +
    '<p style="font-size:13px;color:#666">This link is yours alone. Please don\'t forward it.</p>';
}
function joinUrl_(code) {
  const base = getAppUrl_();
  return base + (base.indexOf('?') === -1 ? '?' : '&') + 'join=' + code;
}


function emailInvite_(inv, inviterName) {
  deliverEmail(inv.email, inviterName + ' invited you to Mockingjay', emailShell_(
    '<p style="font-size:17px;margin:0 0 8px"><b>Hey ' + escapeHtml_(inv.name) + ', ' + escapeHtml_(inviterName) + ' invited you to the league.</b></p>' +
    '<p>Mockingjay is a fake-money NFL betting challenge: everyone starts with $' + (Number(getConfig().STARTING_BANKROLL) || 10000).toLocaleString() +
    ', places 3 bets a week (moneyline, spread or O/U), and the biggest bankroll at the Super Bowl wins.</p>' +
    buttonHtml_(joinUrl_(inv.code), 'Join the league') +
    '<p style="font-size:13px;color:#666">This invite works once and expires in ' + INVITE_DAYS + ' days.</p>'), inv.name);
}


function emailAdminRequest_(inv) {
  const admin = adminPlayer_();
  if (!admin || !admin.email) return;
  deliverEmail(admin.email, '🙋 ' + inv.invitedBy + ' wants to invite ' + inv.name, emailShell_(
    '<p style="font-size:17px;margin:0 0 8px"><b>' + escapeHtml_(inv.invitedBy) + ' wants to invite ' + escapeHtml_(inv.name) + '</b> (' + escapeHtml_(inv.email) + ').</p>' +
    (inv.note ? '<p style="background:#f2f5f4;border-radius:10px;padding:10px 12px">“' + escapeHtml_(inv.note) + '”</p>' : '') +
    '<p style="margin:18px 0"><a href="' + actionUrl_(inv.id, 'approve') + '" style="display:inline-block;padding:13px 22px;background:#3DDC97;color:#0F1318;text-decoration:none;font-weight:700;border-radius:12px;margin-right:8px">Approve</a>' +
    '<a href="' + actionUrl_(inv.id, 'decline') + '" style="display:inline-block;padding:13px 22px;background:#eef0f2;color:#14181d;text-decoration:none;font-weight:700;border-radius:12px">Decline</a></p>' +
    '<p style="font-size:13px;color:#666">You can also decide in the app: profile → League admin. Requests expire after ' + REQUEST_DAYS + ' days.</p>'), admin.name);
}


function notifyRequester_(inv, approved) {
  const p = getPlayers().filter(function (x) { return x.name === inv.invitedBy; })[0];
  if (!p || isAdmin_(p)) return;
  pushRequesterDecision_(inv, approved);
  if (!p.email) return;
  deliverEmail(p.email, approved ? '✅ ' + inv.name + ' has been invited' : 'About your invite for ' + inv.name, emailShell_((approved
    ? '<p>Ryan approved your request. ' + escapeHtml_(inv.name) + ' just got an invite to join.</p>'
    : '<p>Ryan passed on this one, so ' + escapeHtml_(inv.name) + ' won\'t be contacted.</p>') +
    buttonHtml_(personalAppLink(p), 'Open Mockingjay')), p.name);
}


function emailWelcome_(player, invitedBy) {
  deliverEmail(player.email, '🏈 Welcome to Mockingjay, ' + player.name, emailShell_(
    '<p style="font-size:17px;margin:0 0 8px"><b>You\'re in, ' + escapeHtml_(player.name) + '.</b> Here\'s your personal link — it signs you in.</p>' +
    buttonHtml_(personalAppLink(player), 'Open Mockingjay') + installStepsHtml_()), player.name);
}


function emailSwitchover_(p, reminder) {
  deliverEmail(p.email, reminder ? '⏰ Reminder: Mockingjay is ready for you' : '🏈 The NFL Challenge has a new app: Mockingjay', emailShell_(
    '<p style="font-size:17px;margin:0 0 8px"><b>' + escapeHtml_(p.name) + ', the NFL Challenge is now an app.</b></p>' +
    '<p>Same league, same bankroll, same history — just faster, with standings, stats, head-to-head comparisons, and a smack-talk chat with notifications.</p>' +
    buttonHtml_(personalAppLink(p), 'Open Mockingjay') + installStepsHtml_()), p.name);
}