// 授权管理的公共逻辑：授权状态、频率限制、字段过滤。
// 同时支持浏览器（window.AuthCore / service worker 的 self.AuthCore）与 Node（module.exports，供单元测试使用）。
// 这里只放纯函数：不读写存储、不发起请求，便于测试与复用。
;(function (root, factory) {
  const api = factory()
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.AuthCore = api
})(typeof window !== 'undefined' ? window : globalThis, () => {
  // 存储键：全部放在 chrome.storage.local（频率状态用 storage.session，见 background）
  const KEYS = {
    SETTINGS: 'authSettings',   // { enabled: false }
    GRANTS: 'authGrants',       // [{ extId, name, version, description, fields, highFreq, createdAt, updatedAt, lastUsedAt }]
    BLACKLIST: 'authBlacklist', // [{ extId, name, at }]
    REQUESTS: 'authRequests',   // [{ requestId, extId, name, version, description, highFreq, fields, createdAt, state }]
    LOGS: 'authLogs',           // [{ t, extId, name, action, ok, detail }]，新的在前
    RATE: 'authRate'            // { [extId]: { times: [ms], suspendedUntil: ms } }（storage.session）
  }

  // 频率限制：普通授权 10 次/分钟、30 次/5 分钟；声明高频并获批后放宽
  const DEFAULT_LIMITS = { perMinute: 10, perFiveMin: 30, suspendMs: 5 * 60 * 1000, windowMs: 5 * 60 * 1000 }
  const HIGH_FREQ_LIMITS = { perMinute: 60, perFiveMin: 300, suspendMs: 5 * 60 * 1000, windowMs: 5 * 60 * 1000 }

  const LOG_MAX = 500
  const FIELD_MAX = 50
  const APP_NAME_MAX = 64
  const APP_VERSION_MAX = 24
  const APP_DESC_MAX = 160

  // 字段配置可能带「显示名=定位目标:date」修饰，比较时统一取显示名
  function baseName(value) {
    return String(value == null ? '' : value).split('=')[0].split(':')[0].trim()
  }

  // 申请方自报信息：只保留短文本，避免超长文本写入存储或撑爆页面
  function normalizeApp(app) {
    const src = app && typeof app === 'object' ? app : {}
    const clip = (v, max) => String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
    return {
      name: clip(src.name, APP_NAME_MAX) || '未命名拓展',
      version: clip(src.version, APP_VERSION_MAX),
      description: clip(src.description, APP_DESC_MAX)
    }
  }

  function findGrant(grants, extId) {
    if (!Array.isArray(grants) || !extId) return null
    return grants.find((g) => g && g.extId === extId) || null
  }

  function findBlackEntry(blacklist, extId) {
    if (!Array.isArray(blacklist) || !extId) return null
    return blacklist.find((b) => b && b.extId === extId) || null
  }

  function limitsFor(highFreq) {
    return highFreq ? HIGH_FREQ_LIMITS : DEFAULT_LIMITS
  }

  function normalizeRateState(state) {
    const s = state && typeof state === 'object' ? state : {}
    return {
      times: Array.isArray(s.times) ? s.times.filter((t) => typeof t === 'number' && isFinite(t)) : [],
      suspendedUntil: typeof s.suspendedUntil === 'number' && isFinite(s.suspendedUntil) ? s.suspendedUntil : 0
    }
  }

  // 计算一次访问是否放行。返回的 state 需要写回（无论放行还是触发暂停）。
  // 规则：每分钟最多 N 次（超出仅拒绝本次，不暂停）；任意 5 分钟内达到上限后再来一次 → 暂停 5 分钟。
  function checkRate(state, now, limits) {
    const lim = limits || DEFAULT_LIMITS
    const st = normalizeRateState(state)
    const t = typeof now === 'number' ? now : Date.now()

    if (st.suspendedUntil > t) {
      return {
        allowed: false,
        code: 'SUSPENDED',
        reason: 'suspended',
        retryAfterMs: st.suspendedUntil - t,
        suspendedUntil: st.suspendedUntil,
        state: st,
        limits: lim
      }
    }

    const times = st.times.filter((x) => t - x < lim.windowMs).sort((a, b) => a - b)
    const inMinute = times.filter((x) => t - x < 60 * 1000)

    // 5 分钟窗口已满额：本次访问触发 5 分钟暂停
    if (times.length >= lim.perFiveMin) {
      const next = { times: [], suspendedUntil: t + lim.suspendMs }
      return {
        allowed: false,
        code: 'SUSPENDED',
        reason: 'five-minute',
        retryAfterMs: lim.suspendMs,
        suspendedUntil: next.suspendedUntil,
        state: next,
        limits: lim
      }
    }

    // 每分钟超限：拒绝本次，并给出最早恢复时间，不升级为暂停
    if (inMinute.length >= lim.perMinute) {
      const oldest = inMinute[0]
      return {
        allowed: false,
        code: 'RATE_LIMITED',
        reason: 'minute',
        retryAfterMs: Math.max(0, 60 * 1000 - (t - oldest)),
        suspendedUntil: st.suspendedUntil,
        state: { times, suspendedUntil: st.suspendedUntil },
        limits: lim
      }
    }

    const nextTimes = times.concat(t)
    return {
      allowed: true,
      state: { times: nextTimes, suspendedUntil: st.suspendedUntil },
      countMinute: inMinute.length + 1,
      countWindow: nextTimes.length,
      limits: lim
    }
  }

  // 只返回已授权字段；只输出 name / value / error，绝不透传脚本结果里的其他内容。
  // requestedFields 为空数组/undefined 时返回全部已授权字段。
  function filterGrantedFields(resultFields, grantFields, requestedFields) {
    const granted = new Set((Array.isArray(grantFields) ? grantFields : []).map(baseName).filter(Boolean))
    if (!granted.size) {
      return { ok: false, code: 'NO_FIELDS', message: '这次授权没有包含任何字段' }
    }

    const requested = Array.isArray(requestedFields) && requestedFields.length
      ? requestedFields.map(baseName).filter(Boolean)
      : null
    if (requested) {
      const missing = requested.filter((n) => !granted.has(n))
      if (missing.length) {
        return {
          ok: false,
          code: 'FIELD_NOT_GRANTED',
          fields: missing,
          message: '请求了未授权的字段：' + missing.join('、')
        }
      }
    }

    const out = []
    const seen = new Set()
    for (const f of Array.isArray(resultFields) ? resultFields : []) {
      if (!f || typeof f !== 'object') continue
      const name = String(f.name == null ? '' : f.name)
      const bases = [baseName(name), baseName(f.raw)].filter(Boolean)
      if (!bases.some((b) => granted.has(b))) continue
      if (requested && !bases.some((b) => requested.includes(b))) continue
      if (seen.has(name)) continue
      seen.add(name)
      if (f.error) {
        out.push({ name, error: String(f.error) })
      } else {
        out.push({ name, value: f.value == null ? '' : String(f.value) })
      }
    }

    if (!out.length) return { ok: false, code: 'NO_DATA', message: '没有取到已授权字段的数据' }
    return { ok: true, fields: out }
  }

  // 校验用户勾选的字段确实来自当前配置（防止页面伪造任意字段名）
  function sanitizeSelectedFields(selected, configuredFields) {
    const configured = Array.isArray(configuredFields) ? configuredFields : []
    const byBase = new Map()
    for (const f of configured) {
      const b = baseName(f)
      if (b && !byBase.has(b)) byBase.set(b, String(f))
    }
    const picked = []
    for (const raw of Array.isArray(selected) ? selected : []) {
      const b = baseName(raw)
      if (!b || !byBase.has(b) || picked.includes(byBase.get(b))) continue
      picked.push(byBase.get(b))
      if (picked.length >= FIELD_MAX) break
    }
    return picked
  }

  function newRequestId() {
    return 'r-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
  }

  function describeLimits(highFreq) {
    const l = limitsFor(highFreq)
    return { perMinute: l.perMinute, perFiveMin: l.perFiveMin, suspendMs: l.suspendMs }
  }

  return {
    KEYS,
    DEFAULT_LIMITS,
    HIGH_FREQ_LIMITS,
    LOG_MAX,
    FIELD_MAX,
    APP_NAME_MAX,
    APP_VERSION_MAX,
    APP_DESC_MAX,
    baseName,
    normalizeApp,
    findGrant,
    findBlackEntry,
    limitsFor,
    normalizeRateState,
    checkRate,
    filterGrantedFields,
    sanitizeSelectedFields,
    newRequestId,
    describeLimits
  }
})
