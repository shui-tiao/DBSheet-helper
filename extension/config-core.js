// 多配置核心：配置模型、旧版扁平配置迁移、增删改切换与活动配置镜像。
// 页面与后台都通过这里读写，保持「configs + activeConfigId」与旧扁平键同步，
// 让弹窗、向导、右键粘贴等既有代码继续读取扁平键而无需各自改造。
;(function (root, factory) {
  const api = factory()
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.ConfigCore = api
})(typeof window !== 'undefined' ? window : globalThis, () => {
  const CONFIGS_KEY = 'configs'
  const ACTIVE_KEY = 'activeConfigId'
  const MAX_CONFIGS = 5
  const NAME_MAX = 24
  const FIELD_MAX = 50

  // 每个配置独立的数据连接与字段设置
  const CONFIG_KEYS = ['webhookUrl', 'token', 'sheet', 'fields', 'displayFields', 'order', 'autoCopyField']
  // 应用级设置，不随配置切换
  const GLOBAL_KEYS = ['autoFetch', 'defaultOpenMode', 'contextMenuPaste', 'charByCharPaste', 'theme']

  function newId() {
    return 'cfg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
  }

  function clip(value, max) {
    return String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
  }

  function normalizeList(value) {
    if (!Array.isArray(value)) return []
    return value.slice(0, FIELD_MAX).map((v) => String(v == null ? '' : v).trim()).filter(Boolean)
  }

  function baseName(value) {
    return String(value == null ? '' : value).split('=')[0].split(':')[0].trim()
  }

  function normalizeConfig(raw, index) {
    const src = raw && typeof raw === 'object' ? raw : {}
    const fields = normalizeList(src.fields)
    let displayFields = normalizeList(src.displayFields)
    // fields 有内容而 displayFields 为空，通常是旧配置残留：按当前字段补齐，避免主页空白
    if (!displayFields.length && fields.length) displayFields = fields.slice()
    const autoCopyField = String(src.autoCopyField || '').trim()
    return {
      id: clip(src.id, 80) || newId(),
      name: clip(src.name, NAME_MAX) || ('配置 ' + (Number(index) + 1)),
      webhookUrl: String(src.webhookUrl || ''),
      token: String(src.token || ''),
      sheet: String(src.sheet || ''),
      fields,
      displayFields,
      order: src.order === 'top' ? 'top' : 'bottom',
      autoCopyField
    }
  }

  function normalizeConfigs(value) {
    if (!Array.isArray(value)) return []
    const out = []
    const ids = new Set()
    for (let i = 0; i < value.length && out.length < MAX_CONFIGS; i++) {
      const item = value[i]
      if (!item || typeof item !== 'object') continue
      const config = normalizeConfig(item, out.length)
      if (ids.has(config.id)) config.id = newId()
      ids.add(config.id)
      out.push(config)
    }
    return out
  }

  function findConfig(configs, id) {
    if (!Array.isArray(configs) || !id) return null
    return configs.find((c) => c && c.id === id) || null
  }

  function getActiveConfig(configs, activeId) {
    return findConfig(configs, activeId) || (Array.isArray(configs) && configs.length ? configs[0] : null)
  }

  function configToFlat(config) {
    const c = normalizeConfig(config)
    return {
      webhookUrl: c.webhookUrl,
      token: c.token,
      sheet: c.sheet,
      fields: c.fields.slice(),
      displayFields: c.displayFields.slice(),
      order: c.order,
      autoCopyField: c.autoCopyField
    }
  }

  function makeBlankConfig(name, index) {
    return normalizeConfig({ name: name || ('配置 ' + (Number(index) + 1)) }, index)
  }

  function defaultConfigName(configs) {
    const used = new Set((configs || []).map((c) => String(c.name || '').toLowerCase()))
    for (let i = 1; i <= MAX_CONFIGS + 10; i++) {
      const name = '配置 ' + i
      if (!used.has(name.toLowerCase())) return name
    }
    return '配置'
  }

  function nextAvailableName(base, configs) {
    const root = clip(base, NAME_MAX) || '导入配置'
    if (!isNameTaken(root, configs)) return root
    for (let i = 2; i < 100; i++) {
      const suffix = ' ' + i
      const candidate = root.slice(0, Math.max(1, NAME_MAX - suffix.length)) + suffix
      if (!isNameTaken(candidate, configs)) return candidate
    }
    return root.slice(0, NAME_MAX - 4) + ' ' + Date.now().toString(36).slice(-3)
  }

  function isNameTaken(name, configs, exceptId) {
    const target = String(name || '').trim().toLowerCase()
    if (!target) return false
    return (configs || []).some((c) => c && (!exceptId || c.id !== exceptId) && String(c.name || '').trim().toLowerCase() === target)
  }

  function validateName(name, configs, exceptId) {
    const text = clip(name, NAME_MAX)
    if (!text) throw new Error('配置名称不能为空')
    if (isNameTaken(text, configs, exceptId)) throw new Error('已经有同名配置，请换一个名称')
    return text
  }

  function legacyToConfig(flat) {
    return normalizeConfig(Object.assign({
      name: '默认配置'
    }, flat || {}), 0)
  }

  function readFlatConfig(res) {
    return {
      webhookUrl: String(res.webhookUrl || ''),
      token: String(res.token || ''),
      sheet: String(res.sheet || ''),
      fields: normalizeList(res.fields),
      displayFields: Array.isArray(res.displayFields) ? normalizeList(res.displayFields) : normalizeList(res.fields),
      order: res.order === 'top' ? 'top' : 'bottom',
      autoCopyField: String(res.autoCopyField || '')
    }
  }

  function storage() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      throw new Error('当前环境没有 chrome.storage.local')
    }
    return chrome.storage.local
  }

  let ensurePromise = null

  async function runEnsure() {
    const store = storage()
    const res = await store.get([CONFIGS_KEY, ACTIVE_KEY].concat(CONFIG_KEYS))
    let configs = normalizeConfigs(res[CONFIGS_KEY])
    let activeId = String(res[ACTIVE_KEY] || '')
    if (!configs.length) {
      const migrated = legacyToConfig(readFlatConfig(res))
      configs = [migrated]
      activeId = migrated.id
      await store.set(Object.assign({
        [CONFIGS_KEY]: configs,
        [ACTIVE_KEY]: activeId
      }, configToFlat(migrated)))
      return
    }
    if (!findConfig(configs, activeId)) {
      activeId = configs[0].id
      await store.set(Object.assign({
        [CONFIGS_KEY]: configs,
        [ACTIVE_KEY]: activeId
      }, configToFlat(configs[0])))
    }
  }

  // 仅在首次调用时迁移；页面可重复调用，不产生额外写入
  function ensure() {
    if (!ensurePromise) {
      ensurePromise = runEnsure().catch((e) => {
        ensurePromise = null
        throw e
      })
    }
    return ensurePromise
  }

  async function getState() {
    await ensure()
    const store = storage()
    const res = await store.get([CONFIGS_KEY, ACTIVE_KEY])
    const configs = normalizeConfigs(res[CONFIGS_KEY])
    const activeId = findConfig(configs, String(res[ACTIVE_KEY] || ''))
      ? String(res[ACTIVE_KEY])
      : (configs[0] ? configs[0].id : '')
    return { configs, activeConfigId: activeId, active: getActiveConfig(configs, activeId) }
  }

  // 同一页面内的写操作串行执行：避免两次 read-modify-write 互相覆盖（如连接与字段同时保存）
  let writeChain = Promise.resolve()
  function mutate(task) {
    const run = writeChain.then(task, task)
    writeChain = run.then(() => {}, () => {})
    return run
  }

  async function saveState(state, active) {
    await storage().set(Object.assign({
      [CONFIGS_KEY]: state.configs,
      [ACTIVE_KEY]: state.activeConfigId
    }, configToFlat(active)))
    return active
  }

  function setActive(id) {
    return mutate(async () => {
      const state = await getState()
      const target = findConfig(state.configs, id)
      if (!target) throw new Error('配置不存在')
      state.activeConfigId = target.id
      await saveState(state, target)
      return target
    })
  }

  function create(name) {
    return mutate(async () => {
      const state = await getState()
      if (state.configs.length >= MAX_CONFIGS) throw new Error('最多只能创建 ' + MAX_CONFIGS + ' 个配置，请先删除一个')
      const finalName = validateName(name || defaultConfigName(state.configs), state.configs)
      const config = makeBlankConfig(finalName, state.configs.length)
      state.configs = state.configs.concat(config)
      state.activeConfigId = config.id
      await saveState(state, config)
      return config
    })
  }

  function rename(id, name) {
    return mutate(async () => {
      const state = await getState()
      const target = findConfig(state.configs, id)
      if (!target) throw new Error('配置不存在')
      const finalName = validateName(name, state.configs, id)
      target.name = finalName
      await storage().set({ [CONFIGS_KEY]: state.configs })
      return target
    })
  }

  function remove(id) {
    return mutate(async () => {
      const state = await getState()
      if (state.configs.length <= 1) throw new Error('至少要保留一个配置')
      const target = findConfig(state.configs, id)
      if (!target) throw new Error('配置不存在')
      state.configs = state.configs.filter((c) => c.id !== id)
      if (state.activeConfigId === id) state.activeConfigId = state.configs[0].id
      await saveState(state, getActiveConfig(state.configs, state.activeConfigId))
      return target
    })
  }

  function patchActive(patch) {
    return mutate(async () => {
      const state = await getState()
      const active = state.active
      if (!active) throw new Error('没有可用配置')
      const src = Object.assign({}, active, patch || {}, { id: active.id })
      // 若只改了 fields，没显式给 displayFields，则按同序镜像更新，避免主页过滤掉新字段
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'fields') && !Object.prototype.hasOwnProperty.call(patch, 'displayFields')) {
        src.displayFields = normalizeList(patch.fields)
      }
      const next = normalizeConfig(src, 0)
      state.configs = state.configs.map((c) => c.id === next.id ? next : c)
      await saveState(state, next)
      return next
    })
  }

  function importConfig(raw, name) {
    return mutate(async () => {
      const state = await getState()
      if (state.configs.length >= MAX_CONFIGS) throw new Error('最多只能创建 ' + MAX_CONFIGS + ' 个配置，请先删除一个')
      const wanted = name || raw && raw.configName || '导入配置'
      const finalName = validateName(nextAvailableName(wanted, state.configs), state.configs)
      const config = normalizeConfig(Object.assign({}, raw || {}, { id: newId(), name: finalName }), state.configs.length)
      state.configs = state.configs.concat(config)
      state.activeConfigId = config.id
      await saveState(state, config)
      return config
    })
  }

  return {
    CONFIGS_KEY,
    ACTIVE_KEY,
    MAX_CONFIGS,
    CONFIG_KEYS,
    GLOBAL_KEYS,
    newId,
    baseName,
    normalizeConfig,
    normalizeConfigs,
    findConfig,
    getActiveConfig,
    configToFlat,
    legacyToConfig,
    readFlatConfig,
    defaultConfigName,
    nextAvailableName,
    validateName,
    ensure,
    getState,
    setActive,
    create,
    rename,
    remove,
    patchActive,
    importConfig
  }
})
