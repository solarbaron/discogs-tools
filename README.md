# Discogs Deal Checker

Two tools that answer one question: **is this listing worth buying?** They show have/want, the want/have ratio and the RateYourMusic rating. The userscript also compares the asking price with what copies in that condition actually sold for.

| | `userscript/` | `scanner/` |
|---|---|---|
| What | Firefox userscript for Discogs marketplace pages, plus a **whole-inventory scan** for seller shops | CLI that scans a whole seller inventory |
| Where | Seller shops, "all for sale" for a release, wantlist marketplace, any `/sell/…` list | Terminal, CSV, JSON, sortable HTML report |
| Prices | Judged against real sales (sales history) | Not judged. Optional Discogs-suggestion column, for reference only |
| RYM ratings | Auto-fetched, or saved when you open a RYM page | Imported from the userscript's export |

**Why the CLI doesn't judge prices.** Real sale prices are only on Discogs' sales-history pages, which only your logged-in browser can read. Discogs' API "price suggestions" are a fixed formula: one base number per release times fixed condition factors (VG+ is always 1.444 × VG). They can be far from real sales. One release had a median sale of €117 and a VG+ suggestion of €320.

## Setup (both tools)

1. **Discogs token.** Go to <https://www.discogs.com/settings/developers> → *Generate new token*. Every Discogs API call now needs one.
2. **Seller settings** (optional). Discogs only returns price suggestions once your seller settings are filled in (<https://www.discogs.com/settings/seller>); you don't have to list anything. They are only a last resort: the userscript uses them for releases with no recorded sales, and the CLI shows them with `--suggestions`.
3. **Be logged in to Discogs** in Firefox, so the userscript can read sales history.

## Userscript

1. Install [Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/) (or Tampermonkey). Greasemonkey 4 is not supported.
2. Open `userscript/discogs-deal-checker.user.js` in the extension (Violentmonkey: *+ → Install from URL* with a `file://` path, or drag the file into Firefox).
3. Open any marketplace page, e.g. `https://www.discogs.com/seller/SOMESELLER/profile`. Paste your token under **⚙ Settings**.

On a seller page, set Discogs to **250 items per page** so the sort covers as many listings as possible. Each listing then gets a badge line:

```
[−38% · steal · worth ~€24 ●●●]  [1.2k have · 3.4k want · 2.83×]  [RYM 3.90 (1,234) ✎]
```

- **−38%**: asking price is 38% below the estimated worth (a `+` means above it). Hover for the source, number of sales and shipping.
- **Worth** comes from the release's sales history, in this order:
  1. median of at least 3 sales in the same condition
  2. all graded sales, scaled to this condition
  3. the release's all-condition median
  4. only for releases with no recorded sales: the Discogs suggestion, shown as **"Discogs suggests €…"** with low confidence
- **●●● / ●●○ / ●○○**: confidence. It depends on how many recorded sales back the estimate.
- The verdict thresholds are set in Settings. Defaults: steal ≥35% below, good ≥15% below, fair up to 10% above, pricey up to 30% above, overpriced beyond that.

The toolbar above the list has:
- **Sort**: worth, savings (€), deal %, want/have ratio, wants, haves (rarest first), RYM rating, number of RYM ratings, price.
- **Filters**: have ≥ / ≤, want ≥, ratio ≥, deal % ≥, hide overpriced/pricey/no data, RYM rating ≥, number of RYM ratings ≥.

Rows that don't pass the have/want filters are skipped for pricing and RYM lookups. Filtering first makes a page load faster.

### Scan a whole shop

On a seller page, **⇩ Scan whole inventory** opens a full-screen table of every listing in the shop:

1. The inventory loads through the API (100 listings per call; a 2,500-item shop takes 25 calls, about a minute), with have/want and ratio for every listing.
2. Set the filters (have, want, ratio…), then press **▶ Price N listings**. The button shows an estimate of how long it will take. Only listings that pass the filters are priced, each from its real sales history. At 1 sales-history page per second, 330 listings take about 6 minutes and 2,500 about 41.
3. Results fill in live, with the same sorting and filters as the page toolbar. **■ Stop** pauses the scan. Pressing ▶ again continues, and anything already priced comes from the cache (3 days).
4. **RYM for shown** looks up RYM ratings for the first 200 listings shown. **Export CSV / Export HTML** saves everything that matches the filters, not just the 1,000 rows the table displays.

**Speed.** The Discogs API allows 60 calls in any 60-second window.
- **API calls.** The script sends the first 60 immediately, up to 4 at a time, then waits for the window to free up. It also reads Discogs' rate-limit headers, so other tabs or the CLI sharing the budget are taken into account.
- **Have/want first.** These calls get priority, so filters and the ratio sort are usable after about 1 s on a 50-listing page.
- **Seller pages.** Have/want comes from the inventory API, at 100 listings per call.
- **Pricing.** Each listing needs one sales-history page, plus a price-suggestion API call only when the release has no recorded sales. Sales-history pages load while the API waits for budget. They default to 1 per second, which usually sets the overall speed. You can raise this in Settings (*Sales-history pages per second*, max 4) if Discogs doesn't throttle you.
- **Caching.** Release stats are kept 7 days, prices 3 days, RYM data 30 days, so revisits are quick.

### RYM ratings

RYM has no API and sits behind Cloudflare, so the script works with your browser rather than around it:

1. **Finding the page.** The script uses a link you set yourself (✎) first. Otherwise it looks the album up on MusicBrainz (Discogs master → release group → RYM link), then Wikidata.
2. **Reading the rating.** The script loads matched RYM pages in the background, slowly (one every 4 s, at most 25 per page; configurable). If Cloudflare blocks that, it stops and tells you. **Any RYM album page you open in Firefox saves its rating**, and open Discogs tabs update live.
3. **No match found.** Click **RYM: find ↗**, open the right album from the search results, and press **Link it** in the box that appears. That link is remembered.

**Settings → Export RYM data** saves your links and ratings as JSON for the CLI.

## Scanner CLI

A fast have/want scanner for a whole shop (about one API call per 100 listings). It doesn't judge prices; use the userscript's **Scan whole inventory** for that. You need Python 3.9 or newer; it uses only the standard library.

```sh
export DISCOGS_TOKEN=xxxxxxxx
cd scanner

# most wanted relative to copies owned, as an HTML report
python3 discogs_scan.py SELLER --min-want 50 --min-ratio 1.5 --html report.html --csv report.csv

# VG+ or better, €20-100, rarest first
python3 discogs_scan.py SELLER --min-cond VG+ --min-price 20 --max-price 100 --sort have

# add Discogs' suggestion as a reference column (1 API call per release; not real sales)
python3 discogs_scan.py SELLER --min-ratio 2 --suggestions

# with RYM: links via MusicBrainz/Wikidata, ratings from the userscript export
python3 discogs_scan.py SELLER --rym --rym-json ~/Downloads/rym-export.json --min-rym 3.5 --sort rym
```

Sorts: `ratio` (default), `want`, `have` (rarest first), `price`, `rym`, `rymcount`, `listed`. `--help` lists every option.

With `--suggestions`, the CSV/JSON columns `discogs_suggestion` and `vs_suggestion_pct` are added. `vs_suggestion_pct` is positive when the price is above the suggestion, the same sign convention as the userscript. Cache: `~/.cache/discogs-deal-checker/cache.sqlite`.

## Limitations

- **Worth is an estimate.** It is based on past Discogs sales, which ignore matrix/pressing details beyond the release ID, sleeve condition and shipping. Rare items with 0–2 sales get low-confidence or no estimates.
- **Sales history** is read from the `/sell/history/…` web page. If Discogs changes that page, prices fall back to Discogs suggestions, shown as low confidence. The CLI cannot read sales history (Cloudflare and login).
- **Marketplace markup.** The userscript finds listings through their `/sell/item/…` and `/release/…` links rather than fixed CSS classes, so it should survive small redesigns. A larger redesign may need selector updates in `parseRow`.
- **Inventory paging.** If Discogs refuses deep inventory pages for huge shops, the CLI tells you. Re-run with `--inv-order asc` to cover the other end.
- **RYM matching** covers what MusicBrainz and Wikidata know. RYM rates albums (Discogs masters), not individual pressings.

## Tests

```sh
python3 -m unittest discover -s tests          # scanner (mocked HTTP)
node --test tests/*.test.js                    # userscript helpers (+ jsdom page and scan-panel tests if jsdom is installed)
```
