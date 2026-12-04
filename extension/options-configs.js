// 配置页多配置管理：切换、新建、导入、重命名、删除
// 配置本体全部走 ConfigCore；删除配置时同步撤销绑定到该配置的授权，避免授权漂移到其他配置。
;(function () {
  const $ = (id) => document.getElementById(id)
  const select = $('configSelect')
  const createBtn = $('configCreate')
  const importBtn = $('configImport')
  const renameBtn = $('configRename')
  const deleteBtn = $('configDelete')
  const modal = $('configModal')
  const modalTitle = $('configModalTitle')
  const modalDesc = $('configModalDesc')
  const nameInput = $('configNameInput')
  const modalConfirm = $('configModalConfirm')
  const modalCancel = $('configModalCancel')

  let configs = []
  let activeId = ''
  let modalMode = 'create'
  let toastTimer = null
  // 本页自己发起的建/删/切换会改变 activeConfigId；监听器不要抢先 reload，
  // 否则导入成功提示、授权清理等后续代码可能被导航打断。
  const selfChange = (on) => { window.__dbsheetConfigSelfChange = on === true }

  function toast(message, ok) {
    const el = $('toast')
    if (!el) return
    el.textContent = message || ''
    el.classList.toggle('ok', Boolean(ok))
    el.classList.remove('hidden')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3000)
  }

  function activeConfig() {
    return ConfigCore.findConfig(configs, activeId) || configs[0] || null
  }

  async function refresh() {
    try { await ConfigCore.ensure() } catch (_) {}
    const state = await ConfigCore.getState()
    configs = state.configs
    activeId = state.activeConfigId
    select.textContent = ''
    for (const cfg of configs) {
      const opt = document.createElement('option')
      opt.value = cfg.id
      opt.textContent = cfg.name + '（' + (cfg.fields || []).length + ' 个字段）'
      select.appendChild(opt)
    }
    select.value = activeId
    const full = configs.length >= ConfigCore.MAX_CONFIGS
    createBtn.disabled = full
    importBtn.disabled = full
    renameBtn.disabled = !configs.length
    deleteBtn.disabled = configs.length <= 1
    createBtn.title = full ? '最多 5 个配置，请先删除一个' : ''
    importBtn.title = full ? '最多 5 个配置，请先删除一个' : ''
  }

  function openModal(mode) {
    modalMode = mode
    const cfg = activeConfig()
    if (mode === 'rename') {
      if (!cfg) return
      modalTitle.textContent = '重命名配置'
      modalDesc.textContent = '修改后立即生效，授权记录与当前字段保持不变。'
      nameInput.value = cfg.name
    } else {
      modalTitle.textContent = '新建配置'
      modalDesc.textContent = '新配置开始时没有 Webhook、令牌与字段，可跟随配置向导完成连接。'
      nameInput.value = ConfigCore.defaultConfigName(configs)
    }
    modal.classList.remove('hidden')
    nameInput.focus()
    try { nameInput.select() } catch (_) {}
    modalConfirm.disabled = false
  }

  function closeModal() {
    modal.classList.add('hidden')
    nameInput.value = ''
  }

  async function confirmModal() {
    const name = nameInput.value.trim()
    if (!name) {
      toast('请填写配置名称')
      nameInput.focus()
      return
    }
    modalConfirm.disabled = true
    selfChange(true)
    try {
      if (modalMode === 'rename') {
        const cfg = activeConfig()
        if (!cfg) throw new Error('没有可重命名的配置')
        await ConfigCore.rename(cfg.id, name)
      } else {
        await ConfigCore.create(name)
      }
      closeModal()
      location.reload()
    } catch (e) {
      selfChange(false)
      modalConfirm.disabled = false
      toast(e && e.message ? e.message : '操作失败')
    }
  }

  select.addEventListener('change', async () => {
    const id = select.value
    if (!id || id === activeId) return
    selfChange(true)
    try {
      await ConfigCore.setActive(id)
      location.reload()
    } catch (e) {
      selfChange(false)
      select.value = activeId
      toast(e && e.message ? e.message : '切换配置失败')
    }
  })

  createBtn.addEventListener('click', () => openModal('create'))
  renameBtn.addEventListener('click', () => openModal('rename'))
  importBtn.addEventListener('click', () => {
    if (configs.length >= ConfigCore.MAX_CONFIGS) {
      toast('最多 5 个配置，请先删除一个')
      return
    }
    const importModal = $('importModal')
    const importInput = $('importLinkInput')
    if (!importModal || !importInput) {
      toast('导入入口暂不可用')
      return
    }
    importInput.value = ''
    importModal.classList.remove('hidden')
    importInput.focus()
  })

  deleteBtn.addEventListener('click', async () => {
    const cfg = activeConfig()
    if (!cfg) return
    if (configs.length <= 1) {
      toast('至少要保留一个配置')
      return
    }
    let grants = []
    try {
      const res = await chrome.storage.local.get('authGrants')
      grants = Array.isArray(res.authGrants) ? res.authGrants : []
    } catch (_) {}
    // 旧版授权还没有 configId，会回退到当前活动配置；删除活动配置时也要一并撤销
    const isAffected = (g) => g && (g.configId === cfg.id || (!g.configId && cfg.id === activeId))
    const affected = grants.filter(isAffected)
    const tip = affected.length
      ? '配置「' + cfg.name + '」正被 ' + affected.length + ' 个拓展授权使用，删除后这些授权会立即失效。\n\n确定删除？'
      : '确定删除配置「' + cfg.name + '」？此操作不可撤销。'
    if (!window.confirm(tip)) return
    selfChange(true)
    try {
      await ConfigCore.remove(cfg.id)
    } catch (e) {
      selfChange(false)
      toast(e && e.message ? e.message : '删除失败')
      return
    }
    if (affected.length) {
      const remaining = grants.filter((g) => !isAffected(g))
      try {
        const old = await chrome.storage.local.get('authLogs')
        const logs = Array.isArray(old.authLogs) ? old.authLogs : []
        const now = Date.now()
        const entries = affected.map((g) => ({
          t: now,
          extId: g.extId,
          name: g.name || '未命名拓展',
          action: 'auth-revoked',
          ok: true,
          detail: '配置「' + cfg.name + '」已删除，授权自动失效'
        }))
        await chrome.storage.local.set({
          authGrants: remaining,
          authLogs: entries.concat(logs).slice(0, 500)
        })
      } catch (_) {}
    }
    location.reload()
  })

  modalConfirm.addEventListener('click', confirmModal)
  modalCancel.addEventListener('click', closeModal)
  modal.addEventListener('click', (e) => { if (e.target === modal) closeModal() })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeModal()
    if (e.key === 'Enter' && !modal.classList.contains('hidden')) modalConfirm.click()
  })

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return
    // 从其它页面（如主界面 ⋯ 菜单）切换活动配置时，表单仍停留在旧配置的数据；
    // 必须整页重载，否则下拉显示新配置、输入框却还是旧配置，编辑后会写错配置。
    if (window.__dbsheetConfigSelfChange) return
    if (activeId && changes.activeConfigId && changes.activeConfigId.newValue !== activeId) {
      location.reload()
      return
    }
    if (changes.configs || changes.activeConfigId) {
      if (!modal.classList.contains('hidden')) return
      refresh().catch(() => {})
    }
  })

  refresh().catch(() => {})
})()
