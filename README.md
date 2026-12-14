# Discogs Deal Checker

Two tools that answer one question: **is this listing worth buying?** They compare the asking price with what the copy is worth in its condition, show have/want and the want/have ratio, and add the RateYourMusic rating.

| | `userscript/` | `scanner/` |
|---|---|---|
| What | Firefox userscript that annotates Discogs marketplace pages | CLI that scans a whole seller inventory |
| Where | Seller shops, "all for sale" for a release, wantlist marketplace, any `/sell/…` list | Terminal, CSV, JSON, sortable HTML report |
| Worth from | Sales history (same condition) → price suggestions → adjusted sales | Discogs price suggestions |
| RYM ratings | Auto-fetched, or saved when you open a RYM page | Imported from the userscript's export |

## Setup (both tools)

1. **Discogs token.** Go to <https://www.discogs.com/settings/developers> → *Generate new token*. Every Discogs API call now needs one.
2. **Seller settings** (recommended). Discogs only returns price suggestions once your seller settings are filled in (<https://www.discogs.com/settings/seller>). You don't have to list anything. Without them the userscript still works from sales history, but the CLI has no price reference.

## Userscript

1. Install [Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/) (or Tampermonkey). Greasemonkey 4 is not supported.
2. Open `userscript/discogs-deal-checker.user.js` in the extension (Violentmonkey: *+ → Install from URL* with a `file://` path, or drag the file into Firefox).
3. Open any marketplace page, e.g. `https://www.discogs.com/seller/SOMESELLER/profile`. Paste your token under **⚙ Settings**.

On a seller page, set Discogs to **250 items per page** so the sort covers as many listings as possible. Each listing then gets a badge line:

```
[−38% · steal · worth ~€24 ●●●]  [1.2k have · 3.4k want · 2.83×]  [RYM 3.90 (1,234) ✎]
```

- **−38%**: asking price is 38% below the estimated worth (a `+` means above it). Hover for the source, number of sales and shipping.
- **●●● / ●●○ / ●○○**: confidence. It depends on how many recorded sales back the estimate.
- The verdict thresholds are set in Settings. Defaults: steal ≥35% below, good ≥15% below, fair up to 10% above, pricey up to 30% above, overpriced beyond that.

The toolbar above the list has:
- **Sort**: worth, savings (€), deal %, want/have ratio, wants, haves (rarest first), RYM rating, number of RYM ratings, price.
- **Filters**: have ≥ / ≤, want ≥, ratio ≥, deal % ≥, hide overpriced/pricey/no data, RYM rating ≥, number of RYM ratings ≥.

Rows that don't pass the have/want filters are skipped for pricing and RYM lookups. Filtering first makes a page load faster.

**Speed.** The Discogs API allows 60 calls a minute. On seller pages, have/want comes from the inventory API (100 listings per call). Pricing takes about one call per release, plus one sales-history page. Results are cached: 7 days for release stats, 3 days for prices, 30 days for RYM. The first visit to a 250-item page can take a few minutes; revisits are quick.

### RYM ratings

RYM has no API and sits behind Cloudflare, so the script works with your browser rather than around it:

1. **Finding the page.** The script uses a link you set yourself (✎) first. Otherwise it looks the album up on MusicBrainz (Discogs master → release group → RYM link), then Wikidata.
2. **Reading the rating.** The script loads matched RYM pages in the background, slowly (one every 4 s, at most 25 per page; configurable). If Cloudflare blocks that, it stops and tells you. **Any RYM album page you open in Firefox saves its rating**, and open Discogs tabs update live.
3. **No match found.** Click **RYM: find ↗**, open the right album from the search results, and press **Link it** in the box that appears. That link is remembered.

**Settings → Export RYM data** saves your links and ratings as JSON for the CLI.

## Scanner CLI

You need Python 3.9 or newer; it uses only the standard library.

```sh
export DISCOGS_TOKEN=xxxxxxxx
cd scanner

# best deals first, from listings people actually want
python3 discogs_scan.py SELLER --min-want 50 --min-ratio 1.5 --hide overpriced,high

# what the shop's most valuable items are, as an HTML report
python3 discogs_scan.py SELLER --sort worth --html report.html --csv report.csv

# have/want only (fast, ~1 call per 100 listings)
python3 discogs_scan.py SELLER --no-prices --sort ratio --min-want 100

# with RYM: links via MusicBrainz/Wikidata, ratings from the userscript export
python3 discogs_scan.py SELLER --rym --rym-json ~/Downloads/rym-export.json --min-rym 3.5 --sort rym
```

`--help` lists everything: `--min-cond VG+`, `--max-price`, `--min-deal 20`, `--threshold good=20`, `--currency USD`, `--max-listings`, `--refresh`, and more.

The order of work keeps API usage low. Have/want comes with the inventory, so have/want/condition/price filters apply before the slower per-release price lookups. Cache: `~/.cache/discogs-deal-checker/cache.sqlite`.

## Limitations

- **Worth is an estimate.** It is based on past Discogs sales, which ignore matrix/pressing details beyond the release ID, sleeve condition and shipping. Rare items with 0–2 sales get low-confidence or no estimates.
- **Sales history** is read from the `/sell/history/…` web page. If Discogs changes that page, the userscript falls back to price suggestions. The CLI cannot read it (Cloudflare and login).
- **Marketplace markup.** The userscript finds listings through their `/sell/item/…` and `/release/…` links rather than fixed CSS classes, so it should survive small redesigns. A larger redesign may need selector updates in `parseRow`.
- **Inventory paging.** If Discogs refuses deep inventory pages for huge shops, the CLI tells you. Re-run with `--inv-order asc` to cover the other end.
- **RYM matching** covers what MusicBrainz and Wikidata know. RYM rates albums (Discogs masters), not individual pressings.

## Tests

```sh
python3 -m unittest discover -s tests          # scanner (mocked HTTP)
node --test tests/*.test.js                    # userscript helpers (+ jsdom page test if jsdom is installed)
```
