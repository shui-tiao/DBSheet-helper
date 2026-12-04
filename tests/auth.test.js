// 授权管理核心逻辑（extension/auth-core.js）的单元测试
// 运行：node --test tests/auth.test.js
const test = require('node:test')
const assert = require('node:assert/strict')

const Auth = require('../extension/auth-core.js')

const NOW = 1700000000000

function runRate(count, stepMs, limits, start = NOW) {
  let state = null
  const results = []
  for (let i = 0; i < count; i++) {
    const r = Auth.checkRate(state, start + i * stepMs, limits)
    results.push(r)
    state = r.state
    if (!r.allowed) break
  }
  return { state, results }
}

test('普通授权：每分钟允许 10 次，第 11 次被拒绝但不暂停', () => {
  const { results } = runRate(11, 1000, Auth.DEFAULT_LIMITS)
  const last = results[results.length - 1]
  assert.equal(results.filter((r) => r.allowed).length, 10)
  assert.equal(last.allowed, false)
  assert.equal(last.code, 'RATE_LIMITED')
  assert.equal(last.reason, 'minute')
  assert.ok(last.retryAfterMs >= 0)
})

test('普通授权：5 分钟窗口满 30 次后触发 5 分钟暂停', () => {
  // 直接铺 30 条窗口内记录，下一次访问应被暂停
  const times = Array.from({ length: 30 }, (_, i) => NOW - 200 * 1000 + i * 1000)
  const r = Auth.checkRate({ times, suspendedUntil: 0 }, NOW, Auth.DEFAULT_LIMITS)
  assert.equal(r.allowed, false)
  assert.equal(r.code, 'SUSPENDED')
  assert.equal(r.reason, 'five-minute')
  assert.equal(r.retryAfterMs, 5 * 60 * 1000)
  assert.equal(r.state.times.length, 0)
  assert.equal(r.state.suspendedUntil, NOW + 5 * 60 * 1000)
})

test('暂停期间一律拒绝，且不重置暂停结束时间', () => {
  const until = NOW + 120 * 1000
  const r = Auth.checkRate({ times: [], suspendedUntil: until }, NOW, Auth.DEFAULT_LIMITS)
  assert.equal(r.allowed, false)
  assert.equal(r.code, 'SUSPENDED')
  assert.equal(r.retryAfterMs, 120 * 1000)
  assert.equal(r.state.suspendedUntil, until)

  const r2 = Auth.checkRate(r.state, NOW + 119 * 1000, Auth.DEFAULT_LIMITS)
  assert.equal(r2.allowed, false)
  assert.equal(r2.retryAfterMs, 1000)
})

test('高频授权：频率上限放宽到 60 次/分钟、300 次/5 分钟', () => {
  const l = Auth.limitsFor(true)
  assert.equal(l.perMinute, 60)
  assert.equal(l.perFiveMin, 300)

  const { results } = runRate(61, 500, l)
  assert.equal(results.filter((r) => r.allowed).length, 60)
  const last = results[results.length - 1]
  assert.equal(last.allowed, false)
  assert.equal(last.reason, 'minute')
  assert.equal(last.limits.perMinute, 60)
})

test('已过期的频率记录不参与统计', () => {
  const times = Array.from({ length: 30 }, (_, i) => NOW - 6 * 60 * 1000 - i)
  const r = Auth.checkRate({ times, suspendedUntil: 0 }, NOW, Auth.DEFAULT_LIMITS)
  assert.equal(r.allowed, true)
  assert.equal(r.state.times.length, 1)
})

test('字段过滤：只返回已授权字段，多余字段与附加属性不会透传', () => {
  const resultFields = [
    { name: '内容', value: '第一条内容', row: 99, col: 'A', raw: '内容' },
    { name: '机构', value: '某公司', token: 'secret-token' },
    { name: '备注', value: '未授权字段' }
  ]
  const r = Auth.filterGrantedFields(resultFields, ['内容', '机构=E'], [])
  assert.equal(r.ok, true)
  assert.deepEqual(r.fields.map((f) => f.name), ['内容', '机构'])
  assert.deepEqual(Object.keys(r.fields[0]).sort(), ['name', 'value'])
  assert.equal(JSON.stringify(r).includes('secret-token'), false)
  assert.equal(JSON.stringify(r).includes('未授权字段'), false)
})

test('字段过滤：对方请求未授权字段时整体拒绝', () => {
  const r = Auth.filterGrantedFields([{ name: '内容', value: 'x' }], ['内容'], ['内容', '备注'])
  assert.equal(r.ok, false)
  assert.equal(r.code, 'FIELD_NOT_GRANTED')
  assert.deepEqual(r.fields, ['备注'])
})

test('字段过滤：只请求子集时只返回子集', () => {
  const r = Auth.filterGrantedFields(
    [{ name: '内容', value: 'A' }, { name: '机构', value: 'B' }],
    ['内容', '机构'],
    ['机构']
  )
  assert.equal(r.ok, true)
  assert.deepEqual(r.fields, [{ name: '机构', value: 'B' }])
})

test('字段过滤：已授权字段的错误信息可以返回', () => {
  const r = Auth.filterGrantedFields([{ name: '内容', error: '该字段没有任何记录' }], ['内容'], [])
  assert.equal(r.ok, true)
  assert.deepEqual(r.fields, [{ name: '内容', error: '该字段没有任何记录' }])
})

test('字段过滤：空授权或无数据时给出明确错误码', () => {
  assert.equal(Auth.filterGrantedFields([{ name: '内容', value: 'A' }], [], []).code, 'NO_FIELDS')
  assert.equal(Auth.filterGrantedFields([], ['内容'], []).code, 'NO_DATA')
})

test('勾选字段必须来自当前配置，按显示名去重并保留原始写法', () => {
  const configured = ['内容', '机构=E', '日期:date']
  assert.deepEqual(
    Auth.sanitizeSelectedFields(['机构', '备注', '日期', '机构=E'], configured),
    ['机构=E', '日期:date']
  )
  assert.deepEqual(Auth.sanitizeSelectedFields(['伪造字段'], configured), [])
})

test('申请方信息做长度裁剪与换行清理', () => {
  const app = Auth.normalizeApp({ name: '  恶意\n拓展  ', version: 'x'.repeat(40), description: 'a'.repeat(300) })
  assert.equal(app.name, '恶意 拓展')
  assert.equal(app.version.length, Auth.APP_VERSION_MAX)
  assert.equal(app.description.length, Auth.APP_DESC_MAX)
  assert.equal(Auth.normalizeApp(null).name, '未命名拓展')
})
