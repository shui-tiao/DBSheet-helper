// 配置页「授权管理」选项卡：总开关、待处理申请、已授权拓展、黑名单、访问日志
// 数据读取直接走 storage.local；所有写操作交给 background 的 dbsheet:ui:* 消息，保证日志与申请方通知一致。
const AUTH_UI_KEYS = {
  SETTINGS: 'authSettings',
  GRANTS: 'authGrants',
  BLACKLIST: 'authBlacklist',
  REQUESTS: 'authRequests',
  LOGS: 'authLogs'
}

const ACTION_LABELS = {
  'auth-request': '申请授权',
  'auth-approved': '允许授权',
  'auth-updated': '更新授权',
  'auth-denied': '拒绝授权',
  'auth-revoked': '停止授权',
  'auth-blacklisted': '拉黑',
  'auth-unblacklisted': '解除拉黑',
  'fields-updated': '修改字段',
  'data-access': '获取数据',
  'data-denied': '拒绝访问',
  'settings-updated': '总开关',
  'logs-cleared': '清空日志'
}

let authSettings = { enabled: false }
let authGrants = []
let authBlacklist = []
let authRequests = []
let authLogs = []
let authConfigs = []
let authActiveConfigId = ''
let openEditorExtId = ''
let authConfirm = { extId: '', action: '', until: 0 }
let logView = { extId: '', name: '' }

const $a = (id) => document.getElementById(id)

function authBaseName(value) {
  return String(value == null ? '' : value).split('=')[0].split(':')[0].trim()
}

function fmtAuthTime(ts) {
  if (!ts) return '—'
  const d = new Date(ts)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

function idTail(id) {
  return '…' + String(id || '').slice(-8)
}

function grantConfig(grant) {
  if (!grant) return null
  if (grant.configId) return ConfigCore.findConfig(authConfigs, grant.configId)
  // 兼容 1.2.x 旧授权：没有 configId 时沿用当前活动配置
  return ConfigCore.getActiveConfig(authConfigs, authActiveConfigId)
}

function configLabel(grant) {
  const cfg = grantConfig(grant)
  return cfg ? '配置「' + cfg.name + '」' : '配置已删除'
}

function sendUi(type, extra) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(Object.assign({ type: 'dbsheet:ui:' + type }, extra || {}), (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message })
          return
        }
        resolve(res || { ok: false, error: '后台没有响应' })
      })
    } catch (e) {
      resolve({ ok: false, error: e && e.message ? e.message : '消息发送失败' })
    }
  })
}

function authBtn(label, cls, onClick) {
  const b = document.createElement('button')
  b.type = 'button'
  b.textContent = label
  if (cls) b.className = cls
  b.addEventListener('click', onClick)
  return b
}

function authChip(text, miss) {
  const s = document.createElement('span')
  s.className = 'a-chip' + (miss ? ' miss' : '')
  s.textContent = text
  return s
}

function renderAuthAll() {
  const enabled = authSettings && authSettings.enabled === true
  const sw = $a('extAuthEnabled')
  if (sw) sw.checked = enabled
  renderPending()
  renderGrants()
  renderBlacklist()
}

function renderPending() {
  const host = $a('authPendingList')
  const sect = $a('sectAuthPending')
  if (!host || !sect) return
  const pending = authRequests.filter((r) => r && r.state !== 'blacklisted')
  sect.hidden = pending.length === 0
  host.textContent = ''
  if (!pending.length) return

  for (const req of pending) {
    const card = document.createElement('div')
    card.className = 'auth-card'
    const head = document.createElement('div')
    head.className = 'auth-head'
    const nm = document.createElement('span')
    nm.className = 'nm'
    nm.textContent = req.name || '未命名拓展'
    head.appendChild(nm)
    if (req.highFreq) {
      const b = document.createElement('span')
      b.className = 'badge'
      b.textContent = '申请高频'
      head.appendChild(b)
    }
    const id = document.createElement('span')
    id.className = 'id'
    id.textContent = idTail(req.extId)
    head.appendChild(id)
    card.appendChild(head)

    const meta = document.createElement('div')
    meta.className = 'auth-meta'
    meta.textContent = '申请于 ' + fmtAuthTime(req.createdAt) + (req.fields && req.fields.length ? ' · 希望获取：' + req.fields.join('、') : '')
    card.appendChild(meta)

    const actions = document.createElement('div')
    actions.className = 'auth-actions'
    actions.appendChild(authBtn('去授权', 'primary', async () => {
      const res = await sendUi('open-auth', { extId: req.extId })
      if (!res.ok) showToast(res.error || '打开授权页失败')
    }))
    actions.appendChild(authBtn('拒绝', '', () => authDeny(req.extId)))
    actions.appendChild(authBtn('拉黑', 'warn', () => blacklistExtension(req.extId)))
    card.appendChild(actions)
    host.appendChild(card)
  }
}

function renderGrants() {
  const host = $a('authGrantList')
  if (!host) return
  host.textContent = ''
  if (!authGrants.length) {
    const p = document.createElement('div')
    p.className = 'auth-empty'
    p.textContent = authSettings.enabled ? '还没有拓展获得授权' : '总开关关闭中，已有授权也暂不生效'
    host.appendChild(p)
    return
  }

  for (const grant of authGrants) {
    const cfg = grantConfig(grant)
    const configBases = new Set((cfg ? cfg.fields : []).map(authBaseName))
    const card = document.createElement('div')
    card.className = 'auth-card'

    const head = document.createElement('div')
    head.className = 'auth-head'
    const nm = document.createElement('span')
    nm.className = 'nm'
    nm.textContent = grant.name || '未命名拓展'
    head.appendChild(nm)
    if (grant.highFreq) {
      const b = document.createElement('span')
      b.className = 'badge'
      b.textContent = '高频权限'
      head.appendChild(b)
    }
    if (!authSettings.enabled) {
      const b = document.createElement('span')
      b.className = 'badge gray'
      b.textContent = '总开关已关闭'
      head.appendChild(b)
    }
    const id = document.createElement('span')
    id.className = 'id'
    id.textContent = idTail(grant.extId)
    head.appendChild(id)
    card.appendChild(head)

    const fields = document.createElement('div')
    fields.className = 'auth-fields'
    for (const f of grant.fields || []) {
      fields.appendChild(authChip(String(f), !configBases.has(authBaseName(f))))
    }
    if (!(grant.fields || []).length) fields.appendChild(authChip('未允许任何字段', true))
    card.appendChild(fields)

    const meta = document.createElement('div')
    meta.className = 'auth-meta'
    meta.textContent = configLabel(grant) + ' · 授权于 ' + fmtAuthTime(grant.createdAt)
      + ' · 最近访问 ' + (grant.lastUsedAt ? fmtAuthTime(grant.lastUsedAt) : '暂无')
    card.appendChild(meta)

    const actions = document.createElement('div')
    actions.className = 'auth-actions'
    actions.appendChild(authBtn(openEditorExtId === grant.extId ? '收起字段' : '管理字段', '', () => {
      openEditorExtId = openEditorExtId === grant.extId ? '' : grant.extId
      renderGrants()
    }))
    actions.appendChild(authBtn('查看日志', '', () => openLogView(grant.extId, grant.name)))
    actions.appendChild(authBtn('停止授权', 'warn', () => authRevoke(grant.extId, actions.querySelector('[data-role="revoke"]'))))
    const revokeBtn = actions.lastElementChild
    revokeBtn.dataset.role = 'revoke'
    actions.appendChild(authBtn('拉黑', 'warn', () => blacklistExtension(grant.extId)))
    card.appendChild(actions)

    if (openEditorExtId === grant.extId) card.appendChild(renderFieldEditor(grant))
    host.appendChild(card)
  }
}

function renderFieldEditor(grant) {
  const box = document.createElement('div')
  box.className = 'auth-edit'
  box.textContent = ''

  const cfg = grantConfig(grant)
  const fields = cfg ? cfg.fields : []
  const configBases = new Set(fields.map(authBaseName))
  const grantedBases = new Set((grant.fields || []).map(authBaseName))
  const checks = []

  if (!cfg) {
    const p = document.createElement('div')
    p.className = 'auth-edit-tip'
    p.textContent = '这条授权对应的配置已被删除，请停止授权后让申请方重新申请。'
    box.appendChild(p)
  } else if (!fields.length) {
    const p = document.createElement('div')
    p.className = 'auth-edit-tip'
    p.textContent = '该配置还没有设置字段，请先到「字段与行为」添加字段。'
    box.appendChild(p)
  }

  for (const spec of fields) {
    const base = authBaseName(spec)
    const label = document.createElement('label')
    label.className = 'auth-check'
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.value = spec
    input.checked = grantedBases.has(base)
    const text = document.createElement('span')
    text.textContent = base || spec
    const sub = document.createElement('span')
    sub.className = 'sub'
    sub.textContent = spec !== base ? spec : ''
    label.appendChild(input)
    label.appendChild(text)
    if (spec !== base) label.appendChild(sub)
    box.appendChild(label)
    checks.push(input)
  }

  const missing = (grant.fields || []).filter((f) => !configBases.has(authBaseName(f)))
  if (missing.length) {
    const tip = document.createElement('p')
    tip.className = 'auth-edit-tip'
    tip.textContent = '这些字段已不在当前配置中，保存后会被移除：' + missing.join('、')
    box.appendChild(tip)
  }

  const actions = document.createElement('div')
  actions.className = 'auth-actions'
  actions.appendChild(authBtn('保存字段', 'primary', async () => {
    if (!cfg) {
      showToast('授权对应的配置已被删除，无法保存字段')
      return
    }
    const picked = checks.filter((c) => c.checked).map((c) => c.value)
    if (!picked.length) {
      showToast('请至少选择一个字段')
      return
    }
    const res = await sendUi('update-fields', { extId: grant.extId, fields: picked })
    if (!res.ok) {
      showToast(res.error || '保存失败')
      return
    }
    openEditorExtId = ''
    showToast('已更新允许字段', true)
    loadAuthData()
  }))
  actions.appendChild(authBtn('取消', '', () => {
    openEditorExtId = ''
    renderGrants()
  }))
  box.appendChild(actions)
  return box
}

function renderBlacklist() {
  const host = $a('authBlackList')
  if (!host) return
  host.textContent = ''
  if (!authBlacklist.length) {
    const p = document.createElement('div')
    p.className = 'auth-empty'
    p.textContent = '没有被拉黑的拓展'
    host.appendChild(p)
    return
  }
  for (const entry of authBlacklist) {
    const card = document.createElement('div')
    card.className = 'auth-card'
    const head = document.createElement('div')
    head.className = 'auth-head'
    const nm = document.createElement('span')
    nm.className = 'nm'
    nm.textContent = entry.name || '未命名拓展'
    head.appendChild(nm)
    const badge = document.createElement('span')
    badge.className = 'badge red'
    badge.textContent = '已拉黑'
    head.appendChild(badge)
    const id = document.createElement('span')
    id.className = 'id'
    id.textContent = idTail(entry.extId)
    head.appendChild(id)
    card.appendChild(head)

    const meta = document.createElement('div')
    meta.className = 'auth-meta'
    meta.textContent = '拉黑于 ' + fmtAuthTime(entry.at) + ' · 它无法申请授权，也无法获取任何数据'
    card.appendChild(meta)

    const actions = document.createElement('div')
    actions.className = 'auth-actions'
    actions.appendChild(authBtn('打开授权页', '', async () => {
      const res = await sendUi('open-auth', { extId: entry.extId })
      if (!res.ok) showToast(res.error || '打开授权页失败')
    }))
    actions.appendChild(authBtn('解除拉黑', '', () => authUnblock(entry.extId)))
    card.appendChild(actions)
    host.appendChild(card)
  }
}

function armConfirm(extId, action) {
  const now = Date.now()
  if (authConfirm.extId === extId && authConfirm.action === action && authConfirm.until > now) return true
  authConfirm = { extId, action, until: now + 4000 }
  setTimeout(() => {
    if (authConfirm.extId === extId && authConfirm.action === action && Date.now() >= authConfirm.until) {
      authConfirm = { extId: '', action: '', until: 0 }
    }
  }, 4000)
  return false
}

async function authRevoke(extId, button) {
  if (!armConfirm(extId, 'revoke')) {
    if (button) {
      const old = button.textContent
      button.textContent = '再次点击确认'
      setTimeout(() => {
        if (button.textContent === '再次点击确认') button.textContent = old
      }, 4000)
    }
    return
  }
  const res = await sendUi('revoke', { extId })
  if (!res.ok) {
    showToast(res.error || '操作失败')
    return
  }
  showToast('已停止授权', true)
  loadAuthData()
}

async function blacklistExtension(extId) {
  if (!armConfirm(extId, 'blacklist')) {
    showToast('再次点击「拉黑」确认：拉黑后对方无法申请或获取数据')
    return
  }
  const res = await sendUi('blacklist', { extId })
  if (!res.ok) {
    showToast(res.error || '操作失败')
    return
  }
  showToast('已拉黑该拓展', true)
  loadAuthData()
}

async function authUnblock(extId) {
  const res = await sendUi('unblock', { extId })
  if (!res.ok) {
    showToast(res.error || '操作失败')
    return
  }
  showToast('已解除拉黑', true)
  loadAuthData()
}

async function authDeny(extId) {
  const res = await sendUi('deny', { extId })
  if (!res.ok) {
    showToast(res.error || '操作失败')
    return
  }
  showToast('已拒绝该申请', true)
  loadAuthData()
}

function openLogView(extId, name) {
  logView = { extId, name }
  renderLogModal()
  $a('authLogModal').classList.remove('hidden')
}

function renderLogModal() {
  const title = $a('authLogTitle')
  const sub = $a('authLogSub')
  const list = $a('authLogList')
  if (!title || !list) return
  title.textContent = (logView.name || '未命名拓展') + ' · 访问日志'
  sub.textContent = 'ID ' + idTail(logView.extId) + ' · 仅记录动作与时间，不记录字段值'
  list.textContent = ''
  const rows = authLogs.filter((l) => l && l.extId === logView.extId).slice(0, 120)
  if (!rows.length) {
    const p = document.createElement('div')
    p.className = 'auth-empty'
    p.textContent = '暂无日志'
    list.appendChild(p)
    return
  }
  for (const log of rows) {
    const row = document.createElement('div')
    row.className = 'auth-log-row' + (log.ok === false ? ' bad' : '')
    const t = document.createElement('span')
    t.className = 't'
    t.textContent = fmtAuthTime(log.t)
    const d = document.createElement('span')
    d.className = 'd'
    d.textContent = (ACTION_LABELS[log.action] || log.action || '事件') + (log.detail ? '：' + log.detail : '')
    row.appendChild(t)
    row.appendChild(d)
    list.appendChild(row)
  }
}

async function loadAuthData() {
  try { await ConfigCore.ensure() } catch (_) {}
  const keys = [AUTH_UI_KEYS.SETTINGS, AUTH_UI_KEYS.GRANTS, AUTH_UI_KEYS.BLACKLIST, AUTH_UI_KEYS.REQUESTS, AUTH_UI_KEYS.LOGS, 'configs', 'activeConfigId']
  let res = {}
  try { res = await chrome.storage.local.get(keys) } catch (_) {}
  const settings = res[AUTH_UI_KEYS.SETTINGS]
  authSettings = settings && typeof settings === 'object' ? Object.assign({ enabled: false }, settings) : { enabled: false }
  authGrants = Array.isArray(res[AUTH_UI_KEYS.GRANTS]) ? res[AUTH_UI_KEYS.GRANTS] : []
  authBlacklist = Array.isArray(res[AUTH_UI_KEYS.BLACKLIST]) ? res[AUTH_UI_KEYS.BLACKLIST] : []
  authRequests = Array.isArray(res[AUTH_UI_KEYS.REQUESTS]) ? res[AUTH_UI_KEYS.REQUESTS] : []
  authLogs = Array.isArray(res[AUTH_UI_KEYS.LOGS]) ? res[AUTH_UI_KEYS.LOGS] : []
  authConfigs = ConfigCore.normalizeConfigs(res.configs)
  authActiveConfigId = String(res.activeConfigId || '')
  renderAuthAll()
  if (!$a('authLogModal').classList.contains('hidden')) renderLogModal()
}

// ===== 事件绑定 =====
const extAuthSwitch = $a('extAuthEnabled')
if (extAuthSwitch) {
  extAuthSwitch.addEventListener('change', async () => {
    const enabled = extAuthSwitch.checked
    const res = await sendUi('set-enabled', { enabled })
    if (!res.ok) {
      extAuthSwitch.checked = !enabled
      showToast(res.error || '保存失败')
      return
    }
    showToast(enabled ? '已开启其他拓展访问' : '已关闭其他拓展访问', true)
    loadAuthData()
  })
}

const authLogClose = $a('authLogClose')
if (authLogClose) authLogClose.addEventListener('click', () => $a('authLogModal').classList.add('hidden'))
const authLogModal = $a('authLogModal')
if (authLogModal) {
  authLogModal.addEventListener('click', (e) => { if (e.target === authLogModal) authLogModal.classList.add('hidden') })
}

const authLogClear = $a('authLogClear')
if (authLogClear) {
  authLogClear.addEventListener('click', async () => {
    if (authLogClear.dataset.armed !== '1') {
      authLogClear.dataset.armed = '1'
      authLogClear.textContent = '再次点击确认清空'
      setTimeout(() => {
        authLogClear.dataset.armed = ''
        authLogClear.textContent = '清空该拓展日志'
      }, 4000)
      return
    }
    authLogClear.dataset.armed = ''
    authLogClear.textContent = '清空该拓展日志'
    const remaining = authLogs.filter((l) => !(l && l.extId === logView.extId))
    await chrome.storage.local.set({ [AUTH_UI_KEYS.LOGS]: remaining })
    showToast('已清空该拓展日志', true)
    loadAuthData()
  })
}

// storage 变化（其他页面授权、总开关、日志）时自动刷新
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  const keys = Object.keys(changes)
  if (keys.some((k) => Object.values(AUTH_UI_KEYS).includes(k) || k === 'fields' || k === 'configs' || k === 'activeConfigId')) {
    loadAuthData()
  }
})

// #auth 直接进入授权管理（授权页「去配置页开启」会带该 hash）
if (location.hash === '#auth') {
  const btn = document.querySelector('[data-panel="auth"]')
  if (btn) btn.click()
}

loadAuthData()
