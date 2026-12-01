const btn = document.getElementById("toggle");
const card = document.getElementById("card");          // 合并后的状态卡片
const cardTitle = document.getElementById("ctitle");
const cardAge = document.getElementById("gage");
const cardDetail = document.getElementById("cdetail");
const refreshBtn = document.getElementById("refresh");
const errBox = document.getElementById("err");
const diagBtn = document.getElementById("diag");
const diagOut = document.getElementById("diagout");
const panicBtn = document.getElementById("panic");

// All timeouts in one place. Constraint: the background's worst-case probe is
// 4 endpoints x 3s = 12s (see PROBE_TIMEOUT note in background.js), so the
// status timeout here must stay ABOVE 12s or popups will falsely report
// "后台无响应".
const T = { status: 14000, diag: 25000, poll: 15000, panic: 6000 };

// 版本号常驻显示，避免反复确认加载的是哪一版
(function () {
  const el = document.getElementById("ver");
  if (el) {
    try { el.textContent = "v" + chrome.runtime.getManifest().version; }
    catch (e) { el.textContent = "v1.7.0"; }
  }
})();

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function showErr(msg) {
  if (!errBox) return;
  errBox.textContent = msg || "";
  errBox.style.display = msg ? "block" : "none";
}

// MV3 gotcha: chrome.runtime.sendMessage(msg, cb) STILL returns a promise. If
// the service worker was just terminated and the wake-up race is lost, that
// promise REJECTS with "Receiving end does not exist" — swallow it, and retry
// once after a short delay so a freshly-woken worker can answer.
function ask(msg, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      const le = (() => { try { return chrome.runtime.lastError; } catch (e) { return null; } })();
      resolve(res || { __error: (le && le.message) || "后台无响应" });
    };
    const attempt = (n) => {
      try {
        const p = chrome.runtime.sendMessage(msg, (resp) => {
          const le = (() => { try { return chrome.runtime.lastError; } catch (e) { return null; } })();
          if (le && /Receiving end does not exist/i.test(le.message || "") && n < 1) {
            setTimeout(() => attempt(n + 1), 250);
            return;
          }
          finish(resp);
        });
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (e) {
        finish({ __error: String((e && e.message) || e) });
      }
    };
    attempt(0);
    timer = setTimeout(() => finish(null), timeoutMs || 12000);
  });
}

function getEnabled() {
  return new Promise((res) =>
    chrome.storage.local.get("enabled", (d) => res(!!d.enabled))
  );
}

// ---------------------------------------------------------------- 终端名称
const nameInput = document.getElementById("cname");
const savedTip = document.getElementById("saved");
const namePanel = document.getElementById("namePanel");
const nameToggle = document.getElementById("nameToggle");

function getClientName() {
  return new Promise((res) =>
    chrome.storage.local.get("clientName", (d) => res(d.clientName || ""))
  );
}

function syncNameToggle(name) {
  if (!nameToggle) return;
  const open = namePanel && namePanel.style.display !== "none";
  nameToggle.textContent = "终端名称：" + (name || "未设置") + (open ? " ▾" : " ›");
}

// Extensions cannot read the real Windows computer name (browser sandbox).
// Build a stable, friendly name from the OS platform + a persistent code:
// e.g. "B-Win-A7K2". The code is generated once and reused across sessions.
async function autoDeviceName() {
  let os = "PC";
  try {
    const info = await chrome.runtime.getPlatformInfo();
    const map = {
      win: "Win", mac: "Mac", linux: "Linux", android: "Android",
      chromeos: "ChromeOS", ios: "iOS", openbsd: "BSD", fuchsia: "Fuchsia"
    };
    os = map[info && info.os] || (info && info.os ? String(info.os).slice(0, 5) : "PC");
  } catch (e) { /* keep "PC" */ }

  let code = await new Promise((res) => {
    try { chrome.storage.local.get("deviceCode", (v) => res(v && v.deviceCode)); }
    catch (e) { res(null); }
  });
  if (!code) {
    let rnd = 0;
    try {
      const buf = new Uint32Array(1);
      (globalThis.crypto || window.crypto).getRandomValues(buf);
      rnd = buf[0];
    } catch (e) { rnd = Math.floor(Math.random() * 0xffffffff); }
    code = (rnd % 1679616).toString(36).toUpperCase().padStart(4, "0").slice(-4);
    await new Promise((res) => {
      try { chrome.storage.local.set({ deviceCode: code }, res); }
      catch (e) { res(); }
    });
  }
  return "B-" + os + "-" + code;
}

async function ensureClientName() {
  let n = await getClientName();
  if (!n) {
    n = await autoDeviceName();
    await chrome.storage.local.set({ clientName: n });
  }
  syncNameToggle(n);
  if (nameInput && document.activeElement !== nameInput) nameInput.value = n;
  return n;
}

function saveClientName() {
  if (!nameInput) return;
  const n = (nameInput.value || "").trim().slice(0, 32) || "未命名终端";
  chrome.storage.local.set({ clientName: n }, () => {
    syncNameToggle(n);
    if (savedTip) {
      savedTip.textContent = "已保存：" + n;
      setTimeout(() => { savedTip.textContent = ""; }, 2000);
    }
    refreshConn();
  });
}

if (nameToggle && namePanel) {
  nameToggle.addEventListener("click", () => {
    const open = namePanel.style.display !== "none";
    namePanel.style.display = open ? "none" : "block";
    nameToggle.textContent = nameToggle.textContent.replace(
      open ? " ▾" : " ›", open ? " ›" : " ▾"
    );
    if (!open && nameInput) nameInput.focus();
  });
}
if (nameInput) {
  nameInput.addEventListener("change", saveClientName);
  nameInput.addEventListener("blur", saveClientName);
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); nameInput.blur(); }
  });
}

// ---------------------------------------------------------------- 状态渲染
let lastPeer = null;
let refreshing = false;

function fmtAge(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return s + " 秒前";
  const m = Math.floor(s / 60);
  return m < 60 ? m + " 分前" : Math.floor(m / 60) + " 时前";
}

function setCard(kind, title, detailHtml, age) {
  card.className = "card" + (kind ? " " + kind : "");
  cardTitle.textContent = title;
  cardAge.textContent = age || "";
  cardDetail.innerHTML = detailHtml || "";
  const cp = cardDetail.querySelector(".copy");
  if (cp) {
    cp.addEventListener("click", (e) => {
      e.stopPropagation();
      const ip = cp.getAttribute("data-ip") || "";
      try {
        navigator.clipboard.writeText(ip).then(() => {
          cp.textContent = "已复制";
          setTimeout(() => { cp.textContent = "复制"; }, 1500);
        }).catch(() => { cp.textContent = "失败"; });
      } catch (err) { cp.textContent = "失败"; }
    });
  }
}

async function refreshConn() {
  if (refreshing) return;
  refreshing = true;
  try {
    const en = await getEnabled();
    btn.textContent = en ? "关闭（恢复本机）" : "开启（走 A）";
    btn.className = en ? "btn-off" : "btn-on";

    setCard("", "连接检测中…", "", "");
    await ensureClientName();
    const r = await ask({ type: "status" }, T.status);

    if (r && r.__error) {
      setCard("bad", "无法读取状态", esc(r.__error), "");
      showErr("后台未响应。请到 chrome://extensions 找到本扩展 → 点“重新加载”。");
      return;
    }

    const ip = r.ip;
    const probe = r.probe;
    if (probe && probe.ok && probe.host) lastPeer = probe.host;
    else if (r.lastPeer) lastPeer = r.lastPeer;
    // lastOkAt = last SUCCESSFUL heartbeat. On failures the card shows how
    // long ago A was last confirmed reachable — the honest freshness figure.
    const okAge = r.lastOkAt ? fmtAge(r.lastOkAt) : "";

    if (en) {
      if (r.proxyOk === false) {
        // Storage says ON but Chrome's proxy state disagrees: a policy or
        // another extension wiped the setting. Never show a fake "已连接".
        setCard("bad", "代理已被重置",
          "其他扩展或系统策略覆盖了代理设置，流量未走 A。点下方「开启」重新设置。", okAge);
      } else if (ip && probe && probe.ok) {
        const peer = lastPeer ? " · " + lastPeer : "";
        let detail = '<div class="kv"><span>出口 IP：' + esc(ip) + '</span>' +
          '<button class="copy" data-ip="' + esc(ip) + '">复制</button></div>';
        if (probe.clients_online != null)
          detail += '<div>在线终端 ' + probe.clients_online + ' 台</div>';
        if (probe.legacy)
          detail += '<div style="opacity:.8">A 端版本较旧，建议更新 proxyA.exe</div>';
        setCard("ok", "已连接 A" + peer, detail, okAge);
      } else if (ip) {
        setCard("warn", "疑似未走 A",
          "已取到出口 IP 但 A 状态探测失败。若出口 IP 与本机宽带 IP 一致则为直连，点「一键诊断」确认。", okAge);
      } else {
        setCard("bad", "代理已开，但连不上 A",
          "多为 UU 映射断开或 A 机 proxyA 退出。若持续无法上网，点下方「紧急恢复本机网络」。",
          okAge ? "上次成功 " + okAge : "");
      }
    } else {
      setCard("", "本机直连", ip ? "出口 IP：" + esc(ip) : "本机网络异常", "");
    }
  } finally {
    refreshing = false;
  }
}

// ---------------------------------------------------------------- 开关
let switching = false;

function levelHint(level) {
  // Chrome reports controllable_by_this_extension BEFORE set() and
  // controlled_by_this_extension AFTER a successful set(). Both mean
  // "this extension owns the proxy" — healthy, never an error.
  if (!level || level === "controllable_by_this_extension" ||
      level === "controlled_by_this_extension") return null;
  if (level === "controlled_by_other_extensions")
    return "代理被其他扩展占用，本扩展无法切换（禁用其他代理扩展后重试）";
  if (level === "controllable_by_other_extensions")
    return "其他扩展优先级更高，本扩展的设置不会生效";
  if (level === "controlled_by_policy")
    return "代理被组策略/企业策略锁定（chrome://policy 查看），扩展无法修改";
  return "代理控制权：" + level;
}

btn.addEventListener("click", () => {
  if (switching) return;
  switching = true;
  btn.disabled = true;
  btn.textContent = "切换中…";
  showErr("");

  let settled = false;
  let guard = null;
  const finish = (res) => {
    if (settled) return;
    settled = true;
    if (guard) clearTimeout(guard);
    switching = false;
    btn.disabled = false;
    res = res || {};
    const le = (() => { try { return chrome.runtime.lastError; } catch (e) { return null; } })();
    const msg = res.error || (le && le.message) || levelHint(res.level);
    if (msg) showErr("切换失败：" + msg);
    refreshConn();
  };

  try {
    const p = chrome.runtime.sendMessage({ type: "toggle" }, finish);
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch (e) {
    finish({ error: String((e && e.message) || e) });
  }
  guard = setTimeout(() => finish({
    error: "后台无响应。请到 chrome://extensions 找到本扩展 → 点“重新加载”，或点 “Service worker / 查看视图” 看报错"
  }), 8000);
});

if (refreshBtn) refreshBtn.addEventListener("click", () => {
  if (refreshing) return;
  refreshBtn.disabled = true;
  refreshBtn.textContent = "刷新中…";
  refreshConn().finally(() => {
    refreshBtn.disabled = false;
    refreshBtn.textContent = "刷新状态";
  });
});

// Last-resort escape hatch. clear_proxy_B.bat only resets the SYSTEM proxy;
// a proxy set via chrome.proxy can only be cleared here (or by disabling the
// extension). Always available, guarded by a confirm dialog.
if (panicBtn) panicBtn.addEventListener("click", () => {
  if (!window.confirm("确定清除本扩展设置的代理并恢复本机网络？")) return;
  panicBtn.disabled = true;
  panicBtn.textContent = "恢复中…";
  showErr("");
  ask({ type: "emergency_off" }, T.panic).then(() => {
    refreshConn().finally(() => {
      panicBtn.disabled = false;
      panicBtn.textContent = "紧急恢复本机网络（清除此扩展设置的代理）";
    });
  });
});

// ---------------------------------------------------------------- 一键诊断
// attemptLine 返回完整的 HTML 行（色点 + 路径 + 耗时 + 失败原因）
function attemptLine(a) {
  if (!a) return "";
  const ms = (a.ms != null ? a.ms + "ms" : "-");
  let color, label, why = "";
  if (a.ok) {
    color = "var(--ok-fg)";
    label = a.via + " " + a.url + " (" + ms + ")";
  } else if (a.optional) {
    color = "#8c959f";
    label = a.via + " " + a.url + " (" + ms + ")";
    why = "可选（未映射正常）";
  } else {
    color = "var(--bad-fg)";
    label = a.via + " " + a.url + " (" + ms + ")";
    if (a.http != null) why = "HTTP " + a.http;
    else if (a.err) why = String(a.err).replace(/^TypeError:\s*/, "");
  }
  return '<div class="diag-line"><span class="dot" style="color:' + color + '"></span>' +
    '<span>' + esc(label) + '</span>' +
    (why ? '<span class="why">' + esc(why) + '</span>' : '') + '</div>';
}

if (diagBtn) {
  diagBtn.addEventListener("click", async () => {
    diagBtn.disabled = true;
    diagBtn.textContent = "诊断中…";
    diagOut.style.display = "block";
    diagOut.textContent = "诊断中…";

    // Snapshot the previous record BEFORE the worker overwrites lastDiag.
    const prevDiag = await new Promise((res) => {
      try { chrome.storage.local.get("lastDiag", (d) => res(d.lastDiag || null)); }
      catch (e) { res(null); }
    });
    const logArr = await new Promise((res) => {
      try { chrome.storage.local.get("log", (d) => res(d.log || [])); }
      catch (e) { res([]); }
    });
    const res = await ask({ type: "diag" }, T.diag);
    const done = () => { diagBtn.disabled = false; diagBtn.textContent = "一键诊断"; };

    if (!res || res.__error) {
      diagOut.textContent = "扩展后台无响应（" + ((res && res.__error) || "无返回") +
        "）。请到 chrome://extensions 重新加载本扩展后重试。";
      done();
      return;
    }
    if (res.error) { diagOut.textContent = "读取代理设置失败：" + res.error; done(); return; }

    const p = res.probe || {};
    const parts = [];
    const addLine = (s) => parts.push("<div>" + esc(s) + "</div>");
    addLine("扩展版本: " + res.version);
    addLine("开关状态: " + (res.enabled ? "开启（走 A）" : "关闭（本机）"));
    addLine("终端名称: " + (res.clientName || "(未设置)"));
    addLine("代理控制权: " + res.level +
      ((res.level === "controllable_by_this_extension" ||
        res.level === "controlled_by_this_extension") ? "  ✅ 可控制" : "  ⚠️ 不可控制"));
    addLine("当前代理模式: " + (res.mode || "(无)"));
    addLine("A 状态探测: " + (p.ok
      ? "✅ 成功（" + p.via + "，" + (p.ms != null ? p.ms + "ms" : "-") + "）" +
        (p.host ? "，对端=" + p.host : "，A 未返回机器名") +
        (p.clients_online != null ? "，在线终端 " + p.clients_online + " 台" : "")
      : "✕ 全部路径均失败"));
    if (p.attempts && p.attempts.length) {
      addLine("各路径明细:");
      p.attempts.forEach((a) => parts.push(attemptLine(a)));
    }
    const hint = levelHint(res.level);
    if (hint) addLine("⚠️ " + hint);
    if (p.ok && p.legacy) {
      addLine("提示: A 端已应答但为旧版 proxyA.exe（无 magic_ip 应答），请到 A 机用最新 dist\\proxyA.exe 重启。");
    }
    if (!p.ok && res.enabled) {
      const viaProxy = (p.attempts || []).find((a) => a.via === "经代理通道");
      if (viaProxy && !viaProxy.ok) {
        addLine("提示: 「经代理通道」也失败 → 代理链路不通。最常见原因是 UU 端口映射断开，请到 A/B 机重连映射（B:10800 → A:10800）后重试。");
      } else {
        addLine("提示: 主要路径均失败但经代理通道可达，多为浏览器限制直连本地地址，一般不影响使用。");
      }
      addLine("若只有「直连映射」失败而其他路径成功，属正常，不影响使用。");
    }
    if (prevDiag && prevDiag.at) {
      const pp = prevDiag.probe || {};
      addLine("");
      addLine("上次诊断（" + new Date(prevDiag.at).toLocaleString() + "）: " +
        (pp.ok ? "A 可达（" + pp.via + "，" + (pp.host || "无机器名") + "）" : "A 不可达") +
        "，控制权=" + (prevDiag.level || "-") + "，模式=" + (prevDiag.mode || "-"));
    }
    if (logArr && logArr.length) {
      addLine("");
      addLine("最近事件（最多保留 30 条）:");
      logArr.slice(-8).reverse().forEach((e) => {
        addLine("  " + new Date(e.t).toLocaleTimeString() + "  " + e.k +
                (e.d ? " — " + e.d : ""));
      });
    }
    addLine("（每次诊断自动保存到本地，关闭弹窗后仍可回看）");
    diagOut.innerHTML = parts.join("");
    done();
  });
}

refreshConn();
const timer = setInterval(refreshConn, T.poll);
window.addEventListener("unload", () => clearInterval(timer));
