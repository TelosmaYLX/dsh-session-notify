// probe-perf-split.mjs — 拆解展开成本：内容折叠开/关、仅头部 vs 全量
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, createHmac } from 'node:crypto'

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9617
const APP_URL = 'http://127.0.0.1:3080'
const AUTHORITY = '127.0.0.1:3080'
const profile = mkdtempSync(join(tmpdir(), 'dsh-split-'))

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
async function metrics() { const r = await rpc('Performance.getMetrics'); const out = {}; for (const m of r.result.metrics) out[m.name] = m.value; return out }
const dms = (a, b) => +(((b ?? 0) - (a ?? 0)) * 1000).toFixed(1)

await new Promise((r) => { ws.onopen = r })
await rpc('Runtime.enable'); await rpc('Page.enable'); await rpc('Network.enable'); await rpc('Performance.enable')
await rpc('Network.setCookie', { name: cookie.name, value: cookie.value, domain: '127.0.0.1', path: '/', expires: cookie.expires, httpOnly: true, sameSite: 'Strict' })
await rpc('Page.navigate', { url: APP_URL })
await waitFor(async () => !!(await ev('!!window.__DSH_BOOT__')), 30000, 'boot')
await new Promise((r) => setTimeout(r, 6000))

async function clickExactText(text) {
  return await ev(`(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node, el = null
    while ((node = walker.nextNode())) {
      if ((node.textContent||'').trim() !== ${JSON.stringify(text)}) continue
      let p = node.parentElement
      while (p && p !== document.body) { if (p.tagName === 'BUTTON' || p.getAttribute('role') === 'button' || p.getAttribute('role') === 'tab') { el = p; break } p = p.parentElement }
      if (el) break
    }
    if (!el) return 'none'
    el.click(); return 'clicked'
  })()`)
}
// 点击卡片头部（含「会话完成提醒」文本的 BUTTON）
const clickCardHeader = () => ev(`(() => {
  const btns = Array.from(document.querySelectorAll('button'))
  const el = btns.find((b) => (b.textContent||'').includes('会话完成提醒'))
  if (!el) return 'none'
  const t0 = performance.now(); el.click()
  window.__t = t0
  return 'ok'
})()`)

console.log('settings:', await clickExactText('设置'))
await new Promise((r) => setTimeout(r, 2500))
console.log('plugins tab:', await clickExactText('插件'))
await new Promise((r) => setTimeout(r, 3000))

async function measureExpand(label) {
  const m0 = await metrics()
  await clickCardHeader()
  const wall = await ev(`(async () => { await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return Math.round(performance.now() - window.__t) })()`)
  await new Promise((r) => setTimeout(r, 600))
  const m1 = await metrics()
  console.log(label, JSON.stringify({
    wall, script: dms(m0.ScriptDuration, m1.ScriptDuration), layout: dms(m0.LayoutDuration, m1.LayoutDuration),
    style: dms(m0.RecalcStyleDuration, m1.RecalcStyleDuration), task: dms(m0.TaskDuration, m1.TaskDuration),
    layouts: m1.LayoutCount - m0.LayoutCount, nodes: m1.Nodes,
  }))
}

// A) 默认状态展开（内容折叠=展开，6 个 ChipEditor）
await measureExpand('EXPAND-default:')
// 收起
await clickCardHeader(); await new Promise((r) => setTimeout(r, 400))

// B) 先把「内容」折叠收起，再展开卡片 → 卡片挂载时不渲染 6 个编辑器
await ev(`(() => {
  const btns = Array.from(document.querySelectorAll('button'))
  const el = btns.find((b) => (b.textContent||'').includes('会话完成提醒'))
  el && el.click()
  return 'open'
})()`)
await new Promise((r) => setTimeout(r, 800))
await clickExactText('内容') // 收起内容折叠
await new Promise((r) => setTimeout(r, 500))
await clickCardHeader(); await new Promise((r) => setTimeout(r, 400)) // 收起卡片
await measureExpand('EXPAND-contentCollapsed:')

// C) 标题折叠展开（再多 7 个编辑器）后再展开卡片
await clickCardHeader(); await new Promise((r) => setTimeout(r, 300))
await ev(`(() => { const btns = Array.from(document.querySelectorAll('button')); const el = btns.find((b) => (b.textContent||'').includes('标题')); el && el.click(); return 'x' })()`)
await new Promise((r) => setTimeout(r, 600))
await clickCardHeader(); await new Promise((r) => setTimeout(r, 300))
await measureExpand('EXPAND-titleOpen:')

try { ws.close() } catch {}
chrome.kill()
await new Promise((r) => setTimeout(r, 300))
try { rmSync(profile, { recursive: true, force: true }) } catch {}
process.exit(0)
