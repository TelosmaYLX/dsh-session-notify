// probe-ce-cost.mjs — 隔离测试：6 个 contentEditable div vs 6 个普通 div 的首帧布局成本
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9625
const profile = mkdtempSync(join(tmpdir(), 'dsh-ce-'))
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore' })

async function waitFor(fn, t, l) {
  const t0 = Date.now()
  while (Date.now() - t0 < t) { try { const v = await fn(); if (v) return v } catch { /* retry */ } await new Promise((r) => setTimeout(r, 200)) }
  throw new Error('timeout ' + l)
}
const page = await waitFor(async () => { const l = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); return l.find((x) => x.type === 'page') }, 15000, 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) } }
function rpc(method, params = {}) { return new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })) }) }
async function ev(expression) { const r = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); return r.result?.result?.value }
await new Promise((r) => { ws.onopen = r })
await rpc('Runtime.enable')
await rpc('Page.navigate', { url: 'about:blank' })
await new Promise((r) => setTimeout(r, 800))

// 复刻卡片内容行的 DOM：每行 = 标签 + 编辑器(div, 内含文本+胶囊 span) + 两个按钮
const build = (editable) => `(() => {
  const host = document.createElement('div')
  host.style.cssText = 'display:flex;flex-direction:column;padding:12px 0 0 12px'
  host.id = 'probe-host'
  const old = document.getElementById('probe-host')
  if (old) old.remove()
  for (let i = 0; i < 6; i++) {
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 0'
    const label = document.createElement('span')
    label.style.cssText = 'width:50px;flex:none;font-size:12px'
    label.textContent = '完成'
    const wrap = document.createElement('div')
    wrap.style.cssText = 'flex:1;min-width:0'
    const ed = document.createElement('div')
    ed.style.cssText = 'min-height:38px;padding:9px 8px;border-radius:8px;border:1px solid rgba(127,127,127,.35);font-size:13px;line-height:20px;word-break:break-word;box-sizing:border-box'
    if (${editable}) ed.setAttribute('contenteditable', 'true')
    ed.appendChild(document.createTextNode('会话「'))
    const chip = document.createElement('span')
    chip.style.cssText = 'display:inline-block;margin:0 3px;padding:0 6px;border-radius:6px;border:1px solid rgba(127,127,127,.35);font-size:12px;line-height:20px'
    chip.textContent = '会话标题 ×'
    ed.appendChild(chip)
    ed.appendChild(document.createTextNode('」已完成，请点击查看。'))
    wrap.appendChild(ed)
    const b1 = document.createElement('button'); b1.style.cssText = 'width:28px;height:28px;border-radius:6px'; b1.textContent = '+'
    const b2 = document.createElement('button'); b2.style.cssText = 'width:28px;height:28px;border-radius:6px'; b2.textContent = '→'
    row.appendChild(label); row.appendChild(wrap); row.appendChild(b1); row.appendChild(b2)
    host.appendChild(row)
  }
  document.body.appendChild(host)
  const t0 = performance.now()
  void host.offsetHeight // 强制布局
  const ms = Math.round(performance.now() - t0)
  return ms
})()`

// 冷：新文档第一次
const coldEditable = await ev(build(true))
const html1 = await ev('document.documentElement.outerHTML.length')
await ev(`(() => { const h = document.getElementById('probe-host'); if (h) h.remove(); return 1 })()`)
await new Promise((r) => setTimeout(r, 300))
const coldPlain = await ev(build(false))
await ev(`(() => { const h = document.getElementById('probe-host'); if (h) h.remove(); return 1 })()`)
await new Promise((r) => setTimeout(r, 300))
const warmEditable = await ev(build(true))
await ev(`(() => { const h = document.getElementById('probe-host'); if (h) h.remove(); return 1 })()`)
await new Promise((r) => setTimeout(r, 300))
const warmPlain = await ev(build(false))
console.log(JSON.stringify({ coldEditable, coldPlain, warmEditable, warmPlain }))

try { ws.close() } catch {}
chrome.kill()
await new Promise((r) => setTimeout(r, 300))
try { rmSync(profile, { recursive: true, force: true }) } catch {}
process.exit(0)
