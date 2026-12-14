// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../userscript/discogs-deal-checker.user.js');

test('condition codes', () => {
  assert.equal(H.condCode('Media: Near Mint (NM or M-) Sleeve: Very Good (VG)'), 'NM');
  assert.equal(H.condCode('Very Good Plus (VG+)'), 'VG+');
  assert.equal(H.condCode('Mint (M)'), 'M');
  assert.equal(H.condCode('Good Plus (G+)'), 'G+');
  assert.equal(H.condCode('Generic'), null);
});

test('money parsing', () => {
  assert.deepEqual(H.parseMoney('€12.50'), { value: 12.5, currency: 'EUR', index: 0 });
  assert.equal(H.parseMoney('$1,234.00').value, 1234);
  assert.equal(H.parseMoney('12,50 €').value, 12.5);
  assert.equal(H.parseMoney('CA$20.00').currency, 'CAD');
  assert.equal(H.parseMoney('£7.99').currency, 'GBP');
  assert.equal(H.parseMoney('¥1,500').value, 1500);
  assert.equal(H.parseMoney('about €27.00 total').value, 27);
  assert.equal(H.parseMoney('no price'), null);
});

test('currency conversion', () => {
  const rates = { EUR: 1, USD: 1.1, GBP: 0.85 };
  assert.equal(H.convert(11, 'USD', 'EUR', rates), 10);
  assert.equal(H.convert(5, 'EUR', 'EUR', null), 5);
  assert.equal(H.convert(5, 'XYZ', 'EUR', rates), null);
});

test('reference price: same-condition sales win', () => {
  const history = { sales: [
    { cond: 'VG+', value: 20, currency: 'EUR' }, { cond: 'VG+', value: 24, currency: 'EUR' },
    { cond: 'VG+', value: 30, currency: 'EUR' }, { cond: 'NM', value: 40, currency: 'EUR' },
  ], summary: {} };
  const ref = H.computeReference({ cond: 'VG+', history, suggestions: { 'VG+': { value: 99, currency: 'EUR' } }, cur: 'EUR', rates: { EUR: 1 } });
  assert.equal(ref.value, 24);
  assert.equal(ref.source, 'sales');
  assert.equal(ref.n, 3);
});

test('reference price: real sales beat Discogs suggestions', () => {
  const rates = { EUR: 1, USD: 2 };
  const sug = { NM: { value: 50, currency: 'USD' } };
  // 3 graded sales, none in NM: scaled from the other conditions, suggestion ignored
  const history = { sales: [{ cond: 'VG+', value: 20, currency: 'EUR' }, { cond: 'VG+', value: 20, currency: 'EUR' }, { cond: 'VG', value: 12, currency: 'EUR' }], summary: {} };
  const adj = H.computeReference({ cond: 'NM', history, suggestions: sug, cur: 'EUR', rates });
  assert.equal(adj.source, 'sales (adjusted)');
  assert.equal(adj.value, 25); // median VG+-equivalent 20 * 1.25
  // too few sales but a summary median: the median wins over the suggestion
  const few = { sales: [{ cond: 'VG+', value: 20, currency: 'EUR' }], summary: { median: { value: 18, currency: 'EUR' } } };
  assert.equal(H.computeReference({ cond: 'NM', history: few, suggestions: sug, cur: 'EUR', rates }).source, 'median (all conditions)');
  // no sales at all: suggestion, flagged and low confidence
  const s = H.computeReference({ cond: 'NM', history: { sales: [], summary: {} }, suggestions: sug, cur: 'EUR', rates });
  assert.equal(s.value, 25);
  assert.equal(s.source, 'Discogs suggestion');
  assert.equal(s.suggestion, true);
  assert.equal(s.confidence, 'low');
  assert.equal(H.computeReference({ cond: 'NM', history: null, suggestions: null, cur: 'EUR', rates }), null);
});

test('verdicts', () => {
  assert.equal(H.verdictFor(0.4), 'steal');
  assert.equal(H.verdictFor(0.2), 'good');
  assert.equal(H.verdictFor(0), 'fair');
  assert.equal(H.verdictFor(-0.1), 'fair');
  assert.equal(H.verdictFor(-0.2), 'high');
  assert.equal(H.verdictFor(-0.5), 'overpriced');
  assert.equal(H.verdictFor(null), null);
});

test('sales history page parsing', () => {
  const html = `<html><body><div>Average: €21.00 Median: €20.00 High: €40.00 Low: €8.00</div>
  <table><tr><th>Date</th><th>Media</th><th>Sleeve</th><th>Price</th></tr>
  <tr><td>2026-10-01</td><td>Very Good Plus (VG+)</td><td>Very Good (VG)</td><td>€20.00</td></tr>
  <tr><td>2026-09-01</td><td>Near Mint (NM or M-)</td><td>Near Mint (NM or M-)</td><td>$33.00</td><td>€30.00</td></tr>
  </table></body></html>`;
  const h = H.parseHistoryHtml(html, 'EUR');
  assert.equal(h.sales.length, 2);
  assert.deepEqual(h.sales[0], { cond: 'VG+', value: 20, currency: 'EUR' });
  assert.deepEqual(h.sales[1], { cond: 'NM', value: 30, currency: 'EUR' });
  assert.equal(h.summary.median.value, 20);
  assert.equal(h.summary.high.value, 40);
});

test('RYM page parsing: JSON-LD, microdata and text fallbacks', () => {
  const ld = `<script type="application/ld+json">{"@type":"MusicAlbum","name":"OK Computer","aggregateRating":{"ratingValue":"4.23","ratingCount":"87,654"}}</script>`;
  assert.deepEqual(H.parseRymHtml(ld), { rating: 4.23, count: 87654, title: 'OK Computer' });
  const micro = `<span class="avg_rating" itemprop="ratingValue"> 3.71 </span><span class="num_ratings">from <b><span>2,140</span></b> ratings</span>`;
  assert.deepEqual(H.parseRymHtml(micro), { rating: 3.71, count: 2140, title: null });
  const meta = `<meta itemprop="ratingValue" content="3.50"><meta itemprop="ratingCount" content="321">`;
  assert.equal(H.parseRymHtml(meta).count, 321);
  assert.equal(H.parseRymHtml('<title>Just a moment...</title>'), null);
});

test('RYM URL keys normalise old/new slugs', () => {
  assert.equal(H.rymKey('https://rateyourmusic.com/release/album/radiohead/ok_computer/'), '/release/album/radiohead/ok-computer');
  assert.equal(H.rymKey('https://rateyourmusic.com/release/album/radiohead/ok-computer'), '/release/album/radiohead/ok-computer');
  assert.equal(H.rymKey('https://example.com/release/x'), null);
});

test('filters and sorting', () => {
  const rows = [
    { origIndex: 0, have: 100, want: 50, ratio: 0.5, deal: 0.1, verdict: 'fair', priceDone: true, ref: { value: 30 }, savings: 3 },
    { origIndex: 1, have: 20, want: 80, ratio: 4, deal: -0.4, verdict: 'overpriced', priceDone: true, ref: { value: 10 }, savings: -4 },
    { origIndex: 2, have: 50, want: 100, ratio: 2, deal: null, verdict: null, priceDone: true, ref: null, savings: null },
  ];
  const f = { minRatio: '1', hideVerdicts: ['overpriced'] };
  assert.deepEqual(rows.filter((r) => H.passesStats(r, f) && H.passesPrice(r, f)).map((r) => r.origIndex), [2]);
  assert.deepEqual(H.sortRows(rows, 'ratio').map((r) => r.origIndex), [1, 2, 0]);
  assert.deepEqual(H.sortRows(rows, 'deal').map((r) => r.origIndex), [0, 1, 2]);
  assert.deepEqual(H.sortRows(rows, 'worth').map((r) => r.origIndex), [0, 1, 2]);
  assert.deepEqual(H.sortRows(rows, 'have').map((r) => r.origIndex), [1, 2, 0]);
  assert.equal(H.passesPrice(rows[2], { hideUnknownPrice: true }), false);
});
