/* Mockingjay app — Rounds 1, 2A and 2B (chat + notifications)
 * Talks to the league's Apps Script (config.js → API_URL) with the player's
 * private link token. Shows the last data instantly from this device, then
 * refreshes in the background. Saves show right away and undo themselves if
 * the server says no. All names and picks are inserted as text, never HTML. */
(function () {
  'use strict';

  var API_URL = (window.MJ_CONFIG || {}).API_URL;
  var LS = { token: 'mj_token', cache: 'mj_cache_v1', install: 'mj_install_dismissed', tab: 'mj_tab', opp: 'mj_compare', profiles: 'mj_profiles_v1',
    chatRead: 'mj_chat_read', pushAsk: 'mj_push_ask', pushTok: 'mj_push_tok' };
  var BT_LABEL = { ML: 'Moneyline', Spread: 'Spread', OU: 'Total' };
  var BT_SHORT = { ML: 'ML', Spread: 'SPR', OU: 'O/U' };
  var PLAYER_COLORS = ['#3DDC97', '#F5B451', '#7AA7FF', '#F07AB4', '#B79CFF', '#5ED3E6', '#FF8A65', '#C5E063'];

  var state = { token: null, data: null, tab: 'picks', loading: false, lastLoad: 0, opp: null, installEvt: null };

  // ---------- small helpers ----------
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v; // CSSOM, allowed by the page's security policy
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(el, x); }); return; }
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  function svgEl(tag, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }
  function $(id) { return document.getElementById(id); }
  function money(n, opts) {
    opts = opts || {};
    if (n === null || n === undefined || isNaN(n)) return '—';
    var a = Math.abs(n);
    var dec = opts.whole || (a >= 1000 && !opts.cents) ? 0 : 2;
    var s = '$' + a.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
    if (opts.signed) return (n > 0.004 ? '+' : n < -0.004 ? '−' : '') + s;
    return (n < -0.004 ? '−' : '') + s;
  }
  function pct(x) { return x === null || x === undefined ? '—' : Math.round(x * 100) + '%'; }
  function signPct(x) { return x === null || x === undefined ? '—' : (x > 0 ? '+' : '') + (x * 100).toFixed(1) + '%'; }
  function cls(n) { return n > 0.004 ? 'up' : n < -0.004 ? 'down' : 'even'; }
  function oddsNum(t) { var m = String(t || '').match(/[+-]?\d+/); return m ? Number(m[0]) : null; }
  function paysOut(o) { o = Number(o); return o > 0 ? o / 100 : 100 / Math.abs(o); }
  function toast(msg, bad) {
    var t = $('toast'); t.textContent = msg; t.className = 'toast show' + (bad ? ' bad' : '');
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.className = 'toast'; }, bad ? 4200 : 2000);
  }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function colorFor(name) {
    var pr = typeof profiles !== 'undefined' && profiles[name];
    if (pr && pr.color) return pr.color;
    var s = state.data && state.data.standings;
    var idx = 0;
    if (s && s.players) { var p = s.players.filter(function (x) { return x.name === name; })[0]; if (p) idx = p.slot; }
    return PLAYER_COLORS[idx % PLAYER_COLORS.length];
  }
  function avatar(name, size) {
    var pr = (typeof profiles !== 'undefined' && profiles[name]) || {};
    return avatarFrom(name, { emoji: pr.emoji, color: colorFor(name), photo: pr.photo }, size);
  }
  /** Photo if there is one, else emoji, else initial, on the player's color. */
  function avatarFrom(name, p, size) {
    var px = size || 34;
    var el = h('span', { class: 'avatar', 'aria-hidden': 'true' });
    el.style.width = px + 'px'; el.style.height = px + 'px'; el.style.borderRadius = (px / 2) + 'px';
    el.style.background = p.color || '#3DDC97';
    el.style.fontSize = Math.round(px * (p.emoji ? 0.55 : 0.42)) + 'px';
    if (p.photo) {
      var img = h('img', { src: p.photo, alt: '' });
      el.style.boxShadow = '0 0 0 2px ' + (p.color || '#3DDC97');
      el.appendChild(img);
    } else {
      el.textContent = p.emoji || String(name || '?').slice(0, 1).toUpperCase();
    }
    return el;
  }

  // ---------- times, shown in the phone's own time zone ----------
  // The server sends every kickoff as a UTC timestamp (tsMs). League rules
  // (locks, weeks, grading) stay on the server's Mountain time.
  var ZONES = { EST: 'ET', EDT: 'ET', CST: 'CT', CDT: 'CT', MST: 'MT', MDT: 'MT', PST: 'PT', PDT: 'PT', AKST: 'AKT', AKDT: 'AKT', HST: 'HT' };
  function zoneAbbr(d) {
    try {
      var z = (new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(d).filter(function (p) { return p.type === 'timeZoneName'; })[0] || {}).value || '';
      return ZONES[z] || z;
    } catch (e) { return ''; }
  }
  function hasTs(ms) { return typeof ms === 'number' && isFinite(ms) && ms > 0; }
  function fmtClock(ms) { return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); }
  function fmtTime(ms) { var z = zoneAbbr(new Date(ms)); return fmtClock(ms) + (z ? ' ' + z : ''); }
  function fmtDay(ms) { return new Date(ms).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' }); }
  function fmtWhen(ms) { return new Date(ms).toLocaleDateString('en-US', { weekday: 'short' }) + ' ' + fmtTime(ms); }
  function fmtStamp(ms) { return new Date(ms).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) + ', ' + fmtTime(ms); }
  function gDay(g) { return hasTs(g.tsMs) ? fmtDay(g.tsMs) : g.dayLabel; }
  function gTime(g) { return hasTs(g.tsMs) ? fmtTime(g.tsMs) : g.timeLabel; }
  function bWhen(x) { return hasTs(x.tsMs) ? fmtWhen(x.tsMs) : x.when; }
  function deviceTz() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; } }

  // ---------- platform ----------
  var ua = navigator.userAgent || '';
  var isIOS = /iphone|ipad|ipod/i.test(ua) || (/Macintosh/.test(ua) && 'ontouchend' in document);
  var isStandalone = window.navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  if (!isIOS) {
    // Android/Chrome installs from the manifest. iPhone uses the page URL instead,
    // so the Home Screen icon keeps the player's private link.
    var link = document.createElement('link'); link.rel = 'manifest'; link.href = 'manifest.webmanifest'; document.head.appendChild(link);
  }
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); state.installEvt = e; if (state.tab === 'picks') render(); });

  // ---------- token ----------
  function readToken() {
    var params = new URLSearchParams(location.search);
    var t = params.get('t');
    if (t && /^[A-Za-z0-9]{32,128}$/.test(t)) { lsSet(LS.token, t); return t; }
    var saved = lsGet(LS.token);
    if (saved && !t && !isIOS) {
      // keep the link in the address bar so a later "Add to Home Screen" carries it
      try { history.replaceState(null, '', location.pathname + '?t=' + saved); } catch (e) { /* ignore */ }
    }
    return saved;
  }

  // ---------- API ----------
  function api(action, payload) {
    var body = Object.assign({ action: action, token: state.token }, payload || {});
    if (action === 'bootstrap') body.tz = deviceTz(); // saved for emails and notifications
    return fetch(API_URL, { method: 'POST', body: JSON.stringify(body), redirect: 'follow' })
      .then(function (r) { if (!r.ok) throw new Error('The league server didn\'t answer (' + r.status + '). Try again.'); return r.json(); })
      .then(function (j) { if (!j.ok) throw new Error(j.error || 'Something went wrong.'); return j.data; });
  }

  function load(opts) {
    opts = opts || {};
    if (state.loading) return Promise.resolve();
    state.loading = true;
    $('refresh').classList.add('spin');
    return api('bootstrap').then(function (d) {
      state.data = d; state.lastLoad = Date.now();
      lsSet(LS.cache, JSON.stringify({ at: Date.now(), token: state.token, data: d }));
      render();
      afterLoad();
    }).catch(function (err) {
      if (!state.data) renderError(err.message);
      else if (!opts.quiet) toast(err.message, true);
    }).then(function () { state.loading = false; $('refresh').classList.remove('spin'); });
  }

  function mergeFresh(d) {
    // save/remove answers skip standings (unchanged until grading); keep ours
    if (!d.standings && state.data) d.standings = state.data.standings;
    state.data = d; state.lastLoad = Date.now();
    lsSet(LS.cache, JSON.stringify({ at: Date.now(), token: state.token, data: d }));
  }

  // ---------- chrome ----------
  function renderChrome() {
    var d = state.data;
    if (!d) return;
    $('funds-value').textContent = money(d.funds.available, { whole: true });
    $('funds-sub').textContent = d.funds.open > 0.004 ? money(d.funds.open, { whole: true }) + ' in play' : '';
    $('funds-sub').hidden = !(d.funds.open > 0.004);
    $('weekbar').hidden = false;
    $('week-label').textContent = d.weekLabel;
    var m = $('meter'); m.textContent = '';
    var used = d.board.used, max = d.board.max;
    for (var i = 0; i < max; i++) m.appendChild(h('i', { class: i < used ? 'on' : '' }));
    m.appendChild(document.createTextNode(' ' + used + ' of ' + max));
    m.setAttribute('aria-label', used + ' of ' + max + ' wagers used');
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      if (b.dataset.tab === state.tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
  }

  function render() {
    renderChrome();
    var v = $('view');
    document.body.classList.toggle('chat-on', state.tab === 'chat' && !!state.data);
    if (state.tab === 'chat' && v.dataset.view === 'chat' && refreshChatView()) return;
    v.textContent = ''; v.dataset.view = state.tab;
    if (!state.data) { for (var i = 0; i < 4; i++) v.appendChild(h('div', { class: 'skel' })); return; }
    var fn = { picks: renderPicks, week: renderWeek, chat: renderChat, standings: renderStandings, stats: renderStats }[state.tab] || renderPicks;
    add(v, fn());
    placeComposer();
  }

  function renderError(msg) {
    var v = $('view'); v.textContent = '';
    v.appendChild(h('div', { class: 'empty' }, h('h2', { text: 'Couldn\'t load the league' }), h('p', { text: msg }),
      h('button', { class: 'btn primary', type: 'button', onclick: function () { load(); } }, 'Try again')));
  }

  function renderNoToken() {
    document.body.classList.add('bare');
    $('weekbar').hidden = true;
    var v = $('view'); v.textContent = '';
    v.appendChild(h('div', { class: 'empty' },
      h('h2', { text: 'Open your personal link' }),
      h('p', { text: 'Mockingjay opens from the private link Ryan sent you. Tap it on this phone and the app will remember you.' }), lostLinkCard()));
  }

  // ---------- install card ----------
  function installCard() {
    if (isStandalone || lsGet(LS.install) === '1') return null;
    var dismiss = h('button', { class: 'x', type: 'button', 'aria-label': 'Dismiss', onclick: function () { lsSet(LS.install, '1'); render(); } }, '×');
    if (isIOS) {
      return h('div', { class: 'card install' }, h('div', { class: 'notice' },
        h('div', null,
          h('h3', { text: 'Add Mockingjay to your Home Screen' }),
          h('p', { class: 'muted small', text: 'It opens full screen, like a real app, and stays signed in.' }),
          h('ol', null,
            h('li', null, 'Tap ', h('b', { text: 'Share' }), ' (the square with the arrow) in Safari'),
            h('li', null, 'Scroll down and tap ', h('b', { text: 'Add to Home Screen' })),
            h('li', null, 'Tap ', h('b', { text: 'Add' }), ', then open Mockingjay from your Home Screen'))),
        dismiss));
    }
    if (state.installEvt) {
      return h('div', { class: 'card install' }, h('div', { class: 'notice' },
        h('div', null, h('h3', { text: 'Install Mockingjay' }), h('p', { class: 'muted small', text: 'Opens full screen from your Home Screen.' }),
          h('button', { class: 'btn primary', type: 'button', style: 'margin-top:8px', onclick: function () {
            var e = state.installEvt; state.installEvt = null; e.prompt(); e.userChoice.then(function () { render(); });
          } }, 'Install app')),
        dismiss));
    }
    return null;
  }

  // ---------- Picks ----------
  function renderPicks() {
    var d = state.data, b = d.board;
    var out = [installCard()];
    if (!b.games.length) {
      out.push(h('div', { class: 'empty' }, h('h2', { text: d.week === 22 ? 'Super Bowl lines coming soon' : 'No games yet' }),
        h('p', { text: d.week === 22 ? 'The Super Bowl board opens once the books post lines.' : 'This week\'s games appear after the next odds refresh.' })));
      return out;
    }
    // Only bets you can still update count: once a game kicks off its line no longer matters.
    var movedOpen = 0;
    b.games.forEach(function (g) {
      if (g.started) return;
      ['ML', 'Spread', 'OU'].forEach(function (bt) { if (g.bets[bt] && g.bets[bt].movement) movedOpen++; });
    });
    if (movedOpen) out.push(h('div', { class: 'card notice', style: 'margin-top:10px;border-color:#5a4520' },
      h('span', { class: 'pill amber', text: 'Line moved' }),
      h('span', { class: 'small muted', text: movedOpen + (movedOpen === 1 ? ' of your bets has' : ' of your bets have') + ' a new line. Your locked line still counts; tap the game to update.' })));
    var lastDay = null;
    b.games.forEach(function (g) {
      var day = gDay(g);
      if (day !== lastDay) { out.push(h('div', { class: 'day', text: day })); lastDay = day; }
      out.push(gameCard(g));
    });
    return out;
  }

  /** This week's result for one of my bets: {status, net, toWin} or null. */
  function resultFor(gameId, bt) {
    var tw = state.data && state.data.thisWeek;
    if (!tw) return null;
    return tw.mine.filter(function (b) { return b.gameId === gameId && b.betType === bt; })[0] || null;
  }
  function resultText(r) {
    if (!r) return null;
    if (r.status === 'win') return { cls: 'up', text: 'Won ' + money(r.net, { cents: true }) };
    if (r.status === 'loss') return { cls: 'down', text: 'Lost ' + money(Math.abs(r.net), { cents: true }) };
    if (r.status === 'push') return { cls: 'even', text: 'Push · refunded' };
    if (r.toWin) return { cls: 'even', text: (r.status === 'live' ? 'Live · to win ' : 'To win ') + money(r.toWin, { cents: true }) };
    return null;
  }

  function priceOf(g, bt, side) {
    var m = g.markets[bt]; if (!m) return null;
    var o = m.options.filter(function (x) { return x.side === side; })[0];
    return o ? o : null;
  }

  function gameCard(g) {
    var cells = function (side, label) {
      var ml = priceOf(g, 'ML', side), sp = priceOf(g, 'Spread', side);
      return [h('span', { class: 'tn', text: label }), h('span', { class: 'od', text: sp ? sp.lineText : '—' }), h('span', { class: 'od', text: ml ? ml.priceText : '—' }),
        h('span', { class: 'od', text: side === 'Away' ? (g.markets.OU ? 'O ' + g.markets.OU.options[0].lineText : '—') : (g.markets.OU ? 'U ' + g.markets.OU.options[1].lineText : '—') })];
    };
    var badges = [];
    if (g.started) badges.push(h('span', { class: 'pill gray', text: 'Locked' }));
    if (g.anyMoved && !g.started) badges.push(h('span', { class: 'pill amber', text: 'Line moved' }));
    if (g.anyBet) badges.push(h('span', { class: 'pill mint', text: 'Your pick' }));
    var mine = [];
    ['ML', 'Spread', 'OU'].forEach(function (bt) {
      var bet = g.bets[bt]; if (!bet) return;
      var rt = resultText(resultFor(g.id, bt));
      mine.push(h('div', { class: 'my-bet' }, h('span', { text: BT_SHORT[bt] + ' · ' + bet.pickText }),
        h('span', { class: 'my-amt num' }, h('span', { text: money(bet.wager, { cents: true }) }), rt ? h('span', { class: 'my-res ' + rt.cls, text: rt.text }) : null)));
    });
    return h('button', { class: 'game' + (g.anyBet ? ' mine' : '') + (g.started ? ' locked' : ''), type: 'button', onclick: function () { openGame(g.id); } },
      h('div', { class: 'game-top' }, h('span', { class: 'game-time', text: gTime(g) || gDay(g) }), h('span', { style: 'display:flex;gap:6px' }, badges)),
      h('div', { class: 'teams' },
        h('span', { class: 'hd', style: 'text-align:left' }, ''), h('span', { class: 'hd', text: 'Spread' }), h('span', { class: 'hd', text: 'ML' }), h('span', { class: 'hd', text: 'Total' }),
        cells('Away', g.away), cells('Home', g.home)),
      mine.length ? h('div', { class: 'my-bets' }, mine) : null);
  }

  // ---------- game sheet ----------
  function closeSheet() { var s = $('sheet'); s.hidden = true; s.textContent = ''; }
  function openGame(gameId) {
    var g = state.data.board.games.filter(function (x) { return x.id === gameId; })[0];
    if (!g) return;
    var s = $('sheet'); s.textContent = ''; s.hidden = false;
    var panel = h('div', { class: 'sheet-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': g.away + ' at ' + g.home });
    panel.appendChild(h('div', { class: 'grab' }));
    panel.appendChild(h('div', { class: 'sheet-head' },
      h('div', null, h('h2', { text: g.away + ' @ ' + g.home }), h('div', { class: 'muted small', text: gDay(g) + (gTime(g) ? ' · ' + gTime(g) : '') + (g.started ? ' · locked at kickoff' : '') })),
      h('button', { class: 'close', type: 'button', 'aria-label': 'Close', onclick: closeSheet }, '×')));
    ['ML', 'Spread', 'OU'].forEach(function (bt) { panel.appendChild(marketBlock(g, bt)); });
    s.appendChild(panel);
    s.onclick = function (e) { if (e.target === s) closeSheet(); };
  }

  function marketBlock(g, bt) {
    var m = g.markets[bt], bet = g.bets[bt];
    var wrap = h('div', { class: 'market' }, h('h3', null, h('span', { text: BT_LABEL[bt] }), bet ? h('span', { class: 'pill mint', text: 'Your bet' }) : null));
    if (!m) { wrap.appendChild(h('div', { class: 'muted small', text: 'Lines not posted yet.' })); return wrap; }
    var sel = { side: bet ? bet.side : null };
    var opts = h('div', { class: 'opts' });
    var editor = h('div');
    m.options.forEach(function (o) {
      var btn = h('button', { class: 'opt', type: 'button', 'aria-pressed': sel.side === o.side ? 'true' : 'false', disabled: g.started,
        onclick: function () { sel.side = o.side; opts.querySelectorAll('.opt').forEach(function (x) { x.setAttribute('aria-pressed', 'false'); }); btn.setAttribute('aria-pressed', 'true'); drawEditor(); } },
        h('span', { class: 'ol', text: o.label + (o.lineText ? ' ' + o.lineText : '') }), h('span', { class: 'op', text: o.priceText }));
      opts.appendChild(btn);
    });
    wrap.appendChild(opts);
    wrap.appendChild(editor);

    function drawEditor() {
      editor.textContent = '';
      if (g.started) {
        if (bet) {
          var rt = resultText(resultFor(g.id, bt));
          editor.appendChild(h('div', { class: 'payout' }, 'Locked: ', h('b', { text: bet.pickText }), ' · ' + money(bet.wager, { cents: true }) + ' bet',
            rt ? h('div', { class: 'my-res ' + rt.cls, style: 'margin-top:4px', text: rt.text }) : null));
        }
        return;
      }
      if (!sel.side) return;
      var o = priceOf(g, bt, sel.side);
      var sameSide = bet && bet.side === sel.side;
      var lockedPrice = sameSide ? oddsNum(bet.pickText.match(/\(([^)]*)\)\s*$/) ? bet.pickText.match(/\(([^)]*)\)\s*$/)[1] : '') : null;
      var price = lockedPrice !== null ? lockedPrice : oddsNum(o.priceText);
      var box = h('div', { class: 'wager' });
      var input = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', 'aria-label': 'Wager amount', value: bet ? String(bet.wager) : '' });
      var payout = h('div', { class: 'payout' });
      var err = h('div', { class: 'err', role: 'alert' });
      var avail = state.data.funds.available + (bet ? bet.wager : 0);
      function amount() { var v = Number(String(input.value).replace(/[$,\s]/g, '')); return isFinite(v) ? v : NaN; }
      function updatePayout() {
        var a = amount();
        payout.textContent = '';
        if (a > 0 && price) add(payout, ['To win ', h('b', { text: money(a * paysOut(price), { cents: true }) }), ' · returns ' + money(a + a * paysOut(price), { cents: true })]);
        else payout.textContent = 'Available: ' + money(avail, { cents: true });
      }
      input.addEventListener('input', function () { err.textContent = ''; updatePayout(); });
      box.appendChild(h('label', { text: (sameSide ? 'Your wager on ' : 'Wager on ') + o.label + (o.lineText ? ' ' + o.lineText : '') + ' (' + (sameSide ? bet.pickText.replace(/^.*\(/, '').replace(')', '') : o.priceText) + ')' }));
      box.appendChild(h('div', { class: 'amount' }, h('span', { text: '$' }), input));
      var chips = h('div', { class: 'chips' });
      [100, 250, 500, 1000].forEach(function (n) { chips.appendChild(h('button', { class: 'chip', type: 'button', onclick: function () { input.value = String(n); err.textContent = ''; updatePayout(); } }, '$' + n.toLocaleString())); });
      box.appendChild(chips);
      box.appendChild(payout);
      box.appendChild(err);
      var actions = h('div', { class: 'actions' });
      actions.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: function () {
        var a = amount();
        if (!(a > 0)) { err.textContent = 'Enter a wager above $0.'; return; }
        if (a > avail + 0.004) { err.textContent = 'You have ' + money(avail, { cents: true }) + ' available.'; return; }
        var used = state.data.board.used, max = state.data.board.max;
        if (!bet && used >= max) { err.textContent = 'You\'ve placed all ' + max + ' wagers this week. Remove one first.'; return; }
        saveBet(g, bt, sel.side, Math.round(a * 100) / 100, false);
      } }, bet ? (sameSide ? 'Update wager' : 'Switch pick') : 'Place bet'));
      if (bet) actions.appendChild(h('button', { class: 'btn danger', type: 'button', onclick: function () { removeBet(g, bt); } }, 'Remove'));
      box.appendChild(actions);
      if (bet && sameSide && bet.movement) {
        box.appendChild(h('div', { class: 'moved' }, h('div', { text: 'Line moved: ' + bet.movement.deltaText + '. Now ' + bet.movement.nowText + '.' }),
          h('button', { class: 'btn', type: 'button', onclick: function () { saveBet(g, bt, sel.side, bet.wager, true); } }, 'Update to current line')));
      }
      editor.appendChild(box);
      updatePayout();
    }
    drawEditor();
    return wrap;
  }

  // ---------- optimistic saves ----------
  function saveBet(g, bt, side, wager, relock) {
    var before = clone(state.data);
    var d = state.data;
    var game = d.board.games.filter(function (x) { return x.id === g.id; })[0];
    var existing = game.bets[bt];
    var o = priceOf(game, bt, side);
    var keepText = existing && existing.side === side && !relock;
    game.bets[bt] = { pickText: keepText ? existing.pickText : (o.label + (o.lineText ? ' ' + o.lineText : '') + ' (' + o.priceText + ')'), side: side, wager: wager, locked: true, movement: null };
    if (!existing) d.board.used++;
    game.anyBet = true;
    d.funds.available = Math.round((d.funds.available + (existing ? existing.wager : 0) - wager) * 100) / 100;
    closeSheet(); render(); toast(relock ? 'Updated to the current line' : 'Bet saved');
    api('save', { gameId: g.id, betType: bt, side: side, wager: wager, relock: relock })
      .then(function (fresh) { mergeFresh(fresh); render(); })
      .catch(function (err) { state.data = before; render(); toast(err.message, true); });
  }

  function removeBet(g, bt) {
    var before = clone(state.data);
    var d = state.data;
    var game = d.board.games.filter(function (x) { return x.id === g.id; })[0];
    var existing = game.bets[bt];
    if (!existing) return;
    game.bets[bt] = null; d.board.used = Math.max(0, d.board.used - 1);
    game.anyBet = !!(game.bets.ML || game.bets.Spread || game.bets.OU);
    d.funds.available = Math.round((d.funds.available + existing.wager) * 100) / 100;
    closeSheet(); render(); toast('Bet removed');
    api('remove', { gameId: g.id, betType: bt })
      .then(function (fresh) { mergeFresh(fresh); render(); })
      .catch(function (err) { state.data = before; render(); toast(err.message, true); });
  }

  // ---------- This Week ----------
  function statusPill(st, net) {
    if (st === 'win') return h('span', { class: 'pill mint', text: 'Won ' + money(net, { signed: true, cents: true }) });
    if (st === 'loss') return h('span', { class: 'pill red', text: 'Lost ' + money(Math.abs(net), { cents: true }) });
    if (st === 'push') return h('span', { class: 'pill gray', text: 'Push' });
    if (st === 'live') return h('span', { class: 'pill amber', text: 'Live' });
    return h('span', { class: 'pill gray', text: 'Locked in' });
  }

  function renderWeek() {
    var d = state.data, tw = d.thisWeek;
    var mine = tw.mine;
    var stake = 0, toWin = 0, net = 0;
    mine.forEach(function (b) { if (b.status === 'locked' || b.status === 'live') { stake += b.wager; toWin += b.toWin || 0; } if (b.net !== null) net += b.net; });
    var out = [h('div', { class: 'section-title', text: 'Your ' + d.weekLabel.replace(/^Week/, 'week') })];
    out.push(h('div', { class: 'summary' },
      h('div', null, h('span', { text: 'Wagers' }), h('b', { text: d.board.used + ' of ' + d.board.max })),
      h('div', null, h('span', { text: 'At stake' }), h('b', { class: 'num', text: money(stake, { whole: true }) })),
      h('div', null, h('span', { text: 'Settled' }), h('b', { class: 'num ' + cls(net), text: money(net, { signed: true, whole: true }) }))));
    if (!mine.length) {
      out.push(h('div', { class: 'card', style: 'margin-top:10px' }, h('p', { class: 'muted', style: 'margin:0', text: 'No bets yet this week. Pick a game on the Picks tab.' })));
    } else {
      var card = h('div', { class: 'card', style: 'margin-top:10px' });
      mine.forEach(function (b) {
        card.appendChild(h('div', { class: 'wk-row' },
          h('div', { class: 'wk-main' }, h('div', { class: 'wk-pick', text: b.pickText }), h('div', { class: 'wk-sub', text: BT_LABEL[b.betType] + ' · ' + b.matchup + ' · ' + bWhen(b) })),
          h('div', { class: 'wk-amt' }, h('div', { class: 'num', text: money(b.wager, { cents: true }) }),
            b.toWin && (b.status === 'locked' || b.status === 'live') ? h('div', { class: 'wk-sub', text: 'to win ' + money(b.toWin, { cents: true }) }) : null,
            h('div', { style: 'margin-top:4px' }, statusPill(b.status, b.net)))));
      });
      out.push(card);
    }
    out.push(h('div', { class: 'section-title', text: 'Everyone\'s picks' }));
    out.push(h('p', { class: 'muted small', style: 'margin:-4px 4px 10px', text: 'Picks stay hidden until each game kicks off.' }));
    tw.games.forEach(function (g) {
      var others = g.picks;
      if (!g.started && !g.hiddenCount) return;
      var card = h('div', { class: 'card', style: 'margin-bottom:10px' },
        h('div', { class: 'game-top' }, h('b', { text: g.matchup }), h('span', { class: 'game-time', text: bWhen(g) })));
      if (!g.started) {
        card.appendChild(h('div', { class: 'muted small', text: '🔒 ' + g.hiddenCount + (g.hiddenCount === 1 ? ' player has' : ' players have') + ' a pick here — revealed at kickoff' }));
      } else if (!others.length) {
        card.appendChild(h('div', { class: 'muted small', text: 'Nobody bet this game.' }));
      } else {
        others.forEach(function (b) {
          card.appendChild(h('div', { class: 'wk-row' },
            h('div', { class: 'wk-main', style: 'display:flex;gap:10px;align-items:center' }, avatar(b.player),
              h('div', null, h('div', { class: 'reveal-player', text: b.player }), h('div', { class: 'wk-pick', text: b.pickText }), h('div', { class: 'wk-sub', text: BT_LABEL[b.betType] }))),
            h('div', { class: 'wk-amt' }, h('div', { class: 'num', text: money(b.wager, { cents: true }) }), h('div', { style: 'margin-top:4px' }, statusPill(b.status, b.net)))));
        });
      }
      out.push(card);
    });
    return out;
  }

  // ---------- Chat (Round 2B: Firebase) ----------
  // Messages live in Firestore. The league's Apps Script vouches for the
  // player (a short-lived sign-in token), and Firestore's security rules
  // decide what each player may read and write. Message text is always
  // inserted as text, never HTML.
  var FB = (window.MJ_CONFIG || {}).FIREBASE || null;
  var FB_SDK = 'https://www.gstatic.com/firebasejs/10.14.1/';
  var REACTIONS = ['🔥', '😂', '👏', '💀', '😬', '🐐'];
  var chat = { status: 'off', msgs: [], unread: 0, lastRead: 0, uid: null, err: '', draft: '' };
  var fbPromise = null, msgPromise = null, readTimer = null;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.onload = resolve;
      s.onerror = function () { s.remove(); reject(new Error('Couldn\'t load chat. Check your connection and try again.')); };
      document.head.appendChild(s);
    });
  }

  /** Loads Firebase and signs in as this player. Resolves with the Firebase user. */
  function fbInit() {
    if (fbPromise) return fbPromise;
    fbPromise = loadScript(FB_SDK + 'firebase-app-compat.js')
      .then(function () { return Promise.all([loadScript(FB_SDK + 'firebase-auth-compat.js'), loadScript(FB_SDK + 'firebase-firestore-compat.js')]); })
      .then(function () {
        if (!firebase.apps.length) firebase.initializeApp(FB.config);
        var auth = firebase.auth(), me = state.data.player;
        return new Promise(function (resolve) { var off = auth.onAuthStateChanged(function (u) { off(); resolve(u); }); })
          .then(function (u) {
            if (u && u.uid === me) return u;
            return api('firebase.token').then(function (t) { return auth.signInWithCustomToken(t.token); }).then(function (c) { return c.user; });
          });
      });
    fbPromise.catch(function () { fbPromise = null; });
    return fbPromise;
  }

  function startChat() {
    if (!FB || !state.data || !state.data.chat || !state.data.chat.enabled) { chat.status = 'off'; return; }
    if (chat.status === 'loading' || chat.status === 'ready') return;
    chat.status = 'loading';
    chat.lastRead = Number(lsGet(LS.chatRead) || 0);
    fbInit().then(function (user) {
      chat.uid = user.uid;
      var db = firebase.firestore();
      db.collection('members').doc(user.uid).get().then(function (doc) {
        var t = doc.exists && doc.data().lastRead;
        if (t && t.toMillis() > chat.lastRead) { chat.lastRead = t.toMillis(); lsSet(LS.chatRead, String(chat.lastRead)); updateUnread(); }
      }).catch(function () { /* the badge falls back to this phone's own record */ });
      db.collection('messages').orderBy('createdAt', 'desc').limit(150).onSnapshot({ includeMetadataChanges: true }, function (snap) {
        chat.msgs = snap.docs.map(function (doc) {
          var m = doc.data({ serverTimestamps: 'estimate' });
          return { id: doc.id, uid: String(m.uid || ''), kind: m.kind === 'system' ? 'system' : 'user', text: String(m.text || ''),
            at: m.createdAt && m.createdAt.toMillis ? m.createdAt.toMillis() : Date.now(), reactions: m.reactions || {}, pending: doc.metadata.hasPendingWrites };
        }).reverse();
        chat.status = 'ready';
        updateUnread();
        if (state.tab === 'chat') render();
      }, function (err) {
        chat.status = 'error';
        chat.err = err && err.code === 'permission-denied' ? 'Chat access was refused. Close and reopen the app.' : 'Chat lost its connection. Pull to refresh or reopen the app.';
        if (state.tab === 'chat') render();
      });
      if (pushState() === 'granted') registerPush().catch(function () { /* try again next launch */ });
    }).catch(function (e) {
      chat.status = 'error'; chat.err = e.message;
      if (state.tab === 'chat') render();
    });
  }

  function updateUnread() {
    if (state.tab === 'chat' && document.visibilityState === 'visible') markRead();
    var n = chat.msgs.filter(function (m) { return m.uid !== chat.uid && m.at > chat.lastRead; }).length;
    chat.unread = n;
    var ti = document.querySelector('.tabbar [data-tab="chat"] .ti');
    if (ti) {
      var b = ti.querySelector('.badge');
      if (n && !b) { b = h('span', { class: 'badge' }); ti.appendChild(b); }
      if (b) { if (n) b.textContent = n > 9 ? '9+' : String(n); else b.remove(); }
      var btn = ti.parentNode; btn.setAttribute('aria-label', n ? 'Chat, ' + n + ' unread' : 'Chat');
    }
    try { if (n && navigator.setAppBadge) navigator.setAppBadge(n); else if (navigator.clearAppBadge) navigator.clearAppBadge(); } catch (e) { /* not supported */ }
  }

  function markRead() {
    var newest = chat.msgs.length ? chat.msgs[chat.msgs.length - 1].at : 0;
    if (!newest || newest <= chat.lastRead) return;
    chat.lastRead = newest;
    lsSet(LS.chatRead, String(newest));
    clearTimeout(readTimer);
    readTimer = setTimeout(function () {
      if (!chat.uid) return;
      firebase.firestore().collection('members').doc(chat.uid).set({
        lastRead: firebase.firestore.Timestamp.fromMillis(chat.lastRead), updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true }).catch(function () { /* next read will retry */ });
    }, 1500);
  }

  function sendMsg(text) {
    text = String(text || '').trim();
    if (!text || chat.status !== 'ready') return false;
    if (text.length > 500) { toast('Keep it under 500 characters.', true); return false; }
    var ref = firebase.firestore().collection('messages').doc();
    ref.set({ uid: chat.uid, kind: 'user', text: text, createdAt: firebase.firestore.FieldValue.serverTimestamp(), reactions: {} })
      .then(function () { api('chat.notify', { id: ref.id }).catch(function () { /* the message is sent; only the buzz failed */ }); })
      .catch(function (e) {
        toast(e && e.code === 'permission-denied' ? 'Message refused. Reopen the app and try again.' : 'Message didn\'t send. Check your connection.', true);
        var ta = document.querySelector('.composer textarea');
        if (ta && !ta.value) { ta.value = text; chat.draft = text; }
      });
    return true;
  }

  function toggleReaction(m, emoji) {
    if (chat.status !== 'ready') return;
    var path = new firebase.firestore.FieldPath('reactions', chat.uid);
    var mine = m.reactions[chat.uid] === emoji;
    firebase.firestore().collection('messages').doc(m.id)
      .update(path, mine ? firebase.firestore.FieldValue.delete() : emoji)
      .catch(function () { toast('Couldn\'t add that reaction. Try again.', true); });
  }

  function openMessageMenu(m) {
    var panel = sheetPanel(m.kind === 'system' ? 'React' : (m.uid === chat.uid ? 'Your message' : m.uid), null);
    var row = h('div', { class: 'react-pick' });
    REACTIONS.forEach(function (em) {
      row.appendChild(h('button', { type: 'button', class: 'emoji' + (m.reactions[chat.uid] === em ? ' on' : ''), 'aria-label': 'React ' + em,
        onclick: function () { closeSheet(); toggleReaction(m, em); } }, em));
    });
    panel.appendChild(row);
    if (m.kind === 'user' && m.uid === chat.uid) {
      panel.appendChild(h('button', { class: 'btn danger', type: 'button', style: 'width:100%;margin-top:14px', onclick: function () {
        closeSheet();
        firebase.firestore().collection('messages').doc(m.id).delete().catch(function () { toast('Couldn\'t delete it. Try again.', true); });
      } }, 'Delete message'));
    }
  }

  function reactRow(m) {
    var counts = {};
    Object.keys(m.reactions || {}).forEach(function (u) { var e = m.reactions[u]; if (e) (counts[e] = counts[e] || []).push(u); });
    var keys = Object.keys(counts);
    if (!keys.length) return null;
    return h('div', { class: 'reacts' }, keys.map(function (e) {
      var mine = counts[e].indexOf(chat.uid) !== -1;
      return h('button', { type: 'button', class: 'react' + (mine ? ' on' : ''), 'aria-label': e + ' from ' + counts[e].join(', '), title: counts[e].join(', '),
        onclick: function () { toggleReaction(m, e); } }, e + ' ' + counts[e].length);
    }));
  }

  function chatDayLabel(ms) {
    var d = new Date(ms), t = new Date();
    var day = function (x) { return new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(); };
    var diff = Math.round((day(t) - day(d)) / 864e5);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function messageEl(m, prev) {
    if (m.kind === 'system') {
      return h('div', { class: 'sys' },
        h('button', { type: 'button', class: 'sys-card', onclick: function () { openMessageMenu(m); } },
          h('span', { class: 'sys-from', text: 'Mockingjay · ' + fmtClock(m.at) }), h('span', { class: 'sys-text', text: m.text })),
        reactRow(m));
    }
    var mine = m.uid === chat.uid;
    var grouped = prev && prev.kind === 'user' && prev.uid === m.uid && m.at - prev.at < 5 * 60 * 1000 && chatDayLabel(prev.at) === chatDayLabel(m.at);
    return h('div', { class: 'msg' + (mine ? ' mine' : '') + (grouped ? ' grouped' : '') + (m.pending ? ' pending' : '') },
      mine ? null : (grouped ? h('span', { class: 'av-gap' }) : avatar(m.uid, 30)),
      h('div', { class: 'msg-body' },
        grouped ? null : h('div', { class: 'msg-meta', text: (mine ? '' : m.uid + ' · ') + fmtClock(m.at) }),
        h('button', { type: 'button', class: 'msg-bubble', onclick: function () { openMessageMenu(m); }, text: m.text }),
        reactRow(m)));
  }

  function nearBottom() { return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160; }
  function scrollToEnd() { window.scrollTo(0, document.documentElement.scrollHeight); }

  function drawChatList(list, stick) {
    list.textContent = '';
    if (!chat.msgs.length) {
      list.appendChild(h('div', { class: 'empty', style: 'padding:30px 10px' }, h('h2', { text: 'Quiet in here' }), h('p', { text: 'Start the smack talk. Picks revealed at kickoff and graded bets post here automatically.' })));
      return;
    }
    var lastDay = null, prev = null;
    chat.msgs.forEach(function (m) {
      var dl = chatDayLabel(m.at);
      if (dl !== lastDay) { list.appendChild(h('div', { class: 'chat-day', text: dl })); lastDay = dl; prev = null; }
      list.appendChild(messageEl(m, prev));
      prev = m;
    });
    if (stick) requestAnimationFrame(scrollToEnd);
  }

  function pushBanner() {
    if (lsGet(LS.pushAsk) === 'no') return null;
    var ps = pushState();
    if (ps === 'install') {
      return h('div', { class: 'card notice push-ask' }, h('div', null,
        h('b', { text: 'Want notifications?' }),
        h('p', { class: 'muted small', style: 'margin:4px 0 0', text: 'Add Mockingjay to your Home Screen (Share › Add to Home Screen) and open it from there. iPhone only allows notifications for installed apps.' })),
        h('button', { class: 'x', type: 'button', 'aria-label': 'Dismiss', onclick: function () { lsSet(LS.pushAsk, 'no'); render(); } }, '×'));
    }
    if (ps === 'default') {
      var btn = h('button', { class: 'btn primary', type: 'button', style: 'margin-top:10px', onclick: function () { turnOnPush(btn); } }, 'Turn on notifications');
      return h('div', { class: 'card notice push-ask' }, h('div', null,
        h('b', { text: 'Get a buzz when it matters' }),
        h('p', { class: 'muted small', style: 'margin:4px 0 0', text: 'New messages, picks revealed at kickoff, your graded bets, and a heads-up when you have wagers left.' }), btn),
        h('button', { class: 'x', type: 'button', 'aria-label': 'Not now', onclick: function () { lsSet(LS.pushAsk, 'no'); render(); } }, '×'));
    }
    if (ps === 'denied') {
      return h('div', { class: 'card notice push-ask' }, h('p', { class: 'muted small', style: 'margin:0', text: 'Notifications are off for Mockingjay. To turn them on, go to your phone\'s Settings › Notifications › Mockingjay.' }),
        h('button', { class: 'x', type: 'button', 'aria-label': 'Dismiss', onclick: function () { lsSet(LS.pushAsk, 'no'); render(); } }, '×'));
    }
    return null;
  }

  function renderChat() {
    if (chat.status === 'off') {
      return h('div', { class: 'card soon', style: 'margin-top:10px' },
        h('div', { class: 'bubble' }, h('span', { style: 'font-size:28px', 'aria-hidden': 'true' }, '💬')),
        h('h2', { text: 'Chat is almost ready' }),
        h('p', { class: 'muted', text: 'Ryan is switching it on. Check back soon.' }));
    }
    if (chat.status === 'error') {
      return h('div', { class: 'empty' }, h('h2', { text: 'Chat didn\'t load' }), h('p', { text: chat.err }),
        h('button', { class: 'btn primary', type: 'button', onclick: function () { chat.status = 'off'; startChat(); render(); } }, 'Try again'));
    }
    var list = h('div', { class: 'chat-list', id: 'chat-list', 'aria-live': 'polite' });
    if (chat.status === 'loading') { for (var i = 0; i < 3; i++) list.appendChild(h('div', { class: 'skel', style: 'height:56px' })); }
    else drawChatList(list, true);

    var ta = h('textarea', { rows: '1', maxlength: '500', placeholder: 'Talk your smack…', 'aria-label': 'Message', enterkeyhint: 'send' });
    ta.value = chat.draft || '';
    var send = h('button', { class: 'send', type: 'button', 'aria-label': 'Send', disabled: chat.status !== 'ready' || !ta.value.trim() },
      svgSend());
    var grow = function () { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 120) + 'px'; send.disabled = chat.status !== 'ready' || !ta.value.trim(); };
    var doSend = function () { if (sendMsg(ta.value)) { ta.value = ''; chat.draft = ''; grow(); requestAnimationFrame(scrollToEnd); } };
    ta.addEventListener('input', function () { chat.draft = ta.value; grow(); });
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && window.matchMedia && window.matchMedia('(pointer: fine)').matches) { e.preventDefault(); doSend(); }
    });
    ta.addEventListener('focus', function () { setTimeout(function () { placeComposer(); scrollToEnd(); }, 250); });
    ta.addEventListener('blur', function () { setTimeout(placeComposer, 100); });
    send.addEventListener('click', function () { doSend(); ta.focus(); });
    setTimeout(grow, 0);
    var composer = h('div', { class: 'composer' }, h('div', { class: 'composer-in' }, ta, send));
    return [h('div', { id: 'push-slot' }, pushBanner()), list, composer];
  }

  /** Repaints only the messages so a half-typed message and the keyboard stay put. */
  function refreshChatView() {
    var list = $('chat-list');
    if (!list || chat.status !== 'ready') return false;
    var stick = nearBottom();
    drawChatList(list, stick);
    var slot = $('push-slot'); if (slot) { slot.textContent = ''; add(slot, pushBanner()); }
    var send = document.querySelector('.composer .send'), ta = document.querySelector('.composer textarea');
    if (send && ta) send.disabled = !ta.value.trim();
    return true;
  }

  function svgSend() {
    var s = svgEl('svg', { viewBox: '0 0 24 24', width: '22', height: '22', 'aria-hidden': 'true' });
    s.appendChild(svgEl('path', { d: 'M4 12l16-8-6 16-2.5-6.5L4 12z', fill: 'currentColor' }));
    return s;
  }

  /** Keeps the message box above the keyboard on phones. */
  function placeComposer() {
    var c = document.querySelector('.composer');
    if (!c) { document.body.classList.remove('typing'); return; }
    var vv = window.visualViewport;
    var kb = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    var typing = kb > 80;
    document.body.classList.toggle('typing', typing);
    c.style.bottom = typing ? kb + 'px' : '';
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', placeComposer);
    window.visualViewport.addEventListener('scroll', placeComposer);
  }

  // ---------- push notifications ----------
  /** install (iPhone browser tab: needs the Home Screen app) | unsupported | default | granted | denied */
  function pushState() {
    if (isIOS && !isStandalone) return 'install';
    if (!FB || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
    return Notification.permission;
  }

  /** Must run straight from a tap: iPhone only shows the permission prompt for a direct tap. */
  function turnOnPush(btn) {
    if (btn) btn.disabled = true;
    var ask;
    try { ask = Notification.requestPermission(); } catch (e) { ask = null; }
    Promise.resolve(ask).then(function (p) {
      p = p || Notification.permission;
      if (p !== 'granted') throw new Error(p === 'denied' ? 'Notifications are blocked. Turn them on in Settings › Notifications › Mockingjay.' : 'Notifications weren\'t turned on.');
      return registerPush();
    }).then(function () {
      toast('Notifications are on');
      render();
    }).catch(function (e) {
      if (btn) btn.disabled = false;
      toast(e.message || 'Couldn\'t turn on notifications.', true);
      render();
    });
  }

  /** Registers this phone with Firebase Cloud Messaging and saves its token for the league's script. */
  function registerPush() {
    var reg;
    return navigator.serviceWorker.register('sw.js', { scope: './' })
      .then(function (r) { reg = r; return fbInit(); })
      .then(function () { return msgPromise || (msgPromise = loadScript(FB_SDK + 'firebase-messaging-compat.js').catch(function (e) { msgPromise = null; throw e; })); })
      .then(function () { return navigator.serviceWorker.ready; })
      .then(function () { return firebase.messaging().getToken({ vapidKey: FB.vapidKey, serviceWorkerRegistration: reg }); })
      .then(function (token) {
        if (!token) throw new Error('This phone didn\'t give a notification address. Try again.');
        return sha256Hex(token).then(function (id) {
          var mark = lsGet(LS.pushTok) || '';
          var parts = mark.split('|');
          if (parts[0] === id && parts[1] === chat.uid && Date.now() - Number(parts[2] || 0) < 7 * 864e5) return;
          return firebase.firestore().collection('pushTokens').doc(id).set({
            uid: firebase.auth().currentUser.uid, token: token,
            platform: isIOS ? 'ios' : /android/i.test(ua) ? 'android' : 'web',
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
          }).then(function () { lsSet(LS.pushTok, id + '|' + firebase.auth().currentUser.uid + '|' + Date.now()); });
        });
      });
  }

  function sha256Hex(s) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }

  /** Where a tapped notification should land. */
  function openFromLink(url) {
    var m = String(url || '').match(/#(\w+)/);
    var where = m ? m[1] : '';
    if (where === 'admin') { if (state.data && state.data.isAdmin) openProfile(false); return; }
    if (/^(picks|week|chat|standings|stats)$/.test(where)) go(where);
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'open') openFromLink(e.data.url);
    });
  }

  function notificationSettings() {
    var ps = pushState();
    var box = h('div', { class: 'stack' });
    if (ps === 'granted') {
      var test = h('button', { class: 'btn secondary', type: 'button', onclick: function () {
        test.disabled = true;
        registerPush().then(function () { return api('push.test'); })
          .then(function (r) { test.disabled = false; toast(r.message); })
          .catch(function (e) { test.disabled = false; toast(e.message, true); });
      } }, 'Send me a test notification');
      box.appendChild(h('p', { class: 'muted small', style: 'margin:0', text: 'On for this phone: chat messages, picks revealed at kickoff, your graded bets, and reminders when you have wagers left.' }));
      box.appendChild(test);
    } else if (ps === 'default') {
      var on = h('button', { class: 'btn primary', type: 'button', onclick: function () { closeSheet(); turnOnPush(null); } }, 'Turn on notifications');
      box.appendChild(on);
    } else if (ps === 'denied') {
      box.appendChild(h('p', { class: 'muted small', style: 'margin:0', text: 'Blocked. Turn them on in your phone\'s Settings › Notifications › Mockingjay.' }));
    } else if (ps === 'install') {
      box.appendChild(h('p', { class: 'muted small', style: 'margin:0', text: 'Add Mockingjay to your Home Screen first. iPhone only allows notifications for installed apps.' }));
    } else {
      box.appendChild(h('p', { class: 'muted small', style: 'margin:0', text: 'This browser doesn\'t support notifications.' }));
    }
    return box;
  }

  // ---------- Standings ----------
  function standingsOrEmpty() {
    var s = state.data.standings;
    if (!s || !s.players || !s.lastGradedWeek) return null;
    return s;
  }

  function renderStandings() {
    var s = standingsOrEmpty(), me = state.data.player;
    if (!s) return h('div', { class: 'empty' }, h('h2', { text: 'No results yet' }), h('p', { text: 'Standings appear after the first graded bets.' }));
    var P = s.players;
    var leader = P[0], second = P[1];
    var gap = second ? leader.bankroll - second.bankroll : 0;
    var others = P.slice(1).map(function (p, i) { return i === 0 ? p.name + ' is chasing' : p.name + ' is ' + money(leader.bankroll - p.bankroll, { whole: true }) + ' back'; });
    var label = s.weekLabels && s.weekLabels[s.lastGradedWeek] ? s.weekLabels[s.lastGradedWeek] : 'Week ' + s.lastGradedWeek;
    var gradedCount = P.reduce(function (n, p) { return n + p.bets; }, 0);
    var out = [h('div', { class: 'lead' },
      h('div', { class: 'eyebrow', text: 'Through ' + label }),
      h('h2', { text: gap > 0.004 ? leader.name + ' leads by ' + money(gap, { cents: true }) : 'All square at the top' }),
      h('p', { text: others.join(', ') + '.' }),
      h('div', { class: 'lead-stats' },
        h('div', null, h('span', { text: 'Total pot' }), h('b', { class: 'num', text: money(s.pot, { whole: true }) })),
        h('div', null, h('span', { text: 'Vs. start' }), h('b', { class: 'num ' + cls(s.pot - s.start * P.length), text: money(s.pot - s.start * P.length, { signed: true, cents: true }) })),
        h('div', null, h('span', { text: 'Bets graded' }), h('b', { class: 'num', text: String(gradedCount) }))))];
    out.push(h('div', { class: 'section-title', text: 'Leaderboard · started at ' + money(s.start, { whole: true }) }));
    P.forEach(function (p) {
      var st = p.streak && p.streak.kind ? (p.streak.kind === 'w' ? 'W' : 'L') + p.streak.n : '—';
      var hot = p.streak && p.streak.kind === 'w' && p.streak.n >= 3;
      out.push(h('button', { class: 'player' + (p.name === me ? ' me' : ''), type: 'button', onclick: function () { state.opp = p.name === me ? null : p.name; lsSet(LS.opp, state.opp || ''); go('stats'); } },
        h('div', { class: 'p-top' },
          h('span', { class: 'rank' + (p.rank === 1 ? ' first' : ''), text: String(p.rank) }),
          avatar(p.name),
          h('div', { style: 'min-width:0' }, h('div', { class: 'p-name' }, p.name, p.name === me ? h('span', { class: 'pill mint', text: 'You' }) : null),
            h('div', { class: 'p-sub', text: p.lastWeekNet === null ? 'Sat out ' + label.replace(/^Week/, 'week') : label + ': ' + money(p.lastWeekNet, { signed: true, cents: true }) })),
          h('div', { class: 'p-money' }, h('b', { class: 'num', text: money(p.bankroll, { whole: true }) }), h('span', { class: 'pill ' + (p.delta >= 0 ? 'mint' : 'red'), text: money(p.delta, { signed: true, cents: Math.abs(p.delta) < 1000 }) }))),
        h('div', { class: 'p-grid' },
          h('div', null, h('span', { text: 'Record' }), h('b', { text: p.record.w + '-' + p.record.l + (p.record.p ? '-' + p.record.p : '') })),
          h('div', null, h('span', { text: 'Win %' }), h('b', { text: pct(p.winPct) })),
          h('div', null, h('span', { text: 'ROI' }), h('b', { class: cls(p.roi || 0), text: signPct(p.roi) })),
          h('div', null, h('span', { text: 'Streak' }), h('b', { text: (hot ? '🔥 ' : '') + st })))));
    });
    out.push(h('p', { class: 'muted small', style: 'text-align:center', text: 'Tap a player to compare stats head to head. Updated ' + (hasTs(s.updatedMs) ? fmtStamp(s.updatedMs) : (s.updated || '')) }));
    return out;
  }

  // ---------- Stats ----------
  function typeWinPct(t) { var d = t.w + t.l; return d ? t.w / d : null; }
  function avgOf(arr) { var v = arr.filter(function (x) { return x !== null && x !== undefined && !isNaN(x); }); return v.length ? v.reduce(function (a, b) { return a + b; }, 0) / v.length : null; }

  function renderStats() {
    var s = standingsOrEmpty(), meName = state.data.player;
    if (!s) return h('div', { class: 'empty' }, h('h2', { text: 'No stats yet' }), h('p', { text: 'Stats appear after the first graded bets.' }));
    var P = s.players;
    var me = P.filter(function (p) { return p.name === meName; })[0] || P[0];
    var others = P.filter(function (p) { return p.name !== me.name; });
    if (state.opp && !others.some(function (p) { return p.name === state.opp; })) state.opp = null; // null = just my stats
    var opp = P.filter(function (p) { return p.name === state.opp; })[0] || null;
    var lg = {
      bankroll: avgOf(P.map(function (p) { return p.bankroll; })),
      winPct: avgOf(P.map(function (p) { return p.winPct; })),
      roi: avgOf(P.map(function (p) { return p.roi; })),
      ML: avgOf(P.map(function (p) { return typeWinPct(p.byType.ML || { w: 0, l: 0 }); })),
      Spread: avgOf(P.map(function (p) { return typeWinPct(p.byType.Spread || { w: 0, l: 0 }); })),
      Total: avgOf(P.map(function (p) { return typeWinPct(p.byType.Total || { w: 0, l: 0 }); }))
    };

    var out = [h('div', { class: 'section-title', text: opp ? 'Head to head' : 'Your stats' })];
    if (others.length) {
      var select = h('select', { 'aria-label': 'Compare with', onchange: function (e) { state.opp = e.target.value || null; lsSet(LS.opp, state.opp || ''); render(); } });
      var none = h('option', { value: '', text: 'Just me' }); if (!opp) none.selected = true; select.appendChild(none);
      others.forEach(function (p) { var o = h('option', { value: p.name, text: 'vs ' + p.name }); if (opp && p.name === opp.name) o.selected = true; select.appendChild(o); });
      out.push(h('div', { class: 'vs' }, h('b', { text: me.name + (opp ? ' (you)' : '') }), select));
    }

    var rows = [
      ['Bankroll', me.bankroll, opp && opp.bankroll, lg.bankroll, function (v) { return money(v, { whole: true }); }, 1],
      ['Season +/−', me.delta, opp && opp.delta, null, function (v) { return money(v, { signed: true, whole: true }); }, 1],
      ['Win %', me.winPct, opp && opp.winPct, lg.winPct, pct, 1],
      ['ROI', me.roi, opp && opp.roi, lg.roi, signPct, 1],
      ['Moneyline win %', typeWinPct(me.byType.ML), opp && typeWinPct(opp.byType.ML), lg.ML, pct, 1],
      ['Spread win %', typeWinPct(me.byType.Spread), opp && typeWinPct(opp.byType.Spread), lg.Spread, pct, 1],
      ['O/U Total win %', typeWinPct(me.byType.Total), opp && typeWinPct(opp.byType.Total), lg.Total, pct, 1],
      ['Bets graded', me.bets, opp && opp.bets, null, String, 0]
    ];
    var table = h('table', { class: 'h2h' }, h('thead', null, h('tr', null, h('th', { text: '' }), h('th', { text: 'You' }), opp ? h('th', { text: opp.name }) : null, h('th', { text: 'League' }))));
    var tb = h('tbody');
    rows.forEach(function (r) {
      var a = r[1], b = r[2], fmt = r[4], compare = r[5];
      var aWin = compare && opp && a !== null && b !== null && a > b + 1e-9;
      var bWin = compare && opp && a !== null && b !== null && b > a + 1e-9;
      tb.appendChild(h('tr', null, h('td', { text: r[0] }),
        h('td', { class: aWin ? 'win' : '', text: a === null ? '—' : fmt(a) }),
        opp ? h('td', { class: bWin ? 'win' : '', text: b === null || b === undefined ? '—' : fmt(b) }) : null,
        h('td', { class: 'lg', text: r[3] === null || r[3] === undefined ? '' : fmt(r[3]) })));
    });
    var streakTxt = function (p) { return p.streak && p.streak.kind ? (p.streak.kind === 'w' ? 'W' : 'L') + p.streak.n : '—'; };
    tb.appendChild(h('tr', null, h('td', { text: 'Streak' }), h('td', { text: streakTxt(me) }), opp ? h('td', { text: streakTxt(opp) }) : null, h('td', { class: 'lg', text: '' })));
    table.appendChild(tb);
    out.push(h('div', { class: 'card', style: 'margin-top:10px' }, table));

    out.push(h('div', { class: 'section-title', text: 'Bankroll over the season' }));
    out.push(h('div', { class: 'card chart' }, bankrollChart(s, me, opp)));

    out.push(h('div', { class: 'section-title', text: 'Your highlights' }));
    var types = ['ML', 'Spread', 'Total'].map(function (t) { var x = me.byType[t] || { w: 0, l: 0, net: 0, wagered: 0 }; return { t: t, net: x.net, roi: x.wagered ? x.net / x.wagered : null, n: x.w + x.l + (x.p || 0) }; }).filter(function (x) { return x.n > 0; });
    types.sort(function (a, b) { return b.net - a.net; });
    var label = function (t) { return t === 'ML' ? 'Moneyline' : t === 'Total' ? 'O/U Total' : t; };
    out.push(h('div', { class: 'hl' },
      hlBox('Biggest win', me.best ? money(me.best.net, { signed: true, cents: true }) : '—', me.best ? me.best.pick + ' · wk ' + me.best.week : ''),
      hlBox('Biggest loss', me.worst ? money(me.worst.net, { signed: true, cents: true }) : '—', me.worst ? me.worst.pick + ' · wk ' + me.worst.week : ''),
      hlBox('Best bet type', types.length ? label(types[0].t) : '—', types.length ? money(types[0].net, { signed: true, whole: true }) + ' · ROI ' + signPct(types[0].roi) : ''),
      hlBox('Toughest bet type', types.length > 1 ? label(types[types.length - 1].t) : '—', types.length > 1 ? money(types[types.length - 1].net, { signed: true, whole: true }) : '')));
    return out;
  }
  function hlBox(t, v, sub) { return h('div', null, h('span', { text: t }), h('b', { text: v }), sub ? h('small', { text: sub }) : null); }

  function bankrollChart(s, me, opp) {
    var W = 340, H = 200, L = 46, R = 12, T = 12, B = 26;
    var series = s.players.map(function (p) { return p.series; });
    var all = [].concat.apply([], series);
    var lo = Math.min.apply(null, all), hi = Math.max.apply(null, all);
    var pad = Math.max(200, (hi - lo) * 0.12); lo -= pad; hi += pad;
    var n = Math.max(2, series[0].length);
    var x = function (i) { return L + (W - L - R) * i / (n - 1); };
    var y = function (v) { return T + (H - T - B) * (1 - (v - lo) / (hi - lo)); };
    var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Bankroll by week for every player' });
    // grid + labels
    var steps = 4;
    for (var i = 0; i <= steps; i++) {
      var v = lo + (hi - lo) * i / steps;
      svg.appendChild(svgEl('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: '#262D37', 'stroke-width': 1 }));
      var t = svgEl('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end', 'font-size': 10, fill: '#6B7480' }); t.textContent = '$' + (v / 1000).toFixed(1) + 'k'; svg.appendChild(t);
    }
    svg.appendChild(svgEl('line', { x1: L, x2: W - R, y1: y(s.start), y2: y(s.start), stroke: '#4A5260', 'stroke-dasharray': '3 3', 'stroke-width': 1 }));
    [0, n - 1].forEach(function (i) { var t = svgEl('text', { x: x(i), y: H - 8, 'text-anchor': i ? 'end' : 'start', 'font-size': 10, fill: '#6B7480' }); t.textContent = i ? 'Wk ' + (n - 1) : 'Start'; svg.appendChild(t); });
    var order = s.players.slice().sort(function (a, b) { var r = function (p) { return p.name === me.name ? 2 : opp && p.name === opp.name ? 1 : 0; }; return r(a) - r(b); });
    order.forEach(function (p) {
      var isMe = p.name === me.name, isOpp = opp && p.name === opp.name;
      var pts = p.series.map(function (v, i) { return x(i).toFixed(1) + ',' + y(v).toFixed(1); }).join(' ');
      svg.appendChild(svgEl('polyline', { points: pts, fill: 'none', stroke: isMe ? '#3DDC97' : isOpp ? '#F5B451' : '#4A5260', 'stroke-width': isMe ? 3 : isOpp ? 2.5 : 1.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
      var last = p.series[p.series.length - 1];
      if (isMe || isOpp) svg.appendChild(svgEl('circle', { cx: x(p.series.length - 1), cy: y(last), r: 4, fill: isMe ? '#3DDC97' : '#F5B451' }));
    });
    var legend = h('div', { class: 'legend' }, h('span', null, h('i', { style: 'background:#3DDC97' }), 'You'),
      opp ? h('span', null, h('i', { style: 'background:#F5B451' }), opp.name) : null,
      s.players.length > 2 ? h('span', null, h('i', { style: 'background:#4A5260' }), 'Rest of league') : null,
      h('span', null, h('i', { style: 'background:#4A5260;height:1px;border-top:1px dashed #6B7480' }), 'Starting bankroll'));
    var wrap = h('div'); wrap.appendChild(svg); wrap.appendChild(legend);
    return wrap;
  }

  // =========================================================
  // ROUND 2A: profiles, avatars, welcome tour, invites, admin
  // =========================================================
  var EMOJI_PICKS = ['🏈', '🦅', '🐻', '🦁', '🐐', '💰', '🔥', '😈', '🦬', '🐴', '🐬', '⚡', '🏆', '🎯', '🧊', '🍀', '🦈', '🐯'];
  var COLOR_PICKS = ['#3DDC97', '#F5B451', '#7AA7FF', '#F07AB4', '#B79CFF', '#5ED3E6', '#FF8A65', '#C5E063'];
  var profiles = {};
  try { var pc = JSON.parse(lsGet(LS.profiles) || 'null'); if (pc && pc.map) profiles = pc.map; } catch (e) { /* ignore */ }

  function refreshProfiles(version) {
    var pc = null; try { pc = JSON.parse(lsGet(LS.profiles) || 'null'); } catch (e) { pc = null; }
    if (pc && pc.v === version && pc.token === state.token) return Promise.resolve();
    return api('profiles').then(function (map) {
      profiles = map || {};
      lsSet(LS.profiles, JSON.stringify({ v: version, token: state.token, map: profiles }));
      render();
    }).catch(function () { /* avatars fall back to initials */ });
  }

  function afterLoad() {
    var d = state.data;
    if (!d) return;
    if (d.profilesVersion) refreshProfiles(d.profilesVersion);
    startChat();
    var meBtn = $('me'); if (meBtn) { meBtn.hidden = false; meBtn.textContent = ''; meBtn.appendChild(avatar(d.player, 32)); }
    var ready = isStandalone || !isIOS; // on iPhone, set up after installing to the Home Screen
    if (!ready || $('sheet').hidden === false || state.tourOn) return;
    if (d.me && !d.me.exists && !state.profilePrompted) { state.profilePrompted = true; openProfile(true); return; }
    if (d.me && !d.me.tour && sessionStorageGet('mj_tour_later') !== '1' && !state.tourShown) { state.tourShown = true; setTimeout(startTour, 350); }
  }
  function sessionStorageGet(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }
  function sessionStorageSet(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  // ---------- profile sheet ----------
  function sheetPanel(title, sub) {
    var s = $('sheet'); s.textContent = ''; s.hidden = false;
    var panel = h('div', { class: 'sheet-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
    panel.appendChild(h('div', { class: 'grab' }));
    panel.appendChild(h('div', { class: 'sheet-head' },
      h('div', null, h('h2', { text: title }), sub ? h('div', { class: 'muted small', text: sub }) : null),
      h('button', { class: 'close', type: 'button', 'aria-label': 'Close', onclick: closeSheet }, '×')));
    s.appendChild(panel);
    s.onclick = function (e) { if (e.target === s) closeSheet(); };
    return panel;
  }

  /** The avatar / emoji / color / photo picker, shared by the profile sheet and the join screen. */
  function profileEditor(initial, onChange) {
    var st = { emoji: initial.emoji || '', color: initial.color || COLOR_PICKS[0], photo: initial.photo || '' };
    var wrap = h('div', { class: 'pe' });
    var preview = h('div', { class: 'pe-preview' });
    var err = h('div', { class: 'err', role: 'alert' });
    function drawPreview() {
      preview.textContent = '';
      preview.appendChild(avatarFrom(initial.name || '?', st, 84));
      onChange(st);
    }
    var file = h('input', { type: 'file', accept: 'image/*', class: 'visually-hidden', 'aria-label': 'Choose a photo' });
    file.addEventListener('change', function () {
      var f = file.files && file.files[0]; if (!f) return;
      err.textContent = 'Preparing photo…';
      shrinkPhoto(f).then(function (url) { st.photo = url; err.textContent = ''; drawPreview(); })
        .catch(function () { err.textContent = 'Couldn\'t read that photo. Try another one.'; });
    });
    wrap.appendChild(h('div', { class: 'pe-top' }, preview, h('div', { class: 'pe-actions' },
      h('button', { class: 'btn secondary', type: 'button', onclick: function () { file.click(); } }, 'Choose photo'),
      h('button', { class: 'btn secondary', type: 'button', onclick: function () { st.photo = ''; drawPreview(); } }, 'Use emoji'),
      file)));
    var grid = h('div', { class: 'emoji-grid', role: 'group', 'aria-label': 'Emoji' });
    EMOJI_PICKS.forEach(function (em) {
      grid.appendChild(h('button', { type: 'button', class: 'emoji', 'aria-label': 'Use ' + em, onclick: function () { st.emoji = em; st.photo = ''; drawPreview(); } }, em));
    });
    var custom = h('input', { type: 'text', class: 'emoji-input', maxlength: '8', placeholder: 'Any emoji', 'aria-label': 'Type any emoji' });
    custom.addEventListener('input', function () { var v = custom.value.trim(); if (v && !/[A-Za-z0-9]/.test(v)) { st.emoji = v; st.photo = ''; drawPreview(); } });
    grid.appendChild(custom);
    wrap.appendChild(h('div', { class: 'pe-label', text: 'Emoji' }));
    wrap.appendChild(grid);
    var colors = h('div', { class: 'color-row', role: 'group', 'aria-label': 'Color' });
    COLOR_PICKS.forEach(function (c) {
      var b = h('button', { type: 'button', class: 'swatch', 'aria-label': 'Color ' + c, onclick: function () { st.color = c; drawColors(); drawPreview(); } });
      b.style.background = c; colors.appendChild(b);
    });
    function drawColors() { colors.querySelectorAll('.swatch').forEach(function (b, i) { b.setAttribute('aria-pressed', COLOR_PICKS[i] === st.color ? 'true' : 'false'); }); }
    wrap.appendChild(h('div', { class: 'pe-label', text: 'Your color (frames your avatar and your line on charts)' }));
    wrap.appendChild(colors);
    wrap.appendChild(err);
    drawColors(); drawPreview();
    return wrap;
  }

  /** Square-crops and shrinks a photo on the phone so it uploads fast and fits the league's storage. */
  function shrinkPhoto(fileObj) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = reject;
      reader.onload = function () {
        var img = new Image();
        img.onerror = reject;
        img.onload = function () {
          var sizes = [256, 200, 160, 128], q = [0.82, 0.75, 0.7, 0.65];
          for (var i = 0; i < sizes.length; i++) {
            var S = sizes[i], c = document.createElement('canvas'); c.width = S; c.height = S;
            var side = Math.min(img.width, img.height), sx = (img.width - side) / 2, sy = (img.height - side) / 2;
            c.getContext('2d').drawImage(img, sx, sy, side, side, 0, 0, S, S);
            var url = c.toDataURL('image/jpeg', q[i]);
            if (url.length <= 44000) return resolve(url);
          }
          reject(new Error('too big'));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(fileObj);
    });
  }

  function openProfile(firstRun) {
    var d = state.data, mine = profiles[d.player] || {};
    var panel = sheetPanel(firstRun ? 'Set up your profile' : 'Your profile', firstRun ? 'Pick a photo or an emoji. The league sees it next to your name.' : d.player);
    var current = { name: d.player, emoji: mine.emoji || (d.me && d.me.emoji) || '', color: mine.color || (d.me && d.me.color) || colorFor(d.player), photo: mine.photo || '' };
    var pick = current;
    panel.appendChild(profileEditor(current, function (st) { pick = st; }));
    var saveErr = h('div', { class: 'err', role: 'alert' });
    var save = h('button', { class: 'btn primary', type: 'button', style: 'width:100%;margin-top:12px', onclick: function () {
      save.disabled = true; saveErr.textContent = '';
      var before = profiles[d.player];
      profiles[d.player] = { emoji: pick.emoji, color: pick.color, photo: pick.photo, tour: (before && before.tour) || '' };
      api('profile.save', { emoji: pick.emoji, color: pick.color, photo: pick.photo }).then(function () {
        d.me = d.me || {}; d.me.exists = true;
        lsSet(LS.profiles, JSON.stringify({ v: 'local-' + Date.now(), token: state.token, map: profiles }));
        closeSheet(); render(); afterLoad(); toast('Profile saved');
      }).catch(function (e) { profiles[d.player] = before; save.disabled = false; saveErr.textContent = e.message; });
    } }, firstRun ? 'Save and continue' : 'Save profile');
    panel.appendChild(save); panel.appendChild(saveErr);
    if (firstRun) return;

    panel.appendChild(h('div', { class: 'section-title', text: 'Invite a friend' }));
    panel.appendChild(inviteForm(false));
    panel.appendChild(h('div', { class: 'section-title', text: 'Notifications' }));
    panel.appendChild(notificationSettings());
    panel.appendChild(h('div', { class: 'section-title', text: 'App' }));
    panel.appendChild(h('div', { class: 'stack' },
      h('button', { class: 'btn secondary', type: 'button', onclick: function () { closeSheet(); startTour(); } }, 'Replay the tour')));
    if (d.isAdmin) {
      panel.appendChild(h('div', { class: 'section-title', text: 'League admin' }));
      var adminBox = h('div', { class: 'stack' }, h('div', { class: 'skel', style: 'height:60px' }));
      panel.appendChild(adminBox);
      api('admin.list').then(function (list) { drawAdmin(adminBox, list); }).catch(function (e) { adminBox.textContent = e.message; });
    }
  }

  function inviteForm(asAdmin, onDone) {
    var name = h('input', { type: 'text', class: 'field', placeholder: 'First name', 'aria-label': 'Friend\'s first name', maxlength: '40', autocomplete: 'off' });
    var email = h('input', { type: 'email', class: 'field', placeholder: 'name@example.com', 'aria-label': 'Friend\'s email', autocomplete: 'off' });
    var note = asAdmin ? null : h('input', { type: 'text', class: 'field', placeholder: 'Note for Ryan (optional)', 'aria-label': 'Note for Ryan', maxlength: '200' });
    var msg = h('div', { class: 'small', role: 'status' });
    var btn = h('button', { class: 'btn primary', type: 'button', onclick: function () {
      msg.className = 'small'; msg.textContent = '';
      if (!name.value.trim()) { msg.className = 'err'; msg.textContent = 'Enter their first name.'; return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) { msg.className = 'err'; msg.textContent = 'Enter a valid email.'; return; }
      btn.disabled = true;
      api(asAdmin ? 'admin.invite' : 'invite.request', { name: name.value.trim(), email: email.value.trim(), note: note ? note.value.trim() : '' })
        .then(function (res) {
          btn.disabled = false; name.value = ''; email.value = ''; if (note) note.value = '';
          msg.className = 'small up'; msg.textContent = asAdmin ? 'Invite sent.' : (res.message || 'Sent to Ryan.');
          if (onDone) onDone(res);
        }).catch(function (e) { btn.disabled = false; msg.className = 'err'; msg.textContent = e.message; });
    } }, asAdmin ? 'Send invite' : 'Ask Ryan to invite');
    return h('div', { class: 'card stack' },
      h('p', { class: 'muted small', style: 'margin:0', text: asAdmin ? 'They get an email with a one-time link to join. No approval needed.' : 'Ryan approves each new player. Your friend gets an email once he does.' }),
      name, email, note, btn, msg);
  }

  function drawAdmin(box, list) {
    box.textContent = '';
    var redraw = function (res) { drawAdmin(box, res && res.list ? res.list : res); if (res && res.message) toast(res.message); };
    var act = function (action, payload, btn) { btn.disabled = true; api(action, payload).then(redraw).catch(function (e) { btn.disabled = false; toast(e.message, true); }); };

    box.appendChild(h('div', { class: 'pe-label', text: 'Invite a player' }));
    box.appendChild(inviteForm(true, function () { api('admin.list').then(redraw); }));

    box.appendChild(h('div', { class: 'pe-label', text: 'Requests waiting on you (' + list.requests.length + ')' }));
    if (!list.requests.length) box.appendChild(h('div', { class: 'muted small', text: 'None right now.' }));
    list.requests.forEach(function (r) {
      var ok = h('button', { class: 'btn primary', type: 'button', onclick: function () { act('admin.approve', { id: r.id }, ok); } }, 'Approve');
      var no = h('button', { class: 'btn secondary', type: 'button', onclick: function () { act('admin.decline', { id: r.id }, no); } }, 'Decline');
      box.appendChild(h('div', { class: 'card' }, h('b', { text: r.invitedBy + ' wants to invite ' + r.name }), h('div', { class: 'muted small', text: r.email + ' · asked ' + r.created }),
        r.note ? h('div', { class: 'small', style: 'margin-top:6px', text: '“' + r.note + '”' }) : null, h('div', { class: 'actions' }, ok, no)));
    });

    box.appendChild(h('div', { class: 'pe-label', text: 'Open invites (' + list.pending.length + ')' }));
    if (!list.pending.length) box.appendChild(h('div', { class: 'muted small', text: 'None right now.' }));
    list.pending.forEach(function (r) {
      var re = h('button', { class: 'btn secondary', type: 'button', onclick: function () { act('admin.resend', { id: r.id }, re); } }, 'Resend');
      var cx = h('button', { class: 'btn danger', type: 'button', onclick: function () { act('admin.cancel', { id: r.id }, cx); } }, 'Cancel');
      box.appendChild(h('div', { class: 'card' }, h('b', { text: r.name }), h('div', { class: 'muted small', text: r.email + (r.status === 'expired' ? ' · expired' : ' · expires ' + r.expires) + ' · from ' + r.invitedBy }),
        h('div', { class: 'actions' }, re, cx)));
    });

    box.appendChild(h('div', { class: 'pe-label', text: 'Players' }));
    var unsent = list.players.filter(function (p) { return !p.switchSent && p.name !== state.data.player; }).length;
    list.players.forEach(function (p) {
      box.appendChild(h('div', { class: 'wk-row' }, h('div', { class: 'wk-main', style: 'display:flex;gap:10px;align-items:center' }, avatar(p.name),
        h('div', null, h('div', { class: 'wk-pick', text: p.name }), h('div', { class: 'wk-sub', text: p.lastSeen ? 'Last opened ' + p.lastSeen : (p.switchSent ? 'App email sent · not opened yet' : 'Hasn\'t opened the app yet') })))));
    });
    var send = h('button', { class: 'btn ' + (unsent ? 'primary' : 'secondary'), type: 'button', onclick: function () { act('admin.switchover', {}, send); } },
      unsent ? 'Send app emails to ' + unsent + (unsent === 1 ? ' player' : ' players') : 'App emails sent to everyone');
    if (!unsent) send.disabled = true;
    box.appendChild(send);
  }

  // ---------- welcome tour ----------
  var TOUR = [
    { sel: '.brand', title: 'Welcome to Mockingjay', text: 'Everyone starts with $10,000 of fake money. Biggest bankroll after the Super Bowl wins. May the odds…' },
    { sel: '#funds', title: 'Your bankroll', text: 'What you have available to bet right now. Tap it to see your full bankroll and what\'s riding on open bets.' },
    { sel: '.game', title: 'Pick a game', text: 'Tap any game to bet the moneyline, the spread, or the O/U total. You can stack more than one bet on the same game.', tab: 'picks' },
    { sel: '#meter', title: '3 bets a week', text: 'You get 3 wagers per week. Each game locks at its own kickoff, and your line is locked the moment you bet.' },
    { sel: '[data-tab="week"]', title: 'This Week', text: 'Your bets and how they\'re doing. Everyone else\'s picks appear here as each game kicks off.' },
    { sel: '[data-tab="chat"]', title: 'Chat', text: 'Smack talk lives here. Picks revealed at kickoff and graded bets post here too. Turn on notifications to get a buzz.', notify: true },
    { sel: '[data-tab="standings"]', title: 'Standings', text: 'The leaderboard, updated as games are graded. Tap a player to compare stats.' },
    { sel: '[data-tab="stats"]', title: 'Stats', text: 'Your numbers against the league, or head to head with any player.' }
  ];

  function startTour() {
    if (state.tourOn) return;
    state.tourOn = true;
    if (state.tab !== 'picks') go('picks');
    var i = 0;
    var layer = h('div', { class: 'tour', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'App tour' });
    var spot = h('div', { class: 'tour-spot' });
    var card = h('div', { class: 'tour-card' });
    layer.appendChild(spot); layer.appendChild(card);
    document.body.appendChild(layer);
    function finish(stateName) {
      state.tourOn = false; layer.remove(); window.removeEventListener('resize', place);
      if (stateName === 'later') { sessionStorageSet('mj_tour_later', '1'); return; }
      if (state.data && state.data.me) state.data.me.tour = stateName;
      api('tour', { state: stateName }).catch(function () { /* will show again next time */ });
    }
    function place() {
      var step = TOUR[i];
      var el = document.querySelector(step.sel);
      if (el) el.scrollIntoView({ block: 'nearest' });
      var r = el ? el.getBoundingClientRect() : { left: window.innerWidth / 2, top: window.innerHeight / 3, width: 0, height: 0 };
      var pad = 6;
      spot.style.left = (r.left - pad) + 'px'; spot.style.top = (r.top - pad) + 'px';
      spot.style.width = (r.width + pad * 2) + 'px'; spot.style.height = (r.height + pad * 2) + 'px';
      var below = r.top + r.height / 2 < window.innerHeight / 2;
      card.style.top = below ? Math.min(window.innerHeight - 260, r.top + r.height + 18) + 'px' : '';
      card.style.bottom = below ? '' : (window.innerHeight - r.top + 18) + 'px';
      card.textContent = '';
      var dots = h('div', { class: 'tour-dots', 'aria-label': 'Step ' + (i + 1) + ' of ' + TOUR.length });
      TOUR.forEach(function (_, k) { dots.appendChild(h('i', { class: k === i ? 'on' : '' })); });
      card.appendChild(h('div', { class: 'tour-step', text: (i + 1) + ' of ' + TOUR.length }));
      card.appendChild(h('h3', { text: step.title }));
      card.appendChild(h('p', { text: step.text }));
      if (step.notify && pushState() === 'default' && state.data && state.data.chat && state.data.chat.enabled) {
        var nb = h('button', { class: 'btn secondary', type: 'button', style: 'margin-top:10px', onclick: function () { turnOnPush(nb); } }, 'Turn on notifications');
        card.appendChild(nb);
      } else if (step.notify && pushState() === 'install') {
        card.appendChild(h('p', { class: 'small', style: 'margin-top:8px;color:var(--mint)', text: 'Notifications work once Mockingjay is on your Home Screen.' }));
      }
      card.appendChild(dots);
      card.appendChild(h('div', { class: 'actions' },
        i > 0 ? h('button', { class: 'btn secondary', type: 'button', onclick: function () { i--; place(); } }, 'Back') : null,
        h('button', { class: 'btn primary', type: 'button', onclick: function () { if (i < TOUR.length - 1) { i++; place(); } else finish('done'); } }, i < TOUR.length - 1 ? 'Next' : 'Let\'s go')));
      card.appendChild(h('div', { class: 'tour-skip' },
        h('button', { type: 'button', onclick: function () { finish('later'); } }, 'Skip for now'),
        h('button', { type: 'button', onclick: function () { finish('never'); } }, 'Don\'t show again')));
    }
    window.addEventListener('resize', place);
    setTimeout(place, 60);
  }

  // ---------- joining from an invite ----------
  function renderJoin(code) {
    document.body.classList.add('bare');
    $('weekbar').hidden = true;
    var v = $('view'); v.textContent = '';
    v.appendChild(h('div', { class: 'skel' }));
    fetch(API_URL, { method: 'POST', body: JSON.stringify({ action: 'join.lookup', code: code }) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j.ok) throw new Error(j.error);
        var info = j.data;
        v.textContent = '';
        var nameIn = h('input', { type: 'text', class: 'field', maxlength: '20', value: info.name, 'aria-label': 'Your name in the league' });
        var pick = { emoji: '🏈', color: info.colors[0], photo: '' };
        var err = h('div', { class: 'err', role: 'alert' });
        var btn = h('button', { class: 'btn primary', type: 'button', style: 'width:100%;margin-top:12px', onclick: function () {
          err.textContent = '';
          if (!/^[A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9 .'\-]{0,19}$/.test(nameIn.value.trim())) { err.textContent = 'Use 1-20 letters, numbers or spaces.'; return; }
          btn.disabled = true; btn.textContent = 'Joining…';
          fetch(API_URL, { method: 'POST', body: JSON.stringify({ action: 'join.accept', code: code, name: nameIn.value.trim(), emoji: pick.emoji, color: pick.color, photo: pick.photo }) })
            .then(function (r) { return r.json(); })
            .then(function (j2) {
              if (!j2.ok) throw new Error(j2.error);
              lsSet(LS.token, j2.data.token);
              location.replace(location.pathname + '?t=' + j2.data.token + '&welcome=1');
            }).catch(function (e) { btn.disabled = false; btn.textContent = 'Join the league'; err.textContent = e.message; });
        } }, 'Join the league');
        v.appendChild(h('div', { class: 'lead', style: 'margin-top:12px' },
          h('div', { class: 'eyebrow', text: 'You\'re invited' }),
          h('h2', { text: info.invitedBy + ' invited you to Mockingjay' }),
          h('p', { text: 'Start with ' + money(info.start, { whole: true }) + ' in fake money. 3 bets a week. Biggest bankroll after the Super Bowl wins.' })));
        v.appendChild(h('div', { class: 'section-title', text: 'Your name in the league' }));
        v.appendChild(nameIn);
        v.appendChild(h('div', { class: 'section-title', text: 'Your avatar' }));
        v.appendChild(h('div', { class: 'card' }, profileEditor({ name: info.name, emoji: pick.emoji, color: pick.color }, function (st) { pick = st; })));
        v.appendChild(btn); v.appendChild(err);
      }).catch(function (e) {
        v.textContent = '';
        v.appendChild(h('div', { class: 'empty' }, h('h2', { text: 'Invite not available' }), h('p', { text: e.message })));
      });
  }

  // ---------- lost link ----------
  function lostLinkCard() {
    var email = h('input', { type: 'email', class: 'field', placeholder: 'name@example.com', 'aria-label': 'Your email', autocomplete: 'email' });
    var msg = h('div', { class: 'small', role: 'status' });
    var btn = h('button', { class: 'btn secondary', type: 'button', onclick: function () {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) { msg.className = 'err'; msg.textContent = 'Enter the email you use for the league.'; return; }
      btn.disabled = true;
      fetch(API_URL, { method: 'POST', body: JSON.stringify({ action: 'recover', email: email.value.trim() }) })
        .then(function (r) { return r.json(); })
        .then(function (j) { msg.className = 'small up'; msg.textContent = j.ok ? j.data.message : j.error; })
        .catch(function () { msg.className = 'err'; msg.textContent = 'Couldn\'t reach the league. Try again.'; btn.disabled = false; });
    } }, 'Email me my link');
    return h('div', { class: 'card stack', style: 'text-align:left;margin-top:16px' }, h('b', { text: 'Lost your link?' }),
      h('p', { class: 'muted small', style: 'margin:0', text: 'Enter your email and we\'ll send it again. Open it on this phone.' }), email, btn, msg);
  }

  // ---------- update check ----------
  /** If a newer app version is live, reload once so nobody runs an old copy. */
  function checkForUpdate() {
    var mine = (document.querySelector('script[src^="app.js"]') || {}).getAttribute ? document.querySelector('script[src^="app.js"]').getAttribute('src') : '';
    fetch('index.html?check=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.text(); }).then(function (html) {
      var m = html.match(/src="(app\.js\?v=[^"]+)"/);
      if (m && mine && m[1] !== mine && sessionStorageGet('mj_reloaded') !== m[1]) {
        sessionStorageSet('mj_reloaded', m[1]);
        location.reload();
      }
    }).catch(function () { /* offline: try next time */ });
  }

  // ---------- navigation ----------
  function go(tab) {
    state.tab = tab; lsSet(LS.tab, tab);
    window.scrollTo(0, 0);
    render();
    if (tab === 'chat') updateUnread();
  }
  document.querySelectorAll('.tabbar button').forEach(function (b) { b.addEventListener('click', function () { go(b.dataset.tab); }); });
  $('refresh').addEventListener('click', function () { load(); });
  $('funds').addEventListener('click', function () {
    var f = state.data && state.data.funds; if (!f) return;
    toast('Bankroll ' + money(f.bankroll, { cents: true }) + ' − ' + money(f.open, { cents: true }) + ' in play = ' + money(f.available, { cents: true }) + ' available');
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('sheet').hidden) closeSheet(); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible' || !state.token) return;
    if (state.data) { render(); updateUnread(); } // times follow the phone's current time zone
    if (Date.now() - state.lastLoad > 60000) load({ quiet: true });
  });

  // ---------- start ----------
  state.token = readToken();
  var savedTab = lsGet(LS.tab);
  if (savedTab && /^(picks|week|chat|standings|stats)$/.test(savedTab)) state.tab = savedTab;
  var startHash = location.hash.slice(1);
  if (/^(picks|week|chat|standings|stats)$/.test(startHash)) state.tab = startHash;
  if (startHash) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ } }
  state.opp = lsGet(LS.opp) || null;
  $('me').addEventListener('click', function () { if (state.data) openProfile(false); });
  setTimeout(checkForUpdate, 1500);
  var joinCode = new URLSearchParams(location.search).get('join');
  if (joinCode && /^[A-Za-z0-9]{32,80}$/.test(joinCode)) { renderJoin(joinCode); return; }
  if (!state.token) { renderNoToken(); return; }
  try {
    var cached = JSON.parse(lsGet(LS.cache) || 'null');
    if (cached && cached.token === state.token && cached.data && cached.data.player) { state.data = cached.data; }
  } catch (e) { /* ignore bad cache */ }
  render();
  if (state.data) afterLoad();
  load({ quiet: !!state.data }).then(function () { if (startHash === 'admin' && state.data && state.data.isAdmin) openProfile(false); });
})();
