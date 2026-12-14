// End-to-end test of the "Scan whole inventory" panel in jsdom (needs jsdom, see userscript_dom.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let JSDOM;
try { ({ JSDOM } = require('jsdom')); } catch (e) { /* optional */ }
const SRC = fs.readFileSync(path.join(__dirname, '../userscript/discogs-deal-checker.user.js'), 'utf8');

const PAGE = `<!DOCTYPE html><html><body><table><tbody><tr>
<td class="item_description"><a href="/sell/item/1001">Artist One - Album One</a>
<p class="item_condition">Very Good Plus (VG+)</p><a href="/release/1-x">r</a></td>
<td class="item_price"><span class="price" data-currency="EUR" data-pricevalue="90.00">€90.00</span></td></tr></tbody></table></body></html>`;

const listing = (id, rel, cond, value, currency, stats, artist) => ({
  id, uri: 'https://www.discogs.com/sell/item/' + id, condition: cond, sleeve_condition: 'Very Good (VG)',
  price: { value, currency },
  release: { id: rel, artist, title: 'Album ' + rel, format: 'LP, Album', year: 1980, ...(stats ? { stats: { community: stats } } : {}) },
});

function fakeServer(url) {
  const json = (o, status = 200) => ({ status, text: JSON.stringify(o) });
  const u = new URL(url);
  if (u.hostname.startsWith('api.frankfurter')) return json({ rates: { USD: 1.1 } });
  if (u.hostname === 'api.discogs.com') {
    if (u.pathname === '/users/shop2/inventory') {
      return json({ pagination: { pages: 1, items: 4 }, listings: [
        listing(1001, 1, 'Very Good Plus (VG+)', 90, 'EUR', { in_collection: 100, in_wantlist: 300 }, 'Artist One'),
        listing(1002, 2, 'Near Mint (NM or M-)', 55, 'USD', { in_collection: 50, in_wantlist: 120 }, 'Artist Two (2)'),
        listing(1003, 3, 'Very Good (VG)', 10, 'EUR', null, '=Artist Three'),
        listing(1004, 4, 'Good (G)', 5, 'EUR', { in_collection: 9000, in_wantlist: 10 }, 'Artist Four'),
      ] });
    }
    const rel = /^\/releases\/(\d+)$/.exec(u.pathname);
    if (rel) return json({ id: +rel[1], master_id: 0, title: 'Album', artists: [{ name: 'A' }], community: { have: 40, want: 60 } });
    const ps = /^\/marketplace\/price_suggestions\/(\d+)$/.exec(u.pathname);
    if (ps) {
      const v = { 1: 999, 2: 30, 3: 11, 4: 1 }[ps[1]];
      return json({ 'Near Mint (NM or M-)': { currency: 'EUR', value: v }, 'Very Good (VG)': { currency: 'EUR', value: v }, 'Very Good Plus (VG+)': { currency: 'EUR', value: v }, 'Good (G)': { currency: 'EUR', value: v } });
    }
  }
  if (u.hostname === 'www.discogs.com' && u.pathname === '/sell/history/1') {
    return { status: 200, text: '<table>' + [117, 117, 130].map((p) => `<tr><td>Very Good Plus (VG+)</td><td>€${p}.00</td></tr>`).join('') + '</table>' };
  }
  if (u.hostname === 'www.discogs.com') return { status: 404, text: 'not found' };
  return { status: 404, text: '{}' };
}

test('scan panel prices the whole inventory from sales, honours filters, exports CSV', { skip: !JSDOM && 'jsdom not installed', timeout: 30000 }, async () => {
  const dom = new JSDOM(PAGE, { url: 'https://www.discogs.com/seller/shop2/profile', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const values = { settings: { token: 'T', currency: 'EUR', sort: 'deal', rymLookup: false } };
  const requests = [];
  const realSetTimeout = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms) => realSetTimeout(fn, Math.min(ms || 0, 2));
  const realSetInterval = w.setInterval.bind(w);
  w.setInterval = (fn, ms) => realSetInterval(fn, Math.min(ms || 0, 20));
  let blob = null;
  w.URL.createObjectURL = (b) => { blob = b; return 'blob:test'; };
  Object.assign(w, {
    GM_getValue: (k) => (k in values ? JSON.parse(JSON.stringify(values[k])) : undefined),
    GM_setValue: (k, v) => { values[k] = JSON.parse(JSON.stringify(v)); },
    GM_deleteValue: (k) => { delete values[k]; },
    GM_listValues: () => Object.keys(values),
    GM_addStyle() {}, GM_registerMenuCommand() {}, GM_addValueChangeListener() {},
    GM_xmlhttpRequest: (o) => {
      requests.push(o.url);
      realSetTimeout(() => { const r = fakeServer(o.url); o.onload({ status: r.status, responseText: r.text, finalUrl: o.url, responseHeaders: '' }); }, 1);
    },
  });
  const blobText = (b) => new Promise((res) => { const fr = new w.FileReader(); fr.onload = () => res(fr.result); fr.readAsText(b); });
  try {
  w.eval(SRC);
  const $ = (sel, root = w.document) => root.querySelector(sel);
  const button = (root, re) => [...root.querySelectorAll('button')].find((b) => re.test(b.textContent));
  const until = async (cond, what) => {
    for (let i = 0; i < 500; i++) { if (cond()) return; await new Promise((r) => realSetTimeout(r, 10)); }
    throw new Error('timed out waiting for ' + what + '; status: ' + ($('.ddc-scan-status') || {}).textContent);
  };

  await until(() => button(w.document, /Scan whole inventory/), 'toolbar');
  button(w.document, /Scan whole inventory/).click();
  const panel = $('.ddc-scan');
  await until(() => /Loaded/.test($('.ddc-scan-status').textContent), 'inventory load');
  assert.match($('.ddc-scan-status').textContent, /4 listings for sale · 4 match/);

  // filter in the panel: ratio >= 0.5 drops listing 1004 (10 want / 9000 have) before pricing
  const ratio = $('input[title="min want/have ratio"]', panel);
  ratio.value = '0.5';
  ratio.dispatchEvent(new w.Event('change'));
  await until(() => /Price 3 listings/.test(button(panel, /Price|priced/).textContent), 'price button');
  button(panel, /Price 3 listings/).click();
  await until(() => /All matching listings priced/.test(button(panel, /Price|priced/).textContent), 'pricing');

  const rows = [...panel.querySelectorAll('tbody tr')].map((tr) => [...tr.cells].map((c) => c.textContent.trim()));
  assert.equal(rows.length, 3);
  // sorted by deal: 1001 (€90 vs €117 median of 3 VG+ sales), 1003 (€10 vs suggestion €11), 1002 ($55≈€50 vs suggestion €30)
  assert.deepEqual(rows.map((r) => r[11].split(' – ')[0]), ['Artist One', '=Artist Three', 'Artist Two']);
  assert.equal(rows[0][0], '−23%');
  assert.equal(rows[0][1], 'good deal');
  assert.match(rows[0][5], /^3 VG\+ sales/);
  assert.match(rows[2][5], /^Discogs suggestion/);
  assert.equal(rows[2][1], 'overpriced');
  assert.equal(rows[1][7], '40'); // have from /releases (no stats in inventory)
  assert.ok(!requests.some((u) => u.endsWith('/price_suggestions/1')), 'suggestion skipped when sales exist');
  assert.ok(!requests.some((u) => u.includes('/sell/history/4')), 'filtered-out listing not priced');

  button(panel, /Export CSV/).click();
  const csv = (await blobText(blob)).split('\n');
  assert.equal(csv.length, 4);
  assert.match(csv[0], /^vs_worth_pct,verdict,price,worth,savings,currency,worth_based_on/);
  assert.match(csv[1], /^-23.1,good,90,117,27,EUR,sales,low,3,3,90,EUR,VG\+/);
  assert.match(csv[2], /,'=Artist Three,/); // spreadsheet formula neutralised
  button(panel, /Export HTML/).click();
  assert.match(await blobText(blob), /<h1>Deal scan: shop2<\/h1>/);
  } finally {
    w.close();
  }
});
