"""The per-request usage ledger and the /api/usage range aggregation."""
from __future__ import annotations

import json
import os
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from datetime import date, datetime, time as dtime, timedelta
from pathlib import Path

from serve.engine.mock import MockEngine
from serve.frontend import ChatTemplate
from serve.handler import serve
from serve.service import Service
from serve.usage import (UsageLedger, key_id, ledger_dir_of, ledger_totals, query, resolve_range,
                         usage_cost)
from serve.util.text import ByteTokenizer

TEMPLATE = Path(__file__).resolve().parents[1] / "chat_template.jinja"


def local_ts(y, m, d, hh=0, mm=0, ss=0):
    return datetime(y, m, d, hh, mm, ss).timestamp()


def midnight(d: date) -> float:
    return datetime.combine(d, dtime.min).timestamp()


class Ranges(unittest.TestCase):
    NOW = local_ts(2026, 12, 26, 15, 30)
    TODAY = date(2026, 12, 26)

    def test_presets_end_where_the_range_says(self):
        r = resolve_range("today", now=self.NOW)
        self.assertEqual((r["from"], r["to"], r["bucket"]), (midnight(self.TODAY), self.NOW, "hour"))
        self.assertEqual((r["from_date"], r["to_date"]), ("2026-12-26", "2026-12-26"))
        r = resolve_range("yesterday", now=self.NOW)
        self.assertEqual((r["from"], r["to"], r["bucket"]),
                         (midnight(date(2026, 12, 25)), midnight(self.TODAY), "hour"))
        self.assertEqual((r["from_date"], r["to_date"]), ("2026-12-25", "2026-12-25"))
        r = resolve_range("7d", now=self.NOW)
        self.assertEqual((r["from"], r["to"], r["bucket"]),
                         (midnight(date(2026, 12, 20)), self.NOW, "day"))
        self.assertEqual((r["from_date"], r["to_date"]), ("2026-12-20", "2026-12-26"))
        r = resolve_range("30d", now=self.NOW)
        self.assertEqual(r["from_date"], "2026-11-27")
        self.assertEqual(r["bucket"], "day")
        r = resolve_range("month", now=self.NOW)
        self.assertEqual((r["from"], r["to"]), (midnight(date(2026, 12, 1)), self.NOW))
        r = resolve_range("lastmonth", now=self.NOW)
        self.assertEqual((r["from"], r["to"], r["bucket"]),
                         (midnight(date(2026, 11, 1)), midnight(date(2026, 12, 1)), "day"))
        self.assertEqual((r["from_date"], r["to_date"]), ("2026-11-01", "2026-11-30"))
        self.assertEqual(r["tz_offset_min"], int(datetime.fromtimestamp(self.NOW).astimezone().utcoffset().total_seconds() // 60))

    def test_custom_dates_are_inclusive_local_days(self):
        r = resolve_range("custom", "2026-12-01", "2026-12-03", now=self.NOW)
        self.assertEqual((r["from"], r["to"], r["bucket"]),
                         (midnight(date(2026, 12, 1)), midnight(date(2026, 12, 4)), "day"))
        self.assertEqual((r["from_date"], r["to_date"]), ("2026-12-01", "2026-12-03"))
        r = resolve_range("custom", "2026-12-01", "2026-12-01", now=self.NOW)
        self.assertEqual(r["bucket"], "hour")
        self.assertEqual(r["to"] - r["from"], 86400)

    def test_bad_ranges_raise_value_error(self):
        for args in (("bogus", None, None), ("custom", None, "2026-12-01"), ("custom", "2026-12-01", None),
                     ("custom", "2026-13-01", "2026-12-02"), ("custom", "2026-12-05", "2026-12-01")):
            with self.assertRaises(ValueError, msg=str(args)):
                resolve_range(*args, now=self.NOW)


class Ledger(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = temp.name

    def rec(self, t, model, prompt, reused, output, cost, key=""):
        return {"t": t, "model": model, "key": key or "unset", "path": "/v1/chat/completions",
                "finish": "stop", "prompt": prompt, "reused": reused, "output": output, "cost_usd": cost}

    def test_key_id_is_a_fingerprint_not_the_key(self):
        self.assertEqual(key_id(""), "unset")
        k = key_id("sk-secret-value")
        self.assertTrue(k.startswith("key-") and len(k) == 12)
        self.assertNotIn("secret", k)
        self.assertNotEqual(k, key_id("another"))
        self.assertEqual(k, key_id("sk-secret-value"))

    def test_ledger_dir_comes_from_config_or_totals_file(self):
        self.assertEqual(ledger_dir_of(os.path.join(self.dir, "basalt_config.json"), None),
                         os.path.join(self.dir, "usage"))
        self.assertEqual(ledger_dir_of(None, os.path.join(self.dir, "x.totals.json")),
                         os.path.join(self.dir, "usage"))
        self.assertIsNone(ledger_dir_of(None, None))
        self.assertIsNone(ledger_dir_of(None, "off"))

    def test_append_writes_month_files_and_skips_broken_lines(self):
        led = UsageLedger(self.dir, "secret")
        t = local_ts(2026, 12, 26, 12, 0)
        led.append(self.rec(t, "m1", 100, 80, 10, 0.001))
        led.append(self.rec(local_ts(2026, 11, 30, 23, 0), "m1", 50, 0, 5, 0.0001))
        files = sorted(f for f in os.listdir(self.dir) if f.endswith(".jsonl"))
        self.assertEqual(files, ["usage-202611.jsonl", "usage-202612.jsonl"])
        with open(os.path.join(self.dir, "usage-202612.jsonl"), "a", encoding="utf-8") as f:
            f.write("{\"t\": 1, \"model\": \"torn")
        self.assertEqual(ledger_totals(self.dir)["requests"], 2)
        self.assertEqual(ledger_totals(self.dir)["cost_usd"], 0.0011)

    def test_query_buckets_filters_and_options(self):
        led = UsageLedger(self.dir)
        now = local_ts(2026, 12, 26, 15, 30)
        d25 = local_ts(2026, 12, 25, 10, 0)
        d26a = local_ts(2026, 12, 26, 9, 0)
        d26b = local_ts(2026, 12, 26, 14, 15)
        old = local_ts(2026, 11, 1, 9, 0)
        led.append(self.rec(d25, "m1", 100, 80, 20, 0.01))
        led.append(self.rec(d26a, "m1", 200, 100, 50, 0.02, "key-aaaaaaaa"))
        led.append(self.rec(d26b, "m2", 10, 0, 5, 0.03, "key-bbbbbbbb"))
        led.append(self.rec(old, "m3", 1000, 0, 1, 0.04, "key-cccccccc"))
        led.rec = None

        out = query(self.dir, "7d", now=now)
        self.assertEqual(out["range"]["bucket"], "day")
        self.assertEqual(len(out["buckets"]), 7)
        self.assertEqual([b["label"] for b in out["buckets"]], ["12-20", "12-21", "12-22", "12-23", "12-24", "12-25", "12-26"])
        self.assertEqual(out["totals"], {"requests": 3, "prompt": 310, "reused": 180, "output": 75,
                                         "tokens": 385, "cost_usd": 0.06})
        by_day = {b["label"]: b for b in out["buckets"]}
        self.assertEqual(by_day["12-25"]["requests"], 1)
        self.assertEqual(by_day["12-26"]["requests"], 2)
        self.assertEqual(by_day["12-24"]["requests"], 0)
        self.assertEqual([m["model"] for m in out["models"]], ["m1", "m2"])   # equal cost: more requests first
        m1 = next(m for m in out["models"] if m["model"] == "m1")
        self.assertEqual((m1["requests"], m1["tokens"], m1["cost_usd"]), (2, 370, 0.03))
        self.assertEqual([b["tokens"] for b in m1["buckets"]], [0, 0, 0, 0, 0, 120, 250])
        self.assertEqual(out["options"]["models"], ["m1", "m2", "m3"])
        self.assertEqual(out["options"]["keys"], ["key-aaaaaaaa", "key-bbbbbbbb", "key-cccccccc", "unset"])
        self.assertEqual(out["lifetime"]["requests"], 4)

        only_m1 = query(self.dir, "7d", now=now, model="m1")
        self.assertEqual(only_m1["totals"]["requests"], 2)
        self.assertEqual(only_m1["options"]["models"], ["m1", "m2", "m3"])
        only_key = query(self.dir, "7d", now=now, key="key-bbbbbbbb")
        self.assertEqual((only_key["totals"]["requests"], only_key["models"][0]["model"]), (1, "m2"))
        self.assertEqual(query(self.dir, "7d", now=now, model="all", key="all")["totals"]["requests"], 3)

    def test_hour_buckets_for_today_and_partial_last_bucket(self):
        led = UsageLedger(self.dir)
        now = local_ts(2026, 12, 26, 2, 20)
        led.append(self.rec(local_ts(2026, 12, 26, 0, 30), "m1", 10, 0, 5, 0.01))
        led.append(self.rec(local_ts(2026, 12, 26, 2, 10), "m1", 20, 10, 5, 0.02))
        out = query(self.dir, "today", now=now)
        self.assertEqual(out["range"]["bucket"], "hour")
        self.assertEqual([b["label"] for b in out["buckets"]], ["00:00", "01:00", "02:00"])
        self.assertEqual([b["requests"] for b in out["buckets"]], [1, 0, 1])
        self.assertEqual(out["buckets"][-1]["end"] - out["buckets"][-1]["start"], 3600)
        self.assertEqual(out["totals"]["requests"], 2)

    def test_empty_ledger_still_zero_fills_and_uses_given_lifetime(self):
        out = query(os.path.join(self.dir, "missing"), "yesterday", now=local_ts(2026, 12, 26, 12, 0),
                    lifetime={"requests": 9, "prompt": 1, "reused": 0, "output": 2, "tokens": 3, "cost_usd": 4.5})
        self.assertEqual(len(out["buckets"]), 24)
        self.assertEqual(out["totals"]["requests"], 0)
        self.assertEqual(out["models"], [])
        self.assertEqual(out["lifetime"]["requests"], 9)
        self.assertEqual(out["lifetime"]["cost_usd"], 4.5)


class UsageHttp(unittest.TestCase):
    """A real chat request is recorded once and /api/usage reports it."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = os.path.join(temp.name, "usage")
        tok = ByteTokenizer()
        self.engine = MockEngine(tok, "Hello.")
        self.svc = Service(self.engine, tok, ChatTemplate.from_file(TEMPLATE))
        self.svc.cost_input_per_million = 1.0
        self.svc.cost_output_per_million = 4.0
        self.svc.cost_cache_hit_per_million = 0.02
        self.svc.usage = UsageLedger(self.dir)
        self.httpd = serve(self.svc, port=0)
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def request(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.base + path, data=data, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read()

    def test_finished_request_lands_in_the_ledger_and_api_reports_it(self):
        body = {"model": "basalt", "max_tokens": 20, "messages": [{"role": "user", "content": "hi"}]}
        _, raw = self.request("/v1/chat/completions", body)
        used = json.loads(raw)["usage"]
        cached = used["prompt_tokens_details"]["cached_tokens"]
        _, raw = self.request("/api/usage?range=today")
        out = json.loads(raw)
        self.assertEqual(out["currency"], "USD")
        self.assertEqual(out["range"]["bucket"], "hour")
        self.assertEqual(out["totals"]["requests"], 1)
        self.assertEqual(out["totals"]["prompt"], used["prompt_tokens"])
        self.assertEqual(out["totals"]["reused"], cached)
        self.assertEqual(out["totals"]["output"], used["completion_tokens"])
        self.assertEqual(out["totals"]["tokens"], used["prompt_tokens"] + used["completion_tokens"])
        expect = round(usage_cost(used["prompt_tokens"], cached, used["completion_tokens"], 1.0, 4.0, None, 0.02), 6)
        self.assertAlmostEqual(out["totals"]["cost_usd"], expect, places=6)
        self.assertEqual(len(out["models"]), 1)
        self.assertEqual(out["models"][0]["requests"], 1)
        self.assertEqual(out["models"][0]["cost_usd"], out["totals"]["cost_usd"])
        bucket = next(b for b in out["buckets"] if b["requests"])
        self.assertEqual(bucket["tokens"], out["totals"]["tokens"])
        self.assertEqual(out["options"]["keys"], ["unset"])
        self.assertEqual(out["lifetime"]["requests"], 1)
        self.assertEqual(out["lifetime"]["cost_usd"], out["totals"]["cost_usd"])

    def test_bad_range_is_a_400(self):
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.request("/api/usage?range=bogus")
        self.assertEqual(caught.exception.code, 400)
        caught.exception.close()
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.request("/api/usage?range=custom&from=2026-12-05&to=2026-12-01")
        self.assertEqual(caught.exception.code, 400)
        caught.exception.close()

    def test_usage_page_is_served(self):
        status, raw = self.request("/api-usage")
        self.assertEqual(status, 200)
        self.assertIn(b'id="view-usage"', raw)
        self.assertIn(b'web/usage.js', raw)


if __name__ == "__main__":
    unittest.main()