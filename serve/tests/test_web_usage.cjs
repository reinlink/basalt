"use strict";
/* Usage view (usage.js): route-free view contract: registration, request URLs and headers, contract JSON rendering,
   filter changes, polling and stop(), 401 -> BTLock.show, error/retry and the empty state. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const webDir = path.join(__dirname, "../web");
const web = f => fs.readFileSync(path.join(webDir, f), "utf8");
const settle = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };

function makeEl(id = "") {
  const listeners = {};
  const cls = new Set();
  return {
    id, value: "", textContent: "", innerHTML: "", hidden: false, disabled: false, _sig: undefined,
    className: "", attrs: {}, dataset: {}, style: {},
    classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    dispatch(type, e) { for (const fn of listeners[type] || []) fn(e); },
    querySelector() { return null; },
    remove() {}, click() {}, focus() {},
  };
}
const res = (status, b) => ({ ok: status >= 200 && status < 300, status, json: async () => b });

function boot(opts = {}) {
  const timers = [];
  let timerSeq = 1;
  const fetches = [], lockLog = [];
  const keyState = { value: opts.key || "" };
  const child = new Map();
  const created = [];
  const host = makeEl("view-usage");
  host.querySelector = sel => { if (!child.has(sel)) child.set(sel, makeEl(sel.replace(/^#/, ""))); return child.get(sel); };
  const foot = makeEl("usage-foot");
  const fetchImpl = opts.fetchImpl || (() => Promise.resolve(res(200, opts.body)));
  const ctx = {
    console, Date, Math, JSON, Promise, encodeURIComponent,
    setTimeout: (fn, ms) => { const id = timerSeq++; timers.push({ id, fn, ms, cleared: false, fired: false }); return id; },
    clearTimeout: id => { const t = timers.find(x => x.id === id); if (t) t.cleared = true; },
    fetch: (url, init) => { fetches.push({ url, opts: init }); return Promise.resolve().then(() => fetchImpl(url, init)); },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { language: opts.language || "en-US" },
    BTLock: { key: () => keyState.value, show: v => lockLog.push({ fn: "show", v }), hide: () => lockLog.push({ fn: "hide" }) },
    document: {
      documentElement: {}, readyState: "complete", title: "",
      querySelector: sel => sel === "#view-usage" ? host : sel === "#usage-foot" ? foot : null,
      querySelectorAll: () => [],
      createElement: tag => { const e = makeEl(tag); created.push(e); return e; },
      addEventListener() {},
      body: { appendChild() {} },
    },
  };
  ctx.window = ctx;
  ctx.BTViews = {};
  vm.runInNewContext(web("i18n-en.js"), ctx);
  vm.runInNewContext(web("i18n-zh.js"), ctx);
  vm.runInNewContext(web("i18n.js"), ctx);
  vm.runInNewContext(web("console-kit.js") + "\nglobalThis.BTConsoleKit = BTConsoleKit;", ctx);
  vm.runInNewContext(web("usage.js") + "\nglobalThis.BTUsage = BTViews.usage;", ctx);
  const activeTimers = () => timers.filter(t => !t.cleared && !t.fired);
  const api = {
    ctx, host, child, foot, timers, fetches, lockLog, keyState, created, usage: ctx.BTUsage,
    c: sel => host.querySelector(sel),
    activeTimers,
    async tick() { const t = timers.find(x => !x.cleared && !x.fired); if (!t) return false; t.fired = true; t.fn(); await settle(); return true; },
  };
  return api;
}

const TZ = 480, DAY = 86400, BASE = 1798032000;
const zero = () => ({ requests: 0, prompt: 0, reused: 0, output: 0, tokens: 0, cost_usd: 0 });
const sumOf = list => list.reduce((a, b) => { for (const k of Object.keys(zero())) a[k] += b[k]; return a; }, zero());
function mockData() {
  const labels = ["12-24", "12-25", "12-26"];
  const T = [zero(),
    { requests: 300, prompt: 40000, reused: 8000, output: 20000, tokens: 60000, cost_usd: 3.25 },
    { requests: 3271, prompt: 460000, reused: 112000, output: 220385, tokens: 680385, cost_usd: 33.1 }];
  const M1 = [zero(),
    { requests: 280, prompt: 38000, reused: 7500, output: 18000, tokens: 56000, cost_usd: 3.0 },
    { requests: 2920, prompt: 412000, reused: 92500, output: 182000, tokens: 594000, cost_usd: 27.1 }];
  const M2 = [zero(),
    { requests: 20, prompt: 2000, reused: 500, output: 2000, tokens: 4000, cost_usd: 0.25 },
    { requests: 351, prompt: 48000, reused: 19500, output: 38385, tokens: 86385, cost_usd: 6.0 }];
  const buckets = labels.map((label, i) => ({ start: BASE + i * DAY, end: BASE + (i + 1) * DAY, label, ...T[i] }));
  const model = (name, list) => ({ model: name, ...sumOf(list), buckets: list.map((v, i) => ({ start: BASE + i * DAY, ...v })) });
  return {
    range: { id: "30d", from: BASE, to: BASE + labels.length * DAY, from_date: "2026-11-27", to_date: "2026-12-26", bucket: "day", tz_offset_min: TZ },
    totals: sumOf(T),
    buckets,
    models: [model("qwen4-test", M1), model("deepseek-flash", M2)],
    options: { models: ["qwen4-test", "deepseek-flash"], keys: ["unset", "key-1234abcd"] },
    lifetime: { requests: 99999, prompt: 8000000, reused: 1000000, output: 7000000, tokens: 15000000, cost_usd: 302.5 },
    currency: "USD",
  };
}
function emptyData() {
  const z = zero();
  return {
    range: { id: "30d", from: BASE, to: BASE + DAY, from_date: "2026-12-26", to_date: "2026-12-26", bucket: "day", tz_offset_min: TZ },
    totals: z, buckets: [{ start: BASE, end: BASE + DAY, label: "12-26", ...z }], models: [],
    options: { models: [], keys: [] }, lifetime: z, currency: "USD",
  };
}

(async () => {
  // 1. registers the shell contract and does not fetch before start()
  {
    const t = boot({ body: mockData() });
    assert.ok(t.usage, "BTViews.usage registered");
    assert.equal(typeof t.usage.start, "function");
    assert.equal(typeof t.usage.stop, "function");
    assert.equal(typeof t.usage.unlocked, "function");
    assert.equal(t.fetches.length, 0, "no request before start()");
  }

  // 2. default start(): URL, headers, cards, charts, per-model cards, no NaN
  {
    const t = boot({ body: mockData() });
    t.usage.start();
    await settle();
    assert.equal(t.fetches.length, 1);
    assert.equal(t.fetches[0].url, "api/usage?range=30d&model=all&key=all");
    assert.equal(t.fetches[0].opts.cache, "no-store");
    assert.deepEqual(JSON.parse(JSON.stringify(t.fetches[0].opts.headers)), {});
    assert.ok(t.lockLog.some(x => x.fn === "hide"), "successful load hides the lock screen");
    const c = t.c;
    assert.ok(t.host.innerHTML.includes("Usage statistics"), "title markup");
    assert.ok(t.host.innerHTML.includes("<option value=\"30d\">"), "range options");
    assert.ok(c("#usage-sub").textContent.includes("UTC+08:00"), "subtitle uses tz_offset_min: " + c("#usage-sub").textContent);
    assert.equal(c("#usage-lifetime-cost").textContent, "$302.50");
    assert.ok(c("#usage-lifetime-meta").textContent.includes("99,999") && c("#usage-lifetime-meta").textContent.includes("15,000,000"));
    assert.ok(c("#usage-model").innerHTML.includes("All models") && c("#usage-model").innerHTML.includes("qwen4-test"));
    assert.ok(c("#usage-key").innerHTML.includes("Unset") && c("#usage-key").innerHTML.includes("key-1234abcd"));
    assert.equal(c("#usage-dates").hidden, true);
    assert.equal(c("#usage-export").disabled, false);
    const totals = c("#usage-totals").innerHTML;
    assert.ok(totals.includes("$36.35"), "spend card");
    assert.ok(totals.includes("3,571"), "requests card");
    assert.ok(totals.includes("740,385"), "tokens card");
    assert.ok(totals.includes("Input 500,000 · cache hit 120,000 · output 240,385"), "tokens detail");
    const main = c("#usage-main").innerHTML;
    assert.ok(main.includes("<svg") && main.includes("viewBox"), "main chart is an SVG");
    assert.ok(main.includes("Spend (USD)"), "main chart title");
    assert.ok(main.includes('data-metric="cost" aria-pressed="true"'), "cost metric selected");
    const models = c("#usage-models").innerHTML;
    assert.equal((models.match(/class="usage-model"/g) || []).length, 2, "one group per model");
    assert.equal((models.match(/<svg/g) || []).length, 4, "two charts per model");
    assert.ok(models.includes("qwen4-test") && models.includes("deepseek-flash"));
    assert.ok(models.includes('data-chart="requests"') && models.includes('data-chart="tokens"'));
    assert.ok(models.includes("3,200") && models.includes("650,000"), "qwen4-test totals");
    assert.ok(models.includes("371") && models.includes("90,385"), "deepseek-flash totals");
    assert.ok(t.foot.textContent.startsWith("Updated "), "footer refresh time");
    const all = [t.host.innerHTML, totals, main, models, c("#usage-status").innerHTML, t.foot.textContent].join("\n");
    assert.ok(!/NaN|undefined|Infinity/.test(all), "rendered output contains NaN/undefined/Infinity");
    // the metric switch redraws in place and does not refetch
    const click = metric => ({ target: { closest: sel => sel === "[data-metric]" ? { dataset: { metric } } : null } });
    t.host.dispatch("click", click("requests"));
    assert.ok(c("#usage-main").innerHTML.includes("API requests"));
    assert.ok(c("#usage-main").innerHTML.includes('data-metric="requests" aria-pressed="true"'));
    t.host.dispatch("click", click("tokens"));
    assert.ok(c("#usage-main").innerHTML.includes('data-metric="tokens" aria-pressed="true"'));
    assert.equal(t.fetches.length, 1, "metric switch does not call the API");
    t.usage.stop();
  }

  // 3. key headers, filter changes (range, model, key, custom dates), invalid custom does not fetch
  {
    const t = boot({ body: mockData(), key: "sk-test" });
    t.usage.start();
    await settle();
    const h = t.fetches[0].opts.headers;
    assert.equal(h.Authorization, "Bearer sk-test");
    assert.equal(h["x-api-key"], "sk-test");
    const host = t.host, c = t.c;
    const rangeEl = c("#usage-range"), modelEl = c("#usage-model"), keyEl = c("#usage-key"), fromEl = c("#usage-from"), toEl = c("#usage-to");
    rangeEl.value = "7d";
    host.dispatch("change", { target: rangeEl });
    await settle();
    assert.equal(t.fetches.at(-1).url, "api/usage?range=7d&model=all&key=all");
    modelEl.value = "qwen4-test";
    host.dispatch("change", { target: modelEl });
    await settle();
    assert.equal(t.fetches.at(-1).url, "api/usage?range=7d&model=qwen4-test&key=all");
    keyEl.value = "key-1234abcd";
    host.dispatch("change", { target: keyEl });
    await settle();
    assert.equal(t.fetches.at(-1).url, "api/usage?range=7d&model=qwen4-test&key=key-1234abcd");
    // switching to custom prefills from/to from the last response
    rangeEl.value = "custom";
    host.dispatch("change", { target: rangeEl });
    await settle();
    assert.equal(c("#usage-dates").hidden, false);
    assert.equal(fromEl.value, "2026-11-27");
    assert.equal(toEl.value, "2026-12-26");
    assert.equal(t.fetches.at(-1).url, "api/usage?range=custom&from=2026-11-27&to=2026-12-26&model=qwen4-test&key=key-1234abcd");
    // changing a custom date refetches with from/to
    fromEl.value = "2026-12-01";
    host.dispatch("change", { target: fromEl });
    await settle();
    assert.equal(t.fetches.at(-1).url, "api/usage?range=custom&from=2026-12-01&to=2026-12-26&model=qwen4-test&key=key-1234abcd");
    // an invalid custom range makes no request, shows the hint and leaves no poll scheduled
    const before = t.fetches.length;
    fromEl.value = "2026-12-31";
    host.dispatch("change", { target: fromEl });
    await settle();
    assert.equal(t.fetches.length, before, "invalid custom range must not fetch");
    assert.ok(c("#usage-hint").textContent.length > 0, "invalid custom range shows a hint");
    assert.equal(t.activeTimers().length, 0);
    // fixing the range requests again and clears the hint
    fromEl.value = "2026-12-10";
    host.dispatch("change", { target: fromEl });
    await settle();
    assert.equal(t.fetches.length, before + 1);
    assert.equal(t.fetches.at(-1).url, "api/usage?range=custom&from=2026-12-10&to=2026-12-26&model=qwen4-test&key=key-1234abcd");
    assert.equal(c("#usage-hint").textContent, "");
    t.usage.stop();
  }

  // 4. polling: one 30 s timer; stop() clears it so no further request runs
  {
    const t = boot({ body: mockData() });
    t.usage.start();
    await settle();
    assert.equal(t.fetches.length, 1);
    const pending = t.activeTimers();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].ms, 30000);
    assert.equal(await t.tick(), true);
    assert.equal(t.fetches.length, 2, "timer poll fetches again");
    assert.equal(t.activeTimers().length, 1, "next timer scheduled after the poll");
    t.usage.stop();
    assert.equal(t.activeTimers().length, 0, "stop() clears the pending poll");
    const after = t.fetches.length;
    assert.equal(await t.tick(), false);
    assert.equal(t.fetches.length, after, "no request after stop()");
    // unlocked() while stopped stays quiet, while active refetches
    t.usage.unlocked();
    await settle();
    assert.equal(t.fetches.length, after, "unlocked() while stopped does not fetch");
    t.usage.start();
    await settle();
    const n = t.fetches.length;
    t.usage.unlocked();
    await settle();
    assert.equal(t.fetches.length, n + 1, "unlocked() while active refetches");
    t.usage.stop();
  }

  // 5. stop() invalidates an in-flight response
  {
    let release = null;
    const t = boot({ fetchImpl: () => new Promise(r => { release = () => r(res(200, mockData())); }) });
    t.usage.start();
    await settle();
    assert.equal(t.fetches.length, 1);
    assert.ok(t.c("#usage-status").innerHTML.includes("Loading usage data..."), "loading state while the first response is in flight");
    t.usage.stop();
    release();
    await settle();
    assert.ok(!t.c("#usage-totals").innerHTML.includes("36.35"), "stale response must be dropped after stop()");
    assert.equal(t.activeTimers().length, 0);
  }

  // 6. 401 -> BTLock.show(!!key); error state offers Retry and the retry refetches
  {
    const t = boot({ key: "sk-bad", fetchImpl: () => Promise.resolve(res(401, { error: { message: "nope" } })) });
    t.usage.start();
    await settle();
    assert.equal(t.lockLog[0].fn, "show");
    assert.equal(t.lockLog[0].v, true, "a refused key shows the refused lock screen");
    assert.ok(!t.lockLog.some(x => x.fn === "hide"));
    assert.ok(t.c("#usage-status").innerHTML.includes("Retry"), "error state has a Retry button");
    assert.ok(t.c("#usage-status").innerHTML.includes("HTTP 401"));
    t.usage.stop();
  }
  {
    let calls = 0;
    const t = boot({ fetchImpl: () => Promise.resolve(++calls === 1 ? res(500, { error: { message: "boom" } }) : res(200, mockData())) });
    t.usage.start();
    await settle();
    assert.equal(t.c("#usage-totals").innerHTML.includes("36.35"), false, "no data while the first load failed");
    assert.ok(t.c("#usage-status").innerHTML.includes("boom"), "server error message is shown");
    assert.ok(t.c("#usage-status").innerHTML.includes("Retry"));
    const retry = { target: { closest: sel => sel === "[data-act]" ? { dataset: { act: "retry" } } : null } };
    t.host.dispatch("click", retry);
    await settle();
    assert.equal(t.fetches.length, 2, "Retry refetches");
    assert.ok(t.c("#usage-totals").innerHTML.includes("$36.35"));
    assert.equal(t.c("#usage-status").innerHTML, "");
    t.usage.stop();
  }

  // 7. empty data: axes and placeholder remain, no NaN
  {
    const t = boot({ body: emptyData() });
    t.usage.start();
    await settle();
    const main = t.c("#usage-main").innerHTML;
    assert.ok(main.includes("<svg"), "empty state keeps the chart axes");
    assert.ok(main.includes("No usage in this range"), "main chart placeholder");
    assert.ok(t.c("#usage-models").innerHTML.includes("No model usage in this range"), "models empty state");
    assert.equal(t.c("#usage-lifetime-cost").textContent, "$0");
    assert.ok(t.c("#usage-totals").innerHTML.includes("$0"));
    const all = [t.host.innerHTML, main, t.c("#usage-models").innerHTML, t.c("#usage-totals").innerHTML, t.c("#usage-status").innerHTML].join("\n");
    assert.ok(!/NaN|undefined|Infinity/.test(all));
    t.usage.stop();
  }

  // 8. a language switch redraws from held state without refetching
  {
    const t = boot({ body: mockData() });
    t.usage.start();
    await settle();
    const before = t.fetches.length;
    t.ctx.BTI18N.setLang("zh");
    assert.equal(t.fetches.length, before, "language switch does not refetch");
    assert.ok(t.host.innerHTML.includes("用量统计"), "title redrawn in Chinese");
    assert.ok(t.c("#usage-main").innerHTML.includes("消费金额 (USD)"), "metric title redrawn in Chinese");
    assert.ok(t.c("#usage-totals").innerHTML.includes("消费金额"));
    assert.ok(t.c("#usage-sub").textContent.includes("UTC+08:00"));
    assert.equal(t.c("#usage-lifetime-cost").textContent, "$302.50", "held values redrawn");
    assert.equal(t.c("#usage-model").value, "", "filter state kept");
    t.usage.stop();
  }

  // 9. hover overlay: instant guide line + dot + detail box (no native title), per-model rows, hides on leave
  {
    const t = boot({ body: mockData() });
    t.usage.start();
    await settle();
    assert.ok(!/<title>/.test(t.c("#usage-main").innerHTML), "no native <title> tooltip in the main chart");
    assert.ok(!/<title>/.test(t.c("#usage-models").innerHTML), "no native <title> tooltip in the model charts");
    const css = web("app.css");
    const rule = css.slice(css.indexOf(".usage-tipbox {"), css.indexOf("}", css.indexOf(".usage-tipbox {")));
    assert.ok(rule.includes("pointer-events: none"), "tooltip never intercepts the pointer");
    const node = () => {
      const cls = new Set();
      return {
        attrs: {}, classList: { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) },
        setAttribute(k, v) { this.attrs[k] = String(v); },
      };
    };
    const chart = (id, rect) => {
      const guide = node(), dot = node();
      const svg = { getBoundingClientRect: () => rect };
      const el = {
        dataset: { chartId: id }, guide, dot,
        closest(sel) { return sel === ".usage-chart[data-chart-id]" ? el : null; },
        querySelector(sel) { return sel === "svg" ? svg : sel === ".usage-guide" ? guide : sel === ".usage-dot" ? dot : null; },
      };
      return el;
    };
    const main = chart("main", { left: 100, top: 200, width: 1000, height: 300 });
    t.host.dispatch("pointermove", { target: main, clientX: 100 + 827.33, clientY: 300 });
    const tip = t.created.find(e => e.className === "usage-tipbox");
    assert.ok(tip, "tooltip element created on first hover");
    assert.equal(tip.hidden, false, "tooltip shown on pointermove");
    assert.ok(main.guide.classList.contains("on"), "guide line visible");
    assert.equal(main.guide.attrs.x1, "827.33", "guide sits on the hovered bar centre");
    assert.ok(tip.innerHTML.includes("2026-12-25"), "tooltip header has the bucket date");
    assert.ok(tip.innerHTML.includes("$33.10"), "tooltip header has the bucket total");
    assert.ok(tip.innerHTML.includes("qwen4-test") && tip.innerHTML.includes("$27.10"), "model row 1");
    assert.ok(tip.innerHTML.includes("deepseek-flash") && tip.innerHTML.includes("$6.00"), "model row 2");
    const left = parseInt(tip.style.left, 10);
    assert.ok(left >= 927 - 8 || left <= 927 + 8 - 400, "tooltip is offset away from the pointer: " + tip.style.left);
    assert.ok(tip.style.top === "216px", "tooltip sits above the pointer: " + tip.style.top);
    t.host.dispatch("pointermove", { target: main, clientX: 100 + 216.67, clientY: 300 });
    assert.ok(tip.innerHTML.includes("2026-12-23"), "zero bucket date");
    assert.ok(tip.innerHTML.includes("$0"), "zero bucket total");
    assert.ok(!tip.innerHTML.includes("qwen4-test"), "models without activity are left out of the tooltip");
    const req = chart("req:0", { left: 50, top: 500, width: 420, height: 150 });
    t.host.dispatch("pointermove", { target: req, clientX: 50 + 410, clientY: 560 });
    assert.ok(tip.innerHTML.includes("Requests") && tip.innerHTML.includes("2,920"), "requests tooltip row");
    assert.ok(tip.innerHTML.includes("2026-12-25"), "requests tooltip date");
    assert.ok(req.guide.classList.contains("on") && req.guide.attrs.x1 === "410.00", "requests guide line");
    assert.ok(req.dot.classList.contains("on") && req.dot.attrs.cx === "410.00", "landing dot on the line chart");
    assert.ok(!main.guide.classList.contains("on"), "moving to another chart clears the previous guide");
    const tok = chart("tok:0", { left: 50, top: 700, width: 420, height: 150 });
    t.host.dispatch("pointermove", { target: tok, clientX: 50 + 349.33, clientY: 760 });
    assert.ok(tok.guide.classList.contains("on") && tok.guide.attrs.x1 === "349.33", "tokens guide line");
    assert.ok(tip.innerHTML.includes("594,000"), "tokens total");
    assert.ok(tip.innerHTML.includes("Input (cache hit)") && tip.innerHTML.includes("92,500"), "cached input row");
    assert.ok(tip.innerHTML.includes("Input (cache miss)") && tip.innerHTML.includes("319,500"), "uncached input row");
    assert.ok(tip.innerHTML.includes("Output") && tip.innerHTML.includes("182,000"), "output row");
    t.host.dispatch("pointerleave", {});
    assert.equal(tip.hidden, true, "tooltip hides on pointerleave");
    assert.ok(!tok.guide.classList.contains("on"), "guide hides on pointerleave");
    t.host.dispatch("pointermove", { target: tok, clientX: 50 + 349.33, clientY: 760 });
    t.ctx.BTI18N.setLang("zh");
    assert.equal(tip.hidden, true, "language switch hides the stale tooltip");
    t.host.dispatch("pointermove", { target: tok, clientX: 50 + 349.33, clientY: 760 });
    assert.ok(tip.innerHTML.includes("输入（命中缓存）") && tip.innerHTML.includes("输出"), "localized tooltip rows");
    t.usage.stop();
    assert.equal(tip.hidden, true, "stop() hides the tooltip");
  }

  // 10. a background refresh keeps the tooltip up while the pointer still rests over a chart
  {
    const t = boot({ body: mockData() });
    t.usage.start();
    await settle();
    const cls = () => new Set();
    const node = () => {
      const s = cls();
      return { attrs: {}, classList: { add: c => s.add(c), remove: c => s.delete(c), contains: c => s.has(c) }, setAttribute(k, v) { this.attrs[k] = String(v); } };
    };
    const guide = node(), dot = node();
    const svg = { getBoundingClientRect: () => ({ left: 100, top: 200, width: 1000, height: 300 }) };
    const chart = {
      dataset: { chartId: "main" }, guide, dot,
      closest(sel) { return sel === ".usage-chart[data-chart-id]" ? chart : null; },
      querySelector(sel) { return sel === "svg" ? svg : sel === ".usage-guide" ? guide : sel === ".usage-dot" ? dot : null; },
    };
    t.ctx.document.elementFromPoint = () => chart;
    t.host.dispatch("pointermove", { target: chart, clientX: 100 + 827.33, clientY: 300 });
    const tip = t.created.find(e => e.className === "usage-tipbox");
    assert.equal(tip.hidden, false);
    assert.ok(guide.classList.contains("on"));
    assert.equal(await t.tick(), true, "the 30 s poll runs");
    await settle();
    assert.equal(t.fetches.length, 2);
    assert.equal(tip.hidden, false, "tooltip stays up after the background refresh");
    assert.ok(guide.classList.contains("on"), "guide restored after the refresh");
    assert.ok(tip.innerHTML.includes("$33.10") && tip.innerHTML.includes("qwen4-test"), "tooltip content rebuilt from fresh data");
    t.usage.stop();
  }

  console.log("Web usage view: passed");
})().catch(err => { console.error(err); process.exit(1); });
