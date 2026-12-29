"""Console cache administration: per-profile disk conversation cache budget, TTL and clear.

Pure Python layer over the engine's on-disk conversation store (files `<identity>-<key>.bcs`,
block parts `<identity>-b<key>.bcs` and state parts `<identity>-s<key>.bcs`).  The engine itself has
no TTL for its disk tier and takes its byte budget at engine start, so this module
  * reads the configured budget from profiles.json (source of truth) and reports per-profile usage
  * writes a per-profile TTL (hours) into `<config dir>/cache-policy.json`
  * runs a background sweeper while the server runs: deletes expired conversations and enforces
    the configured budget (oldest first), then removes orphan part files
  * can clear one profile: through the loaded engine (CACHE CLEAR) when loaded, otherwise by files.
"""
from __future__ import annotations

import json
import os
import re
import struct
import threading
import time

POLICY_FILE = "cache-policy.json"
SWEEP_EVERY_S = 60.0
ORPHAN_AGE_S = 60
TMP_AGE_S = 3600
CONV_RE = re.compile(r"^([0-9a-f]{16})-([0-9a-f]{16})\.bcs$")
PART_RE = re.compile(r"^([0-9a-f]{16})-[bs]([0-9a-f]{16})\.bcs$")

_lock = threading.Lock()
_state = {"last": None, "ran": 0, "deleted_bytes": 0, "deleted_files": 0, "errors": []}
_thread = None


# ---------------------------------------------------------------------------------------------------- config
def _paths(shared):
    sv = getattr(shared, "settings_view", None) or {}
    cp = sv.get("config_path")
    if not cp:
        return None, None, None
    cp = os.path.abspath(cp)
    d = os.path.dirname(cp)
    return cp, d, os.path.join(d, "profiles.json")


def _read_json(path):
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            return json.load(f)
    except Exception:
        return None


def _write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def _policy_path(shared):
    _, d, _ = _paths(shared)
    return os.path.join(d, POLICY_FILE) if d else None


def policy(shared):
    p = _policy_path(shared)
    if not p:
        return {}
    j = _read_json(p)
    return j if isinstance(j, dict) else {}


def ttl_hours_of(shared, alias):
    v = policy(shared).get(alias)
    if isinstance(v, dict):
        v = v.get("ttl_hours")
    try:
        return float(v) if v is not None else 0.0
    except (TypeError, ValueError):
        return 0.0


def _models(shared):
    """Configured models: alias -> {alias, dir, budget_mib, label}."""
    cp, d, pp = _paths(shared)
    cfg = _read_json(cp) if cp else None
    prof = _read_json(pp) if pp else None
    by_id = {}
    if isinstance(prof, dict):
        for p in prof.get("profiles", []):
            if isinstance(p, dict) and p.get("id"):
                by_id[p["id"]] = p
    out = []
    for m in (cfg or {}).get("models", []):
        if not isinstance(m, dict):
            continue
        alias = m.get("alias") or os.path.basename(str(m.get("model") or "")) or "?"
        p = by_id.get(alias) or {}
        try:
            budget = int(p.get("diskCacheMiB", m.get("conversation-cache-disk-mib", 0)) or 0)
        except (TypeError, ValueError):
            budget = 0
        out.append({"alias": alias, "label": str(p.get("label") or ""),
                    "dir": str(m.get("conversation-cache-dir") or ""), "budget_mib": budget,
                    "has_profile": bool(p)})
    return out


def _loaded_aliases(router):
    out = set()
    try:
        for svc in getattr(router, "services", []):
            try:
                if svc.loaded():
                    out.add(svc.model)
            except Exception:
                pass
    except Exception:
        pass
    return out


# ---------------------------------------------------------------------------------------------------- files
def _scan(dirpath):
    """Files in the cache dir: (name, size, mtime) sorted by mtime ascending."""
    rows = []
    try:
        with os.scandir(dirpath) as it:
            for e in it:
                try:
                    if not e.is_file():
                        continue
                    st = e.stat()
                    rows.append((e.name, st.st_size, st.st_mtime))
                except OSError:
                    pass
    except OSError:
        return []
    rows.sort(key=lambda x: x[2])
    return rows


def _is_conv(name):
    return CONV_RE.match(name) is not None


def _is_part(name):
    return PART_RE.match(name) is not None


def _hex16(v):
    return "%016x" % (v & 0xFFFFFFFFFFFFFFFF)


def _conv_refs(path):
    """(identity, set of part names) a conversation file refers to; None when it cannot be read."""
    try:
        with open(path, "rb") as f:
            h = f.read(4096)
            if len(h) < 336 or h[:8] != b"BASALTCV":
                return None
            file_kind = struct.unpack_from("<I", h, 16)[0]
            if file_kind != 0:
                return None
            identity = struct.unpack_from("<Q", h, 24)[0]
            n_sections = struct.unpack_from("<I", h, 272)[0]
            table_offset = struct.unpack_from("<Q", h, 280)[0]
            if n_sections <= 0 or n_sections > 100000:
                return None
            f.seek(table_offset)
            tab = f.read(n_sections * 96)
            if len(tab) < n_sections * 96:
                return None
            refs = set()
            for i in range(n_sections):
                off = i * 96
                kind = struct.unpack_from("<I", tab, off)[0]
                if kind == 3:                      # kCheck: meta[2] = state key
                    key = struct.unpack_from("<q", tab, off + 32 + 16)[0]
                    refs.add("%s-s%s.bcs" % (_hex16(identity), _hex16(key)))
                elif kind == 4:                    # kRefs: block keys, uint64 each
                    so, sb = struct.unpack_from("<QQ", tab, off + 8)
                    if sb <= 0 or sb % 8:
                        continue
                    f.seek(so)
                    data = f.read(sb)
                    for j in range(0, len(data) - 7, 8):
                        key = struct.unpack_from("<Q", data, j)[0]
                        refs.add("%s-b%s.bcs" % (_hex16(identity), _hex16(key)))
            return identity, refs
    except Exception:
        return None


def _orphans(dirpath, rows):
    """Part files not referenced by any conversation, older than ORPHAN_AGE_S."""
    convs = [n for n, _s, _m in rows if _is_conv(n)]
    parts = [(n, m) for n, _s, m in rows if _is_part(n)]
    if not parts:
        return []
    if not convs:
        cutoff = time.time() - ORPHAN_AGE_S
        return [n for n, m in parts if m < cutoff]
    keep = set()
    ok = False
    for n in convs:
        r = _conv_refs(os.path.join(dirpath, n))
        if r is None:                     # unreadable file: be conservative, keep everything
            return []
        keep |= r[1]
        ok = True
    if not ok:
        return []
    cutoff = time.time() - ORPHAN_AGE_S
    return [n for n, m in parts if n not in keep and m < cutoff]


# ---------------------------------------------------------------------------------------------------- view
def view(router):
    shared = getattr(router, "shared", None)
    loaded = _loaded_aliases(router)
    profs = []
    for e in _models(shared):
        rows = _scan(e["dir"]) if e["dir"] else []
        used = sum(s for _n, s, _m in rows)
        nconv = sum(1 for n, _s, _m in rows if _is_conv(n))
        profs.append({**e, "used_bytes": used, "files": len(rows), "conversations": nconv,
                      "ttl_hours": ttl_hours_of(shared, e["alias"]), "loaded": e["alias"] in loaded})
    with _lock:
        sweep = dict(_state)
    return {"profiles": profs, "sweep": sweep, "interval_s": SWEEP_EVERY_S}


# ---------------------------------------------------------------------------------------------------- actions
def _find(shared, alias):
    for e in _models(shared):
        if e["alias"] == alias:
            return e
    return None


def set_ttl(shared, alias, hours):
    if not isinstance(hours, (int, float)) or isinstance(hours, bool) or hours != hours or hours < 0:
        raise ValueError("hours: a number of hours (0 = off)")
    if _find(shared, alias) is None:
        raise ValueError("model not found: %s" % alias)
    p = _policy_path(shared)
    if not p:
        raise ValueError("no config file: the policy cannot be stored")
    with _lock:
        cur = policy(shared)
        if hours and hours > 0:
            cur[alias] = {"ttl_hours": float(hours)}
        else:
            cur.pop(alias, None)
        _write_json(p, cur)
    return {"status": "ok", "model": alias, "ttl_hours": float(hours or 0)}


def _write_budget(shared, alias, mib):
    cp, d, pp = _paths(shared)
    if not cp:
        raise ValueError("no config file")
    cfg = _read_json(cp)
    for m in (cfg or {}).get("models", []):
        if isinstance(m, dict) and m.get("alias") == alias:
            m["conversation-cache-disk-mib"] = int(mib)
    _write_json(cp, cfg)
    prof = _read_json(pp) if pp else None
    if isinstance(prof, dict):
        for p in prof.get("profiles", []):
            if isinstance(p, dict) and p.get("id") == alias:
                p["diskCacheMiB"] = int(mib)
        _write_json(pp, prof)


def _delete(names, dirpath):
    freed = 0
    for n in names:
        path = os.path.join(dirpath, n)
        try:
            sz = os.path.getsize(path)
            os.remove(path)
            freed += sz
        except OSError:
            pass
    return freed


def _prune(dirpath, rows, now, ttl_hours=0.0, budget_bytes=None):
    """Delete expired/oldest conversation files; then orphan parts. Returns (deleted_files, freed_bytes, kept_used)."""
    convs = [(n, s, m) for n, s, m in rows if _is_conv(n)]
    dead = set()
    if ttl_hours and ttl_hours > 0:
        cutoff = now - ttl_hours * 3600.0
        dead |= {n for n, _s, m in convs if m < cutoff}
    total = sum(s for _n, s, _m in rows)
    if budget_bytes is not None and budget_bytes >= 0 and total > budget_bytes:
        for n, s, m in convs:
            if total <= budget_bytes:
                break
            if n in dead:
                continue
            dead.add(n)
            total -= s
    freed = _delete(sorted(dead), dirpath) if dead else 0
    rows2 = _scan(dirpath)
    orph = _orphans(dirpath, rows2)
    freed2 = _delete(orph, dirpath) if orph else 0
    left = _scan(dirpath)
    return len(dead) + len(orph), freed + freed2, sum(s for _n, s, _m in left)


def set_budget(router, alias, mib, confirm=False):
    shared = getattr(router, "shared", None)
    e = _find(shared, alias)
    if e is None:
        raise ValueError("model not found: %s" % alias)
    if isinstance(mib, bool) or not isinstance(mib, int) or mib < 0:
        raise ValueError("mib: a whole number of MiB (0 = no disk cache)")
    rows = _scan(e["dir"]) if e["dir"] else []
    used = sum(s for _n, s, _m in rows)
    want = mib * 1048576
    if want < used and not confirm:
        return {"status": "need_confirm", "model": alias, "used_bytes": used, "budget_mib": mib,
                "to_free_bytes": used - want, "would_evict": True}
    _write_budget(shared, alias, mib)
    result = {"status": "ok", "model": alias, "budget_mib": mib, "used_bytes": used}
    if want < used:
        n, freed, left = _prune(e["dir"], rows, time.time(), budget_bytes=want)
        result.update(deleted_files=n, freed_bytes=freed, used_after=left)
    return result


def clear(router, alias, confirm=False):
    shared = getattr(router, "shared", None)
    e = _find(shared, alias)
    if e is None:
        raise ValueError("model not found: %s" % alias)
    rows = _scan(e["dir"]) if e["dir"] else []
    used = sum(s for _n, s, _m in rows)
    if not confirm:
        return {"status": "need_confirm", "model": alias, "used_bytes": used, "files": len(rows)}
    svc = None
    try:
        svc = router.service_for(alias)
    except Exception:
        svc = None
    out = {"status": "ok", "model": alias, "used_bytes": used}
    done = False
    if svc is not None:
        try:
            if svc.loaded():
                got = svc.clear_cache()          # engine: clears RAM parked + the disk tier
                out["engine"] = got if isinstance(got, dict) else {"cleared": True}
                done = True
        except Exception as err:
            out["engine_error"] = str(err)[:200]
    if not done:
        names = [n for n, _s, _m in rows]
        freed = _delete(names, e["dir"]) if e["dir"] else 0
        out.update(deleted_files=len(names), freed_bytes=freed, used_after=0)
    else:
        left = _scan(e["dir"])
        out["used_after"] = sum(s for _n, s, _m in left)
    return out


# ---------------------------------------------------------------------------------------------------- sweeper
def sweep_once(router):
    shared = getattr(router, "shared", None)
    now = time.time()
    tot_files = tot_bytes = 0
    errs = []
    for e in _models(shared):
        try:
            ttl = ttl_hours_of(shared, e["alias"])
            budget = e["budget_mib"] * 1048576 if e["budget_mib"] > 0 else None
            if not e["dir"] or (not ttl and budget is None):
                continue
            rows = _scan(e["dir"])
            used = sum(s for _n, s, _m in rows)
            if rows and ((ttl and ttl > 0) or (budget is not None and used > budget)):
                n, freed, left = _prune(e["dir"], rows, now, ttl_hours=ttl, budget_bytes=budget)
                tot_files += n
                tot_bytes += freed
        except Exception as err:
            errs.append("%s: %s" % (e["alias"], err))
    with _lock:
        _state["last"] = now
        _state["ran"] = _state.get("ran", 0) + 1
        _state["deleted_files"] = tot_files
        _state["deleted_bytes"] = tot_bytes
        _state["errors"] = errs[:5]
    return {"deleted_files": tot_files, "deleted_bytes": tot_bytes, "errors": errs}


def start_sweeper(router, every=SWEEP_EVERY_S):
    global _thread
    if _thread is not None:
        return

    def loop():
        time.sleep(min(10.0, every))
        while True:
            try:
                sweep_once(router)
            except Exception:
                pass
            time.sleep(every)

    _thread = threading.Thread(target=loop, name="cache-sweeper", daemon=True)
    _thread.start()

