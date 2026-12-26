"""Per-request usage ledger and range aggregation for the usage page.

The lifetime counters (serve/totals.py) only keep cumulative sums. To show usage by day, model and API key like a
hosted platform, every finished request is appended as one JSON line to a monthly file in the usage folder
("<config dir>/usage/usage-YYYYMM.jsonl"). Reads skip torn or malformed lines, so an interrupted write costs at most
the last line.

    python -m unittest serve.tests.test_usage -v
"""
from __future__ import annotations

import bisect
import hashlib
import json
import math
import os
import threading
import time
from datetime import date, datetime, time as dtime, timedelta

from serve.totals import totals_cost

RANGES = ("today", "yesterday", "7d", "30d", "month", "lastmonth", "custom")
LEDGER_DIRNAME = "usage"
FIELDS = ("requests", "prompt", "reused", "output", "tokens", "cost_usd")


def key_id(api_key: str) -> str:
    """The label a request is recorded under: 'unset', or a short non-reversible fingerprint of the server key."""
    if not api_key:
        return "unset"
    return "key-" + hashlib.sha256(api_key.encode("utf-8")).hexdigest()[:8]


def usage_cost(prompt, reused, output, in_per_million=0, out_per_million=0,
               cache_write_per_million=None, cache_hit_per_million=None) -> float:
    """US dollars for one request, with the same rules as serve.totals.totals_cost."""
    return totals_cost({"prompt": prompt, "reused": reused, "written": output},
                       in_per_million, out_per_million, cache_write_per_million, cache_hit_per_million)


def ledger_dir_of(config: str | None, totals_file: str | None) -> str | None:
    """Where the usage ledger lives: <config dir>/usage, else <totals file dir>/usage. None: no ledger."""
    base = None
    if config:
        base = config
    elif totals_file and str(totals_file).lower() not in ("none", "off"):
        base = totals_file
    if not base:
        return None
    return os.path.join(os.path.dirname(os.path.abspath(base)), LEDGER_DIRNAME)


def _number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


class UsageLedger:
    """The sink every Service shares: appends finished requests to monthly JSONL files."""

    def __init__(self, directory: str | None, api_key: str = ""):
        self.directory = directory
        self.key = key_id(api_key)
        self._lock = threading.Lock()
        self._broken = False

    def append(self, rec: dict) -> None:
        """Write one finished request. A failure is printed once and disables the ledger for this process."""
        if not self.directory or self._broken:
            return
        t = float(rec.get("t") if _number(rec.get("t")) else time.time())
        line = json.dumps(dict(rec, t=t), ensure_ascii=False, separators=(",", ":")) + "\n"
        name = "usage-" + time.strftime("%Y%m", time.localtime(t)) + ".jsonl"
        path = os.path.join(self.directory, name)
        try:
            with self._lock:
                os.makedirs(self.directory, exist_ok=True)
                with open(path, "a", encoding="utf-8") as f:
                    f.write(line)
        except OSError as e:
            if not self._broken:
                self._broken = True
                print(f"[server] warning: could not write usage ledger to {self.directory}: {e}", flush=True)


def iter_records(directory: str | None):
    """Every well-formed record of the ledger, oldest month file first; malformed lines are skipped."""
    if not directory or not os.path.isdir(directory):
        return
    try:
        names = sorted(os.listdir(directory))
    except OSError:
        return
    for name in names:
        if not (name.startswith("usage-") and name.endswith(".jsonl")):
            continue
        try:
            with open(os.path.join(directory, name), "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(rec, dict) or not _number(rec.get("t")):
                        continue
                    if not (rec.get("model") is None or isinstance(rec.get("model"), str)):
                        continue
                    yield rec
        except OSError:
            continue


def _count(v) -> int:
    return max(int(v), 0) if _number(v) else 0


def _money(v) -> float:
    return float(v) if _number(v) else 0.0


def _midnight(d: date) -> float:
    return datetime.combine(d, dtime.min).timestamp()


def _parse_date(text: str | None, name: str) -> date:
    if not text:
        raise ValueError(f"{name}: a date YYYY-MM-DD is required for a custom range")
    try:
        return datetime.strptime(str(text), "%Y-%m-%d").date()
    except ValueError:
        raise ValueError(f"{name}: expected a date YYYY-MM-DD, not {text!r}") from None


def resolve_range(range_id: str | None, from_date: str | None = None, to_date: str | None = None,
                  now: float | None = None) -> dict:
    """The time window and bucket size of a preset or custom range, in local time.

    from is inclusive and to is exclusive. Ongoing presets (today, 7d, 30d, month) end at now; finished ones
    (yesterday, lastmonth) end at the next local midnight. Hour buckets for today/yesterday/a single custom day,
    day buckets otherwise."""
    now = time.time() if now is None else float(now)
    today = datetime.fromtimestamp(now).date()
    rid = range_id or "30d"
    bucket = "day"
    if rid == "today":
        start, end, bucket = today, now, "hour"
    elif rid == "yesterday":
        start, end, bucket = today - timedelta(days=1), _midnight(today), "hour"
    elif rid == "7d":
        start, end = today - timedelta(days=6), now
    elif rid == "30d":
        start, end = today - timedelta(days=29), now
    elif rid == "month":
        start, end = today.replace(day=1), now
    elif rid == "lastmonth":
        first = today.replace(day=1)
        start, end = (first - timedelta(days=1)).replace(day=1), first
    elif rid == "custom":
        start, end = _parse_date(from_date, "from"), _parse_date(to_date, "to")
        if start > end:
            raise ValueError("custom range: from must not be after to")
        if (end - start).days > 3660:
            raise ValueError("custom range: at most 10 years")
        bucket = "hour" if start == end else "day"
        end = end + timedelta(days=1)
    else:
        raise ValueError(f"range: expected one of {', '.join(RANGES)}, not {rid!r}")
    lo = _midnight(start)
    hi = float(end) if isinstance(end, float) else _midnight(end)
    end_dt = datetime.fromtimestamp(hi - 0.001) if hi > lo else datetime.fromtimestamp(lo)
    return {"id": rid, "from": lo, "to": hi, "from_date": start.isoformat(), "to_date": end_dt.date().isoformat(),
            "bucket": bucket, "tz_offset_min": int(datetime.fromtimestamp(now).astimezone().utcoffset().total_seconds() // 60)}


def _zero() -> dict:
    return {"requests": 0, "prompt": 0, "reused": 0, "output": 0, "tokens": 0, "cost_usd": 0.0}


def _add(acc: dict, prompt: int, reused: int, output: int, cost: float) -> None:
    acc["requests"] += 1
    acc["prompt"] += prompt
    acc["reused"] += reused
    acc["output"] += output
    acc["tokens"] += prompt + output
    acc["cost_usd"] += cost


def _rounded(acc: dict) -> dict:
    return {**acc, "cost_usd": round(acc["cost_usd"], 6)}


def _bucket_bounds(resolved: dict) -> list[tuple[float, float, str]]:
    """(start, end, label) of each bucket from the resolved range; buckets never start at or after to."""
    out: list[tuple[float, float, str]] = []
    lo, hi = resolved["from"], resolved["to"]
    if hi <= lo:                       # a range that just opened (at local midnight): one bucket, so the axis exists
        hi = lo + 1
    start = datetime.fromtimestamp(lo)
    if resolved["bucket"] == "hour":
        cur = start
        while cur.timestamp() < hi:
            nxt = (cur + timedelta(hours=1)).replace(minute=0, second=0, microsecond=0)
            out.append((cur.timestamp(), nxt.timestamp(), cur.strftime("%H:%M")))
            cur = nxt
    else:
        cur = start.replace(hour=0, minute=0, second=0, microsecond=0)
        while cur.timestamp() < hi:
            nxt = cur + timedelta(days=1)
            out.append((cur.timestamp(), nxt.timestamp(), cur.strftime("%m-%d")))
            cur = nxt
    return out


def ledger_totals(directory: str | None) -> dict:
    """All-time totals of the ledger itself (records only; lifetime files are separate)."""
    acc = _zero()
    for rec in iter_records(directory):
        _add(acc, _count(rec.get("prompt")), _count(rec.get("reused")), _count(rec.get("output")), _money(rec.get("cost_usd")))
    return _rounded(acc)


def query(directory: str | None, range_id: str | None = "30d", from_date: str | None = None,
          to_date: str | None = None, model: str | None = None, key: str | None = None,
          now: float | None = None, lifetime: dict | None = None) -> dict:
    """Usage over one time range, grouped by bucket and by model, with zero-filled series and filter options."""
    resolved = resolve_range(range_id, from_date, to_date, now=now)
    bounds = _bucket_bounds(resolved)
    starts = [b[0] for b in bounds]
    buckets = [{"start": s, "end": e, "label": label, **_zero()} for s, e, label in bounds]
    models: dict[str, dict] = {}
    want_model = model if model and model != "all" else None
    want_key = key if key and key != "all" else None
    all_models: set[str] = set()
    all_keys: set[str] = set()
    for rec in iter_records(directory):
        rec_model = rec.get("model") if isinstance(rec.get("model"), str) and rec.get("model") else "(unknown)"
        all_models.add(rec_model)
        rec_key = rec.get("key") if isinstance(rec.get("key"), str) and rec.get("key") else "unset"
        all_keys.add(rec_key)
        t = float(rec["t"])
        if not (resolved["from"] <= t < resolved["to"]):
            continue
        if want_model is not None and rec_model != want_model:
            continue
        if want_key is not None and rec_key != want_key:
            continue
        i = bisect.bisect_right(starts, t) - 1
        if i < 0 or i >= len(buckets):
            continue
        prompt, reused, output = _count(rec.get("prompt")), _count(rec.get("reused")), _count(rec.get("output"))
        reused = min(reused, prompt)
        cost = _money(rec.get("cost_usd"))
        _add(buckets[i], prompt, reused, output, cost)
        entry = models.get(rec_model)
        if entry is None:
            entry = models[rec_model] = {"model": rec_model, **_zero(), "buckets": [_zero() for _ in bounds]}
        _add(entry, prompt, reused, output, cost)
        _add(entry["buckets"][i], prompt, reused, output, cost)
    total = _zero()
    for b in buckets:
        for f in FIELDS:
            total[f] += b[f]
    model_rows = []
    for entry in sorted(models.values(), key=lambda m: (-m["cost_usd"], -m["requests"], m["model"])):
        row = {"model": entry["model"], **_rounded({f: entry[f] for f in FIELDS})}
        row["buckets"] = [{"start": s, **_rounded(b)} for s, b in zip(starts, entry["buckets"])]
        model_rows.append(row)
    for b in buckets:
        b.update(_rounded({f: b[f] for f in FIELDS}))
    if lifetime is None:
        lifetime = ledger_totals(directory)
    resolved_out = {k: resolved[k] for k in ("id", "from", "to", "from_date", "to_date", "bucket", "tz_offset_min")}
    return {
        "range": resolved_out,
        "totals": _rounded({f: total[f] for f in FIELDS}),
        "buckets": buckets,
        "models": model_rows,
        "options": {"models": sorted(all_models, key=str.lower), "keys": sorted(all_keys)},
        "lifetime": _rounded({f: lifetime.get(f, 0) for f in FIELDS}),
        "currency": "USD",
    }


def lifetime_from_services(services) -> dict | None:
    """All-history totals over the configured models' lifetime counters (None when there is nothing to read)."""
    acc = _zero()
    seen = set()
    for svc in services or []:
        account = getattr(svc, "accounting", svc)
        if id(account) in seen:
            continue
        seen.add(id(account))
        lock = getattr(account, "status_lock", None)
        try:
            if lock is not None:
                with lock:
                    snap = dict(getattr(account, "totals", {}) or {})
                    reqs = getattr(account, "requests_done", 0)
                    prices = (getattr(account, "cost_input_per_million", 0),
                              getattr(account, "cost_output_per_million", 0),
                              getattr(account, "cost_cache_write_per_million", None),
                              getattr(account, "cost_cache_hit_per_million", None))
            else:
                snap = dict(getattr(account, "totals", {}) or {})
                reqs = getattr(account, "requests_done", 0)
                prices = (0, 0, None, None)
        except Exception:
            continue
        prompt, reused, output = _count(snap.get("prompt")), _count(snap.get("reused")), _count(snap.get("written"))
        cost = totals_cost(snap, *prices)
        acc["requests"] += _count(reqs)
        acc["prompt"] += prompt
        acc["reused"] += min(reused, prompt)
        acc["output"] += output
        acc["tokens"] += prompt + output
        acc["cost_usd"] += _money(cost)
    if not seen:
        return None
    return _rounded(acc)