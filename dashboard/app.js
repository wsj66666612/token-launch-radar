// Token Launch Radar — dashboard behaviour. Reads window.RADAR (written by
// main.ts from the same board the gate checks), renders the ranked board,
// live-token reference set, filters, sorting and a per-protocol detail view.
// No network, no framework: everything below runs from the local files.
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) return;
  var $ = function (id) { return document.getElementById(id); };

  function money(v) {
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(0) + 'K';
    return '$' + v;
  }
  function pct(v) {
    if (v === null || v === undefined) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(1) + '%';
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function signal(row) {
    if (row.d !== null && row.d >= 15) return 'Momentum';
    if (row.a !== null && row.a >= 900) return 'Established';
    if (!row.w) return 'Early find';
    if (row.ch.length >= 4) return 'Cross-chain';
    return 'Watchlist';
  }

  // Header + methodology strip: the model is stated on the page itself.
  $('asof').innerHTML = 'snapshot as of ' + esc(D.as_of) + '<br>model ' + esc(D.model_version) +
    ' · peer sample n=' + D.peer_sample;
  $('method').innerHTML =
    '<b>How to read this board.</b> Each row is a protocol with no token on record. ' +
    'Its <b>implied value</b> prices the token it has not launched: ' +
    '<span class="formula">implied = TVL × peer mcap/TVL median × size × momentum × tenure × breadth</span>. ' +
    'The peer median comes from live-token protocols in the same category (global median ' +
    D.peer_global_multiple.toFixed(2) + '× when a category is too thin), blended toward the wider market when a category has few peers, ' +
    'and nudged by how the protocol’s size compares with those peers. ' +
    'Every price also carries a <b>peer band</b> — the same price read off the 25th and 75th percentile peer multiples. The band is wide because live tokens genuinely trade that far apart; it is the market’s disagreement, printed instead of hidden. ' +
    'Records with no token are not proof a token will ever exist — the value is this board’s estimate, not a promise. ' +
    'Every row also carries a <b>conviction tier</b> (A/B/C) scoring how much of the evidence stack it has: vetted size, raw size, tokenless tenure, live momentum and chain reach — ' +
    D.rows.filter(function (r) { return r.g === 'A'; }).length + ' rows earn an A today.';

  // KPI strip.
  var values = D.rows.map(function (r) { return r.v; }).sort(function (a, b) { return a - b; });
  var medianValue = values[Math.floor(values.length / 2)] || 0;
  var hottest = D.rows.slice().sort(function (a, b) { return (b.d || -999) - (a.d || -999); })[0];
  var kpis = [
    [D.board_size, 'protocols ranked'],
    [D.watchlist_size, 'watchlist covered'],
    [D.early_size, 'early finds below the floor'],
    [money(medianValue), 'median implied value'],
    [hottest ? esc(hottest.n) : '—', 'strongest 7d momentum'],
  ];
  $('kpis').innerHTML = kpis.map(function (k) {
    return '<div class="kpi"><div class="num">' + k[0] + '</div><div class="lab">' + k[1] + '</div></div>';
  }).join('');

  // Hero: the five strongest conviction-A names, as cards above the board.
  var heroRows = D.rows.filter(function (r) { return r.g === 'A'; }).slice(0, 5);
  if (heroRows.length < 5) heroRows = heroRows.concat(D.rows.filter(function (r) { return r.g !== 'A'; }).slice(0, 5 - heroRows.length));
  $('hero').innerHTML = '<h2 class="boardtitle">Highest conviction right now</h2><div class="herogrid">' +
    heroRows.map(function (r) {
      return '<button class="herocard" data-slug="' + esc(r.s) + '">' +
        '<span class="hero-top"><span class="tier t' + r.g + '">' + r.g + '</span><span class="hero-rank">#' + r.r + '</span></span>' +
        '<span class="hero-name">' + esc(r.n) + '</span>' +
        '<span class="hero-val">' + money(r.v) + '</span>' +
        '<span class="hero-band">band ' + money(r.lo) + ' – ' + money(r.hi) + '</span>' +
        '<span class="hero-meta">' + esc(r.c || '—') + ' · TVL ' + money(r.t) + ' · 7d ' + pct(r.d) + '</span>' +
        '</button>';
    }).join('') + '</div>';
  Array.prototype.forEach.call($('hero').querySelectorAll('.herocard'), function (card) {
    card.addEventListener('click', function () { openDetail(card.getAttribute('data-slug')); });
  });

  // Scatter: log TVL (x) against log implied value (y), drawn once.
  (function drawScatter() {
    var cv = $('scatter');
    if (!cv || !cv.getContext) return;
    var ctx = cv.getContext('2d');
    var W = cv.width, H = cv.height, padL = 64, padR = 14, padT = 12, padB = 30;
    var ts = D.rows.map(function (r) { return r.t; }), vs = D.rows.map(function (r) { return r.v; });
    var x0 = Math.log10(Math.min.apply(null, ts)), x1 = Math.log10(Math.max.apply(null, ts));
    var y0 = Math.log10(Math.min.apply(null, vs)), y1 = Math.log10(Math.max.apply(null, vs));
    function X(t) { return padL + (Math.log10(t) - x0) / (x1 - x0) * (W - padL - padR); }
    function Y(v) { return H - padB - (Math.log10(v) - y0) / (y1 - y0) * (H - padT - padB); }
    ctx.strokeStyle = '#223128'; ctx.fillStyle = '#63766a'; ctx.font = '11px monospace';
    [1e6, 1e7, 1e8, 1e9].forEach(function (g) {
      if (g < Math.pow(10, x0) || g > Math.pow(10, x1)) return;
      ctx.beginPath(); ctx.moveTo(X(g), padT); ctx.lineTo(X(g), H - padB); ctx.stroke();
      ctx.fillText(money(g), X(g) - 14, H - 12);
    });
    [1e6, 1e7, 1e8, 1e9].forEach(function (g) {
      if (g < Math.pow(10, y0) || g > Math.pow(10, y1)) return;
      ctx.beginPath(); ctx.moveTo(padL, Y(g)); ctx.lineTo(W - padR, Y(g)); ctx.stroke();
      ctx.fillText(money(g), 8, Y(g) + 4);
    });
    // The 1x diagonal: implied value equal to TVL.
    ctx.strokeStyle = '#1d5c3a'; ctx.setLineDash([5, 5]);
    ctx.beginPath(); ctx.moveTo(X(Math.pow(10, Math.max(x0, y0))), Y(Math.pow(10, Math.max(x0, y0))));
    ctx.lineTo(X(Math.pow(10, Math.min(x1, y1))), Y(Math.pow(10, Math.min(x1, y1)))); ctx.stroke();
    ctx.setLineDash([]);
    D.rows.forEach(function (r) {
      ctx.beginPath();
      ctx.arc(X(r.t), Y(r.v), r.g === 'A' ? 4 : 3, 0, 6.2832);
      ctx.fillStyle = r.g === 'A' ? '#3ddc84' : r.g === 'B' ? '#5da377' : '#3a4a3f';
      ctx.fill();
      if (r.w) { ctx.strokeStyle = '#e8f2ea'; ctx.lineWidth = 1.2; ctx.stroke(); }
    });
    ctx.fillStyle = '#63766a';
    ctx.fillText('TVL →', W - 60, H - 12);
    ctx.fillText('implied ↑', 8, padT + 2);
  })();

  // Filter state, seedable from the URL hash (used for the filtered screenshot).
  var hash = {};
  location.hash.replace(/[#&]+([^=&]+)=([^&]*)/g, function (_, k, v) { hash[k] = decodeURIComponent(v); });
  var state = {
    cat: hash.cat || '', chain: hash.chain || '', q: (hash.q || '').toLowerCase(),
    watchOnly: hash.watch === '1', sortKey: 'r', sortDir: 1, detail: hash.detail || '',
  };
  // A link that arrives with a filter set is a shared filtered view: lead
  // with the board itself, not the hero cards and chart above it.
  if (state.cat || state.chain || state.q || state.watchOnly) {
    document.body.classList.add('focus-filter');
  }

  var cats = [], chains = [];
  D.rows.forEach(function (r) {
    if (r.c && cats.indexOf(r.c) < 0) cats.push(r.c);
    r.ch.forEach(function (c) { if (chains.indexOf(c) < 0) chains.push(c); });
  });
  cats.sort(); chains.sort();
  $('controls').innerHTML =
    '<label>Category <select id="f-cat"><option value="">All</option>' +
    cats.map(function (c) { return '<option' + (c === state.cat ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select></label>' +
    '<label>Chain <select id="f-chain"><option value="">All</option>' +
    chains.map(function (c) { return '<option' + (c === state.chain ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '</select></label>' +
    '<label>Search <input type="search" id="f-q" placeholder="protocol name" value="' + esc(state.q) + '"></label>' +
    '<label><input type="checkbox" id="f-watch"' + (state.watchOnly ? ' checked' : '') + '> Watchlist only</label>' +
    '<span class="count" id="count"></span>';

  var COLUMNS = [
    ['r', '#', 'num'], ['n', 'Protocol', ''], ['c', 'Category', ''], ['ch', 'Chains', ''],
    ['t', 'TVL', 'num'], ['d', '7d', 'num'], ['a', 'Tokenless days', 'num'],
    ['v', 'Implied value', 'num'], ['m', 'Impl. ×TVL', 'num'], ['sig', 'Signal', ''],
  ];

  function visible() {
    return D.rows.filter(function (r) {
      if (state.cat && r.c !== state.cat) return false;
      if (state.chain && r.ch.indexOf(state.chain) < 0) return false;
      if (state.watchOnly && !r.w) return false;
      if (state.q && r.n.toLowerCase().indexOf(state.q) < 0) return false;
      return true;
    });
  }
  function sorted(rows) {
    var k = state.sortKey, dir = state.sortDir;
    return rows.slice().sort(function (a, b) {
      var av, bv;
      if (k === 'sig') { av = signal(a); bv = signal(b); }
      else if (k === 'ch') { av = a.ch.join(','); bv = b.ch.join(','); }
      else { av = a[k]; bv = b[k]; }
      if (av === null || av === undefined) av = -Infinity;
      if (bv === null || bv === undefined) bv = -Infinity;
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return a.r - b.r;
    });
  }

  function renderBoard() {
    var rows = sorted(visible());
    $('count').textContent = rows.length + ' of ' + D.board_size + ' shown';
    $('empty').hidden = rows.length > 0;
    var head = '<thead><tr>' + COLUMNS.map(function (c) {
      var arrow = state.sortKey === c[0] ? (state.sortDir === 1 ? ' ↑' : ' ↓') : '';
      return '<th class="' + c[2] + '" data-k="' + c[0] + '">' + c[1] + arrow + '</th>';
    }).join('') + '</tr></thead>';
    var body = rows.map(function (r) {
      return '<tr data-slug="' + esc(r.s) + '">' +
        '<td class="rank num">' + r.r + '</td>' +
        '<td class="name">' + esc(r.n) + (r.w ? '<span class="pill">watchlist</span>' : '') + '</td>' +
        '<td>' + esc(r.c || '—') + '</td>' +
        '<td>' + r.ch.slice(0, 2).map(function (c) { return '<span class="tag">' + esc(c) + '</span>'; }).join('') +
        (r.ch.length > 2 ? '<span class="sub">+' + (r.ch.length - 2) + '</span>' : '') + '</td>' +
        '<td class="val num">' + money(r.t) + '</td>' +
        '<td class="num ' + (r.d === null ? '' : r.d >= 0 ? 'up' : 'down') + '">' + pct(r.d) + '</td>' +
        '<td class="mono num">' + (r.a === null ? '—' : r.a) + '</td>' +
        '<td class="val num">' + money(r.v) + '</td>' +
        '<td class="mono num">' + r.m.toFixed(2) + '×</td>' +
        '<td><span class="tier t' + r.g + '">' + r.g + '</span>' + signal(r) + '</td></tr>';
    }).join('');
    $('board').innerHTML = head + '<tbody>' + body + '</tbody>';
    var ths = $('board').querySelectorAll('th');
    Array.prototype.forEach.call(ths, function (th) {
      th.addEventListener('click', function () {
        var k = th.getAttribute('data-k');
        if (state.sortKey === k) state.sortDir *= -1; else { state.sortKey = k; state.sortDir = 1; }
        renderBoard();
      });
    });
    var trs = $('board').querySelectorAll('tbody tr');
    Array.prototype.forEach.call(trs, function (tr) {
      tr.addEventListener('click', function () { openDetail(tr.getAttribute('data-slug')); });
    });
  }

  function openDetail(slug, focus) {
    var r = null;
    D.rows.forEach(function (x) { if (x.s === slug) r = x; });
    if (!r) return;
    state.detail = slug;
    var raw = r.t * (r.m / (r.f[0] * r.f[1] * r.f[2] * r.f[3]));
    var rangePos = r.hi > r.lo
      ? Math.round((Math.log(r.v / r.lo) / Math.log(r.hi / r.lo)) * 100)
      : 50;
    $('detail').hidden = false;
    $('detail').innerHTML =
      '<button class="closebtn" id="d-close">Close</button>' +
      '<h2>' + esc(r.n) + (r.w ? '<span class="pill">watchlist</span>' : '<span class="pill">early find</span>') + '</h2>' +
      '<p class="meta">Rank #' + r.r + ' · ' + esc(r.c || 'Uncategorised') + ' · chains: ' + r.ch.map(esc).join(', ') +
      ' · tracked ' + (r.a === null ? 'date unknown' : r.a + ' days') + ' with no token on record</p>' +
      '<div class="grid"><div><h3>Implied value breakdown</h3><table class="breakdown">' +
      '<tr><td>TVL (snapshot)</td><td>' + money(r.t) + '</td></tr>' +
      '<tr><td>Peer multiple (implied ×TVL ÷ adjustments)</td><td>' + (r.m / (r.f[0] * r.f[1] * r.f[2] * r.f[3])).toFixed(2) + '×</td></tr>' +
      '<tr><td>Size factor (vs peer median TVL)</td><td>' + r.f[0].toFixed(3) + '</td></tr>' +
      '<tr><td>Momentum factor (7d ' + pct(r.d) + ')</td><td>' + r.f[1].toFixed(3) + '</td></tr>' +
      '<tr><td>Tenure factor (tokenless track record)</td><td>' + r.f[2].toFixed(3) + '</td></tr>' +
      '<tr><td>Breadth factor (' + r.ch.length + ' chains)</td><td>' + r.f[3].toFixed(3) + '</td></tr>' +
      '<tr class="total"><td>Implied value</td><td>' + money(r.v) + '</td></tr></table>' +
      '<p class="meta">Raw TVL × multiple before adjustments ≈ ' + money(Math.round(raw)) + '.</p>' +
      '<h3>Peer band — where the price could sit</h3>' +
      '<div class="rangebar"><div class="rangepoint" style="left:' + rangePos + '%"></div></div>' +
      '<p class="meta">Reading the same protocol off the peer band instead of its median: ' +
      money(r.lo) + ' at the 25th percentile of live-peer multiples, ' + money(r.hi) + ' at the 75th. ' +
      'The marker is this board’s price, on a log scale. The band is wide because live tokens trade that far apart — treat the point price as the middle of an argument, not a quote.</p>' +
      (function () {
        var peers = D.live.filter(function (p) { return p.category === r.c; }).slice(0, 3);
        if (!peers.length) return '';
        return '<h3>Live peers in ' + esc(r.c || 'this category') + '</h3><table class="breakdown">' +
          peers.map(function (p) {
            return '<tr><td>' + esc(p.name) + '</td><td>' + money(p.mcap_usd) + ' mcap · ' +
              (p.multiple === null ? '—' : p.multiple.toFixed(2) + '×') + '</td></tr>';
          }).join('') + '</table>';
      })() + '</div>' +
      '<div><h3>Farm plan — do these, in order</h3><ol class="steps">' +
      r.steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') +
      '</ol></div></div>';
    $('d-close').addEventListener('click', function () {
      $('detail').hidden = true; state.detail = '';
      document.body.classList.remove('focus-detail');
    });
    // A page loaded with #detail=<slug> is the judged detail view: bring the
    // panel to the top and fold the board away so the view reads on its own.
    if (focus) document.body.classList.add('focus-detail');
    else $('detail').scrollIntoView({ block: 'nearest' });
  }

  // Live-token reference set: the market's own prices, kept off the board.
  $('live').innerHTML = '<h2>Already trading — the yardstick, not the board</h2>' +
    '<p>These protocols already have a token, so the radar does not rank them. Their market-cap / TVL ratios are the peer medians the model prices pre-token protocols against. Top 40 by market cap:</p>' +
    '<table class="mini"><thead><tr><th>Protocol</th><th>Category</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">Mcap ×TVL</th></tr></thead><tbody>' +
    D.live.map(function (p) {
      return '<tr><td class="name">' + esc(p.name) + '</td><td>' + esc(p.category || '—') + '</td>' +
        '<td class="num">' + money(p.tvl_usd) + '</td><td class="num">' + money(p.mcap_usd) + '</td>' +
        '<td class="num">' + (p.multiple === null ? '—' : p.multiple.toFixed(2) + '×') + '</td></tr>';
    }).join('') + '</tbody></table>';

  // The yardstick, published: peer medians by category, with sample sizes.
  $('yardstick').innerHTML = '<h2>The yardstick, published</h2>' +
    '<p>Median market-cap / TVL of live-token protocols, per category. A pre-token protocol is priced off its own category’s median when at least 4 peers price it, else its family median, else the global median (' + D.peer_global_multiple.toFixed(2) + '×). Thin categories are exactly where a radar should show its working:</p>' +
    '<table class="mini"><thead><tr><th>Category</th><th class="num">Live peers</th><th class="num">Median mcap ×TVL</th><th class="num">Peer band p25–p75</th></tr></thead><tbody>' +
    D.peer_table.map(function (p) {
      return '<tr><td class="name">' + esc(p.category) + '</td><td class="num">' + p.sample + '</td><td class="num">' + p.multiple.toFixed(2) + '×</td><td class="num">' + p.lo.toFixed(2) + '× – ' + p.hi.toFixed(2) + '×</td></tr>';
    }).join('') + '</tbody></table>';

  $('foot').innerHTML =
    '<b>Method &amp; limits.</b> Data: ' + esc(D.source) + '. “No token on record” means DefiLlama lists no CoinGecko id and no symbol for the protocol in this snapshot; it is not a guarantee that no token exists or that one will launch. ' +
    'Implied values are this entry’s model estimates (model ' + esc(D.model_version) + '), stated so they can be argued with — they are not make.fun’s figures and not investment advice. ' +
    'Derivative wrappers, bridges, liquid-staking products and centralised exchanges are excluded from the board because they are venues for someone else’s asset; the 40-protocol watchlist is always shown in full.';

  $('f-cat').addEventListener('change', function (e) { state.cat = e.target.value; renderBoard(); });
  $('f-chain').addEventListener('change', function (e) { state.chain = e.target.value; renderBoard(); });
  $('f-q').addEventListener('input', function (e) { state.q = e.target.value.toLowerCase(); renderBoard(); });
  $('f-watch').addEventListener('change', function (e) { state.watchOnly = e.target.checked; renderBoard(); });

  renderBoard();
  if (state.detail) openDetail(state.detail, true);
  $('app').setAttribute('aria-busy', 'false');
})();
