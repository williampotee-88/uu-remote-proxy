// Background service worker (MV3): owns the proxy switch state, heartbeat,
// and ALL network probes (the popup only renders what this returns).
//
// Order matters: the message listener is registered FIRST (right below),
// before anything that could throw (alarms, restore-on-startup, ...).
// If registration happened last, a failure above would leave the popup's
// click with no receiver at all -> "clicking the button does nothing".
//
// Every async branch catches its own errors and ALWAYS calls sendResponse,
// otherwise the popup callback never fires and the UI looks frozen.

// NOTE: do NOT add 'proxyDNS' here. It is not part of the Chrome proxy API
// schema; some Chrome/Edge versions reject the whole set() call with
// "Invalid invocation", leaving the browser in direct mode while the extension
// thinks it is using A. SOCKS5 fixed_servers already sends hostnames to the
// proxy (remote DNS) by default in Chrome.
const PROXY = { scheme: "socks5", host: "127.0.0.1", port: 10800 };

// A's status endpoints, tried in order.
//
// Why there are several: browsing traffic goes through the SOCKS5 proxy
// channel, but "direct to 127.0.0.1" is a DIFFERENT path (loopback is
// bypassed). Some setups forward only the proxy channel, or the browser
// restricts extension access to local addresses — the symptom is that
// browsing works (public IP is shown) while the direct probe times out.
//
// So after the direct attempt we probe THROUGH the proxy itself using a
// reserved IP (240.0.0.1, IANA reserved -> never routed). A answers that
// request locally instead of dialling out. If browsing works at all, this
// path works too; it needs no extra port mapping.
// NOTE on the last entry: the dashboard port (10801) is NOT part of the UU
// mapping, so on machine B it is normally unreachable. It is kept only as a
// bonus path (e.g. when the extension runs on A itself) and is flagged
// optional -> the diagnostic shows it as "not mapped" instead of a red cross,
// which used to look like a failure and sent people chasing a non-issue.
const STATUS_ENDPOINTS = [
  { url: "http://127.0.0.1:10800/api/status", via: "直连映射" },
  { url: "http://240.0.0.1/api/status",        via: "经代理通道" },
  { url: "http://a-status.proxy/api/status",   via: "经代理(域名)" },
  { url: "http://127.0.0.1:10801/api/status",  via: "面板端口", optional: true }
];

// Kept short on purpose: four endpoints are tried in sequence, so 5s each
// meant a 20s worst case that outlived the popup's 14s status timeout.
const PROBE_TIMEOUT = 3000;
// Per-endpoint timeout for the public-IP detectors (2 endpoints -> 8s worst).
const IP_TIMEOUT = 4000;
// Quick single-endpoint preflight used BEFORE enabling the proxy. The direct
// mapped port does NOT go through the proxy (loopback bypass), so it answers
// even while the proxy is off — perfect for "is A alive at all?".
const PREFLIGHT_TIMEOUT = 1500;
// Constraint: probe worst case (4x3s=12s) and IP worst case (2x4s=8s) run in
// PARALLEL inside the "status" message; the popup waits 14s. Never raise
// PROBE_TIMEOUT past ~3s without also raising the popup's status timeout.

function errText(e) {
  try {
    const le = chrome.runtime.lastError;
    if (le) return String(le.message || le);
  } catch (_) { /* ignore */ }
  if (!e) return null;
  return String((e && e.message) || e);
}

function storageGet(keys) {
  return new Promise((res) => {
    try {
      chrome.storage.local.get(keys, (d) => res(d || {}));
    } catch (e) { res({}); }
  });
}

function storageSet(obj) {
  return new Promise((res) => {
    try {
      chrome.storage.local.set(obj, () => res());
    } catch (e) { res(); }
  });
}

// ---------------------------------------------------------------- proxy I/O
// Build the proxy config once; reused for both the regular and incognito
// scopes. Chrome already bypasses loopback by default; we list it explicitly
// so the intent is obvious. Include IPv6 loopback (::1 / [::1]) too — without
// it, an IPv6-literal local site could be sent through A and break.
// NOTE: do NOT add "<-loopback>" to bypassList. In Chrome it *removes* the
// built-in loopback exemption, forcing 127.0.0.1 through the proxy and causing
// a self-loop (the extension forwards its own proxy connections to itself).
function proxyConfig() {
  return {
    mode: "fixed_servers",
    rules: {
      singleProxy: PROXY,
      bypassList: ["127.0.0.1", "localhost", "::1", "[::1]"]
    }
  };
}

// Apply one scope ("regular" / "incognito"). Returns {ok, error}.
// The incognito scope only works if the user enabled "Allow in Incognito"
// for this extension; when unavailable Chrome reports an error, which we
// treat as a best-effort miss — it must never fail the main (regular) toggle.
function applyScope(on, scope) {
  return new Promise((resolve) => {
    try {
      const done = () => {
        const e = errText();
        resolve(e ? { ok: false, error: e } : { ok: true });
      };
      if (on) {
        chrome.proxy.settings.set({ value: proxyConfig(), scope }, done);
      } else {
        chrome.proxy.settings.clear({ scope }, done);
      }
    } catch (e) {
      resolve({ ok: false, error: errText(e) || "unknown" });
    }
  });
}

// Enable/disable the proxy for BOTH scopes. The regular scope is authoritative
// (drives ok/error and storage persistence); incognito is best-effort so a
// user who hasn't granted incognito access still gets a working regular proxy.
function setProxy(on) {
  return applyScope(on, "regular").then(async (reg) => {
    const inc = await applyScope(on, "incognito");
    return {
      ok: reg.ok,
      error: reg.error || null,
      incognitoOk: inc.ok,
      incognitoError: inc.error || null
    };
  });
}

function proxyState(incognito) {
  return new Promise((resolve) => {
    try {
      chrome.proxy.settings.get({ incognito: !!incognito }, (d) => {
        const e = errText();
        if (e) return resolve({ error: e });
        d = d || {};
        resolve({
          level: d.levelOfControl || null,
          mode: (d.value && d.value.mode) || null,
          rules: (d.value && d.value.rules) || null
        });
      });
    } catch (e) {
      resolve({ error: errText(e) || "unknown" });
    }
  });
}

// True when incognito windows are also routed through A on the expected port.
// A missing incognito setting (no incognito access granted) => false, which the
// popup surfaces as a warning rather than silently leaking the real IP.
async function incognitoProtected() {
  const ps = await proxyState(true);
  if (ps.error || !ps.mode) return false;
  const port = ps.rules && ps.rules.singleProxy && ps.rules.singleProxy.port;
  return ps.mode === "fixed_servers" && port === 10800;
}

// ------------------------------------------------------------------ probing
// Endpoints that echo the caller's public IP (proves the borrowed link works).
const DETECT = [
  "https://api.ipify.org?format=json",
  "https://ipwho.is/"
];

function parseIp(text) {
  try {
    const j = JSON.parse(text);
    if (j && j.ip) return j.ip;
  } catch (e) { /* not JSON */ }
  const m = text && text.match(/(\d{1,3}\.){3}\d{1,3}/);
  return m ? m[0] : null;
}

async function fetchIp() {
  for (const u of DETECT) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), IP_TIMEOUT);
      let r, text = null;
      try {
        r = await fetch(u, { signal: ctrl.signal });
        // body read stays inside the abort timer: a hung response body must
        // not outlive the timeout (previously cleared too early)
        if (r.ok) text = await r.text();
      } finally {
        clearTimeout(t);
      }
      if (text) {
        const ip = parseIp(text);
        if (ip) return ip;
      }
    } catch (e) { /* try next endpoint */ }
  }
  return null;
}

// Probe A's status. Records every attempt so the diagnostic can show exactly
// which path works and which does not (no more guessing).
async function probeStatus(name) {
  const q = "?client=" + encodeURIComponent(name || "未命名终端");
  const attempts = [];
  for (const ep of STATUS_ENDPOINTS) {
    const t0 = Date.now();
    let rec = { url: ep.url, via: ep.via, ok: false, optional: !!ep.optional };
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT);
      let r, j = null;
      try {
        r = await fetch(ep.url + q, { signal: ctrl.signal, cache: "no-store" });
        rec.ms = Date.now() - t0;
        if (r.ok) j = await r.json();   // body read still covered by the abort timer
        else rec.http = r.status;
      } finally {
        clearTimeout(t);
      }
      if (j) {
        rec.ok = true;
        attempts.push(rec);
        return {
          ok: true, url: ep.url, via: ep.via, ms: rec.ms,
          host: j.host || null,
          clients_online: (j.clients_online != null ? j.clients_online : null),
          // magic_ip is reported by the FIXED A build (>= the one that also
          // sends the response body). Its absence means A answered but is
          // an older build -> prompt the user to update proxyA.exe.
          legacy: (j.magic_ip == null),
          attempts: attempts
        };
      }
    } catch (e) {
      rec.ms = rec.ms || Date.now() - t0;
      rec.err = String((e && e.message) || e);
    }
    attempts.push(rec);
  }
  return { ok: false, attempts: attempts };
}

// ------------------------------------------------------------------ preflight
// One fast, single-endpoint check used before switching the proxy ON. The
// browser bypasses the proxy for loopback, so this answers even while the
// proxy is still OFF — exactly what we need to avoid black-holing all
// browser traffic into a dead port.
async function probeQuick(name) {
  const q = "?client=" + encodeURIComponent(name || "未命名终端");
  const t0 = Date.now();
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), PREFLIGHT_TIMEOUT);
    let j = null;
    try {
      const r = await fetch("http://127.0.0.1:10800/api/status" + q,
        { signal: ctrl.signal, cache: "no-store" });
      if (r.ok) j = await r.json();
    } finally {
      clearTimeout(t);
    }
    if (j) return { ok: true, ms: Date.now() - t0, host: j.host || null };
    return { ok: false, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0 };
  }
}

// ----------------------------------------------------------------- diagnostics
// Lightweight in-memory ring buffer persisted to storage.local so the popup
// can show recent events even after the service worker was recycled.
async function logEvent(kind, detail) {
  try {
    const d = await storageGet("log");
    const arr = (d && Array.isArray(d.log)) ? d.log : [];
    arr.push({ t: Date.now(), k: String(kind).slice(0, 40),
               d: String(detail || "").slice(0, 200) });
    while (arr.length > 30) arr.shift();
    await storageSet({ log: arr });
  } catch (e) { /* logging must never break the caller */ }
}

// Alert once (not spam) after repeated heartbeat failures.
function notifyOffline(streak) {
  try {
    chrome.storage.local.get("offlineNotified", (v) => {
      if (v && v.offlineNotified) return;
      chrome.storage.local.set({ offlineNotified: true });
      try {
        chrome.notifications.create("viaA-offline", {
          type: "basic",
          iconUrl: "icon.png",
          title: "Via A Proxy：连接中断",
          message: "已连续 " + streak + " 次连不上 A。浏览器可能已无法上网，" +
                   "请检查 A 机 proxyA 或 UU 映射；也可点扩展图标 → 紧急恢复本机网络。"
        });
      } catch (e) { /* notifications unavailable */ }
    });
  } catch (e) { /* ignore */ }
}
// Report this browser's terminal name to A so A's dashboard can list which
// machines are borrowing its network. Runs even when the popup is closed.
async function heartbeat() {
  let d = {};
  try {
    d = await storageGet(["enabled", "clientName", "failStreak"]);
  } catch (e) { return null; }
  if (!d.enabled) return null;   // not borrowing A's network -> don't register
  const st = await probeStatus(d.clientName || "未命名终端");
  if (st && st.ok) {
    // Recovered (or still healthy): reset the failure streak and clear the
    // "offline" notification latch so a future outage can alert again.
    if ((d.failStreak || 0) > 0) logEvent("heartbeat-recovered", "对端 " + (st.host || "?"));
    storageSet({ lastPeer: st.host || null, lastVia: st.via || null,
                 lastOkAt: Date.now(), lastProbeAt: Date.now(),
                 failStreak: 0, offlineNotified: false }).catch(() => {});
    return st;
  }
  // Failed attempt: count the streak and alert once after 3 consecutive
  // failures. lastOkAt is intentionally NOT updated — the popup shows it
  // as "上次成功 N 前", which is the honest number.
  const streak = ((d.failStreak || 0) + 1);
  storageSet({ lastProbeAt: Date.now(), failStreak: streak }).catch(() => {});
  logEvent("heartbeat-fail", "连续 " + streak + " 次");
  if (streak >= 3) notifyOffline(streak);
  return null;
}

// ------------------------------------------------------------ message router
// Serializes toggle handling: two popups clicking at once must not race the
// storage write (the popup has its own button lock, but background is the
// single source of truth).
let toggleBusy = false;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      const type = (msg && msg.type) || "";

      // One-shot snapshot for the popup: switch state + public IP + A status.
      if (type === "status") {
        const d = await storageGet(["enabled", "clientName", "lastPeer",
                                    "lastOkAt", "lastProbeAt"]);
        const ps = await proxyState();
        const en = !!d.enabled;
        // Cross-check: storage says ON but Chrome's actual proxy state was
        // wiped (policy / another extension). Without this the card would
        // happily show "已连接 A" while browsing direct — the exact false
        // positive the old proxyDNS bug produced.
        const rulesPort = (ps.rules && ps.rules.singleProxy &&
                           ps.rules.singleProxy.port) || null;
        const proxyOk = !en || (ps.mode === "fixed_servers" && rulesPort === 10800);
        if (en && !proxyOk) logEvent("proxy-overwritten",
          "mode=" + (ps.mode || "无") + " level=" + (ps.level || "?"));
        const [ip, st, incOk] = await Promise.all([
          fetchIp(),
          en ? probeStatus(d.clientName) : Promise.resolve(null),
          en ? incognitoProtected() : Promise.resolve(true)
        ]);
        if (st && st.ok && st.host) storageSet({ lastPeer: st.host }).catch(() => {});
        return sendResponse({
          enabled: en,
          level: ps.level || null,
          mode: ps.mode || null,
          error: ps.error || null,
          proxyOk: proxyOk,
          incognitoOk: incOk,
          ip: ip,
          probe: st,
          lastPeer: (st && st.ok && st.host) ? st.host : (d.lastPeer || null),
          // Last SUCCESSFUL confirmation of A (heartbeat). The popup shows
          // this as "xx 秒前" — an honest "freshness" figure.
          lastOkAt: d.lastOkAt || null,
          lastProbeAt: d.lastProbeAt || null
        });
      }

      if (type === "get") {
        const d = await storageGet("enabled");
        const ps = await proxyState();
        return sendResponse({ enabled: !!d.enabled, level: ps.level || null,
                              mode: ps.mode || null, error: ps.error || null });
      }

      if (type === "toggle") {
        if (toggleBusy) {
          return sendResponse({ error: "上一次切换仍在进行中，请稍候再试", busy: true });
        }
        toggleBusy = true;
        try {
          const d = await storageGet(["enabled", "clientName"]);
          const next = !d.enabled;
          if (next) {
            // Preflight BEFORE black-holing browser traffic into a dead port:
            // if A is unreachable, refuse to enable and keep direct access.
            const pre = await probeQuick(d.clientName);
            if (!pre.ok) {
              logEvent("toggle-refused", "A 不可达，保持本机网络");
              return sendResponse({
                enabled: false, ok: false, refused: true,
                error: "连不上 A 机（proxyA 未运行或 UU 映射未开），已保持本机网络，未开启代理。"
              });
            }
          }
          const r = await setProxy(next);
          // Only persist when Chrome actually accepted the change. Otherwise
          // the popup would show "via A" while the browser is still in direct
          // mode (exactly what the illegal proxyDNS field used to cause).
          const effective = r.ok ? next : !!d.enabled;
          if (r.ok) {
            await storageSet({ enabled: next });
            logEvent(next ? "proxy-on" : "proxy-off",
                     "成功" + (next && !r.incognitoOk ? "（无痕未授权）" : ""));
          } else {
            logEvent("proxy-set-fail", r.error || "unknown");
          }
          const ps = await proxyState();
          const incOk = effective ? await incognitoProtected() : false;
          const out = {
            enabled: effective,
            ok: r.ok,
            error: r.error || null,
            level: ps.level || null,
            mode: ps.mode || null,
            incognitoOk: incOk
          };
          if (effective) {
            // register immediately instead of waiting for the next alarm tick
            heartbeat().catch(() => {});
          }
          return sendResponse(out);
        } finally {
          toggleBusy = false;
        }
      }

      if (type === "emergency_off") {
        // Last-resort escape hatch: clear the proxy no matter what state the
        // UI thinks it is in, so a wedged extension can never keep the
        // browser offline. clear_proxy_B.bat cannot undo extension-set
        // proxies — only this can.
        await Promise.all(["regular", "incognito"].map((scope) =>
          new Promise((res) => {
            try {
              chrome.proxy.settings.clear({ scope }, () => {
                void chrome.runtime.lastError; res();
              });
            } catch (e) { res(); }
          })
        ));
        await storageSet({ enabled: false, failStreak: 0, offlineNotified: false });
        logEvent("emergency-off", "手动紧急恢复");
        return sendResponse({ ok: true, enabled: false });
      }

      if (type === "heartbeat") {
        const d = await storageGet(["enabled", "clientName"]);
        const st = d.enabled ? await probeStatus(d.clientName) : null;
        return sendResponse({ enabled: !!d.enabled, probe: st });
      }

      if (type === "diag") {
        const d = await storageGet(["enabled", "clientName"]);
        const ps = await proxyState();
        const st = await probeStatus(d.clientName || "未命名终端");
        const incOk = await incognitoProtected();
        const out = {
          version: chrome.runtime.getManifest().version,
          enabled: !!d.enabled,
          clientName: d.clientName || null,
          level: ps.level || null,          // controllable_by_this_extension?
          mode: ps.mode || null,
          rules: ps.rules || null,
          incognitoOk: incOk,
          probe: st,
          error: ps.error || null
        };
        // Persist every diagnostic so the popup can show "last result" even
        // after the popup closes or the service worker is recycled.
        out.at = Date.now();
        storageSet({ lastDiag: out }).catch(() => {});
        return sendResponse(out);
      }

      return sendResponse({ error: "unknown message type: " + type });
    } catch (e) {
      return sendResponse({ error: errText(e) || "background crashed" });
    }
  })();
  return true;   // keep the response channel open for the async reply
});

// ---------------------------------------------------- anything below may fail
// without affecting the message listener registered above.
try {
  chrome.alarms.create("heartbeat", { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a && a.name === "heartbeat") heartbeat().catch(() => {});
  });
  chrome.runtime.onInstalled.addListener(() => {
    // Re-apply the current state so a previously stored bypass list (e.g. a
    // bad one from an older build) is replaced with the corrected rules.
    storageGet("enabled").then((d) => {
      if (d.enabled) setProxy(true).catch(() => {});
      return heartbeat();
    }).catch(() => {});
  });
  chrome.runtime.onStartup.addListener(() => {
  // Chrome persists proxy settings across restarts, but a policy or another
  // extension may have cleared them while we were away — self-heal here.
  storageGet("enabled").then((d) => {
    if (d.enabled) {
      proxyState().then((ps) => {
        if (!ps.error && ps.mode !== "fixed_servers") setProxy(true).catch(() => {});
      }).catch(() => {});
    }
    return heartbeat();
  }).catch(() => {});
});
} catch (e) {
  // alarms unavailable -> heartbeats degrade to popup-open-only. Not fatal.
}

// Restore last state on startup.
storageGet("enabled").then((d) => {
  if (d.enabled) setProxy(true).catch(() => {});
});
