#!/usr/bin/env python3
"""Scan a Discogs seller's inventory and rank listings by value.

For every listing it works out have/want and the want/have ratio, what the
copy is worth in its condition (Discogs price suggestions), how far the asking
price is below or above that, and optionally the RateYourMusic rating.

Only the standard library is used. Results are cached in SQLite, so re-runs
are fast.

    export DISCOGS_TOKEN=...            # discogs.com/settings/developers
    python3 discogs_scan.py SELLER --min-want 50 --min-ratio 1.5 --sort savings --html report.html
"""
from __future__ import annotations

import argparse
import csv
import html
import json
import os
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

__version__ = "0.1.0"
USER_AGENT = f"DiscogsDealChecker/{__version__} (+local CLI)"
API = "https://api.discogs.com"

# code, Discogs name, rough value relative to VG+
CONDITIONS = [
    ("M", "Mint (M)", 1.5),
    ("NM", "Near Mint (NM or M-)", 1.25),
    ("VG+", "Very Good Plus (VG+)", 1.0),
    ("VG", "Very Good (VG)", 0.6),
    ("G+", "Good Plus (G+)", 0.4),
    ("G", "Good (G)", 0.28),
    ("F", "Fair (F)", 0.18),
    ("P", "Poor (P)", 0.1),
]
COND_ORDER = [c[0] for c in CONDITIONS]
COND_BY_NAME = {name: code for code, name, _ in CONDITIONS}
COND_RE = re.compile(r"\((NM or M-|M|VG\+|VG|G\+|G|F|P)\)")

DEFAULT_THRESHOLDS = {"steal": 0.35, "good": 0.15, "fair": 0.10, "high": 0.30}
VERDICTS = ["steal", "good", "fair", "high", "overpriced"]


def cond_code(text: str | None) -> str | None:
    if not text:
        return None
    if text in COND_BY_NAME:
        return COND_BY_NAME[text]
    m = COND_RE.search(text)
    if not m:
        return None
    return "NM" if m.group(1) == "NM or M-" else m.group(1)


def verdict_for(deal: float | None, t: dict = DEFAULT_THRESHOLDS) -> str | None:
    if deal is None:
        return None
    if deal >= t["steal"]:
        return "steal"
    if deal >= t["good"]:
        return "good"
    if deal >= -t["fair"]:
        return "fair"
    if deal >= -t["high"]:
        return "high"
    return "overpriced"


def rym_key(url: str | None) -> str | None:
    """Normalised key for a RYM release URL (old links use '_' where RYM now uses '-')."""
    if not url:
        return None
    u = urllib.parse.urlparse(url if "//" in url else "https://rateyourmusic.com" + url)
    if u.hostname and not u.hostname.endswith("rateyourmusic.com"):
        return None
    p = urllib.parse.unquote(u.path).lower().replace("_", "-").rstrip("/")
    return p if p.startswith("/release/") else None


# --------------------------------------------------------------------------
# infrastructure
# --------------------------------------------------------------------------

class Cache:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, t REAL, v TEXT)")

    def get(self, key: str, max_age_days: float):
        row = self.db.execute("SELECT t, v FROM kv WHERE k = ?", (key,)).fetchone()
        if not row or time.time() - row[0] > max_age_days * 86400:
            return None
        return json.loads(row[1])

    def put(self, key: str, value) -> None:
        self.db.execute("REPLACE INTO kv VALUES (?, ?, ?)", (key, time.time(), json.dumps(value)))
        self.db.commit()


class HttpError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.message = message


class Throttle:
    def __init__(self, gap: float):
        self.gap = gap
        self.last = 0.0

    def wait(self) -> None:
        d = self.last + self.gap - time.monotonic()
        if d > 0:
            time.sleep(d)
        self.last = time.monotonic()


def http_get(url: str, headers: dict | None = None, timeout: int = 30):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, dict(r.headers), r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers or {}), e.read().decode("utf-8", "replace")


def log(msg: str, end: str = "\n") -> None:
    print(msg, file=sys.stderr, end=end, flush=True)


class Discogs:
    def __init__(self, token: str, cache: Cache, refresh: bool = False):
        self.token = token
        self.cache = cache
        self.refresh = refresh
        self.throttle = Throttle(1.05)  # 60 requests/min with a token
        self.suggestions_error: str | None = None

    def get(self, path: str):
        for _ in range(5):
            self.throttle.wait()
            status, headers, body = http_get(
                API + path, {"Authorization": f"Discogs token={self.token}", "Accept": "application/json"}
            )
            if status == 429:
                log("\nDiscogs rate limit reached, waiting 60 s…")
                time.sleep(60)
                continue
            remaining = headers.get("X-Discogs-Ratelimit-Remaining") or headers.get("x-discogs-ratelimit-remaining")
            if remaining is not None and int(remaining) < 3:
                time.sleep(10)
            try:
                data = json.loads(body)
            except json.JSONDecodeError:
                data = None
            if status >= 400:
                raise HttpError(status, (data or {}).get("message", body[:200]) if isinstance(data, dict) else body[:200])
            return data
        raise HttpError(429, "rate limited, gave up")

    def inventory(self, user: str, sort: str, order: str, max_listings: int | None):
        page, pages, got = 1, 1, 0
        q = urllib.parse.quote(user)
        while page <= pages:
            try:
                j = self.get(f"/users/{q}/inventory?status=For%20Sale&per_page=100&page={page}&sort={sort}&sort_order={order}")
            except HttpError as e:
                if page == 1:
                    raise
                log(f"\nStopped at inventory page {page}: {e}. Try --inv-sort/--inv-order to reach the rest.")
                return
            pages = j["pagination"]["pages"]
            if page == 1:
                log(f"{user}: {j['pagination']['items']} listings for sale")
            for listing in j.get("listings", []):
                yield listing
                got += 1
                if max_listings and got >= max_listings:
                    return
            log(f"\r  inventory page {page}/{pages}", end="")
            page += 1
        log("")

    def release(self, rid: int) -> dict:
        key = f"rel:{rid}"
        c = None if self.refresh else self.cache.get(key, 7)
        if c is not None:
            return c
        j = self.get(f"/releases/{rid}")
        artists = " & ".join(a.get("anv") or a["name"] for a in j.get("artists", [])) or j.get("artists_sort", "")
        v = {
            "id": j["id"],
            "master_id": j.get("master_id") or None,
            "artist": re.sub(r"\s*\(\d+\)$", "", artists).rstrip("*"),
            "title": j.get("title"),
            "have": (j.get("community") or {}).get("have"),
            "want": (j.get("community") or {}).get("want"),
        }
        self.cache.put(key, v)
        return v

    def price_suggestions(self, rid: int) -> dict | None:
        if self.suggestions_error:
            return None
        key = f"ps:{rid}"
        c = None if self.refresh else self.cache.get(key, 3)
        if c is not None:
            return c
        try:
            j = self.get(f"/marketplace/price_suggestions/{rid}")
        except HttpError as e:
            if e.status == 404:
                return None
            if e.status < 500:
                self.suggestions_error = e.message
                log(f"\nPrice suggestions unavailable: {e.message}\n"
                    "  -> Fill in your Discogs seller settings (discogs.com/settings/seller); you don't need to list anything.")
            return None
        v = {}
        for name, p in (j or {}).items():
            code = cond_code(name)
            if code and p and p.get("value") is not None:
                v[code] = {"value": p["value"], "currency": p.get("currency")}
        self.cache.put(key, v)
        return v


class FX:
    def __init__(self, cache: Cache):
        self.rates = cache.get("fx", 0.5)
        if not self.rates:
            for url in ("https://api.frankfurter.dev/v1/latest?base=EUR", "https://api.frankfurter.app/latest?base=EUR"):
                try:
                    status, _, body = http_get(url)
                    if status == 200:
                        self.rates = {**json.loads(body)["rates"], "EUR": 1.0}
                        cache.put("fx", self.rates)
                        break
                except Exception:  # noqa: BLE001 - try the next source
                    continue
        if not self.rates:
            self.rates = cache.get("fx", 3650) or {"EUR": 1.0}
            log("Could not load currency rates; only same-currency prices can be compared.")

    def convert(self, value, frm, to):
        if value is None or not frm or not to:
            return None
        if frm == to:
            return float(value)
        if frm not in self.rates or to not in self.rates:
            return None
        return float(value) / self.rates[frm] * self.rates[to]


class RymResolver:
    """Finds the RYM page for a Discogs master/release via MusicBrainz and Wikidata."""

    def __init__(self, cache: Cache, links: dict | None = None):
        self.cache = cache
        self.links = links or {}
        self.mb = Throttle(1.1)

    def _mb(self, path: str):
        for _ in range(3):
            self.mb.wait()
            sep = "&" if "?" in path else "?"
            status, _, body = http_get(f"https://musicbrainz.org/ws/2/{path}{sep}fmt=json", {"Accept": "application/json"})
            if status == 404:
                return None
            if status == 503:
                time.sleep(3)
                continue
            if status != 200:
                return None
            return json.loads(body)
        return None

    def _from_mb(self, rel: dict) -> str | None:
        rg = None
        if rel.get("master_id"):
            res = urllib.parse.quote(f"https://www.discogs.com/master/{rel['master_id']}", safe="")
            j = self._mb(f"url?resource={res}&inc=release-group-rels")
            for r in (j or {}).get("relations", []):
                if r.get("release_group"):
                    rg = r["release_group"]["id"]
                    break
        if not rg:
            res = urllib.parse.quote(f"https://www.discogs.com/release/{rel['id']}", safe="")
            j = self._mb(f"url?resource={res}&inc=release-rels")
            rr = next((r for r in (j or {}).get("relations", []) if r.get("release")), None)
            if rr:
                rj = self._mb(f"release/{rr['release']['id']}?inc=release-groups")
                rg = ((rj or {}).get("release-group") or {}).get("id")
        if not rg:
            return None
        g = self._mb(f"release-group/{rg}?inc=url-rels")
        for r in (g or {}).get("relations", []):
            u = (r.get("url") or {}).get("resource", "")
            if "rateyourmusic.com/release/" in u:
                return u
        return None

    def _from_wikidata(self, rel: dict) -> str | None:
        if not rel.get("master_id"):
            return None
        q = f'SELECT ?rym WHERE {{ ?i wdt:P1954 "{int(rel["master_id"])}" ; wdt:P8392 ?rym . }} LIMIT 1'
        status, _, body = http_get(
            "https://query.wikidata.org/sparql?query=" + urllib.parse.quote(q),
            {"Accept": "application/sparql-results+json"},
        )
        if status != 200:
            return None
        b = json.loads(body)["results"]["bindings"]
        return f"https://rateyourmusic.com/release/{b[0]['rym']['value']}/" if b else None

    def url_for(self, rel: dict, lookup: bool) -> str | None:
        key = f"m{rel['master_id']}" if rel.get("master_id") else f"r{rel['id']}"
        if key in self.links:
            return self.links[key] or None
        cached = self.cache.get(f"rymauto:{key}", 30)
        if cached is not None:
            return cached or None
        if not lookup:
            return None
        url = None
        try:
            url = self._from_mb(rel) or self._from_wikidata(rel)
        except Exception as e:  # noqa: BLE001 - network hiccups shouldn't stop the scan
            log(f"\nRYM lookup failed for {key}: {e}")
            return None
        self.cache.put(f"rymauto:{key}", url or "")
        return url


# --------------------------------------------------------------------------
# scan
# --------------------------------------------------------------------------

@dataclass
class Row:
    listing_id: int
    listing_url: str
    release_id: int
    artist: str
    title: str
    fmt: str
    year: int | None
    cond: str | None
    sleeve: str | None
    price: float | None
    price_cur: str | None
    price_disp: float | None = None
    have: int | None = None
    want: int | None = None
    ratio: float | None = None
    worth: float | None = None
    savings: float | None = None
    deal: float | None = None
    verdict: str | None = None
    rym_url: str | None = None
    rym_rating: float | None = None
    rym_count: int | None = None
    extra: dict = field(default_factory=dict)


SORTS = {
    "worth": (lambda r: r.worth, True),
    "savings": (lambda r: r.savings, True),
    "deal": (lambda r: r.deal, True),
    "ratio": (lambda r: r.ratio, True),
    "want": (lambda r: r.want, True),
    "have": (lambda r: r.have, False),
    "rym": (lambda r: r.rym_rating, True),
    "rymcount": (lambda r: r.rym_count, True),
    "price": (lambda r: r.price_disp, False),
}


def sort_rows(rows: list[Row], key: str) -> list[Row]:
    fn, desc = SORTS[key]
    known = [r for r in rows if fn(r) is not None]
    unknown = [r for r in rows if fn(r) is None]
    return sorted(known, key=fn, reverse=desc) + unknown


def listing_to_row(listing: dict) -> Row:
    rel = listing.get("release") or {}
    stats = ((rel.get("stats") or {}).get("community")) or {}
    price = listing.get("price") or {}
    have, want = stats.get("in_collection"), stats.get("in_wantlist")
    return Row(
        listing_id=listing["id"],
        listing_url=listing.get("uri") or f"https://www.discogs.com/sell/item/{listing['id']}",
        release_id=rel.get("id"),
        artist=rel.get("artist") or "",
        title=rel.get("title") or rel.get("description") or "",
        fmt=rel.get("format") or "",
        year=rel.get("year") or None,
        cond=cond_code(listing.get("condition")),
        sleeve=listing.get("sleeve_condition"),
        price=price.get("value"),
        price_cur=price.get("currency"),
        have=have,
        want=want,
        ratio=(want / max(have, 1)) if have is not None and want is not None else None,
    )


def passes_stats(r: Row, a) -> bool:
    if r.have is not None:
        if a.min_have is not None and r.have < a.min_have:
            return False
        if a.max_have is not None and r.have > a.max_have:
            return False
    if r.want is not None and a.min_want is not None and r.want < a.min_want:
        return False
    if r.ratio is not None and a.min_ratio is not None and r.ratio < a.min_ratio:
        return False
    if a.min_cond and (r.cond is None or COND_ORDER.index(r.cond) > COND_ORDER.index(a.min_cond)):
        return False
    if a.max_price is not None and r.price_disp is not None and r.price_disp > a.max_price:
        return False
    return True


def passes_price(r: Row, a) -> bool:
    if a.min_deal is not None:
        if r.deal is None or r.deal * 100 < a.min_deal:
            return False
    if r.verdict and r.verdict in a.hide:
        return False
    if a.hide_unknown and r.worth is None:
        return False
    return True


def passes_rym(r: Row, a) -> bool:
    if a.min_rym is not None and (r.rym_rating is None or r.rym_rating < a.min_rym):
        return False
    if a.min_rym_count is not None and (r.rym_count is None or r.rym_count < a.min_rym_count):
        return False
    return True


def scan(a) -> list[Row]:
    cache = Cache(Path(a.cache).expanduser())
    dg = Discogs(a.token, cache, refresh=a.refresh)
    fx = FX(cache)
    thresholds = {**DEFAULT_THRESHOLDS, **{k: v / 100 for k, v in (a.thresholds or {}).items()}}

    rows = []
    for listing in dg.inventory(a.seller, a.inv_sort, a.inv_order, a.max_listings):
        r = listing_to_row(listing)
        r.price_disp = fx.convert(r.price, r.price_cur, a.currency)
        rows.append(r)

    # Fill have/want for listings whose inventory entry lacked stats.
    missing = [r for r in rows if r.have is None]
    for i, r in enumerate(missing, 1):
        log(f"\r  have/want {i}/{len(missing)}", end="")
        try:
            rel = dg.release(r.release_id)
            r.have, r.want = rel["have"], rel["want"]
            r.ratio = r.want / max(r.have, 1) if r.have is not None and r.want is not None else None
        except HttpError as e:
            r.extra["error"] = str(e)
    if missing:
        log("")

    rows = [r for r in rows if passes_stats(r, a)]
    log(f"{len(rows)} listings pass the have/want/condition filters")

    if not a.no_prices:
        for i, r in enumerate(rows, 1):
            log(f"\r  pricing {i}/{len(rows)}", end="")
            sug = dg.price_suggestions(r.release_id)
            if sug and r.cond and r.cond in sug:
                s = sug[r.cond]
                r.worth = fx.convert(s["value"], s.get("currency"), a.currency)
            if r.worth and r.price_disp is not None:
                r.savings = r.worth - r.price_disp
                r.deal = r.savings / r.worth
                r.verdict = verdict_for(r.deal, thresholds)
            if dg.suggestions_error:
                break
        log("")
        rows = [r for r in rows if passes_price(r, a)]

    if a.rym or a.rym_json:
        export = {}
        if a.rym_json:
            export = json.loads(Path(a.rym_json).expanduser().read_text())
            if export.get("format") != "discogs-deal-checker-rym":
                sys.exit(f"{a.rym_json} is not a Deal Checker RYM export")
        resolver = RymResolver(cache, export.get("links"))
        data = export.get("data", {})
        for i, r in enumerate(rows, 1):
            log(f"\r  RYM {i}/{len(rows)}", end="")
            try:
                rel = dg.release(r.release_id)
            except HttpError as e:
                r.extra["error"] = str(e)
                continue
            r.rym_url = resolver.url_for(rel, lookup=a.rym)
            d = data.get(rym_key(r.rym_url) or "")
            if d:
                r.rym_rating, r.rym_count = d.get("rating"), d.get("count")
        log("")
        rows = [r for r in rows if passes_rym(r, a)]

    return sort_rows(rows, a.sort)


# --------------------------------------------------------------------------
# output
# --------------------------------------------------------------------------

def fmt_money(v, cur):
    return "" if v is None else f"{v:,.2f} {cur}"


def fmt_pct(d):
    return "" if d is None else f"{-d * 100:+.0f}%"


def to_dict(r: Row, cur: str) -> dict:
    return {
        "deal_pct": None if r.deal is None else round(r.deal * 100, 1),
        "verdict": r.verdict,
        "price": None if r.price_disp is None else round(r.price_disp, 2),
        "worth": None if r.worth is None else round(r.worth, 2),
        "savings": None if r.savings is None else round(r.savings, 2),
        "currency": cur,
        "listed_price": r.price,
        "listed_currency": r.price_cur,
        "condition": r.cond,
        "sleeve": r.sleeve,
        "have": r.have,
        "want": r.want,
        "ratio": None if r.ratio is None else round(r.ratio, 3),
        "rym_rating": r.rym_rating,
        "rym_count": r.rym_count,
        "rym_url": r.rym_url,
        "artist": r.artist,
        "title": r.title,
        "format": r.fmt,
        "year": r.year,
        "release_id": r.release_id,
        "listing_url": r.listing_url,
    }


def print_table(rows: list[Row], cur: str, top: int) -> None:
    cols = [
        ("vs worth", 8), ("verdict", 10), ("price", 10), ("worth", 10), ("cond", 4),
        ("have", 6), ("want", 6), ("ratio", 6), ("RYM", 12), ("release", 44),
    ]
    print("  ".join(n.ljust(w) for n, w in cols))
    print("  ".join("-" * w for _, w in cols))
    for r in rows[:top]:
        rym = "" if r.rym_rating is None else f"{r.rym_rating:.2f} ({r.rym_count or '?'})"
        name = f"{r.artist} - {r.title}"
        vals = [
            fmt_pct(r.deal), r.verdict or "", "" if r.price_disp is None else f"{r.price_disp:,.2f}",
            "" if r.worth is None else f"{r.worth:,.2f}", r.cond or "?", str(r.have or ""), str(r.want or ""),
            "" if r.ratio is None else f"{r.ratio:.2f}", rym, name[:44],
        ]
        print("  ".join(str(v).ljust(w) for v, (_, w) in zip(vals, cols)))
    if len(rows) > top:
        print(f"… {len(rows) - top} more (use --top, --csv or --html)")
    print(f"(prices in {cur}; 'vs worth' negative = cheaper than worth)")


def write_csv(rows, cur, path):
    with open(path, "w", newline="", encoding="utf-8") as f:
        dicts = [to_dict(r, cur) for r in rows]
        w = csv.DictWriter(f, fieldnames=list(to_dict(rows[0], cur).keys()) if rows else ["listing_url"])
        w.writeheader()
        w.writerows(dicts)


HTML_TMPL = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>{title}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{{font:14px/1.4 system-ui,sans-serif;margin:24px;color:#1d2330;background:#fff}}
h1{{font-size:20px;margin:0 0 4px}} .sub{{color:#6a7280;margin-bottom:14px}}
input{{font:inherit;padding:4px 8px;width:280px;margin-bottom:10px}}
table{{border-collapse:collapse;width:100%}} th,td{{padding:5px 8px;border-bottom:1px solid #e4e7eb;text-align:left;white-space:nowrap}}
th{{position:sticky;top:0;background:#f4f5f7;cursor:pointer;user-select:none}} th:hover{{background:#e9ebef}}
td.n{{text-align:right;font-variant-numeric:tabular-nums}} td.t{{white-space:normal;min-width:260px}}
.v{{padding:1px 7px;border-radius:9px;font-size:12px}}
.v-steal{{background:#0f7b3e;color:#fff}} .v-good{{background:#d8f5e3;color:#0b5d2f}} .v-fair{{background:#eef0f3}}
.v-high{{background:#fff4d6;color:#7a5200}} .v-overpriced{{background:#fde2e1;color:#9b1c1c}}
a{{color:#2156c9}}
</style></head><body>
<h1>{title}</h1><div class="sub">{subtitle}</div>
<input id="q" placeholder="Filter by artist / title…" oninput="filt()">
<table id="t"><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>
<script>
const t=document.getElementById('t');let dir={{}};
t.tHead.addEventListener('click',e=>{{const th=e.target.closest('th');if(!th)return;const i=th.cellIndex;
dir[i]=-(dir[i]||1);const rows=[...t.tBodies[0].rows];
rows.sort((a,b)=>{{const x=a.cells[i].dataset.v,y=b.cells[i].dataset.v;
if(x===''&&y==='')return 0;if(x==='')return 1;if(y==='')return -1;
const nx=parseFloat(x),ny=parseFloat(y);
return (isNaN(nx)||isNaN(ny)?x.localeCompare(y):nx-ny)*dir[i];}});
rows.forEach(r=>t.tBodies[0].append(r));}});
function filt(){{const q=document.getElementById('q').value.toLowerCase();
for(const r of t.tBodies[0].rows)r.style.display=r.dataset.s.includes(q)?'':'none';}}
</script></body></html>"""


def write_html(rows, cur, path, seller):
    esc = html.escape
    head_cols = ["vs worth", "verdict", f"price ({cur})", f"worth ({cur})", f"savings ({cur})", "cond",
                 "have", "want", "want/have", "RYM", "# RYM", "release"]
    head = "".join(f"<th>{esc(c)}</th>" for c in head_cols)
    out = []
    for r in rows:
        def num(v, f="{:,.2f}"):
            return f'<td class="n" data-v="{"" if v is None else v}">{"" if v is None else f.format(v)}</td>'
        rym = (f'<a href="{esc(r.rym_url)}" target="_blank" rel="noopener">{r.rym_rating:.2f}</a>' if r.rym_rating is not None
               else (f'<a href="{esc(r.rym_url)}" target="_blank" rel="noopener">link</a>' if r.rym_url else ""))
        name = f"{r.artist} – {r.title}"
        extra = " · ".join(str(x) for x in (r.fmt, r.year) if x)
        badge = f'<span class="v v-{r.verdict}">{r.verdict}</span>' if r.verdict else ""
        out.append(
            f'<tr data-s="{esc(name.lower())}">'
            f'<td class="n" data-v="{"" if r.deal is None else -r.deal}">{fmt_pct(r.deal)}</td>'
            f'<td data-v="{"" if r.verdict is None else VERDICTS.index(r.verdict)}">'
            f'{badge}</td>'
            + num(r.price_disp) + num(r.worth) + num(r.savings)
            + f'<td data-v="{"" if r.cond is None else COND_ORDER.index(r.cond)}">{esc(r.cond or "?")}</td>'
            + num(r.have, "{:,}") + num(r.want, "{:,}") + num(r.ratio, "{:.2f}")
            + f'<td class="n" data-v="{"" if r.rym_rating is None else r.rym_rating}">{rym}</td>'
            + num(r.rym_count, "{:,}")
            + f'<td class="t" data-v="{esc(name.lower())}"><a href="{esc(r.listing_url)}" target="_blank" rel="noopener">{esc(name)}</a>'
            f' <small>{esc(extra)}</small> <a href="https://www.discogs.com/release/{r.release_id}" target="_blank" rel="noopener"><small>release</small></a></td>'
            "</tr>"
        )
    Path(path).write_text(HTML_TMPL.format(
        title=esc(f"Deal scan: {seller}"),
        subtitle=esc(f"{len(rows)} listings · {time.strftime('%Y-%m-%d %H:%M')} · click a column to sort"),
        head=head, body="\n".join(out)), encoding="utf-8")


# --------------------------------------------------------------------------
# cli
# --------------------------------------------------------------------------

def parse_args(argv=None):
    p = argparse.ArgumentParser(description="Rank a Discogs seller's inventory by value, have/want and RYM rating.")
    p.add_argument("seller", help="Discogs seller username")
    p.add_argument("--token", default=os.environ.get("DISCOGS_TOKEN"), help="personal access token (or set DISCOGS_TOKEN)")
    p.add_argument("--currency", default="EUR", help="currency to compare in (default EUR)")
    g = p.add_argument_group("filters (applied before the slower lookups where possible)")
    g.add_argument("--min-have", type=int)
    g.add_argument("--max-have", type=int)
    g.add_argument("--min-want", type=int)
    g.add_argument("--min-ratio", type=float, help="minimum want/have ratio")
    g.add_argument("--min-cond", choices=COND_ORDER, help="minimum media condition")
    g.add_argument("--max-price", type=float, help="maximum price in --currency")
    g.add_argument("--min-deal", type=float, help="minimum %% below worth (e.g. 15); excludes listings with no price data")
    g.add_argument("--hide", default="", help="comma-separated verdicts to drop, e.g. overpriced,high")
    g.add_argument("--hide-unknown", action="store_true", help="drop listings with no price data")
    g.add_argument("--min-rym", type=float, help="minimum RYM rating (needs --rym/--rym-json)")
    g.add_argument("--min-rym-count", type=int, help="minimum number of RYM ratings")
    o = p.add_argument_group("output")
    o.add_argument("--sort", choices=list(SORTS), default="deal", help="default: deal (best %% first)")
    o.add_argument("--top", type=int, default=50, help="rows printed to the terminal")
    o.add_argument("--csv")
    o.add_argument("--html")
    o.add_argument("--json")
    x = p.add_argument_group("lookups")
    x.add_argument("--no-prices", action="store_true", help="skip price suggestions (have/want only, fast)")
    x.add_argument("--rym", action="store_true", help="find RYM pages via MusicBrainz/Wikidata")
    x.add_argument("--rym-json", help="RYM export from the userscript (ratings + manual links)")
    x.add_argument("--max-listings", type=int, help="stop after N inventory listings")
    x.add_argument("--inv-sort", default="listed", choices=["listed", "price", "item", "artist", "label", "catno", "audio"])
    x.add_argument("--inv-order", default="desc", choices=["asc", "desc"])
    x.add_argument("--threshold", action="append", default=[], metavar="NAME=PCT",
                   help="verdict thresholds, e.g. --threshold good=20 (steal, good, fair, high)")
    x.add_argument("--cache", default="~/.cache/discogs-deal-checker/cache.sqlite")
    x.add_argument("--refresh", action="store_true", help="ignore cached release/price data")
    a = p.parse_args(argv)
    if not a.token:
        p.error("a Discogs token is required (--token or DISCOGS_TOKEN). Create one at discogs.com/settings/developers")
    a.currency = a.currency.upper()
    a.hide = {h.strip() for h in a.hide.split(",") if h.strip()}
    bad = a.hide - set(VERDICTS)
    if bad:
        p.error(f"unknown verdicts in --hide: {', '.join(bad)} (use {', '.join(VERDICTS)})")
    a.thresholds = {}
    for t in a.threshold:
        k, _, v = t.partition("=")
        if k not in DEFAULT_THRESHOLDS:
            p.error(f"unknown threshold {k!r}")
        a.thresholds[k] = float(v)
    if (a.min_rym is not None or a.min_rym_count is not None) and not (a.rym or a.rym_json):
        p.error("--min-rym/--min-rym-count need --rym and/or --rym-json")
    return a


def main(argv=None) -> int:
    a = parse_args(argv)
    try:
        rows = scan(a)
    except HttpError as e:
        log(f"Discogs error: {e}")
        return 1
    except KeyboardInterrupt:
        log("\ninterrupted")
        return 130
    print_table(rows, a.currency, a.top)
    if a.csv:
        write_csv(rows, a.currency, a.csv)
        log(f"wrote {a.csv}")
    if a.html:
        write_html(rows, a.currency, a.html, a.seller)
        log(f"wrote {a.html}")
    if a.json:
        Path(a.json).write_text(json.dumps([to_dict(r, a.currency) for r in rows], indent=1), encoding="utf-8")
        log(f"wrote {a.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
