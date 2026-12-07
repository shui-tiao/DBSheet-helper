// 多配置核心（extension/config-core.js）的单元测试
// 运行：node --test tests/config.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const MODULE_PATH = path.join(__dirname, '..', 'extension', 'config-core.js')

function loadFresh() {
  delete require.cache[require.resolve(MODULE_PATH)]
  return require(MODULE_PATH)
}

function makeStore(initial) {
  const data = Object.assign({}, initial || {})
  return {
    data,
    async get(keys) {
      if (keys == null) return Object.assign({}, data)
      const list = Array.isArray(keys) ? keys : [keys]
      const out = {}
      for (const key of list) if (Object.prototype.hasOwnProperty.call(data, key)) out[key] = data[key]
      return out
    },
    async set(patch) {
      Object.assign(data, patch)
    },
    async remove(key) {
      delete data[key]
    }
  }
}

function installChrome(initial) {
  const local = makeStore(initial)
  global.chrome = { storage: { local } }
  return local
}

const legacy = {
  webhookUrl: 'https://www.kdocs.cn/api/v3/ide/file/abc/script/xyz/sync_task',
  token: 'secret-token',
  sheet: '项目',
  fields: ['内容', '机构=E'],
  displayFields: ['内容', '机构'],
  order: 'top',
  autoCopyField: '内容',
  autoFetch: false,
  extra: 'drop-me'
}

test('旧版扁平配置迁移为默认配置并镜像回扁平键', async () => {
  const Core = loadFresh()
  const store = installChrome(legacy)
  await Core.ensure()
  assert.equal(store.data.configs.length, 1)
  const cfg = store.data.configs[0]
  assert.equal(cfg.name, '默认配置')
  assert.equal(cfg.token, 'secret-token')
  assert.deepEqual(cfg.fields, ['内容', '机构=E'])
  assert.equal(store.data.activeConfigId, cfg.id)
  assert.equal(store.data.webhookUrl, legacy.webhookUrl)
  assert.equal(store.data.order, 'top')
  assert.equal(store.data.autoFetch, false, '应用级设置不应被配置迁移覆盖')
})

test('已有 configs 时不会重复迁移或覆盖扁平键', async () => {
  const Core = loadFresh()
  const store = installChrome({
    configs: [{ id: 'c1', name: '配置一', webhookUrl: 'w1', token: 't1', fields: ['A'] }],
    activeConfigId: 'c1',
    webhookUrl: 'w1',
    token: 't1',
    fields: ['A']
  })
  await Core.ensure()
  assert.equal(store.data.configs.length, 1)
  assert.equal(store.data.configs[0].name, '配置一')
})

test('normalizeConfig 为旧配置补齐 displayFields，并清理空字段', () => {
  const Core = loadFresh()
  const cfg = Core.normalizeConfig({
    name: '  A  ',
    fields: [' 内容 ', '', '机构=E'],
    order: 'weird',
    extra: 'x'
  }, 0)
  assert.equal(cfg.name, 'A')
  assert.deepEqual(cfg.fields, ['内容', '机构=E'])
  assert.deepEqual(cfg.displayFields, ['内容', '机构=E'])
  assert.equal(cfg.order, 'bottom')
  assert.equal(cfg.extra, undefined)
})

test('normalizeConfigs 最多保留 5 个并修复重复 id', () => {
  const Core = loadFresh()
  const list = Core.normalizeConfigs(Array.from({ length: 7 }, (_, i) => ({
    id: i < 2 ? 'same' : 'c' + i,
    name: '配置' + i,
    fields: ['F' + i]
  })))
  assert.equal(list.length, 5)
  assert.equal(new Set(list.map((c) => c.id)).size, 5)
})

test('创建配置会切换活动配置并镜像扁平键', async () => {
  const Core = loadFresh()
  const store = installChrome(legacy)
  await Core.ensure()
  const first = store.data.configs[0]
  const created = await Core.create('第二配置')
  const state = await Core.getState()
  assert.equal(state.configs.length, 2)
  assert.equal(state.activeConfigId, created.id)
  assert.equal(store.data.webhookUrl, '')
  assert.equal(store.data.token, '')
  assert.deepEqual(store.data.fields, [])
  assert.equal(state.active.name, '第二配置')
  // 切回第一个配置，扁平键恢复其数据
  await Core.setActive(first.id)
  assert.equal(store.data.webhookUrl, legacy.webhookUrl)
  assert.deepEqual(store.data.fields, ['内容', '机构=E'])
})

test('最多创建 5 个配置，超过时报错', async () => {
  const Core = loadFresh()
  installChrome(legacy)
  await Core.ensure()
  for (let i = 2; i <= 5; i++) await Core.create('配置' + i)
  await assert.rejects(() => Core.create('第六个'), /最多只能创建 5 个/)
  const state = await Core.getState()
  assert.equal(state.configs.length, 5)
})

test('重命名拒绝空名与重复名', async () => {
  const Core = loadFresh()
  installChrome(legacy)
  await Core.ensure()
  const a = (await Core.getState()).configs[0]
  const b = await Core.create('第二配置')
  await assert.rejects(() => Core.rename(b.id, a.name), /同名配置/)
  await assert.rejects(() => Core.rename(b.id, '   '), /不能为空/)
  await Core.rename(b.id, '工作配置')
  const state = await Core.getState()
  assert.equal(Core.findConfig(state.configs, b.id).name, '工作配置')
})

test('删除活动配置后自动切到剩余配置', async () => {
  const Core = loadFresh()
  const store = installChrome(legacy)
  await Core.ensure()
  const first = (await Core.getState()).configs[0]
  const second = await Core.create('第二配置')
  await Core.remove(second.id)
  const state = await Core.getState()
  assert.equal(state.configs.length, 1)
  assert.equal(state.activeConfigId, first.id)
  assert.equal(store.data.token, 'secret-token')
  await assert.rejects(() => Core.remove(first.id), /至少要保留/)
})

test('删除非活动配置时保留当前活动配置与镜像', async () => {
  const Core = loadFresh()
  const store = installChrome(legacy)
  await Core.ensure()
  const first = (await Core.getState()).configs[0]
  const second = await Core.create('第二配置')
  await Core.patchActive({ webhookUrl: 'https://www.kdocs.cn/second', token: 'second-token' })
  await Core.setActive(first.id)
  await Core.remove(second.id)
  const state = await Core.getState()
  assert.equal(state.configs.length, 1)
  assert.equal(state.activeConfigId, first.id)
  assert.equal(store.data.webhookUrl, legacy.webhookUrl)
  assert.equal(store.data.token, 'secret-token')
})

test('删除活动配置时回退到剩余配置的第一个并同步镜像', async () => {
  const Core = loadFresh()
  const store = installChrome(legacy)
  await Core.ensure()
  const first = (await Core.getState()).configs[0]
  const second = await Core.create('第二配置')
  const third = await Core.create('第三配置')
  await Core.patchActive({ token: 'third-token', webhookUrl: 'https://www.kdocs.cn/third' })
  await Core.remove(third.id)
  const state = await Core.getState()
  assert.equal(state.configs.length, 2)
  assert.equal(state.activeConfigId, first.id)
  assert.equal(store.data.token, 'secret-token')
  assert.equal(Core.findConfig(state.configs, second.id).name, '第二配置')
})

test('导入配置在 5 个上限时拒绝且不破坏现有配置', async () => {
  const Core = loadFresh()
  const store = installChrome(legacy)
  await Core.ensure()
  for (let i = 2; i <= 5; i++) await Core.create('配置' + i)
  await assert.rejects(() => Core.importConfig({ token: 'overflow' }, '导入'), /最多只能创建 5 个/)
  const state = await Core.getState()
  assert.equal(state.configs.length, 5)
  assert.equal(store.data.configs.length, 5)
})

test('活动配置 id 失效时 ensure 回退到第一个配置并镜像', async () => {
  const Core = loadFresh()
  const store = installChrome({
    configs: [
      { id: 'c1', name: '配置一', webhookUrl: 'w1', token: 't1', fields: ['A'] },
      { id: 'c2', name: '配置二', webhookUrl: 'w2', token: 't2', fields: ['B'] }
    ],
    activeConfigId: 'missing',
    webhookUrl: 'w2',
    token: 't2',
    fields: ['B']
  })
  await Core.ensure()
  assert.equal(store.data.activeConfigId, 'c1')
  assert.equal(store.data.webhookUrl, 'w1')
  assert.equal(store.data.token, 't1')
})

test('patchActive 更新配置与扁平镜像', async () => {
  const Core = loadFresh()
  const store = installChrome(legacy)
  await Core.ensure()
  await Core.patchActive({ fields: ['新字段'], displayFields: ['新字段'], autoCopyField: '新字段' })
  const state = await Core.getState()
  assert.deepEqual(state.active.fields, ['新字段'])
  assert.equal(store.data.autoCopyField, '新字段')
  assert.deepEqual(store.data.fields, ['新字段'])
})

test('并发保存不同字段不会互相覆盖', async () => {
  const Core = loadFresh()
  installChrome(legacy)
  await Core.ensure()
  await Promise.all([
    Core.patchActive({ webhookUrl: 'https://www.kdocs.cn/new' }),
    Core.patchActive({ token: 'concurrent-token' })
  ])
  const state = await Core.getState()
  assert.equal(state.active.webhookUrl, 'https://www.kdocs.cn/new')
  assert.equal(state.active.token, 'concurrent-token')
})

test('只改 fields 时自动同步 displayFields', async () => {
  const Core = loadFresh()
  installChrome(legacy)
  await Core.ensure()
  await Core.patchActive({ fields: ['A', 'B'] })
  assert.deepEqual((await Core.getState()).active.displayFields, ['A', 'B'])
})

test('导入配置会生成唯一名称并保留连接数据', async () => {
  const Core = loadFresh()
  installChrome(legacy)
  await Core.ensure()
  const imported = await Core.importConfig({
    webhookUrl: 'https://www.kdocs.cn/new',
    token: 'new-token',
    fields: ['X'],
    extra: 'drop'
  }, '默认配置')
  const state = await Core.getState()
  assert.equal(state.configs.length, 2)
  assert.equal(imported.name, '默认配置 2')
  assert.equal(imported.token, 'new-token')
  assert.deepEqual(imported.fields, ['X'])
  assert.equal(imported.extra, undefined)
  assert.equal(state.activeConfigId, imported.id)
})

test('nextAvailableName 在重名时递增', () => {
  const Core = loadFresh()
  const configs = [{ name: '导入' }, { name: '导入 2' }]
  assert.equal(Core.nextAvailableName('导入', configs), '导入 3')
  assert.equal(Core.nextAvailableName('新配置', configs), '新配置')
})
