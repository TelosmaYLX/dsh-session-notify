// probe-perf-baseline.mjs — 对照：展开「其他插件卡片」vs「我们的卡片」的冷启动成本
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, createHmac } from 'node:crypto'

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9623
const APP_URL = 'http://127.0.0.1:3080'
const AUTHORITY = '127.0.0.1:3080'
const profile = mkdtempSync(join(tmpdir(), 'dsh-base-'))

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
      if ((node.textContent||'').trim() === ${JSON.stringify(text)}) {
        let p = node.parentElement
        while (p && p !== document.body) { if (p.tagName === 'BUTTON' || p.getAttribute('role') === 'button' || p.getAttribute('role') === 'tab') { el = p; break } p = p.parentElement }
        if (el) break
      }
    }
    if (!el) return 'none'
    el.click(); return 'clicked'
  })()`)
}
console.log('settings:', await clickExactText('设置'))
await new Promise((r) => setTimeout(r, 2500))
console.log('plugins tab:', await clickExactText('插件'))
await new Promise((r) => setTimeout(r, 3000))

// 列出插件页里所有可展开的卡片头（button 且含 aria-expanded）
const cards = await ev(`(() => {
  const btns = Array.from(document.querySelectorAll('button[aria-expanded]'))
  return JSON.stringify(btns.map((b) => (b.textContent||'').trim().slice(0, 24)))
})()`)
console.log('CARDS:', cards)

async function expandByIndex(i, label) {
  const m0 = await metrics()
  const wall = await ev(`(async () => {
    const btns = Array.from(document.querySelectorAll('button[aria-expanded]'))
    const el = btns[${i}]
    if (!el) return -1
    const t0 = performance.now()
    el.click()
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    return Math.round(performance.now() - t0)
  })()`)
  await new Promise((r) => setTimeout(r, 800))
  const m1 = await metrics()
  console.log(label, JSON.stringify({ wall, script: dms(m0.ScriptDuration, m1.ScriptDuration), layout: dms(m0.LayoutDuration, m1.LayoutDuration), style: dms(m0.RecalcStyleDuration, m1.RecalcStyleDuration), task: dms(m0.TaskDuration, m1.TaskDuration), nodes: m1.Nodes }))
}

// 逐个展开各卡片（第 0 个先），记录每个的冷/热成本
const n = JSON.parse(cards || '[]').length
for (let i = 0; i < Math.min(n, 8); i++) {
  await expandByIndex(i, 'EXPAND#' + i + ' "' + JSON.parse(cards)[i] + '":')
  await new Promise((r) => setTimeout(r, 400))
}

try { ws.close() } catch {}
chrome.kill()
await new Promise((r) => setTimeout(r, 300))
try { rmSync(profile, { recursive: true, force: true }) } catch {}
process.exit(0)
