// probe-perf.mjs — 测量「设置 → 插件 → 会话完成提醒卡片展开」的长任务与耗时
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9611
const APP_URL = 'http://127.0.0.1:3080'
const AUTHORITY = '127.0.0.1:3080'
const profile = mkdtempSync(join(tmpdir(), 'dsh-perf-'))

// 用 credentials.yaml 里的签名密钥自铸浏览器会话 cookie（与 BrowserAuth.encodeCookie 同构）
function b64url(buf) { return Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '') }
function mintCookie() {
  const yaml = readFileSync(join(process.env.USERPROFILE || process.env.HOME, '.dsh', '.credentials.yaml'), 'utf8')
  const secret = /secret:\s*(\S+)/.exec(yaml)?.[1]
  if (!secret) throw new Error('no secret in credentials.yaml')
  const key = Buffer.from(secret, 'base64url')
  const issuedAt = Date.now()
  const expiresAt = issuedAt + 3600 * 1000
  const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority: AUTHORITY, issuedAt, expiresAt }), 'utf8'))
  const sig = b64url(createHmac('sha256', key).update(body).digest())
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(AUTHORITY).digest())
  return { name, value: `v1.${body}.${sig}`, expires: Math.floor(expiresAt / 1000) }
}
const cookie = mintCookie()


const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--window-size=1500,950', 'about:blank'], { stdio: 'ignore' })

async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('timeout waiting for ' + label)
}

const page = await waitFor(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  return list.find((t) => t.type === 'page')
}, 20000, 'page')

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
const consoleLines = []
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data)
  if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return }
  if (msg.method === 'Runtime.consoleAPICalled') {
    const args = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
    consoleLines.push(args.slice(0, 200))
  } else if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails
    console.log('PAGEERROR:', (d?.exception?.description ?? d?.text ?? '').slice(0, 400))
  }
}
function rpc(method, params = {}) {
  return new Promise((resolve) => { const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })) })
}
async function ev(expression) {
  const r = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) console.log('EVAL-ERR:', JSON.stringify(r.result.exceptionDetails).slice(0, 300))
  return r.result?.result?.value
}

await new Promise((r) => { ws.onopen = r })
await rpc('Runtime.enable')
await rpc('Page.enable')
await rpc('Network.enable')
await rpc('Network.setCookie', { name: cookie.name, value: cookie.value, domain: '127.0.0.1', path: '/', expires: cookie.expires, httpOnly: true, sameSite: 'Strict' })
await rpc('Page.navigate', { url: APP_URL })
await waitFor(async () => !!(await ev('!!window.__DSH_BOOT__')), 30000, 'boot')
await new Promise((r) => setTimeout(r, 6000))

// 安装长任务 + 事件耗时记录器
await ev(`(() => {
  window.__perf = { longtasks: [], marks: [] }
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__perf.longtasks.push({ name: e.name, dur: Math.round(e.duration), start: Math.round(e.startTime), attr: (e.attribution||[]).map(a=>a.name).join(',') })
    })
    po.observe({ entryTypes: ['longtask'] })
  } catch (err) { window.__perf.longtaskErr = String(err) }
  return 'ok'
})()`)

// 可选：预置 localStorage 自定义预设（含真实 JPEG data URI），模拟真实用户数据
// SEED=3x150 表示 3 个预设、每张图目标约 150KB
const seedSpec = process.env.SEED || ''
if (seedSpec) {
  const [nStr, kbStr] = seedSpec.split('x')
  const seeded = await ev(`(async () => {
    const N = ${Number(nStr) || 0}, KB = ${Number(kbStr) || 0}
    // 用 canvas 生成真实可解码的 JPEG（噪声图，压缩率接近真实照片）
    function makeUri(w, h) {
      const c = document.createElement('canvas')
      c.width = w; c.height = h
      const g = c.getContext('2d')
      const img = g.createImageData(w, h)
      for (let i = 0; i < img.data.length; i += 4) { img.data[i] = (i * 7) & 255; img.data[i+1] = (i * 13) & 255; img.data[i+2] = (i * 29) & 255; img.data[i+3] = 255 }
      g.putImageData(img, 0, 0)
      let q = 0.9
      let uri = c.toDataURL('image/jpeg', q)
      // 放大到目标体积附近（噪声图已接近上限，够不到就保持）
      while (uri.length < KB * 1024 && q > 0.3) { q -= 0.1; uri = c.toDataURL('image/jpeg', q) }
      return uri
    }
    const fields = ['completed','error','aborted','blocked','max-tokens','question']
    const list = []
    for (let i = 0; i < N; i++) {
      const images = {}, icons = {}, imagePreviews = {}, iconPreviews = {}
      for (const f of fields) { images[f] = makeUri(512, 288); icons[f] = makeUri(128, 128); imagePreviews[f] = makeUri(1024, 576); iconPreviews[f] = makeUri(1024, 1024) }
      list.push({ id: 'cu-seed-' + i, name: '种子预设 ' + (i+1), language: 'zh', titleTemplate: '', titleTemplates: Object.fromEntries(fields.map(f=>[f,''])), templates: Object.fromEntries(fields.map(f=>[f,''])), imageUrl: makeUri(512,288), iconUrl: makeUri(128,128), imagePreviewUrl: makeUri(1024,576), iconPreviewUrl: makeUri(1024,1024), images, icons, imagePreviews, iconPreviews })
    }
    try {
      window.localStorage.setItem('dsh-scn-custom-presets', JSON.stringify(list))
      return 'seeded ' + N + ' presets ~' + Math.round(JSON.stringify(list).length/1024) + 'KB'
    } catch (err) { return 'SEED-FAILED: ' + String(err) }
  })()`)
  console.log('SEED:', seeded)
}
// 1) 打开设置（与 probe-card-render.mjs 同款：找精确文本节点，向上取可点祖先）
async function clickExactText(text) {
  const r = await rpc('Runtime.evaluate', {
    expression: `(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let node
      const targets = []
      while ((node = walker.nextNode())) {
        if ((node.textContent || '').trim() !== ${JSON.stringify(text)}) continue
        let el = node.parentElement
        while (el && el !== document.body) {
          if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || el.tagName === 'LI' || el.getAttribute('role') === 'tab') { targets.push(el); break }
          el = el.parentElement
        }
        if (!targets.length && node.parentElement) targets.push(node.parentElement)
      }
      const el = targets[0]
      if (!el) return 'none:' + ${JSON.stringify(text)}
      el.click()
      return 'clicked:' + el.tagName + '::' + (el.textContent || '').trim().slice(0, 16)
    })()`,
    returnByValue: true,
  })
  const v = r.result?.result?.value
  console.log('CLICK', JSON.stringify(text), '=>', v)
  return v
}

await clickExactText('设置')
await new Promise((r) => setTimeout(r, 3000))

// 2) 插件分区

// 2) 插件分区
const dump = await ev(`(() => {
  const found = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let node
  while ((node = walker.nextNode())) {
    const t = (node.textContent || '').trim()
    if (t && t.length < 20) found.push(t)
  }
  return JSON.stringify([...new Set(found)].slice(0, 120))
})()`)
console.log('TEXTS:', dump)
await clickExactText('插件')
await new Promise((r) => setTimeout(r, 3500))

// 3) 找到我们的卡片头部并展开，测量点击 → 下一帧
const expand = await ev(`(async () => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let node, header = null
  while ((node = walker.nextNode())) {
    if ((node.textContent||'').trim() !== '会话完成提醒') continue
    let el = node.parentElement
    while (el && el !== document.body) { if (el.tagName === 'BUTTON') { header = el; break } el = el.parentElement }
    if (header) break
  }
  if (!header) return JSON.stringify({ found: false })
  const t0 = performance.now()
  header.click()
  // 等 React 完成提交 + 浏览器绘制
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const t1 = performance.now()
  return JSON.stringify({ found: true, expandMs: Math.round(t1 - t0) })
})()`)
console.log('EXPAND:', expand)
await new Promise((r) => setTimeout(r, 2500))

// 4) 收起再展开一次（热路径）
const expand2 = await ev(`(async () => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  let node, header = null
  while ((node = walker.nextNode())) {
    if ((node.textContent||'').trim() !== '会话完成提醒') continue
    let el = node.parentElement
    while (el && el !== document.body) { if (el.tagName === 'BUTTON') { header = el; break } el = el.parentElement }
    if (header) break
  }
  if (!header) return JSON.stringify({ found: false })
  header.click() // 收起
  await new Promise((r) => setTimeout(r, 300))
  const t0 = performance.now()
  header.click() // 再展开
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const t1 = performance.now()
  return JSON.stringify({ found: true, expandMs: Math.round(t1 - t0) })
})()`)
console.log('EXPAND2:', expand2)

const perf = await ev('JSON.stringify(window.__perf)')
console.log('PERF:', perf)

// 5) 打字延迟：在第一个内容 ChipEditor 上连续触发 input（每次一个字符），测每键耗时
const typing = await ev(`(async () => {
  const eds = Array.from(document.querySelectorAll('[data-dsn-ph]'))
  if (!eds.length) return JSON.stringify({ err: 'no chip editors', count: eds.length })
  const ed = eds[0]
  const out = []
  for (let i = 0; i < 8; i++) {
    const t0 = performance.now()
    ed.focus()
    document.execCommand('insertText', false, '字' + i)
    ed.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    out.push(Math.round(performance.now() - t0))
  }
  return JSON.stringify({ editors: eds.length, perKeyMs: out })
})()`)
console.log('TYPING:', typing)

const perf2 = await ev('JSON.stringify(window.__perf)')
console.log('PERF2:', perf2)
console.log('CONSOLE(tail):', JSON.stringify(consoleLines.slice(-12)))

try { ws.close() } catch {}
chrome.kill()
await new Promise((r) => setTimeout(r, 300))
try { rmSync(profile, { recursive: true, force: true }) } catch {}
process.exit(0)
