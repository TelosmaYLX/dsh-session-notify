/**
 * dsh-session-complete-notify：会话完成提醒插件（host 平面）。
 *
 * 原理：把 turn/start、assistant/message、turn/end、session/title 折叠成
 * 一个**仅供客户端读取**的 wire projection，不向会话日志追加任何消息：
 *   - turn/start          记下轮次开始时间；
 *   - assistant/message   累加该轮 token 用量；
 *   - session/title       保存当前会话标题；
 *   - turn/end            发布最新一轮的结束原因、用时、用量与错误摘要，
 *                         event.seq 作为一次性通知令牌（state.notice.seq）。
 *
 * 设计取舍：
 *   - 投影是模型不可见的读模型，没有 user/message / system/message 表面事件，
 *     不会进入上下文、不会污染历史，也没有可被投影触发的自我循环；
 *   - 只保存原始事件事实，不把语言/模板渲染进投影状态。客户端按当前设置与
 *     官方 tokenUsage/sessionStats/title 投影渲染文案与媒体标签；
 *   - 零外部 import（@deepseek-ai/* 无法从本仓库目录解析），运行时依赖经
 *     createRequire 锚定 profile 的共享依赖枢纽读取。
 *
 * 装配：package.json 声明官方 dsh.bundle manifest（patch → 仓库根 cordis.patch.yml），
 *   一条命令安装即自动挂载：
 *     dsh plugin --profile web add @telosmaylx/dsh-session-notify
 *   也可手动在 ~/.dsh/profiles/web/cordis.patch.yml 追加（等价）：
 *     - insert:
 *         - id: dsh-session-notify
 *           name: '@telosmaylx/dsh-session-notify'
 *           config:
 *             reasons: [completed, aborted, blocked, error, max-tokens]
 *             skipSubagents: true
 *             includeDuration: true
 *             includeUsage: true
 */

import { appendFileSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { buildQuestionBody, createCompletionState, foldCompletionState, renderTitle } from './core.js?v=2' // v=2: 无注入的纯投影通知

/** Cordis loader 诊断用插件名。 */
export const name = 'session-complete-notify'

/** 日志/调试使用的插件标识。 */
const PLUGIN_ID = 'dsh-session-notify'

/** 设置命名空间（官方「设置 → 插件」面板的键）。 */
const SETTINGS_NS = 'session-complete-notify'

/** 会话投影 key：正在等待用户回答的 ask_user_question 问题（客户端据此推送提问提醒）。 */
const QUESTION_PROJECTION_KEY = 'session-complete-notify-question'

/** 会话投影 key：正在等待用户批准的权限审批（approval/asked 写入，approval/decided 清空）。 */
const APPROVAL_PROJECTION_KEY = 'session-complete-notify-approval'

/**
 * 本插件从仓库目录以 realpath 加载，裸导入（@deepseek-ai/*）无法解析；
 * 用 createRequire 锚定 profile 共享依赖枢纽（.dsh/profiles/node_modules），
 * 取到与宿主同源（realpath 相同）的 schemastery 实例来构造设置 schema。
 */
// Desktop 的依赖随 Electron 打包在 app.asar 内，本地链接按 realpath 加载时也要复用它们。
const HUB_REQUIRE = createRequire(process.versions.electron && process.resourcesPath
  ? join(process.resourcesPath, 'app.asar', 'dsh', 'package.json')
  : join(homedir(), '.dsh', 'profiles', 'node_modules', '__scn_anchor__.js'))

/**
 * 解析 zod：优先共享枢纽；枢纽缺失或包不完整时回退到当前/已知 profile 的
 * node_modules（不同 DSH 安装方式的依赖提升位置不同）。
 */
function loadZod() {
  try { return HUB_REQUIRE('zod') } catch (first) {
    const roots = [
      process.env.DSH_PROFILE_DIR && join(process.env.DSH_PROFILE_DIR, 'node_modules'),
      join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules'),
      join(homedir(), '.dsh', 'profiles', 'web', 'node_modules'),
    ].filter(Boolean)
    for (const root of roots) {
      try { return HUB_REQUIRE(HUB_REQUIRE.resolve('zod', { paths: [root] })) } catch { /* 继续尝试下一路径 */ }
    }
    throw first
  }
}

/** 默认配置。 */
const DEFAULT_OPTIONS = {
  /**
   * 触发提醒的 turn/end reason 白名单。默认排除 interrupted
   * （崩溃恢复后由持久化后端补写的孤儿轮次关闭标记，用户视角的“完成”不含它）。
   */
  reasons: ['completed', 'aborted', 'blocked', 'error', 'max-tokens'],
  /** 跳过子代理会话：子孙会话由父会话编排，逐轮提醒是噪音。 */
  skipSubagents: true,
  /** 旧配置保留：轮次用时由模板占位符控制。 */
  includeDuration: true,
  /** 旧配置保留：token 用量由模板占位符控制。 */
  includeUsage: true,
}

/** 设置面板可见字段的默认值（与 Config 同构；仓库里的 schema 默认值与此一致）。 */
const DEFAULT_SETTINGS = {
  language: 'zh',
  templates: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
  titleTemplate: '', // 空 = 未自定义全局标题，各原因使用语言默认标题（如「任务已完成」「任务出错」）
  /** 按原因定制推送标题（空 = 用 titleTemplate 或语言默认标题）。 */
  titleTemplates: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
  includeDuration: true,
  includeUsage: true,
  skipSubagents: true,
  /** 失焦时的推送通道：off=不通知；dual=系统通知+页内提示；system=仅系统通知；toast=仅页内提示。 */
  pushModeBlur: '',
  /** 聚焦时的推送通道（取值同 pushModeBlur）。 */
  pushModeFocus: '',
  /** 旧版单一推送通道：仅作老配置迁移兜底（设置面板不再展示）。 */
  pushMode: 'dual',
  /** 系统通知大图（Notification image，https URL）：显示在通知卡片正文中/下方；空 = 不显示。 */
  imageUrl: '',
  /** 系统通知图标（Notification icon，https URL）：空 = 浏览器默认（站点图标）。 */
  iconUrl: '',
  /** 完整预览版（等比 1024 未裁切，lightbox 查看原图用）：与 imageUrl/iconUrl 对应，空 = 回退裁切版。 */
  imagePreviewUrl: '',
  iconPreviewUrl: '',
  /** 按原因的自定义通知大图（{image} 标签开关对应的数据，本地文件压缩后的 data URI）。 */
  images: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
  /** 按原因的自定义通知图标（{icon} 标签开关对应的数据，本地文件压缩后的 data URI，128×128 方形）。 */
  icons: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
  /** 按原因的完整预览版（等比 1024 未裁切），与 images/icons 一一对应。 */
  imagePreviews: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
  iconPreviews: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
  /** 按原因的自定义提示音（{audio} 标签开关对应的数据，本地音频文件原样读入的 data URI）。 */
  audios: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
  /** 全局提示音（本地音频文件原样读入的 data URI）。**优先级低于按原因的 audios**：
   *  某原因的模板插了 {audio} 且该原因设了音频时用它；否则回落到这里。
   *  两者都为空才不播放。 */
  globalAudio: '',
  /** 提示音音量（0~1 浮点；面板按百分比展示）。0 = 静音，1 = 原始音量。 */
  volume: 0.6,
  /** 提示音最长播放时长（秒）。0 = 不限制（默认）；>0 时若音频到点仍未播完 →
   *  客户端做 0.5 秒音量淡出后停止。**不做上传截断**：音频文件原样保存。 */
  maxDuration: 0,
}

/** 从任意输入规整为设置形状（容忍缺失/多余字段）。 */
function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const templatesRaw = src.templates && typeof src.templates === 'object' ? src.templates : {}
  const templates = { ...DEFAULT_SETTINGS.templates }
  for (const key of Object.keys(templates)) {
    if (typeof templatesRaw[key] === 'string') templates[key] = templatesRaw[key]
  }
  const titlesRaw = src.titleTemplates && typeof src.titleTemplates === 'object' ? src.titleTemplates : {}
  const titleTemplates = { ...DEFAULT_SETTINGS.titleTemplates }
  for (const key of Object.keys(titleTemplates)) {
    if (typeof titlesRaw[key] === 'string') titleTemplates[key] = titlesRaw[key]
  }
  const imagesRaw = src.images && typeof src.images === 'object' ? src.images : {}
  const images = { ...DEFAULT_SETTINGS.images }
  for (const key of Object.keys(images)) {
    if (typeof imagesRaw[key] === 'string') images[key] = imagesRaw[key]
  }
  const iconsRaw = src.icons && typeof src.icons === 'object' ? src.icons : {}
  const icons = { ...DEFAULT_SETTINGS.icons }
  for (const key of Object.keys(icons)) {
    if (typeof iconsRaw[key] === 'string') icons[key] = iconsRaw[key]
  }
  const imagePreviewsRaw = src.imagePreviews && typeof src.imagePreviews === 'object' ? src.imagePreviews : {}
  const imagePreviews = { ...DEFAULT_SETTINGS.imagePreviews }
  for (const key of Object.keys(imagePreviews)) {
    if (typeof imagePreviewsRaw[key] === 'string') imagePreviews[key] = imagePreviewsRaw[key]
  }
  const iconPreviewsRaw = src.iconPreviews && typeof src.iconPreviews === 'object' ? src.iconPreviews : {}
  const iconPreviews = { ...DEFAULT_SETTINGS.iconPreviews }
  for (const key of Object.keys(iconPreviews)) {
    if (typeof iconPreviewsRaw[key] === 'string') iconPreviews[key] = iconPreviewsRaw[key]
  }
  const audiosRaw = src.audios && typeof src.audios === 'object' ? src.audios : {}
  const audios = { ...DEFAULT_SETTINGS.audios }
  for (const key of Object.keys(audios)) {
    if (typeof audiosRaw[key] === 'string') audios[key] = audiosRaw[key]
  }
  return {
    language: ['zh', 'zh-tw', 'en', 'ja', 'ko'].includes(src.language) ? src.language : 'zh',
    templates,
    titleTemplate: typeof src.titleTemplate === 'string' ? src.titleTemplate : '',
    titleTemplates,
    includeDuration: typeof src.includeDuration === 'boolean' ? src.includeDuration : true,
    includeUsage: typeof src.includeUsage === 'boolean' ? src.includeUsage : true,
    skipSubagents: typeof src.skipSubagents === 'boolean' ? src.skipSubagents : true,
    pushMode: ['dual', 'system', 'toast'].includes(src.pushMode) ? src.pushMode : 'dual',
    pushModeBlur: ['off', 'dual', 'system', 'toast'].includes(src.pushModeBlur) ? src.pushModeBlur : '',
    pushModeFocus: ['off', 'dual', 'system', 'toast'].includes(src.pushModeFocus) ? src.pushModeFocus : '',
    imageUrl: typeof src.imageUrl === 'string' ? src.imageUrl : '',
    iconUrl: typeof src.iconUrl === 'string' ? src.iconUrl : '',
    imagePreviewUrl: typeof src.imagePreviewUrl === 'string' ? src.imagePreviewUrl : '',
    iconPreviewUrl: typeof src.iconPreviewUrl === 'string' ? src.iconPreviewUrl : '',
    images,
    icons,
    imagePreviews,
    iconPreviews,
    audios,
    // 全局提示音：非字符串/缺失一律回落到空串（空 = 不启用全局兜底）
    globalAudio: typeof src.globalAudio === 'string' ? src.globalAudio : '',
    // 音量：越界/非数值一律回落到默认（0 是合法值——静音由用户显式选择）
    volume: (typeof src.volume === 'number' && Number.isFinite(src.volume) && src.volume >= 0 && src.volume <= 1) ? src.volume : DEFAULT_SETTINGS.volume,
    // 最长播放时长：非数值/负数一律回落默认（0 = 不限制是合法值），小数（如 2.5 秒）保留
    maxDuration: (typeof src.maxDuration === 'number' && Number.isFinite(src.maxDuration) && src.maxDuration >= 0) ? src.maxDuration : DEFAULT_SETTINGS.maxDuration,
  }
}

/**
 * 设置面板的 schema。两条注册路径共用同一份定义：
 *  - 0.2.0+：`static Config`（Loader 读它投影设置页，ns 取 profile entry id）
 *  - 0.1.x：`ctx.settings.register(ns, schema, { applies: 'live' })`
 * 两条路径的 schema 必须逐字一致，否则同一份用户配置在两个宿主上表现不同。
 *
 * volatile 说明：0.2.0 的官方设置页只投影 **volatile 字段**（宿主
 * SettingsForms.volatileForm 递归收集 meta.volatile 的叶子，一个都没有就跳过整个
 * 条目 → 设置页不出现、客户端表单恒 unavailable），所以每个叶子都要标。
 * 但 `volatile()` 是 **schemastery ≥ 3.18.3** 才有的 API（3.18.1/3.18.2 里没有），
 * 而本函数在模块顶层被调用，直接 `.volatile()` 会让**旧宿主上整个插件加载失败**。
 * 故一律经 `vol()` 探测后调用：旧宿主退化成不带 volatile 的普通 schema，
 * 0.1.x 走 register + scope.watch，行为与加 volatile 之前完全一致。
 *
 * @param {object} [Schema] schemastery（默认从宿主取；测试可注入替身）
 * @returns {object} schemastery schema
 */
export function buildSettingsSchema(Schema = HUB_REQUIRE('@deepseek-ai/schemastery')) {
  // volatile 不可嵌套（schemastery 会抛 "volatile fields require a fixed object path
  // without an enclosing volatile field"），所以只标叶子，嵌套 object 本身保持普通。
  const vol = (s) => (typeof s.volatile === 'function' ? s.volatile() : s)
  const str = (d = '') => vol(Schema.string().default(d))
  const bool = (d) => vol(Schema.boolean().default(d))
  const num = (d, ...chain) => vol(chain.reduce((s, fn) => fn(s), Schema.number().default(d)))
  const choice = (values, d) => vol(Schema.union(values).default(d))
  /** 六种结束原因各自一项的映射（模板 / 标题 / 媒体 URL 都用同一组键）。 */
  const perReason = (make) => Schema.object({
    completed: make('completed'),
    error: make('error'),
    aborted: make('aborted'),
    blocked: make('blocked'),
    'max-tokens': make('max-tokens'),
    question: make('question'),
  })
  return Schema.object({
    language: choice(['zh', 'zh-tw', 'en', 'ja', 'ko'], 'zh'),
    templates: perReason(() => str()),
    titleTemplate: str(),
    titleTemplates: perReason(() => str()),
    includeDuration: bool(true),
    includeUsage: bool(true),
    skipSubagents: bool(true),
    pushMode: choice(['dual', 'system', 'toast'], 'dual'),
    pushModeBlur: choice(['', 'off', 'dual', 'system', 'toast'], ''),
    pushModeFocus: choice(['', 'off', 'dual', 'system', 'toast'], ''),
    imageUrl: str(),
    iconUrl: str(),
    imagePreviewUrl: str(),
    iconPreviewUrl: str(),
    images: perReason(() => str()),
    icons: perReason(() => str()),
    imagePreviews: perReason(() => str()),
    iconPreviews: perReason(() => str()),
    audios: perReason(() => str()),
    globalAudio: str(),
    volume: num(0.6, (s) => s.min(0), (s) => s.max(1)),
    maxDuration: num(0, (s) => s.min(0)),
  })
}

/**
 * 插件入口。
 * @param {import('cordis').Context} ctx
 * @param {Partial<typeof DEFAULT_OPTIONS>} [config]
 */
export const inject = ['settings']

/**
 * 0.2.0+ 设置 schema 声明。Loader（cordis-plugin-loader）在装载时读它做校验并
 * 投影官方设置页；此时**命名空间不再是插件自选的名字，而是 profile entry id**
 * （本包 cordis.patch.yml 声明为 `dsh-session-notify`）。0.1.x 宿主忽略
 * static Config，仍走 ctx.settings.register(SETTINGS_NS)，因此两条路径可并存。
 */
export const Config = buildSettingsSchema()

export function apply(ctx, config = {}) {
  fileLog('host apply entered (completion-source=canonical-events v4)')
  const options = { ...DEFAULT_OPTIONS, ...config }
  const reasons = new Set(Array.isArray(options.reasons) ? options.reasons : DEFAULT_OPTIONS.reasons)
  let settings = DEFAULT_SETTINGS

  // 官方设置命名空间：设置面板（设置 → 插件）可编辑；user 层持久化在 settings 文档。
  // 0.2.0 移除了 ctx.settings.register，改为 Loader 读 static Config 投影设置页
  // （命名空间 = profile entry id）、插件经 ctx.settings.describe() 读回 live 值；
  // 0.1.x 走 register + scope.watch（命名空间 = SETTINGS_NS 这个自选名字）。
  // 两条路径都能读到同一份用户配置（0.2.0 下 Loader 也会把值作为 config 传入）。
  try {
    const legacyRegister = typeof ctx.settings?.register === 'function'
    const schema = buildSettingsSchema()
    let attempts = 0
    // Cordis 教程第 2 章 effect 纪律：重试定时器是 Cordis 之外的资源，必须包装为
    // effect（返回 clearTimeout disposer）——插件在重试窗口内被卸载/热重载时，
    // 定时器随 fiber 拆除而取消，不再对已释放的 ctx 触发注册/回读。
    const scheduleRetry = (attempt, fn) => {
      try {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => {
            const timer = setTimeout(fn, 400 * attempt)
            return () => clearTimeout(timer)
          })
        } else {
          setTimeout(fn, 400 * attempt) // 极老环境无 effect API，退化为旧行为
        }
      } catch {
        /* ctx 已拆除（卸载/HMR 替换）：放弃重试，避免未捕获异常 */
      }
    }
    const tryRegister = () => {
      if (!legacyRegister) return // 0.2.0 路径不走 register
      try {
        const scope = ctx.settings.register(SETTINGS_NS, schema, { applies: 'live' })
        settings = sanitizeSettings(scope.get())
        scope.watch((next) => {
          settings = sanitizeSettings(next)
          fileLog(`settings updated: ${JSON.stringify({ language: settings.language, templates: Object.fromEntries(Object.entries(settings.templates).filter(([, v]) => v)) })}`)
        })
        fileLog('settings namespace registered')
      } catch (err) {
        if (attempts < 8) {
          attempts += 1
          scheduleRetry(attempts, tryRegister)
          fileLog(`settings register retry ${attempts}: ${err?.message ?? err}`)
        } else {
          warn(ctx, `设置命名空间注册失败（使用默认值）: ${err?.message ?? err}`)
          fileLog(`settings register FAILED after ${attempts} attempts: ${err?.message ?? err}`)
        }
      }
    }
    if (legacyRegister) {
      tryRegister()
    } else {
      // 0.2.0+：Loader 已按 static Config 校验并把**普通**配置交给插件（config 参数），
      // 但用户设置字段是 volatile 的，只存在于设置文档里 → 只能经 describe() 回读。
      // 命名空间取 profile entry id（本包 cordis.patch.yml 声明的 id）；老名字仅作兜底，
      // 便于 entry id 被用户改过的 profile 仍能读到值。
      const nsCandidates = ['dsh-session-notify', SETTINGS_NS]
      const readDescriptor = () => (typeof ctx.settings?.describe === 'function'
        ? ctx.settings.describe().find((d) => nsCandidates.includes(d?.ns))
        : undefined)
      const logRead = (ns) => fileLog(`settings read from SettingsForms (0.2.0 path): ${JSON.stringify({ ns, language: settings.language, pushModeBlur: settings.pushModeBlur })}`)
      const applyDescriptor = (d) => {
        if (!d) return false
        settings = sanitizeSettings(d.value)
        logRead(d.ns)
        return true
      }
      // 首读落空多半是**时序**而非故障：宿主 describe() 只列 fiber.state===2 的条目，
      // 而 apply() 跑在本插件自己的 fiber 尚未 active 的那一刻。此时先用 config 兜底，
      // 再重试到命中为止——否则运行期会一直用默认值（通知文案与推送通道全错）。
      let describeAttempts = 0
      const tryDescribe = () => {
        if (applyDescriptor(readDescriptor())) return
        if (describeAttempts < 10) {
          describeAttempts += 1
          scheduleRetry(describeAttempts, tryDescribe)
        } else {
          warn(ctx, '设置描述表回读失败（使用默认值）')
          fileLog('settings describe FAILED after retries')
        }
      }
      if (applyDescriptor(readDescriptor())) {
        /* 启动即命中，无需重试 */
      } else {
        settings = sanitizeSettings(config)
        logRead('(config 兜底)')
        scheduleRetry(1, tryDescribe)
      }
    }
  } catch (err) {
    warn(ctx, `设置依赖加载失败: ${err?.message ?? err}`)
    fileLog(`settings deps load FAILED: ${err?.message ?? err}`)
  }

  // 会话投影：把每个会话「最近一次符合配置的完成载荷」注册为一个 wire 投影单元
  // （key = session-complete-notify）。宿主对**所有会话**（含后台/未打开窗口的）
  // 发布该值；状态全部从宿主原生事件折叠，模型不可见，也不写入会话日志。
  try {
    const z = loadZod()
    if (typeof ctx.inject === 'function') {
      ctx.inject(['sessionProjections'], (scoped) => {
        fileLog('sessionProjections injected (completion-source=canonical-events v4)')
        // 说明：注入器（dsh-super-injector）为插件提供的是二级上下文的注册表
        // 实例，与 host 对客户端推送/列表快照所用的实例可能不同；优先取
        // ctx.root.get（最靠近宿主根的一份），拿不到时回退注入实例。
        // 只注册进注入实例时，客户端可能读不到本投影单元 → 完成提醒退化为
        // 旧版 running 边沿 + 通用文案；优先取根实例可避免该降级。
        let rootFrom = null
        try { rootFrom = typeof ctx.root?.get === 'function' ? ctx.root.get('sessionProjections') : null } catch { /* 回退 scoped */ }
        const rootRegistry = rootFrom || scoped?.sessionProjections
        fileLog(`projection registry selected: ${!!rootRegistry} (root=${!!rootFrom})`)
        if (!rootRegistry || typeof rootRegistry.register !== 'function') {
          warn(ctx, 'sessionProjections registry unavailable')
          fileLog('projection registration skipped: sessionProjections registry unavailable')
          return
        }
        // 完成提醒：仅从宿主原有事件折叠出的原始事实，绝不追加会话消息。
        // wire 值（客户端可见）：最近一轮的完成载荷；seq=-1 表示尚无完成记录。
        // 语言/模板/缓存率/tok/s 不写进投影——客户端按当前设置与官方投影渲染，
        // 因此折叠状态保持纯 JSON、无设置闭包依赖，可直接作为检查点恢复。
        try {
          const usageSchema = z.object({
            inputTokens: z.number(),
            outputTokens: z.number(),
            cacheReadTokens: z.number().optional(),
            cacheWriteTokens: z.number().optional(),
            reasoningTokens: z.number().optional(),
          })
          const noticeSchema = z.object({
            seq: z.number().int().min(-1),
            turn: z.number().int().min(0),
            kind: z.string(),
            startedAt: z.number(),
            endedAt: z.number(),
            usage: usageSchema.nullable(),
            error: z.string(),
            title: z.string(),
            subagent: z.boolean(),
          })
          const completionStateSchema = z.object({
            title: z.string(),
            subagent: z.boolean(),
            active: z.object({
              turn: z.number().int().min(0),
              startedAt: z.number(),
              usage: usageSchema.nullable(),
            }).nullable(),
            notice: noticeSchema,
          })
          const registration = rootRegistry.register(projectionDef({
            key: SETTINGS_NS,
            schema: noticeSchema,
            stateSchema: completionStateSchema,
            wireSchema: noticeSchema,
            view: (state) => state.notice,
            init: (header) => createCompletionState(header),
            apply: (state, event) => foldCompletionState(state, event, reasons),
            stateVersion: 4, // v4：从插件自写 user/message 改为原生事件派生，不再注入上下文
          }))
          fileLog('session-projections unit registered (key=session-complete-notify, source=canonical-events, stateVersion=4)')
          if (registration && typeof registration.then === 'function') {
            Promise.resolve(registration).then(
              () => fileLog('session-projections unit READY (key=session-complete-notify)'),
              (err) => {
                warn(ctx, `完成投影注册被宿主拒绝: ${err?.message ?? err}`)
                fileLog(`session-projections unit FAILED (key=session-complete-notify): ${err?.stack ?? err}`)
              },
            )
          }
        } catch (err) {
          warn(ctx, `投影单元注册失败: ${err?.message ?? err}`)
          fileLog(`completion projection registration FAILED: ${err?.stack ?? err}`)
        }

        // 提问投影：ask_user_question 发起时让客户端立即推送，避免用户在其他页面错过提问。
        // 状态是瞬时的：tool/result 或 turn/end 后清空，不写入会话内系统消息。
        // title/body 由宿主按 5 语言默认文案/用户模板渲染后写入投影，客户端零文案逻辑。
        try {
          const questionSchema = z.object({ id: z.string(), text: z.string(), title: z.string(), body: z.string() })
          rootRegistry.register(projectionDef({
            key: QUESTION_PROJECTION_KEY,
            schema: questionSchema,
            init: () => ({ id: '', text: '', title: '', body: '' }),
            apply: (state, event) => {
              if (event.type === 'tool/call' && event.data?.name === 'ask_user_question') {
                const rawId = typeof event.data.callId === 'string' ? event.data.callId : ''
                // 部分 LLM 路由（OpenAI 兼容代理）返回的 tool_call id 为空串，harness 自身
                // 按顺序匹配不受影响；此处回退 turn:step 作 id，保证提问投影仍能置位。
                const id = rawId || `turn:${event.data.turn}:step:${event.data.step}`
                const text = extractQuestionText(event.data.arguments)
                if (!id || !text) return state
                return {
                  id,
                  text,
                  title: renderTitle('question', { language: settings.language, titleTemplate: settings.titleTemplate, titleTemplates: settings.titleTemplates, questionText: text }),
                  body: buildQuestionBody(text, { language: settings.language, templates: settings.templates }),
                }
              }
              if (event.type === 'tool/result') {
                if (!state.id) return state
                return matchesQuestionResult(state.id, event.data) ? { id: '', text: '', title: '', body: '' } : state
              }
              if (event.type === 'turn/end' && state.id) {
                return { id: '', text: '', title: '', body: '' }
              }
              return state
            },
            stateVersion: 2, // 投影值升级：新增 body（宿主渲染好的提问正文）
          }))
          fileLog('session-projections unit registered (key=session-complete-notify-question)')
        } catch (err) {
          warn(ctx, `提问投影单元注册失败: ${err?.message ?? err}`)
          fileLog(`question projection registration FAILED: ${err?.stack ?? err}`)
        }

        // 审批投影：approval/asked 发起时让客户端立即推送权限审批提醒。
        // 状态瞬时：approval/decided 或 turn/end 后清空，不写入会话内系统消息。
        // title/body 由宿主按语言默认文案渲染后写入投影，客户端零文案逻辑。
        try {
          rootRegistry.register(projectionDef({
            key: APPROVAL_PROJECTION_KEY,
            schema: z.object({ id: z.string(), toolName: z.string(), reason: z.string(), title: z.string(), body: z.string() }),
            init: () => ({ id: '', toolName: '', reason: '', title: '', body: '' }),
            apply: (state, event) => {
              if (event.type === 'approval/asked') {
                const d = event.data ?? {}
                const id = typeof d.id === 'string' ? d.id : ''
                if (!id) return state
                const toolName = typeof d.toolName === 'string' ? d.toolName : ''
                const reason = typeof d.reason === 'string' ? d.reason.trim() : ''
                const rendered = renderApprovalCopy(settings.language, toolName, reason)
                return { id, toolName, reason, ...rendered }
              }
              if (event.type === 'approval/decided') {
                const d = event.data ?? {}
                if (!state.id) return state
                // 只清匹配的审批；decided 缺 id 时按当前会话唯一挂起审批处理（尽力清空）
                if (typeof d.id === 'string' && d.id && d.id !== state.id) return state
                return { id: '', toolName: '', reason: '', title: '', body: '' }
              }
              if (event.type === 'turn/end' && state.id) {
                return { id: '', toolName: '', reason: '', title: '', body: '' }
              }
              return state
            },
            stateVersion: 1,
          }))
          fileLog('session-projections unit registered (key=session-complete-notify-approval)')
        } catch (err) {
          warn(ctx, `审批投影单元注册失败: ${err?.message ?? err}`)
          fileLog(`approval projection registration FAILED: ${err?.stack ?? err}`)
        }
      })
    }
  } catch (err) {
    warn(ctx, `投影依赖加载失败: ${err?.message ?? err}`)
    fileLog(`projection deps load FAILED: ${err?.stack ?? err}`)
  }

  // 卸载清理：投影注册由 Cordis fiber 自动释放；这里仅记录卸载日志。
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('dispose', () => {
        fileLog('plugin unloaded (host)')
      })
    }
  } catch {
    /* 极老环境无 dispose 事件：由 fiber 自然回收 */
  }
}

/**
 * 组装会话投影单元定义：把“宿主内部状态 schema”与“客户端 wire 视图”分别挂到
 * 两代宿主的契约字段上（两者可以不同，例如完成提醒的内部状态含进行中轮次，
 * wire 视图只暴露最新完成载荷）。
 *
 * 宿主两代注册契约（dsh-session-projection）：
 *   - 旧宿主（0.1.0-rc.x）：读 `schema` + `view`，snapshot/restore/viewCheckpoint
 *     一律执行 `def.schema.parse(def.view(state))`；
 *   - 新宿主（0.1.1+）：读 `stateSchema` + `wire{viewSchema,view}`，缺 wire 的
 *     单元是 host-only（snapshot/onChanged 跳过它，值永远到不了客户端）。
 *
 * 两套字段并存即可跨代通用：各自只读自己认识的键，另一套被忽略（新宿主
 * register 会重建定义对象，多余的键直接丢弃）。**只写新契约会让旧宿主在
 * restore/viewCheckpoint/snapshot 里执行 `undefined.parse` 抛 TypeError**——
 * 历史会话（detached 转录）与冷会话列表因此加载失败（0.1.19 回归）。
 *
 * @param {{ key: string, schema?: unknown, stateSchema?: unknown, wireSchema?: unknown, view?: (state: any) => any, init: (...args: any[]) => object, apply: (state: object, event: object) => object, stateVersion: number }} spec
 * @returns {object} 投影注册定义
 */
function projectionDef(spec) {
  const view = spec.view ?? ((state) => state)
  const viewSchema = spec.wireSchema ?? spec.schema
  const stateSchema = spec.stateSchema ?? spec.schema ?? viewSchema
  return {
    key: spec.key,
    schema: viewSchema, // 旧宿主读法：schema.parse(view(state))
    view,
    stateSchema, // 新宿主读法：校验持久检查点/内部状态
    wire: { viewSchema, view },
    init: spec.init,
    apply: spec.apply,
    stateVersion: spec.stateVersion,
  }
}

/**
 * 从 ask_user_question 的 arguments 中提取人类可读的问题文本。
 * @param {unknown} raw - tool/call 的 arguments（通常是 JSON 字符串）。
 * @returns {string}
 */
function extractQuestionText(raw) {
  try {
    const args = typeof raw === 'string' ? JSON.parse(raw) : raw
    const questions = Array.isArray(args?.questions) ? args.questions : []
    return questions
      .map((q) => (q && typeof q.question === 'string' ? q.question : ''))
      .filter(Boolean)
      .join('\n')
      .trim()
  } catch {
    return ''
  }
}

/**
 * 审批通知多语言默认文案（与 core.js DEFAULT_PHRASES 风格一致，独立成表避免改动导出面）。
 */
const APPROVAL_COPY = {
  zh: { title: '需要权限审批', body: '会话请求使用 {toolName}，请前往审批。', reasonPrefix: '原因：' },
  'zh-tw': { title: '需要權限審批', body: '會話請求使用 {toolName}，請前往審批。', reasonPrefix: '原因：' },
  en: { title: 'Approval required', body: 'The session is waiting for approval of {toolName}.', reasonPrefix: 'Reason: ' },
  ja: { title: '権限承認が必要', body: 'セッションが {toolName} の承認を待っています。', reasonPrefix: '理由: ' },
  ko: { title: '권한 승인 필요', body: '세션이 {toolName} 승인을 기다리고 있습니다.', reasonPrefix: '이유: ' },
}

/**
 * 渲染审批推送的标题与正文（宿主渲染，客户端零文案逻辑）。
 * 不嵌入会话标题——客户端会把 displayTitle 拼进标题（与提问通道同口径）。
 * 只含工具名与可选原因；绝不包含命令参数等敏感内容。
 * @param {string} language - 设置语言。
 * @param {string} toolName - approval/asked 的 toolName。
 * @param {string} reason - approval/asked 的 reason（可空）。
 * @returns {{ title: string, body: string }}
 */
function renderApprovalCopy(language, toolName, reason) {
  const copy = APPROVAL_COPY[language] || APPROVAL_COPY.zh
  const tool = (typeof toolName === 'string' && toolName.trim()) ? toolName.trim() : '?'
  let body = copy.body.replaceAll('{toolName}', tool)
  if (reason) body += `（${copy.reasonPrefix}${reason}）`
  return { title: copy.title, body }
}

/**
 * 判断 tool/result 是否对应某个 ask_user_question 调用。
 * tool/result 的 data.message.source.callId 与 content[].toolCallId 都携带调用 id。
 * @param {string} id - 待匹配的 ask_user_question callId。
 * @param {unknown} data - tool/result 的 event.data。
 * @returns {boolean}
 */
function matchesQuestionResult(id, data) {
  if (!id || !data || typeof data !== 'object') return false
  // turn:step 兜底 id（空 callId 路由）：tool/result 顶层带同一 turn/step，直接比对；
  // 此时 result 的 callId 同样为空串，走不了下面的 id 匹配路径。
  const fallback = /^turn:(\d+):step:(\d+)$/.exec(id)
  if (fallback) return String(data.turn) === fallback[1] && String(data.step) === fallback[2]
  const candidates = []
  const source = data.message?.source
  if (source && typeof source.callId === 'string') candidates.push(source.callId)
  if (typeof data.callId === 'string') candidates.push(data.callId)
  const blocks = data.message?.content
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block && typeof block.toolCallId === 'string') candidates.push(block.toolCallId)
      if (block && typeof block.tool_call_id === 'string') candidates.push(block.tool_call_id)
    }
  }
  return candidates.includes(id)
}

/** 调试日志（~/.dsh/session-complete-notify.log），便于排查启动/设置/投影注册。 */
const LOG_MAX_BYTES = 512 * 1024 // P2-8：超过 512KB 截断，避免长期运行无限增长
function fileLog(line) {
  try {
    const file = join(homedir(), '.dsh', 'session-complete-notify.log')
    try {
      const st = statSync(file)
      if (st.size > LOG_MAX_BYTES) truncateSync(file, 0)
    } catch { /* 文件不存在等，忽略 */ }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* 尽力而为 */
  }
}

/** 日志上报（ctx.logger 缺失时落到 console.warn）。 */
function warn(ctx, message) {
  try {
    const logger = ctx.logger
    if (logger && typeof logger.warn === 'function') logger.warn(`[${PLUGIN_ID}] ${message}`)
    else console.warn(`[${PLUGIN_ID}] ${message}`)
  } catch {
    /* 上报是尽力而为 */
  }
}
