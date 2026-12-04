importScripts('auth-core.js')
importScripts('config-core.js')

// 官网（docs 页面）与扩展之间的桥接：
// 1) ping：官网检测扩展是否已安装
// 2) open-import：官网把链接里的加密配置暂存后打开配置页，由配置页接手导入
// 注意：manifest 允许所有扩展发消息（授权管理需要），这里只接受网页来源，扩展发来的 kdocs-* 一律忽略，
// 防止任意扩展借着官网桥接写 pendingImport 或反复打开配置页。
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return
  if (sender && sender.id) return

  if (msg.type === 'kdocs-fetcher-ping') {
    sendResponse({ ok: true, version: chrome.runtime.getManifest().version })
    return
  }

  if (msg.type === 'kdocs-fetcher-open-import' && msg.payload) {
    // 配置页尚未打开，先把加密数据暂存到本地存储
    chrome.storage.local.set({ pendingImport: msg.payload }, () => {
      chrome.runtime.openOptionsPage()
      sendResponse({ ok: !chrome.runtime.lastError })
    })
    return true // 异步响应
  }
})

// ===== 点击扩展图标的打开方式：弹窗（默认）或侧边栏 =====
// manifest 不再声明 default_popup：一旦声明，action.onClicked 就不会触发。
// 改为按模式显式设置弹窗——侧边栏模式下 popup 为空，点击才能落到 onClicked。
const ACTION_POPUP = 'popup.html'

function applyOpenMode(mode) {
  if (!chrome.action || !chrome.action.setPopup) return
  const canPanel = Boolean(chrome.sidePanel && chrome.sidePanel.open)
  const usePanel = mode === 'panel' && canPanel
  chrome.action.setPopup({ popup: usePanel ? '' : ACTION_POPUP })
  // 显式声明主界面路径，避免此前打开过向导时路径残留
  if (usePanel && chrome.sidePanel.setOptions) {
    chrome.sidePanel.setOptions({ path: ACTION_POPUP, enabled: true }).catch(() => {})
  }
}

function refreshOpenMode() {
  chrome.storage.local.get('defaultOpenMode', (cfg) => {
    applyOpenMode(cfg.defaultOpenMode === 'panel' ? 'panel' : 'popup')
  })
}

// 切换模式：立即生效；从侧边栏切回弹窗时关闭已打开的侧边栏
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.defaultOpenMode) return
  const mode = changes.defaultOpenMode.newValue === 'panel' ? 'panel' : 'popup'
  applyOpenMode(mode)
  if (mode === 'popup' && chrome.sidePanel && chrome.sidePanel.close) {
    try { chrome.sidePanel.close() } catch (_) {}
  }
})

chrome.action.onClicked.addListener((tab) => {
  // 必须先同步调用 open()：sidePanel.open 要求处于用户手势的调用栈内，
  // 若先 await 读存储再调用，部分版本会直接拒绝（表现为点击无反应）。
  if (!chrome.sidePanel || !chrome.sidePanel.open) {
    chrome.windows.create({ url: chrome.runtime.getURL(ACTION_POPUP), type: 'popup', width: 360, height: 520 })
    return
  }
  const windowId = tab && tab.windowId ? tab.windowId : undefined
  const openPromise = windowId ? chrome.sidePanel.open({ windowId }) : chrome.windows.getCurrent().then((w) => chrome.sidePanel.open({ windowId: w.id }))
  Promise.resolve(openPromise)
    .then(() => chrome.sidePanel.setOptions({ path: ACTION_POPUP, enabled: true }))
    .catch(() => {
      // 侧边栏不可用时回退为独立窗口
      chrome.windows.create({ url: chrome.runtime.getURL(ACTION_POPUP), type: 'popup', width: 360, height: 520 })
    })
})

chrome.runtime.onInstalled.addListener(refreshOpenMode)
chrome.runtime.onStartup.addListener(refreshOpenMode)
async function bindLegacyGrants() {
  const state = await ConfigCore.getState()
  if (!state.active) return
  const res = await chrome.storage.local.get('authGrants')
  const grants = Array.isArray(res.authGrants) ? res.authGrants : []
  const pending = grants.filter((g) => g && !g.configId)
  if (!pending.length) return
  const next = grants.map((g) => g && !g.configId
    ? Object.assign({}, g, { configId: state.active.id, configName: state.active.name })
    : g)
  await chrome.storage.local.set({ authGrants: next })
}

let configBootstrapPromise = null
function bootstrapConfig() {
  if (!configBootstrapPromise) {
    configBootstrapPromise = ConfigCore.ensure().then(bindLegacyGrants).catch(() => {})
  }
  return configBootstrapPromise
}
chrome.runtime.onInstalled.addListener(bootstrapConfig)
chrome.runtime.onStartup.addListener(bootstrapConfig)
bootstrapConfig()
refreshOpenMode()

// ===== 右键菜单「获取数据并粘贴」：拉取最新数据并把自动复制字段粘贴到光标所在输入框 =====
const PASTE_MENU_ID = 'kdocs-fetcher-paste'
// contextMenus 没有 get，用内存标记当前是否已注册（service worker 重启后会重新按存储注册）
let pasteMenuCreated = false

function updatePasteMenu(cfg) {
  const enabled = cfg.contextMenuPaste === true && !!cfg.autoCopyField
  if (enabled && pasteMenuCreated) return
  chrome.contextMenus.removeAll(() => {
    pasteMenuCreated = false
    if (!enabled) return
    chrome.contextMenus.create({
      id: PASTE_MENU_ID,
      title: '获取数据并粘贴',
      contexts: ['editable']
    }, () => {
      if (chrome.runtime.lastError) return
      pasteMenuCreated = true
    })
  })
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['contextMenuPaste', 'autoCopyField'], updatePasteMenu)
})
// service worker 被回收后重启时，事件监听器只有在事件触发时才会重新加载脚本，
// 这时内存标记已丢失，需要重新按存储状态注册，避免菜单丢失
function refreshPasteMenu() {
  chrome.storage.local.get(['contextMenuPaste', 'autoCopyField'], updatePasteMenu)
}
chrome.runtime.onStartup.addListener(refreshPasteMenu)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if (changes.contextMenuPaste || changes.autoCopyField) refreshPasteMenu()
})
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== PASTE_MENU_ID || !tab || !tab.id) return
  const tabId = tab.id
  // 通过内容脚本更新页面上的进度气泡；注入失败时静默忽略（不影响粘贴流程）
  const notify = (msg) => chrome.tabs.sendMessage(tabId, msg).catch(() => {})

  const cfg = await chrome.storage.local.get([
    'locked', 'webhookUrl', 'token', 'sheet', 'fields', 'order', 'autoCopyField', 'displayFields', 'charByCharPaste'
  ])
  if (cfg.locked) {
    notify({ type: 'kdocs-fetcher-paste-error', message: '扩展已锁定，请先解锁' })
    return
  }
  if (!cfg.webhookUrl || !cfg.token || !cfg.autoCopyField) {
    notify({ type: 'kdocs-fetcher-paste-error', message: '尚未完成配置或未设置自动复制字段' })
    return
  }
  const fields = Array.isArray(cfg.fields) ? cfg.fields : []
  if (!fields.length) {
    notify({ type: 'kdocs-fetcher-paste-error', message: '尚未配置要拉取的字段' })
    return
  }

  // 先确保页面已注入内容脚本（扩展安装前已打开的页面没有注入），再显示「获取中」气泡
  try {
    await ensureContentScript(tabId)
  } catch (_) {
    return
  }
  notify({ type: 'kdocs-fetcher-paste-start' })

  let value = ''
  try {
    value = await fetchAutoCopyValue(cfg, fields)
  } catch (e) {
    notify({ type: 'kdocs-fetcher-paste-error', message: e && e.message ? e.message : '未知错误' })
    return
  }
  if (!value) {
    notify({ type: 'kdocs-fetcher-paste-error', message: '未获取到「' + cfg.autoCopyField + '」的数据' })
    return
  }

  // 粘贴成功/失败都由内容脚本用气泡反馈
  notify({ type: 'kdocs-fetcher-paste', value, charByChar: cfg.charByCharPaste === true })
})

// 内容脚本未注入时（如扩展安装前已打开的页面）动态注入；已注入则跳过
async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'kdocs-fetcher-ping' })
    return
  } catch (_) {}
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })
}

// 拉取最新一条数据，返回自动复制字段的值；失败时抛出异常
async function fetchAutoCopyValue(cfg, fields) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  let res
  try {
    res = await fetch(cfg.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'AirScript-Token': cfg.token
      },
      body: JSON.stringify({ Context: { argv: { fields, order: cfg.order === 'top' ? 'top' : 'bottom', ...(cfg.sheet ? { sheet: cfg.sheet } : {}) } } }),
      signal: controller.signal
    })
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时（10 秒），请稍后重试')
    throw new Error('网络请求失败：' + (e && e.message ? e.message : '未知错误'))
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok) throw new Error('接口返回 HTTP ' + res.status + '（请检查 Webhook 链接与脚本令牌）')
  let json
  try {
    json = await res.json()
  } catch (e) {
    throw new Error('响应解析失败：' + (e && e.message ? e.message : '未知错误'))
  }
  const result = json && json.data && json.data.result
  if (!result || !result.ok || !Array.isArray(result.fields)) {
    throw new Error((result && result.error) || '脚本返回失败')
  }
  const base = String(cfg.autoCopyField).split('=')[0].split(':')[0].trim()
  const hit = result.fields.find((f) => f && !f.error && (f.name === base || cfg.autoCopyField === f.name || cfg.autoCopyField === f.raw))
  return hit ? String(hit.value) : ''
}

// ===================== 授权管理：其他拓展访问网关 =====================
// 设计目标：
// 1) 其他拓展只能读「用户逐项勾选的字段」，永远拿不到 webhookUrl / token / 锁定状态等配置；
// 2) 总开关默认关闭，授权页逐次确认，可拉黑；
// 3) 频率限制：默认 10 次/分钟、30 次/5 分钟；声明并获批高频权限的拓展放宽到 60 次/分钟、300 次/5 分钟；
//    5 分钟窗口满额后暂停 5 分钟并弹出独立提示窗口。
const Auth = self.AuthCore
const AUTH_PAGE = 'auth.html'
const AUTH_ALERT_PAGE = 'auth-alert.html'
const AUTH_PAGE_URL = () => chrome.runtime.getURL(AUTH_PAGE)
const AUTH_ALERT_URL = () => chrome.runtime.getURL(AUTH_ALERT_PAGE)

function authError(code, message, extra) {
  return { ok: false, error: Object.assign({ code: code, message: message }, extra || {}) }
}

async function readAuthState() {
  const res = await chrome.storage.local.get([
    Auth.KEYS.SETTINGS,
    Auth.KEYS.GRANTS,
    Auth.KEYS.BLACKLIST,
    Auth.KEYS.REQUESTS,
    Auth.KEYS.LOGS
  ])
  const settings = res[Auth.KEYS.SETTINGS]
  return {
    settings: settings && typeof settings === 'object' ? Object.assign({ enabled: false }, settings) : { enabled: false },
    grants: Array.isArray(res[Auth.KEYS.GRANTS]) ? res[Auth.KEYS.GRANTS] : [],
    blacklist: Array.isArray(res[Auth.KEYS.BLACKLIST]) ? res[Auth.KEYS.BLACKLIST] : [],
    requests: Array.isArray(res[Auth.KEYS.REQUESTS]) ? res[Auth.KEYS.REQUESTS] : [],
    logs: Array.isArray(res[Auth.KEYS.LOGS]) ? res[Auth.KEYS.LOGS] : []
  }
}

// 日志串行写入，避免并发请求互相覆盖
let authLogQueue = Promise.resolve()
function authLog(entry) {
  const item = Object.assign({ t: Date.now(), ok: true }, entry || {})
  authLogQueue = authLogQueue.then(async () => {
    const res = await chrome.storage.local.get(Auth.KEYS.LOGS)
    const logs = Array.isArray(res[Auth.KEYS.LOGS]) ? res[Auth.KEYS.LOGS] : []
    const next = [item].concat(logs).slice(0, Auth.LOG_MAX)
    await chrome.storage.local.set({ [Auth.KEYS.LOGS]: next })
  }).catch(() => {})
  return authLogQueue
}

// ===== 频率状态：storage.session 优先（浏览器重启即清零，避免长期累积） =====
let authRateCache = null
let authRateQueue = Promise.resolve()

function authRateStore() {
  return (chrome.storage && chrome.storage.session) ? chrome.storage.session : chrome.storage.local
}

async function loadAuthRateCache() {
  if (authRateCache) return authRateCache
  const store = authRateStore()
  let res = {}
  try { res = await store.get(Auth.KEYS.RATE) } catch (_) { res = {} }
  const saved = res[Auth.KEYS.RATE]
  authRateCache = saved && typeof saved === 'object' ? saved : {}
  return authRateCache
}

function runAuthRateExclusive(task) {
  const p = authRateQueue.then(task, task)
  authRateQueue = p.catch(() => {})
  return p
}

function checkExtRate(extId, highFreq) {
  return runAuthRateExclusive(async () => {
    const all = await loadAuthRateCache()
    const result = Auth.checkRate(all[extId], Date.now(), Auth.limitsFor(highFreq))
    if (result.state) {
      all[extId] = result.state
      try { await authRateStore().set({ [Auth.KEYS.RATE]: all }) } catch (_) {}
    }
    return result
  })
}

// ===== 页面定位：同一拓展已有授权页/提示窗时聚焦，不重复开 =====
async function findExtensionTab(urlPrefix) {
  if (!chrome.runtime.getContexts) return null
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] })
    const hit = contexts.find((c) => c && typeof c.documentUrl === 'string' && c.documentUrl.startsWith(urlPrefix))
    if (!hit || hit.tabId == null) return null
    return { tabId: hit.tabId, windowId: hit.windowId == null ? null : hit.windowId }
  } catch (_) {
    return null
  }
}

async function focusExtensionTab(hit) {
  try { await chrome.tabs.update(hit.tabId, { active: true }) } catch (_) {}
  if (hit.windowId != null) {
    try { await chrome.windows.update(hit.windowId, { focused: true }) } catch (_) {}
  }
}

async function openAuthPage(extId) {
  const prefix = AUTH_PAGE_URL() + '?ext=' + encodeURIComponent(extId)
  const existing = await findExtensionTab(prefix)
  if (existing) {
    await focusExtensionTab(existing)
    return { reused: true }
  }
  const tab = await chrome.tabs.create({ url: prefix, active: true })
  if (tab && tab.windowId != null) {
    try { await chrome.windows.update(tab.windowId, { focused: true }) } catch (_) {}
  }
  return { reused: false }
}

async function openAuthAlert(extId, name, info) {
  const query = '?ext=' + encodeURIComponent(extId)
    + '&name=' + encodeURIComponent(name || '')
    + '&until=' + encodeURIComponent(String(info && info.suspendedUntil || ''))
    + '&limit=' + encodeURIComponent(String(info && info.limits ? info.limits.perFiveMin : ''))
  const prefix = AUTH_ALERT_URL() + query
  const existing = await findExtensionTab(prefix)
  if (existing) {
    await focusExtensionTab(existing)
    return
  }
  try {
    return await chrome.windows.create({ url: prefix, type: 'popup', width: 420, height: 320, focused: true })
  } catch (_) {
    // 窗口创建失败时退化为标签页，保证提示可见
    try { return await chrome.tabs.create({ url: prefix }) } catch (_e) { return null }
  }
}

// 通知申请方结果（对方不一定在监听，失败静默）
function notifyRequester(extId, payload) {
  if (!extId) return
  try {
    chrome.runtime.sendMessage(extId, Object.assign({ type: 'dbsheet:auth-result' }, payload || {}), () => {
      try { void chrome.runtime.lastError } catch (_) {}
    })
  } catch (_) {}
}

// ===== 数据拉取（仅后台使用；响应里只保留字段名与值） =====
async function fetchLatestForExternal(cfg, argv) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  let res
  try {
    res = await fetch(cfg.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'AirScript-Token': cfg.token
      },
      body: JSON.stringify({ Context: { argv: argv } }),
      signal: controller.signal
    })
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时（10 秒），请稍后重试')
    throw new Error('网络请求失败：' + (e && e.message ? e.message : '未知错误'))
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok) throw new Error('数据接口返回 HTTP ' + res.status)
  let json
  try {
    json = await res.json()
  } catch (e) {
    throw new Error('响应解析失败')
  }
  if (json.status !== 'finished' || json.error) {
    throw new Error('脚本执行失败：' + String(json.error || json.status || '未知错误'))
  }
  const result = json.data && json.data.result
  if (!result || typeof result !== 'object') throw new Error('脚本未返回有效结果')
  if (!result.ok) throw new Error(String(result.error || '脚本返回失败'))
  if (!Array.isArray(result.fields)) throw new Error('脚本响应格式不正确')
  return result
}

function normalizeGrantFields(grant) {
  return Array.isArray(grant && grant.fields) ? grant.fields : []
}

// ===== 外部消息处理 =====
async function handleExternalAuthMessage(msg, sender) {
  const extId = sender && sender.id ? String(sender.id) : ''
  if (!extId) return { ok: false, error: { code: 'FORBIDDEN', message: '无法识别消息来源' } }

  const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {}

  if (msg.type === 'dbsheet:ping') {
    return { ok: true, product: 'DBSheet-helper', version: chrome.runtime.getManifest().version }
  }

  if (msg.type === 'dbsheet:auth-status') {
    const st = await readAuthState()
    const grant = Auth.findGrant(st.grants, extId)
    const black = Auth.findBlackEntry(st.blacklist, extId)
    const request = st.requests.find((r) => r && r.extId === extId) || null
    if (black) return { ok: true, state: 'blacklisted' }
    if (!st.settings.enabled) return { ok: true, state: 'disabled' }
    if (grant) {
      const grantConfig = grant.configId ? ConfigCore.findConfig((await ConfigCore.getState()).configs, grant.configId) : null
      return {
        ok: true,
        state: 'authorized',
        fields: normalizeGrantFields(grant),
        configId: grant.configId || '',
        configName: grantConfig ? grantConfig.name : (grant.configName || ''),
        highFreq: grant.highFreq === true,
        limits: Auth.describeLimits(grant.highFreq === true)
      }
    }
    if (request) return { ok: true, state: 'pending', requestId: request.requestId }
    return { ok: true, state: 'none' }
  }

  if (msg.type === 'dbsheet:request-auth') {
    return handleRequestAuth(extId, payload)
  }

  if (msg.type === 'dbsheet:get-data') {
    return handleExternalGetData(extId, payload)
  }

  if (msg.type === 'dbsheet:revoke') {
    const st = await readAuthState()
    const grant = Auth.findGrant(st.grants, extId)
    if (!grant) return { ok: true, revoked: false }
    const grants = st.grants.filter((g) => g && g.extId !== extId)
    await chrome.storage.local.set({ [Auth.KEYS.GRANTS]: grants })
    await authLog({ extId, name: grant.name, action: 'auth-revoked', ok: true, detail: '申请方自行撤销授权' })
    return { ok: true, revoked: true }
  }

  return { ok: false, error: { code: 'UNSUPPORTED', message: '不支持的消息类型：' + msg.type } }
}

async function handleRequestAuth(extId, payload) {
  const st = await readAuthState()
  const app = Auth.normalizeApp(payload.app)
  const requestedFields = Array.isArray(payload.fields) ? payload.fields.slice(0, Auth.FIELD_MAX).map((f) => String(f)) : []
  const highFreq = payload.highFreq === true
  const now = Date.now()
  const grant = Auth.findGrant(st.grants, extId)
  const black = Auth.findBlackEntry(st.blacklist, extId)
  const enabled = st.settings.enabled === true

  // 已授权：直接返回状态，绝不重复打开授权页
  if (grant && !black && enabled) {
    const grantConfig = grant.configId ? ConfigCore.findConfig((await ConfigCore.getState()).configs, grant.configId) : null
    await authLog({ extId, name: grant.name, action: 'auth-request', ok: true, detail: '已授权，直接返回状态' })
    return {
      ok: true,
      state: 'authorized',
      fields: normalizeGrantFields(grant),
      configId: grant.configId || '',
      configName: grantConfig ? grantConfig.name : (grant.configName || ''),
      highFreq: grant.highFreq === true,
      limits: Auth.describeLimits(grant.highFreq === true)
    }
  }

  // 总开关关闭：不弹授权页，避免打扰；申请方会收到明确原因
  if (!enabled) {
    await authLog({ extId, name: app.name, action: 'auth-request', ok: false, detail: '总开关关闭，拒绝申请' })
    return {
      ok: false,
      state: 'disabled',
      error: { code: 'DISABLED', message: '多维表助手已关闭「允许其他拓展访问」，请到配置页-授权管理开启' }
    }
  }

  // 拉黑：允许打开授权页解除拉黑，但 10 分钟内不重复开页，防止恶意拓展刷屏
  if (black) {
    const existing = st.requests.find((r) => r && r.extId === extId)
    const request = {
      requestId: existing ? existing.requestId : Auth.newRequestId(),
      extId,
      name: app.name || black.name || '未命名拓展',
      version: app.version,
      description: app.description,
      highFreq,
      fields: requestedFields,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      state: 'blacklisted'
    }
    const requests = st.requests.filter((r) => r && r.extId !== extId).concat(request)
    await chrome.storage.local.set({ [Auth.KEYS.REQUESTS]: requests })

    const recentlyShown = existing && existing.state === 'blacklisted' && now - (existing.updatedAt || 0) < 10 * 60 * 1000
    if (!recentlyShown) await openAuthPage(extId)
    await authLog({ extId, name: request.name, action: 'auth-request', ok: false, detail: '已在黑名单，等待用户解除' })
    return { ok: false, state: 'blacklisted', requestId: request.requestId, error: { code: 'BLACKLISTED', message: '该拓展已被拉黑，需用户在授权页解除拉黑后再授权' } }
  }

  // 普通申请：同一拓展只保留一条待处理申请；授权页已打开时只聚焦，不重复开
  const existing = st.requests.find((r) => r && r.extId === extId)
  const request = {
    requestId: existing ? existing.requestId : Auth.newRequestId(),
    extId,
    name: app.name,
    version: app.version,
    description: app.description,
    highFreq,
    fields: requestedFields,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
    state: 'pending'
  }
  const requests = st.requests.filter((r) => r && r.extId !== extId).concat(request)
  await chrome.storage.local.set({ [Auth.KEYS.REQUESTS]: requests })

  await openAuthPage(extId)
  await authLog({
    extId,
    name: request.name,
    action: 'auth-request',
    ok: true,
    detail: (existing ? '复用待处理申请' : '新的授权申请') + (highFreq ? '（声明高频访问）' : '')
  })
  return {
    ok: true,
    state: 'pending',
    requestId: request.requestId,
    highFreq,
    limits: Auth.describeLimits(highFreq)
  }
}

async function configForGrant(grant) {
  const state = await ConfigCore.getState()
  if (grant && grant.configId) return ConfigCore.findConfig(state.configs, grant.configId)
  return state.active
}

async function handleExternalGetData(extId, payload) {
  const st = await readAuthState()
  const grant = Auth.findGrant(st.grants, extId)
  const black = Auth.findBlackEntry(st.blacklist, extId)

  if (!st.settings.enabled) {
    await authLog({ extId, action: 'data-denied', ok: false, detail: '总开关关闭' })
    return authError('DISABLED', '多维表助手已关闭「允许其他拓展访问」')
  }
  if (black) {
    await authLog({ extId, name: black.name, action: 'data-denied', ok: false, detail: '黑名单拦截' })
    return authError('BLACKLISTED', '该拓展已被拉黑')
  }
  if (!grant) {
    await authLog({ extId, action: 'data-denied', ok: false, detail: '未授权' })
    return authError('UNAUTHORIZED', '尚未获得授权，请先调用 dbsheet:request-auth')
  }

  const rate = await checkExtRate(extId, grant.highFreq === true)
  if (!rate.allowed) {
    await authLog({
      extId,
      name: grant.name,
      action: 'data-denied',
      ok: false,
      detail: rate.code === 'SUSPENDED'
        ? '触发频率限制，暂停 5 分钟'
        : '超过每分钟 ' + rate.limits.perMinute + ' 次限制'
    })
    if (rate.code === 'SUSPENDED' && rate.reason === 'five-minute') {
      await openAuthAlert(extId, grant.name, rate)
    }
    return authError(rate.code === 'SUSPENDED' ? 'SUSPENDED' : 'RATE_LIMITED',
      rate.code === 'SUSPENDED'
        ? '访问过于频繁，已暂停 5 分钟'
        : '访问频率超过限制，请稍后再试',
      { retryAfterMs: rate.retryAfterMs, limits: Auth.describeLimits(grant.highFreq === true) })
  }

  const { locked } = await chrome.storage.local.get('locked')
  if (locked) return authError('LOCKED', '多维表助手已锁定，暂不提供数据')
  const config = await configForGrant(grant)
  if (!config) return authError('CONFIG_NOT_FOUND', '这条授权对应的配置已被删除，请重新申请授权')
  if (!config.webhookUrl || !config.token) return authError('NOT_CONFIGURED', '授权对应的配置尚未完成连接')

  const granted = normalizeGrantFields(grant)
  if (!granted.length) return authError('NO_FIELDS', '这次授权没有包含任何字段')

  // 申请方可以只要一个子集；未授权字段直接拒绝
  const requested = Array.isArray(payload.fields) ? payload.fields.slice(0, Auth.FIELD_MAX).map((f) => String(f)) : []
  const subset = Auth.filterGrantedFields(
    granted.map((f) => ({ name: Auth.baseName(f) })),
    granted,
    requested
  )
  if (!subset.ok) return authError(subset.code, subset.message, subset.fields ? { fields: subset.fields } : null)

  const argvFields = subset.fields.map((f) => {
    const hit = granted.find((g) => Auth.baseName(g) === Auth.baseName(f.name))
    return hit || f.name
  })
  const order = config.order === 'top' ? 'top' : 'bottom'
  const argv = { fields: argvFields, order: order }
  if (config.sheet) argv.sheet = config.sheet

  let result
  try {
    result = await fetchLatestForExternal(config, argv)
  } catch (e) {
    const message = e && e.message ? e.message : '未知错误'
    await authLog({ extId, name: grant.name, action: 'data-denied', ok: false, detail: '拉取失败：' + message })
    return authError('FETCH_FAILED', message)
  }

  const filtered = Auth.filterGrantedFields(result.fields, granted, requested)
  if (!filtered.ok) {
    await authLog({ extId, name: grant.name, action: 'data-denied', ok: false, detail: filtered.message })
    return authError(filtered.code, filtered.message, filtered.fields ? { fields: filtered.fields } : null)
  }

  // 记录最近使用时间（只更新内存中的 grants 再写回）
  const grants = st.grants.map((g) => g && g.extId === extId ? Object.assign({}, g, { lastUsedAt: Date.now() }) : g)
  try { await chrome.storage.local.set({ [Auth.KEYS.GRANTS]: grants }) } catch (_) {}

  await authLog({
    extId,
    name: grant.name,
    action: 'data-access',
    ok: true,
    detail: '返回 ' + filtered.fields.length + ' 个字段' + (grant.highFreq ? '（高频权限）' : '')
  })

  return {
    ok: true,
    fields: filtered.fields,
    fetchedAt: Date.now(),
    sheet: result.sheet || '',
    highFreq: grant.highFreq === true,
    limits: Auth.describeLimits(grant.highFreq === true)
  }
}

chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return
  if (!msg.type.startsWith('dbsheet:')) return

  handleExternalAuthMessage(msg, sender).then((result) => {
    try { sendResponse(result) } catch (_) {}
  }).catch((e) => {
    try {
      sendResponse({ ok: false, error: { code: 'INTERNAL', message: e && e.message ? e.message : '后台处理失败' } })
    } catch (_) {}
  })
  return true
})

// ===== 授权页 / 配置页内部消息（只接受本扩展页面发来的） =====
function isOwnExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false
  const url = String(sender.url || '')
  return url.startsWith('chrome-extension://' + chrome.runtime.id + '/') || url.startsWith('moz-extension://')
}

async function uiState(extId) {
  const st = await readAuthState()
  const cfgState = await ConfigCore.getState()
  const active = cfgState.active
  const configs = cfgState.configs.map((c) => ({ id: c.id, name: c.name, fields: c.fields.slice() }))
  return {
    ok: true,
    settings: st.settings,
    request: st.requests.find((r) => r && r.extId === extId) || null,
    grant: Auth.findGrant(st.grants, extId),
    blackEntry: Auth.findBlackEntry(st.blacklist, extId),
    configs,
    activeConfigId: cfgState.activeConfigId,
    fields: active ? active.fields.slice() : [],
    configured: Boolean(active && active.webhookUrl && active.token),
    permissions: { default: Auth.describeLimits(false), high: Auth.describeLimits(true) },
    version: chrome.runtime.getManifest().version
  }
}

async function uiApprove(extId, selectedFields, configId) {
  const st = await readAuthState()
  const cfgState = await ConfigCore.getState()
  const request = st.requests.find((r) => r && r.extId === extId)
  if (!request) return { ok: false, error: '没有待处理的授权申请' }
  if (Auth.findBlackEntry(st.blacklist, extId)) return { ok: false, error: '该拓展在黑名单中，请先解除拉黑' }

  let target = cfgState.active
  if (configId) {
    target = ConfigCore.findConfig(cfgState.configs, configId)
    if (!target) return { ok: false, error: '所选配置已被删除，请重新选择' }
  }
  if (!target) return { ok: false, error: '没有可授权的配置' }
  const fields = Auth.sanitizeSelectedFields(selectedFields, target.fields)
  if (!fields.length) return { ok: false, error: '请至少选择一个允许获取的字段' }

  const existing = Auth.findGrant(st.grants, extId)
  const now = Date.now()
  const grant = {
    extId,
    name: request.name || (existing && existing.name) || '未命名拓展',
    version: request.version || '',
    description: request.description || '',
    fields,
    configId: target.id,
    configName: target.name,
    highFreq: request.highFreq === true,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
    lastUsedAt: existing ? existing.lastUsedAt || 0 : 0
  }
  const grants = st.grants.filter((g) => g && g.extId !== extId).concat(grant)
  const requests = st.requests.filter((r) => r && r.extId !== extId)
  await chrome.storage.local.set({ [Auth.KEYS.GRANTS]: grants, [Auth.KEYS.REQUESTS]: requests })
  await authLog({
    extId,
    name: grant.name,
    action: existing ? 'auth-updated' : 'auth-approved',
    ok: true,
    detail: '配置「' + target.name + '」· 允许字段：' + fields.join('、') + (grant.highFreq ? '（含高频访问权限）' : '')
  })
  notifyRequester(extId, {
    state: 'authorized',
    requestId: request.requestId,
    fields,
    configId: target.id,
    configName: target.name,
    highFreq: grant.highFreq,
    limits: Auth.describeLimits(grant.highFreq)
  })
  return { ok: true, state: 'authorized', fields, configId: target.id, configName: target.name, highFreq: grant.highFreq }
}

async function uiDeny(extId) {
  const st = await readAuthState()
  const request = st.requests.find((r) => r && r.extId === extId)
  const requests = st.requests.filter((r) => r && r.extId !== extId)
  await chrome.storage.local.set({ [Auth.KEYS.REQUESTS]: requests })
  await authLog({ extId, name: request ? request.name : '', action: 'auth-denied', ok: false, detail: '用户拒绝授权' })
  if (request) notifyRequester(extId, { state: 'denied', requestId: request.requestId })
  return { ok: true, state: 'denied' }
}

async function uiBlacklist(extId) {
  const st = await readAuthState()
  const request = st.requests.find((r) => r && r.extId === extId)
  const grant = Auth.findGrant(st.grants, extId)
  const name = (request && request.name) || (grant && grant.name) || (Auth.findBlackEntry(st.blacklist, extId) || {}).name || '未命名拓展'
  const blacklist = st.blacklist.filter((b) => b && b.extId !== extId).concat({ extId, name, at: Date.now() })
  const grants = st.grants.filter((g) => g && g.extId !== extId)
  // 保留一条状态为 blacklisted 的申请，便于授权页解除拉黑后直接恢复表单
  let requests = st.requests.filter((r) => r && r.extId !== extId)
  if (request) requests = requests.concat(Object.assign({}, request, { state: 'blacklisted', updatedAt: Date.now() }))
  await chrome.storage.local.set({
    [Auth.KEYS.BLACKLIST]: blacklist,
    [Auth.KEYS.GRANTS]: grants,
    [Auth.KEYS.REQUESTS]: requests
  })
  await authLog({ extId, name, action: 'auth-blacklisted', ok: false, detail: '用户拉黑，已同步撤销授权' })
  notifyRequester(extId, { state: 'blacklisted', requestId: request ? request.requestId : '' })
  return { ok: true, state: 'blacklisted' }
}

async function uiUnblock(extId, app) {
  const st = await readAuthState()
  const entry = Auth.findBlackEntry(st.blacklist, extId)
  if (!entry) return { ok: true, state: 'not-blacklisted' }
  const blacklist = st.blacklist.filter((b) => b && b.extId !== extId)
  const request = st.requests.find((r) => r && r.extId === extId)
  let requests = st.requests
  if (request) {
    requests = st.requests.map((r) => r && r.extId === extId ? Object.assign({}, r, { state: 'pending', updatedAt: Date.now() }) : r)
  } else {
    const info = Auth.normalizeApp(app)
    requests = st.requests.concat({
      requestId: Auth.newRequestId(),
      extId,
      name: info.name || entry.name || '未命名拓展',
      version: info.version,
      description: info.description,
      highFreq: false,
      fields: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      state: 'pending'
    })
  }
  await chrome.storage.local.set({ [Auth.KEYS.BLACKLIST]: blacklist, [Auth.KEYS.REQUESTS]: requests })
  await authLog({ extId, name: entry.name || '', action: 'auth-unblacklisted', ok: true, detail: '用户解除拉黑' })
  notifyRequester(extId, { state: 'pending' })
  return { ok: true, state: 'pending' }
}

async function uiUpdateFields(extId, selectedFields) {
  const st = await readAuthState()
  const config = await configForGrant(Auth.findGrant(st.grants, extId))
  const grant = Auth.findGrant(st.grants, extId)
  if (!grant) return { ok: false, error: '该拓展没有有效授权' }
  if (!config) return { ok: false, error: '这条授权对应的配置已被删除，请停止授权后重新申请' }
  const fields = Auth.sanitizeSelectedFields(selectedFields, config.fields)
  if (!fields.length) return { ok: false, error: '请至少选择一个字段' }
  const grants = st.grants.map((g) => g && g.extId === extId
    ? Object.assign({}, g, { fields, updatedAt: Date.now() })
    : g)
  await chrome.storage.local.set({ [Auth.KEYS.GRANTS]: grants })
  await authLog({ extId, name: grant.name, action: 'fields-updated', ok: true, detail: '允许字段改为：' + fields.join('、') })
  notifyRequester(extId, { state: 'grant-updated', fields, configId: grant.configId || '', configName: config.name || grant.configName || '' })
  return { ok: true, fields }
}

async function uiRevoke(extId) {
  const st = await readAuthState()
  const grant = Auth.findGrant(st.grants, extId)
  if (!grant) return { ok: true, revoked: false }
  const grants = st.grants.filter((g) => g && g.extId !== extId)
  await chrome.storage.local.set({ [Auth.KEYS.GRANTS]: grants })
  await authLog({ extId, name: grant.name, action: 'auth-revoked', ok: true, detail: '用户停止授权' })
  notifyRequester(extId, { state: 'revoked' })
  return { ok: true, revoked: true }
}

async function uiSetEnabled(enabled) {
  const st = await readAuthState()
  const next = Object.assign({}, st.settings, { enabled: enabled === true })
  await chrome.storage.local.set({ [Auth.KEYS.SETTINGS]: next })
  await authLog({ action: 'settings-updated', ok: true, detail: enabled === true ? '开启允许其他拓展访问' : '关闭允许其他拓展访问' })
  return { ok: true, settings: next }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('dbsheet:ui:')) return
  if (!isOwnExtensionPage(sender)) return
  const extId = msg.extId ? String(msg.extId) : ''

  const task = (async () => {
    switch (msg.type) {
      case 'dbsheet:ui:state': return uiState(extId)
      case 'dbsheet:ui:approve': return uiApprove(extId, msg.fields, msg.configId)
      case 'dbsheet:ui:deny': return uiDeny(extId)
      case 'dbsheet:ui:blacklist': return uiBlacklist(extId)
      case 'dbsheet:ui:unblock': return uiUnblock(extId, msg.app)
      case 'dbsheet:ui:update-fields': return uiUpdateFields(extId, msg.fields)
      case 'dbsheet:ui:revoke': return uiRevoke(extId)
      case 'dbsheet:ui:set-enabled': return uiSetEnabled(msg.enabled === true)
      case 'dbsheet:ui:open-auth': { await openAuthPage(extId); return { ok: true } }
      default: return { ok: false, error: '未知操作' }
    }
  })()

  task.then((result) => {
    try { sendResponse(result) } catch (_) {}
  }).catch((e) => {
    try { sendResponse({ ok: false, error: e && e.message ? e.message : '操作失败' }) } catch (_) {}
  })
  return true
})
