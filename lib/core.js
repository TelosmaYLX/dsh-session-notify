/**
 * dsh-session-complete-notify —— 纯逻辑层（零外部依赖，可独立测试）。
 *
 * 职责：
 *  - 轮次计时/用量跟踪（turn/start 起表，assistant/message 累计 token）
 *  - 会话完成系统消息的文案构建（summary 一行 + content 全文）
 */

/** 语言代码（设置面板可选值）。 */
export const LANGUAGES = ['zh', 'zh-tw', 'en', 'ja', 'ko']

/**
 * 各语言文案表：reason 标签 + 通用标签 + 分隔符/用时/消耗措辞。
 * 键为 LANGUAGES 中的代码；缺省回落 zh。
 */
const LABELS = {
  zh: { completed: '会话已完成', aborted: '会话已中止', blocked: '会话被阻塞', error: '会话出错', 'max-tokens': '会话达到上限', interrupted: '会话已中断', generic: '会话已结束', sep: '：', dur: '用时', use: '消耗' },
  'zh-tw': { completed: '會話已完成', aborted: '會話已中止', blocked: '會話被阻塞', error: '會話出錯', 'max-tokens': '會話達到上限', interrupted: '會話已中斷', generic: '會話已結束', sep: '：', dur: '用時', use: '消耗' },
  en: { completed: 'Session completed', aborted: 'Session aborted', blocked: 'Session blocked', error: 'Session failed', 'max-tokens': 'Session hit the cap', interrupted: 'Session interrupted', generic: 'Session ended', sep: ': ', dur: 'took', use: 'used' },
  ja: { completed: 'セッション完了', aborted: 'セッション中止', blocked: 'セッションがブロックされました', error: 'セッションエラー', 'max-tokens': '上限に到達', interrupted: 'セッションが中断されました', generic: 'セッション終了', sep: '：', dur: '所要', use: '消費' },
  ko: { completed: '세션 완료', aborted: '세션 중단됨', blocked: '세션 차단됨', error: '세션 오류', 'max-tokens': '한도 도달', interrupted: '세션 중단됨', generic: '세션 종료', sep: ': ', dur: '소요', use: '소모' },
}

function tableFor(language) {
  return LABELS[language] || LABELS.zh
}

/**
 * 各语言默认推送标题（按结束原因差异化）。
 * 优先级：titleTemplates[kind] > titleTemplate（全局模板）> 本表。
 */
const DEFAULT_TITLES = {
  zh: { completed: '任务已完成', aborted: '任务已中止', blocked: '任务被阻塞', error: '任务出错', 'max-tokens': '任务达到上限', question: 'AI 正在向你提问' },
  'zh-tw': { completed: '任務已完成', aborted: '任務已中止', blocked: '任務被阻塞', error: '任務出錯', 'max-tokens': '任務達到上限', question: 'AI 正在向你提問' },
  en: { completed: 'Task completed', aborted: 'Task aborted', blocked: 'Task blocked', error: 'Task failed', 'max-tokens': 'Task hit the cap', question: 'AI is asking you a question' },
  ja: { completed: 'タスク完了', aborted: 'タスク中止', blocked: 'タスクがブロックされました', error: 'タスクエラー', 'max-tokens': '上限に到達', question: 'AI からの質問が届きました' },
  ko: { completed: '작업 완료', aborted: '작업 중단됨', blocked: '작업 차단됨', error: '작업 오류', 'max-tokens': '한도 도달', question: 'AI가 질문했습니다' },
}

/**
 * 渲染某原因的实际推送标题：
 *  titleTemplates[kind]（按原因定制）> titleTemplate（全局模板）> DEFAULT_TITLES[lang][kind]。
 * 模板支持 {title} 占位符（会话标题，缺失为空）；渲染后为空时回退默认标题。
 * @param {string} kind
 * @param {{ language?: string; titleTemplate?: string; titleTemplates?: Record<string, string> }} opts
 * @param {string} [titleValue]
 * @returns {string}
 */
export function renderTitle(kind, opts = {}, titleValue = '') {
  const language = LABELS[opts.language] ? opts.language : 'zh'
  const per = (opts.titleTemplates && typeof opts.titleTemplates[kind] === 'string' && opts.titleTemplates[kind].trim() !== '') ? opts.titleTemplates[kind] : ''
  const global = typeof opts.titleTemplate === 'string' && opts.titleTemplate.trim() !== '' ? opts.titleTemplate : ''
  const fallback = (DEFAULT_TITLES[language] && DEFAULT_TITLES[language][kind]) || DEFAULT_TITLES.zh[kind] || '任务已完成'
  const tpl = per || global || fallback
  // {image}/{icon}/{audio} 是正文媒体的开关标签，标题里若误写则剥除；其余信息位（{duration}{usage}{error}{cache}{tps}）
  // 用会话数据替换（无数据则替换为空串），避免字面量泄漏到推送标题
  // {question} 仅在提问原因（kind=question）下替换为实际提问文本（opts.questionText），其他原因剥除
  const out = String(tpl)
    .replace(/\{image\}/g, '')
    .replace(/\{icon\}/g, '')
    .replace(/\{audio\}/g, '')
    .replace(/\{label\}/g, '')
    .replaceAll('{title}', titleValue)
    .replaceAll('{duration}', opts.duration ?? '')
    .replaceAll('{usage}', opts.usage ?? '')
    .replaceAll('{error}', opts.error ?? '')
    .replaceAll('{cache}', opts.cache ?? '')
    .replaceAll('{tps}', opts.tps ?? '')
    .replaceAll('{question}', kind === 'question' ? (opts.questionText ?? '') : '')
    .trim()
  return out || fallback
}

/**
 * 各语言默认正文句式（templates 留空时的回退文案）。
 * 按 reason 差异化表达，避免清一色「（用时 X，消耗 Y）」：
 *  - completed：括号紧凑式；aborted/blocked：句号拆句；error：错误详情前置；
 *  - max-tokens：句号拆句 + 建议；generic：兜底。
 * 标签内嵌会话标题：{titleBlock}（带语言引号；无标题时为空块，自动退回「会话已完成」）。
 * 其他占位符：{errBlock} 错误详情块（含分隔符，无错误为空）、{dur} 用时、{use} 消耗。
 * 仅当用时与消耗都有数据时启用；数据不全回退到 buildNotice 的 parts 拼接逻辑（自动省略缺失项）。
 */
const DEFAULT_PHRASES = {
  zh: {
    completed: '会话{titleBlock}已完成，请点击查看。',
    aborted: '会话{titleBlock}已中止，请点击查看。',
    blocked: '会话{titleBlock}被阻塞，请点击查看。',
    error: '会话{titleBlock}出错，请点击查看。',
    'max-tokens': '会话{titleBlock}达到上限，请点击查看。',
    question: 'AI 向你提问：{question}',
    generic: '会话{titleBlock}已结束，请点击查看。',
  },
  'zh-tw': {
    completed: '會話{titleBlock}已完成，請點擊查看。',
    aborted: '會話{titleBlock}已中止，請點擊查看。',
    blocked: '會話{titleBlock}被阻塞，請點擊查看。',
    error: '會話{titleBlock}出錯，請點擊查看。',
    'max-tokens': '會話{titleBlock}達到上限，請點擊查看。',
    question: 'AI 向你提問：{question}',
    generic: '會話{titleBlock}已結束，請點擊查看。',
  },
  en: {
    completed: 'Session {titleBlock} completed. Click to view.',
    aborted: 'Session {titleBlock} aborted. Click to view.',
    blocked: 'Session {titleBlock} blocked. Click to view.',
    error: 'Session {titleBlock} failed. Click to view.',
    'max-tokens': 'Session {titleBlock} hit the cap. Click to view.',
    question: 'AI is asking: {question}',
    generic: 'Session {titleBlock} ended. Click to view.',
  },
  ja: {
    completed: 'セッション{titleBlock}完了。クリックして表示。',
    aborted: 'セッション{titleBlock}中止。クリックして表示。',
    blocked: 'セッション{titleBlock}がブロックされました。クリックして表示。',
    error: 'セッション{titleBlock}エラー。クリックして表示。',
    'max-tokens': 'セッション{titleBlock}上限に到達。クリックして表示。',
    question: 'AI からの質問：{question}',
    generic: 'セッション{titleBlock}終了。クリックして表示。',
  },
  ko: {
    completed: '세션{titleBlock} 완료. 클릭하여 확인.',
    aborted: '세션{titleBlock} 중단됨. 클릭하여 확인.',
    blocked: '세션{titleBlock} 차단됨. 클릭하여 확인.',
    error: '세션{titleBlock} 오류. 클릭하여 확인.',
    'max-tokens': '세션{titleBlock} 한도 도달. 클릭하여 확인.',
    question: 'AI가 질문합니다: {question}',
    generic: '세션{titleBlock} 종료. 클릭하여 확인.',
  },
}

/** 会话标题块：带语言引号（zh/zh-tw/ja/ko「」，en "）；无标题返回空块。 */
function titleValueBlock(language, titleValue) {
  const v = typeof titleValue === 'string' ? titleValue.trim() : ''
  if (!v) return ''
  return language === 'en' ? `"${v}"` : `「${v}」`
}

/**
 * 按语言取 reason 标签。
 * @param {string} kind
 * @param {string} language - LANGUAGES 之一
 * @returns {string}
 */
export function labelFor(kind, language = 'zh') {
  return tableFor(language)[kind] ?? tableFor(language).generic
}

/**
 * 判断一个会话是否为子代理会话（子代理由父会话编排，通常不需要逐轮提醒）。
 * @param {{ header?: { origin?: string; delegationDepth?: number } }} session
 * @returns {boolean}
 */
export function isSubagentSession(session) {
  const header = session?.header ?? {}
  return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
}

/**
 * 每个（会话, 轮次）的进行时状态：开始时间 + 累计 token 用量。
 * key 约定：`${sessionId}:${turn}`。
 */
export function createTurnTracker() {
  const turns = new Map()
  return {
    /** turn/start：起表。 */
    start(key, time) {
      turns.set(key, { startedAt: time, usage: null })
    },
    /** assistant/message：一步的 usage 并入轮次累计。 */
    addUsage(key, usage) {
      const state = turns.get(key)
      if (!state || !usage) return
      state.usage = state.usage ? addTokenUsage(state.usage, usage) : { ...usage }
    },
    /** turn/end：读取并清除。缺起表（如恢复日志边界）时以 end 时间作答。 */
    end(key, time) {
      const state = turns.get(key)
      turns.delete(key)
      return {
        startedAt: state?.startedAt ?? time,
        endedAt: time,
        usage: state?.usage ?? null,
      }
    },
  }
}

/** 合并两次 token 用量（字段按需相加，缺失字段保持缺席）。 */
export function addTokenUsage(a, b) {
  const left = a && typeof a === 'object' ? a : {}
  const right = b && typeof b === 'object' ? b : {}
  const sum = (x, y) => (Number.isFinite(x) ? x : 0) + (Number.isFinite(y) ? y : 0)
  const merged = {
    inputTokens: sum(left.inputTokens, right.inputTokens),
    outputTokens: sum(left.outputTokens, right.outputTokens),
  }
  if (left.cacheReadTokens != null || right.cacheReadTokens != null) merged.cacheReadTokens = sum(left.cacheReadTokens, right.cacheReadTokens)
  if (left.cacheWriteTokens != null || right.cacheWriteTokens != null) merged.cacheWriteTokens = sum(left.cacheWriteTokens, right.cacheWriteTokens)
  if (left.reasoningTokens != null || right.reasoningTokens != null) merged.reasoningTokens = sum(left.reasoningTokens, right.reasoningTokens)
  return merged
}

/**
 * 完成提醒投影单元的初始状态（纯数据，可被宿主持久化检查点）。
 *
 * 这里只折叠“事实”：当前标题、进行中的轮次、最近一次通知载荷。标题/正文的
 * 多语言渲染、媒体标签与缓存率/tok/s 全部交给客户端按已保存设置与官方投影
 * 计算，fold 本身不读取可变设置，也不产生任何会话日志。
 *
 * @param {{ origin?: string, delegationDepth?: number }} [header]
 */
export function createCompletionState(header = {}) {
  return {
    title: '',
    active: null,
    subagent: isSubagentSession({ header }),
    notice: {
      seq: -1,
      turn: 0,
      kind: '',
      startedAt: 0,
      endedAt: 0,
      usage: null,
      error: '',
      title: '',
      subagent: false,
    },
  }
}

/**
 * 完成提醒投影的纯同步折叠。
 *
 * 只观察宿主本来就会提交的事件：`session/title`、`turn/start`、
 * `assistant/message`、`turn/end`。无关事件返回同一个 state 引用，避免投影
 * 注册表做无意义的下游比较；`turn/end` 命中所配置的 reasons 时只替换
 * `state.notice`（新的 seq 作为客户端的一次性通知令牌）。
 *
 * @param {ReturnType<typeof createCompletionState>} state
 * @param {{ type?: string, time?: number, seq?: number, data?: any }} event
 * @param {Set<string> | null | undefined} [reasons]
 */
export function foldCompletionState(state, event, reasons) {
  if (!event || typeof event.type !== 'string') return state

  if (event.type === 'session/title') {
    const title = typeof event.data?.title === 'string' ? event.data.title.trim() : ''
    if (!title || title === state.title) return state
    return { ...state, title }
  }

  if (event.type === 'turn/start') {
    const turn = Number(event.data?.turn)
    const startedAt = Number(event.time)
    if (!Number.isFinite(turn) || !Number.isFinite(startedAt)) return state
    return { ...state, active: { turn, startedAt, usage: null } }
  }

  if (event.type === 'assistant/message') {
    if (!state.active || state.active.turn !== event.data?.turn) return state
    const usage = event.data?.usage
    if (!usage || typeof usage !== 'object') return state
    return {
      ...state,
      active: { ...state.active, usage: addTokenUsage(state.active.usage, usage) },
    }
  }

  if (event.type === 'turn/end') {
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const active = state.active && state.active.turn === data.turn ? state.active : null
    // 即使本轮不通知，也要清掉进行中的轮次，避免旧开始时间/用量泄漏到下一轮。
    const cleared = state.active === null ? state : { ...state, active: null }
    const kind = data.reason?.kind
    if (typeof kind !== 'string' || !kind) return cleared
    if (reasons && !reasons.has(kind)) return cleared

    const endedAt = Number.isFinite(event.time) ? event.time : active?.startedAt ?? 0
    const startedAt = active && Number.isFinite(active.startedAt) ? active.startedAt : endedAt
    return {
      ...state,
      active: null,
      notice: {
        seq: Number.isFinite(event.seq) ? event.seq : -1,
        turn: Number.isFinite(data.turn) ? data.turn : 0,
        kind,
        startedAt,
        endedAt,
        usage: active?.usage ?? null,
        error: plainError(data.reason),
        title: state.title,
        subagent: state.subagent === true,
      },
    }
  }

  return state
}

/**
 * 人类可读时长：zh/zh-tw `12 秒` `3 分 25 秒`；en `12s` `3m25s`；
 * ja `12 秒` `3 分 25 秒` `1 時間 4 分`；ko `12초` `3분 25초` `1시간 4분`。
 * @param {number} ms
 * @param {string} [language]
 * @returns {string}
 */
export function formatDuration(ms, language = 'zh') {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  const lang = LABELS[language] ? language : 'zh'
  if (lang === 'en') {
    if (totalSeconds < 60) return `${totalSeconds}s`
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    if (minutes < 60) return seconds ? `${minutes}m${seconds}s` : `${minutes}m`
    return `${Math.floor(minutes / 60)}h${minutes % 60}m`
  }
  if (lang === 'ja') {
    if (totalSeconds < 60) return `${totalSeconds} 秒`
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`
    return `${Math.floor(minutes / 60)} 時間 ${minutes % 60} 分`
  }
  if (lang === 'ko') {
    if (totalSeconds < 60) return `${totalSeconds}초`
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    if (minutes < 60) return seconds ? `${minutes}분 ${seconds}초` : `${minutes}분`
    return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`
  }
  // zh / zh-tw
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  return `${hours} 小时 ${minutes % 60} 分`
}

/**
 * 用量一行：zh/zh-tw `1,240 輸入 / 3,560 輸出`；en `1,240 in / 3,560 out`；
 * ja `1,240 入力 / 3,560 出力`；ko `1,240 입력 / 3,560 출력`（不带 tokens 单位后缀）。
 * 输入 = 未缓存 + 缓存读 + 缓存写。
 * @param {{ inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }} usage
 * @param {string} [language]
 * @returns {string | null}
 */
export function summarizeUsage(usage, language = 'zh') {
  if (!usage) return null
  const input = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  const output = usage.outputTokens ?? 0
  const fmt = (n) => n.toLocaleString('en-US')
  const lang = LABELS[language] ? language : 'zh'
  const iw = { zh: '输入', 'zh-tw': '輸入', en: 'in', ja: '入力', ko: '입력' }[lang]
  const ow = { zh: '输出', 'zh-tw': '輸出', en: 'out', ja: '出力', ko: '출력' }[lang]
  return `${fmt(input)} ${iw} / ${fmt(output)} ${ow}`
}

/**
 * 缓存命中率：缓存读 token /（未缓存输入 + 缓存读 + 缓存写）——无缓存数据返回空串。
 * @param {{ inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }} usage
 * @returns {string}
 */
export function summarizeCache(usage) {
  if (!usage) return ''
  const read = usage.cacheReadTokens ?? 0
  const write = usage.cacheWriteTokens ?? 0
  const plain = usage.inputTokens ?? 0
  const total = plain + read + write
  if (!(total > 0)) return ''
  const pct = Math.round((read / total) * 1000) / 10
  return `${pct}%`
}

/**
 * 缓存命中率（官方 tokenUsage 投影口径，四桶不重叠）：
 * 缓存读 /（未缓存输入 + 缓存读 + 缓存写）——与 dsh-web-ui 同源。
 * @param {{ uncachedInputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }} usage
 * @returns {string}
 */
export function officialCacheRate(usage) {
  if (!usage) return ''
  const read = usage.cacheReadTokens ?? 0
  const total = (usage.uncachedInputTokens ?? 0) + read + (usage.cacheWriteTokens ?? 0)
  if (!(total > 0)) return ''
  return `${Math.round((read / total) * 1000) / 10}%`
}

/**
 * 生成速度（官方 sessionStats 投影口径）：输出 token ÷ 解码耗时（tok/s）——
 * 与 dsh-web-ui 状态栏同口径（不含排队/准备/工具时间）。
 * @param {{ decodeTokens?: number; decodeMs?: number }} stats
 * @returns {string}
 */
export function officialTps(stats) {
  if (!stats || !(stats.decodeMs > 0)) return ''
  return `${Math.round((stats.decodeTokens ?? 0) / (stats.decodeMs / 1000))} tok/s`
}

/**
 * 生成速度：输出 token / 用时秒（tok/s）——无数据返回空串。
 * @param {{ outputTokens?: number }} usage
 * @param {number} ms
 * @returns {string}
 */
export function tpsOf(usage, ms) {
  if (!usage || !(ms > 0)) return ''
  const output = usage.outputTokens ?? 0
  return `${Math.round(output / (ms / 1000))} tok/s`
}

/**
 * 渲染提问提醒的正文：templates.question（自定义模板）> 语言默认短语。
 * 模板占位符：{question}（问题文本，必需）、{title}（会话标题，投影无上下文时为空）。
 * 渲染结果为空时回退问题文本本身。
 * @param {string} questionText
 * @param {{ language?: string; templates?: Record<string, string> }} [opts]
 * @param {string} [titleValue]
 * @returns {string}
 */
export function buildQuestionBody(questionText, opts = {}, titleValue = '') {
  const language = LABELS[opts.language] ? opts.language : 'zh'
  const q = typeof questionText === 'string' ? questionText : ''
  const tpl = (opts.templates && typeof opts.templates.question === 'string' && opts.templates.question.trim() !== '') ? opts.templates.question : ''
  const defaultPhrase = (DEFAULT_PHRASES[language] && DEFAULT_PHRASES[language].question) || (DEFAULT_PHRASES[language] && DEFAULT_PHRASES[language].generic) || ''
  const out = String(tpl || defaultPhrase)
    .replaceAll('{question}', q)
    .replaceAll('{title}', typeof titleValue === 'string' ? titleValue : '')
    .replace(/\{label\}/g, '')
    .replace(/\{image\}/g, '')
    .replace(/\{icon\}/g, '')
    .replace(/\{audio\}/g, '')
    // 提问通道只有提问文本与会话标题两个数据源：误插其他信息位一律替换为空串，避免字面量泄漏
    .replaceAll('{duration}', '')
    .replaceAll('{usage}', '')
    .replaceAll('{error}', '')
    .replaceAll('{cache}', '')
    .replaceAll('{tps}', '')
    .trim()
  return out || q
}

/**
 * 构建系统消息：可折叠行的 summary（= 正文渲染结果的截断，≤120 字符）
 * + 展开/模型可见的全文。
 *
 * @param {string} kind - turn/end 的 reason.kind。
 * @param {{ error?: { message?: string } } | undefined} reasonData
 * @param {{ startedAt: number; endedAt: number; usage?: object | null; includeDuration?: boolean; includeUsage?: boolean; cacheValue?: string; tpsValue?: string; titleValue?: string }} info
 * @param {{ language?: 'zh' | 'en'; templates?: Record<string, string> }} [custom] -
 *   language 切换文案语言；templates[reason] 非空时作为正文模板，
 *   支持占位符：{label} {title} {duration} {usage} {error} {cache} {tps}（{image} 渲染时剥除）。
 * @returns {{ summary: string; text: string }}
 */
export function buildNotice(kind, reasonData, { startedAt, endedAt, usage = null, includeDuration = true, includeUsage = true, cacheValue, tpsValue, titleValue }, custom = {}) {
  const language = LABELS[custom.language] ? custom.language : 'zh'
  const L = tableFor(language)
  const templates = custom.templates ?? {}
  const label = labelFor(kind, language)
  const detail = detailFor(reasonData, language)
  const errText = plainError(reasonData)
  let summary = `${label}${detail}`
  const durationLine = includeDuration ? formatDuration(endedAt - startedAt, language) : null
  const usageLine = includeUsage ? summarizeUsage(usage, language) : null
  // 缓存命中/速度：优先官方投影口径（调用方传入），无则退回用量聚合估算
  const cacheLine = typeof cacheValue === 'string' ? cacheValue : (includeUsage ? summarizeCache(usage) : '')
  const tpsLine = typeof tpsValue === 'string' ? tpsValue : (includeUsage ? tpsOf(usage, endedAt - startedAt) : '')
  const parts = []
  if (durationLine) parts.push(`${L.dur} ${durationLine}`)
  if (usageLine) parts.push(`${L.use} ${usageLine}`)
  const suffix = parts.length ? `（${parts.join('，')}）` : ''
  const template = templates[kind]
  const phraseTpl = (DEFAULT_PHRASES[language] && DEFAULT_PHRASES[language][kind]) || (DEFAULT_PHRASES[language] && DEFAULT_PHRASES[language].generic) || ''
  let text
  if (typeof template === 'string' && template.trim() !== '') {
    // 自定义模板：占位符替换，保持 summary 与正文一致的语义
    text = renderTemplate(template, {
      label,
      duration: durationLine ?? '',
      usage: usageLine ?? '',
      error: errText || 'none', // 无报错时显示 none，而非空串
      cache: cacheLine,
      tps: tpsLine,
      title: typeof titleValue === 'string' ? titleValue : '',
    })
  } else if (durationLine && usageLine && phraseTpl) {
    // 默认句式（用时+消耗都有时启用，按 reason 差异化表达）
    const errBlock = errText ? L.sep + errText : ''
    const titleBlock = titleValueBlock(language, titleValue)
    text = phraseTpl
      .replaceAll('{label}', label)
      .replaceAll('{titleBlock}', titleBlock)
      .replaceAll('{errBlock}', errBlock)
      .replaceAll('{dur}', durationLine)
      .replaceAll('{use}', usageLine)
  } else if (language === 'en') {
    text = `${summary}${suffix ? ` (${parts.join(', ')}).` : '.'}`
  } else if (language === 'ja') {
    text = `${summary}${suffix ? `（${parts.join('、')}）。` : '。'}`
  } else if (language === 'ko') {
    text = `${summary}${suffix ? `（${parts.join(', ')}）。` : '。'}`
  } else {
    text = `${summary}${suffix}。`
  }
  return {
    // 折叠行 summary 与正文同源：自定义模板（含 {title}）与默认文案都展示
    // 渲染结果（截断至 120 字符）——只看折叠行的用户必须能看见真实标题与
    // 用时/消耗，否则会误以为 {title} 没有生效（历史教训：summary 只放标签
    // 「会话已完成」，用户展开前完全看不到内容）。
    summary: bound(text, 120),
    text,
    // 标题信息位数据（renderTitle 替换 {duration}{usage}{error}{cache}{tps} 用）
    duration: durationLine ?? '',
    usage: usageLine ?? '',
    error: errText || 'none', // 无报错时显示 none，而非空串
    cache: cacheLine ?? '',
    tps: tpsLine ?? '',
  }
}

/**
 * 模板占位符替换：{label} 已全面移除（模板中直接剥除）；支持 {duration} {usage} {error} {cache} {tps}。
 * {image} {icon} {audio} 同样在正文渲染时剥除——它们只是「该原因通知带自定义大图/图标/提示音」的开关标签，
 * 媒体本体（data URI）存于设置文档 images[kind] / icons[kind] / audios[kind]，由客户端发通知时附加，
 * 绝不进入会话日志文本。
 * @param {string} template
 * @param {{ label: string; duration: string; usage: string; error: string; cache: string; tps: string }} vars
 * @returns {string}
 */
export function renderTemplate(template, vars) {
  return String(template)
    .replace(/\{label\}/g, '')
    .replace(/\{image\}/g, '')
    .replace(/\{icon\}/g, '')
    .replace(/\{audio\}/g, '')
    // {question} 仅提问通道（buildQuestionBody）有效：其他原因模板中误插一律剥除，防字面量泄漏
    .replace(/\{question\}/g, '')
    .replaceAll('{title}', vars.title ?? '')
    .replaceAll('{duration}', vars.duration)
    .replaceAll('{usage}', vars.usage)
    .replaceAll('{error}', vars.error)
    .replaceAll('{cache}', vars.cache)
    .replaceAll('{tps}', vars.tps)
}

/** error reason 的纯文本详情（单行、截断；无则空串）。 */
function plainError(reasonData) {
  const message = reasonData?.error?.message
  if (!message) return ''
  const flat = String(message).replace(/[\r\n]+/g, ' ').trim()
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat
}

/** error reason 的错误详情（单行、截断，分隔符随语言）。 */
function detailFor(reasonData, language = 'zh') {
  const message = reasonData?.error?.message
  if (!message) return ''
  const flat = String(message).replace(/[\r\n]+/g, ' ').trim()
  if (!flat) return ''
  const sep = tableFor(language).sep
  return `${sep}${flat.length > 40 ? `${flat.slice(0, 40)}…` : flat}`
}

/** 按字符数截断（≤ max）。 */
function bound(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export const __internals = { LABELS, addTokenUsage, detailFor, bound }
