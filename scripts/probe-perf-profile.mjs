// probe-perf-profile.mjs — CPU 采样：定位「展开卡片 / 打字」的热点函数
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, createHmac } from 'node:crypto'

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9613
const APP_URL = 'http://127.0.0.1:3080'
const AUTHORITY = '127.0.0.1:3080'
const profile = mkdtempSync(join(tmpdir(), 'dsh-prof-'))

function b64url(buf) { return Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '') }
function mintCookie() {
  const yaml = readFileSync(join(process.env.USERPROFILE || process.env.HOME, '.dsh', '.credentials.yaml'), 'utf8')
  const secret = /secret:\s*(\S+)/.exec(yaml)?.[1]
  const key = Buffer.from(secret, 'base64url')
  const issuedAt = Date.now()
  const expiresAt = issuedAt + 3600 * 1000
  const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority: AUTHORITY, issuedAt, expiresAt }), 'utf8'))
  const sig = b64url(createHmac('sha256', key).update(body).digest())
  return { name: 'dsh-auth-' + b64url(createHash('sha256').update(AUTHORITY).digest()), value: `v1.${body}.${sig}`, expires: Math.floor(expiresAt / 1000) }
}
const cookie = mintCookie()

const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--window-size=1500,950', 'about:blank'], { stdio: 'ignore' })

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) { try { const v = await fn(); if (v) return v } catch { /* retry */ } await new Promise((r) => setTimeout(r, 300)) }
  throw new Error('timeout waiting for ' + label)
}

const page = await waitFor(async () => { const l = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); return l.find((x) => x.type === 'page') }, 20000, 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) } }
function rpc(method, params = {}) { return new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })) }) }
async function ev(expression) { const r = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); return r.result?.result?.value }

await new Promise((r) => { ws.onopen = r })
await rpc('Runtime.enable'); await rpc('Page.enable'); await rpc('Network.enable')
await rpc('Network.setCookie', { name: cookie.name, value: cookie.value, domain: '127.0.0.1', path: '/', expires: cookie.expires, httpOnly: true, sameSite: 'Strict' })
await rpc('Page.navigate', { url: APP_URL })
await waitFor(async () => !!(await ev('!!window.__DSH_BOOT__')), 30000, 'boot')
await new Promise((r) => setTimeout(r, 6000))

async function clickExactText(text) {
  const r = await rpc('Runtime.evaluate', { expression: `(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node, el = null
    while ((node = walker.nextNode())) {
      if ((node.textContent || '').trim() !== ${JSON.stringify(text)}) continue
      let p = node.parentElement
      while (p && p !== document.body) { if (p.tagName === 'BUTTON' || p.getAttribute('role') === 'button' || p.getAttribute('role') === 'tab') { el = p; break } p = p.parentElement }
      if (el) break
    }
    if (!el) return 'none'
    el.click(); return 'clicked'
  })()`, returnByValue: true })
  return r.result?.result?.value
}
console.log('settings:', await clickExactText('设置'))
await new Promise((r) => setTimeout(r, 2500))
console.log('plugins tab:', await clickExactText('插件'))
await new Promise((r) => setTimeout(r, 3000))

// 采样：展开卡片 + 连续打字 12 键
await rpc('Profiler.enable')
await rpc('Profiler.setSamplingInterval', { interval: 100 })
await rpc('Profiler.start')
const expandInfo = await ev(`(async () => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let node, el = null
  while ((node = walker.nextNode())) {
    if ((node.textContent||'').trim() !== '会话完成提醒') continue
    let p = node.parentElement
    while (p && p !== document.body) { if (p.tagName === 'BUTTON') { el = p; break } p = p.parentElement }
    if (el) break
  }
  const t0 = performance.now()
  if (el) el.click()
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const expandMs = Math.round(performance.now() - t0)
  // 打字：第一个内容编辑器连续插入
  const ed = document.querySelector('[data-dsn-ph]')
  const keys = []
  if (ed) {
    ed.focus()
    for (let i = 0; i < 12; i++) {
      const k0 = performance.now()
      document.execCommand('insertText', false, '字' + i)
      ed.dispatchEvent(new InputEvent('input', { bubbles: true }))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      keys.push(Math.round(performance.now() - k0))
    }
  }
  return JSON.stringify({ expandMs, keys })
})()`)
console.log('TIMING:', expandInfo)
await new Promise((r) => setTimeout(r, 1500))
const prof = await rpc('Profiler.stop')

// 聚合 self time
const p = prof.result?.profile
if (!p) { console.log('NO PROFILE'); process.exit(1) }
const byId = new Map(p.nodes.map((n) => [n.id, n]))
const self = new Map()
const total = p.samples.length
for (const id of p.samples) self.set(id, (self.get(id) || 0) + 1)
const rows = [...self.entries()].map(([id, c]) => {
  const n = byId.get(id)
  const f = n?.callFrame || {}
  return { pct: +(100 * c / total).toFixed(2), fn: f.functionName || '(anon)', url: String(f.url || '').split('/').pop() + ':' + (f.lineNumber ?? ''), line: (f.lineNumber ?? 0) + 1 }
}).sort((a, b) => b.pct - a.pct).slice(0, 28)
console.log('SAMPLES', total)
for (const r of rows) console.log(String(r.pct).padStart(6) + '%  ' + r.fn + '  @' + r.url)

try { ws.close() } catch {}
chrome.kill()
await new Promise((r) => setTimeout(r, 300))
try { rmSync(profile, { recursive: true, force: true }) } catch {}
process.exit(0)
