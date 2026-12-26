"use strict";
/* The Usage view: spend, API requests and tokens from api/usage, drawn as a lifetime card, three summary cards, a
   switchable main bar chart and one pair of small charts per model. Registers with shell.js as BTViews.usage; start()/stop()
   own the 30 s poll and the in-flight guard, and every string is read through BTI18N at draw time so a language switch
   redraws in place from the state already held. */
(globalThis.BTViews ??= {}).usage = (() => {
const $ = s => document.querySelector(s);
const t = (k, p) => BTI18N.t(k, p);
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ESC[c]);
const num = v => typeof v === "number" && Number.isFinite(v);
const n0 = v => num(v) ? v : 0;
const p2 = n => String(n).padStart(2, "0");
const usd = v => {
  const K = globalThis.BTConsoleKit;
  if (K && K.usd) return K.usd(v);
  if (!num(v) || v === 0) return "$0";
  return v < 0.01 ? "$" + v.toFixed(4) : v < 1 ? "$" + v.toFixed(3) : v < 100 ? "$" + v.toFixed(2) : "$" + BTI18N.num(v, 2);
};
const fmtInt = v => num(v) ? BTI18N.num(Math.round(v)) : "-";
const trim0 = s => s.indexOf(".") < 0 ? s : s.replace(/0+$/, "").replace(/\.$/, "");
const compact = v => {
  const a = Math.abs(v);
  if (a >= 1e9) return trim0((v / 1e9).toFixed(1)) + "B";
  if (a >= 1e6) return trim0((v / 1e6).toFixed(1)) + "M";
  if (a >= 1e3) return trim0((v / 1e3).toFixed(1)) + "k";
  return String(Math.round(v));
};

const POLL_MS = 30000;
const RANGES = ["today", "yesterday", "7d", "30d", "month", "lastmonth", "custom"];
const RANGE_KEY = { today: 'usage.rangeToday', yesterday: 'usage.rangeYesterday', "7d": 'usage.range7d', "30d": 'usage.range30d', month: 'usage.rangeMonth', lastmonth: 'usage.rangeLastMonth', custom: 'usage.rangeCustom' };
const METRICS = ["cost", "requests", "tokens"];
const METRIC_KEY = { cost: 'usage.metricCost', requests: 'usage.metricRequests', tokens: 'usage.metricTokens' };
const METRIC_COLOR = { cost: "var(--accent)", requests: "#6E9CC9", tokens: "#A6C8EC" };

let active = false, bound = false;
let seq = 0, timer = 0;
let range = "30d", model = "", keyId = "", from = "", to = "";
let metric = "cost";
let data = null, failure = null, loading = false, invalid = false;
let updated = 0;
let charts = {}, hovered = null, tipEl = null, tipKey = "", pointerAt = null;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const valueText = (m, v) => m === "cost" ? usd(v) : fmtInt(v);
const TOKEN_SWATCH = { cached: "#A6C8EC", miss: "#6E9CC9", output: "#4F77C9" };

/* ---------- local time helpers (the server says how far local time is from UTC; never guess with the browser clock) ---------- */
const tzOffset = () => {
  const r = data && data.range;
  if (r && num(r.tz_offset_min)) return r.tz_offset_min;
  return -new Date().getTimezoneOffset();
};
const tzLabel = m => {
  const v = Math.round(n0(m)), a = Math.abs(v);
  return "UTC" + (v >= 0 ? "+" : "-") + p2(Math.floor(a / 60)) + ":" + p2(a % 60);
};
const local = (ts, tz) => {
  const d = new Date(Math.round((ts + tz * 60) * 1000));
  return { y: d.getUTCFullYear(), m: p2(d.getUTCMonth() + 1), d: p2(d.getUTCDate()), h: p2(d.getUTCHours()), mi: p2(d.getUTCMinutes()) };
};
const isoDate = (ts, tz) => {
  if (!num(ts)) return "";
  const p = local(ts, tz);
  return p.y + "-" + p.m + "-" + p.d + " " + p.h + ":" + p.mi;
};
const ymd = d => d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate());
const customOk = () => /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && from <= to;

/* ---------- values ---------- */
const metricValue = (b, m) => m === "cost" ? n0(b.cost_usd) : m === "requests" ? n0(b.requests) : n0(b.tokens);
const metricText = (m, v) => m === "cost" ? usd(v) : m === "requests" ? fmtInt(v) + " " + t('usage.unitRequests') : fmtInt(v);
const hasAny = d => {
  const tot = d.totals || {};
  if (n0(tot.requests) || n0(tot.tokens) || n0(tot.cost_usd)) return true;
  if (Array.isArray(d.models) && d.models.length) return true;
  return Array.isArray(d.buckets) && d.buckets.some(b => n0(b.requests) || n0(b.tokens) || n0(b.cost_usd) || n0(b.prompt) || n0(b.output));
};

/* ---------- chart scales ---------- */
function niceMax(v, m, steps) {
  if (!(v > 0)) return steps;
  if (m === "requests") return Math.max(steps, Math.ceil(v / steps) * steps);
  const raw = v / steps, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  const mult = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return mult * p * steps;
}
function tickLabel(v, m, step) {
  if (m === "cost") {
    if (!(v > 0)) return "$0";
    if (v < 100) {
      const digits = num(step) && step > 0 ? Math.max(2, Math.ceil(-Math.log10(step)) + 1) : 4;
      return "$" + trim0(v.toFixed(Math.min(8, digits)));
    }
    return "$" + BTI18N.num(Math.round(v));
  }
  if (m === "requests") return BTI18N.num(Math.round(v));
  return Math.abs(v) >= 1000 ? compact(v) : trim0(String(+v.toFixed(2)));
}
function picks(n, count) {
  if (n <= 0) return [];
  if (n <= count) return Array.from({ length: n }, (_, i) => i);
  const out = [];
  for (let k = 0; k < count; k++) { const i = Math.round(k * (n - 1) / (count - 1)); if (!out.includes(i)) out.push(i); }
  return out;
}
function bucketDate(b, tz) {
  const hr = num(b.start) && num(b.end) ? (b.end - b.start) <= 5400 : !!(data && data.range && data.range.bucket === "hour");
  if (num(b.start)) { const p = local(b.start, tz); return hr ? p.y + "-" + p.m + "-" + p.d + " " + p.h + ":00" : p.y + "-" + p.m + "-" + p.d; }
  return typeof b.label === "string" ? b.label : "";
}
function bucketLabel(b, tz) {
  if (typeof b.label === "string" && b.label) return b.label;
  if (!num(b.start)) return "";
  const p = local(b.start, tz);
  const hr = num(b.end) ? (b.end - b.start) <= 5400 : !!(data && data.range && data.range.bucket === "hour");
  return hr ? p.h + ":00" : p.m + "-" + p.d;
}

/* ---------- chart geometry (shared by the SVG builders and the hover overlay) ---------- */
function geom(list, m, o, kind) {
  const w = o.w, h = o.h, mL = o.ml, mR = o.mr, mT = o.mt, mB = o.mb;
  const plotW = w - mL - mR, plotH = h - mT - mB;
  const vals = list.map(b => Math.max(0, metricValue(b, m)));
  const steps = kind === "area" ? 2 : (o.steps || 4);
  const max = niceMax(vals.reduce((a, v) => Math.max(a, v), 0), m, steps);
  return { kind, w, h, mL, mR, mT, mB, plotW, plotH, n: list.length, vals, steps, max,
    metric: m, list, main: !!o.main, models: o.models || null, model: o.model || null, mini: o.mini || null };
}

/* ---------- SVG: bars (main chart and the tokens mini chart) ---------- */
function barSvg(list, m, o) {
  const g = geom(list, m, o, "bar"), W = g.w, H = g.h, mL = g.mL, mR = g.mR, mT = g.mT, mB = g.mB;
  const plotW = g.plotW, plotH = g.plotH, n = g.n, vals = g.vals, steps = g.steps, max = g.max;
  const tz = tzOffset(), color = o.color || METRIC_COLOR[m], gid = o.gid;
  let s = `<svg class="usage-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.label || "")}" preserveAspectRatio="xMidYMid meet">`
    + `<defs><linearGradient id="${esc(gid)}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity="0.95"/><stop offset="1" stop-color="${color}" stop-opacity="0.45"/></linearGradient></defs>`;
  for (let i = 0; i <= steps; i++) {
    const v = max * i / steps, y = mT + plotH - (max > 0 ? (v / max) * plotH : 0);
    s += `<line x1="${mL}" y1="${y.toFixed(2)}" x2="${W - mR}" y2="${y.toFixed(2)}" stroke="var(--line)" stroke-width="1"/>`
      + `<text class="usage-tick" x="${mL - 8}" y="${(y + 3.5).toFixed(2)}" text-anchor="end">${esc(tickLabel(v, m, max / steps))}</text>`;
  }
  const slot = n > 0 ? plotW / n : plotW;
  const bw = n > 0 ? Math.min(Math.max(2, slot * 0.64), 44) : 0;
  for (let i = 0; i < n; i++) {
    const v = vals[i], h = max > 0 ? v / max * plotH : 0, x0 = mL + i * slot;
    if (h > 0) {
      const bh = Math.max(h, 1.5), y = mT + plotH - bh, x = x0 + (slot - bw) / 2;
      s += `<rect class="usage-bar" x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${bw.toFixed(2)}" height="${bh.toFixed(2)}" rx="${Math.min(2, bw / 2).toFixed(2)}" fill="url(#${esc(gid)})"/>`;
    }
  }
  for (const i of picks(n, o.xlabels || 6)) {
    const anchor = n > 1 && i === 0 ? "start" : n > 1 && i === n - 1 ? "end" : "middle";
    const x = anchor === "start" ? mL + i * slot : anchor === "end" ? mL + (i + 1) * slot : mL + i * slot + slot / 2;
    s += `<text class="usage-tick usage-xtick" x="${x.toFixed(2)}" y="${H - 8}" text-anchor="${anchor}">${esc(bucketLabel(list[i], tz))}</text>`;
  }
  if (o.empty) s += `<text class="usage-empty-txt" x="${(mL + plotW / 2).toFixed(2)}" y="${(mT + plotH / 2).toFixed(2)}" text-anchor="middle">${esc(t('usage.emptyChart'))}</text>`;
  s += `<line class="usage-guide" x1="${mL}" y1="${mT}" x2="${mL}" y2="${(mT + plotH).toFixed(2)}" vector-effect="non-scaling-stroke"/>`
    + `<rect class="usage-hit" x="0" y="0" width="${W}" height="${H}" fill="transparent" pointer-events="all"/></svg>`;
  return s;
}

/* ---------- SVG: line and area (the requests mini chart) ---------- */
function areaSvg(list, m, o) {
  const g = geom(list, m, o, "area"), W = g.w, H = g.h, mL = g.mL, mR = g.mR, mT = g.mT, mB = g.mB;
  const plotW = g.plotW, plotH = g.plotH, n = g.n, vals = g.vals, steps = g.steps, max = g.max;
  const tz = tzOffset(), color = o.color || "#6E9CC9", gid = o.gid;
  let s = `<svg class="usage-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.label || "")}" preserveAspectRatio="xMidYMid meet">`
    + `<defs><linearGradient id="${esc(gid)}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity="0.5"/><stop offset="1" stop-color="${color}" stop-opacity="0.04"/></linearGradient></defs>`;
  for (let i = 0; i <= steps; i++) {
    const v = max * i / steps, y = mT + plotH - (max > 0 ? (v / max) * plotH : 0);
    s += `<line x1="${mL}" y1="${y.toFixed(2)}" x2="${W - mR}" y2="${y.toFixed(2)}" stroke="var(--line)" stroke-width="1"/>`
      + `<text class="usage-tick" x="${mL - 8}" y="${(y + 3.5).toFixed(2)}" text-anchor="end">${esc(tickLabel(v, m, max / steps))}</text>`;
  }
  const xAt = i => mL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const yAt = v => mT + plotH - (max > 0 ? (Math.min(v, max) / max) * plotH : 0);
  if (n > 0) {
    const pts = vals.map((v, i) => xAt(i).toFixed(2) + "," + yAt(v).toFixed(2));
    const base = (mT + plotH).toFixed(2);
    s += `<polygon class="usage-area" points="${xAt(0).toFixed(2)},${base} ${pts.join(" ")} ${xAt(n - 1).toFixed(2)},${base}" fill="url(#${esc(gid)})"/>`
      + `<polyline class="usage-line" points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`
      + `<circle class="usage-dot" cx="${xAt(0).toFixed(2)}" cy="${(mT + plotH).toFixed(2)}" r="4" fill="${color}" stroke="var(--fg)" stroke-width="1.2"/>`;
  }
  for (const i of picks(n, o.xlabels || 4)) {
    const anchor = n > 1 && i === 0 ? "start" : n > 1 && i === n - 1 ? "end" : "middle";
    s += `<text class="usage-tick usage-xtick" x="${xAt(i).toFixed(2)}" y="${H - 8}" text-anchor="${anchor}">${esc(bucketLabel(list[i], tz))}</text>`;
  }
  if (o.empty) s += `<text class="usage-empty-txt" x="${(mL + plotW / 2).toFixed(2)}" y="${(mT + plotH / 2).toFixed(2)}" text-anchor="middle">${esc(t('usage.emptyChart'))}</text>`;
  s += `<line class="usage-guide" x1="${mL}" y1="${mT}" x2="${mL}" y2="${(mT + plotH).toFixed(2)}" vector-effect="non-scaling-stroke"/>`
    + `<rect class="usage-hit" x="0" y="0" width="${W}" height="${H}" fill="transparent" pointer-events="all"/></svg>`;
  return s;
}

/* ---------- hover: a thin guide line, a dot on the line chart, and an instant detail box ---------- */
function ensureTip() {
  if (tipEl) return tipEl;
  if (typeof document === "undefined" || !document.body || !document.createElement) return null;
  const el = document.createElement("div");
  el.className = "usage-tipbox";
  el.setAttribute("role", "status");
  el.hidden = true;
  if (document.body.appendChild) document.body.appendChild(el);
  tipEl = el;
  return el;
}
function tipRow(label, value, swatch) {
  return `<div class="usage-tip-row${swatch ? "" : " nosw"}">${swatch ? `<i class="usage-tip-sw" style="background:${esc(swatch)}"></i>` : ""}`
    + `<span class="usage-tip-lab">${esc(label)}</span><span class="usage-tip-val">${esc(value)}</span></div>`;
}
function tipHtml(g, i) {
  const b = g.list[i] || {};
  const tz = tzOffset(), date = esc(bucketDate(b, tz));
  const head = right => `<div class="usage-tip-head"><span class="usage-tip-date">${date}</span>`
    + (right != null ? `<span class="usage-tip-total">${esc(right)}</span>` : "") + "</div>";
  if (g.main) {
    const metric = g.metric, sw = METRIC_COLOR[metric];
    let rows = "";
    for (const m of (g.models || [])) {
      const mb = Array.isArray(m.buckets) ? m.buckets[i] : null;
      if (!mb) continue;
      if (!(n0(mb.requests) > 0 || metricValue(mb, metric) > 0)) continue;
      rows += tipRow(String(m.model ?? ""), valueText(metric, metricValue(mb, metric)), sw);
    }
    return head(valueText(metric, metricValue(b, metric))) + rows;
  }
  if (g.mini === "requests") {
    return head(null) + tipRow(t('usage.ttRequests'), fmtInt(n0(b.requests)), null);
  }
  const prompt = n0(b.prompt), reused = Math.min(n0(b.reused), prompt), output = n0(b.output);
  return head(fmtInt(n0(b.tokens)))
    + tipRow(t('usage.ttCachedInput'), fmtInt(reused), TOKEN_SWATCH.cached)
    + tipRow(t('usage.ttMissInput'), fmtInt(prompt - reused), TOKEN_SWATCH.miss)
    + tipRow(t('usage.ttOutput'), fmtInt(output), TOKEN_SWATCH.output);
}
function clearOverlay() {
  if (hovered && hovered.chart && hovered.chart.querySelector) {
    const guide = hovered.chart.querySelector(".usage-guide");
    if (guide && guide.classList) guide.classList.remove("on");
    const dot = hovered.chart.querySelector(".usage-dot");
    if (dot && dot.classList) dot.classList.remove("on");
  }
  hovered = null;
}
function hideHover() {
  clearOverlay();
  tipKey = "";
  if (tipEl) tipEl.hidden = true;
}
function placeTip(x, y) {
  if (!tipEl || tipEl.hidden) return;
  const tw = tipEl.offsetWidth || 200, th = tipEl.offsetHeight || 70;
  const vw = (typeof window !== "undefined" && window.innerWidth) || 1280;
  const vh = (typeof window !== "undefined" && window.innerHeight) || 800;
  let left = x + 16;
  if (left + tw > vw - 8) left = x - tw - 16;
  if (left < 8) left = 8;
  let top = y - th - 14;
  if (top < 8) top = y + 18;
  if (top + th > vh - 8) top = Math.max(8, vh - th - 8);
  tipEl.style.left = Math.round(left) + "px";
  tipEl.style.top = Math.round(top) + "px";
}
function hoverAt(chartEl, id, g, i, x, y) {
  if (!g.n) { hideHover(); return; }
  if (hovered && hovered.chart !== chartEl) clearOverlay();
  const slot = g.plotW / g.n;
  const cx = g.kind === "bar" ? g.mL + i * slot + slot / 2 : g.mL + (g.n <= 1 ? g.plotW / 2 : (i / (g.n - 1)) * g.plotW);
  const guide = chartEl.querySelector(".usage-guide");
  if (guide) {
    guide.setAttribute("x1", cx.toFixed(2));
    guide.setAttribute("x2", cx.toFixed(2));
    if (guide.classList) guide.classList.add("on");
  }
  const dot = chartEl.querySelector(".usage-dot");
  if (dot) {
    const cy = g.mT + g.plotH - (g.max > 0 ? (Math.min(g.vals[i], g.max) / g.max) * g.plotH : 0);
    dot.setAttribute("cx", cx.toFixed(2));
    dot.setAttribute("cy", cy.toFixed(2));
    if (dot.classList) dot.classList.add("on");
  }
  hovered = { chart: chartEl, id, index: i };
  const el = ensureTip();
  if (!el) return;
  const key = id + ":" + i + ":" + (g.metric || "") + (g.mini || "");
  if (key !== tipKey) { tipKey = key; el.innerHTML = tipHtml(g, i); }
  el.hidden = false;
  placeTip(x, y);
}
function restoreHover() {
  if (!pointerAt || typeof document === "undefined" || typeof document.elementFromPoint !== "function") return;
  const under = document.elementFromPoint(pointerAt.x, pointerAt.y);
  if (under) onPointerMove({ target: under, clientX: pointerAt.x, clientY: pointerAt.y });
}
function onPointerMove(e) {
  const t = e && e.target;
  const chartEl = t && t.closest ? t.closest(".usage-chart[data-chart-id]") : null;
  if (!chartEl) { pointerAt = null; hideHover(); return; }
  const id = (chartEl.dataset && chartEl.dataset.chartId) || (chartEl.getAttribute && chartEl.getAttribute("data-chart-id"));
  const g = id ? charts[id] : null;
  if (!g || !g.n) { pointerAt = null; hideHover(); return; }
  const svg = chartEl.querySelector && chartEl.querySelector("svg");
  if (!svg || !svg.getBoundingClientRect) { pointerAt = null; hideHover(); return; }
  const r = svg.getBoundingClientRect();
  if (!(r.width > 0) || !(r.height > 0)) { hideHover(); return; }
  const scale = Math.min(r.width / g.w, r.height / g.h);
  if (!(scale > 0)) { hideHover(); return; }
  const offX = r.left + (r.width - g.w * scale) / 2;
  const vx = (e.clientX - offX) / scale;
  let i;
  if (g.kind === "bar") {
    const slot = g.plotW / g.n;
    i = clamp(Math.floor((vx - g.mL) / slot), 0, g.n - 1);
  } else {
    i = g.n <= 1 ? 0 : clamp(Math.round((vx - g.mL) / g.plotW * (g.n - 1)), 0, g.n - 1);
  }
  pointerAt = { x: e.clientX, y: e.clientY };
  hoverAt(chartEl, id, g, i, e.clientX, e.clientY);
}
function onPointerLeave() { pointerAt = null; hideHover(); }
function onViewScroll() { pointerAt = null; hideHover(); }

/* ---------- the skeleton (rebuilt on start and on a language switch; data regions are refreshed in place) ---------- */
function skeletonHtml() {
  const options = RANGES.map(r => `<option value="${r}">${esc(t(RANGE_KEY[r]))}</option>`).join("");
  return `<div class="usage">
    <header class="usage-head">
      <h1>${esc(t('usage.title'))}</h1>
      <p class="usage-sub" id="usage-sub">${esc(t('usage.subtitle', { tz: tzLabel(tzOffset()) }))}</p>
    </header>
    <section class="usage-life">
      <div>
        <div class="usage-label">${esc(t('usage.lifetimeTitle'))}</div>
        <div class="usage-life-value"><span id="usage-lifetime-cost">-</span><small>USD</small></div>
        <div class="usage-note">${esc(t('usage.lifetimeNote'))}</div>
      </div>
      <div class="usage-life-meta" id="usage-lifetime-meta"></div>
    </section>
    <div class="usage-filters">
      <label class="usage-fld"><span>${esc(t('usage.rangeLabel'))}</span><select id="usage-range">${options}</select></label>
      <span class="usage-dates" id="usage-dates">
        <label class="usage-fld"><span>${esc(t('usage.fromLabel'))}</span><input type="date" id="usage-from"></label>
        <label class="usage-fld"><span>${esc(t('usage.toLabel'))}</span><input type="date" id="usage-to"></label>
      </span>
      <label class="usage-fld"><span>${esc(t('usage.modelLabel'))}</span><select id="usage-model"></select></label>
      <label class="usage-fld"><span>${esc(t('usage.keyLabel'))}</span><select id="usage-key"></select></label>
      <span class="usage-grow"></span>
      <button type="button" class="btn q sm usage-export" id="usage-export" data-act="export" disabled>${esc(t('usage.exportCsv'))}</button>
    </div>
    <p class="usage-hint" id="usage-hint" role="alert"></p>
    <div class="usage-status" id="usage-status" role="status" aria-live="polite"></div>
    <div class="usage-cards" id="usage-totals"></div>
    <section class="usage-panel usage-mainp" id="usage-main"></section>
    <section class="usage-models-sec">
      <h2 class="usage-h2">${esc(t('usage.modelsHeading'))}</h2>
      <div id="usage-models"></div>
    </section>
  </div>`;
}

/* ---------- filter controls ---------- */
function optionList(list, value, isKey) {
  const out = [["", t(isKey ? 'usage.allKeys' : 'usage.allModels')]];
  const label = x => isKey && x === "unset" ? t('usage.keyUnset') : x;
  for (const x of list) out.push([x, label(x)]);
  if (value && !list.includes(value)) out.push([value, label(value)]);
  return out;
}
function fillSelect(sel, opts, value) {
  if (!sel) return;
  const sig = opts.map(o => o[0] + "\u0001" + o[1]).join("\u0002");
  if (sel._sig !== sig) {
    sel.innerHTML = opts.map(o => `<option value="${esc(o[0])}">${esc(o[1])}</option>`).join("");
    sel._sig = sig;
  }
  sel.value = value;
}
function syncControls() {
  const el = host(); if (!el) return;
  const q = s => el.querySelector(s);
  const r = q("#usage-range"); if (r) r.value = range;
  const dates = q("#usage-dates"); if (dates) dates.hidden = range !== "custom";
  const f = q("#usage-from"); if (f) f.value = from;
  const tt = q("#usage-to"); if (tt) tt.value = to;
  const sub = q("#usage-sub"); if (sub) sub.textContent = t('usage.subtitle', { tz: tzLabel(tzOffset()) });
  const o = data && data.options ? data.options : {};
  const models = Array.isArray(o.models) ? o.models.filter(x => typeof x === "string") : [];
  const keys = Array.isArray(o.keys) ? o.keys.filter(x => typeof x === "string") : [];
  fillSelect(q("#usage-model"), optionList(models, model, false), model);
  fillSelect(q("#usage-key"), optionList(keys, keyId, true), keyId);
  const h = q("#usage-hint");
  if (h) h.textContent = range === "custom" && !customOk() ? t('usage.invalidCustom') : "";
}
function prefillCustom() {
  const r = data && data.range;
  if (r && typeof r.from_date === "string" && typeof r.to_date === "string" && r.from_date && r.to_date) { from = r.from_date; to = r.to_date; return; }
  const now = new Date(), past = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  from = ymd(past); to = ymd(now);
}

/* ---------- data regions ---------- */
function drawLifetime() {
  const el = host(); if (!el) return;
  const l = data && data.lifetime ? data.lifetime : null;
  const c = el.querySelector("#usage-lifetime-cost"); if (c) c.textContent = l ? usd(l.cost_usd) : "-";
  const meta = el.querySelector("#usage-lifetime-meta");
  if (meta) meta.textContent = l ? t('usage.lifetimeMeta', { requests: fmtInt(l.requests), tokens: fmtInt(l.tokens) }) : "";
}
function drawTotals() {
  const el = host(); if (!el) return;
  const box = el.querySelector("#usage-totals"); if (!box) return;
  const x = data && data.totals ? data.totals : null;
  const card = (kind, label, value, unit, note) => `<div class="usage-card" data-card="${kind}">`
    + `<div class="usage-label">${esc(label)}</div>`
    + `<div class="usage-val">${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}</div>`
    + (note ? `<div class="usage-note">${esc(note)}</div>` : "") + `</div>`;
  const tokensNote = x ? t('usage.tokensDetail', { prompt: fmtInt(x.prompt), reused: fmtInt(x.reused), output: fmtInt(x.output) }) : "-";
  box.innerHTML = card("cost", t('usage.cardCost'), x ? usd(x.cost_usd) : "-", x ? "USD" : "", "")
    + card("requests", t('usage.cardRequests'), x ? fmtInt(x.requests) : "-", x ? t('usage.unitRequests') : "", "")
    + card("tokens", t('usage.cardTokens'), x ? fmtInt(x.tokens) : "-", "", tokensNote);
}
function drawMain() {
  hideHover();
  const el = host(); if (!el) return;
  const box = el.querySelector("#usage-main"); if (!box) return;
  const r = data && data.range;
  const span = r && r.from_date && r.to_date ? t('usage.rangeSpan', { from: r.from_date, to: r.to_date }) : "";
  const seg = METRICS.map(m => `<button type="button" data-metric="${m}" aria-pressed="${m === metric}">${esc(t(METRIC_KEY[m]))}</button>`).join("");
  const title = t(METRIC_KEY[metric]);
  let body;
  if (!data) {
    body = `<div class="usage-chart usage-chart-blank" aria-hidden="true"></div>`;
  } else {
    const list = Array.isArray(data.buckets) ? data.buckets : [];
    const o = { w: 1000, h: 300, ml: 64, mr: 20, mt: 14, mb: 28, steps: 4, xlabels: 6, gid: "usage-g-main", label: title, empty: !hasAny(data), main: true, models: Array.isArray(data.models) ? data.models : [] };
    body = `<div class="usage-chart" data-chart-id="main">${barSvg(list, metric, o)}</div>`;
    charts.main = geom(list, metric, o, "bar");
  }
  box.innerHTML = `<div class="usage-mhead usage-mainhead">`
    + `<div class="usage-mtitle">${esc(title)}${span ? ` <span class="usage-span">${esc(span)}</span>` : ""}</div>`
    + `<div class="usage-seg" role="group" aria-label="${esc(t('usage.metricGroup'))}">${seg}</div></div>${body}`;
}
function drawModels() {
  hideHover();
  const el = host(); if (!el) return;
  const box = el.querySelector("#usage-models"); if (!box) return;
  if (!data) { box.innerHTML = ""; return; }
  const top = Array.isArray(data.buckets) ? data.buckets : [];
  const models = Array.isArray(data.models) ? data.models : [];
  if (!models.length) { box.innerHTML = `<p class="usage-empty-card">${esc(t('usage.emptyModels'))}</p>`; return; }
  const empty = !hasAny(data);
  box.innerHTML = models.map((m, i) => {
    const mb = Array.isArray(m.buckets) ? m.buckets : [];
    const n = Math.max(mb.length, top.length);
    const list = [];
    for (let k = 0; k < n; k++) {
      const src = mb[k] || {}, ref = top[k] || {};
      list.push({
        start: num(src.start) ? src.start : ref.start,
        end: num(src.end) ? src.end : ref.end,
        label: typeof ref.label === "string" ? ref.label : (typeof src.label === "string" ? src.label : ""),
        requests: n0(src.requests), prompt: n0(src.prompt), reused: n0(src.reused), output: n0(src.output),
        tokens: n0(src.tokens), cost_usd: n0(src.cost_usd),
      });
    }
    const sum = key => n0(m[key]) || list.reduce((a, b) => a + n0(b[key]), 0);
    const name = String(m.model ?? "");
    const reqO = { w: 420, h: 150, ml: 46, mr: 10, mt: 10, mb: 24, xlabels: 4, gid: "usage-g-m" + i + "-r", color: "#6E9CC9", label: t('usage.cardRequests'), empty, model: name, mini: "requests" };
    const tokO = { w: 420, h: 150, ml: 46, mr: 10, mt: 10, mb: 24, steps: 2, xlabels: 4, gid: "usage-g-m" + i + "-t", color: "#A6C8EC", label: t('usage.cardTokens'), empty, model: name, mini: "tokens" };
    charts["req:" + i] = geom(list, "requests", reqO, "area");
    charts["tok:" + i] = geom(list, "tokens", tokO, "bar");
    return `<section class="usage-model" data-model="${esc(name)}">`
      + `<h3 class="usage-model-name">${esc(name)}</h3>`
      + `<div class="usage-mcards">`
      + `<article class="usage-panel usage-mini" data-chart="requests">`
      + `<div class="usage-mhead"><span class="usage-mtitle">${esc(t('usage.cardRequests'))}</span><b class="usage-mtotal">${esc(fmtInt(sum("requests")))}</b></div>`
      + `<div class="usage-chart usage-chart-mini" data-chart-id="req:${i}">${areaSvg(list, "requests", reqO)}</div></article>`
      + `<article class="usage-panel usage-mini" data-chart="tokens">`
      + `<div class="usage-mhead"><span class="usage-mtitle">${esc(t('usage.cardTokens'))}</span><b class="usage-mtotal">${esc(fmtInt(sum("tokens")))}</b></div>`
      + `<div class="usage-chart usage-chart-mini" data-chart-id="tok:${i}">${barSvg(list, "tokens", tokO)}</div></article>`
      + `</div></section>`;
  }).join("");
}
function drawData() {
  charts = {}; hideHover();
  drawLifetime(); drawTotals(); drawMain(); drawModels();
  const el = host();
  const exp = el && el.querySelector("#usage-export");
  if (exp) exp.disabled = !data;
  restoreHover();
}
function drawStatus() {
  const el = host(); if (!el) return;
  const box = el.querySelector("#usage-status"); if (!box) return;
  let h = "";
  if (failure) {
    const msg = failure.key ? t(failure.key, failure.params) : failure.text;
    h = `<div class="usage-state err"><span>${esc(t('usage.error', { message: msg }))}</span><button type="button" class="btn q sm" data-act="retry">${esc(t('usage.retry'))}</button></div>`;
  } else if (loading) {
    h = `<div class="usage-state loading"><i class="usage-spin" aria-hidden="true"></i><span>${esc(t(data ? 'usage.refreshing' : 'usage.loading'))}</span></div>`;
  }
  box.innerHTML = h;
}
function drawFooter() {
  const f = document.querySelector("#usage-foot"); if (!f) return;
  f.textContent = updated ? t('usage.updated', { time: new Date(updated).toLocaleTimeString(BTI18N.tag || "en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) }) : "";
}
function draw() {
  hideHover();
  const el = host(); if (!el) return;
  el.innerHTML = skeletonHtml();
  syncControls();
  drawData();
  drawStatus();
  drawFooter();
}

/* ---------- network ---------- */
function host() { return document.querySelector("#view-usage"); }
function headers() {
  const k = BTLock.key();
  return k ? { Authorization: "Bearer " + k, "x-api-key": k } : {};
}
function query() {
  const p = ["range=" + encodeURIComponent(range)];
  if (range === "custom") { p.push("from=" + encodeURIComponent(from)); p.push("to=" + encodeURIComponent(to)); }
  p.push("model=" + encodeURIComponent(model || "all"));
  p.push("key=" + encodeURIComponent(keyId || "all"));
  return "api/usage?" + p.join("&");
}
function fail(key, params) { const e = new Error(key); e.key = key; e.params = params; return e; }
async function load(showSpin) {
  clearTimeout(timer); timer = 0;
  if (!active) return;
  failure = null;
  if (range === "custom" && !customOk()) {
    invalid = true; loading = false;
    drawStatus(); syncControls();
    return;
  }
  invalid = false;
  const mine = ++seq;
  if (showSpin || !data) loading = true;
  drawStatus();
  try {
    const res = await fetch(query(), { cache: "no-store", headers: headers() });
    if (!active || mine !== seq) return;
    if (res.status === 401) { BTLock.show(!!BTLock.key()); throw fail('usage.http', { status: 401 }); }
    let body = null;
    try { body = await res.json(); } catch (_) { body = null; }
    if (!active || mine !== seq) return;
    if (!res.ok) { const msg = body && body.error && body.error.message; throw msg ? new Error(String(msg)) : fail('usage.http', { status: res.status }); }
    if (!body || typeof body !== "object") throw fail('usage.badResponse');
    BTLock.hide();
    data = body; failure = null; loading = false; invalid = false; updated = Date.now();
    syncControls();
    drawData(); drawStatus(); drawFooter();
  } catch (err) {
    if (!active || mine !== seq) return;
    loading = false;
    failure = err && err.key ? { key: err.key, params: err.params } : { text: err && err.message ? err.message : String(err) };
    drawStatus();
  }
  if (!active || mine !== seq) return;
  timer = setTimeout(() => { if (active) load(false); }, POLL_MS);
}

/* ---------- CSV ---------- */
function csvCell(v) { const s = v == null ? "" : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
const intCsv = v => num(v) ? String(Math.round(v)) : "";
const costCsv = v => num(v) ? trim0(v.toFixed(8)) : "";
function bucketRow(name, b, tz) {
  return [name, typeof b.label === "string" ? b.label : "", num(b.start) ? isoDate(b.start, tz) : "",
    intCsv(b.requests), intCsv(b.prompt), intCsv(b.reused), intCsv(b.output), intCsv(b.tokens), costCsv(b.cost_usd)];
}
function exportCsv() {
  if (!data) return;
  const tz = tzOffset();
  const rows = [["model", "label", "start", "requests", "prompt", "reused", "output", "tokens", "cost_usd"]];
  for (const b of Array.isArray(data.buckets) ? data.buckets : []) rows.push(bucketRow("total", b, tz));
  for (const m of Array.isArray(data.models) ? data.models : []) for (const b of Array.isArray(m.buckets) ? m.buckets : []) rows.push(bucketRow(String(m.model ?? ""), b, tz));
  const csv = "\uFEFF" + rows.map(r => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  try {
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const r = data.range || {};
    a.href = url;
    a.download = "basalt-usage-" + (r.from_date || "range") + "_" + (r.to_date || "now") + ".csv";
    document.body.appendChild(a);
    a.click(); a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) { /* already released */ } }, 1000);
  } catch (_) { /* downloads unavailable in this host */ }
}

/* ---------- events ---------- */
function onCtrlChange(e) {
  const el = e.target; if (!el || !el.id) return;
  if (el.id === "usage-range") {
    const v = RANGES.includes(el.value) ? el.value : "30d";
    if (v === range) return;
    range = v;
    if (range === "custom" && (!from || !to)) prefillCustom();
    syncControls();
    load(true);
  } else if (el.id === "usage-from") { from = el.value || ""; syncControls(); load(true); }
  else if (el.id === "usage-to") { to = el.value || ""; syncControls(); load(true); }
  else if (el.id === "usage-model") { model = el.value || ""; load(true); }
  else if (el.id === "usage-key") { keyId = el.value || ""; load(true); }
}
function onCtrlClick(e) {
  const x = e.target; if (!x || !x.closest) return;
  const mb = x.closest("[data-metric]");
  if (mb) {
    const m = mb.dataset.metric;
    if (METRICS.includes(m) && m !== metric) { metric = m; drawMain(); restoreHover(); }
    return;
  }
  const act = x.closest("[data-act]");
  if (!act) return;
  if (act.dataset.act === "retry") load(true);
  else if (act.dataset.act === "export") exportCsv();
}
function init() {
  if (bound) return;
  const el = host(); if (!el || !el.addEventListener) return;
  el.addEventListener("change", onCtrlChange);
  el.addEventListener("click", onCtrlClick);
  el.addEventListener("pointermove", onPointerMove);
  el.addEventListener("pointerdown", onPointerMove);
  el.addEventListener("pointerleave", onPointerLeave);
  el.addEventListener("pointercancel", onPointerLeave);
  el.addEventListener("scroll", onViewScroll, true);
  bound = true;
}

/* ---------- the shell and the language switch ---------- */
BTI18N.onChange(() => { if (active) draw(); });
function start() {
  active = true;
  init();
  draw();
  load(!data);
}
function stop() {
  active = false;
  ++seq;
  hideHover();
  if (timer) { clearTimeout(timer); timer = 0; }
}
function unlocked() { if (active) load(true); }
return { start, stop, unlocked };
})();
