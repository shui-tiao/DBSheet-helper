// 暂停提示窗口：显示被暂停的拓展与剩余时间，只做展示
const params = new URLSearchParams(location.search)
const name = params.get('name') || '未知拓展'
const extId = params.get('ext') || ''
const until = Number(params.get('until') || 0)
const limit = params.get('limit') || ''

document.getElementById('appName').textContent = name
document.getElementById('appId').textContent = extId
if (limit) {
  document.getElementById('limitNote').textContent =
    '该拓展 5 分钟内访问已达到上限（' + limit + ' 次），已暂停 5 分钟；期间所有请求都会被拒绝。'
}

function fmt(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return m + ':' + (s < 10 ? '0' : '') + s
}

function tick() {
  const left = until - Date.now()
  const el = document.getElementById('countdown')
  if (!until || left <= 0) {
    el.textContent = '0:00'
    document.querySelector('.count').textContent = '暂停已结束，该拓展可以重新访问。'
    clearInterval(timer)
    return
  }
  el.textContent = fmt(left)
}

let timer = null
if (until) {
  tick()
  timer = setInterval(tick, 1000)
} else {
  document.getElementById('countdown').textContent = '5:00'
}

document.getElementById('closeBtn').addEventListener('click', () => {
  try { window.close() } catch (_) {}
})
