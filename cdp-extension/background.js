// CDP Bridge Extension — 自动连接 ws://127.0.0.1:18765

const WS_URL = 'ws://127.0.0.1:18765';
const PROBE_MS = 5000;
const KEEPALIVE_MIN = 0.4;

let ws = null;
let connecting = false;
let attachedTab = null;
let sharedTab = null;
let tabPromise = null;

function isConnected() { return ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING); }
function isScriptable(t) { return t && /^https?:/.test(t.url); }

function waitTabLoad(id, timeoutMs) {
  return new Promise(r => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(l);
      clearTimeout(timer);
      r();
    };
    const l = (t, i) => { if (t === id && i.status === 'complete') finish(); };
    chrome.tabs.onUpdated.addListener(l);
    const timer = timeoutMs ? setTimeout(finish, timeoutMs) : null;
  });
}

// chrome.debugger 同一时刻只能 attach 一个 tab。并发命令切换 tab 时，
// detach 旧 tab 和 attach 新 tab 之间隔了 await，多个请求同时进来会互相踩踏
// （attachedTab 赋值互相覆盖，后续 sendCommand 挂在未 attach 的 tab 上导致命令永不返回）。
// 用 promise 链把所有 detach/attach 串行化，彻底消除这个竞态。
let attachChain = Promise.resolve();
function withAttachLock(fn) {
  const p = attachChain.then(fn, fn);
  attachChain = p.catch(() => {});
  return p;
}

async function ensureAttached(tabId) {
  return withAttachLock(async () => {
    if (attachedTab === tabId) return;
    if (attachedTab !== null) {
      try { await chrome.debugger.detach({ tabId: attachedTab }); } catch (_) {}
      attachedTab = null;
    }
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedTab = tabId;
  });
}

function detachDebugger() {
  if (attachedTab !== null) { chrome.debugger.detach({ tabId: attachedTab }, () => {}); attachedTab = null; }
  if (sharedTab !== null) { chrome.tabs.remove(sharedTab, () => {}); sharedTab = null; }
}

// attach 类操作同时最多跑 8 条：几十个 worker 一起打进来时，避免几十路
// attach/detach 同时压 Chrome（第 9 条起排队，不报错）。
const MAX_CONCURRENT_OPS = 8;
let activeOps = 0;
const opQueue = [];
function acquireOp() {
  if (activeOps < MAX_CONCURRENT_OPS) { activeOps++; return Promise.resolve(); }
  return new Promise(r => opQueue.push(r));
}
function releaseOp() {
  const next = opQueue.shift();
  if (next) next(); else activeOps--;
}
async function withOpSlot(fn) {
  await acquireOp();
  try { return await fn(); } finally { releaseOp(); }
}

async function ensureTab(url) {
  if (sharedTab) {
    try {
      await chrome.tabs.get(sharedTab);
      if (url) {
        await ensureAttached(sharedTab);
        await chrome.debugger.sendCommand({ tabId: sharedTab }, 'Page.navigate', { url });
        await waitTabLoad(sharedTab, 10000);
      }
      return sharedTab;
    } catch (_) { sharedTab = null; }
  }
  // 并发命令同时进来时只建一个标签页：记住创建中的 promise，而不是只判 sharedTab
  if (!tabPromise) {
    tabPromise = (async () => {
      const tab = await chrome.tabs.create({ url: url || 'about:blank', active: false });
      sharedTab = tab.id;
      await waitTabLoad(sharedTab, 10000);
      return sharedTab;
    })().finally(() => { tabPromise = null; });
  }
  return tabPromise;
}

async function cdpCmd(method, params, tabId, url) {
  if (!tabId) tabId = await ensureTab(url);
  if (!tabId) return { ok: false, error: 'no tabId' };
  return withOpSlot(async () => {
    try {
      await ensureAttached(tabId);
      return { ok: true, data: await chrome.debugger.sendCommand({ tabId }, method, params || {}) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

async function handleExec(code, tabId, url) {
  if (!tabId) tabId = await ensureTab(url);
  if (!tabId) return { ok: false, error: 'no tabId' };
  const newTabs = [];
  // 只认领本 tab 打开的页面，否则并发 exec 会互相把对方开的页算进 newTabs
  const onCreated = (tab) => { if (tab.openerTabId === tabId) newTabs.push(tab); };
  chrome.tabs.onCreated.addListener(onCreated);
  try {
    const expression = '(function(){ return ' + code + ' })()';
    const r = await cdpCmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, tabId);
    if (!r.ok) return r;
    if (r.data.exceptionDetails) return { ok: false, error: r.data.exceptionDetails.exception?.description || 'Runtime.evaluate error' };
    const result = { ok: true, data: r.data.result.value };
    if (newTabs.length > 0) {
      await new Promise(r => setTimeout(r, 500));
      result.newTabs = await Promise.all(newTabs.map(t =>
        chrome.tabs.get(t.id).then(tab => ({ id: tab.id, url: tab.url, title: tab.title })).catch(() => null)
      ).filter(Boolean));
    }
    return result;
  } finally {
    chrome.tabs.onCreated.removeListener(onCreated);
  }
}

function handleTabs() {
  return chrome.tabs.query({}).then(tabs => ({ ok: true, data: tabs.filter(t => /^https?:/.test(t.url)).map(t => ({ id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId })) }))
    .catch(e => ({ ok: false, error: e.message }));
}

// attach 前清理可能的残留 attach。
// 命令超时被 kill 的是 cdp-server 子进程，扩展端进程不受影响：
// 若超时恰发生在 attach 与 detach 之间，该 target 的 attach 会残留，
// 下次 attach 同一 target 会报 "Another debugger is already attached"。
async function attachTarget(targetId) {
  try {
    await chrome.debugger.attach({ targetId }, '1.3');
  } catch (e) {
    if (/already attached/i.test(e.message)) {
      try { await chrome.debugger.detach({ targetId }); } catch (_) {}
      await chrome.debugger.attach({ targetId }, '1.3');
    } else {
      throw e;
    }
  }
}

// 同一 target 上的 attach→命令→detach 必须排队：chrome.debugger 每个 target
// 只允许一个会话，并发进来会互相 detach（报 "Detached while handling command"
// 或 "Another debugger is already attached"）。不同 target 互不影响。
const targetChains = new Map();
function withTargetLock(targetId, fn) {
  const prev = targetChains.get(targetId) || Promise.resolve();
  const p = prev.then(fn, fn);
  const tail = p.catch(() => {});
  targetChains.set(targetId, tail);
  tail.then(() => { if (targetChains.get(targetId) === tail) targetChains.delete(targetId); });
  return p;
}

// 在指定 targetId 上执行 JS（attach → evaluate → detach），同 target 串行
async function execOnTarget(targetId, code) {
  return withTargetLock(targetId, () => withOpSlot(async () => {
    const expression = '(function(){ return ' + code + ' })()';
    try {
      await attachTarget(targetId);
      const r = await chrome.debugger.sendCommand({ targetId }, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true
      });
      await chrome.debugger.detach({ targetId });
      if (r.exceptionDetails) return { ok: false, error: r.exceptionDetails.exception?.description || 'Runtime.evaluate error' };
      return { ok: true, data: r.result.value };
    } catch (e) {
      // 失败也要 detach：页面在 evaluate 期间导航会被 Chrome 强制 detach（报
      // "Detached while handling command"），此时若不清理会在浏览器顶部留下
      // 「正在调试此浏览器」横幅，下次 attach 还要多走一轮 already-attached 恢复。
      try { await chrome.debugger.detach({ targetId }); } catch (_) {}
      return { ok: false, error: e.message };
    }
  }));
}

// 在指定 targetId 上执行 CDP 命令（attach → 命令 → detach），同 target 串行
async function cdpOnTarget(targetId, method, params) {
  return withTargetLock(targetId, () => withOpSlot(async () => {
    try {
      await attachTarget(targetId);
      const r = await chrome.debugger.sendCommand({ targetId }, method, params || {});
      await chrome.debugger.detach({ targetId });
      return { ok: true, data: r };
    } catch (e) {
      try { await chrome.debugger.detach({ targetId }); } catch (_) {}
      return { ok: false, error: e.message };
    }
  }));
}

async function handleBatch(batch, tabId) {
  // 顺序执行：$n.path 占位符引用第 n 条命令的结果，必须等前序完成
  const results = [];
  const resolve = (params) => JSON.parse(JSON.stringify(params || {}).replace(/"\$(\d+)\.([^"]+)"/g, (_, i, path) => {
    let v = results[+i]; for (const k of path.split('.')) v = v?.[k]; return JSON.stringify(v);
  }));
  for (const cmd of batch.commands || []) {
    const tid = cmd.targetId || cmd.tabId || tabId;
    const onTarget = typeof tid === 'string';
    if (cmd.cmd === 'cdp') {
      results.push(onTarget ? await cdpOnTarget(tid, cmd.method, resolve(cmd.params)) : await cdpCmd(cmd.method, resolve(cmd.params), tid));
    } else if (cmd.cmd === 'exec') {
      results.push(onTarget ? await execOnTarget(tid, cmd.code || cmd.js) : await handleExec(cmd.code || cmd.js, tid));
    } else {
      results.push({ ok: false, error: 'unknown cmd: ' + cmd.cmd });
    }
  }
  return { ok: true, results };
}

async function handleMessage(data) {
  const c = data.code;
  if (c && typeof c === 'object') {
    if (c.cmd === 'exec') {
      if (c.targetId) return execOnTarget(c.targetId, c.code || c.js);
      return handleExec(c.code || c.js, c.tabId, c.url);
    }
    if (c.cmd === 'cdp') {
      if (c.targetId) return cdpOnTarget(c.targetId, c.method, c.params);
      return cdpCmd(c.method, c.params, c.tabId, c.url);
    }
    if (c.cmd === 'tabs') return handleTabs();
    if (c.cmd === 'batch') return handleBatch(c, c.tabId);
    if (c.cmd === 'ext') return handleExt(c);
    if (c.method) return cdpCmd(c.method, c.params, c.tabId);
    return { ok: false, error: 'unknown cmd: ' + c.cmd };
  }
  if (typeof c === 'string') return handleExec(c, data.tabId);
  return { ok: false, error: 'invalid format' };
}

// ---- 等待网络响应 ----
// Network 域必须显式 enable 后才推送 Network.* 事件。按 tab 记引用计数：
// 不同 tab 的等待互不阻塞，同一 tab 上多条等待共用一次 enable。
const netStates = new Map(); // tabId -> { count }
function netStateFor(tabId) {
  let s = netStates.get(tabId);
  if (!s) { s = { count: 0 }; netStates.set(tabId, s); }
  return s;
}

// 等待匹配 URL 的请求加载完成，返回该 URL；超时或请求失败时抛错
async function waitForResponse(tabId, pattern, timeoutMs) {
  await ensureAttached(tabId);
  const st = netStateFor(tabId);
  if (st.count === 0) await chrome.debugger.sendCommand({ tabId }, 'Network.enable', {});
  st.count++;
  try {
    return await new Promise((resolve, reject) => {
      const pending = new Map(); // requestId -> url
      let settled = false, timer = null;
      const finish = (err, url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.debugger.onEvent.removeListener(listener);
        if (err) reject(new Error(err)); else resolve(url);
      };
      const listener = (src, method, params) => {
        if (src.tabId !== tabId) return;
        if (method === 'Network.requestWillBeSent') {
          if (params.request && String(params.request.url).indexOf(pattern) >= 0) {
            pending.set(params.requestId, params.request.url);
          }
        } else if (method === 'Network.loadingFinished') {
          if (pending.has(params.requestId)) finish(null, pending.get(params.requestId));
        } else if (method === 'Network.loadingFailed') {
          if (pending.has(params.requestId)) finish('请求失败: ' + pending.get(params.requestId));
        }
      };
      timer = setTimeout(() => finish('timeout'), timeoutMs);
      chrome.debugger.onEvent.addListener(listener);
    });
  } finally {
    st.count--;
    if (st.count === 0) {
      netStates.delete(tabId);
      try { await chrome.debugger.sendCommand({ tabId }, 'Network.disable', {}); } catch (_) {}
    }
  }
}

// ---- 扩展上下文命令（可调用 chrome.debugger / chrome.tabs 等扩展 API）----

async function handleExt(c) {
  const action = c.action;

  // 获取所有 debugger targets（含 OOPIF）
  if (action === 'getTargets') {
    try { return { ok: true, data: await chrome.debugger.getTargets() }; }
    catch (e) { return { ok: false, error: e.message }; }
  }

  // 新建标签页并返回 targetId。用 chrome.tabs.create + getTargets 匹配，
  // 完全不碰 sharedTab/attachedTab 共享单例，支持多客户端并发 new-tab。
  if (action === 'newTab') {
    try {
      const url = c.url || 'about:blank';
      const tab = await chrome.tabs.create({ url, active: false });
      // 等待加载完成，带 3s 兜底（监听器可能错过 already-complete 的 tab）
      await waitTabLoad(tab.id, 3000);
      // 轮询等 target 出现在 getTargets 里（tab 刚创建时可能尚未注册）
      let tid = null;
      for (let i = 0; i < 10 && !tid; i++) {
        const targets = await chrome.debugger.getTargets();
        const t = targets.find(x => x.type === 'page' && x.tabId === tab.id);
        if (t) tid = t.id; else await new Promise(r => setTimeout(r, 100));
      }
      return { ok: true, data: { tabId: tab.id, targetId: tid } };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // 按 targetId / tabId / 当前活动标签页精确关闭
  if (action === 'closeTab') {
    try {
      let tabId = c.tabId;
      if (tabId == null && c.active) {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (active) tabId = active.id;
      }
      if (tabId == null && c.targetId) {
        const targets = await chrome.debugger.getTargets();
        const t = targets.find(x => x.id === c.targetId);
        if (t) tabId = t.tabId;
      }
      if (tabId == null) return { ok: false, error: '未找到可关闭的标签页' };
      await chrome.tabs.remove(tabId);
      return { ok: true, data: { tabId } };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // 按索引切换标签页（chrome.tabs.query 顺序，从 0 开始）
  if (action === 'switchTab') {
    try {
      const tabs = await chrome.tabs.query({});
      const tab = tabs[c.index | 0];
      if (!tab) return { ok: false, error: '标签页索引越界: ' + c.index };
      await chrome.tabs.update(tab.id, { active: true });
      return { ok: true, data: { tabId: tab.id, url: tab.url } };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // 在指定 targetId 上执行 JS（attach → evaluate → detach），与 execOnTarget 同一把 target 锁
  if (action === 'evalOnTarget') {
    const targetId = c.targetId;
    const expression = c.expression;
    return withTargetLock(targetId, () => withOpSlot(async () => {
      try {
        await attachTarget(targetId);
        const r = await chrome.debugger.sendCommand({ targetId }, 'Runtime.evaluate', {
          expression, returnByValue: true, awaitPromise: true
        });
        await chrome.debugger.detach({ targetId });
        if (r.exceptionDetails) return { ok: false, error: r.exceptionDetails.exception?.description || 'evaluate error' };
        return { ok: true, data: r.result.value };
      } catch (e) {
        try { await chrome.debugger.detach({ targetId }); } catch (_) {}
        return { ok: false, error: e.message };
      }
    }));
  }

  // 在指定 targetId 上执行 CDP 命令，与 cdpOnTarget 同一把 target 锁
  if (action === 'cdpOnTarget') {
    const targetId = c.targetId;
    const method = c.method;
    const params = c.params || {};
    return withTargetLock(targetId, () => withOpSlot(async () => {
      try {
        await attachTarget(targetId);
        const r = await chrome.debugger.sendCommand({ targetId }, method, params);
        await chrome.debugger.detach({ targetId });
        return { ok: true, data: r };
      } catch (e) {
        try { await chrome.debugger.detach({ targetId }); } catch (_) {}
        return { ok: false, error: e.message };
      }
    }));
  }

  // 等待匹配 URL 的网络请求加载完成（attach → Network.enable → 监听 → 完成/超时）
  if (action === 'waitResponse') {
    try {
      let tabId = c.tabId;
      if (tabId == null && c.targetId) {
        const targets = await chrome.debugger.getTargets();
        const t = targets.find(x => x.id === c.targetId);
        if (t) tabId = t.tabId;
      }
      if (tabId == null) tabId = sharedTab;
      if (tabId == null) tabId = await ensureTab();
      const timeoutMs = c.timeoutMs > 0 ? c.timeoutMs : 15000;
      const url = await waitForResponse(tabId, String(c.pattern || ''), timeoutMs);
      return { ok: true, data: url };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  return { ok: false, error: 'unknown ext action: ' + action };
}

function wsSend(data) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
}

function probeAndConnect() {
  if (isConnected() || connecting) return;
  connecting = true;
  const scheduleProbe = () => chrome.alarms.create('cdp-probe', { delayInMinutes: PROBE_MS / 60000 });
  fetch('http://127.0.0.1:18765', { method: 'HEAD', signal: AbortSignal.timeout(2000) })
    .then(() => {
      let sock;
      try { sock = new WebSocket(WS_URL); } catch (e) { connecting = false; scheduleProbe(); return; }
      ws = sock;
      sock.onopen = async () => {
        connecting = false;
        updateBadge();
        chrome.alarms.create('cdp-keepalive', { delayInMinutes: KEEPALIVE_MIN });
        const tabs = await chrome.tabs.query({});
        wsSend(JSON.stringify({ type: 'ext_ready', tabs: tabs.filter(isScriptable).map(t => ({ id: t.id, url: t.url, title: t.title })) }));
      };
      // 回调只处理当前连接：旧 socket 晚到的 close 不能把新连接置空，
      // 否则 isConnected 变 false、后续命令全部落空，还顺手删掉 sharedTab。
      sock.onmessage = async (e) => {
        if (ws !== sock) return;
        let d;
        try {
          d = JSON.parse(e.data);
          if (d.type === 'ping') { wsSend(JSON.stringify({ type: 'pong' })); return; }
          if (d.id !== undefined && d.code !== undefined) {
            const r = await handleMessage(d);
            wsSend(JSON.stringify({ type: r.ok ? 'result' : 'error', id: d.id, result: r, error: r.error }));
          }
        } catch (err) {
          // 处理过程异常也要回包，否则调用方只能干等超时
          if (d && d.id !== undefined) {
            wsSend(JSON.stringify({ type: 'error', id: d.id, error: String((err && err.message) || err) }));
          }
        }
      };
      sock.onclose = () => {
        if (ws !== sock) return;
        ws = null;
        connecting = false;
        updateBadge();
        detachDebugger();
        scheduleProbe();
      };
    })
    .catch(() => { connecting = false; scheduleProbe(); });
}

chrome.alarms.onAlarm.addListener(a => {
  if (a.name === 'cdp-keepalive' && isConnected()) {
    wsSend(JSON.stringify({ type: 'ping' }));
    chrome.alarms.create('cdp-keepalive', { delayInMinutes: KEEPALIVE_MIN });
  }
  if (a.name === 'cdp-probe' && (!isConnected())) probeAndConnect();
});

function updateBadge() {
  const on = isConnected();
  // 同步更新，立即生效，确保图标与状态一致
  chrome.action.setBadgeText({ text: on ? 'ON' : 'OFF' });
  chrome.action.setBadgeBackgroundColor({ color: on ? '#45e94d' : '#ff2e2e' });
}

async function sendTabsUpdate() {
  if (!isConnected()) return;
  const tabs = (await chrome.tabs.query({})).filter(t => isScriptable(t.url));
  wsSend(JSON.stringify({ type: 'tabs_update', tabs: tabs.map(t => ({ id: t.id, url: t.url, title: t.title })) }));
}
// 断线时顺手重连：只靠 chrome.alarms 单点探测的话，重连时延没有下限
// （alarms 有最小间隔限制，且 SW 休眠后还要加一次唤醒延迟）。浏览器只要有活动
// 就会触发这些回调，顺带 probeAndConnect() 能把「daemon 刚起、扩展还没连上」
// 这个窗口从数十秒压到一次事件的时间。probeAndConnect 内部已判 isConnected，开销可忽略。
chrome.tabs.onUpdated.addListener((_, changeInfo) => { if (!isConnected()) probeAndConnect(); if (changeInfo.status === 'complete') sendTabsUpdate(); });
chrome.tabs.onRemoved.addListener(() => { if (!isConnected()) probeAndConnect(); sendTabsUpdate(); });
chrome.tabs.onCreated.addListener(() => { if (!isConnected()) probeAndConnect(); sendTabsUpdate(); });

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'popup') {
    port.onMessage.addListener((msg) => {
      if (msg.type === 'getState') {
        port.postMessage({ connected: isConnected() });
      }
    });
  }
});

updateBadge();
probeAndConnect();
chrome.runtime.onStartup.addListener(probeAndConnect);
chrome.runtime.onInstalled.addListener(probeAndConnect);
