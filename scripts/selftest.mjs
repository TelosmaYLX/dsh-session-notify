/**
 * 自检（`node scripts/selftest.mjs`，零依赖）——发布前跑一遍，覆盖本次「自定义提示音」功能
 * 以及它所依赖的既有链路。任何一项失败即以非 0 退出。
 *
 * 分组：
 *  1. core.js —— {audio} 开关标签在正文 / 推送标题 / 提问正文渲染时被剥除（不泄漏到日志）；
 *  2. index.js —— 设置 schema、DEFAULT_SETTINGS、sanitizeSettings（audios / volume 容错；时长限制已移除）；
 *  3. index.js —— mediaTagsOf（宿主下发「该原因模板插了哪些媒体标签」）；
 *  4. client.js —— 纯逻辑（parseTemplate / 唯一 {audio} 约束 / audioOf / audioMapOf / volumeOf / 只写变化字段的比对助手）；
 *  5. client.js —— 接线检查（源码级：保存、静默、唯一性、旧宿主兜底、试听可停止、无时长上限）；
 *  6. 渲染冒烟 —— 用最小 React 替身跑设置卡片：「音频」折叠区（音量 + 试听）、音频插入按钮、唯一性置灰；
 *  6b. 音量设置生效 —— 拖动音量后点「试听」，实际播放音量必须跟着变（Web Audio 与 Audio 元素两条通道）；
 *  6c. 保存只写变化字段（优化 A）—— 只改音量就只写 volume，没改动一个字段都不写，旧 maxDuration 残留键被清理；
 *  7. 播放链路 —— 用替身 AudioContext 跑完成推送：标签门控、音量、静默、解码缓存；
 *  7b. 试听 ▶/⏸ 开关（再点即停）、不排任何「到点淡出」；
 *  8. README × 5 —— {audio} 行、变更日志行、表格列数。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const coreSrc = readFileSync(join(root, 'lib', 'core.js'), 'utf8')
const hostSrc = readFileSync(join(root, 'lib', 'index.js'), 'utf8')
const clientSrc = readFileSync(join(root, 'lib', 'client.js'), 'utf8')

let pass = 0
let fail = 0
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok   ${name}`) } else { fail++; console.log(`  FAIL ${name}${extra ? ` → ${extra}` : ''}`) }
}
function group(title) { console.log(`\n[${title}]`) }

// 宿主 SettingsForms.volatileForm 的判定：递归收集 meta.volatile 的叶子；一个都没有
// → 返回 undefined → 宿主 describe() 跳过该条目 → 官方设置页不出现、客户端表单恒
// unavailable。这里复刻一份，用于对本插件的 Config 做契约断言（与宿主同一判据）。
function volatileLeaves(node, path = [], out = []) {
  // schemastery 的 Schema 实例是**可调用对象**（typeof === 'function'），两种都要放行。
  if (node === null || (typeof node !== 'object' && typeof node !== 'function')) return out
  if (node.meta?.volatile) { out.push({ path: path.join('.'), node }); return out }
  if (node.type === 'object') for (const [k, child] of Object.entries(node.dict || {})) volatileLeaves(child, [...path, k], out)
  return out
}
// lib/index.js 在模块顶层构造 Config（要经 HUB_REQUIRE 解析宿主 schemastery），
// 取不到时置 null，相关断言按不通过处理而不是让自测整体崩掉。
let hostModule = null
try { hostModule = await import(pathToFileURL(join(root, 'lib', 'index.js')).href) } catch { hostModule = null }

// ---------------------------------------------------------------- 1. core.js
group('1 core.js：{audio} 剥除')
const core = await import(pathToFileURL(join(root, 'lib', 'core.js')).href)
const info = { startedAt: 0, endedAt: 12000, usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5 }, titleValue: 'Demo' }

const n1 = core.buildNotice('completed', undefined, info, { language: 'zh', templates: { completed: '{audio}会话「{title}」已完成（{duration}）' } })
check('正文自定义模板剥除 {audio}', !n1.text.includes('{audio}') && n1.text.includes('已完成'), n1.text)
check('正文 summary 同源剥除', !n1.summary.includes('{audio}'), n1.summary)
check('推送标题剥除 {audio}', core.renderTitle('completed', { language: 'zh', titleTemplate: '{audio}任务完成', titleTemplates: {} }, 'Demo') === '任务完成')
check('按原因标题剥除 {audio}', core.renderTitle('error', { language: 'zh', titleTemplate: '', titleTemplates: { error: '{title}{audio} 出错了' } }, 'Demo') === 'Demo 出错了')
check('提问正文剥除 {audio}', !core.buildQuestionBody('要继续吗？{audio}', { language: 'zh', templates: { question: '{audio}AI 向你提问：{question}' } }).includes('{audio}'))
check('默认文案（无模板）不受影响', core.buildNotice('completed', undefined, info, { language: 'zh', templates: {} }).text.includes('已完成'))

// ------------------------------------------------------- 2. index.js 设置层
group('2 index.js：设置 schema / sanitize')
check('DEFAULT_SETTINGS 含 audios（6 键全空）', /audios: \{ completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' \}/.test(hostSrc))
check('DEFAULT_SETTINGS 含 volume 0.6', /volume: 0\.6,/.test(hostSrc))
check('DEFAULT_SETTINGS 含 maxDuration 0（不限制，可自行设置）', /maxDuration: 0,/.test(hostSrc))
check('schema 声明 audios 对象', /audios: perReason\(/.test(hostSrc))
check('schema 的每个叶子都标 volatile（官方设置页只投影 volatile 字段）', (() => {
  const host = hostModule
  if (host === null) return false
  const leaves = volatileLeaves(host.Config)
  return leaves.length > 0 && leaves.every((l) => l.node.meta.volatile === true)
})())
check('宿主 volatileForm 判定不会跳过本条目', (() => {
  const host = hostModule
  return host !== null && volatileLeaves(host.Config).length > 0
})())
check('schema 投影出 22 个顶层字段', (() => {
  const host = hostModule
  return host !== null && Object.keys(host.Config.dict).length === 22
})())
check('schema 投影含 audios 六键', (() => {
  const host = hostModule
  if (host === null) return false
  const keys = Object.keys(host.Config.dict.audios.dict)
  return ['completed', 'error', 'aborted', 'blocked', 'max-tokens', 'question'].every((k) => keys.includes(k))
})())
check('volume 是数字、默认 0.6、范围 [0,1] 生效', (() => {
  const host = hostModule
  if (host === null) return false
  const v = host.Config.dict.volume
  if (v.type !== 'number' || v.meta.default !== 0.6) return false
  const bad = host.Config['~standard'].validate({ volume: 5 })
  const good = host.Config['~standard'].validate({ volume: 0.3 })
  return Boolean(bad.issues) && !good.issues
})())
check('maxDuration 是数字、默认 0（不限制）、负数被拒', (() => {
  const host = hostModule
  if (host === null) return false
  const v = host.Config.dict.maxDuration
  if (v.type !== 'number' || v.meta.default !== 0) return false
  const bad = host.Config['~standard'].validate({ maxDuration: -1 })
  const good = host.Config['~standard'].validate({ maxDuration: 30 })
  return Boolean(bad.issues) && !good.issues
})())
check('language 仍是受限 union（非法值被拒）', (() => {
  const host = hostModule
  if (host === null) return false
  return Boolean(host.Config['~standard'].validate({ language: 'nope' }).issues) &&
    !host.Config['~standard'].validate({ language: 'zh-tw' }).issues
})())
// 旧宿主兼容：volatile() 是 schemastery >= 3.18.3 才有的 API（3.18.1 / 3.18.2 里没有），
// 而 buildSettingsSchema() 在模块顶层被调用 → 直接 .volatile() 会让旧宿主上**整个插件
// 加载失败**（TypeError）。用「没有 volatile 的 schemastery 替身」验证仍能构造 schema。
check('无 volatile() 的旧 schemastery 也能构造 schema（模块顶层不会抛）', (() => {
  const host = hostModule
  if (host === null || typeof host.buildSettingsSchema !== 'function') return false
  const node = () => ({
    type: 'string',
    meta: {},
    dict: {},
    default(v) { this.meta.default = v; return this },
    min() { return this },
    max() { return this },
  })
  const fake = {
    string: node,
    number: node,
    boolean: node,
    union() { return node() },
    object(dict) { const n = node(); n.type = 'object'; n.dict = dict; return n },
  }
  try {
    const schema = host.buildSettingsSchema(fake)
    return Object.keys(schema.dict).length === 22
  } catch {
    return false
  }
})())
check('旧 schemastery（无 volatile）下不调用 volatile()，字段结构仍完整', (() => {
  const host = hostModule
  if (host === null || typeof host.buildSettingsSchema !== 'function') return false
  const node = () => ({
    type: 'string',
    meta: {},
    dict: {},
    default(v) { this.meta.default = v; return this },
    min() { return this },
    max() { return this },
  })
  const fake = {
    string: node,
    number: node,
    boolean: node,
    union() { return node() },
    object(dict) { const n = node(); n.type = 'object'; n.dict = dict; return n },
  }
  try {
    const schema = host.buildSettingsSchema(fake)
    // 替身上没有 volatile 方法，构造过程就不该调它；有调用即说明探测失效。
    return typeof schema.dict.templates.dict.completed.volatile === 'undefined'
  } catch {
    return false
  }
})())
check('sanitize 规整 audios', /const audios = \{ \.\.\.DEFAULT_SETTINGS\.audios \}/.test(hostSrc))
check('sanitize 规整 globalAudio（非字符串回落空串）', /globalAudio: typeof src\.globalAudio === 'string' \? src\.globalAudio : ''/.test(hostSrc))
check('sanitize 规整 volume 越界回落', /volume >= 0 && src\.volume <= 1\) \? src\.volume : DEFAULT_SETTINGS\.volume/.test(hostSrc))
check('sanitize 规整 maxDuration 负数/非数回落', /src\.maxDuration >= 0\) \? src\.maxDuration : DEFAULT_SETTINGS\.maxDuration/.test(hostSrc))

// 切片里可能夹带 `export function buildSettingsSchema`（模块顶层构造 Config 的那个），
// new Function 解析不了 export 关键字，先剥掉；它只被定义不被调用，不影响取值。
const settingsSrc = hostSrc.slice(hostSrc.indexOf('const DEFAULT_SETTINGS ='), hostSrc.indexOf('export const inject =')).replace(/^export /gm, '')
const sanitizeSettings = new Function(`${settingsSrc}; return sanitizeSettings`)()
const s0 = sanitizeSettings({})
check('空输入 → audios 全空（默认不设提示音）', Object.keys(s0.audios).length === 6 && Object.values(s0.audios).every((v) => v === ''))
check('空输入 → volume 默认 0.6', s0.volume === 0.6, String(s0.volume))
check('空输入 → globalAudio 为空串（不启用全局兜底）', s0.globalAudio === '', JSON.stringify(s0.globalAudio))
const sGA = sanitizeSettings({ globalAudio: 'data:audio/mpeg;base64,BBB' })
check('globalAudio 保留合法 data URI', sGA.globalAudio === 'data:audio/mpeg;base64,BBB')
check('globalAudio 非字符串回落空串', sanitizeSettings({ globalAudio: 123 }).globalAudio === '' && sanitizeSettings({ globalAudio: { a: 1 } }).globalAudio === '')
const s1 = sanitizeSettings({ audios: { completed: 'data:audio/mpeg;base64,AAA', bogus: 'x' }, volume: 0.25 })
check('audios 保留合法键、丢弃多余键', s1.audios.completed === 'data:audio/mpeg;base64,AAA' && !('bogus' in s1.audios) && s1.audios.error === '')
check('volume 0.25 保留', s1.volume === 0.25)
check('volume 越界(1.5) 回落默认', sanitizeSettings({ volume: 1.5 }).volume === 0.6)
check('volume 0（静音）保留', sanitizeSettings({ volume: 0 }).volume === 0)
check('volume 字符串污染回落默认', sanitizeSettings({ volume: '0.3' }).volume === 0.6)
check('空输入 → maxDuration 默认 0（不限制）', s0.maxDuration === 0, String(s0.maxDuration))
check('maxDuration 2.5 秒保留', sanitizeSettings({ maxDuration: 2.5 }).maxDuration === 2.5)
check('maxDuration 15 秒保留', sanitizeSettings({ maxDuration: 15 }).maxDuration === 15)
check('maxDuration 负数回落默认 0', sanitizeSettings({ maxDuration: -3 }).maxDuration === 0)
check('maxDuration 字符串/NaN 污染回落默认 0', sanitizeSettings({ maxDuration: '5' }).maxDuration === 0 && sanitizeSettings({ maxDuration: NaN }).maxDuration === 0)

// ------------------------------------------- 3. core.js 完成投影纯折叠
group('3 core.js：完成提醒纯投影（不写会话日志）')
{
  const reasons = new Set(['completed', 'aborted', 'blocked', 'error', 'max-tokens'])
  const initial = core.createCompletionState({ origin: 'user' })
  check('初始完成投影 seq=-1、无 active、无 title', initial.notice.seq === -1 && initial.active === null && initial.title === '')
  check('初始状态为纯 JSON', JSON.stringify(initial) === JSON.stringify(JSON.parse(JSON.stringify(initial))))

  let st = core.foldCompletionState(initial, { type: 'session/title', time: 0, seq: 0, data: { title: '演示会话' } }, reasons)
  check('session/title 折叠出标题快照', st.title === '演示会话')
  const unrelated = { type: 'tool/result', seq: 1, time: 1, data: {} }
  check('无关事件复用同一 state 引用（零下游发布）', core.foldCompletionState(st, unrelated, reasons) === st)
  st = core.foldCompletionState(st, { type: 'turn/start', seq: 2, time: 1000, data: { turn: 1 } }, reasons)
  st = core.foldCompletionState(st, { type: 'assistant/message', seq: 3, time: 2000, data: { turn: 1, usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5 } } }, reasons)
  st = core.foldCompletionState(st, { type: 'assistant/message', seq: 4, time: 3000, data: { turn: 1, usage: { inputTokens: 15, outputTokens: 30, cacheReadTokens: 7 } } }, reasons)
  st = core.foldCompletionState(st, { type: 'turn/end', seq: 5, time: 13000, data: { turn: 1, reason: { kind: 'completed' } } }, reasons)
  check('turn/end 发布原始完成载荷（seq 作一次性令牌）',
    st.notice.seq === 5 && st.notice.turn === 1 && st.notice.kind === 'completed' &&
    st.notice.startedAt === 1000 && st.notice.endedAt === 13000 && st.active === null)
  check('轮次 token 用量纯函数累加（输入/输出/缓存读）',
    st.notice.usage?.inputTokens === 25 && st.notice.usage?.outputTokens === 50 && st.notice.usage?.cacheReadTokens === 12)
  check('完成载荷携带结束时标题，不携带渲染后文案/媒体标签', st.notice.title === '演示会话' && !('text' in st.notice) && !('tags' in st.notice))
  check('投影 wire 视图为纯 JSON', JSON.stringify(st.notice) === JSON.stringify(JSON.parse(JSON.stringify(st.notice))))

  const filtered = core.foldCompletionState(
    { ...initial, active: { turn: 2, startedAt: 20000, usage: null } },
    { type: 'turn/end', seq: 9, time: 21000, data: { turn: 2, reason: { kind: 'error', error: { message: 'boom' } } } },
    new Set(['completed']),
  )
  check('白名单外原因：notice 保持同引用且 active 被清理', filtered.notice === initial.notice && filtered.active === null)

  const failed = core.foldCompletionState(
    { ...initial, active: { turn: 3, startedAt: 30000, usage: null } },
    { type: 'turn/end', seq: 12, time: 32000, data: { turn: 3, reason: { kind: 'error', error: { message: ' line1\nline2 ' } } } },
    reasons,
  )
  check('error 原因保留单行错误摘要', failed.notice.kind === 'error' && failed.notice.error === 'line1 line2')
  check('子代理 header 标记写入完成载荷', core.createCompletionState({ origin: 'subagent' }).subagent === true && core.createCompletionState({ delegationDepth: 1 }).subagent === true)
}

// ------------------------------------------- 3b. index.js 无上下文注入契约
group('3b index.js：完成投影只读原生事件，不写 user/message')
{
  check('宿主源码不再调用 session.append', !/session\.append\s*\(/.test(hostSrc))
  check('宿主源码不再监听 session/event 来驱动提醒', !/ctx\.on\('session\/event'/.test(hostSrc))
  check('宿主源码不含 appendNotice / queueMicrotask 通知路径', !/appendNotice|queueMicrotask/.test(hostSrc))
  check('完成投影 stateVersion=4，声明原生事件源', /stateVersion:\s*4\b/.test(hostSrc) && /source=canonical-events/.test(hostSrc))

  let defs = {}
  const registry = {
    register(def) { defs[def.key] = def; return Promise.resolve({ dispose: async () => {} }) },
    snapshot() { return { values: {} } },
  }
  const scope = { get: () => ({}), watch: () => () => {} }
  const ctx = {
    settings: { register: () => scope },
    root: { get: (k) => (k === 'sessionProjections' ? registry : undefined) },
    inject: (deps, cb) => { if (deps.includes('sessionProjections')) cb({ sessionProjections: registry }) },
    on: () => () => {}, effect: () => () => {}, logger: { warn() {} },
  }
  let applied = false
  try { hostModule.apply(ctx, {}); applied = true } catch { applied = false }
  check('hostModule.apply 可装配完成/提问/审批三个投影', applied && !!defs['session-complete-notify'] && !!defs['session-complete-notify-question'] && !!defs['session-complete-notify-approval'])
  const def = defs['session-complete-notify']
  if (def) {
    let state = def.init({ origin: 'user' })
    let stateSchemaOk = false
    try { def.stateSchema.parse(state); stateSchemaOk = true } catch { stateSchemaOk = false }
    check('完成投影初始状态通过 stateSchema', stateSchemaOk)
    const events = [
      { type: 'session/title', seq: 0, time: 100, data: { title: '无注入' } },
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      { type: 'assistant/message', seq: 2, time: 2500, data: { turn: 1, usage: { inputTokens: 12, outputTokens: 34 } } },
      { type: 'turn/end', seq: 7, time: 11000, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    for (const event of events) state = def.apply(state, event)
    const view = def.wire.view(state)
    let wireOk = false
    try { def.wire.viewSchema.parse(view); wireOk = true } catch { wireOk = false }
    check('完成投影 wire 视图通过 viewSchema', wireOk)
    check('完成投影 wire 视图是原始事实（seq/kind/usage/title），不是系统消息',
      view.seq === 7 && view.kind === 'completed' && view.title === '无注入' && view.usage?.outputTokens === 34 && typeof view.text === 'undefined')
    check('旧宿主 schema 校验的是 wire 视图', def.schema === def.wire.viewSchema)
    let badRejected = false
    try { def.wire.viewSchema.parse({ kind: 'completed', text: 'old' }) } catch { badRejected = true }
    check('旧版已渲染投影形状会被新 viewSchema 拒绝（强制升级）', badRejected)
  } else {
    check('完成投影已注册', false)
  }
}

// ------------------------------------- 3c. 客户端设置服务名契约（0.2.0）
group('3c client.js：设置服务名双代兼容')
{
  // settingsScope 在 0.1.7+ 已弃用（正式名 webUiSettings），且不能作为 inject 硬依赖：
  // 服务缺席会让整个客户端 fiber 永久 park，通知与设置面板一起消失。
  const injectMatch = clientSrc.match(/exports\.inject = (\[[^\]]*\])/)
  check('inject 声明存在', injectMatch !== null)
  const declared = injectMatch ? JSON.parse(injectMatch[1].replace(/'/g, '"')) : []
  check('inject 不含 settingsScope（否则 0.2.0 永久 pending）', !declared.includes('settingsScope'))
  check('inject 仍保留 sessions / slots 硬依赖', declared.includes('sessions') && declared.includes('slots'))
  check('settingsBinder 优先取 webUiSettings', /ctx\.get\('webUiSettings'\) \?\? ctx\.get\('settingsScope'\)/.test(clientSrc))
  check('无残留的 ctx.settingsScope 直接访问', !/ctx\.settingsScope\b/.test(clientSrc))
}

// --------------------------------------------------- 4. client.js 纯逻辑
group('4 client.js：提示音纯逻辑')
function grab(startMarker, endMarker) {
  const i = clientSrc.indexOf(startMarker)
  if (i < 0) throw new Error('marker not found: ' + startMarker)
  const j = clientSrc.indexOf(endMarker, i)
  if (j < 0) throw new Error('end marker not found: ' + endMarker)
  return clientSrc.slice(i, j)
}
const helpers = [
  grab('var REASON_FIELDS =', 'var PUSH_MODES'),
  grab('/** 把模板拆成 [text|token] 片段', '/** 完整预览图'),
  grab('/** 音量（0~1）：未知/越界一律回落默认', '/** 扁平快照'),
]
const clientFns = new Function(`"use strict";
  var LANG_IDS = ['zh','zh-tw','en','ja','ko'];
  var REASON_FIELDS = ['completed','error','aborted','blocked','max-tokens','question'];
  var DEFAULT_VOLUME = 0.6;
  var DEFAULT_MAX_DURATION = 0;
  ${helpers.join('\n')}
  return { REASON_FIELDS, parseTemplate, dedupeAudioTag, hasAudioTag, audioOf, audioMapOf, volumeOf, maxDurationOf, templateOf,
    langOfValue, strOfValue, savedMapOf, samePlanValue };
`)()

const parts = clientFns.parseTemplate('会话「{title}」已完成{audio}{image}{icon}{duration}')
check('parseTemplate 识别 {audio} 为胶囊', parts.filter((p) => p.type === 'token' && p.key === 'audio').length === 1)
check('parseTemplate 仍识别 title/image/icon/duration', parts.filter((p) => p.type === 'token').map((p) => p.key).join(',') === 'title,audio,image,icon,duration')

check('dedupe 保留首个 {audio}', clientFns.dedupeAudioTag('A{audio}B{audio}C') === 'A{audio}BC')
check('dedupe 连写 {audio}{audio} → 单个', clientFns.dedupeAudioTag('{audio}{audio}') === '{audio}')
check('dedupe 三连 {audio}', clientFns.dedupeAudioTag('x{audio}{audio}{audio}y') === 'x{audio}y')
check('dedupe 无标签原样', clientFns.dedupeAudioTag('会话已完成') === '会话已完成')
check('dedupe 不误伤其他标签', clientFns.dedupeAudioTag('{audio}{image}') === '{audio}{image}')

const cur = {
  'tpl-completed': '会话已完成{audio}',
  'tpl-error': '出错了{audio}{audio}',
  'tpl-aborted': '已中止',
  'audio-completed': 'data:audio/wav;base64,AAA',
  'audio-error': 'data:audio/wav;base64,BBB',
  'audio-aborted': 'data:audio/wav;base64,CCC',
}
const map = clientFns.audioMapOf(cur)
check('有 {audio} 标签 → 保留音频数据', map.completed === 'data:audio/wav;base64,AAA' && map.error === 'data:audio/wav;base64,BBB')
check('无 {audio} 标签 → 数据清空', map.aborted === '' && map.blocked === '' && map.question === '')
check('audioMapOf 键集合与 REASON_FIELDS 一致', Object.keys(map).join(',') === clientFns.REASON_FIELDS.join(','))
check('volumeOf 合法值透传', clientFns.volumeOf({ volume: 0 }) === 0 && clientFns.volumeOf({ volume: 1 }) === 1 && clientFns.volumeOf({ volume: 0.35 }) === 0.35)
check('volumeOf 缺失/越界/非数 → 0.6', clientFns.volumeOf({}) === 0.6 && clientFns.volumeOf({ volume: 2 }) === 0.6 && clientFns.volumeOf({ volume: 'abc' }) === 0.6)
check('volumeOf 字符串数字容忍', clientFns.volumeOf({ volume: '0.8' }) === 0.8)
check('maxDurationOf 0（不限制，默认）保留', clientFns.maxDurationOf({ maxDuration: 0 }) === 0 && clientFns.maxDurationOf({}) === 0)
check('maxDurationOf 合法值透传（含小数）', clientFns.maxDurationOf({ maxDuration: 15 }) === 15 && clientFns.maxDurationOf({ maxDuration: 2.5 }) === 2.5)
check('maxDurationOf 负数/非数 → 0（不限制）', clientFns.maxDurationOf({ maxDuration: -1 }) === 0 && clientFns.maxDurationOf({ maxDuration: 'abc' }) === 0)
check('maxDurationOf 字符串数字容忍 / 空串 → 0', clientFns.maxDurationOf({ maxDuration: '4' }) === 4 && clientFns.maxDurationOf({ maxDuration: '' }) === 0)
// 「只写变化字段」的比对助手（优化 A 的底座）
check('savedMapOf：按原因映射取 6 键、缺键补空串', (() => {
  const m = clientFns.savedMapOf({ templates: { completed: 'a' } }, 'templates')
  return Object.keys(m).join(',') === clientFns.REASON_FIELDS.join(',') && m.completed === 'a' && m.error === ''
})())
check('savedMapOf：字段缺失/非对象时全空串', (() => {
  const m = clientFns.savedMapOf({}, 'audios')
  return Object.values(m).every((v) => v === '') && Object.keys(m).length === 6
})())
check('strOfValue / langOfValue：缺省与越界回落', clientFns.strOfValue({}, 'imageUrl') === '' && clientFns.langOfValue({ language: 'en' }) === 'en' && clientFns.langOfValue({ language: 'bogus' }) === 'zh')
check('samePlanValue：相同映射 → true（含大字符串同实例）', (() => {
  const big = 'data:audio/wav;base64,' + 'A'.repeat(20000)
  return clientFns.samePlanValue({ completed: big, error: '' }, { completed: big, error: '' })
})())
check('samePlanValue：任一键不同 → false', !clientFns.samePlanValue({ completed: 'x' }, { completed: 'y' }) && !clientFns.samePlanValue({ completed: '' }, { completed: '' , error: 'x' }))
check('samePlanValue：标量按值比较', clientFns.samePlanValue(0.35, 0.35) && !clientFns.samePlanValue(0.35, 0.6) && clientFns.samePlanValue('zh', 'zh') === true)

// -------------------------------------------------------- 5. 接线检查
group('5 client.js：接线检查')
const wire = [
  ['notifyUser 播放提示音（带音量 + 最长时长）', /playAlertSound\(media\.audioData, media\.volume, media\.maxDuration, send\)/],
  ['mediaOf 读取 audios', /var aus = st\.value\.audios/],
  ['mediaOf 带上 maxDuration', /function mediaOf\(kind, volume\) \{[\s\S]{0,400}maxDuration: currentMaxDuration\(\)/],
  ['currentMaxDuration 读设置文档', /var v = snap && snap\.value \? snap\.value\.maxDuration : undefined/],
  ['三处媒体调用带音量', /mediaOf\('question', currentVolume\(\)\)[\s\S]*mediaOf\('approval', currentVolume\(\)\)/],
  ['completion 带 kind + tags 门控', /var mkind = proj && proj\.kind \? proj\.kind : 'completed'[\s\S]{0,400}proj\.tags\.audio === false\) media\.audioData = media\.globalAudio/],
  ['mediaOf：按原因音频优先、否则回落全局提示音', /if \(kind && aus && typeof aus\[kind\] === 'string'\) out\.audioData = aus\[kind\][\s\S]{0,120}out\.globalAudio = String\(st\.value\.globalAudio \|\| ''\)[\s\S]{0,120}if \(!out\.audioData\) out\.audioData = out\.globalAudio/],
  ['readNoticeAny 返回 kind/tags', /kind: typeof pv\.kind === 'string' && pv\.kind !== '' \? pv\.kind : 'completed'[\s\S]{0,120}tags: \(pv\.tags && typeof pv\.tags === 'object'\) \? pv\.tags : DEFAULT_TAGS/],
  ['旧宿主兜底 DEFAULT_TAGS', /var DEFAULT_TAGS = \{ image: true, icon: true, audio: true \}/],
  ['保存写 audios / globalAudio / volume / maxDuration（计划表覆盖 19 个字段）', (() => {
    const planKeys = [...clientSrc.matchAll(/\{ key: '([a-zA-Z]+)', next: /g)].map((m) => m[1])
    const want = ['language', 'templates', 'titleTemplate', 'titleTemplates', 'pushModeBlur', 'pushModeFocus', 'skipSubagents', 'imageUrl', 'iconUrl', 'imagePreviewUrl', 'iconPreviewUrl', 'images', 'icons', 'imagePreviews', 'iconPreviews', 'audios', 'globalAudio', 'volume', 'maxDuration']
    return want.every((k) => planKeys.includes(k)) && planKeys.length === want.length
  })()],
  // 优化 A：只写变化字段（每次 scope.set 都是一次全量落盘 + 整段视图回传，18 次全写在大音频下被放大 18 倍）
  ['只写变化字段（逐字段比对已保存值）', /if \(!samePlanValue\(plans\[pi\]\.next, plans\[pi\]\.prev\)\) tasks\.push\(scope\.set\(plans\[pi\]\.key, plans\[pi\]\.next\)\)/],
  ['已保存值派生与写库口径一致（language/字符串/按原因映射）', /function langOfValue\(value\)[\s\S]{0,240}function strOfValue\(value, key\)[\s\S]{0,260}function savedMapOf\(value, key\)/],
  ['大字符串比较走等价判定（引用快路径）', /function samePlanValue\(a, b\)[\s\S]{0,400}return a === b/],
  ['保存中禁用保存/重置/放弃按钮', /disabled: !dirty \|\| saving, onClick: save/],
  ['保存开始/结束维护 saving 状态', /setNote\(t\.saving\)\s*\n\s*setSaving\(true\)[\s\S]{0,4000}setSaving\(false\)/],
  ['重置写 audios / volume / maxDuration', /scope\.set\('audios', def\.audios\)[\s\S]{0,80}scope\.set\('volume', def\.volume\)[\s\S]{0,80}scope\.set\('maxDuration', def\.maxDuration\)/],
  ['预设带 volume + maxDuration', /volume: volumeOf\(cur\),\s*\n\s*maxDuration: maxDurationOf\(cur\),/],
  ['预设载入 maxDuration（旧预设保留当前值）', /if \(typeof entry\.maxDuration === 'number' && Number\.isFinite\(entry\.maxDuration\) && entry\.maxDuration >= 0\) next\.maxDuration = entry\.maxDuration/],
  ['一次性 unset 清理已撤销（设置项回来了）', !/scope\.unset\('maxDuration'\)/.test(clientSrc)],
  ['上传不做截断（无 trim 工具链）', !/trimLimitFor|TRIM_MARGIN_SECONDS|encodeWavDataUri|trimAudioDataUri|audioDurationOf/.test(clientSrc)],
  ['上传按原样写入草稿', /setVal\(draftKey, uri\)\s*\n\s*log\('audio picked for '/],
  ['按原因音频与全局音频共用读取逻辑', /function pickReasonAudio\(field\) \{ pickAudioInto\('audio-' \+ field, field\) \}[\s\S]{0,120}function pickGlobalAudio\(\) \{ pickAudioInto\('globalAudio', 'global'\) \}/],
  ['全局提示音行存在（添加/替换/试听/清除）', (() => {
    return /function globalAudioRow\(form, tt\)/.test(clientSrc) &&
      /tt\.globalAudioAdd/.test(clientSrc) && /tt\.globalAudioReplace/.test(clientSrc) &&
      /pickGlobalAudio\(\)/.test(clientSrc) && /setVal\('globalAudio', ''\)/.test(clientSrc)
  })()],
  ['全局提示音行已排进「音频」折叠区（音量 → 时长 → 全局提示音）', /volumeRow\(cur, t\),\s*\n\s*maxDurationRow\(cur, t\),\s*\n\s*globalAudioRow\(cur, t\),/],
  ['全局提示音只显示摘要不铺 base64', /function audioSummary\(uri\)[\s\S]{0,260}return kind \+ ' · ' \+ kb \+ ' KB'/],
  ['重置会清空全局提示音', /scope\.set\('globalAudio', def\.globalAudio\)/],
  ['DEFAULT_FLAT 含 globalAudio', /globalAudio: '',\s*\n\s*volume: DEFAULT_VOLUME,/],
  ['只有全局提示音时试听按钮也可用', /return globalAudioOf\(form\) \/\/ 只有全局提示音时/],
  ['最长播放时长输入行', /function maxDurationRow\(form, tt\)/],
  ['「音频」折叠区默认展开', /var audioFoldState = useState\(true\)/],
  ['「音频」区不再有说明文案（大小写不敏感，含 globalAudioHint 变体）', !/audiohint/i.test(clientSrc)],
  ['保存时剥除重复 {audio}', /templates\[k\] = dedupeAudioTag\(flat\['tpl-' \+ k\]\)/],
  ['插入按钮带唯一性约束', /disabled: hasAudioTag\(tplValue\)/],
  ['编辑器 onChange 剥除重复标签', /var next = dedupeAudioTag\(tpl\)/],
  ['音频文件选择器', /function pickReasonAudio\(field\)/],
  ['音量经 GainNode 施加', /gain\.gain\.value = vol/],
  ['解码结果缓存', /audioBufCache\.set\(dataUri, buf\)/],
  ['卸载释放音频资源', /audioBufCache\.clear\(\)[\s\S]{0,120}audioCtx = null/],
  ['手势内解锁音频上下文', /function unlockAudio\(\)/],
  // 试听可停止 + ▶↔⏸ + 音频胶囊可单独删除
  ['播放会话登记（同一时刻只播一个）', /var activePlay = null/],
  ['试听 / 停止切换（带最长时长参数）', /function toggleAlertSound\(dataUri, volume, maxSeconds\)/],
  ['同一提示音再点即停', /if \(activePlay && activePlay\.src === dataUri\) \{ stopAlertSound\(0\); return false \}/],
  ['停止播放（淡出时长可调）', /function stopAlertSound\(fadeMs\)/],
  ['最长时长淡出 0.5 秒', /var FADE_OUT_MS = 500/],
  ['最长时长触发音量淡出（Web Audio）', /gain\.gain\.linearRampToValueAtTime\(0, endAt\)/],
  ['最长时长触发音量淡出（Audio 元素回退）', /fadeAudioElementOut\(el, FADE_OUT_MS\)/],
  ['播放态可订阅（面板 ▶↔⏸ 依据）', /function subscribeAudioState\(fn\)/],
  ['音频胶囊 ▶↔⏸ 就地刷新', /function syncAudioChipIcon\(chip\)/],
  // 图标同形同款：播放/暂停成对内联 SVG（原先 ⏸ U+23F8 在 Windows 上会渲染成彩色 emoji，和单色 ▶ 不是一个观感）
  ['播放/暂停图标为内联 SVG（10×10 同框）', /function audioIconEl\(kind\)[\s\S]{0,600}setAttribute\('viewBox', '0 0 10 10'\)[\s\S]{0,300}setAttribute\('width', '9'\)/],
  ['胶囊成对挂上 play + pause 两个图标', /play\.appendChild\(audioIconEl\('play'\)\)\s*\n\s*play\.appendChild\(audioIconEl\('pause'\)\)/],
  ['播放态只切换两个图标显示（不再写 ⏸ 字符做主路径）', /playIcon\.style\.display = playing \? 'none' : 'block'[\s\S]{0,120}pauseIcon\.style\.display = playing \? 'block' : 'none'/],
  ['暂停图标为两根圆角竖条、与三角同线重', /barA\.setAttribute\('width', '2\.2'\)[\s\S]{0,260}barB\.setAttribute\('x', '5\.7'\)/],
  // 图标判据必须实时读 props：胶囊 DOM 是「插标签时」建的，缓存快照会导致选了音频再点试听也不切换
  ['播放图标判据实时读 props（点试听即切换）', /var src = String\(propsRef\.current\.audioData \|\| ''\)/],
  ['不再在胶囊 DOM 上缓存音频源快照', !/__dsnAudioSrc/.test(clientSrc)],
  // 「时长」行：标签 → 滑块（0~15s，步长 0.1）→ 数值框 → 单位
  ['时长滑块量程 0~15 秒', /var MAX_DURATION_SLIDER_MAX = 15/],
  ['时长滑块步长 0.1 秒', /var MAX_DURATION_SLIDER_STEP = 0\.1/],
  ['时长行顺序：标签 → 滑块 → 数值框 → 单位', /tt\.maxDuration\),\s*\n\s*h\('input', \{\s*\n\s*type: 'range'/],
  ['秒数取整到 1 位小数（滑块浮点噪声）', /function roundSeconds\(value\)/],
  ['音频胶囊带删除 ×', /rmAudio\.setAttribute\('data-rm', '1'\)/],
  ['音频胶囊点本体不再删除（改试听）', /if \(isAudio\) \{\s*\n\s*if \(propsRef\.current\.onPlayAudio\)/],
  ['删标签不抹掉正文（默认文案判定）', /else if \(!domIsEmpty\(\)\)/],
  ['音量行「试听↔停止」按钮', /playing \? tt\.volumeStop : tt\.volumeTest/],
  // 音量设置真正生效（试听/胶囊按钮/测试通知都按当前音量）+ 音频设置收进「音频」折叠区
  ['试听按当前音量播放（不再固定满音量）', /toggleAlertSound\(preview, vol, maxSec\)/],
  ['胶囊按钮按当前音量 + 最长时长播放', /toggleAlertSound\(src, volumeOf\(cur\), maxDurationOf\(cur\)\)/],
  ['发送测试通知按当前音量', /audioData: \(hasAudioTag\(templateOf\(cur, field\)\) \? audioOf\(cur, field\) : ''\) \|\| globalAudioOf\(cur\),\s*\n\s*volume: volumeOf\(cur\),/],
  ['「音频」折叠区展开/收起', /setAudioFoldOpen\(!audioFoldOpen\)/],
  ['「音量」标签排在滑块前面', /tt\.volume\),\s*\n\s*h\('input', \{\s*\n\s*type: 'range'/],
  ['提示音探针（自动化断言用）', /alertAudio: function \(action, src, volume, maxSeconds\)/],
]
for (const [name, matcher] of wire) check(name, typeof matcher === 'boolean' ? matcher : matcher.test(clientSrc))

// ------------------------------------------------------------ 6. 渲染冒烟
group('6 设置卡片渲染冒烟')
function buildHarness(settingsValue, useWebAudio, docOverride) {
  const React = makeReact()
  let Card = null
  const created = []
  const previews = [] // 试听/通知的实际播放记录：{ volume, src? }（验证音量设置真的生效）
  const writes = [] // 实际写入设置文档的字段名（验证「只写变化字段」）
  const unsets = [] // 实际清理的字段名（验证旧 maxDuration 残留键的一次性清理）
  let lastGain = null
  class FakeParam {
    constructor(v) { this.value = v }
    setValueAtTime() { return this }
    linearRampToValueAtTime() { return this }
    cancelScheduledValues() { return this }
  }
  class FakeCtx {
    constructor() { this.state = 'running'; this.destination = {}; this.currentTime = 0 }
    resume() { this.state = 'running'; return Promise.resolve() }
    createGain() { lastGain = { gain: new FakeParam(1), connect() { return this } }; return lastGain }
    createBufferSource() {
      const g = lastGain
      return {
        buffer: null, connect() { return this },
        start() { previews.push({ volume: g ? g.gain.value : null }) },
        stop() {},
      }
    }
    decodeAudioData(buf, ok) {
      const decoded = { duration: 1 }
      try { ok && ok(decoded) } catch (e) { /* 老实现同步抛错时忽略 */ }
      return Promise.resolve(decoded)
    }
  }
  class FakeAudio {
    constructor(src) { this.src = src; this.volume = 1 }
    play() { previews.push({ volume: this.volume, src: this.src }); return Promise.resolve() }
    pause() {}
  }
  const settingsScope = {
    bind: () => ({
      getSnapshot: () => ({ status: 'ready', value: settingsValue }),
      subscribe: () => () => {},
      get: () => settingsValue,
      set: (k, v) => { writes.push(k); if (k in settingsValue) settingsValue[k] = v; return Promise.resolve() },
      unset: (k) => { unsets.push(k); delete settingsValue[k]; return Promise.resolve() },
    }),
  }
  const ctx = {
    webUiSettings: settingsScope,
    slots: { inject() {}, register() {} },
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {}, binding: () => null } },
    get: (k) => (k === 'webUiSettings' || k === 'settingsScope' ? settingsScope : undefined), on: () => () => {}, effect: (fn) => { void fn },
  }
  const factoryStart = clientSrc.indexOf('factory: (require) => {') + 'factory: (require) => {'.length
  const factoryBody = clientSrc.slice(factoryStart, clientSrc.lastIndexOf('\n    return module.exports'))
  const loader = new Function('window', 'require', 'console', 'document', 'requestAnimationFrame', 'Audio', `
    var module = { exports: {} };
    var exports = module.exports;
    ${factoryBody}
    return module.exports;
  `)
  const win = {
    addEventListener() {}, localStorage: { getItem: () => null, setItem() {} }, confirm: () => true,
    Notification: undefined, AudioContext: useWebAudio ? FakeCtx : undefined, webkitAudioContext: undefined,
    crypto: globalThis.crypto, setTimeout, clearTimeout,
  }
  const doc = docOverride || {
    querySelector: () => null,
    createElement: (tag) => {
      const el = {
        tag, style: {}, files: null, value: '', type: '', accept: '',
        setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {},
        click() { el.clicked = true; created.push(el) },
      }
      created.push(el)
      return el
    },
    body: { appendChild() {} }, head: { appendChild() {} }, documentElement: { appendChild() {} },
  }
  // react 可用（卡片需要），其余模块不可用（走 fallback 分支）
  const mod = loader(win, (id) => { if (id === 'react') return React; throw new Error('no module: ' + id) }, { log() {}, warn() {}, error() {} }, doc, (fn) => fn(), FakeAudio)
  // 按槽位名分别捕获：设置面板有 4 个槽位注册的是同一个组件（取任意一个当 Card），
  // 页脚铃铛是另一个组件。此前用「最后一次注册」当 Card，加了铃铛后会把 Card 覆盖掉。
  const registered = {}
  ctx.slots.register = (def, component) => {
    const name = def && def.name
    registered[name] = component
    if (Card === null && name !== 'sidebar.footer.action') Card = component
  }
  // slots.inject(name, generator) 语义：跑生成器（首次 next 拿到 register 调用，第二次 next 完成注册）
  ctx.slots.inject = (_name, gen) => { const it = gen(); it.next(); it.next() }
  mod.apply(ctx)
  return { Card, Bell: registered['sidebar.footer.action'], registered, React, created, win, previews, writes, unsets }
}
function makeReact() {
  const store = { states: [], idx: 0 }
  function createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
  }
  return {
    createElement,
    useState(init) {
      const idx = store.idx++
      if (store.states[idx] === undefined) store.states[idx] = typeof init === 'function' ? init() : init
      return [store.states[idx], (v) => { store.states[idx] = typeof v === 'function' ? v(store.states[idx]) : v }]
    },
    useEffect() { store.idx++ },
    useRef(init) {
      const idx = store.idx++
      if (store.states[idx] === undefined) store.states[idx] = { current: init === undefined ? null : init }
      return store.states[idx]
    },
    __store: store,
  }
}
function flatten(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push({ type: '#text', text: String(node), props: {} }); return out }
  if (Array.isArray(node)) { node.forEach((n) => flatten(n, out)); return out }
  out.push({ type: node.type, props: node.props || {}, children: node.children || [] })
  if (typeof node.type === 'function') flatten(node.type(node.props || {}), out)
  else (node.children || []).forEach((c) => flatten(c, out))
  return out
}
const baseValue = {
  language: 'zh', templates: {}, titleTemplate: '', titleTemplates: {},
  pushModeBlur: 'dual', pushModeFocus: 'dual', skipSubagents: true,
  imageUrl: '', iconUrl: '', imagePreviewUrl: '', iconPreviewUrl: '',
  images: {}, icons: {}, imagePreviews: {}, iconPreviews: {}, audios: {}, volume: 0.6, maxDuration: 0,
}
{
  const h = buildHarness(JSON.parse(JSON.stringify(baseValue)), true)
  // 设置 → 内置插件 的独立页签：宿主不传 view，整页都是本面板 → 必须**默认展开**。
  const tabNodes = flatten(h.Card({}))
  check('独立页签（无 view）默认展开：直接渲染音量滑块', tabNodes.some((n) => n.props.type === 'range'))
  check('独立页签无折叠头（aria-expanded 头按钮不出现）', !tabNodes.some((n) => n.type === 'button' && n.props['aria-expanded'] === false))
}
{
  const h = buildHarness(JSON.parse(JSON.stringify(baseValue)), true)
  check('设置卡片注册成功', typeof h.Card === 'function')
  let nodes = flatten(h.Card({ view: 'page' }))
  check('折叠态不渲染音量行', !nodes.some((n) => n.props.type === 'range'))
  const head = nodes.find((n) => n.type === 'button' && n.props['aria-expanded'] === false)
  check('存在折叠头按钮', !!head)
  if (head) head.props.onClick({})
  h.React.__store.idx = 0
  nodes = flatten(h.Card({ view: 'page' }))
  const foldHead = (list, label) => list.find((n) => n.type === 'button' && Array.isArray(n.children)
    && n.children.some((c) => c && Array.isArray(c.children) && c.children.length === 1 && c.children[0] === label))
  // 「音频」折叠区**默认展开** → 展开卡片后立刻能看到音量滑块与「时长」滑块（两个 range）
  let ranges = nodes.filter((n) => n.props.type === 'range')
  check('「音频」区默认展开：展开卡片即渲染音量 + 时长两个滑块', ranges.length === 2, String(ranges.length))
  const volSlider = nodes.find((n) => n.props.type === 'range' && n.props.max === 100)
  const durSlider = nodes.find((n) => n.props.type === 'range' && n.props.max === 15)
  check('音量滑块 max=100、时长滑块 max=15（步长 0.1）', !!volSlider && !!durSlider && durSlider.props.min === 0 && durSlider.props.step === 0.1)
  const audioHead = foldHead(nodes, '音频')
  check('存在「音频」折叠区入口', !!audioHead)
  if (audioHead) audioHead.props.onClick({}) // 折叠
  h.React.__store.idx = 0
  nodes = flatten(h.Card({ view: 'page' }))
  check('点折叠头可收起（滑块隐藏）', nodes.filter((n) => n.props.type === 'range').length === 0)
  const audioHead2 = foldHead(nodes, '音频')
  if (audioHead2) audioHead2.props.onClick({}) // 再展开
  h.React.__store.idx = 0
  nodes = flatten(h.Card({ view: 'page' }))
  ranges = nodes.filter((n) => n.props.type === 'range')
  check('再点一次重新展开', ranges.length === 2, String(ranges.length))
  if (volSlider) {
    check('滑块 0~100、步进 1', volSlider.props.min === 0 && volSlider.props.step === 1)
    check('滑块当前值 60（0.6）', volSlider.props.value === 60, String(volSlider.props.value))
    volSlider.props.onChange({ target: { value: '35' } })
    check('拖动写入草稿 volume=0.35', h.React.__store.states.some((s) => s && typeof s === 'object' && s.volume === 0.35))
  }
  check('音量行含文案与百分比', nodes.some((n) => n.type === '#text' && n.text === '音量') && nodes.some((n) => n.type === '#text' && n.text === '60%'))
  check('「音量」标签排在滑块前面（同一行）', (() => {
    const isText = (c, text) => c && c.type === 'span' && Array.isArray(c.children) && c.children.length === 1 && c.children[0] === text
    const row = nodes.find((n) => n.type === 'div' && Array.isArray(n.children) && n.children.some((c) => isText(c, '音量')))
    if (!row) return false
    const labelIdx = row.children.findIndex((c) => isText(c, '音量'))
    const rangeIdx = row.children.findIndex((c) => c && c.type === 'input' && c.props && c.props.type === 'range')
    return labelIdx === 0 && rangeIdx === 1
  })())
  check('无提示音时「试听」禁用', nodes.some((n) => n.type === 'button' && n.props.disabled === true && n.props.title === '试听该提示音'))
  check('「音频」区已无说明文案', !nodes.some((n) => n.type === '#text' && typeof n.text === 'string' && n.text.includes('各状态模板里插入')))
  // 「时长」行：标签 + 滑块 + 数值框 + 单位（同一行）；0 = 不限制
  const numInputs = nodes.filter((n) => n.props.type === 'number')
  check('渲染时长数值输入', numInputs.length === 1, String(numInputs.length))
  check('时长行含「时长」文案 / 单位', nodes.some((n) => n.type === '#text' && n.text === '时长') && nodes.some((n) => n.type === '#text' && n.text === '秒'))
  check('时长说明含 0 = 不限制', nodes.some((n) => n.type === '#text' && typeof n.text === 'string' && n.text.includes('0 = 不限制')))
  check('「时长」行顺序 = 标签 → 滑块 → 数值框 → 单位', (() => {
    const isText = (c, text) => c && c.type === 'span' && Array.isArray(c.children) && c.children.length === 1 && c.children[0] === text
    const row = nodes.find((n) => n.type === 'div' && Array.isArray(n.children) && n.children.some((c) => isText(c, '时长')))
    if (!row) return false
    const kinds = row.children.map((c) => {
      if (isText(c, '时长')) return 'label'
      if (isText(c, '秒')) return 'unit'
      if (c && c.type === 'input' && c.props && c.props.type === 'range' && c.props.max === 15) return 'slider'
      if (c && c.type === 'input' && c.props && c.props.type === 'number') return 'box'
      return '?'
    })
    return kinds.join(',') === 'label,slider,box,unit'
  })())
  if (durSlider) {
    durSlider.props.onChange({ target: { value: '7.5' } })
    check('拖动时长滑块 → 草稿 maxDuration=7.5', h.React.__store.states.some((s) => s && typeof s === 'object' && s.maxDuration === 7.5), JSON.stringify(h.React.__store.states.filter((s) => s && s.maxDuration !== undefined)))
    durSlider.props.onChange({ target: { value: '3.3000000000000003' } })
    check('滑块浮点步进取整到 1 位小数（3.3）', h.React.__store.states.some((s) => s && typeof s === 'object' && s.maxDuration === 3.3))
    durSlider.props.onChange({ target: { value: '0' } })
    check('滑块拉到最左 → 0（不限制）', h.React.__store.states.some((s) => s && typeof s === 'object' && s.maxDuration === 0))
  }
  if (numInputs[0]) {
    check('数值框 min=0、初始显示 "0"（不限制）', numInputs[0].props.min === 0 && numInputs[0].props.value === '0', String(numInputs[0].props.value))
    numInputs[0].props.onChange({ target: { value: '3' } })
    check('输入 3 → 草稿 maxDuration=3', h.React.__store.states.some((s) => s && typeof s === 'object' && s.maxDuration === 3))
    numInputs[0].props.onChange({ target: { value: '' } })
    check('清空输入 → 草稿 maxDuration=0（不限制）', h.React.__store.states.some((s) => s && typeof s === 'object' && s.maxDuration === 0))
  }
  const plus = nodes.filter((n) => n.type === 'button' && n.props.title === '在光标处插入信息')
  check('6 个状态行各有插入按钮', plus.length === 6, String(plus.length))
  if (plus.length) plus[0].props.onClick({})
  h.React.__store.idx = 0
  nodes = flatten(h.Card({ view: 'page' }))
  const audioBtn = nodes.find((n) => n.type === 'button' && n.props.title === '选择本地音频文件（作为该状态的提示音）')
  check('插入菜单含「音频」按钮', !!audioBtn)
  if (audioBtn) {
    check('未插 {audio} → 按钮可用', audioBtn.props.disabled === false)
    audioBtn.props.onClick({})
    check('点击弹出音频文件选择（accept=audio/*）', h.created.some((el) => el.tag === 'input' && el.accept === 'audio/*' && el.clicked))
    h.React.__store.idx = 0
    const after = flatten(h.Card({ view: 'page' }))
    const audioBtn2 = after.find((n) => n.type === 'button' && n.props.title === '选择本地音频文件（作为该状态的提示音）')
    check('已插 {audio} → 按钮置灰（唯一性约束）', !!audioBtn2 && audioBtn2.props.disabled === true)
  }
}

// ---------------------------------------------- 6a2. 页脚铃铛入口（自绘浮层）
group('6a2 页脚铃铛（sidebar.footer.action + 自绘浮层）')
{
  const h = buildHarness(JSON.parse(JSON.stringify(baseValue)), true)
  check('页脚铃铛已注册到 sidebar.footer.action', typeof h.Bell === 'function' && h.registered['sidebar.footer.action'] === h.Bell)
  check('设置面板 4 个槽位注册的仍是同一个卡片组件', h.registered['settings.plugins.tab'] === h.Card &&
    h.registered['settings.plugin.item'] === h.Card && h.registered['plugins.bundle.config'] === h.Card &&
    h.registered['plugins.row.config'] === h.Card)
  let nodes = flatten(h.Bell({ wide: true }))
  const btn = nodes.find((n) => n.type === 'button')
  check('铃铛是按钮且带无障碍名', !!btn && typeof btn.props['aria-label'] === 'string' && btn.props['aria-label'].length > 0, btn && String(btn.props['aria-label']))
  check('铃铛画的是铃铛（钟体 + 摆锤两条路径）', nodes.filter((n) => n.type === 'path').length === 2)
  check('未点开时 aria-expanded=false 且不渲染浮层', !!btn && btn.props['aria-expanded'] === false && !nodes.some((n) => n.props.role === 'dialog'))

  if (btn) btn.props.onClick({})
  h.React.__store.idx = 0
  nodes = flatten(h.Bell({ wide: true }))
  const dlg = nodes.find((n) => n.props.role === 'dialog')
  check('点铃铛 → 弹出 role=dialog / aria-modal 的自绘浮层', !!dlg && dlg.props['aria-modal'] === 'true')
  check('浮层带无障碍标题', !!(dlg && typeof dlg.props['aria-label'] === 'string' && dlg.props['aria-label'].length > 0))
  check('浮层里是完整的设置面板（渲染出音量滑块）', nodes.some((n) => n.props.type === 'range'))
  check('浮层有独立关闭按钮', nodes.some((n) => n.type === 'button' && n.props['aria-label'] === '关闭'))

  const opened = nodes.find((n) => n.type === 'button' && 'aria-expanded' in n.props)
  if (opened) opened.props.onClick({})
  h.React.__store.idx = 0
  nodes = flatten(h.Bell({ wide: true }))
  check('再点铃铛 → 浮层关闭', !nodes.some((n) => n.props.role === 'dialog'))
}
{
  // popover 模式：标题交给浮层，卡片本身不画折叠头、恒展开
  const h = buildHarness(JSON.parse(JSON.stringify(baseValue)), true)
  const nodes = flatten(h.Card({ popover: true }))
  check('popover 模式不渲染折叠头（避免两层标题）', !nodes.some((n) => n.type === 'button' && 'aria-expanded' in n.props))
  check('popover 模式恒展开（直接渲染出音量滑块）', nodes.some((n) => n.props.type === 'range'))
  // footArea 是 flex-wrap:wrap，官方 settingsArea 自带 order:3 —— 铃铛必须排在它之后
  // 才会落在「设置」右侧；order 缺失或过小都会被挤到用量面板上面那一行。
  check('铃铛用 flex order 排在官方「设置」区之后（落在其右侧）', /order: 4,/.test(clientSrc), '未找到 order: 4')
}
// ---------------------------------------------- 6a3. 「图片」折叠区 + 弹窗留白
group('6a3 「图片」折叠区与弹窗留白')
{
  const h = buildHarness(JSON.parse(JSON.stringify(baseValue)), true)
  let nodes = flatten(h.Card({ view: 'page' }))
  const head = nodes.find((n) => n.type === 'button' && n.props['aria-expanded'] === false)
  if (head) head.props.onClick({}) // 展开外层卡片
  h.React.__store.idx = 0
  nodes = flatten(h.Card({ view: 'page' }))
  const foldHead = (list, label) => list.find((n) => n.type === 'button' && Array.isArray(n.children)
    && n.children.some((c) => c && Array.isArray(c.children) && c.children.length === 1 && c.children[0] === label))
  const hasNote = (list) => list.some((n) => n.type === '#text' && n.text.indexOf('本地上传会自动处理') >= 0)
  check('「图片」折叠区默认收起（说明文案与两张上传卡片都不渲染）', !hasNote(nodes))
  const imgHead = foldHead(nodes, '图片')
  check('存在「图片」折叠区入口', !!imgHead)
  if (imgHead) imgHead.props.onClick({})
  h.React.__store.idx = 0
  nodes = flatten(h.Card({ view: 'page' }))
  check('展开「图片」后同时渲染说明文案', hasNote(nodes))
  check('展开「图片」后同时渲染通知图标 + 通知大图两张卡片',
    nodes.some((n) => n.type === 'button' && n.props.title === '选择本地图片（自动压缩为通知图标）') &&
    nodes.some((n) => n.type === 'button' && n.props.title === '选择本地图片（自动压缩为通知大图）'))
  check('「图片」折叠头用 DIVIDER 作上边线（同时收尾「音频」区，不新增样式）',
    /key: 'image-fold', style: \{ display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER \}/.test(clientSrc))
  check('媒体卡片与说明已收进折叠体（不再裸在面板顶层）',
    !/key: 'media-note', style: \{ fontSize: '12px', color: 'var\(--dsw-alias-label-tertiary, rgba\(127,127,127,0\.8\)\)', lineHeight: 1\.6, padding: '8px 0 0' \}/.test(clientSrc))
}
{
  // 弹窗：底部留白 + 吸顶头 + 尽量占满可用高度
  check('弹窗底部留白 24px（内容不贴下沿被切断）', /padding: '8px 12px 24px'/.test(clientSrc))
  check('弹窗头部吸顶（滚动时标题与关闭按钮不滚走）', /position: 'sticky', top: '0'/.test(clientSrc))
  check('弹窗高度用 74.8vh（实测首屏正好落在「标题/内容」分割线上）', /maxHeight: '74\.8vh'/.test(clientSrc))
}

// ---------------------------------------------- 6b. 音量设置真正生效（试听即按当前音量）
group('6b 音量设置生效（试听按当前音量）')
{
  const AUDIO_URI = 'data:audio/wav;base64,UklGRg=='
  /** 走一遍「展开卡片 →（「音频」区默认已展开）拖音量 → 点试听」，返回实际播放记录。 */
  const runPreview = (useWebAudio) => {
    const value = JSON.parse(JSON.stringify(baseValue))
    value.audios = { completed: AUDIO_URI } // 有提示音，「试听」才可用
    const h = buildHarness(value, useWebAudio)
    let nodes = flatten(h.Card({ view: 'page' }))
    const head = nodes.find((n) => n.type === 'button' && n.props['aria-expanded'] === false)
    if (head) head.props.onClick({})
    h.React.__store.idx = 0
    nodes = flatten(h.Card({ view: 'page' }))
    const range = nodes.find((n) => n.props.type === 'range' && n.props.max === 100)
    if (range) range.props.onChange({ target: { value: '35' } }) // 草稿 volume = 0.35
    h.React.__store.idx = 0
    nodes = flatten(h.Card({ view: 'page' }))
    const testBtn = nodes.find((n) => n.type === 'button' && n.props.title === '试听该提示音' && n.props.disabled === false)
    if (testBtn) testBtn.props.onClick({})
    return { h, testBtn }
  }
  const wa = runPreview(true)
  check('有提示音时「试听」可用', !!wa.testBtn)
  check('试听按当前音量播放（Web Audio 通道 0.35）', wa.h.previews.length === 1 && Math.abs(wa.h.previews[0].volume - 0.35) < 1e-9, JSON.stringify(wa.h.previews))
  const el = runPreview(false)
  check('试听按当前音量播放（Audio 元素回退通道 0.35）', el.h.previews.length === 1 && Math.abs(el.h.previews[0].volume - 0.35) < 1e-9, JSON.stringify(el.h.previews))
  check('试听播放的正是该状态已设置的提示音', el.h.previews[0] && el.h.previews[0].src === AUDIO_URI, JSON.stringify(el.h.previews))
}

{
  const value = { ...structuredClone(baseValue), globalAudio: '' }
  const h = buildHarness(value, false)
  const buttons = () => {
    h.React.__store.idx = 0
    return flatten(h.Card({})).filter(n => n.type === 'button')
  }
  const button = text => buttons().find(n => n.children[0] === text)
  const saveDraft = async () => {
    button('保存').props.onClick()
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  button('预设提示音').props.onClick()
  check('预设提示音仅改草稿，默认静音', !value.globalAudio && button('✓ 预设提示音')?.props['aria-pressed'])
  buttons().find(n => n.props.title === '试听该提示音').props.onClick()
  await saveDraft()
  check('全局预设保存的音频与试听一致', value.globalAudio.startsWith('data:audio/mpeg;base64,') && h.previews[0]?.src === value.globalAudio)
  const sound = value.globalAudio
  button('清除').props.onClick()
  await saveDraft()
  check('清除预设可恢复静音', value.globalAudio === '')
  h.React.__store.idx = 0
  const completedRow = flatten(h.Card({})).find(n => n.props.key === 'tpl-completed')
  flatten(completedRow).find(n => n.props.title === '在光标处插入信息').props.onClick()
  button('＋ 预设提示音').props.onClick()
  check('同一状态不可重复插入预设音频', button('＋ 预设提示音')?.props.disabled)
  await saveDraft()
  check('完成状态单独保存预设和音频标签', value.templates.completed === '{audio}' && value.audios.completed === sound && !value.globalAudio)
}

// ---------------------------------- 6c. 只写变化字段（优化 A）
group('6c 保存只写变化字段')
{
  const AUDIO_URI = 'data:audio/wav;base64,UklGRg=='
  const byText = (list, type, text) => list.find((n) => n.type === type && Array.isArray(n.children) && n.children[0] === text)
  const saveOf = (h) => {
    h.React.__store.idx = 0
    const nodes = flatten(h.Card({ view: 'page' }))
    const head = nodes.find((n) => n.type === 'button' && n.props['aria-expanded'] === false)
    if (head) head.props.onClick({})
    h.React.__store.idx = 0
    return byText(flatten(h.Card({ view: 'page' })), 'button', '保存')
  }
  const value = JSON.parse(JSON.stringify(baseValue))
  value.templates = { completed: '{audio}x', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' }
  value.audios = { completed: AUDIO_URI, error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' }
  value.volume = 0.6
  value.maxDuration = 0
  const h = buildHarness(value, true)
  const settle = () => new Promise((r) => setTimeout(r, 5))
  const render = () => { h.React.__store.idx = 0; return flatten(h.Card({ view: 'page' })) }
  let nodes = render()
  const cardHead = nodes.find((n) => n.type === 'button' && n.props['aria-expanded'] === false)
  if (cardHead) cardHead.props.onClick({}) // 展开卡片（「音频」区默认已展开）
  nodes = render()
  const range = nodes.find((n) => n.props.type === 'range' && n.props.max === 100)
  const numInput = nodes.find((n) => n.props.type === 'number')
  check('6c：保存按钮存在', !!byText(nodes, 'button', '保存'))

  // 只改音量 → 只写 volume（一次保存 = 一次全量落盘 + 整段设置回传，能少写就少写）
  if (range) range.props.onChange({ target: { value: '35' } })
  nodes = render()
  byText(nodes, 'button', '保存')?.props.onClick({})
  await settle()
  check('只改音量 → 只写 volume（不再 18 个字段全写）', h.writes.join(',') === 'volume', h.writes.join(','))

  // 只改最长播放时长 → 只写 maxDuration
  if (numInput) numInput.props.onChange({ target: { value: '15' } })
  nodes = render()
  byText(nodes, 'button', '保存')?.props.onClick({})
  await settle()
  check('只改最长播放时长 → 只写 maxDuration', h.writes.slice(1).join(',') === 'maxDuration', h.writes.join(','))

  // 没有任何变化 → 一个字段都不写
  nodes = render()
  byText(nodes, 'button', '保存')?.props.onClick({})
  await settle()
  check('无变化再点保存 → 不写任何字段', h.writes.length === 2, h.writes.join(','))
}
// ------------------------------------------------------------ 7. 播放链路
group('7 完成推送：提示音播放链路')
function loadClient(timers = globalThis, platform = {}) {
  const plays = []
  const stops = []
  const ramps = [] // 增益自动化：{ type: 'set'|'ramp', value, at }
  let decodeCalls = 0
  const decodedLens = [] // 每次 decodeAudioData 的输入字节数（用于断言"播的是哪个音频"）
  let lastGain = null
  class FakeParam {
    constructor(v) { this.value = v }
    setValueAtTime(v, t) { ramps.push({ type: 'set', value: v, at: t }); return this }
    linearRampToValueAtTime(v, t) { ramps.push({ type: 'ramp', value: v, at: t }); return this }
    cancelScheduledValues() { return this }
  }
  class FakeCtx {
    constructor() { this.state = 'running'; this.destination = {}; this.currentTime = 0 }
    resume() { this.state = 'running'; return Promise.resolve() }
    createGain() { lastGain = { gain: new FakeParam(1), connect() { return this } }; return lastGain }
    createBufferSource() {
      const g = lastGain
      return {
        buffer: null, connect() { return this },
        start() { plays.push({ volume: g ? g.gain.value : null }) },
        stop(when) { stops.push(when === undefined ? null : when) },
      }
    }
    decodeAudioData(buf, ok, err) {
      decodeCalls++
      decodedLens.push(buf ? buf.byteLength : -1) // 记录解码输入长度 → 可区分「播放的是哪个音频」
      const decoded = { duration: 1 }
      try { ok && ok(decoded) } catch (e) { err && err(e) }
      return Promise.resolve(decoded)
    }
  }
  class FakeAudio { constructor(src) { this.src = src; this.volume = 1 } play() { return Promise.resolve() } pause() {} }
  const toasts = []
  const toastEls = []
  const rootEl = { children: [], setAttribute() {}, appendChild(el) { toasts.push('toast'); el.parent = rootEl; rootEl.children.push(el); toastEls.push(el) }, remove() {}, style: {} }
  Object.defineProperty(rootEl, 'firstChild', { get: () => rootEl.children[0] || null })
  const makeEl = () => ({
    style: {}, children: [], parent: null, setAttribute() {},
    appendChild(child) { child.parent = this; this.children.push(child); return child },
    remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null } },
    addEventListener() {}, textContent: '', firstChild: null,
  })
  const doc = {
    querySelector: () => rootEl,
    createElement: makeEl,
    body: { appendChild() {} }, head: { appendChild() {} }, documentElement: { appendChild() {} },
  }
  const factoryStart = clientSrc.indexOf('factory: (require) => {') + 'factory: (require) => {'.length
  const factoryBody = clientSrc.slice(factoryStart, clientSrc.lastIndexOf('\n    return module.exports'))
  const loader = new Function('window', 'require', 'console', 'document', 'requestAnimationFrame', 'Audio', 'Notification', 'setTimeout', 'clearTimeout', `
    var module = { exports: {} };
    var exports = module.exports;
    ${factoryBody}
    return module.exports;
  `)
  const win = { AudioContext: FakeCtx, Audio: undefined, webkitAudioContext: undefined, addEventListener() {}, localStorage: { getItem: () => null, setItem() {} }, crypto: globalThis.crypto, setTimeout, clearTimeout }
  const mod = loader(
    win,
    (id) => { throw new Error('no module: ' + id) },
    { log() {}, warn() {}, error() {} },
    doc, (fn) => fn(),
    platform.Audio || FakeAudio,
    platform.Notification,
    timers.setTimeout, timers.clearTimeout,
  )
  return { mod, plays, stops, ramps, toasts, toastEls, win, decode: () => decodeCalls, decodedLens: () => decodedLens.slice() }
}
const AUDIO = 'data:audio/wav;base64,UklGRg==' // 解码后 4 字节
const GLOBAL_AUDIO = 'data:audio/wav;base64,UklGRgAA' // 解码后 5 字节（与 AUDIO 区分，用于断言播放源）
function completionPV(seq, extra) {
  return Object.assign({
    seq, turn: 1, kind: 'completed', startedAt: 0, endedAt: 12000,
    usage: { inputTokens: 10, outputTokens: 20 }, error: '', title: 'Demo', subagent: false,
  }, extra || {})
}
function runCompletion({ audio, template, volume, maxDuration, pushMode, globalAudio }) {
  const h = loadClient()
  const pv = completionPV(-1)
  const session = {
    id: 'sess-1', displayTitle: 'Demo', running: false, cwd: 'F:\\tmp', origin: 'user',
    projectionValues: { 'session-complete-notify': pv },
  }
  const snapshot = { byId: { 'sess-1': session } }
  let listener = null
  const value = Object.assign({
    language: 'zh', templates: { completed: template }, titleTemplate: '', titleTemplates: {},
    pushModeBlur: pushMode, pushModeFocus: pushMode, skipSubagents: true,
    images: {}, icons: {}, imagePreviews: {}, iconPreviews: {}, audios: { completed: audio }, volume,
    ...(globalAudio === undefined ? {} : { globalAudio }),
  }, maxDuration === undefined ? {} : { maxDuration })
  h.mod.apply({
    sessions: { list: { getSnapshot: () => snapshot, subscribe: (fn) => { listener = fn; return () => {} }, binding: () => null } },
    settingsScope: { bind: () => ({ getSnapshot: () => ({ status: 'ready', value }), subscribe: () => () => {}, get: () => value, set: () => Promise.resolve() }) },
    slots: { inject() {}, register() {} }, get: (k) => (k === "webUiSettings" || k === "settingsScope" ? { bind: () => ({ getSnapshot: () => ({ status: "ready", value }), subscribe: () => () => {}, get: () => value, set: () => Promise.resolve() }) } : undefined), on: () => () => {}, effect: (fn) => { void fn },
  })
  listener() // 基线
  session.running = true; listener()
  Object.assign(pv, completionPV(10)) // turn/end 投影发布（seq 变化）→ 触发新链路
  session.running = false; listener()
  return h
}
const TAG_NO = { image: false, icon: false, audio: false }
const TAG_YES = { image: false, icon: false, audio: true }
{
  let h = runCompletion({ audio: AUDIO, template: '会话「{title}」已完成', volume: 0.6, pushMode: 'toast', tags: TAG_NO })
  check('未插 {audio} 且没设全局提示音 → 不播放', h.plays.length === 0, JSON.stringify(h.plays))
  check('未插 {audio} → 仍推送页内提示', h.toasts.length >= 1, String(h.toasts.length))

  h = runCompletion({ audio: AUDIO, template: '会话「{title}」已完成{audio}', volume: 0.6, pushMode: 'toast', tags: TAG_YES })
  check('插了 {audio} + 有音频 → 播放一次', h.plays.length === 1, JSON.stringify(h.plays))
  check('音量 0.6 经 GainNode 生效', h.plays[0] && Math.abs(h.plays[0].volume - 0.6) < 1e-9, JSON.stringify(h.plays))

  check('老宿主（无 tags）→ 保守播放', runCompletion({ audio: AUDIO, template: '{audio}x', volume: 0.6, pushMode: 'toast' }).plays.length === 1)

  check('音量 0 → 静音（不播放）', runCompletion({ audio: AUDIO, template: '{audio}x', volume: 0, pushMode: 'toast', tags: TAG_YES }).plays.length === 0)
  check('音量 1 → 满音量播放', runCompletion({ audio: AUDIO, template: '{audio}x', volume: 1, pushMode: 'toast', tags: TAG_YES }).plays[0].volume === 1)
  check('插了标签但没选音频、也没全局提示音 → 不播放', runCompletion({ audio: '', template: '{audio}x', volume: 0.8, pushMode: 'toast', tags: TAG_YES }).plays.length === 0)

  // ---- 全局提示音兜底（优先级低于「内容里为该状态指定的音频」）----
  // 播放的是哪个音频：按 decodeAudioData 收到的字节数区分（两个 URI 解码长度不同）
  const bytes = (uri) => Buffer.from(uri.split(',')[1], 'base64').length
  h = runCompletion({ audio: '', template: '会话「{title}」已完成', volume: 0.6, pushMode: 'toast', tags: TAG_NO, globalAudio: GLOBAL_AUDIO })
  check('未插 {audio} + 设了全局提示音 → 播放全局提示音', h.plays.length === 1 && h.decodedLens()[0] === bytes(GLOBAL_AUDIO),
    JSON.stringify(h.plays) + ' lens=' + JSON.stringify(h.decodedLens()) + ' want=' + bytes(GLOBAL_AUDIO))
  check('全局提示音同样受音量控制', h.plays[0] && Math.abs(h.plays[0].volume - 0.6) < 1e-9, JSON.stringify(h.plays))

  h = runCompletion({ audio: '', template: '{audio}x', volume: 0.6, pushMode: 'toast', tags: TAG_YES, globalAudio: GLOBAL_AUDIO })
  check('插了 {audio} 但该状态没选音频 → 回落全局提示音', h.plays.length === 1 && h.decodedLens()[0] === bytes(GLOBAL_AUDIO),
    'lens=' + JSON.stringify(h.decodedLens()))

  h = runCompletion({ audio: AUDIO, template: '{audio}x', volume: 0.6, pushMode: 'toast', tags: TAG_YES, globalAudio: GLOBAL_AUDIO })
  check('内容里指定的音频优先于全局提示音', h.plays.length === 1 && h.decodedLens()[0] === bytes(AUDIO),
    'lens=' + JSON.stringify(h.decodedLens()) + ' want=' + bytes(AUDIO))

  check('音量 0 时全局提示音一并静音', runCompletion({ audio: '', template: 'x', volume: 0, pushMode: 'toast', tags: TAG_NO, globalAudio: GLOBAL_AUDIO }).plays.length === 0)
  check('该时机「不通知」→ 全局提示音一并静默', (() => {
    const r = runCompletion({ audio: '', template: 'x', volume: 0.6, pushMode: 'off', tags: TAG_NO, globalAudio: GLOBAL_AUDIO })
    return r.plays.length === 0 && r.toasts.length === 0
  })())

  h = runCompletion({ audio: AUDIO, template: '{audio}x', volume: 0.6, pushMode: 'off', tags: TAG_YES })
  check('该时机「不通知」→ 提示音一并静默', h.plays.length === 0 && h.toasts.length === 0)

  // 解码缓存：连续两次完成只解码一次
  const h2 = loadClient()
  const pv = completionPV(-1, { title: 'D', startedAt: 0, endedAt: 12000 })
  const session = { id: 's1', displayTitle: 'D', running: false, cwd: 'F:\\tmp', origin: 'user', projectionValues: { 'session-complete-notify': pv } }
  const snapshot = { byId: { s1: session } }
  let listener = null
  const value = {
    language: 'zh', templates: { completed: '{audio}x' }, titleTemplate: '', titleTemplates: {},
    pushModeBlur: 'toast', pushModeFocus: 'toast', skipSubagents: true,
    images: {}, icons: {}, imagePreviews: {}, iconPreviews: {}, audios: { completed: AUDIO }, volume: 0.5,
  }
  h2.mod.apply({
    sessions: { list: { getSnapshot: () => snapshot, subscribe: (fn) => { listener = fn; return () => {} }, binding: () => null } },
    settingsScope: { bind: () => ({ getSnapshot: () => ({ status: 'ready', value }), subscribe: () => () => {}, get: () => value, set: () => Promise.resolve() }) },
    slots: { inject() {}, register() {} }, get: (k) => (k === "webUiSettings" || k === "settingsScope" ? { bind: () => ({ getSnapshot: () => ({ status: "ready", value }), subscribe: () => () => {}, get: () => value, set: () => Promise.resolve() }) } : undefined), on: () => () => {}, effect: (fn) => { void fn },
  })
  listener()
  for (let i = 0; i < 2; i++) {
    session.running = true; listener()
    Object.assign(pv, completionPV(20 + i, { title: 'D' }))
    session.running = false; listener()
  }
  check('两次完成共播放两次', h2.plays.length === 2, JSON.stringify(h2.plays))
  check('只解码一次（命中缓存）', h2.decode() === 1, String(h2.decode()))
}

// ------------------------------------------- 7c. seq 投影驱动（无上下文注入）
group('7c 完成通知新链路：seq 投影触发 / 客户端渲染 / 去重与兼容')
function mountProjectedClient(settings, opts = {}) {
  const h = loadClient(opts.timers, opts)
  const pv = Object.assign(completionPV(-1), opts.initialPV || {})
  const session = {
    id: 'sess-1', displayTitle: 'Demo', title: 'Demo', running: true, cwd: 'F:\\tmp',
    origin: opts.origin || 'user', projectionValues: { 'session-complete-notify': pv },
  }
  const snapshot = {
    byId: { 'sess-1': session },
    projectionsBySession: opts.fullProjections
      ? { 'sess-1': { values: opts.fullProjections, state: 'ready', error: null } }
      : {},
  }
  let listener = null
  const value = Object.assign({
    language: 'zh', templates: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
    titleTemplate: '', titleTemplates: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
    pushModeBlur: opts.pushMode || 'toast', pushModeFocus: opts.pushMode || 'toast',
    skipSubagents: opts.skipSubagents === undefined ? true : opts.skipSubagents,
    images: {}, icons: {}, imagePreviews: {}, iconPreviews: {}, audios: {}, globalAudio: '', volume: 0.6, maxDuration: 0,
  }, settings || {})
  const scope = { getSnapshot: () => ({ status: 'ready', value }), subscribe: () => () => {}, get: () => value, set: () => Promise.resolve() }
  h.mod.apply({
    sessions: { list: { getSnapshot: () => snapshot, subscribe: (fn) => { listener = fn; return () => {} }, binding: () => null } },
    settingsScope: { bind: () => scope }, slots: { inject() {}, register() {} },
    get: (k) => (k === 'webUiSettings' || k === 'settingsScope' ? { bind: () => scope } : undefined),
    on: () => () => {}, effect: (fn) => { void fn },
  })
  listener() // 首次仅建立基线
  return { h, pv, session, snapshot, value, fire: () => listener(), lastToast: () => h.toastEls.length ? { title: h.toastEls[h.toastEls.length - 1].children[0].textContent, body: h.toastEls[h.toastEls.length - 1].children[1].textContent } : null }
}
{
  for (const [label, sound, volume, backend, silent] of [
    ['未设置时保留系统音', '', 0.6, 'web', false],
    ['Web Audio 播放时静音横幅', AUDIO, 0.6, 'web', true],
    ['音量为零时保持静音', AUDIO, 0, 'web', true],
    ['音频元素成功播放时静音横幅', AUDIO, 0.6, 'element', true],
    ['播放被拒时恢复系统音', AUDIO, 0.6, 'reject', false],
    ['播放超时恢复系统音且迟到回调不重发', AUDIO, 0.6, 'timeout', false],
  ]) {
    const shown = []
    let timeout, resolvePlay
    const client = mountProjectedClient({ globalAudio: sound, volume }, {
      pushMode: 'system',
      Notification: class {
        static permission = 'granted'
        constructor(title, options) { shown.push(options) }
      },
      Audio: class {
        pause() {}
        play() {
          if (backend === 'reject') return Promise.reject(new Error('blocked'))
          if (backend === 'timeout') return new Promise(resolve => { resolvePlay = resolve })
          return Promise.resolve()
        }
      },
      timers: { setTimeout(fn, ms) { if (ms === 1200) timeout = fn }, clearTimeout() {} },
    })
    if (backend !== 'web') client.h.win.AudioContext = undefined
    Object.assign(client.pv, completionPV(22))
    client.fire()
    if (backend === 'timeout') { timeout(); resolvePlay() }
    await Promise.resolve()
    check(label, shown.length === 1 && shown[0].silent === silent && !client.h.toasts.length)
    if (volume === 0) check('音量 0 = 静音短路', client.h.plays.length === 0 && client.h.decode() === 0)
  }
}
{
  const retries = new Set()
  const client = mountProjectedClient({}, { timers: {
    setTimeout(fn, ms) { if (ms === 400) retries.add(fn); return fn },
    clearTimeout(fn) { retries.delete(fn) },
  } })
  const addSession = id => (client.snapshot.byId[id] = { id, running: true, projectionValues: {} })
  const a = addSession('a'), b = addSession('b'), d = addSession('d')
  const key = 'session-complete-notify'
  client.fire()
  a.running = b.running = d.running = false
  a.projectionValues[key] = completionPV(51)
  client.fire()
  check('首次完成投影与结束边沿同时到达时提醒', client.h.toasts.length === 1)
  for (const seq of [49, -1, 51]) {
    a.projectionValues[key] = completionPV(seq)
    client.fire()
  }
  check('快照回退再恢复不重放旧完成', client.h.toasts.length === 1)
  b.projectionValues[key] = completionPV(52)
  client.fire()
  check('轮询期间迟到的首次完成投影仍提醒', client.h.toasts.length === 2)
  check('只取消已收到投影的会话轮询', retries.size === 1)
  d.projectionValues[key] = { text: 'legacy' }
  for (const retry of [...retries]) retry()
  check('其他会话旧版正文仍能送达', client.h.toasts.length === 3 && client.lastToast()?.body === 'legacy')
}
{
  // 默认中文文案：完全由客户端按当前设置渲染；seq 变化即推送，且 running 边沿不重复弹。
  let c = mountProjectedClient({})
  check('基线（seq=-1）不弹历史提醒', c.h.toasts.length === 0)
  Object.assign(c.pv, completionPV(51, { startedAt: 1000, endedAt: 13000, usage: { inputTokens: 1240, outputTokens: 3560 }, title: 'Demo' }))
  c.fire()
  check('seq 变化触发一次页内提醒（不等 running 边沿）', c.h.toasts.length === 1, String(c.h.toasts.length))
  check('默认标题 = 任务已完成', c.lastToast()?.title === '任务已完成', JSON.stringify(c.lastToast()))
  check('默认中文正文含会话标题（客户端渲染）', c.lastToast()?.body === '会话「Demo」已完成，请点击查看。', c.lastToast()?.body)
  c.fire()
  check('同一 seq 重复快照不重复推送', c.h.toasts.length === 1)
  c.session.running = false; c.fire()
  c.session.running = true; c.fire()
  check('新投影路径下 running true→false 不再走旧链路重复弹', c.h.toasts.length === 1)
  Object.assign(c.pv, completionPV(52, { startedAt: 1000, endedAt: 13000, usage: { inputTokens: 1240, outputTokens: 3560 }, title: 'Demo' }))
  c.fire()
  check('第二轮完成即便文案相同也因新 seq 再次提醒', c.h.toasts.length === 2)

  // 页面加载时已带历史完成（seq>0）：首次仅建基线、不补弹。
  c = mountProjectedClient({}, { initialPV: completionPV(40, { title: 'Old' }) })
  check('首次观测到已存在的历史完成 seq：只建基线不补弹', c.h.toasts.length === 0)
  Object.assign(c.pv, completionPV(41, { title: 'New' })); c.fire()
  check('历史基线之后的新 seq 正常提醒', c.h.toasts.length === 1)

  // 官方投影口径 + 自定义标题/正文 + {audio} 媒体开关。
  const official = {
    title: 'Demo',
    tokenUsage: { uncachedInputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0, outputTokens: 50 },
    sessionStats: { decodeTokens: 2000, decodeMs: 10000 },
  }
  const custom = {
    language: 'en',
    titleTemplates: { completed: '{title}: {duration} / {cache} / {tps}' },
    templates: { completed: '{title}|{duration}|{usage}|{error}|{cache}|{tps}|{audio}' },
    audios: { completed: AUDIO },
  }
  c = mountProjectedClient(custom, { fullProjections: official })
  Object.assign(c.pv, completionPV(71, { startedAt: 1000, endedAt: 13000, usage: { inputTokens: 1000, outputTokens: 2000 }, title: 'Demo' }))
  c.fire()
  check('自定义标题替换会话标题/用时/官方缓存率/官方 tok/s',
    c.lastToast()?.title === 'Demo: 12s / 90% / 200 tok/s', JSON.stringify(c.lastToast()))
  check('自定义正文替换全部占位符并剥除 {audio} 开关',
    c.lastToast()?.body === 'Demo|12s|1,000 in / 2,000 out|none|90%|200 tok/s|', c.lastToast()?.body)
  check('模板含 {audio} → 自定义提示音播放一次', c.h.plays.length === 1, JSON.stringify(c.h.plays))

  // 官方投影缺席：从单轮用量/用时回退计算缓存率与 tok/s，不崩。
  c = mountProjectedClient(custom)
  Object.assign(c.pv, completionPV(72, { startedAt: 1000, endedAt: 13000, usage: { inputTokens: 1000, outputTokens: 2000 }, title: 'Demo' }))
  c.fire()
  check('无官方投影时回退单轮用量估算', c.h.toasts.length === 1 && c.lastToast()?.body === 'Demo|12s|1,000 in / 2,000 out|none|0%|167 tok/s|', c.lastToast()?.body)

  // error 错误摘要 + 中文模板。
  c = mountProjectedClient({ templates: { error: '失败：{error}' } })
  Object.assign(c.pv, completionPV(73, { kind: 'error', startedAt: 1000, endedAt: 3000, usage: null, error: 'connection timeout', title: 'Demo' }))
  c.fire()
  check('error 原因使用 error 模板并带错误摘要', c.lastToast()?.body === '失败：connection timeout' && c.lastToast()?.title === '任务出错', JSON.stringify(c.lastToast()))

  // 多语言/多原因渲染与宿主 core 同口径（共用文案表与模板算法）。
  for (const lang of ['zh', 'zh-tw', 'en', 'ja', 'ko']) {
    c = mountProjectedClient({ language: lang }, { fullProjections: official })
    let ok = true
    let detail = ''
    let seq = 100
    for (const kind of ['completed', 'aborted', 'blocked', 'error', 'max-tokens']) {
      const error = kind === 'error' ? 'connection timeout' : ''
      const usage = { inputTokens: 1000, outputTokens: 2000 }
      Object.assign(c.pv, completionPV(seq++, { kind, startedAt: 1000, endedAt: 13000, usage, error, title: 'Demo' }))
      c.fire()
      const info = { startedAt: 1000, endedAt: 13000, usage, includeDuration: true, includeUsage: true, cacheValue: core.officialCacheRate(official.tokenUsage), tpsValue: core.officialTps(official.sessionStats), titleValue: 'Demo' }
      const expectedBody = core.buildNotice(kind, { error: { message: error } }, info, { language: lang, templates: c.value.templates })
      const expectedTitle = core.renderTitle(kind, { language: lang, titleTemplate: '', titleTemplates: c.value.titleTemplates, duration: expectedBody.duration, usage: expectedBody.usage, error: expectedBody.error, cache: expectedBody.cache, tps: expectedBody.tps }, 'Demo')
      const got = c.lastToast()
      if (!got || got.title !== expectedTitle || got.body !== expectedBody.text) { ok = false; detail = `${kind}: got=${JSON.stringify(got)} want=${JSON.stringify({ title: expectedTitle, body: expectedBody.text })}`; break }
    }
    check(`${lang}：5 种完成原因的标题/正文与 core 渲染完全一致`, ok, detail)
  }

  // 子代理跳过（默认开；可在设置关闭）；投影仍推进 seq，关闭后下一轮可弹。
  c = mountProjectedClient({}, { initialPV: completionPV(-1, { subagent: true }) })
  Object.assign(c.pv, completionPV(200, { subagent: true, title: 'Child' })); c.fire()
  check('子代理完成默认跳过（即使有新 seq）', c.h.toasts.length === 0)
  c = mountProjectedClient({ skipSubagents: false }, { initialPV: completionPV(-1, { subagent: true }) })
  Object.assign(c.pv, completionPV(201, { subagent: true, title: 'Child' })); c.fire()
  check('skipSubagents=false 时子代理照常提醒', c.h.toasts.length === 1)

  // 不通知时机：不弹也不播；该 seq 已消费，不因之后切换通道而补弹旧完成。
  c = mountProjectedClient({}, { pushMode: 'off' })
  Object.assign(c.pv, completionPV(300, { title: 'Muted' })); c.fire()
  check('pushMode=off：无 toast、无提示音', c.h.toasts.length === 0 && c.h.plays.length === 0)
  c.value.pushModeBlur = 'toast'; c.value.pushModeFocus = 'toast'; c.fire()
  check('off 期间完成不被记为待补发（同 seq 切回双通道后不回放）', c.h.toasts.length === 0)
  Object.assign(c.pv, completionPV(301, { title: 'Next' })); c.fire()
  check('切回提醒通道后的新完成正常触发', c.h.toasts.length === 1)

  // debugHook.renderCompletion 可用（供运行期排障/探针）。
  const dbg = c.h.win.__dsch_notify_debug
  check('调试钩子暴露 renderCompletion / completionDebug', !!dbg && typeof dbg.renderCompletion === 'function' && typeof dbg.completionDebug === 'function')
  if (dbg) {
    const rendered = JSON.parse(dbg.renderCompletion(completionPV(9, { title: 'Demo' }), { displayTitle: 'Demo' }, official))
    check('debug renderCompletion 返回结构化标题/正文/媒体标签', rendered.title === '任务已完成' && rendered.text.includes('Demo') && rendered.tags && rendered.tags.audio === false)
  }
}

// ------------------------------------------- 7b. 试听开关 + 最长播放时长淡出
group('7b 试听（播放/暂停图标）与最长播放时长淡出')
{
  // 探针：通过调试钩子直接驱动播放器（等价于点胶囊按钮 / 音量行「试听」）
  const probe = (h, action, src, vol, max) => h.win.__dsch_notify_debug.alertAudio(action, src, vol, max)
  /** 挂载最小宿主：只为装上调试钩子（含提示音探针），不涉及任何会话。 */
  const mountProbe = (h) => {
    const value = {
      language: 'zh', templates: {}, titleTemplate: '', titleTemplates: {},
      pushModeBlur: 'off', pushModeFocus: 'off', skipSubagents: true,
      images: {}, icons: {}, imagePreviews: {}, iconPreviews: {}, audios: {}, volume: 0.6, maxDuration: 0,
    }
    h.mod.apply({
      sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {}, binding: () => null } },
      settingsScope: { bind: () => ({ getSnapshot: () => ({ status: 'ready', value }), subscribe: () => () => {}, get: () => value, set: () => Promise.resolve() }) },
      slots: { inject() {}, register() {} }, get: (k) => (k === "webUiSettings" || k === "settingsScope" ? { bind: () => ({ getSnapshot: () => ({ status: "ready", value }), subscribe: () => () => {}, get: () => value, set: () => Promise.resolve() }) } : undefined), on: () => () => {}, effect: (fn) => { void fn },
    })
    return h
  }
  const base = mountProbe(loadClient())

  // —— 试听：未播放 → 播放 → 再点即停（播放/暂停图标的判据就是「当前播放音源」）
  check('初始无播放', probe(base, 'state') === '')
  check('点试听后返回该音源（图标应变为暂停）', probe(base, 'toggle', AUDIO, 1) === AUDIO)
  check('已播放一次', base.plays.length === 1, JSON.stringify(base.plays))
  check('再点一次 → 立即停止，返回空（图标回到播放）', probe(base, 'toggle', AUDIO, 1) === '')
  check('停止落到音源上（stop(0) 立即停）', base.stops.length === 1 && base.stops[0] === 0, JSON.stringify(base.stops))
  check('停止后可再次播放', probe(base, 'toggle', AUDIO, 1) === AUDIO && base.plays.length === 2)
  check('显式 stop 生效', probe(base, 'stop') === '')
  check('未设最长时长 → 不排淡出', base.ramps.length === 0 && base.stops.filter((s) => s !== 0).length === 0, JSON.stringify({ ramps: base.ramps, stops: base.stops }))

  // —— 最长播放时长：音频（假解码时长 1 秒）比上限长 → 排 0.5 秒淡出
  const fade = mountProbe(loadClient())
  check('max=0.5 播放（音频 1 秒 > 0.5 秒）', probe(fade, 'play', AUDIO, 0.6, 0.5) === AUDIO)
  check('到点增益线性降到 0（0.5 秒淡出）', fade.ramps.some((r) => r.type === 'ramp' && r.value === 0 && Math.abs(r.at - 1) < 1e-9), JSON.stringify(fade.ramps))
  check('淡出起点 = 最长时长（0.5s，先保持原音量）', fade.ramps.some((r) => r.type === 'set' && Math.abs(r.value - 0.6) < 1e-9 && Math.abs(r.at - 0.5) < 1e-9), JSON.stringify(fade.ramps))
  check('音源在淡出结束时停止（0.5 + 0.5 = 1s）', fade.stops.length === 1 && Math.abs(fade.stops[0] - 1) < 1e-9, JSON.stringify(fade.stops))

  // —— 0 = 不限制：不排任何淡出
  const unlimited = mountProbe(loadClient())
  probe(unlimited, 'play', AUDIO, 0.6, 0)
  check('maxDuration=0 → 不排淡出（不限制）', unlimited.ramps.length === 0 && unlimited.stops.length === 0, JSON.stringify({ ramps: unlimited.ramps, stops: unlimited.stops }))

  // —— 音频本身比上限短 → 自然播完即可，不必排淡出
  const short = mountProbe(loadClient())
  probe(short, 'play', AUDIO, 0.6, 5)
  check('音频短于上限 → 不排淡出', short.ramps.length === 0 && short.stops.length === 0, JSON.stringify({ ramps: short.ramps, stops: short.stops }))

  // —— 通知推送套用同一设置（与试听同口径）
  const notifiedOn = runCompletion({ audio: AUDIO, template: '{audio}x', volume: 0.6, maxDuration: 0.5, pushMode: 'toast', tags: TAG_YES })
  check('通知提示音套用最长时长淡出', notifiedOn.ramps.some((r) => r.type === 'ramp' && r.value === 0) && notifiedOn.plays.length === 1, JSON.stringify(notifiedOn.ramps))
  const notifiedOff = runCompletion({ audio: AUDIO, template: '{audio}x', volume: 0.6, maxDuration: 0, pushMode: 'toast', tags: TAG_YES })
  check('通知提示音 maxDuration=0 → 不淡出（不限制）', notifiedOff.ramps.length === 0 && notifiedOff.plays.length === 1, JSON.stringify(notifiedOff.ramps))
}

// ------------------------------------------------------------- 8. README
group('8 README × 5 一致性 + 版本一致性')
{
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const files = ['README.md', 'README.en.md', 'README.zh-TW.md', 'README.ja.md', 'README.ko.md']
  for (const f of files) {
    const s = readFileSync(join(root, f), 'utf8')
    const rows = s.split(/\r?\n/)
    const audioRows = rows.filter((r) => r.startsWith('|') && r.includes('`{audio}`') && !r.includes('`{image}`'))
    // 更新日志首行（第一条版本行）必须是 package.json 的当前版本：发版时版本号与日志不允许脱节
    const firstVersionRow = rows.find((r) => /^\| \*\*\d+\.\d+\.\d+\*\* \|/.test(r))
    const mismatched = []
    let block = []
    const flush = () => {
      if (block.length >= 2 && new Set(block.map((b) => (b.line.match(/\|/g) || []).length)).size > 1) mismatched.push(block[0].no)
      block = []
    }
    rows.forEach((line, idx) => { if (line.startsWith('|')) block.push({ no: idx + 1, line }); else flush() })
    flush()
    check(`${f}：{audio} 行 / 表格列数`, audioRows.length === 1 && mismatched.length === 0, `audio=${audioRows.length} tableMismatch=${mismatched.length}`)
    check(`${f}：更新日志首行 = package.json 版本 ${pkg.version}`, !!firstVersionRow && firstVersionRow.includes(`**${pkg.version}**`), firstVersionRow ? firstVersionRow.slice(0, 48) : 'no version row')
    check(`${f}：提及 audios / volume 设置键`, s.includes('audios') && s.includes('volume'))
    check(`${f}：提及 maxDuration 设置键`, s.includes('maxDuration'))
    // 兼容性说明必须两种语言都写到：0.1.x 走 settingsScope、0.2.0 走 configForms
    check(`${f}：写明两代宿主的设置契约（settingsScope / configForms）`,
      s.includes('settingsScope') && s.includes('configForms'))
  }
  check('package.json 语法与 main 指向 lib/index.js', pkg.main === './lib/index.js')
}
void clientSrc.length + hostSrc.length + coreSrc.length

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
