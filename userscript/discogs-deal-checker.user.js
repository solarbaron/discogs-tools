// ==UserScript==
// @name         Discogs Deal Checker
// @namespace    discogs-deal-checker.local
// @version      0.1.0
// @description  Shows on Discogs marketplace pages whether listings are good value, filters and sorts them by have/want/ratio and deal size, and adds RateYourMusic ratings.
// @match        https://www.discogs.com/sell/*
// @match        https://www.discogs.com/seller/*
// @match        https://www.discogs.com/*/sell/*
// @match        https://www.discogs.com/*/seller/*
// @match        https://rateyourmusic.com/release/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @grant        GM_addValueChangeListener
// @connect      api.discogs.com
// @connect      www.discogs.com
// @connect      musicbrainz.org
// @connect      query.wikidata.org
// @connect      rateyourmusic.com
// @connect      api.frankfurter.dev
// @connect      api.frankfurter.app
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ======================================================================
   * Pure helpers (no DOM / GM access). Exported for tests under Node.
   * ==================================================================== */

  // Grading scale. `factor` = rough value relative to VG+, used only to
  // normalise sales of other conditions when there are too few sales in
  // the listing's own condition.
  const CONDITIONS = [
    { code: 'M', name: 'Mint (M)', factor: 1.5 },
    { code: 'NM', name: 'Near Mint (NM or M-)', factor: 1.25 },
    { code: 'VG+', name: 'Very Good Plus (VG+)', factor: 1.0 },
    { code: 'VG', name: 'Very Good (VG)', factor: 0.6 },
    { code: 'G+', name: 'Good Plus (G+)', factor: 0.4 },
    { code: 'G', name: 'Good (G)', factor: 0.28 },
    { code: 'F', name: 'Fair (F)', factor: 0.18 },
    { code: 'P', name: 'Poor (P)', factor: 0.1 },
  ];
  const COND = Object.fromEntries(CONDITIONS.map((c) => [c.code, c]));
  const COND_BY_NAME = Object.fromEntries(CONDITIONS.map((c) => [c.name, c.code]));
  const COND_RE = /\((NM or M-|M|VG\+|VG|G\+|G|F|P)\)/;

  function condCode(text) {
    if (!text) return null;
    const m = COND_RE.exec(text);
    if (!m) return null;
    return m[1] === 'NM or M-' ? 'NM' : m[1];
  }

  // Longest tokens first so "CA$" wins over "$".
  const CURRENCY_TOKENS = [
    ['CA$', 'CAD'], ['C$', 'CAD'], ['A$', 'AUD'], ['AU$', 'AUD'], ['NZ$', 'NZD'], ['MX$', 'MXN'],
    ['R$', 'BRL'], ['US$', 'USD'], ['CHF', 'CHF'], ['SEK', 'SEK'], ['DKK', 'DKK'], ['NOK', 'NOK'],
    ['ZAR', 'ZAR'], ['USD', 'USD'], ['EUR', 'EUR'], ['GBP', 'GBP'], ['CAD', 'CAD'], ['AUD', 'AUD'],
    ['JPY', 'JPY'], ['NZD', 'NZD'], ['MXN', 'MXN'], ['BRL', 'BRL'],
    ['€', 'EUR'], ['£', 'GBP'], ['¥', 'JPY'], ['$', 'USD'],
  ];

  function parseNumber(s) {
    s = String(s).replace(/[\s ']/g, '');
    if (!/\d/.test(s)) return null;
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma >= 0 && lastDot >= 0) {
      const dec = lastComma > lastDot ? ',' : '.';
      const thou = dec === ',' ? '.' : ',';
      s = s.split(thou).join('').replace(dec, '.');
    } else if (lastComma >= 0) {
      // "12,50" -> decimal; "1,234" -> thousands
      s = /,\d{2}$/.test(s) && (s.match(/,/g) || []).length === 1 ? s.replace(',', '.') : s.replace(/,/g, '');
    } else if ((s.match(/\./g) || []).length > 1) {
      s = s.replace(/\./g, '');
    }
    const v = parseFloat(s);
    return Number.isFinite(v) ? v : null;
  }

  // Finds all "money" tokens (currency marker + number) in a text.
  function findMoney(text) {
    const out = [];
    if (!text) return out;
    const re = /((?:CA|C|AU|A|NZ|MX|R|US)?\$|€|£|¥|\b(?:CHF|SEK|DKK|NOK|ZAR|USD|EUR|GBP|CAD|AUD|JPY|NZD|MXN|BRL)\b)?\s?(\d{1,3}(?:[.,  ']\d{3})+(?:[.,]\d{1,2})?(?!\d)|\d+(?:[.,]\d{1,2})?)\s?(€|£|\b(?:CHF|SEK|DKK|NOK|kr|USD|EUR|GBP)\b)?/g;
    let m;
    while ((m = re.exec(text))) {
      // "$33.00 €30.00": the € belongs to the next price, not this one.
      if (m[1] && m[3]) re.lastIndex = m.index + m[0].length - m[3].length;
      const tok = m[1] || m[3];
      if (!tok) continue;
      let cur = null;
      if (tok === 'kr') cur = 'SEK';
      else for (const [t, c] of CURRENCY_TOKENS) if (t === tok) { cur = c; break; }
      const value = parseNumber(m[2]);
      if (cur && value != null) out.push({ value, currency: cur, index: m.index });
    }
    return out;
  }

  function parseMoney(text) {
    const all = findMoney(text);
    return all.length ? all[0] : null;
  }

  function median(arr) {
    const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
    if (!a.length) return null;
    const mid = a.length >> 1;
    return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
  }

  // rates: { EUR: 1, USD: 1.05, ... } (base EUR)
  function convert(value, from, to, rates) {
    if (value == null || !from || !to) return null;
    if (from === to) return value;
    if (!rates || !rates[from] || !rates[to]) return null;
    return (value / rates[from]) * rates[to];
  }

  /**
   * Reference ("what it's worth") price for one copy in condition `cond`,
   * in currency `cur`.
   *   history:     { sales: [{cond, value, currency}], summary: {median: {value, currency}} } | null
   *   suggestions: { 'VG+': {value, currency}, ... } | null
   */
  function computeReference({ cond, history, suggestions, cur, rates, minSameCond = 3 }) {
    const sales = ((history && history.sales) || [])
      .map((s) => ({ cond: s.cond, value: convert(s.value, s.currency, cur, rates) }))
      .filter((s) => s.value != null);
    const nSales = history ? sales.length : null;
    const conf = (n) => (n >= 10 ? 'high' : n >= 5 ? 'medium' : 'low');

    if (cond) {
      const same = sales.filter((s) => s.cond === cond);
      if (same.length >= minSameCond) {
        return { value: median(same.map((s) => s.value)), source: 'sales', n: same.length, nAll: nSales, confidence: conf(same.length) };
      }
      const sug = suggestions && suggestions[cond];
      if (sug) {
        const v = convert(sug.value, sug.currency, cur, rates);
        if (v != null) {
          const c = nSales == null ? 'medium' : nSales >= 10 ? 'high' : nSales >= 3 ? 'medium' : 'low';
          return { value: v, source: 'suggested', n: same.length, nAll: nSales, confidence: c };
        }
      }
      const graded = sales.filter((s) => COND[s.cond]);
      if (graded.length >= 3) {
        const base = median(graded.map((s) => s.value / COND[s.cond].factor));
        return { value: base * COND[cond].factor, source: 'sales (adjusted)', n: same.length, nAll: nSales, confidence: graded.length >= 10 ? 'medium' : 'low' };
      }
    }
    const sm = history && history.summary && history.summary.median;
    if (sm) {
      const v = convert(sm.value, sm.currency, cur, rates);
      if (v != null) return { value: v, source: 'median (all conditions)', n: 0, nAll: nSales, confidence: 'low' };
    }
    return null;
  }

  const DEFAULT_THRESHOLDS = { steal: 0.35, good: 0.15, fair: 0.1, high: 0.3 };

  // deal = (worth - price) / worth ; positive = cheaper than worth.
  function verdictFor(deal, t = DEFAULT_THRESHOLDS) {
    if (deal == null || !Number.isFinite(deal)) return null;
    if (deal >= t.steal) return 'steal';
    if (deal >= t.good) return 'good';
    if (deal >= -t.fair) return 'fair';
    if (deal >= -t.high) return 'high';
    return 'overpriced';
  }

  function stripTags(html) {
    return String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&#0*39;|&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&euro;/g, '€')
      .replace(/&pound;/g, '£')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Discogs /sell/history/{id} page -> { sales, summary }
  function parseHistoryHtml(html, preferCur) {
    const sales = [];
    const rows = String(html).split(/<tr[\s>]/i).slice(1);
    for (const raw of rows) {
      const text = stripTags('<tr ' + raw.split(/<\/tr>/i)[0]);
      const cond = condCode(text);
      if (!cond) continue;
      const money = findMoney(text);
      if (!money.length) continue;
      const pick = money.find((m) => m.currency === preferCur) || money[0];
      sales.push({ cond, value: pick.value, currency: pick.currency });
    }
    const text = stripTags(html);
    const summary = {};
    for (const key of ['Average', 'Median', 'High', 'Low']) {
      const m = new RegExp(key + '\\s*:?\\s*(.{1,30})', 'i').exec(text);
      if (m) {
        const money = parseMoney(m[1]);
        if (money) summary[key.toLowerCase()] = money;
      }
    }
    return { sales, summary };
  }

  // RYM release page -> { rating, count, title } | null
  function parseRymHtml(html) {
    html = String(html);
    let rating = null;
    let count = null;
    let title = null;

    const ld = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = ld.exec(html))) {
      try {
        const j = JSON.parse(m[1]);
        for (const o of Array.isArray(j) ? j : [j]) {
          if (o && o.aggregateRating) {
            rating = parseFloat(o.aggregateRating.ratingValue);
            count = parseInt(String(o.aggregateRating.ratingCount || o.aggregateRating.reviewCount || '').replace(/\D/g, ''), 10);
            title = o.name || title;
          }
        }
      } catch (e) { /* ignore malformed JSON-LD */ }
    }
    if (!Number.isFinite(rating)) {
      m = /itemprop=["']ratingValue["'][^>]*content=["']([\d.]+)/i.exec(html) ||
          /content=["']([\d.]+)["'][^>]*itemprop=["']ratingValue/i.exec(html) ||
          /class=["'][^"']*\bavg_rating\b[^"']*["'][^>]*>\s*([\d.]+)/i.exec(html);
      if (m) rating = parseFloat(m[1]);
    }
    if (!Number.isFinite(count)) {
      m = /itemprop=["']ratingCount["'][^>]*content=["']([\d,]+)/i.exec(html) ||
          /content=["']([\d,]+)["'][^>]*itemprop=["']ratingCount/i.exec(html);
      if (m) count = parseInt(m[1].replace(/\D/g, ''), 10);
    }
    const text = stripTags(html);
    if (!Number.isFinite(rating) || !Number.isFinite(count)) {
      m = /([0-5]\.\d{1,2})\s*(?:\/\s*5(?:\.0+)?)?\s*from\s*([\d,.\s]+?)\s*ratings/i.exec(text);
      if (m) {
        if (!Number.isFinite(rating)) rating = parseFloat(m[1]);
        if (!Number.isFinite(count)) count = parseInt(m[2].replace(/\D/g, ''), 10);
      }
    }
    if (!Number.isFinite(count)) {
      m = /from\s*([\d,]+)\s*ratings/i.exec(text);
      if (m) count = parseInt(m[1].replace(/\D/g, ''), 10);
    }
    if (!title) {
      m = /<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)/i.exec(html);
      if (m) title = stripTags(m[1]);
    }
    if (!Number.isFinite(rating)) return null;
    return { rating, count: Number.isFinite(count) ? count : null, title };
  }

  // Normalised key for a RYM release URL (old links use "_" where RYM now uses "-").
  function rymKey(url) {
    try {
      const u = new URL(url, 'https://rateyourmusic.com');
      if (!/rateyourmusic\.com$/i.test(u.hostname)) return null;
      const p = decodeURIComponent(u.pathname).toLowerCase().replace(/_/g, '-').replace(/\/+$/, '');
      return /^\/release\//.test(p) ? p : null;
    } catch (e) {
      return null;
    }
  }

  function cleanArtist(name) {
    return String(name || '').replace(/\s*\(\d+\)$/, '').replace(/\*$/, '').trim();
  }

  function compact(n) {
    if (n == null) return '?';
    if (n >= 10000) return Math.round(n / 1000) + 'k';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(n);
  }

  const SORTS = {
    original: { label: 'Page order', key: (r) => r.origIndex, dir: 1 },
    worth: { label: 'Worth (high→low)', key: (r) => r.ref && r.ref.value, dir: -1 },
    savings: { label: 'Savings € (most first)', key: (r) => r.savings, dir: -1 },
    deal: { label: 'Deal % (best first)', key: (r) => r.deal, dir: -1 },
    ratio: { label: 'Want/have ratio', key: (r) => r.ratio, dir: -1 },
    want: { label: 'Wants', key: (r) => r.want, dir: -1 },
    have: { label: 'Haves (rarest first)', key: (r) => r.have, dir: 1 },
    rym: { label: 'RYM rating', key: (r) => r.rym && r.rym.rating, dir: -1 },
    rymcount: { label: 'RYM # ratings', key: (r) => r.rym && r.rym.count, dir: -1 },
    price: { label: 'Price (low→high)', key: (r) => r.priceDisp, dir: 1 },
  };

  function sortRows(rows, sortName) {
    const s = SORTS[sortName] || SORTS.original;
    return rows.slice().sort((a, b) => {
      const ka = s.key(a);
      const kb = s.key(b);
      const na = ka == null || Number.isNaN(ka);
      const nb = kb == null || Number.isNaN(kb);
      if (na && nb) return a.origIndex - b.origIndex;
      if (na) return 1;
      if (nb) return -1;
      return (ka - kb) * s.dir || a.origIndex - b.origIndex;
    });
  }

  const num = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v));

  // Filters return true when the row should stay visible. Unknown values pass.
  function passesStats(r, f) {
    if (r.have != null) {
      if (num(f.minHave) != null && r.have < num(f.minHave)) return false;
      if (num(f.maxHave) != null && r.have > num(f.maxHave)) return false;
    }
    if (r.want != null && num(f.minWant) != null && r.want < num(f.minWant)) return false;
    if (r.ratio != null && num(f.minRatio) != null && r.ratio < num(f.minRatio)) return false;
    return true;
  }
  function passesPrice(r, f) {
    if (f.hideUnknownPrice && r.priceDone && r.deal == null) return false;
    if (r.deal != null && num(f.minDeal) != null && r.deal * 100 < num(f.minDeal)) return false;
    if (r.verdict && (f.hideVerdicts || []).includes(r.verdict)) return false;
    return true;
  }
  function passesRym(r, f) {
    const y = r.rym;
    if (y && y.rating != null && num(f.minRym) != null && y.rating < num(f.minRym)) return false;
    if (y && y.count != null && num(f.minRymCount) != null && y.count < num(f.minRymCount)) return false;
    return true;
  }

  const helpers = {
    CONDITIONS, condCode, parseNumber, findMoney, parseMoney, median, convert, computeReference,
    verdictFor, parseHistoryHtml, parseRymHtml, rymKey, cleanArtist, compact, sortRows,
    passesStats, passesPrice, passesRym, COND_BY_NAME,
  };
  if (typeof window === 'undefined') {
    module.exports = helpers;
    return;
  }

  /* ======================================================================
   * Browser part
   * ==================================================================== */

  const DAY = 864e5;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  const DEFAULTS = {
    token: '',
    currency: 'EUR',
    useSalesHistory: true,
    useSuggestions: true,
    rymLookup: true,
    rymAutoFetch: true,
    rymMaxAutoPerPage: 25,
    thresholds: DEFAULT_THRESHOLDS,
    filters: {
      minHave: '', maxHave: '', minWant: '', minRatio: '', minDeal: '',
      minRym: '', minRymCount: '', hideVerdicts: [], hideUnknownPrice: false,
    },
    sort: 'original',
  };

  const store = {
    get(k, d) {
      try {
        const v = GM_getValue(k);
        return v === undefined ? d : v;
      } catch (e) {
        return d;
      }
    },
    set(k, v) { GM_setValue(k, v); },
    del(k) { GM_deleteValue(k); },
    keys() { return GM_listValues(); },
  };

  function settings() {
    const s = store.get('settings', {});
    return {
      ...DEFAULTS,
      ...s,
      thresholds: { ...DEFAULTS.thresholds, ...(s.thresholds || {}) },
      filters: { ...DEFAULTS.filters, ...(s.filters || {}) },
    };
  }
  function saveSettings(patch) {
    store.set('settings', { ...settings(), ...patch });
  }

  function cacheGet(key, maxAgeDays) {
    const e = store.get('c:' + key);
    if (!e || Date.now() - e.t > maxAgeDays * DAY) return undefined;
    return e.v;
  }
  function cachePut(key, v) {
    store.set('c:' + key, { t: Date.now(), v });
  }

  function gmFetch(url, { headers = {}, anonymous = false, timeout = 25000 } = {}) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers,
        anonymous,
        timeout,
        onload: (r) => resolve({ status: r.status, text: r.responseText, finalUrl: r.finalUrl || url, headers: r.responseHeaders || '' }),
        onerror: () => reject(new Error('Network error: ' + url)),
        ontimeout: () => reject(new Error('Timeout: ' + url)),
      });
    });
  }

  // Serialises calls and keeps a minimum gap between them.
  function makeQueue(minGapMs) {
    let last = 0;
    let chain = Promise.resolve();
    return (fn) => {
      const p = chain.then(async () => {
        const wait = last + minGapMs - Date.now();
        if (wait > 0) await sleep(wait);
        try {
          return await fn();
        } finally {
          last = Date.now();
        }
      });
      chain = p.catch(() => {});
      return p;
    };
  }
  const discogsQ = makeQueue(1100); // API allows 60/min with a token
  const siteQ = makeQueue(1500); // www.discogs.com pages
  const mbQ = makeQueue(1100); // MusicBrainz asks for <= 1 req/s
  const wdQ = makeQueue(500);
  const rymQ = makeQueue(4000); // be very gentle with RYM

  const notices = new Set();
  function notice(msg) {
    if (notices.has(msg)) return;
    notices.add(msg);
    ui.renderNotices();
  }

  class NeedToken extends Error {}

  async function discogsApi(path) {
    const s = settings();
    if (!s.token) throw new NeedToken('No Discogs token set');
    return discogsQ(async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const r = await gmFetch('https://api.discogs.com' + path, {
          headers: { Authorization: 'Discogs token=' + s.token, Accept: 'application/json' },
          anonymous: true,
        });
        if (r.status === 429) {
          ui.setStatus('Discogs rate limit reached, waiting 60 s…');
          await sleep(60000);
          continue;
        }
        const rem = /x-discogs-ratelimit-remaining:\s*(\d+)/i.exec(r.headers);
        if (rem && +rem[1] < 3) await sleep(10000);
        let body = null;
        try { body = JSON.parse(r.text); } catch (e) { /* non-JSON */ }
        if (r.status === 401) throw new NeedToken((body && body.message) || 'Discogs rejected the token');
        if (r.status >= 400) {
          const err = new Error((body && body.message) || 'HTTP ' + r.status);
          err.status = r.status;
          throw err;
        }
        return body;
      }
      throw new Error('Discogs rate limit: gave up');
    });
  }

  const memo = new Map();
  function once(key, fn) {
    if (!memo.has(key)) memo.set(key, fn());
    return memo.get(key);
  }

  function getFx() {
    return once('fx', async () => {
      const c = cacheGet('fx', 0.5);
      if (c) return c;
      for (const url of ['https://api.frankfurter.dev/v1/latest?base=EUR', 'https://api.frankfurter.app/latest?base=EUR']) {
        try {
          const r = await gmFetch(url, { anonymous: true });
          const j = JSON.parse(r.text);
          if (j && j.rates) {
            const rates = { ...j.rates, EUR: 1 };
            cachePut('fx', rates);
            return rates;
          }
        } catch (e) { /* try next */ }
      }
      const stale = store.get('c:fx');
      if (stale) return stale.v;
      notice('Could not load currency rates; prices in other currencies are not compared.');
      return null;
    });
  }

  function getRelease(id) {
    return once('rel:' + id, async () => {
      const c = cacheGet('rel:' + id, 7);
      if (c) return c;
      const j = await discogsApi('/releases/' + id);
      const v = {
        id: j.id,
        masterId: j.master_id || null,
        artist: cleanArtist((j.artists || []).map((a) => a.anv || a.name).join(' & ') || j.artists_sort),
        title: j.title,
        year: j.year,
        have: j.community ? j.community.have : null,
        want: j.community ? j.community.want : null,
        rating: j.community && j.community.rating ? j.community.rating.average : null,
        numForSale: j.num_for_sale,
      };
      cachePut('rel:' + id, v);
      return v;
    });
  }

  let suggestionsOff = false;
  function getSuggestions(id) {
    return once('ps:' + id, async () => {
      if (suggestionsOff) return null;
      const c = cacheGet('ps:' + id, 3);
      if (c) return c;
      let j;
      try {
        j = await discogsApi('/marketplace/price_suggestions/' + id);
      } catch (e) {
        if (e instanceof NeedToken) throw e;
        if (e.status && e.status !== 404 && e.status < 500) {
          suggestionsOff = true;
          notice('Discogs price suggestions unavailable (' + e.message + '). Filling in your Discogs seller settings usually enables them. Falling back to sales history.');
        }
        return null;
      }
      const v = {};
      for (const [name, p] of Object.entries(j || {})) {
        const code = COND_BY_NAME[name] || condCode(name);
        if (code && p && p.value != null) v[code] = { value: p.value, currency: p.currency };
      }
      cachePut('ps:' + id, v);
      return v;
    });
  }

  let historyOff = false;
  function getHistory(id) {
    return once('hist:' + id, async () => {
      if (historyOff) return null;
      const c = cacheGet('hist:' + id, 3);
      if (c) return c;
      const r = await siteQ(() => gmFetch(location.origin + '/sell/history/' + id));
      if (/\/login/.test(r.finalUrl) || /name=["']password["']/.test(r.text)) {
        historyOff = true;
        notice('Sales history needs you to be logged in to Discogs. Log in, then Re-scan.');
        return null;
      }
      if (r.status !== 200) {
        if (r.status === 403 || r.status === 429) {
          historyOff = true;
          notice('Discogs blocked sales-history requests (HTTP ' + r.status + '). Using price suggestions only.');
        }
        return null;
      }
      const v = parseHistoryHtml(r.text, settings().currency);
      cachePut('hist:' + id, v);
      return v;
    });
  }

  /* ---------------------------- RYM ---------------------------------- */

  function rymLinkKey(rel) {
    return rel.masterId ? 'm' + rel.masterId : 'r' + rel.id;
  }
  function rymSearchUrl(rel) {
    return 'https://rateyourmusic.com/search?searchtype=l&searchterm=' + encodeURIComponent(rel.artist + ' ' + rel.title);
  }
  function getRymData(url) {
    const k = rymKey(url);
    return k ? store.get('rymdata:' + k) : undefined;
  }
  function putRymData(url, d) {
    const k = rymKey(url);
    if (!k) return;
    store.set('rymdata:' + k, { ...d, url, t: Date.now() });
    store.set('rym:lastCapture', Date.now());
  }

  async function mbJson(path) {
    return mbQ(async () => {
      const r = await gmFetch('https://musicbrainz.org/ws/2/' + path + (path.includes('?') ? '&' : '?') + 'fmt=json', {
        anonymous: true,
        headers: { Accept: 'application/json' },
      });
      if (r.status === 404) return null;
      if (r.status === 503) {
        await sleep(3000);
        throw new Error('MusicBrainz busy');
      }
      if (r.status !== 200) throw new Error('MusicBrainz HTTP ' + r.status);
      return JSON.parse(r.text);
    });
  }

  async function rymFromMusicBrainz(rel) {
    let rgId = null;
    if (rel.masterId) {
      const j = await mbJson('url?resource=' + encodeURIComponent('https://www.discogs.com/master/' + rel.masterId) + '&inc=release-group-rels');
      const rg = j && (j.relations || []).find((x) => x['release_group']);
      rgId = rg && rg['release_group'].id;
    }
    if (!rgId) {
      const j = await mbJson('url?resource=' + encodeURIComponent('https://www.discogs.com/release/' + rel.id) + '&inc=release-rels');
      const rr = j && (j.relations || []).find((x) => x.release);
      if (rr) {
        const rj = await mbJson('release/' + rr.release.id + '?inc=release-groups');
        rgId = rj && rj['release-group'] && rj['release-group'].id;
      }
    }
    if (!rgId) return null;
    const g = await mbJson('release-group/' + rgId + '?inc=url-rels');
    const link = g && (g.relations || []).map((x) => x.url && x.url.resource).find((u) => u && /rateyourmusic\.com\/release\//.test(u));
    return link || null;
  }

  async function rymFromWikidata(rel) {
    if (!rel.masterId) return null;
    const q = 'SELECT ?rym WHERE { ?i wdt:P1954 "' + String(rel.masterId).replace(/\D/g, '') + '" ; wdt:P8392 ?rym . } LIMIT 1';
    return wdQ(async () => {
      const r = await gmFetch('https://query.wikidata.org/sparql?query=' + encodeURIComponent(q), {
        anonymous: true,
        headers: { Accept: 'application/sparql-results+json' },
      });
      if (r.status !== 200) return null;
      const b = JSON.parse(r.text).results.bindings[0];
      return b ? 'https://rateyourmusic.com/release/' + b.rym.value + '/' : null;
    });
  }

  function resolveRymUrl(rel) {
    const key = rymLinkKey(rel);
    return once('rymlink:' + key, async () => {
      const manual = store.get('rymlink:' + key);
      if (manual !== undefined) return manual || null; // '' = user said "no RYM page"
      const cached = cacheGet('rymauto:' + key, 30);
      if (cached !== undefined) return cached;
      let url = null;
      try { url = await rymFromMusicBrainz(rel); } catch (e) { /* fall through */ }
      if (!url) {
        try { url = await rymFromWikidata(rel); } catch (e) { /* none */ }
      }
      cachePut('rymauto:' + key, url);
      return url;
    });
  }

  let rymBlocked = false;
  let rymAutoCount = 0;
  async function fetchRym(url) {
    return rymQ(async () => {
      if (rymBlocked) return null;
      const r = await gmFetch(url);
      if (r.status !== 200 || /<title>\s*Just a moment/i.test(r.text)) {
        rymBlocked = true;
        notice('RateYourMusic blocked automatic lookups (Cloudflare). Open rateyourmusic.com in a tab once, then Re-scan. Opening any RYM album page also saves its rating for this script.');
        return null;
      }
      const d = parseRymHtml(r.text);
      if (d) {
        putRymData(r.finalUrl || url, d);
        if (rymKey(r.finalUrl) !== rymKey(url)) putRymData(url, d);
      }
      return d;
    });
  }

  /* ---------------------------- rows --------------------------------- */

  function distinctItemIds(el) {
    const ids = new Set();
    for (const a of el.querySelectorAll('a[href*="/sell/item/"]')) {
      const m = /\/sell\/item\/(\d+)/.exec(a.getAttribute('href'));
      if (m) ids.add(m[1]);
    }
    return ids.size;
  }

  function climbToRow(a) {
    let el = a;
    while (el.parentElement && el.parentElement !== document.body && distinctItemIds(el.parentElement) <= 1) el = el.parentElement;
    return el;
  }

  function scanRows() {
    const found = [];
    const seen = new Set();
    for (const a of document.querySelectorAll('a[href*="/sell/item/"]')) {
      if (a.closest('.ddc-ui')) continue;
      const row = a.closest('tr') || climbToRow(a);
      if (!row || seen.has(row)) continue;
      const listing = /\/sell\/item\/(\d+)/.exec(a.getAttribute('href'));
      let rid = row.getAttribute('data-release-id');
      if (!rid) {
        const relA = [...row.querySelectorAll('a[href*="/release/"]')].map((x) => /\/release\/(\d+)/.exec(x.getAttribute('href'))).find(Boolean);
        rid = relA && relA[1];
      }
      if (!rid || !listing) continue;
      seen.add(row);
      found.push(parseRow(row, a, listing[1], rid));
    }
    return found;
  }

  function parseRow(el, itemLink, listingId, releaseId) {
    const text = el.textContent.replace(/\s+/g, ' ');
    let price = null;
    const pv = el.querySelector('[data-pricevalue]');
    if (pv) price = { value: parseFloat(pv.getAttribute('data-pricevalue')), currency: pv.getAttribute('data-currency') };
    if (!price || !Number.isFinite(price.value) || !price.currency) {
      const pe = el.querySelector('.price, [class*="price"]');
      price = parseMoney(pe ? pe.textContent : text);
    }
    let shipping = null;
    const se = el.querySelector('.item_shipping, [class*="shipping"]');
    if (se) {
      const t = se.textContent;
      shipping = parseMoney(t);
      if (!shipping && price) {
        const n = /(\d[\d.,]*)/.exec(t);
        if (n) shipping = { value: parseNumber(n[1]), currency: price.currency };
      }
    }
    const ce = el.querySelector('.item_condition, [class*="condition"]');
    const cond = condCode(ce ? ce.textContent : text) || condCode(text);
    // Some layouts print "123 have / 45 want" in the row; use it when present.
    const hm = /(\d[\d,]*)\s+have\b/i.exec(text);
    const wm = /(\d[\d,]*)\s+want\b/i.exec(text);
    const cell = itemLink.closest('td') || el;
    return {
      el, cell, listingId, releaseId, price, shipping, cond,
      have: hm ? parseInt(hm[1].replace(/\D/g, ''), 10) : null,
      want: wm ? parseInt(wm[1].replace(/\D/g, ''), 10) : null,
      ratio: null, priceDisp: null, ref: null, deal: null, savings: null, verdict: null,
      rym: null, rel: null, statsDone: false, priceDone: false, rymDone: false, error: null,
    };
  }

  function setStats(r, have, want) {
    r.have = have;
    r.want = want;
    r.ratio = have != null && want != null ? want / Math.max(have, 1) : null;
    r.statsDone = true;
  }

  // On a seller's shop page, the inventory API returns have/want for 100
  // listings per call, so prefetch it instead of one call per release.
  async function prefetchSellerInventory(rows) {
    const m = /\/seller\/([^/]+)/.exec(location.pathname);
    if (!m) return;
    const user = decodeURIComponent(m[1]);
    const params = new URLSearchParams(location.search);
    const [sortField, sortDir] = (params.get('sort') || 'listed,desc').split(',');
    const okSort = ['listed', 'price', 'item', 'artist', 'label', 'catno', 'audio'];
    const want = new Map(rows.filter((r) => !r.statsDone).map((r) => [r.listingId, r]));
    if (!want.size) return;
    const perPage = 100;
    const pageNo = parseInt(params.get('page') || '1', 10);
    const pageLimit = parseInt(params.get('limit') || '25', 10);
    const startPage = Math.max(1, Math.floor(((pageNo - 1) * pageLimit) / perPage) + 1);
    const maxPages = Math.ceil(want.size / perPage) + 2;
    for (let p = startPage; p < startPage + maxPages && want.size; p++) {
      ui.setStatus('Loading ' + user + "'s inventory page " + p + '…');
      let j;
      try {
        j = await discogsApi('/users/' + encodeURIComponent(user) + '/inventory?per_page=' + perPage + '&page=' + p +
          '&sort=' + (okSort.includes(sortField) ? sortField : 'listed') + '&sort_order=' + (sortDir === 'asc' ? 'asc' : 'desc'));
      } catch (e) {
        if (e instanceof NeedToken) throw e;
        return;
      }
      for (const l of j.listings || []) {
        const r = want.get(String(l.id));
        const c = l.release && l.release.stats && l.release.stats.community;
        if (r && c) {
          setStats(r, c.in_collection, c.in_wantlist);
          want.delete(String(l.id));
          render(r);
        }
      }
      if (!j.pagination || p >= j.pagination.pages) break;
    }
  }

  async function loadStats(r) {
    if (r.have != null && r.want != null) return setStats(r, r.have, r.want);
    r.rel = await getRelease(r.releaseId);
    setStats(r, r.rel.have, r.rel.want);
  }

  async function loadPrice(r) {
    const s = settings();
    const rates = await getFx();
    r.priceDisp = r.price ? convert(r.price.value, r.price.currency, s.currency, rates) : null;
    r.shipDisp = r.shipping ? convert(r.shipping.value, r.shipping.currency, s.currency, rates) : null;
    const [suggestions, history] = await Promise.all([
      s.useSuggestions ? getSuggestions(r.releaseId) : null,
      s.useSalesHistory ? getHistory(r.releaseId).catch(() => null) : null,
    ]);
    r.ref = computeReference({ cond: r.cond, history, suggestions, cur: s.currency, rates });
    if (r.ref && r.priceDisp != null && r.ref.value > 0) {
      r.savings = r.ref.value - r.priceDisp;
      r.deal = r.savings / r.ref.value;
      r.verdict = verdictFor(r.deal, s.thresholds);
    }
    r.priceDone = true;
  }

  async function loadRym(r) {
    const s = settings();
    r.rel = r.rel || (await getRelease(r.releaseId));
    const url = await resolveRymUrl(r.rel);
    r.rym = { url, search: rymSearchUrl(r.rel), rating: null, count: null };
    if (url) {
      let d = getRymData(url);
      if (!d && s.rymAutoFetch && !rymBlocked && rymAutoCount < s.rymMaxAutoPerPage) {
        rymAutoCount++;
        d = await fetchRym(url).catch(() => null);
      }
      if (d) Object.assign(r.rym, { rating: d.rating, count: d.count });
    }
    r.rymDone = true;
  }

  function refreshRymFromStore() {
    for (const r of state.rows) {
      if (r.rym && r.rym.url && r.rym.rating == null) {
        const d = getRymData(r.rym.url);
        if (d) {
          Object.assign(r.rym, { rating: d.rating, count: d.count });
          render(r);
        }
      }
      if (r.rel && r.rymDone) {
        const manual = store.get('rymlink:' + rymLinkKey(r.rel));
        if (manual && (!r.rym || rymKey(manual) !== rymKey(r.rym.url))) {
          memo.delete('rymlink:' + rymLinkKey(r.rel));
          r.rymDone = false;
        }
      }
    }
    applyView();
    pump();
  }

  /* --------------------------- rendering ------------------------------ */

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
    return el;
  }

  function money(v) {
    if (v == null) return '?';
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: settings().currency, maximumFractionDigits: v >= 100 ? 0 : 2 }).format(v);
    } catch (e) {
      return v.toFixed(2) + ' ' + settings().currency;
    }
  }

  const VERDICT_LABEL = { steal: 'steal', good: 'good deal', fair: 'fair', high: 'pricey', overpriced: 'overpriced' };

  function render(r) {
    if (!r.badge) {
      r.badge = h('div', { class: 'ddc-ui ddc-badge' });
      r.cell.append(r.badge);
    }
    const b = r.badge;
    b.textContent = '';
    r.el.classList.remove(...Object.keys(VERDICT_LABEL).map((v) => 'ddc-v-' + v));
    if (r.verdict) r.el.classList.add('ddc-v-' + r.verdict);

    // price
    if (r.priceDone) {
      if (r.ref) {
        const pct = Math.round(r.deal * 100);
        const sign = pct > 0 ? '−' : '+';
        const tip = 'Worth ≈ ' + money(r.ref.value) + ' for ' + (r.cond || '?') + ' · source: ' + r.ref.source +
          (r.ref.nAll != null ? ' · ' + r.ref.nAll + ' recorded sales (' + r.ref.n + ' in this condition)' : '') +
          ' · confidence: ' + r.ref.confidence +
          (r.priceDisp != null ? ' · listing ' + money(r.priceDisp) : '') +
          (r.shipDisp != null ? ' + ' + money(r.shipDisp) + ' shipping' : '');
        b.append(h('span', { class: 'ddc-chip ddc-price ddc-c-' + (r.verdict || 'none'), title: tip },
          r.deal != null ? sign + Math.abs(pct) + '% · ' + VERDICT_LABEL[r.verdict] + ' · ' : '',
          'worth ~' + money(r.ref.value),
          h('span', { class: 'ddc-conf ddc-conf-' + r.ref.confidence }, r.ref.confidence === 'high' ? '●●●' : r.ref.confidence === 'medium' ? '●●○' : '●○○')));
      } else {
        b.append(h('span', { class: 'ddc-chip ddc-muted', title: 'No sales history or price suggestion for this release/condition' }, 'no price data'));
      }
    } else if (r.statsDone && !r.error) {
      b.append(h('span', { class: 'ddc-chip ddc-muted' }, 'pricing…'));
    }

    // have/want
    if (r.statsDone) {
      b.append(h('span', { class: 'ddc-chip', title: r.have + ' have · ' + r.want + ' want · want/have ratio ' + (r.ratio != null ? r.ratio.toFixed(2) : '?') },
        compact(r.have) + ' have · ' + compact(r.want) + ' want · ', h('b', null, r.ratio != null ? r.ratio.toFixed(2) + '×' : '?')));
    } else if (!r.error) {
      b.append(h('span', { class: 'ddc-chip ddc-muted' }, 'loading…'));
    }

    // RYM
    if (r.rym) {
      const y = r.rym;
      const editBtn = h('a', { href: '#', class: 'ddc-edit', title: 'Set / change the RYM page for this album', onclick: (e) => { e.preventDefault(); editRymLink(r); } }, '✎');
      if (y.rating != null) {
        b.append(h('span', { class: 'ddc-chip ddc-rym' },
          h('a', { href: y.url, target: '_blank', rel: 'noopener', title: 'RateYourMusic' }, 'RYM ' + y.rating.toFixed(2) + (y.count != null ? ' (' + y.count.toLocaleString() + ')' : '')), ' ', editBtn));
      } else if (y.url) {
        b.append(h('span', { class: 'ddc-chip ddc-rym ddc-muted' },
          h('a', { href: y.url, target: '_blank', rel: 'noopener', title: 'Open once to load the rating', onclick: () => setPending(r) }, 'RYM ↗ (open to load)'), ' ', editBtn));
      } else {
        b.append(h('span', { class: 'ddc-chip ddc-rym ddc-muted' },
          h('a', { href: y.search, target: '_blank', rel: 'noopener', title: 'Search RYM; on the album page you can link it to this release', onclick: () => setPending(r) }, 'RYM: find ↗'), ' ', editBtn));
      }
    }
    if (r.error) b.append(h('span', { class: 'ddc-chip ddc-err', title: r.error }, '⚠ ' + r.error.slice(0, 60)));
  }

  function setPending(r) {
    if (!r.rel) return;
    store.set('rym:pending', { key: rymLinkKey(r.rel), artist: r.rel.artist, title: r.rel.title, t: Date.now() });
  }

  function editRymLink(r) {
    if (!r.rel) return;
    const key = rymLinkKey(r.rel);
    const cur = (r.rym && r.rym.url) || '';
    const v = prompt('RateYourMusic album URL for "' + r.rel.artist + ' – ' + r.rel.title + '"\n(empty = automatic match, "none" = no RYM page)', cur);
    if (v === null) return;
    const t = v.trim();
    if (t === '') store.del('rymlink:' + key);
    else if (t.toLowerCase() === 'none') store.set('rymlink:' + key, '');
    else if (rymKey(t)) store.set('rymlink:' + key, t);
    else return alert('That does not look like a rateyourmusic.com/release/… URL.');
    memo.delete('rymlink:' + key);
    for (const x of state.rows) if (x.rel && rymLinkKey(x.rel) === key) x.rymDone = false;
    pump();
  }

  /* ------------------------- view: filter/sort ------------------------ */

  const state = { rows: [], running: false, rerun: false, lastSort: 0 };

  function visible(r, f) {
    return passesStats(r, f) && passesPrice(r, f) && passesRym(r, f);
  }

  function applyView(forceSort) {
    const s = settings();
    let shown = 0;
    for (const r of state.rows) {
      const v = visible(r, s.filters);
      r.el.classList.toggle('ddc-hidden', !v);
      if (v) shown++;
    }
    if (forceSort || Date.now() - state.lastSort > 3000) {
      state.lastSort = Date.now();
      reorder(s.sort);
    }
    ui.setCount(shown, state.rows.length);
  }

  function reorder(sortName) {
    const groups = new Map();
    for (const r of state.rows) {
      const p = r.el.parentElement;
      if (!p) continue;
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(r);
    }
    for (const [, rows] of groups) {
      const sorted = sortRows(rows, sortName);
      const inDom = rows.slice().sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      const slots = inDom.map((r) => {
        const c = document.createComment('ddc');
        r.el.before(c);
        return c;
      });
      sorted.forEach((r, i) => slots[i].replaceWith(r.el));
    }
  }

  async function pump() {
    if (state.running) {
      state.rerun = true;
      return;
    }
    state.running = true;
    try {
      do {
        state.rerun = false;
        const f = () => settings().filters;
        const step = async (label, pred, fn) => {
          const todo = state.rows.filter(pred);
          let i = 0;
          for (const r of todo) {
            if (!pred(r)) continue;
            ui.setStatus(label + ' ' + ++i + '/' + todo.length);
            try {
              await fn(r);
            } catch (e) {
              if (e instanceof NeedToken) throw e;
              r.error = e.message || String(e);
              if (label.startsWith('Have')) r.statsDone = true;
              if (label.startsWith('Pric')) r.priceDone = true;
              if (label.startsWith('RYM')) r.rymDone = true;
            }
            render(r);
            applyView();
          }
        };
        await prefetchSellerInventory(state.rows);
        await step('Have/want', (r) => !r.statsDone, loadStats);
        applyView(true);
        await step('Pricing', (r) => r.statsDone && !r.priceDone && passesStats(r, f()), loadPrice);
        applyView(true);
        if (settings().rymLookup) {
          await step('RYM', (r) => r.statsDone && r.priceDone && !r.rymDone && passesStats(r, f()) && passesPrice(r, f()), loadRym);
          applyView(true);
        }
      } while (state.rerun);
      ui.setStatus('Done');
    } catch (e) {
      if (e instanceof NeedToken) {
        ui.setStatus('Needs a Discogs token');
        notice('Set your Discogs personal access token in ⚙ Settings (discogs.com/settings/developers → Generate new token). ' + e.message);
        ui.openSettings();
      } else {
        ui.setStatus('Error: ' + e.message);
      }
    } finally {
      state.running = false;
    }
  }

  /* ------------------------------ UI ---------------------------------- */

  const CSS = `
  .ddc-hidden { display: none !important; }
  .ddc-badge { margin: 6px 0 2px; display: flex; flex-wrap: wrap; gap: 4px; font: 12px/1.3 system-ui, sans-serif; }
  .ddc-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 10px; background: #eef0f3; color: #1d2330; border: 1px solid #d5d9e0; white-space: nowrap; }
  .ddc-chip a { color: inherit; text-decoration: underline; }
  .ddc-muted { color: #6a7280; }
  .ddc-err { background: #fff1f0; color: #a8071a; border-color: #ffa39e; }
  .ddc-c-steal { background: #0f7b3e; color: #fff; border-color: #0f7b3e; }
  .ddc-c-good { background: #d8f5e3; color: #0b5d2f; border-color: #8fd8ab; }
  .ddc-c-fair { background: #eef0f3; }
  .ddc-c-high { background: #fff4d6; color: #7a5200; border-color: #f0cf7a; }
  .ddc-c-overpriced { background: #fde2e1; color: #9b1c1c; border-color: #f4a4a2; }
  .ddc-conf { font-size: 9px; letter-spacing: -1px; opacity: .8; }
  .ddc-rym { background: #f3ecff; color: #3d1d7a; border-color: #d3c1f5; }
  .ddc-edit { text-decoration: none !important; opacity: .6; }
  tr.ddc-v-steal > td:first-child, .ddc-v-steal { box-shadow: inset 4px 0 0 #0f7b3e; }
  tr.ddc-v-good > td:first-child, .ddc-v-good { box-shadow: inset 4px 0 0 #3fbf74; }
  tr.ddc-v-overpriced > td:first-child, .ddc-v-overpriced { box-shadow: inset 4px 0 0 #e5484d; }
  .ddc-bar { position: sticky; top: 0; z-index: 9999; margin: 8px 0; padding: 8px 10px; background: #fafbfc; border: 1px solid #d5d9e0; border-radius: 8px; font: 12px/1.4 system-ui, sans-serif; color: #1d2330; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; box-shadow: 0 2px 6px rgba(0,0,0,.06); }
  .ddc-bar label { display: inline-flex; align-items: center; gap: 4px; }
  .ddc-bar input[type=number] { width: 64px; padding: 2px 4px; }
  .ddc-bar select, .ddc-bar input, .ddc-bar button, .ddc-modal input, .ddc-modal select, .ddc-modal button { font: inherit; color: #1d2330; background: #fff; border: 1px solid #c3c8d0; border-radius: 4px; }
  .ddc-bar button, .ddc-modal button { padding: 3px 8px; cursor: pointer; }
  .ddc-title { font-weight: 700; }
  .ddc-status { color: #6a7280; margin-left: auto; }
  .ddc-notices { flex-basis: 100%; color: #7a5200; }
  .ddc-notices div { margin-top: 2px; }
  .ddc-vchk { display: inline-flex; gap: 6px; }
  .ddc-modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,.35); z-index: 100000; display: flex; align-items: center; justify-content: center; }
  .ddc-modal { background: #fff; color: #1d2330; width: min(560px, 94vw); max-height: 90vh; overflow: auto; border-radius: 10px; padding: 16px 18px; font: 13px/1.5 system-ui, sans-serif; }
  .ddc-modal h3 { margin: 0 0 10px; font-size: 16px; }
  .ddc-modal h4 { margin: 14px 0 6px; font-size: 13px; }
  .ddc-modal .row { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
  .ddc-modal .row > span:first-child { width: 190px; flex: none; }
  .ddc-modal input[type=text], .ddc-modal input[type=password] { flex: 1; padding: 3px 6px; }
  .ddc-modal input[type=number] { width: 70px; padding: 3px 6px; }
  .ddc-modal .hint { color: #6a7280; font-size: 12px; }
  .ddc-rymbanner { position: fixed; bottom: 16px; right: 16px; z-index: 100000; background: #fff; color: #1d2330; border: 1px solid #c3c8d0; border-radius: 8px; padding: 10px 12px; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.18); max-width: 360px; }
  .ddc-rymbanner button { margin: 6px 6px 0 0; padding: 3px 8px; cursor: pointer; }
  `;

  const ui = {
    bar: null,
    status: null,
    count: null,
    noticesEl: null,
    setStatus(t) { if (this.status) this.status.textContent = t; },
    setCount(shown, total) { if (this.count) this.count.textContent = 'Showing ' + shown + ' / ' + total; },
    renderNotices() {
      if (!this.noticesEl) return;
      this.noticesEl.textContent = '';
      for (const n of notices) this.noticesEl.append(h('div', null, '⚠ ' + n));
    },
    build(anchor) {
      const s = settings();
      const f = s.filters;
      const numInput = (key, title, step) => h('input', {
        type: 'number', step: step || '1', value: f[key], title, placeholder: '–',
        onchange: (e) => { updateFilter(key, e.target.value); },
      });
      const sortSel = h('select', { onchange: (e) => { saveSettings({ sort: e.target.value }); applyView(true); } },
        Object.entries(SORTS).map(([k, v]) => h('option', { value: k, selected: k === s.sort }, v.label)));
      const vchk = h('span', { class: 'ddc-vchk', title: 'Hide listings with these verdicts' }, 'hide:',
        ['overpriced', 'high'].map((v) => h('label', null, h('input', {
          type: 'checkbox', checked: f.hideVerdicts.includes(v),
          onchange: (e) => {
            const cur = new Set(settings().filters.hideVerdicts);
            e.target.checked ? cur.add(v) : cur.delete(v);
            updateFilter('hideVerdicts', [...cur]);
          },
        }), VERDICT_LABEL[v])),
        h('label', null, h('input', { type: 'checkbox', checked: f.hideUnknownPrice, onchange: (e) => updateFilter('hideUnknownPrice', e.target.checked) }), 'no data'));
      this.status = h('span', { class: 'ddc-status' }, 'Starting…');
      this.count = h('span', null, '');
      this.noticesEl = h('div', { class: 'ddc-notices' });
      this.bar = h('div', { class: 'ddc-ui ddc-bar' },
        h('span', { class: 'ddc-title' }, 'Deal Checker'),
        h('label', null, 'sort', sortSel),
        h('label', { title: 'Minimum number of users who have it' }, 'have ≥', numInput('minHave', 'min have')),
        h('label', { title: 'Maximum number of users who have it' }, 'have ≤', numInput('maxHave', 'max have')),
        h('label', null, 'want ≥', numInput('minWant', 'min want')),
        h('label', { title: 'want ÷ have' }, 'ratio ≥', numInput('minRatio', 'min want/have ratio', '0.1')),
        h('label', { title: 'Minimum % below estimated worth (negative allows pricier)' }, 'deal % ≥', numInput('minDeal', 'min deal %')),
        vchk,
        h('label', null, 'RYM ≥', numInput('minRym', 'min RYM rating', '0.05')),
        h('label', null, '# ratings ≥', numInput('minRymCount', 'min RYM ratings')),
        this.count,
        h('button', { onclick: () => rescan(true) }, '↻ Re-scan'),
        h('button', { onclick: () => this.openSettings() }, '⚙ Settings'),
        this.status,
        this.noticesEl);
      anchor.before(this.bar);
      this.renderNotices();
    },
    openSettings() {
      if (document.querySelector('.ddc-modal-bg')) return;
      const s = settings();
      const inp = {};
      const row = (label, el, hint) => h('div', null, h('div', { class: 'row' }, h('span', null, label), el), hint ? h('div', { class: 'hint' }, hint) : null);
      inp.token = h('input', { type: 'password', value: s.token, autocomplete: 'off' });
      inp.currency = h('input', { type: 'text', value: s.currency, maxlength: '3', style: 'flex:none;width:60px' });
      inp.useSalesHistory = h('input', { type: 'checkbox', checked: s.useSalesHistory });
      inp.useSuggestions = h('input', { type: 'checkbox', checked: s.useSuggestions });
      inp.rymLookup = h('input', { type: 'checkbox', checked: s.rymLookup });
      inp.rymAutoFetch = h('input', { type: 'checkbox', checked: s.rymAutoFetch });
      inp.rymMax = h('input', { type: 'number', value: s.rymMaxAutoPerPage, min: '0' });
      const th = {};
      for (const k of ['steal', 'good', 'fair', 'high']) th[k] = h('input', { type: 'number', value: Math.round(s.thresholds[k] * 100), step: '1' });
      const fileIn = h('input', { type: 'file', accept: 'application/json', style: 'display:none', onchange: (e) => importRym(e.target.files[0]) });
      const close = () => bg.remove();
      const save = () => {
        saveSettings({
          token: inp.token.value.trim(),
          currency: (inp.currency.value.trim() || 'EUR').toUpperCase(),
          useSalesHistory: inp.useSalesHistory.checked,
          useSuggestions: inp.useSuggestions.checked,
          rymLookup: inp.rymLookup.checked,
          rymAutoFetch: inp.rymAutoFetch.checked,
          rymMaxAutoPerPage: parseInt(inp.rymMax.value, 10) || 0,
          thresholds: Object.fromEntries(Object.entries(th).map(([k, el]) => [k, (parseFloat(el.value) || 0) / 100])),
        });
        close();
        rescan(true);
      };
      const bg = h('div', { class: 'ddc-ui ddc-modal-bg', onclick: (e) => { if (e.target === bg) close(); } },
        h('div', { class: 'ddc-modal' },
          h('h3', null, 'Discogs Deal Checker – settings'),
          row('Discogs personal access token', inp.token, h('span', null, 'Create one at ', h('a', { href: 'https://www.discogs.com/settings/developers', target: '_blank' }, 'discogs.com/settings/developers'), '. It is stored in your userscript manager and only sent to api.discogs.com.')),
          row('Display currency', inp.currency, 'Three-letter code, e.g. EUR, USD, GBP.'),
          h('h4', null, 'Price sources'),
          row('Use sales history', inp.useSalesHistory, 'Reads /sell/history/… pages (needs you to be logged in). Best signal: median of recent sales in the same condition.'),
          row('Use Discogs price suggestions', inp.useSuggestions, 'API, per condition. Requires your Discogs seller settings to be filled in.'),
          h('h4', null, 'Verdict thresholds (% vs worth)'),
          row('Steal if ≥ % below', th.steal),
          row('Good if ≥ % below', th.good),
          row('Fair down to % above', th.fair),
          row('Pricey up to % above', th.high, 'Anything more expensive is "overpriced".'),
          h('h4', null, 'RateYourMusic'),
          row('Look up RYM pages', inp.rymLookup, 'Matches via MusicBrainz and Wikidata, or links you set by hand.'),
          row('Auto-fetch ratings', inp.rymAutoFetch, 'Loads RYM album pages in the background (slowly). If Cloudflare blocks it, open RYM pages yourself; ratings are saved when you do.'),
          row('Max auto-fetches per page', inp.rymMax),
          h('div', { class: 'row' },
            h('button', { onclick: exportRym }, 'Export RYM data (for the CLI)'),
            h('button', { onclick: () => fileIn.click() }, 'Import RYM data'), fileIn),
          h('h4', null, 'Cache'),
          h('div', { class: 'row' },
            h('button', { onclick: () => { clearCache('c:'); alert('Price/stats cache cleared.'); } }, 'Clear price & stats cache'),
            h('button', { onclick: () => { if (confirm('Delete all saved RYM ratings and links?')) { clearCache('rym'); alert('RYM data cleared.'); } } }, 'Clear RYM data')),
          h('div', { class: 'row', style: 'justify-content:flex-end;margin-top:14px' },
            h('button', { onclick: close }, 'Cancel'),
            h('button', { onclick: save, style: 'font-weight:600' }, 'Save'))));
      document.body.append(bg);
    },
  };

  function updateFilter(key, value) {
    const s = settings();
    saveSettings({ filters: { ...s.filters, [key]: value } });
    applyView(true);
    pump(); // newly visible rows may need pricing / RYM
  }

  function clearCache(prefix) {
    for (const k of store.keys()) if (k.startsWith(prefix)) store.del(k);
    memo.clear();
  }

  function exportRym() {
    const out = { format: 'discogs-deal-checker-rym', version: 1, exported: new Date().toISOString(), links: {}, data: {} };
    for (const k of store.keys()) {
      if (k.startsWith('rymlink:')) out.links[k.slice(8)] = store.get(k);
      else if (k.startsWith('c:rymauto:')) {
        const e = store.get(k);
        const key = k.slice(10);
        if (e && e.v && !(key in out.links)) out.links[key] = e.v;
      } else if (k.startsWith('rymdata:')) out.data[k.slice(8)] = store.get(k);
    }
    const blob = new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' });
    const a = h('a', { href: URL.createObjectURL(blob), download: 'rym-export.json' });
    document.body.append(a);
    a.click();
    a.remove();
  }

  function importRym(file) {
    if (!file) return;
    file.text().then((t) => {
      const j = JSON.parse(t);
      if (j.format !== 'discogs-deal-checker-rym') throw new Error('Not a Deal Checker RYM export');
      let n = 0;
      for (const [k, v] of Object.entries(j.links || {})) { if (store.get('rymlink:' + k) === undefined) { store.set('rymlink:' + k, v); n++; } }
      for (const [k, v] of Object.entries(j.data || {})) { store.set('rymdata:' + k, v); n++; }
      alert('Imported ' + n + ' entries.');
    }).catch((e) => alert('Import failed: ' + e.message));
  }

  function rescan(clearMemo) {
    if (clearMemo) {
      memo.clear();
      notices.clear();
      suggestionsOff = false;
      historyOff = false;
      rymBlocked = false;
      rymAutoCount = 0;
      ui.renderNotices();
    }
    for (const r of state.rows) {
      Object.assign(r, { statsDone: false, priceDone: false, rymDone: false, error: null, ref: null, deal: null, savings: null, verdict: null });
    }
    pump();
  }

  /* -------------------------- RYM page side --------------------------- */

  function rymPage() {
    const canon = document.querySelector('link[rel="canonical"]');
    const url = (canon && canon.href) || location.href.split(/[?#]/)[0];
    const d = parseRymHtml(document.documentElement.outerHTML);
    if (d) {
      putRymData(url, d);
      if (rymKey(location.href) !== rymKey(url)) putRymData(location.href, d);
    }
    const pending = store.get('rym:pending');
    if (!pending || Date.now() - pending.t > 3600e3) return;
    const box = h('div', { class: 'ddc-ui ddc-rymbanner' },
      h('div', null, 'Deal Checker: link this page to Discogs “', h('b', null, pending.artist + ' – ' + pending.title), '”?'),
      d ? h('div', { class: 'hint' }, 'Rating ' + d.rating.toFixed(2) + (d.count != null ? ' from ' + d.count.toLocaleString() + ' ratings' : '') + ' saved.') : null,
      h('button', { onclick: () => { store.set('rymlink:' + pending.key, url); store.del('rym:pending'); store.set('rym:lastCapture', Date.now()); box.textContent = 'Linked ✔ – the Discogs tab updates automatically.'; setTimeout(() => box.remove(), 2500); } }, 'Link it'),
      h('button', { onclick: () => { store.del('rym:pending'); box.remove(); } }, 'Not this one'));
    document.body.append(box);
  }

  /* ------------------------------ boot -------------------------------- */

  GM_addStyle(CSS);

  if (/rateyourmusic\.com$/.test(location.hostname)) {
    rymPage();
    return;
  }
  if (/\/sell\/(history|item)\//.test(location.pathname)) return;

  GM_registerMenuCommand('Deal Checker: settings', () => ui.openSettings());
  GM_registerMenuCommand('Deal Checker: export RYM data', exportRym);

  let started = false;
  function start() {
    const rows = scanRows();
    if (!rows.length) return false;
    started = true;
    rows.forEach((r, i) => { r.origIndex = i; });
    state.rows = rows;
    const first = rows[0].el;
    ui.build(first.closest('table') || first.parentElement);
    rows.forEach(render);
    applyView(true);
    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener('rym:lastCapture', (name, oldV, newV, remote) => { if (remote) refreshRymFromStore(); });
    }
    pump();
    return true;
  }

  if (!start()) {
    // Listings may be rendered client-side; wait for them (up to 20 s).
    const obs = new MutationObserver(() => {
      if (!started && document.querySelector('a[href*="/sell/item/"]')) {
        clearTimeout(obs.timer);
        obs.timer = setTimeout(() => { if (start()) obs.disconnect(); }, 500);
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => obs.disconnect(), 20000);
  }
})();
