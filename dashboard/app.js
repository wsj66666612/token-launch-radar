// Token Launch Radar — dashboard behaviour.
// Reads window.RADAR (written next to this page by the radar program),
// renders the board, and wires up sorting, filtering, verdict tabs,
// ticket repricing, detail views and exports. No network, no storage:
// every view is a pure function of the data file and the URL hash.
(function () {
  'use strict';
  var R = window.RADAR;
  if (!R) return;
  var A = R.assumptions;
  var VD_NAME = ['SKIP', 'MARGINAL', 'FARM'];

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(v) {
    if (v == null || isNaN(v)) return '—';
    var neg = v < 0; var a = Math.abs(v);
    var out;
    if (a >= 1e9) out = '$' + (a / 1e9).toFixed(2) + 'B';
    else if (a >= 1e6) out = '$' + (a / 1e6).toFixed(1) + 'M';
    else if (a >= 1e3) out = '$' + (a / 1e3).toFixed(1) + 'K';
    else out = '$' + Math.round(a);
    return neg ? '-' + out : out;
  }
  function moneyFull(v) {
    if (v == null || isNaN(v)) return '—';
    return (v < 0 ? '-$' : '$') + Math.abs(Math.round(v)).toLocaleString('en-US');
  }
  function pct(v, digits) {
    if (v == null || isNaN(v)) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(digits == null ? 1 : digits) + '%';
  }
  function x(v) { return 'x' + v.toFixed(2); }

  // The verdict, repriced at any ticket: the drop scales with the
  // ticket's share of TVL, the fees do not move.
  function verdictAt(row, ticket, dropShare) {
    var share = Math.min(1, ticket / Math.max(1, row.t));
    var drop = Math.round(row.o * (dropShare === undefined ? A.drop_share : dropShare) * row.lv * share);
    var net = drop - row.fees;
    var ph = Math.round((net / row.hr) * 100) / 100;
    var vd = ph >= A.farm_hour_line ? 2 : net > 0 ? 1 : 0;
    return { drop: drop, net: net, ph: ph, vd: vd, hours: row.hr, tbill: Math.round(ticket * A.tbill_apr * (A.weeks / 52)) };
  }

  // The breakeven drop share: the farmer share of the launch value at
  // which this row clears the $/hour FARM line, on the same ticket, fees
  // and hours as its verdict. The drop scales linearly with the share,
  // so it is solved exactly from verdictAt's own arithmetic, not fitted:
  // share* = (line x hours + fees) / (odds x launch value x ticket/TVL).
  // Returns null when the row would not clear the line even if farmers
  // received 100% of the launch value.
  function breakevenShare(row, ticket) {
    var share = Math.min(1, ticket / Math.max(1, row.t));
    var denom = row.o * row.lv * share;
    if (!(denom > 0)) return null;
    var s = (A.farm_hour_line * row.hr + row.fees) / denom;
    return s > 1 ? null : s;
  }
  function breakevenLabel(row, ticket) {
    var s = breakevenShare(row, ticket);
    if (s == null) return 'never';
    return (Math.round(s * 1000) / 10) + '%';
  }
  // How the launch value compares with its own break-even: FARM rows
  // launch above it, SKIP rows below — the same verdict, in one ratio.
  function beNote(row) {
    var h = row.lv / row.be;
    return h >= 1 ? ' · launch is ' + h.toFixed(2) + '× that' : ' · launch is ' + Math.round(h * 100) + '% of that';
  }

  var hash = {};
  (location.hash || '').replace(/[#&]+([^=&]+)=([^&]*)/g, function (_, k, v) {
    hash[k] = decodeURIComponent(v);
  });
  var state = {
    tab: hash.verdict === 'farm' ? 'farm' : hash.verdict === 'marginal' ? 'marginal' : hash.verdict === 'skip' ? 'skip' : hash.watch === '1' ? 'watch' : 'all',
    cat: hash.cat || '', chain: hash.chain || '', q: (hash.q || '').toLowerCase(),
    ticket: hash.ticket ? parseInt(hash.ticket, 10) || A.ticket : A.ticket,
    sortKey: hash.verdict ? 'ph' : 'r', sortDir: hash.verdict ? -1 : 1,
    detail: hash.detail || '',
    evidence: hash.view === 'evidence',
  };
  if (state.evidence) document.body.classList.add('focus-evidence');
  else if (state.detail) document.body.classList.add('focus-detail');
  else if (state.tab !== 'all' || state.cat || state.chain || state.q) document.body.classList.add('focus-filter');

  var bySlug = {};
  R.rows.forEach(function (r) { bySlug[r.s] = r; });

  // ---------- masthead, method, integrity ----------
  $('stamp').innerHTML =
    'snapshot as of ' + esc(R.as_of.slice(0, 10)) + '<br>model ' + esc(R.model_version) +
    ' · priced peers n=' + R.peer_sample;

  $('method').innerHTML =
    '<p><strong>How to read this board.</strong> Every row is a protocol with no token on record. Its ' +
    '<strong>implied value</strong> = <strong>launch value</strong> x <strong>launch odds</strong>. The launch value — what the token ' +
    'would be worth if it launched — comes off log-log curves fitted on the ' + R.peer_sample + ' priced peers ' +
    '(live token, TVL at least $10M, cap at most 30x TVL), per category where a category has enough peers, with the ' +
    'fitted multiple clamped inside the peer band it would be read against. The odds come from the snapshot\'s own ' +
    'launch record: how often protocols of the same listed age, nudged by their category, already have a token. ' +
    'Every candidate term had to earn its place on two held-out tests (evidence below) or it was ' +
    'dropped. Under every rank, a <strong>rank range</strong>: the lowest and highest rank across the 99 leave-one-out refits of the priced-peer pool — ' +
    'dropping any single peer never moves the rank outside it, so a narrow range means the rank is firm. ' +
    'Each row then gets a <strong>farm verdict</strong>: the expected drop on a $' + A.ticket.toLocaleString('en-US') +
    ' ticket over ' + A.weeks + ' weeks, minus fees, per hour of work. Most big names fail it — a $' +
    A.ticket.toLocaleString('en-US') + ' ticket is a rounding error inside a $2B protocol.</p>';

  var F = R.formula;
  if (F) {
    $('formula').innerHTML =
      '<strong>The fit, in the open.</strong> implied value = launch value × launch odds. ' +
      'Global curve ln(value) = ' + F.global.a.toFixed(3) + ' + ' + F.global.b.toFixed(3) + ' × ln(TVL), fitted on ' +
      F.global.n + ' priced peers, prices ' + F.global.rows + ' rows' +
      F.curves.map(function (c) {
        return '; ' + esc(c.name) + ' curve slope ' + c.b.toFixed(3) + ' (' + c.n + ' peers) prices ' + c.rows + ' rows';
      }).join('') +
      '. Launch = curve value × momentum (7-day change clamped ' + F.momentum_floor_pct + '%…+' + F.momentum_cap_pct +
      '%, saturating), then clamped into the row\'s own peer band. ' +
      'Odds = listed-age rate (' + F.buckets.map(function (bk) {
        return esc(bk.label) + ' ' + Math.round(bk.rate * 1000) / 10 + '%';
      }).join(' · ') + ') × category factor (×' + F.factor_lo.toFixed(2) + '–×' + F.factor_hi.toFixed(2) +
      '), clamped ' + Math.round(F.odds_lo * 100) + '%–' + Math.round(F.odds_hi * 100) + '%. ' +
      'Kept terms: curves + momentum — every other candidate failed the held-out tests (evidence below).';
  }

  var I = R.integrity;
  $('integrity').innerHTML =
    '<span><strong>' + I.total + ' protocols, each accounted for exactly once:</strong> ' + I.ranked +
    ' ranked as pre-token · ' + I.token + ' already trade a token · ' + I.aside +
    ' set aside (wrappers, bridges and duplicate versions, priced through their parents)</span>' +
    '<span>ledger ' + I.total + '/' + I.total + ' · watchlist ' + R.watchlist_size + '/' + R.watchlist_size +
    ' · board checksum ' + esc(I.checksum) + '</span>' +
    '<span>board totals ' + money(R.board_tvl_usd) + ' TVL → ' + money(R.board_implied_usd) + ' implied</span>' +
    (I.giants && I.giants.length ? '<span>never ranked — set aside as CEX / bridge / staked-derivative shells: ' +
    I.giants.map(function (g) { return esc(g.n) + ' ' + money(g.t); }).join(' · ') + '</span>' : '') +
    (I.offlist && I.offlist.named.length ? '<span class="offlist">ranked but not on the watchlist: ' + I.offlist.count +
    ' protocols above the $50M floor the watchlist does not name — largest: ' +
    I.offlist.named.map(function (g) { return esc(g.n) + ' ' + money(g.t); }).join(' · ') + '</span>' : '') +
    (I.neverfarm && I.neverfarm.named.length ? '<span class="neverfarm">never farm — the worst economics on the board: ' +
    I.neverfarm.named.map(function (g) { return esc(g.n) + ' −$' + Math.abs(g.ph).toFixed(2) + '/h'; }).join(' · ') +
    ' — ' + I.neverfarm.behind + ' of ' + R.board_size + ' rows end the season behind once fees are charged (net below $0 on the $' +
    A.ticket.toLocaleString('en-US') + ' ticket)' + (I.neverfarm.even ? ', and ' + I.neverfarm.even + ' more break exactly even' : '') + '</span>' : '');

  // ---------- KPI cards ----------
  function renderKpis() {
    var e = R.evidence;
    var kept = e.terms.filter(function (t) { return t.kept; }).length;
    var farmN = R.rows.filter(function (r) { return verdictAt(r, state.ticket).vd === 2; }).length;
    var cards = [
      { v: x(e.final_wf), l: 'WALK-FORWARD ERROR (MEDIAN)', s: 'flat multiple ' + x(e.flat_wf) + ' · fit on older half, priced on newer' },
      { v: x(e.final_loo), l: 'LEAVE-ONE-OUT ERROR (MEDIAN)', s: 'flat multiple ' + x(e.flat_loo) + ' · ' + e.live_n + ' priced peers' },
      { v: Math.round(e.honesty_25_75 * 100) + '% · ' + Math.round(e.honesty_10_90 * 100) + '%', l: 'RANGE HONESTY P25-75 · P10-90', s: 'nominal 50% · 80% — ranges calibrated x' + e.calibration_k.toFixed(2) + ' to match' },
      { v: e.odds_brier.toFixed(3), l: 'LAUNCH-ODDS BRIER SCORE', s: 'base rate ' + e.odds_brier_base.toFixed(3) + ' · walk-forward ' + e.odds_brier_wf.toFixed(3) + ' vs ' + e.odds_brier_wf_base.toFixed(3) },
      { v: kept + ' of ' + e.terms.length, l: 'MODEL TERMS KEPT BY THE TESTS', s: e.terms.map(function (t) { return t.term + (t.kept ? ' kept' : ' dropped'); }).join(' · ') },
      { v: farmN + ' of ' + R.board_size, l: 'ROWS WORTH FARMING', s: 'at the ' + money(state.ticket) + ' ticket, net of fees, $' + A.farm_hour_line + '/hour line' },
    ];
    $('kpis').innerHTML = cards.map(function (c) {
      return '<div class="kpi"><div class="kpi-v">' + esc(c.v) + '</div><div class="kpi-l">' + esc(c.l) +
        '</div><div class="kpi-s">' + esc(c.s) + '</div></div>';
    }).join('');
  }

  // ---------- evidence ----------
  function renderEvidence() {
    var e = R.evidence;
    function row(label, loo, wf, verdict, cls) {
      return '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + esc(label) + '</td><td class="num">' + x(loo) +
        '</td><td class="num">' + x(wf) + '</td><td>' + esc(verdict) + '</td></tr>';
    }
    var termsByKey = {};
    e.terms.forEach(function (t) { termsByKey[t.term] = t; });
    var tableA =
      '<table class="evtable"><caption>Value model — median multiplicative error, held-out (lower is better)</caption>' +
      '<thead><tr><th>Model</th><th class="num">Leave-one-out</th><th class="num">Walk-forward</th><th>Verdict</th></tr></thead><tbody>' +
      row('One flat multiple', e.flat_loo, e.flat_wf, 'the naive yardstick') +
      row('One global curve (ln value on ln TVL)', e.curve_loo, e.curve_wf, 'the base') +
      row('+ Category curves', termsByKey.curves.loo, termsByKey.curves.wf, termsByKey.curves.kept ? 'kept' : 'dropped') +
      row('+ 7-day TVL momentum', termsByKey.momentum.loo, termsByKey.momentum.wf, termsByKey.momentum.kept ? 'kept' : 'dropped') +
      row('+ Chain breadth', termsByKey.breadth.loo, termsByKey.breadth.wf, termsByKey.breadth.kept ? 'tested, not kept' : 'dropped') +
      row('+ No-token tenure', termsByKey.tenure.loo, termsByKey.tenure.wf, termsByKey.tenure.kept ? 'kept' : 'dropped') +
      row('+ Ethereum-mainnet presence', termsByKey.eth.loo, termsByKey.eth.wf, termsByKey.eth.kept ? 'kept' : 'dropped') +
      row('Final model as shipped', e.final_loo, e.final_wf, 'geometric-mean error ' + x(e.final_geo), 'final') +
      '</tbody></table>';
    var tableC =
      '<table class="evtable"><caption>Where the model prices well — and where it does not (leave-one-out, by category)</caption>' +
      '<thead><tr><th>Category</th><th class="num">Priced peers</th><th class="num">Median error</th></tr></thead><tbody>' +
      e.category_errors.map(function (c) {
        return '<tr><td>' + esc(c.category) + '</td><td class="num">' + c.n + '</td><td class="num">' + x(c.loo) + '</td></tr>';
      }).join('') + '</tbody></table>';
    var tableD =
      '<table class="evtable"><caption>The five worst leave-one-out misses of the ' + e.live_n + ' — named, not averaged away</caption>' +
      '<thead><tr><th>Peer</th><th class="num">TVL</th><th class="num">Actual cap</th><th class="num">Model cap</th><th class="num">MISS</th></tr></thead><tbody>' +
      e.worst_miss.map(function (p) {
        var f = p.miss >= 1 ? p.miss : 1 / p.miss;
        return '<tr><td>' + esc(p.n) + (p.c ? ' <span class="muted">· ' + esc(p.c) + '</span>' : '') + '</td><td class="num">' + money(p.t) +
          '</td><td class="num">' + money(p.a) + '</td><td class="num">' + money(p.p) + '</td><td class="num">' +
          '×' + (f >= 100 ? Math.round(f) : f.toFixed(2)) + (p.miss >= 1 ? ' over' : ' under') + '</td></tr>';
      }).join('') + '</tbody></table>';
    var worstCat = e.category_errors.reduce(function (a, b) { return b.loo > a.loo ? b : a; }, e.category_errors[0]);
    var buckets = e.age_buckets.map(function (b) {
      return '<tr><td>listed ' + esc(b.label) + '</td><td class="num">' + b.n + '</td><td class="num">' +
        Math.round(b.rate * 100) + '% have a token</td></tr>';
    }).join('');
    var tableB =
      '<table class="evtable"><caption>Launch odds — Brier score (lower is better)</caption>' +
      '<thead><tr><th>Scored on</th><th class="num">Model</th><th class="num">Base rate</th><th></th></tr></thead><tbody>' +
      '<tr><td>all ' + I.total + ' protocols</td><td class="num">' + e.odds_brier.toFixed(3) + '</td><td class="num">' + e.odds_brier_base.toFixed(3) + '</td><td></td></tr>' +
      '<tr><td>walk-forward half (' + e.wf_n + ' value peers)</td><td class="num">' + e.odds_brier_wf.toFixed(3) + '</td><td class="num">' + e.odds_brier_wf_base.toFixed(3) + '</td><td></td></tr>' +
      '</tbody></table>' +
      '<table class="evtable"><caption>The launch record by listed age</caption><tbody>' + buckets + '</tbody></table>' +
      '<table class="evtable"><caption>Odds calibration — predicted vs actual token share</caption>' +
      '<thead><tr><th>Band</th><th class="num">Protocols</th><th class="num">Predicted</th><th class="num">Actual</th></tr></thead><tbody>' +
      e.odds_calibration.map(function (c) {
        return '<tr><td>' + esc(c.label) + '</td><td class="num">' + c.n + '</td><td class="num">' +
          Math.round(c.predicted * 100) + '%</td><td class="num">' + Math.round(c.actual * 100) + '%</td></tr>';
      }).join('') + '</tbody></table>' +
      '<table class="evtable"><caption>Odds by category — behind the category factor (smoothed, clamped x0.75–x1.33)</caption>' +
      '<thead><tr><th>Category</th><th class="num">Protocols</th><th class="num">Have a token</th><th class="num">Factor</th></tr></thead><tbody>' +
      e.odds_factors.map(function (c) {
        return '<tr><td>' + esc(c.category) + '</td><td class="num">' + c.n + '</td><td class="num">' +
          Math.round(c.rate * 100) + '%</td><td class="num">x' + c.factor.toFixed(2) + '</td></tr>';
      }).join('') + '</tbody></table>';
    $('evidence').innerHTML =
      '<h2 class="boardtitle">Out-of-sample evidence — the model, graded on tokens that trade</h2>' +
      '<div class="evgrid"><div>' + tableA + tableC + tableD + '</div><div>' + tableB + '</div></div>' +
      '<p class="evnote">Reading it: a x3.0 median error means the typical held-out price lands within a factor of three of the cap that actually happened. ' +
      'Raw peer-band ranges run narrow here (quartiles covered the truth 45% and 73% of the time), so the published ranges are ' +
      'widened by a calibration exponent of x' + e.calibration_k.toFixed(2) + ' in log space: the ' +
      'P25–P75 ranges then contained the truth ' + Math.round(e.honesty_25_75 * 100) + '% of the time (50% nominal), P10–P90 ' +
      Math.round(e.honesty_10_90 * 100) + '% (80% nominal). ' +
      'A term is kept only when it cuts the leave-one-out error without worsening walk-forward by more than 2%. ' +
      'Limits: the model prices ' + esc(worstCat.category) + ' worst — median error ' + x(worstCat.loo) + ' across its ' + worstCat.n +
      ' priced peers — and the snapshot carries no team, funding or product fields, so two protocols of the same age, category and size get the same odds. ' +
      'Rank ranges: every rank was re-computed across the ' + R.rank_ranges.refits + ' leave-one-out refits behind the x' + e.final_loo.toFixed(2) +
      ' error, dropping one priced peer at a time. The median range is ' +
      R.rank_ranges.median_width + ' ranks wide and ' + R.rank_ranges.exact + ' row never moves; the ranges measure sensitivity to any single peer, not a full resample. ' +
      'The exit trigger in every farm plan is the 5th percentile of the snapshot\'s ' + R.exit_trigger.n +
      ' weekly TVL changes (' + R.exit_trigger.p5_pct.toFixed(1) + '%).</p>';
    drawScatter();
  }

  function drawScatter() {
    var cv = $('scatter');
    if (!cv || !cv.getContext) return;
    var ctx = cv.getContext('2d');
    var W = cv.width, H = cv.height, pad = 46;
    ctx.clearRect(0, 0, W, H);
    var lo = Math.log10(4e6), hi = Math.log10(3e9);
    function px(v) { return pad + (Math.log10(Math.max(4e6, v)) - lo) / (hi - lo) * (W - pad - 8); }
    function py(v) { return H - 22 - (Math.log10(Math.max(4e6, v)) - lo) / (hi - lo) * (H - 40); }
    ctx.strokeStyle = 'rgba(120,160,135,0.18)';
    ctx.fillStyle = 'rgba(160,190,170,0.55)';
    ctx.font = '10px system-ui';
    ctx.lineWidth = 1;
    [1e6, 1e7, 1e8, 1e9].forEach(function (g) {
      if (g < 4e6) return;
      ctx.beginPath(); ctx.moveTo(px(g), 6); ctx.lineTo(px(g), H - 22); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(pad, py(g)); ctx.lineTo(W - 8, py(g)); ctx.stroke();
      ctx.fillText(money(g), 4, py(g) + 3);
    });
    ctx.strokeStyle = 'rgba(120,160,135,0.35)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(px(4e6), py(4e6)); ctx.lineTo(px(3e9), py(3e9)); ctx.stroke();
    ctx.setLineDash([]);
    R.rows.forEach(function (r) {
      var v = verdictAt(r, state.ticket);
      ctx.beginPath();
      ctx.arc(px(r.t), py(r.v), r.w ? 3.4 : 2.4, 0, 6.2832);
      ctx.fillStyle = v.vd === 2 ? '#3ddc84' : v.vd === 1 ? 'rgba(110,170,135,0.75)' : 'rgba(90,110,98,0.5)';
      ctx.fill();
      if (r.w) { ctx.strokeStyle = 'rgba(220,255,235,0.8)'; ctx.stroke(); }
    });
  }

  // ---------- hero: the rows the verdict actually likes ----------
  function renderHero() {
    var farms = R.rows
      .map(function (r) { return { r: r, v: verdictAt(r, state.ticket) }; })
      .filter(function (x2) { return x2.v.vd === 2; })
      .sort(function (a, b) { return b.v.ph - a.v.ph; })
      .slice(0, 4);
    if (farms.length === 0) { $('hero').innerHTML = ''; return; }
    $('hero').innerHTML =
      '<h2 class="boardtitle">Worth farming at the ' + money(state.ticket) + ' ticket — the verdict\'s own shortlist</h2>' +
      '<div class="herogrid">' + farms.map(function (x2) {
        var r = x2.r, v = x2.v;
        return '<button class="herocard" data-slug="' + esc(r.s) + '">' +
          '<span class="hero-top"><span class="vbadge vd2">FARM</span><span class="hero-rank">#' + r.r + '</span></span>' +
          '<span class="hero-name">' + esc(r.n) + '</span>' +
          '<span class="hero-net">' + moneyFull(v.net) + ' net · $' + v.ph.toFixed(0) + '/hour</span>' +
          '<span class="hero-sub">expected drop ' + moneyFull(v.drop) + ' on ' + money(state.ticket) + ' · implied ' + money(r.v) + '</span>' +
          '<span class="hero-sub">' + esc(r.c || 'Protocol') + ' · TVL ' + money(r.t) + ' · odds ' + Math.round(r.o * 100) + '%</span>' +
          '</button>';
      }).join('') + '</div>';
    Array.prototype.forEach.call($('hero').querySelectorAll('.herocard'), function (el) {
      el.addEventListener('click', function () { openDetail(el.getAttribute('data-slug')); });
    });
  }

  // ---------- controls ----------
  var cats = [], chains = [];
  R.rows.forEach(function (r) {
    if (r.c && cats.indexOf(r.c) < 0) cats.push(r.c);
    r.ch.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort(); chains.sort();

  function tabCounts() {
    var counts = { all: R.rows.length, farm: 0, marginal: 0, skip: 0, watch: 0 };
    R.rows.forEach(function (r) {
      var vd = verdictAt(r, state.ticket).vd;
      if (vd === 2) counts.farm++; else if (vd === 1) counts.marginal++; else counts.skip++;
      if (r.w) counts.watch++;
    });
    return counts;
  }

  function renderControls() {
    var counts = tabCounts();
    var tabs = [['all', 'All rows'], ['farm', 'Farm'], ['marginal', 'Marginal'], ['skip', 'Skip'], ['watch', 'Watchlist']]
      .map(function (t) {
        return '<button class="tab' + (state.tab === t[0] ? ' on' : '') + '" data-tab="' + t[0] + '">' +
          t[1] + ' <span class="tabn">' + counts[t[0]] + '</span></button>';
      }).join('');
    $('controls').innerHTML =
      '<div class="tabs">' + tabs + '</div>' +
      '<div class="filters">' +
      '<label>Category <select id="f-cat"><option value="">All</option>' +
      cats.map(function (c) { return '<option' + (state.cat === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select></label>' +
      '<label>Chain <select id="f-chain"><option value="">All</option>' +
      chains.map(function (c) { return '<option' + (state.chain === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select></label>' +
      '<label>Search <input id="f-q" type="search" placeholder="protocol name" value="' + esc(state.q) + '"></label>' +
      '<label>Ticket <select id="f-ticket">' +
      [1000, 5000, 25000].map(function (t) { return '<option value="' + t + '"' + (state.ticket === t ? ' selected' : '') + '>' + money(t) + '</option>'; }).join('') +
      '</select></label>' +
      '<span class="exports"><button id="x-csv" class="xbtn">CSV</button><button id="x-json" class="xbtn">JSON</button></span>' +
      '<span class="shown" id="shown"></span></div>';
    Array.prototype.forEach.call($('controls').querySelectorAll('.tab'), function (el) {
      el.addEventListener('click', function () { state.tab = el.getAttribute('data-tab'); renderAll(); });
    });
    $('f-cat').addEventListener('change', function () { state.cat = this.value; renderBoard(); });
    $('f-chain').addEventListener('change', function () { state.chain = this.value; renderBoard(); });
    $('f-q').addEventListener('input', function () { state.q = this.value.toLowerCase(); renderBoard(); });
    $('f-ticket').addEventListener('change', function () {
      state.ticket = parseInt(this.value, 10) || A.ticket;
      renderKpis(); renderHero(); renderControls(); renderBoard();
      if (state.detail) openDetail(state.detail);
    });
    $('x-csv').addEventListener('click', exportCsv);
    $('x-json').addEventListener('click', exportJson);
  }

  function download(name, text, type) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: type }));
    a.download = name;
    document.body.appendChild(a); a.click();
    document.body.removeChild(a);
  }
  function exportCsv() {
    var lines = ['rank,protocol,category,tvl_usd,change_7d,odds,launch_value_usd,implied_value_usd,range_low,range_high,verdict,net_usd,per_hour_usd,farms_at_drop_share_pct'];
    R.rows.forEach(function (r) {
      var v = verdictAt(r, state.ticket);
      var be = breakevenShare(r, state.ticket);
      lines.push([r.r, '"' + r.n.replace(/"/g, '""') + '"', '"' + (r.c || '') + '"', r.t, r.d == null ? '' : r.d,
        r.o, r.lv, r.v, r.lo, r.hi, VD_NAME[v.vd], v.net, v.ph, be == null ? 'never' : Math.round(be * 1000) / 10].join(','));
    });
    download('token-launch-radar.csv', lines.join('\n'), 'text/csv');
  }
  function exportJson() {
    download('token-launch-radar.json', JSON.stringify({
      as_of: R.as_of, model: R.model_version, ticket: state.ticket,
      rows: R.rows.map(function (r) {
        var v = verdictAt(r, state.ticket);
        var be = breakevenShare(r, state.ticket);
        return { rank: r.r, slug: r.s, name: r.n, category: r.c, tvl_usd: r.t, odds: r.o, launch_value_usd: r.lv, implied_value_usd: r.v, verdict: VD_NAME[v.vd], net_usd: v.net, per_hour_usd: v.ph, farms_at_drop_share_pct: be == null ? null : Math.round(be * 1000) / 10, farm_steps: r.steps };
      }),
    }, null, 1), 'application/json');
  }

  // ---------- board ----------
  var COLUMNS = [
    { k: 'r', label: '#', num: true },
    { k: 'n', label: 'Protocol' },
    { k: 't', label: 'TVL', num: true },
    { k: 'd', label: '7d', num: true },
    { k: 'a', label: 'No-token age', num: true },
    { k: 'o', label: 'Odds', num: true },
    { k: 'lv', label: 'If it launches', num: true },
    { k: 'v', label: 'Implied value', num: true },
    { k: 'net', label: 'Verdict — net of fees', num: true },
    { k: 'ph', label: '$/hour', num: true },
    { k: 'be', label: 'Farms at', num: true },
  ];

  function visible() {
    return R.rows.filter(function (r) {
      var v = verdictAt(r, state.ticket);
      if (state.tab === 'farm' && v.vd !== 2) return false;
      if (state.tab === 'marginal' && v.vd !== 1) return false;
      if (state.tab === 'skip' && v.vd !== 0) return false;
      if (state.tab === 'watch' && !r.w) return false;
      if (state.cat && r.c !== state.cat) return false;
      if (state.chain && r.ch.indexOf(state.chain) < 0) return false;
      if (state.q && r.n.toLowerCase().indexOf(state.q) < 0) return false;
      return true;
    });
  }

  // ---------- farm route + closest marginals ----------
  // Shown only on the Farm tab at the $5,000 ticket the route is
  // costed on; any other ticket reprices the verdicts, so the panel
  // steps aside rather than quoting stale totals.
  function renderFarmPanel() {
    var el = $('farmpanel');
    if (state.tab !== 'farm' || state.ticket !== A.ticket || !R.farm_route || !R.closest_marginals) { el.innerHTML = ''; return; }
    var FR = R.farm_route;
    function weekLabel(w) {
      if (w === 1) return 'Setup, fund and first use on all ' + FR.farms + ' farms, first weekly session';
      if (w === 4 || w === 8 || w === 12) return 'Weekly session + monthly community and watch round on all ' + FR.farms + ' farms';
      return 'One weekly session on all ' + FR.farms + ' farms';
    }
    // Consecutive identical weeks fold into one row. The ranges mirror
    // the model's fixed shape — week 1 setup, monthly rounds in weeks
    // 4, 8 and 12 — while costs and minutes still come from FR.weeks,
    // so every week is accounted for and the total still adds up.
    var groups = [[1, 1], [2, 3], [4, 4], [5, 7], [8, 8], [9, 11], [12, 12]];
    var routeRows = groups.map(function (g) {
      var cost = 0, min = 0;
      for (var w = g[0]; w <= g[1]; w++) { cost += FR.weeks[w - 1].cost; min += FR.weeks[w - 1].min; }
      var label = g[0] === g[1] ? 'Week ' + g[0] : 'Weeks ' + g[0] + '–' + g[1];
      var what = weekLabel(g[0]) + (g[1] > g[0] ? ' (×' + (g[1] - g[0] + 1) + ')' : '');
      return '<tr><td>' + label + '</td><td>' + esc(what) + '</td><td class="num">$' + cost.toFixed(2) + '</td><td class="num">' + min + ' min</td></tr>';
    }).join('');
    var cmRows = R.closest_marginals.map(function (m) {
      var r = bySlug[m.s];
      return '<tr data-slug="' + esc(m.s) + '"><td>#' + m.r + ' ' + esc(m.n) + '</td><td class="num">$' + m.ph.toFixed(2) + '/h</td><td class="num">$' + m.short_by.toFixed(2) + '/h</td><td class="num">' + (r ? breakevenLabel(r, state.ticket) : '—') + '</td></tr>';
    }).join('');
    el.innerHTML =
      '<div class="farmgrid"><div>' +
      '<h3>The 12-week route — all ' + FR.farms + ' FARM rows, costed on the $' + A.ticket.toLocaleString('en-US') + ' ticket</h3>' +
      '<table class="dtable plantable"><tr><th>Week</th><th>What to do</th><th class="num">Cost</th><th class="num">Time</th></tr>' +
      routeRows +
      '<tr class="plantot"><td>Season total</td><td>equals the ' + FR.farms + ' FARM verdicts’ fees and hours</td><td class="num">$' + FR.total_cost.toFixed(2) + '</td><td class="num">' + FR.total_min + ' min</td></tr>' +
      '</table>' +
      '<p class="dnote">Monthly rounds land in weeks 4, 8 and 12.</p>' +
      '</div><div>' +
      '<h3>Closest marginals — the next farms if terms improve</h3>' +
      '<table class="dtable"><tr><th>Row</th><th class="num">$/hour</th><th class="num">Short by</th><th class="num">Farms at</th></tr>' +
      cmRows +
      '</table>' +
      '<p class="dnote">Short by is the gap to the $' + A.farm_hour_line + '/hour line; Farms at clears it.</p>' +
      '</div></div>';
    Array.prototype.forEach.call(el.querySelectorAll('tr[data-slug]'), function (tr) {
      tr.addEventListener('click', function () { openDetail(tr.getAttribute('data-slug')); });
    });
  }

  function renderBoard() {
    var rows = visible();
    var key = state.sortKey, dir = state.sortDir;
    rows.sort(function (a, b) {
      var va, vb;
      if (key === 'net') { va = verdictAt(a, state.ticket).net; vb = verdictAt(b, state.ticket).net; }
      else if (key === 'ph') { va = verdictAt(a, state.ticket).ph; vb = verdictAt(b, state.ticket).ph; }
      else if (key === 'be') { va = breakevenShare(a, state.ticket); vb = breakevenShare(b, state.ticket); va = va == null ? Infinity : va; vb = vb == null ? Infinity : vb; }
      else if (key === 'n') { return dir * (a.n < b.n ? -1 : a.n > b.n ? 1 : 0); }
      else { va = a[key]; vb = b[key]; }
      if (va == null) va = -Infinity;
      if (vb == null) vb = -Infinity;
      return dir * (va - vb) || (a.r - b.r);
    });
    var head = '<thead><tr>' + COLUMNS.map(function (c) {
      var arrow = state.sortKey === c.k ? (state.sortDir === 1 ? ' ↑' : ' ↓') : '';
      return '<th data-k="' + c.k + '"' + (c.num ? ' class="num"' : '') + '>' + esc(c.label) + arrow + '</th>';
    }).join('') + '</tr></thead>';
    var body = rows.map(function (r) {
      var v = verdictAt(r, state.ticket);
      return '<tr data-slug="' + esc(r.s) + '">' +
        '<td class="num rank">' + r.r + '<span class="rrange">' + r.rl + '–' + r.rh + '</span></td>' +
        '<td><span class="pname">' + esc(r.n) + '</span>' + (r.w ? ' <span class="wbadge">watchlist</span>' : ' <span class="obadge">off-list</span>') +
        '<span class="pcat">' + esc(r.c || 'Protocol') + (r.ch.length ? ' · ' + esc(r.ch.slice(0, 2).join(', ')) + (r.ch.length > 2 ? ' +' + (r.ch.length - 2) : '') : '') + '</span></td>' +
        '<td class="num">' + money(r.t) + '</td>' +
        '<td class="num ' + (r.d == null ? '' : r.d >= 0 ? 'up' : 'down') + '">' + (r.d == null ? '—' : pct(r.d)) + '</td>' +
        '<td class="num">' + (r.a == null ? '—' : r.a + 'd') + '</td>' +
        '<td class="num">' + Math.round(r.o * 100) + '%</td>' +
        '<td class="num">' + money(r.lv) + '</td>' +
        '<td class="num"><span class="ival">' + money(r.v) + '</span><span class="irange">' + money(r.lo) + ' – ' + money(r.hi) + '</span></td>' +
        '<td class="num"><span class="vbadge vd' + v.vd + '">' + VD_NAME[v.vd] + '</span> <span class="vnet">' + moneyFull(v.net) + '</span></td>' +
        '<td class="num">$' + v.ph.toFixed(0) + '</td>' +
        '<td class="num">' + breakevenLabel(r, state.ticket) + '</td>' +
        '</tr>';
    }).join('');
    $('board').innerHTML = head + '<tbody>' + body + '</tbody>';
    $('empty').hidden = rows.length > 0;
    $('shown').textContent = rows.length + ' of ' + R.board_size + ' shown · totals ' + money(R.board_tvl_usd) + ' TVL · ' + money(R.board_implied_usd) + ' implied';
    Array.prototype.forEach.call($('board').querySelectorAll('th'), function (th) {
      th.addEventListener('click', function () {
        var k = th.getAttribute('data-k');
        if (state.sortKey === k) state.sortDir *= -1;
        else { state.sortKey = k; state.sortDir = k === 'n' || k === 'be' ? 1 : -1; if (k === 'r') state.sortDir = 1; }
        renderBoard();
      });
    });
    Array.prototype.forEach.call($('board').querySelectorAll('tbody tr'), function (tr) {
      tr.addEventListener('click', function () { openDetail(tr.getAttribute('data-slug')); });
    });
    renderFarmPanel();
  }

  // Net-yield waterfall for the detail view: the same four numbers as the
  // verdict table, drawn so the verdict's arithmetic reads in seconds —
  // expected drop, minus season fees, is the net of fees the $/hour is
  // priced on; minus the T-bill opportunity cost leaves net over T-bills.
  // Bars are scaled to the largest absolute value; subtotal bars are
  // drawn in the ink colour so they read as totals, not inputs.
  function waterfallHTML(v, r) {
    var overTbill = v.net - v.tbill;
    var rows = [
      { lab: 'Expected drop', val: v.drop },
      { lab: 'Season fees', val: -r.fees },
      { lab: 'Net of fees', val: v.net, tot: true },
      { lab: 'T-bill opportunity cost', val: -v.tbill },
      { lab: 'Net over T-bills', val: overTbill, tot: true }
    ];
    var max = 0;
    rows.forEach(function (w) { max = Math.max(max, Math.abs(w.val)); });
    if (!(max > 0)) return '';
    return '<div class="wf">' + rows.map(function (w) {
      var cls = w.tot ? 'tot' : (w.val >= 0 ? 'pos' : 'neg');
      var pct = Math.max(1, Math.round(Math.abs(w.val) / max * 100));
      return '<div class="wfrow"><span class="wflab">' + w.lab + '</span>' +
        '<span class="wftrack"><span class="wfbar ' + cls + '" style="width:' + pct + '%"></span></span>' +
        '<span class="wfval">' + (w.val < 0 ? '-' : '+') + moneyFull(Math.abs(w.val)) + '</span></div>';
    }).join('') + '</div>';
  }

  // Net-over-T-bills matrix for the detail view: the same verdict
  // arithmetic, repriced at three drop shares and three tickets — the
  // grid the sensitivity section shows board-wide, for this one row.
  // Each cell is expected drop - season fees - the T-bill cost of
  // parking that ticket for the season, i.e. the waterfall's final
  // line at other assumptions. The outlined cell is the board's own
  // $5,000 / 7% assumption.
  function matrixHTML(r) {
    var shares = [0.035, 0.07, 0.14];
    var tickets = [1000, 5000, 25000];
    var head = '<tr><th>Drop share \\ ticket</th>' + tickets.map(function (t) {
      return '<th class="num">' + money(t) + '</th>';
    }).join('') + '</tr>';
    var body = shares.map(function (s) {
      return '<tr><td>' + (Math.round(s * 1000) / 10) + '% to farmers</td>' + tickets.map(function (t) {
        var vv = verdictAt(r, t, s);
        var over = vv.net - vv.tbill;
        var base = t === state.ticket && Math.abs(s - A.drop_share) < 1e-9;
        return '<td class="num' + (over >= 0 ? ' mxpos' : ' mxneg') + (base ? ' mxboard' : '') + '">' + moneyFull(over) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return '<h3>Net over T-bills — drop share x ticket</h3>' +
      '<table class="dtable mx"><thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
  }

  // ---------- detail ----------
  // On the size curve: this row against the 99 priced peers, log-log.
  // The marker is the launch value; the arrow drops it by its launch odds
  // to the implied value — odds shown as a move, never hidden inside the
  // dot. (A marker plotted on implied value itself would put a
  // value-x-odds number on a value-vs-TVL curve: the wrong units.)
  function sizeCurveHTML(r) {
    var peers = R.peers;
    var W = 560, H = 200, PL = 50, PR = 16, PT = 12, PB = 30;
    var xs = peers.map(function (p) { return Math.log(p.t); });
    var ys = peers.map(function (p) { return Math.log(p.m); });
    var x0 = Math.floor(Math.min.apply(null, xs)), x1 = Math.ceil(Math.max.apply(null, xs));
    var y0 = Math.floor(Math.min.apply(null, ys.concat([Math.log(r.v)])));
    var y1 = Math.ceil(Math.max.apply(null, ys.concat([Math.log(r.lv)])));
    var X = function (lv) { return PL + (lv - x0) / (x1 - x0) * (W - PL - PR); };
    var Y = function (lv) { return PT + (y1 - lv) / (y1 - y0) * (H - PT - PB); };
    var looNames = {};
    r.lp.forEach(function (p) { looNames[p.n] = true; });
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="szsvg" role="img">' +
      '<defs><clipPath id="szclip"><rect x="' + PL + '" y="' + PT + '" width="' + (W - PL - PR) + '" height="' + (H - PT - PB) + '"/></clipPath>' +
      '<marker id="szarr" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L7,3 L0,6 z" fill="#3ddc84"/></marker></defs>';
    var e;
    for (e = 6; e <= 12; e++) {
      var xv = Math.pow(10, e);
      if (xv >= Math.exp(x0) && xv <= Math.exp(x1)) {
        s += '<line x1="' + X(Math.log(xv)).toFixed(1) + '" y1="' + PT + '" x2="' + X(Math.log(xv)).toFixed(1) + '" y2="' + (H - PB) + '" class="szgrid"/>' +
          '<text x="' + X(Math.log(xv)).toFixed(1) + '" y="' + (H - 10) + '" class="sztick">' + esc(money(xv)) + '</text>';
      }
    }
    for (e = 5; e <= 12; e++) {
      var yv = Math.pow(10, e);
      if (yv >= Math.exp(y0) && yv <= Math.exp(y1)) {
        s += '<line x1="' + PL + '" y1="' + Y(Math.log(yv)).toFixed(1) + '" x2="' + (W - PR) + '" y2="' + Y(Math.log(yv)).toFixed(1) + '" class="szgrid"/>' +
          '<text x="' + (PL - 6) + '" y="' + (Y(Math.log(yv)).toFixed(1) + 3) + '" class="sztick szr">' + esc(money(yv)) + '</text>';
      }
    }
    // P25–P75 peer-multiple band: two lines of slope 1 in log space.
    var blo = Math.log(r.blo), bhi = Math.log(r.bhi);
    s += '<g clip-path="url(#szclip)"><polygon class="szband" points="' +
      X(x0).toFixed(1) + ',' + Y(x0 + blo).toFixed(1) + ' ' + X(x1).toFixed(1) + ',' + Y(x1 + blo).toFixed(1) + ' ' +
      X(x1).toFixed(1) + ',' + Y(x1 + bhi).toFixed(1) + ' ' + X(x0).toFixed(1) + ',' + Y(x0 + bhi).toFixed(1) + '"/></g>';
    // Fitted value curve: passes through the row's curve value (launch ÷ momentum) at its TVL.
    var a = Math.log(r.lv / r.mf) - r.sl * Math.log(r.t);
    var pts = [];
    for (var i = 0; i <= 60; i++) {
      var lx = x0 + (x1 - x0) * i / 60;
      pts.push(X(lx).toFixed(1) + ',' + Y(a + r.sl * lx).toFixed(1));
    }
    s += '<g clip-path="url(#szclip)"><polyline class="szcurve" points="' + pts.join(' ') + '"/>';
    s += peers.map(function (p) {
      return '<circle cx="' + X(Math.log(p.t)).toFixed(1) + '" cy="' + Y(Math.log(p.m)).toFixed(1) + '" r="' +
        (looNames[p.n] ? '4.2' : '2.4') + '" class="' + (looNames[p.n] ? 'szloo' : 'szdot') + '"/>';
    }).join('');
    var mx = X(Math.log(r.t)), my = Y(Math.log(r.lv)), iy = Y(Math.log(r.v));
    s += '<line x1="' + mx.toFixed(1) + '" y1="' + (my + 8).toFixed(1) + '" x2="' + mx.toFixed(1) + '" y2="' + (iy - 5).toFixed(1) + '" class="szarrow" marker-end="url(#szarr)"/></g>';
    var labRight = mx < W - 150;
    var lx2 = labRight ? mx + 10 : mx - 10;
    var anch = labRight ? 'start' : 'end';
    s += '<circle cx="' + mx.toFixed(1) + '" cy="' + my.toFixed(1) + '" r="5.5" class="szrow"/>' +
      '<text x="' + lx2.toFixed(1) + '" y="' + (my - 8).toFixed(1) + '" class="szlab" text-anchor="' + anch + '">launch ' + esc(moneyFull(r.lv)) + '</text>' +
      '<text x="' + lx2.toFixed(1) + '" y="' + (iy + 14).toFixed(1) + '" class="szlab2" text-anchor="' + anch + '">implied ' + esc(moneyFull(r.v)) + ' (x odds ' + Math.round(r.o * 100) + '%)</text></svg>';
    return '<h3>On the size curve</h3>' + s +
      '<p class="dnote">Dots: the ' + peers.length + ' priced peers (TVL vs actual cap, log axes). Line: this row\'s fitted value curve. ' +
      'Band: its P25–P75 peer band. Green dots: the five leave-one-out peers above. The arrow drops the launch value by its launch odds to the implied value.</p>';
  }

  function openDetail(slug) {
    var r = bySlug[slug];
    if (!r) return;
    state.detail = slug;
    document.body.classList.add('focus-detail');
    var v = verdictAt(r, state.ticket);
    var pos = (Math.log(r.v) - Math.log(r.lo)) / Math.max(0.0001, Math.log(r.hi) - Math.log(r.lo));
    pos = Math.max(0, Math.min(1, pos));
    $('detail').innerHTML =
      '<div class="dhead"><h2>' + esc(r.n) + '</h2>' +
      (r.w ? '<span class="wbadge">watchlist</span>' : '') +
      '<span class="vbadge vd' + v.vd + '">' + VD_NAME[v.vd] + '</span>' +
      '<button class="close" id="d-close">Close</button></div>' +
      '<p class="dsub">Rank #' + r.r + ' · ' + esc(r.c || 'Protocol') + ' · chains: ' + esc(r.ch.join(', ') || '—') +
      ' · tracked ' + (r.a == null ? '—' : r.a + ' days') + ' with no token on record</p>' +
      '<p class="dsub">Rank range ' + r.rl + '–' + r.rh + ' across the ' + R.rank_ranges.refits + ' leave-one-out refits</p>' +
      '<div class="dgrid"><div class="dcol">' +
      '<h3>How the figure is made</h3>' +
      '<table class="dtable">' +
      '<tr><td>TVL (snapshot)</td><td class="num">' + moneyFull(r.t) + '</td></tr>' +
      '<tr><td>Value curve</td><td class="num small">' + esc(r.mb) + '</td></tr>' +
      '<tr><td>Curve value at this TVL</td><td class="num">' + moneyFull(r.lv / r.mf) + '</td></tr>' +
      '<tr><td>Curve slope (ln value on ln TVL)</td><td class="num">' + r.sl.toFixed(2) + '</td></tr>' +
      (r.mf !== 1 ? '<tr><td>Momentum factor (7d ' + pct(r.d) + ')</td><td class="num">' + r.mf.toFixed(3) + '</td></tr>' : '') +
      '<tr><td>Fitted multiple (launch ÷ TVL)</td><td class="num">' + r.fm.toFixed(2) + 'x</td></tr>' +
      '<tr><td><strong>Launch value — if it launches</strong></td><td class="num"><strong>' + moneyFull(r.lv) + '</strong></td></tr>' +
      '<tr><td>Launch odds</td><td class="num">' + Math.round(r.o * 100) + '%</td></tr>' +
      '<tr><td><strong>Implied value (launch x odds)</strong></td><td class="num"><strong>' + moneyFull(r.v) + '</strong></td></tr>' +
      '</table>' +
      '<p class="dnote">Odds basis: ' + esc(r.ob) + '.</p>' +
      '<h3>Peer band — where the price could sit</h3>' +
      '<div class="rangebar"><div class="rangepoint" style="left:' + (pos * 100).toFixed(1) + '%"></div></div>' +
      '<p class="dnote">Reading the same protocol off its peer band instead of the curve: ' + moneyFull(r.lo) +
      ' at the 25th percentile of peer multiples, ' + moneyFull(r.hi) + ' at the 75th. The marker is this board\'s price on a log scale. ' +
      'Peer multiples in this group run ' + r.blo.toFixed(2) + 'x – ' + r.bhi.toFixed(2) + 'x TVL (25th–75th).</p>' +
      (r.lp && r.lp.length ? '<h3>Nearest priced peers — leave-one-out</h3>' +
      '<table class="dtable"><tr><th>Peer</th><th class="num">TVL</th><th class="num">Actual cap</th><th class="num">Model cap</th><th class="num">Miss</th></tr>' +
      r.lp.map(function (p) {
        var miss = p.miss >= 1 ? '×' + p.miss.toFixed(2) + ' over' : '×' + (1 / p.miss).toFixed(2) + ' under';
        var otherCat = p.c !== r.c ? ' <span class="small">(' + esc(p.c || '—') + ')</span>' : '';
        return '<tr><td>' + esc(p.n) + otherCat + '</td><td class="num">' + money(p.t) + '</td><td class="num">' + money(p.a) + '</td><td class="num">' + money(p.p) + '</td><td class="num">' + miss + '</td></tr>';
      }).join('') + '</table>' +
      '<p class="dnote">Each peer priced by a model fitted without it — the five priced tokens nearest in size, same category first. The board\'s median leave-one-out error is ×' + R.evidence.final_loo.toFixed(2) + ' — single peers miss by far more.</p>' : '') +
      (r.lp && r.lp.length ? sizeCurveHTML(r) : '') +
      '</div><div class="dcol">' +
      '<h3>Farm verdict — the ' + money(state.ticket) + ' ticket, costed</h3>' +
      '<table class="dtable">' +
      '<tr><td>Ticket over ' + A.weeks + ' weeks</td><td class="num">' + moneyFull(state.ticket) + '</td></tr>' +
      '<tr><td>Expected drop if a token comes (odds-weighted)</td><td class="num">' + moneyFull(v.drop) + '</td></tr>' +
      '<tr><td>Season fees (gas on the cheapest realistic route)</td><td class="num">-' + moneyFull(r.fees) + '</td></tr>' +
      '<tr><td><strong>Net of fees</strong></td><td class="num"><strong>' + moneyFull(v.net) + '</strong></td></tr>' +
      '<tr><td>Hands-on time</td><td class="num">' + v.hours + ' hours → <strong>$' + v.ph.toFixed(0) + '/hour</strong></td></tr>' +
      '<tr><td>Farms at — drop share that clears $' + A.farm_hour_line + '/hour</td><td class="num"><strong>' + breakevenLabel(r, state.ticket) + '</strong></td></tr>' +
      '<tr><td>Breaks even at launch value</td><td class="num"><strong>' + money(r.be) + '</strong>' + beNote(r) + '</td></tr>' +
      '<tr><td>The same ticket in T-bills at ' + Math.round(A.tbill_apr * 100) + '%</td><td class="num">' + moneyFull(v.tbill) + '</td></tr>' +
      '</table>' +
      waterfallHTML(v, r) +
      '<p class="dnote">Waterfall: drop − fees = net of fees, minus the T-bill cost leaves net over T-bills.</p>' +
      matrixHTML(r) +
      '<p class="dnote">Each cell is net over T-bills at that drop share and ticket; the outlined cell is the $5,000 / 7% assumption.</p>' +
      '<p class="dnote">Farmers as a group receive ' + Math.round(A.drop_share * 100) + '% of launch value, split by capital. FARM at $' + A.farm_hour_line + '/hour or better, MARGINAL when the net is positive, SKIP otherwise.</p>' +
      '<h3>Farm plan — 8 steps, costed on ' + esc(r.sc) + ' (~$' + r.pc.toFixed(2) + ' per session)</h3>' +
      '<table class="dtable plantable"><tr><th>#</th><th>When</th><th>Action</th><th class="num">Cost</th><th class="num">Time</th></tr>' +
      r.steps.map(function (s, i) {
        var sp = r.sp[i];
        return '<tr><td>' + (i + 1) + '</td><td>' + esc(sp.d) + '</td><td>' + esc(s) + '</td><td class="num">' +
          (sp.c === 0 ? '—' : '$' + sp.c.toFixed(2)) + '</td><td class="num">' + (sp.m === 0 ? '—' : sp.m + ' min') + '</td></tr>';
      }).join('') +
      '<tr class="plantot"><td></td><td>Season total</td><td>adds up to the verdict above — fees and hours, nothing more</td><td class="num"><strong>$' +
      r.sp.reduce(function (a, s) { return a + s.c; }, 0).toFixed(2) + '</strong></td><td class="num"><strong>' +
      r.sp.reduce(function (a, s) { return a + s.m; }, 0) + ' min</strong></td></tr></table>' +
      '<p class="dnote">Costs are the season fees; the $5,000 ticket is capital, not a cost.</p>' +
      '</div></div>';
    $('detail').hidden = false;
    $('d-close').addEventListener('click', function () {
      state.detail = '';
      document.body.classList.remove('focus-detail');
      $('detail').hidden = true;
    });
  }

  // ---------- sensitivity: what the verdicts hinge on ----------
  function renderSensitivity() {
    var tickets = [1000, 5000, 25000];
    var shares = [0.035, 0.07, 0.14];
    var head = '<tr><th>Drop share \\ ticket</th>' + tickets.map(function (t) {
      return '<th class="num">' + money(t) + '</th>';
    }).join('') + '</tr>';
    var body = shares.map(function (s) {
      return '<tr><td>' + Math.round(s * 1000) / 10 + '% of launch value to farmers</td>' + tickets.map(function (t) {
        var n = R.rows.filter(function (r) { return verdictAt(r, t, s).vd === 2; }).length;
        var base = t === A.ticket && Math.abs(s - A.drop_share) < 1e-9;
        return '<td class="num"' + (base ? ' style="color:var(--ink);font-weight:700"' : '') + '>' + n + (base ? ' (the board)' : '') + '</td>';
      }).join('') + '</tr>';
    }).join('');
    $('sensitivity').innerHTML =
      '<h2 class="boardtitle">Rows worth farming under other assumptions</h2>' +
      '<p class="chartnote">How many of the ' +
      R.board_size + ' rows clear the $' + A.farm_hour_line + '/hour FARM line at each ticket and drop share. ' +
      'The ticket moves the answer more than the drop share does.</p>' +
      '<table class="board mini"><thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
  }

  // ---------- reference sections and footer ----------
  function renderRefs() {
    $('liveref').innerHTML =
      '<h2 class="boardtitle">Already trading</h2>' +
      '<p class="chartnote">The largest live-token protocols in the snapshot; the board is priced from the ' +
      R.peer_sample + ' priced peers that pass the readability filter.</p>' +
      '<table class="board mini"><thead><tr><th>Protocol</th><th>Category</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">Cap ÷ TVL</th></tr></thead><tbody>' +
      R.live.map(function (l) {
        return '<tr><td>' + esc(l.name) + '</td><td>' + esc(l.category || '—') + '</td><td class="num">' + money(l.tvl_usd) +
          '</td><td class="num">' + money(l.mcap_usd) + '</td><td class="num">' + (l.multiple == null ? '—' : l.multiple.toFixed(2) + 'x') + '</td></tr>';
      }).join('') + '</tbody></table>';
    $('yardstick').innerHTML =
      '<h2 class="boardtitle">Peer multiples by category</h2>' +
      '<table class="board mini"><thead><tr><th>Category</th><th class="num">Priced peers</th><th class="num">Median multiple</th><th class="num">Peer band p25–p75</th></tr></thead><tbody>' +
      R.peer_table.map(function (p) {
        return '<tr><td>' + esc(p.category) + '</td><td class="num">' + p.sample + '</td><td class="num">' + p.multiple.toFixed(2) +
          'x</td><td class="num">' + p.lo.toFixed(2) + 'x – ' + p.hi.toFixed(2) + 'x</td></tr>';
      }).join('') + '</tbody></table>';
    $('colophon').innerHTML =
      '<p><strong>Assumptions.</strong> Drop share ' + Math.round(A.drop_share * 100) +
      '% of launch value to farmers, split by capital share (ticket ÷ TVL); one season is ' + A.weeks + ' weeks. Every plan is ' +
      'written from a single time budget — about ' + A.hours + ' hours — and its verdict is priced on exactly those hours. Fees are session gas on each plan\'s session chain; ' +
      'the T-bill comparison uses ' + Math.round(A.tbill_apr * 100) + '% a year.</p>' +
      '<p><strong>Limits.</strong> The snapshot is frozen at ' + esc(R.as_of.slice(0, 10)) + '; nothing here is live. ' +
      'Listed age is the DefiLlama listing date, not a founding date. Launch odds are frequencies from this snapshot\'s own record, not promises. ' +
      'Implied values are this board\'s estimates, not make.fun\'s figures, and not investment advice.</p>';
  }

  function renderAll() {
    renderKpis();
    renderHero();
    renderControls();
    renderBoard();
  }

  renderKpis();
  renderEvidence();
  renderHero();
  renderControls();
  renderBoard();
  renderSensitivity();
  renderRefs();
  if (state.detail) openDetail(state.detail);
})();
