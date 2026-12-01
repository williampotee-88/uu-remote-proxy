"use strict";
// Behaviour tests for the Via A Proxy extension.
//
// Runs on plain Node (no test framework). Loads popup.js / background.js into
// a vm sandbox with stubbed chrome.* / document / window / fetch, then calls
// the real functions and asserts on real behaviour — not just source strings.
//
// Usage: node tests/extension.test.js   (exit code 0 = all green)

const vm = require("vm");
const fs = require("fs");
const path = require("path");
const { webcrypto } = require("crypto");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "proxy_extension");

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, msg) {
  if (cond) { passed++; console.log("  PASS  " + msg); }
  else { failed++; failures.push(msg); console.log("  FAIL  " + msg); }
}

function eq(actual, expected, msg) {
  const good = actual === expected;
  ok(good, msg + (good ? "" : "  (actual: " + JSON.stringify(actual) + ", expected: " + JSON.stringify(expected) + ")"));
}

// ---------------------------------------------------------------- stubs
function makeEl() {
  return {
    textContent: "", innerHTML: "", className: "", value: "", title: "",
    style: {}, disabled: false, listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    setAttribute(k, v) { this["attr_" + k] = v; },
    getAttribute(k) { return this["attr_" + k] || null; },
    focus() {}, blur() {},
    querySelector() { return null; }
  };
}

function makeStorage(state) {
  return {
    get(keys, cb) {
      queueMicrotask(() => {
        const out = {};
        const ks = Array.isArray(keys) ? keys
          : (typeof keys === "string" ? [keys] : Object.keys(keys || {}));
        ks.forEach((k) => { if (state[k] !== undefined) out[k] = state[k]; });
        cb(out);
      });
    },
    set(obj, cb) {
      Object.assign(state, JSON.parse(JSON.stringify(obj)));
      if (cb) queueMicrotask(cb);
    }
  };
}

// Mirrors Chrome semantics: lastError is only visible INSIDE the callback.
function makeProxySettings(state, runtimeRef) {
  return {
    set(cfg, cb) {
      state.lastSet = cfg;
      queueMicrotask(() => {
        if (state.failSet) {
          runtimeRef.lastError = { message: "Invalid invocation" };
          state.mode = null; state.rules = null;
        } else {
          state.mode = cfg.value.mode;
          state.rules = cfg.value.rules;
        }
        cb();
        runtimeRef.lastError = undefined;
      });
    },
    get(opts, cb) {
      queueMicrotask(() => {
        if (state.mode) {
          cb({ level: "controlled_by_this_extension",
               value: { mode: state.mode, rules: state.rules } });
        } else cb({});
      });
    },
    clear(opts, cb) {
      state.clearCalls = (state.clearCalls || 0) + 1;
      // Apply the wipe INSIDE the callback, mirroring Chrome's ordering:
      // operations are applied in the order they were submitted.
      queueMicrotask(() => { state.mode = null; state.rules = null; cb(); });
    }
  };
}

// url-prefix routed fetch stub; unmatched urls reject like a real network miss
function makeFetch(routes) {
  return (url) => {
    const r = routes.find((x) => String(url).indexOf(x.prefix) === 0);
    if (!r) return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve(r.json),
      text: () => Promise.resolve(r.text || JSON.stringify(r.json || {}))
    });
  };
}

function loadPopup(storageState) {
  const els = {};
  const sent = [];
  const chromeStub = {
    runtime: {
      lastError: undefined,
      getManifest: () => ({ version: "1.8.0" }),
      getPlatformInfo: (cb) => {
        const val = { os: "win" };
        if (typeof cb === "function") queueMicrotask(() => cb(val));
        return Promise.resolve(val);
      },
      sendMessage: (msg, cb) => { sent.push(msg); return undefined; }
    },
    storage: { local: makeStorage(storageState) }
  };
  const sandbox = {
    chrome: chromeStub,
    console,
    crypto: webcrypto,
    document: {
      getElementById: (id) => (els[id] = els[id] || makeEl()),
      activeElement: null
    },
    window: { addEventListener() {}, confirm: () => true },
    navigator: {},
    setTimeout: () => 0, clearTimeout() {},   // never schedule: tests must not hang
    setInterval: () => 1, clearInterval() {}
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(SRC, "popup.js"), "utf8"), ctx,
                  { filename: "popup.js" });
  return { ctx, els, sent, storageState };
}

function loadBackground(storageState, proxyState, fetchImpl) {
  let onMsg = null;
  const notifications = [];
  const chromeStub = {
    runtime: {
      lastError: undefined,
      getManifest: () => ({ version: "1.8.0" }),
      onMessage: { addListener: (fn) => { onMsg = fn; } },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} }
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    notifications: { create: (id, opts) => notifications.push({ id, opts }) },
    storage: { local: makeStorage(storageState) }
  };
  chromeStub.proxy = { settings: makeProxySettings(proxyState, chromeStub.runtime) };
  const sandbox = {
    chrome: chromeStub, console, fetch: fetchImpl, AbortController,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(SRC, "background.js"), "utf8"), ctx,
                  { filename: "background.js" });
  return { ctx, onMsg, notifications, proxyState, storageState };
}

function callMessage(bg, msg) {
  return new Promise((resolve) => {
    bg.onMsg(msg, {}, (resp) => resolve(resp));
  });
}

const A_STATUS = { prefix: "http://127.0.0.1:10800/api/status",
                   json: { host: "A-PC", magic_ip: "240.0.0.1", clients_online: 1 } };
const IPFY = { prefix: "https://api.ipify.org", json: { ip: "1.2.3.4" } };

// ---------------------------------------------------------------- tests
(async () => {
  console.log("== popup.js pure functions ==");
  const p1 = loadPopup({});
  const ctx = p1.ctx;

  eq(vm.runInContext('levelHint("controllable_by_this_extension")', ctx), null,
     "levelHint: controllable_by_this_extension -> null");
  eq(vm.runInContext('levelHint("controlled_by_this_extension")', ctx), null,
     "levelHint: controlled_by_this_extension -> null");
  ok(vm.runInContext('levelHint("controlled_by_other_extensions")', ctx) !== null,
     "levelHint: controlled_by_other_extensions -> hint");
  ok(vm.runInContext('levelHint("controlled_by_policy")', ctx) !== null,
     "levelHint: controlled_by_policy -> hint");
  eq(vm.runInContext("levelHint(null)", ctx), null, "levelHint: null -> null");

  eq(vm.runInContext("fmtAge(null)", ctx), "", "fmtAge: null -> empty");
  eq(vm.runInContext("fmtAge(Date.now()-59000)", ctx), "59 秒前", "fmtAge: seconds");
  eq(vm.runInContext("fmtAge(Date.now()-120000)", ctx), "2 分前", "fmtAge: minutes");

  console.log("== autoDeviceName ==");
  const p2 = loadPopup({});
  const n1 = await vm.runInContext("autoDeviceName()", p2.ctx);
  ok(/^B-Win-[0-9A-Z]{4}$/.test(n1), "autoDeviceName: format B-Win-XXXX  (got " + n1 + ")");
  const n2 = await vm.runInContext("autoDeviceName()", p2.ctx);
  eq(n2, n1, "autoDeviceName: stable across calls (deviceCode reused)");

  console.log("== background: toggle ==");
  {
    const b0 = loadBackground({}, {}, makeFetch([]));
    eq(vm.runInContext('parseIp(\'{"ip":"1.2.3.4"}\')', b0.ctx), "1.2.3.4",
       "parseIp: JSON body");
    eq(vm.runInContext('parseIp("prefix 10.0.0.1 suffix")', b0.ctx), "10.0.0.1",
       "parseIp: regex fallback");
    eq(vm.runInContext('parseIp("no ip here")', b0.ctx), null, "parseIp: garbage -> null");
  }
  {
    const storage = {}, proxy = {};
    const b = loadBackground(storage, proxy, makeFetch([A_STATUS]));
    const resp = await callMessage(b, { type: "toggle" });
    eq(resp.ok, true, "toggle on: ok");
    eq(resp.enabled, true, "toggle on: enabled");
    eq(storage.enabled, true, "toggle on: persisted");
    eq(proxy.lastSet && proxy.lastSet.value.mode, "fixed_servers",
       "toggle on: chrome proxy set to fixed_servers");
    ok(!("refused" in resp), "toggle on: not refused");
  }
  {
    const storage = {}, proxy = {};
    const b = loadBackground(storage, proxy, makeFetch([]));   // A unreachable
    const resp = await callMessage(b, { type: "toggle" });
    eq(resp.refused, true, "toggle preflight: refused when A unreachable");
    eq(resp.ok, false, "toggle preflight: not ok");
    ok(storage.enabled !== true, "toggle preflight: enabled NOT persisted");
    eq(proxy.lastSet, undefined, "toggle preflight: chrome proxy NOT touched");
    ok(/连不上 A/.test(resp.error || ""), "toggle preflight: explicit error text");
  }
  {
    const storage = {}, proxy = { failSet: true };
    const b = loadBackground(storage, proxy, makeFetch([A_STATUS]));
    const resp = await callMessage(b, { type: "toggle" });
    eq(resp.ok, false, "toggle set-fail: ok=false");
    ok(storage.enabled !== true, "toggle set-fail: enabled NOT persisted (consistency)");
  }
  {
    const storage = { enabled: true }, proxy = {};
    const b = loadBackground(storage, proxy, makeFetch([A_STATUS]));
    await new Promise((r) => setTimeout(r, 0));   // let the top-level restore settle
    const resp = await callMessage(b, { type: "toggle" });   // toggles OFF
    eq(resp.enabled, false, "toggle off: enabled=false");
    eq(storage.enabled, false, "toggle off: persisted");
    eq(proxy.mode, null, "toggle off: chrome proxy cleared");
  }

  console.log("== background: emergency_off ==");
  {
    const storage = { enabled: true }, proxy = { mode: "fixed_servers" };
    const b = loadBackground(storage, proxy, makeFetch([]));
    const resp = await callMessage(b, { type: "emergency_off" });
    eq(resp.ok, true, "emergency: ok");
    eq(storage.enabled, false, "emergency: enabled cleared");
    ok((proxy.clearCalls || 0) >= 1, "emergency: chrome proxy cleared");
  }

  console.log("== background: status cross-check ==");
  {
    const storage = { enabled: true };
    const proxy = { mode: "fixed_servers",
                    rules: { singleProxy: { host: "127.0.0.1", port: 10800 } } };
    const b = loadBackground(storage, proxy, makeFetch([A_STATUS, IPFY]));
    const resp = await callMessage(b, { type: "status" });
    eq(resp.proxyOk, true, "status: proxyOk=true when mode+port match");
    eq(resp.enabled, true, "status: enabled");
    ok(resp.ip === "1.2.3.4", "status: ip detected");
  }
  {
    const storage = { enabled: true };
    const proxy = {};   // proxy wiped by policy/other extension
    const b = loadBackground(storage, proxy, makeFetch([A_STATUS, IPFY]));
    await new Promise((r) => setTimeout(r, 0));   // let the top-level restore settle
    proxy.mode = null; proxy.rules = null;        // simulate the wipe
    const resp = await callMessage(b, { type: "status" });
    eq(resp.proxyOk, false, "status: proxyOk=false when proxy state wiped");
  }

  console.log("== background: heartbeat offline alert ==");
  {
    const storage = { enabled: true, clientName: "B-Test" };
    const b = loadBackground(storage, {}, makeFetch([]));   // everything down
    await vm.runInContext("heartbeat()", b.ctx);
    await vm.runInContext("heartbeat()", b.ctx);
    await vm.runInContext("heartbeat()", b.ctx);
    ok((storage.failStreak || 0) >= 3, "heartbeat: failure streak counted");
    ok(b.notifications.length >= 1, "heartbeat: offline notification fired once");
    ok(/连不上 A/.test(b.notifications[0] && b.notifications[0].opts.message || ""),
       "heartbeat: notification text mentions A");
  }
  {
    const storage = { enabled: true, clientName: "B-Test", failStreak: 2 };
    const b = loadBackground(storage, {}, makeFetch([A_STATUS]));
    await vm.runInContext("heartbeat()", b.ctx);
    eq(storage.failStreak, 0, "heartbeat: streak reset on success");
    eq(typeof storage.lastOkAt, "number", "heartbeat: lastOkAt written on success");
  }

  console.log("== static assertions ==");
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, "manifest.json"), "utf8"));
  eq(manifest.version, "1.8.0", "manifest: version 1.8.0");
  ok(manifest.permissions.includes("notifications"), "manifest: notifications permission");
  ok(manifest.icons && manifest.icons["128"] === "icon.png", "manifest: icons declared");
  ok(fs.existsSync(path.join(SRC, "icon.png")), "icon.png exists");
  ok(!JSON.stringify(manifest.host_permissions).includes("<all_urls>"),
     "manifest: host_permissions still scoped");

  const bg = fs.readFileSync(path.join(SRC, "background.js"), "utf8");
  const pj = fs.readFileSync(path.join(SRC, "popup.js"), "utf8");
  const html = fs.readFileSync(path.join(SRC, "popup.html"), "utf8");
  ok(bg.includes("PREFLIGHT_TIMEOUT"), "background: preflight constant present");
  ok(bg.includes("emergency_off"), "background: emergency_off handler present");
  ok(!bg.includes("proxyDNS: true"), "background: no illegal proxyDNS field");
  ok(pj.includes("proxyOk === false"), "popup: renders proxy-overwritten state");
  ok(pj.includes("emergency_off"), "popup: emergency button wired");
  ok(html.includes('id="panic"'), "html: panic button present");
  ok(!html.includes("每 8 秒"), "html: stale 8s copy removed");

  const mProbe = /const PROBE_TIMEOUT = (\d+)/.exec(bg);
  const mStatus = /status: (\d+)/.exec(pj);
  ok(mProbe && mStatus && Number(mProbe[1]) * 4 < Number(mStatus[1]),
     "timeout constraint: 4 x PROBE_TIMEOUT < popup status timeout");

  console.log("\n== summary ==");
  console.log("passed: " + passed + "  failed: " + failed);
  if (failed) { failures.forEach((f) => console.log("  FAILED: " + f)); process.exit(1); }
})().catch((e) => { console.error("test runner crashed:", e); process.exit(1); });
