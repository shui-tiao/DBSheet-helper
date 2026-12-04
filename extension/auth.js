// 授权页：展示申请方信息、选择允许字段、确认授权 / 拒绝 / 拉黑 / 解除拉黑
// 所有状态变更都交给后台（background.js）处理，本页只负责渲染与收集勾选，避免两套逻辑。
const $ = (id) => document.getElementById(id)
const params = new URLSearchParams(location.search)
const extId = String(params.get('ext') || '')
let pageState = null
let selectedConfigId = ''
const selected = new Set()
let blacklistArmed = false
let revokeArmed = false

const VIEWS = ['viewLoading', 'viewNoRequest', 'viewDisabled', 'viewBlacklisted', 'viewForm', 'viewAuthorized', 'viewDone']

function showView(id) {
  for (const v of VIEWS) $(v).hidden = v !== id
}

let toastTimer = null
function toast(message, ok) {
  const el = $('toast')
  el.textContent = message || ''
  el.classList.toggle('ok', Boolean(ok))
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, 2600)
}

function call(type, extra) {
  return new Promise((resolve) => {
    const msg = Object.assign({ type: 'dbsheet:ui:' + type, extId }, extra || {})
    try {
      chrome.runtime.sendMessage(msg, (res) => {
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

function baseName(value) {
  return String(value == null ? '' : value).split('=')[0].split(':')[0].trim()
}

function chips(host, fields, highFreq) {
  host.textContent = ''
  for (const f of fields || []) {
    const chip = document.createElement('span')
    chip.className = 'chip'
    chip.textContent = String(f)
    host.appendChild(chip)
  }
  if (highFreq) {
    const chip = document.createElement('span')
    chip.className = 'chip hf'
    chip.textContent = '高频访问'
    host.appendChild(chip)
  }
}

function closePage() {
  try { window.close() } catch (_) {}
  setTimeout(() => { try { location.replace('about:blank') } catch (_) {} }, 60)
}

function openOptions(hash) {
  const url = chrome.runtime.getURL('options.html' + (hash || ''))
  try {
    chrome.tabs.create({ url })
  } catch (_) {
    try { chrome.runtime.openOptionsPage() } catch (_) {}
  }
  setTimeout(closePage, 120)
}

async function load() {
  const res = await call('state')
  if (!res || !res.ok) {
    showView('viewNoRequest')
    toast(res && res.error ? res.error : '读取授权申请失败')
    return
  }
  pageState = res
  render()
}

function render() {
  const st = pageState
  if (!extId) {
    showView('viewNoRequest')
    return
  }
  if (st.blackEntry) {
    $('blackId').textContent = extId
    showView('viewBlacklisted')
    return
  }
  if (st.grant) {
    const grantConfig = (st.configs || []).find((c) => c.id === st.grant.configId)
    $('grantedConfig').textContent = '授权配置：' + (grantConfig
      ? grantConfig.name
      : (st.grant.configName || (st.configs && st.configs[0] && st.configs[0].name) || '当前配置'))
    chips($('grantedChips'), st.grant.fields, st.grant.highFreq)
    $('grantedHigh').hidden = st.grant.highFreq !== true
    revokeArmed = false
    $('revokeBtn').textContent = '停止授权'
    $('revokeBtn').classList.add('danger')
    showView('viewAuthorized')
    return
  }
  if (!st.request) {
    showView('viewNoRequest')
    return
  }
  if (!st.settings || st.settings.enabled !== true) {
    showView('viewDisabled')
    return
  }
  if (st.request.state === 'blacklisted') {
    $('blackId').textContent = extId
    showView('viewBlacklisted')
    return
  }
  renderForm(st.request)
  showView('viewForm')
}

function configList() {
  const list = Array.isArray(pageState && pageState.configs) ? pageState.configs : []
  if (list.length) return list
  return [{
    id: '',
    name: '当前配置',
    fields: Array.isArray(pageState && pageState.fields) ? pageState.fields : []
  }]
}

function currentConfig() {
  const list = configList()
  return list.find((c) => c.id === selectedConfigId) || list[0]
}

function updateRequestedHint(request, fields) {
  const requested = Array.isArray(request.fields) ? request.fields : []
  const hint = $('requestedHint')
  if (!requested.length) {
    hint.textContent = '对方未指定字段，请勾选允许获取的字段'
    hint.hidden = false
    return
  }
  const configuredBases = new Set(fields.map(baseName))
  const missingRequested = requested.filter((f) => !configuredBases.has(baseName(f)))
  hint.textContent = '对方希望获取：' + requested.join('、')
    + (missingRequested.length ? '（其中 ' + missingRequested.join('、') + ' 在所选配置中没有，无法授权）' : '')
  hint.hidden = false
}

function renderConfigPicker(request) {
  const sel = $('authConfigSelect')
  const list = configList()
  if (!list.some((c) => c.id === selectedConfigId)) {
    selectedConfigId = (pageState && pageState.activeConfigId && list.some((c) => c.id === pageState.activeConfigId))
      ? pageState.activeConfigId
      : list[0].id
  }
  sel.textContent = ''
  for (const cfg of list) {
    const opt = document.createElement('option')
    opt.value = cfg.id
    opt.textContent = cfg.name + '（' + (cfg.fields || []).length + ' 个字段）'
    sel.appendChild(opt)
  }
  sel.value = selectedConfigId
  sel.onchange = () => {
    selectedConfigId = sel.value
    renderFields(request)
    $('authConfigTip').textContent = currentConfig().fields.length
      ? '对方只能读取「' + currentConfig().name + '」中所选字段的最新一条数据。'
      : '这个配置还没有字段，请先到配置页添加字段后再授权。'
  }
  $('authConfigTip').textContent = currentConfig().fields.length
    ? '对方只能读取「' + currentConfig().name + '」中所选字段的最新一条数据。'
    : '这个配置还没有字段，请先到配置页添加字段后再授权。'
}

function renderForm(request) {
  $('appAvatar').textContent = (request.name || '?').slice(0, 1)
  $('appName').textContent = request.name || '未命名拓展'
  $('appVersion').textContent = request.version || '未知'
  $('appIdTail').textContent = '…' + extId.slice(-8)
  $('appIdFull').textContent = extId

  const desc = $('appDesc')
  desc.textContent = request.description || ''
  desc.hidden = !request.description

  $('highFreqBanner').hidden = request.highFreq !== true

  renderConfigPicker(request)
  renderFields(request)
}

function renderFields(request) {
  const cfg = currentConfig()
  const fields = cfg && Array.isArray(cfg.fields) ? cfg.fields : []
  const requested = Array.isArray(request.fields) ? request.fields : []
  const list = $('fieldList')
  list.textContent = ''
  selected.clear()
  const requestedBases = new Set(requested.map(baseName))

  fields.forEach((field) => {
    const spec = String(field)
    const base = baseName(spec)
    const row = document.createElement('label')
    row.className = 'field-opt'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.value = spec
    box.checked = requestedBases.has(base)
    box.addEventListener('change', () => {
      if (box.checked) selected.add(spec)
      else selected.delete(spec)
      updateSelection()
    })
    const name = document.createElement('span')
    name.className = 'fname'
    name.textContent = base || spec
    const sub = document.createElement('span')
    sub.className = 'fspec'
    sub.textContent = spec !== base ? spec : ''
    const want = document.createElement('span')
    want.className = 'want'
    want.textContent = '对方指定'
    want.hidden = !requestedBases.has(base)
    row.appendChild(box)
    row.appendChild(name)
    if (spec !== base) row.appendChild(sub)
    row.appendChild(want)
    list.appendChild(row)
    if (box.checked) selected.add(spec)
  })

  updateRequestedHint(request, fields)
  $('emptyFields').hidden = fields.length > 0
  updateSelection()
}

function updateSelection() {
  const cfg = currentConfig()
  const noFields = !(cfg && Array.isArray(cfg.fields) && cfg.fields.length)
  $('selectCount').textContent = '已选择 ' + selected.size + ' 项'
  $('approveBtn').disabled = selected.size === 0 || noFields
}

$('noRequestClose').addEventListener('click', closePage)
$('noRequestOptions').addEventListener('click', () => openOptions('#auth'))
$('disabledClose').addEventListener('click', closePage)
$('disabledOptions').addEventListener('click', () => openOptions('#auth'))
$('blackClose').addEventListener('click', closePage)
$('authorizedClose').addEventListener('click', closePage)
$('doneClose').addEventListener('click', closePage)
$('doneOptions').addEventListener('click', () => openOptions('#auth'))

$('selectAll').addEventListener('click', () => {
  for (const box of $('fieldList').querySelectorAll('input[type="checkbox"]')) {
    box.checked = true
    selected.add(box.value)
  }
  updateSelection()
})
$('selectNone').addEventListener('click', () => {
  for (const box of $('fieldList').querySelectorAll('input[type="checkbox"]')) {
    box.checked = false
  }
  selected.clear()
  updateSelection()
})

$('approveBtn').addEventListener('click', async () => {
  if (!selected.size) return
  $('approveBtn').disabled = true
  const res = await call('approve', { fields: Array.from(selected), configId: selectedConfigId })
  if (!res || !res.ok) {
    toast(res && res.error ? res.error : '授权失败')
    updateSelection()
    return
  }
  $('doneTitle').textContent = '授权完成'
  $('doneDesc').textContent = '对方现在可以读取「' + (res.configName || currentConfig().name) + '」中你勾选的字段，其余配置不会被读取。'
  chips($('doneChips'), res.fields, res.highFreq)
  showView('viewDone')
})

$('denyBtn').addEventListener('click', async () => {
  const res = await call('deny')
  if (!res || !res.ok) {
    toast(res && res.error ? res.error : '操作失败')
    return
  }
  $('doneTitle').textContent = '已拒绝授权'
  $('doneDesc').textContent = '对方没有获得任何字段，也无法获取数据。'
  $('doneChips').textContent = ''
  showView('viewDone')
})

$('blacklistBtn').addEventListener('click', async () => {
  if (!blacklistArmed) {
    blacklistArmed = true
    $('blacklistBtn').textContent = '再次点击确认拉黑'
    toast('拉黑后对方将无法申请或获取数据；可在授权页解除')
    setTimeout(() => {
      blacklistArmed = false
      $('blacklistBtn').textContent = '拉黑此拓展'
    }, 4000)
    return
  }
  blacklistArmed = false
  const res = await call('blacklist')
  if (!res || !res.ok) {
    toast(res && res.error ? res.error : '操作失败')
    return
  }
  pageState.blackEntry = { extId, name: pageState.request ? pageState.request.name : '' }
  pageState.request = null
  pageState.grant = null
  $('blackId').textContent = extId
  showView('viewBlacklisted')
  toast('已拉黑该拓展', true)
})

$('unblockBtn').addEventListener('click', async () => {
  const res = await call('unblock')
  if (!res || !res.ok) {
    toast(res && res.error ? res.error : '解除失败')
    return
  }
  toast('已解除拉黑，请重新选择字段并确认授权', true)
  await load()
})

$('revokeBtn').addEventListener('click', async () => {
  if (!revokeArmed) {
    revokeArmed = true
    $('revokeBtn').textContent = '再次点击确认停止'
    setTimeout(() => {
      revokeArmed = false
      $('revokeBtn').textContent = '停止授权'
    }, 4000)
    return
  }
  revokeArmed = false
  const res = await call('revoke')
  if (!res || !res.ok) {
    toast(res && res.error ? res.error : '操作失败')
    return
  }
  $('doneTitle').textContent = '已停止授权'
  $('doneDesc').textContent = '对方将立即失去读取数据的权限。'
  $('doneChips').textContent = ''
  showView('viewDone')
})

load()
