// ================================================================
// STANDINGS TAB — server side for the Standings view in Picks.html
// Paste this whole file into a new script file named "Standings" (Files → + → Script).
// Reads only graded rows from History, so it never reveals open picks.
// ================================================================

/** Called from the page: google.script.run.getStandings(token) */
function getStandings(token) {
  const viewer = getPlayerByToken(String(token || ''));
  if (!viewer) throw new Error('Link not recognized.');
  const ss = getSS();
  const hist = ss.getSheetByName('History');
  const rows = hist ? hist.getDataRange().getValues().slice(1) : [];
  const names = getPlayers().map(function (p) { return p.name; });
  const start = Number(standingsConfig_('STARTING_BANKROLL')) || 10000;
  const data = computeStandings_(rows, names, start);
  data.viewer = viewer.name;
  data.currentWeek = Number(standingsConfig_('CURRENT_WEEK')) || null;
  data.updated = Utilities.formatDate(new Date(), SCHEDULE_TIME_ZONE, "EEE MMM d, h:mm a");
  return data;
}

/** Reads one value from the Config tab (Setting | Value). */
function standingsConfig_(key) {
  const sh = getSS().getSheetByName('Config');
  if (!sh) return null;
  const vals = sh.getDataRange().getValues();
  for (let i = 0; i < vals.length; i++) if (String(vals[i][0]).trim() === key) return vals[i][1];
  return null;
}

// ---- pure (no spreadsheet access) — unit-tested offline ----
// History columns: Week | Player | Game_ID | Matchup | Bet_Type | Selection | Line | Odds | Wager | Outcome | Net | Graded_Date
function computeStandings_(rows, names, start) {
  function num(v) {
    if (typeof v === 'number') return v;
    const s = String(v == null ? '' : v).replace(/[$,\s]/g, '');
    const neg = /^\(.*\)$/.test(s);
    const n = parseFloat(s.replace(/[()]/g, ''));
    return isNaN(n) ? 0 : (neg ? -n : n);
  }
  function sign(n) { return n > 0 ? '+' + n : String(n); }
  function pickLabel(r) {
    const sel = String(r[5] || '').trim();
    const type = String(r[4] || '');
    const teams = String(r[3] || '').split(' @ ');
    if (/\(/.test(sel)) return sel;                      // newer rows already read "Team -3.5 (-110)"
    const line = r[6] === '' || r[6] == null ? null : num(r[6]);
    const team = sel === 'Away' ? teams[0] : sel === 'Home' ? teams[1] : null;
    if (type === 'OU') return sel + (line !== null ? ' ' + line : '');
    if (type === 'Spread' && team) return team + (line !== null ? ' ' + sign(line) : '');
    return team || sel;
  }

  const bets = rows
    .filter(function (r) { return r && r[1] && /^(win|loss|push)$/i.test(String(r[9]).trim()); })
    .map(function (r, i) {
      return {
        i: i, week: Number(r[0]), player: String(r[1]).trim(), matchup: String(r[3]),
        type: String(r[4]) === 'OU' ? 'Total' : String(r[4]), pick: pickLabel(r),
        odds: num(r[7]), wager: num(r[8]), outcome: String(r[9]).trim().toLowerCase(), net: num(r[10])
      };
    });

  const lastWeek = bets.reduce(function (m, b) { return Math.max(m, b.week || 0); }, 0);
  const weeks = [];
  for (let w = 1; w <= lastWeek; w++) weeks.push(w);

  const players = names.map(function (name, idx) {
    const mine = bets.filter(function (b) { return b.player === name; })
      .sort(function (a, b) { return a.week - b.week || a.i - b.i; });
    const rec = { w: 0, l: 0, p: 0 };
    const byType = {};
    ['ML', 'Spread', 'Total'].forEach(function (t) { byType[t] = { w: 0, l: 0, p: 0, net: 0, wagered: 0 }; });
    let wagered = 0, net = 0;
    mine.forEach(function (b) {
      const k = b.outcome[0];
      rec[k]++;
      wagered += b.wager; net += b.net;
      const t = byType[b.type] || (byType[b.type] = { w: 0, l: 0, p: 0, net: 0, wagered: 0 });
      t[k]++; t.net += b.net; t.wagered += b.wager;
    });
    // current streak, newest first, pushes don't break or extend it
    let streak = { kind: null, n: 0 };
    for (let j = mine.length - 1; j >= 0; j--) {
      const k = mine[j].outcome[0];
      if (k === 'p') continue;
      if (!streak.kind) streak = { kind: k, n: 1 };
      else if (k === streak.kind) streak.n++;
      else break;
    }
    const weekNet = weeks.map(function (w) {
      const wk = mine.filter(function (b) { return b.week === w; });
      return wk.length ? wk.reduce(function (s, b) { return s + b.net; }, 0) : null;
    });
    let run = start;
    const series = [start].concat(weekNet.map(function (n) { run += n || 0; return round2(run); }));
    const best = mine.reduce(function (m, b) { return !m || b.net > m.net ? b : m; }, null);
    const worst = mine.reduce(function (m, b) { return !m || b.net < m.net ? b : m; }, null);
    const decided = rec.w + rec.l;
    return {
      name: name, slot: idx,
      bankroll: round2(start + net), delta: round2(net),
      record: rec, winPct: decided ? rec.w / decided : null,
      roi: wagered ? net / wagered : null, wagered: round2(wagered), bets: mine.length,
      lastWeekNet: weekNet.length ? weekNet[weekNet.length - 1] : null,
      streak: streak, byType: byType, weekNet: weekNet, series: series,
      best: best && best.net > 0 ? slim(best) : null,
      worst: worst && worst.net < 0 ? slim(worst) : null
    };
  });

  // rank (ties share a rank) and movement vs one week ago
  function rankBy(vals) {
    return vals.map(function (v) { return 1 + vals.filter(function (o) { return o > v + 0.004; }).length; });
  }
  const nowRank = rankBy(players.map(function (p) { return p.bankroll; }));
  const prevRank = rankBy(players.map(function (p) { return p.series[p.series.length - 2] || start; }));
  players.forEach(function (p, i) { p.rank = nowRank[i]; p.move = lastWeek > 1 ? prevRank[i] - nowRank[i] : 0; });

  const weekly = weeks.map(function (w, wi) {
    const nets = players.map(function (p) { return p.weekNet[wi]; });
    const played = nets.filter(function (n) { return n !== null; });
    const top = played.length ? Math.max.apply(null, played) : null;
    return { week: w, nets: nets, winner: top !== null && top > 0 ? players[nets.indexOf(top)].name : null };
  });

  const allBets = bets.slice();
  const bigWin = allBets.reduce(function (m, b) { return !m || b.net > m.net ? b : m; }, null);
  const bigLoss = allBets.reduce(function (m, b) { return !m || b.net < m.net ? b : m; }, null);
  let bestWeek = null;
  weekly.forEach(function (wk) {
    wk.nets.forEach(function (n, i) { if (n !== null && (!bestWeek || n > bestWeek.net)) bestWeek = { week: wk.week, player: players[i].name, net: n }; });
  });
  const hot = players.filter(function (p) { return p.streak.kind === 'w'; })
    .sort(function (a, b) { return b.streak.n - a.streak.n; })[0] || null;

  players.sort(function (a, b) { return b.bankroll - a.bankroll; });

  return {
    start: start, weeks: weeks, lastGradedWeek: lastWeek,
    pot: round2(players.reduce(function (s, p) { return s + p.bankroll; }, 0)),
    players: players, weekly: weekly,
    highlights: {
      bigWin: bigWin && bigWin.net > 0 ? slim(bigWin) : null,
      bigLoss: bigLoss && bigLoss.net < 0 ? slim(bigLoss) : null,
      bestWeek: bestWeek,
      hotStreak: hot ? { player: hot.name, n: hot.streak.n } : null
    }
  };

  function slim(b) { return { player: b.player, week: b.week, matchup: b.matchup, type: b.type, pick: b.pick, wager: b.wager, net: round2(b.net) }; }
  function round2(n) { return Math.round(n * 100) / 100; }
}