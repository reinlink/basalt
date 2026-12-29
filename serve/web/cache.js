"use strict";
/* The Cache view: per-profile disk conversation-cache usage, TTL and budget (api/cache). Registers with shell.js as
   BTViews.cache. TTL sweeps run only while the server runs; the budget edit asks again when it would delete data. */
(globalThis.BTViews ??= {}).cache = (() => {
  const host = () => document.querySelector("#view-cache");
  const zh = () => String(BTI18N.lang || "en").toLowerCase().startsWith("zh");
  const L = (z, e) => (zh() ? z : e);
  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ESC[c]);
  const gib = b => (Number(b || 0) / 1073741824).toFixed(2) + " GiB";
  const fmtInt = v => (typeof v === "number" ? BTI18N.num(Math.round(v)) : "-");
  let active = false, bound = false, timer = 0, seq = 0, data = null, failure = null;
  let msg = {};                       // per-alias last action result text
  const t = (k, p) => BTI18N.t(k, p);

  function headers() {
    const k = BTLock.key();
    return k ? { Authorization: "Bearer " + k, "x-api-key": k } : {};
  }
  async function api(path, body) {
    const opt = { cache: "no-store", headers: { ...headers() } };
    if (body !== undefined) {
      opt.method = "POST";
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    const res = await fetch(path, opt);
    let j = null;
    try { j = await res.json(); } catch (_) { j = null; }
    if (res.status === 401) { BTLock.show(!!BTLock.key()); throw new Error("401"); }
    if (!res.ok) throw new Error((j && j.error && j.error.message) || ("HTTP " + res.status));
    return j || {};
  }

  function card(p) {
    const used = Number(p.used_bytes || 0), bud = Number(p.budget_mib || 0) * 1048576;
    const pct = bud > 0 ? Math.min(100, Math.round(used * 100 / bud)) : (used > 0 ? 100 : 0);
    const alias = esc(p.alias);
    const badge = p.loaded
      ? '<span style="font-size:12px;padding:1px 6px;border-radius:6px;background:var(--accent,#3b6ea5);color:#fff">' + L("已加载", "loaded") + '</span>'
      : '<span style="font-size:12px;padding:1px 6px;border-radius:6px;background:#666">' + L("未加载", "unloaded") + '</span>';
    const m = msg[p.alias] ? '<div style="margin-top:6px;font-size:12px;opacity:.85">' + esc(msg[p.alias]) + '</div>' : "";
    return '<section data-alias="' + alias + '" style="border:1px solid var(--line,#3a3a3a);border-radius:10px;padding:14px 16px;margin:0 0 12px">'
      + '<div style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap"><b>' + esc(p.label || p.alias) + '</b><code>' + alias + '</code> ' + badge + '</div>'
      + '<div style="margin-top:6px">' + L("已用", "Used") + ' <b>' + gib(used) + '</b> / ' + L("预算", "budget") + ' <b>' + gib(bud) + '</b> '
      + '<span style="opacity:.7">(' + fmtInt(p.conversations) + ' ' + L("个对话", "conversations") + ', ' + fmtInt(p.files) + ' ' + L("个文件", "files") + ')</span></div>'
      + '<div style="height:8px;background:#444;border-radius:4px;margin:8px 0;overflow:hidden"><div style="height:100%;width:' + pct + '%;background:var(--accent,#4b8bbe)"></div></div>'
      + '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:6px">'
      + '<label>' + L("最大缓存预算 (MiB)", "Budget (MiB)") + '</label><input data-f="mib" type="number" min="0" step="1024" value="' + (Number(p.budget_mib) || 0) + '" style="width:110px">'
      + '<button type="button" class="btn q" data-act="budget">' + L("保存预算", "Save budget") + '</button>'
      + '<button type="button" class="btn q" data-act="clear" style="margin-left:8px">' + L("清空该档缓存", "Clear this cache") + '</button>'
      + '</div>'
      + '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:8px">'
      + '<label>' + L("历史 KV 死亡时间 (小时，0 = 不清理)", "KV TTL (hours, 0 = off)") + '</label><input data-f="ttl" type="number" min="0" step="1" value="' + (Number(p.ttl_hours) || 0) + '" style="width:110px">'
      + '<button type="button" class="btn q" data-act="ttl">' + L("保存 TTL", "Save TTL") + '</button>'
      + '</div>' + m + '</section>';
  }

  function draw() {
    const el = host(); if (!el) return;
    const head = '<div style="max-width:980px;margin:0 auto;padding:20px 16px;font-size:14px">'
      + '<h1 style="font-size:20px;margin:0 0 4px">' + L("缓存管理", "Cache") + '</h1>'
      + '<p style="opacity:.7;margin:0 0 14px">' + L("每个档位的磁盘历史 KV 缓存：用量、预算、过期时间与清空。自动清理只在服务开启时运行。", "Disk KV cache per profile: usage, budget, TTL and clear. Automatic cleanup runs only while the server is up.") + '</p>';
    if (failure) {
      el.innerHTML = head + '<div style="color:#d66">' + esc(failure) + '</div></div>';
      return;
    }
    if (!data) { el.innerHTML = head + '<div style="opacity:.7">' + L("加载中…", "Loading…") + '</div></div>'; return; }
    const sw = data.sweep || {};
    const foot = '<p style="opacity:.6;font-size:12px;margin-top:14px">' + L("上次清理：", "Last sweep: ")
      + (sw.last ? new Date(sw.last * 1000).toLocaleString() : L("尚未运行", "not yet")) + ' · '
      + L("本轮删除 ", "this run deleted ") + fmtInt(sw.deleted_files || 0) + ' ' + L("个文件 ", "files ") + gib(sw.deleted_bytes || 0)
      + ' · ' + L("间隔 ", "every ") + (data.interval_s || 60) + ' s</p>';
    const list = (data.profiles || []).map(card).join("");
    el.innerHTML = head + list + foot + '</div>';
  }

  async function load() {
    clearTimeout(timer); timer = 0;
    if (!active) return;
    const mine = ++seq;
    try {
      const j = await api("api/cache");
      if (!active || mine !== seq) return;
      data = j; failure = null; draw();
    } catch (err) {
      if (!active || mine !== seq) return;
      failure = (err && err.message) || String(err);
      draw();
    }
    if (active && mine === seq) timer = setTimeout(load, 15000);
  }

  function say(alias, text) { msg[alias] = text; draw(); }

  async function onClick(e) {
    const b = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
    if (!b) return;
    const cardEl = b.closest("[data-alias]");
    if (!cardEl) return;
    const alias = cardEl.getAttribute("data-alias");
    const act = b.getAttribute("data-act");
    const mibEl = cardEl.querySelector('[data-f="mib"]'), ttlEl = cardEl.querySelector('[data-f="ttl"]');
    try {
      if (act === "budget") {
        const mib = parseInt(mibEl && mibEl.value, 10);
        if (!Number.isFinite(mib) || mib < 0) { say(alias, L("预算必须是非负整数 MiB", "budget must be whole MiB (0 or more)")); return; }
        let out = await api("api/cache/budget", { model: alias, mib });
        if (out.status === "need_confirm") {
          const q = L("新预算 " + mib + " MiB 小于已存数据 " + gib(out.used_bytes) + "，需要删除最古老的约 " + gib(out.to_free_bytes) + " 数据。继续？",
                      "Budget " + mib + " MiB is below the " + gib(out.used_bytes) + " stored: about " + gib(out.to_free_bytes) + " of the oldest data will be deleted. Continue?");
          if (!window.confirm(q)) { say(alias, L("已取消，未改动。", "Cancelled, nothing changed.")); return; }
          out = await api("api/cache/budget", { model: alias, mib, confirm: true });
        }
        say(alias, L("已保存预算 " + mib + " MiB" + (out.deleted_files ? "；删除了 " + out.deleted_files + " 个文件，释放 " + gib(out.freed_bytes) : "") + "。", "Budget saved: " + mib + " MiB" + (out.deleted_files ? "; deleted " + out.deleted_files + " files, freed " + gib(out.freed_bytes) : "") + "."));
        load();
      } else if (act === "ttl") {
        const hours = parseFloat(ttlEl && ttlEl.value);
        if (!Number.isFinite(hours) || hours < 0) { say(alias, L("死亡时间必须是非负数小时", "TTL must be hours (0 = off)")); return; }
        await api("api/cache/ttl", { model: alias, hours });
        say(alias, hours > 0 ? L("已设置死亡时间 " + hours + " 小时（服务开启时检查，每小时以内的粒度按分钟扫描）。", "TTL set to " + hours + " h (checked while the server runs).")
                             : L("已关闭该档的自动过期清理。", "TTL off for this profile."));
        load();
      } else if (act === "clear") {
        const q = L("确定清空「" + alias + "」的全部缓存（磁盘历史上 KV 会话，已加载时也会清空其内存中的停放对话）？此操作不可撤销。",
                    "Clear all cached conversations of " + alias + " (disk, and its parked RAM conversations when loaded)? This cannot be undone.");
        if (!window.confirm(q)) { say(alias, L("已取消。", "Cancelled.")); return; }
        const out = await api("api/cache/clear", { model: alias, confirm: true });
        say(alias, L("已清空。", "Cleared.") + (out.used_after !== undefined ? " " + L("剩余 ", "left ") + gib(out.used_after) : ""));
        load();
      }
    } catch (err) {
      say(alias, L("失败：", "failed: ") + ((err && err.message) || String(err)));
    }
  }

  function init() {
    if (bound) return;
    const el = host(); if (!el || !el.addEventListener) return;
    el.addEventListener("click", onClick);
    bound = true;
  }
  BTI18N.onChange(() => { if (active) draw(); });

  function start() { active = true; init(); draw(); load(); }
  function stop() { active = false; ++seq; if (timer) { clearTimeout(timer); timer = 0; } }
  function unlocked() { if (active) load(); }
  return { start, stop, unlocked };
})();
