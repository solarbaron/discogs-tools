// End-to-end test of the userscript in jsdom against a mock Discogs seller page.
// Needs jsdom:  npm install jsdom   (or NODE_PATH pointing at a node_modules with it)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let JSDOM;
try { ({ JSDOM } = require('jsdom')); } catch (e) { /* optional */ }

const SRC = fs.readFileSync(path.join(__dirname, '../userscript/discogs-deal-checker.user.js'), 'utf8');

const row = (listing, rel, title, cond, cur, sym, price) => `
<tr class="shortcut_navigable">
 <td class="item_picture"><a href="/release/${rel}-x"><img alt=""></a></td>
 <td class="item_description"><strong><a href="/sell/item/${listing}" class="item_description_title">${title}</a></strong>
  <p class="item_condition"><span class="mplabel">Media Condition:</span> <span>${cond}</span>
   <span class="mplabel">Sleeve:</span> <span class="item_sleeve_condition">Very Good (VG)</span></p>
  <a class="item_release_link" href="/release/${rel}-x">View Release Page</a></td>
 <td class="item_price"><span class="price" data-currency="${cur}" data-pricevalue="${price}">${sym}${price}</span>
  <span class="item_shipping">+${sym}5.00 shipping</span></td>
</tr>`;

const PAGE = `<!DOCTYPE html><html><body><h1>testshop</h1>
<table class="table_block mpitems"><tbody>
${row(1001, 1, 'Artist A - Album A (LP)', 'Very Good Plus (VG+)', 'EUR', '€', '15.00')}
${row(1002, 2, 'Artist B - Album B (LP)', 'Near Mint (NM or M-)', 'USD', '$', '50.00')}
${row(1003, 3, 'Artist C - Album C (LP)', 'Very Good (VG)', 'EUR', '€', '10.00')}
</tbody></table></body></html>`;

function fakeServer(url) {
  const json = (o, status = 200) => ({ status, text: JSON.stringify(o) });
  const u = new URL(url);
  if (u.hostname.startsWith('api.frankfurter')) return json({ base: 'EUR', rates: { USD: 1.1, GBP: 0.85 } });
  if (u.hostname === 'api.discogs.com') {
    if (u.pathname === '/users/testshop/inventory') {
      return json({ pagination: { pages: 1, items: 3 }, listings: [
        { id: 1001, release: { id: 1, stats: { community: { in_collection: 100, in_wantlist: 300 } } } },
        { id: 1002, release: { id: 2, stats: { community: { in_collection: 500, in_wantlist: 100 } } } },
        { id: 1003, release: { id: 3 } }, // no stats -> falls back to /releases
      ] });
    }
    const rel = /^\/releases\/(\d+)$/.exec(u.pathname);
    if (rel) {
      const id = +rel[1];
      const data = { 1: [100, 300, 10], 2: [500, 100, 20], 3: [40, 60, 30] }[id];
      return json({ id, master_id: data[2], title: 'Album ' + id, artists: [{ name: 'Artist ' + id + ' (2)' }], community: { have: data[0], want: data[1] } });
    }
    const ps = /^\/marketplace\/price_suggestions\/(\d+)$/.exec(u.pathname);
    if (ps) {
      const v = { 1: 99, 2: 30, 3: 11 }[ps[1]];
      return json({ 'Near Mint (NM or M-)': { currency: 'EUR', value: v }, 'Very Good (VG)': { currency: 'EUR', value: v }, 'Very Good Plus (VG+)': { currency: 'EUR', value: v } });
    }
  }
  if (u.hostname === 'www.discogs.com' && u.pathname === '/sell/history/1') {
    return { status: 200, text: `<table>
      <tr><td>Very Good Plus (VG+)</td><td>€20.00</td></tr>
      <tr><td>Very Good Plus (VG+)</td><td>€24.00</td></tr>
      <tr><td>Very Good Plus (VG+)</td><td>€30.00</td></tr></table>` };
  }
  if (u.hostname === 'www.discogs.com') return { status: 404, text: 'not found' };
  if (u.hostname === 'musicbrainz.org') {
    if (u.pathname === '/ws/2/url' && u.searchParams.get('resource') === 'https://www.discogs.com/master/10') {
      return json({ relations: [{ release_group: { id: 'rg-1' } }] });
    }
    if (u.pathname === '/ws/2/release-group/rg-1') {
      return json({ relations: [{ url: { resource: 'https://rateyourmusic.com/release/album/artist-1/album_1/' } }] });
    }
    return json({ error: 'Not Found' }, 404);
  }
  if (u.hostname === 'query.wikidata.org') return json({ results: { bindings: [] } });
  if (u.hostname === 'rateyourmusic.com') {
    return { status: 200, text: '<script type="application/ld+json">{"name":"Album 1","aggregateRating":{"ratingValue":"3.90","ratingCount":"1,234"}}</script>' };
  }
  return { status: 500, text: 'unexpected ' + url };
}

test('userscript annotates, sorts and filters a seller page', { skip: !JSDOM && 'jsdom not installed', timeout: 30000 }, async () => {
  const dom = new JSDOM(PAGE, { url: 'https://www.discogs.com/seller/testshop/profile', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const values = { settings: { token: 'T', currency: 'EUR', sort: 'deal' } };
  const requests = [];
  const realSetTimeout = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms) => realSetTimeout(fn, Math.min(ms || 0, 2)); // skip rate-limit waits
  Object.assign(w, {
    GM_getValue: (k) => (k in values ? JSON.parse(JSON.stringify(values[k])) : undefined),
    GM_setValue: (k, v) => { values[k] = JSON.parse(JSON.stringify(v)); },
    GM_deleteValue: (k) => { delete values[k]; },
    GM_listValues: () => Object.keys(values),
    GM_addStyle: () => {},
    GM_registerMenuCommand: () => {},
    GM_addValueChangeListener: () => {},
    GM_xmlhttpRequest: (o) => {
      requests.push({ url: o.url, auth: o.headers && o.headers.Authorization });
      realSetTimeout(() => { const r = fakeServer(o.url); o.onload({ ...r, finalUrl: o.url, responseText: r.text, responseHeaders: '' }); }, 1);
    },
  });
  w.eval(SRC);

  const status = () => (w.document.querySelector('.ddc-status') || {}).textContent;
  for (let i = 0; i < 300 && !/^(Done|Error)/.test(status() || ''); i++) await new Promise((r) => realSetTimeout(r, 20));
  assert.equal(status(), 'Done');

  const rows = () => [...w.document.querySelectorAll('tbody tr')];
  const ids = () => rows().map((r) => /sell\/item\/(\d+)/.exec(r.innerHTML)[1]);
  const badge = (id) => rows().find((r) => r.innerHTML.includes('/sell/item/' + id)).querySelector('.ddc-badge').textContent;

  // Sorted by deal %: 1001 (€15 vs €24 from sales = steal), 1003 (€10 vs €11 = fair), 1002 ($50≈€45 vs €30 = overpriced)
  assert.deepEqual(ids(), ['1001', '1003', '1002']);
  assert.match(badge(1001), /−38% · steal · worth ~€24/);
  assert.match(badge(1001), /100 have · 300 want · 3\.00×/);
  assert.match(badge(1001), /RYM 3\.90 \(1,234\)/);
  assert.match(badge(1002), /\+52% · overpriced · Discogs suggests €30/); // no sales -> suggestion, labelled
  assert.match(badge(1003), /40 have · 60 want · 1\.50×/); // from /releases fallback
  assert.match(badge(1003), /RYM: find/);
  assert.ok(requests.filter((r) => r.url.startsWith('https://api.discogs.com')).every((r) => r.auth === 'Discogs token=T'));
  assert.ok(!requests.some((r) => r.url.includes('rateyourmusic.com') && r.auth), 'token must never go to RYM');
  // Inventory prefetch used: no /releases call needed for have/want of 1002
  assert.ok(!requests.some((r) => r.url.endsWith('/releases/2')) || values['c:rel:2'], 'release 2 only fetched for RYM');

  // Filters: hide overpriced via the toolbar checkbox, then min ratio 2
  const chk = [...w.document.querySelectorAll('.ddc-vchk label')].find((l) => l.textContent === 'overpriced').querySelector('input');
  chk.checked = true;
  chk.dispatchEvent(new w.Event('change'));
  const visibleIds = () => rows().filter((r) => !r.classList.contains('ddc-hidden')).map((r) => /sell\/item\/(\d+)/.exec(r.innerHTML)[1]);
  assert.deepEqual(visibleIds(), ['1001', '1003']);
  const ratio = w.document.querySelector('input[title="min want/have ratio"]');
  ratio.value = '2';
  ratio.dispatchEvent(new w.Event('change'));
  assert.deepEqual(visibleIds(), ['1001']);
  assert.match(w.document.querySelector('.ddc-bar').textContent, /Showing 1 \/ 3/);

  // Sort by have (rarest first)
  const sel = w.document.querySelector('.ddc-bar select');
  sel.value = 'have';
  sel.dispatchEvent(new w.Event('change'));
  assert.deepEqual(ids(), ['1003', '1001', '1002']);
  w.close();
});
