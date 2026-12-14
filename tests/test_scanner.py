"""Run: python3 -m unittest discover -s tests"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scanner"))
import discogs_scan as ds  # noqa: E402

INVENTORY = {
    "pagination": {"pages": 1, "items": 4},
    "listings": [
        {"id": 1, "uri": "https://www.discogs.com/sell/item/1", "condition": "Very Good Plus (VG+)", "sleeve_condition": "Very Good (VG)",
         "price": {"value": 15.0, "currency": "EUR"},
         "release": {"id": 11, "artist": "A", "title": "One", "format": "LP", "year": 1990, "stats": {"community": {"in_collection": 100, "in_wantlist": 300}}}},
        {"id": 2, "uri": "https://www.discogs.com/sell/item/2", "condition": "Near Mint (NM or M-)",
         "price": {"value": 55.0, "currency": "USD"},
         "release": {"id": 12, "artist": "B", "title": "Two", "format": "LP", "stats": {"community": {"in_collection": 50, "in_wantlist": 120}}}},
        {"id": 3, "uri": "https://www.discogs.com/sell/item/3", "condition": "Very Good (VG)",
         "price": {"value": 10.0, "currency": "EUR"},
         "release": {"id": 13, "artist": "C", "title": "Three", "format": "LP"}},
        {"id": 4, "uri": "https://www.discogs.com/sell/item/4", "condition": "Good (G)",
         "price": {"value": 5.0, "currency": "EUR"},
         "release": {"id": 14, "artist": "D", "title": "Four", "format": "LP", "stats": {"community": {"in_collection": 9000, "in_wantlist": 10}}}},
    ],
}
RELEASES = {11: (100, 300, 101), 12: (50, 120, 0), 13: (40, 80, 103), 14: (9000, 10, 104)}
SUGG = {11: 24.0, 12: 30.0, 13: 11.0, 14: 4.0}


def fake_http(url, headers=None, timeout=30):
    def ok(o):
        return 200, {}, json.dumps(o)
    if "frankfurter" in url:
        return ok({"rates": {"USD": 1.1}})
    if url.startswith(ds.API):
        assert headers["Authorization"] == "Discogs token=TOKEN"
        path = url[len(ds.API):]
        if path.startswith("/users/shop/inventory"):
            return ok(INVENTORY)
        if path.startswith("/releases/"):
            rid = int(path.split("/")[2])
            have, want, master = RELEASES[rid]
            return ok({"id": rid, "master_id": master, "title": "T", "artists": [{"name": "Art (3)"}],
                       "community": {"have": have, "want": want}})
        if path.startswith("/marketplace/price_suggestions/"):
            v = SUGG[int(path.rsplit("/", 1)[1])]
            return ok({name: {"currency": "EUR", "value": v} for _, name, _f in ds.CONDITIONS})
    if "musicbrainz.org" in url:
        if "master%2F101" in url:
            return ok({"relations": [{"release_group": {"id": "rg1"}}]})
        if "release-group/rg1" in url:
            return ok({"relations": [{"url": {"resource": "https://rateyourmusic.com/release/album/a/one_x/"}}]})
        return 404, {}, "{}"
    if "wikidata" in url:
        return ok({"results": {"bindings": []}})
    raise AssertionError("unexpected request " + url)


class ScannerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = str(Path(self.tmp.name) / "c.sqlite")
        p = mock.patch.object(ds, "http_get", side_effect=fake_http)
        self.http = p.start()
        self.addCleanup(p.stop)
        t = mock.patch.object(ds.Throttle, "wait", lambda self: None)
        t.start()
        self.addCleanup(t.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def run_scan(self, *extra):
        a = ds.parse_args(["shop", "--token", "TOKEN", "--cache", self.cache, *extra])
        return ds.scan(a)

    def test_deal_sorting_and_verdicts(self):
        rows = self.run_scan()
        self.assertEqual([r.listing_id for r in rows], [1, 3, 4, 2])  # 4: €5 vs €4 worth = 25% over
        r1 = rows[0]
        self.assertAlmostEqual(r1.worth, 24.0)
        self.assertAlmostEqual(r1.deal, 0.375)
        self.assertEqual(r1.verdict, "steal")
        r2 = rows[-1]
        self.assertAlmostEqual(r2.price_disp, 50.0)  # 55 USD at 1.1
        self.assertEqual(r2.verdict, "overpriced")
        r3 = next(r for r in rows if r.listing_id == 3)
        self.assertEqual((r3.have, r3.want), (40, 80))  # filled from /releases

    def test_filters_skip_price_calls(self):
        rows = self.run_scan("--min-ratio", "1.5", "--max-have", "1000")
        self.assertEqual(sorted(r.listing_id for r in rows), [1, 2, 3])
        priced = [c.args[0] for c in self.http.call_args_list if "price_suggestions" in c.args[0]]
        self.assertFalse(any(u.endswith("/14") for u in priced))

    def test_hide_and_min_deal(self):
        rows = self.run_scan("--hide", "overpriced", "--min-deal", "5", "--sort", "savings")
        self.assertEqual([r.listing_id for r in rows], [1, 3])  # 4 is 25% over worth

    def test_rym_lookup_and_import(self):
        export = {"format": "discogs-deal-checker-rym", "version": 1, "links": {"m103": "https://rateyourmusic.com/release/album/c/three/"},
                  "data": {"/release/album/a/one-x": {"rating": 3.9, "count": 1234},
                           "/release/album/c/three": {"rating": 2.5, "count": 10}}}
        p = Path(self.tmp.name) / "rym.json"
        p.write_text(json.dumps(export))
        rows = self.run_scan("--rym", "--rym-json", str(p), "--sort", "rym")
        self.assertEqual(rows[0].listing_id, 1)
        self.assertEqual((rows[0].rym_rating, rows[0].rym_count), (3.9, 1234))
        self.assertEqual(rows[1].rym_rating, 2.5)
        rows = self.run_scan("--rym", "--rym-json", str(p), "--min-rym", "3")
        self.assertEqual([r.listing_id for r in rows], [1])

    def test_outputs(self):
        rows = self.run_scan("--rym")
        out = Path(self.tmp.name)
        ds.write_csv(rows, "EUR", out / "r.csv")
        ds.write_html(rows, "EUR", out / "r.html", "shop<script>")
        self.assertIn("listing_url", (out / "r.csv").read_text())
        h = (out / "r.html").read_text()
        self.assertIn("v-steal", h)
        self.assertNotIn("shop<script>", h)

    def test_helpers(self):
        self.assertEqual(ds.cond_code("Near Mint (NM or M-)"), "NM")
        self.assertEqual(ds.rym_key("https://rateyourmusic.com/release/album/x/y_z/"), "/release/album/x/y-z")
        self.assertEqual(ds.verdict_for(-0.2), "high")


if __name__ == "__main__":
    unittest.main()
