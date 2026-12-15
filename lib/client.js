/* eslint-disable no-restricted-globals */
/**
 * dsh-session-notify —— 浏览器端：完成推送 + 设置卡片。
 *
 * 与宿主插件（lib/index.js）配对：
 *  - 宿主只发布从原生事件折叠出的完成投影（无会话消息、模型不可见）；
 *  - 这里按当前已保存设置渲染标题/正文/媒体标签，并负责「推送提醒」
 *    （系统通知每次独立 tag + toast 永远展示），以及官方设置界面。两代宿主的入口不同，都注册：
 *    0.2.0 插件页的 plugins.bundle.config / plugins.row.config（key 为包名 / 包名#行 id），
 *    0.1.x 设置页的 settings.plugin.item（key 为设置命名空间）。
 *
 * 打包格式：官方 client bundle 契约——`window.__ModuleLoader__.load({id, factory})`，
 * factory 由浏览器侧模块表同步 require 驱动（本 bundle 仅 require('react') 用于卡片）。
 */
window.__ModuleLoader__.load({
  id: '@telosmaylx/dsh-session-notify',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    /** Cordis loader 诊断用插件名（客户端侧）。 */
    exports.name = 'session-complete-notify-client'
    /** 等待客户端服务就绪：会话列表（推送边沿）、插槽（设置卡片）。
     *  注意 uiSession / 设置作用域都不能进 inject：cordis 的 inject 是硬依赖，服务缺席时整个客户端
     *  fiber 永久 park（apply 不跑 → 通知与设置面板一起消失），而这两个服务只在部分宿主
     *  版本提供。改用 ctx.get('uiSession') / bindSettingsScope() 可选查找，缺席时自动降级。 */
    exports.inject = ['sessions', 'slots']

    var PLUGIN_TAG = 'dsh-session-notify'
    /** 0.1.x 设置命名空间：插件在 ctx.settings.register() 里自选的名字（同宿主投影单元 key）。 */
    var SETTINGS_NS = 'session-complete-notify'
    /** 0.2.0 设置命名空间：Loader 按 static Config 投影设置页，命名空间固定为
     *  profile entry id——即本包 cordis.patch.yml 声明的 id（也是本 bundle 的唯一一行）。 */
    var SETTINGS_NS_ENTRY = 'dsh-session-notify'
    /** 本 bundle 的包名：0.2.0 插件页按包名派发 plugins.bundle.config。 */
    var BUNDLE_NAME = '@telosmaylx/dsh-session-notify'

    /**
     * 绑定本插件命名空间的设置作用域。两代宿主的命名空间语义不同：
     *  - 0.2.0：宿主 `dsh-client-ui-settings` 提供 `configForms`，设置页由 Loader 按
     *    static Config 投影，**命名空间 = profile entry id**（本包 cordis.patch.yml 声明的
     *    `dsh-session-notify`）。必须走 `configForms.get(entryId)`；第三方 `webUiSettings`
     *    的 bind() 要先经桥接解析 entry id，解析不到就落到「桥接回退分支」→ 快照恒为
     *    unavailable（面板显示「宿主未注册命名空间」）。
     *  - 0.1.x：没有 configForms，用 `webUiSettings` / `settingsScope` 绑定老命名空间。
     * 三个服务都不能进 inject：cordis 的 inject 是硬依赖，服务缺席会让整个客户端 fiber
     * 永久 park（通知与设置面板一起消失），所以一律 ctx.get 可选查找。
     * @param {object} ctx 客户端 ctx
     * @returns {object | null} 具备 getSnapshot/subscribe/set 的作用域；取不到返回 null
     */
    function bindSettingsScope(ctx) {
      try {
        var forms = ctx.get('configForms')
        if (forms && typeof forms.get === 'function') {
          log('settings scope bound via configForms, ns=' + SETTINGS_NS_ENTRY)
          return forms.get(SETTINGS_NS_ENTRY)
        }
        var legacy = ctx.get('webUiSettings') ?? ctx.get('settingsScope')
        if (legacy && typeof legacy.bind === 'function') {
          log('settings scope bound via webUiSettings/settingsScope, ns=' + SETTINGS_NS)
          return legacy.bind({ namespace: SETTINGS_NS })
        }
      } catch (e) {
        log('settings scope bind failed: ' + (e && e.message ? e.message : e))
      }
      return null
    }

    /**
     * 读作用域当前值。两代服务一个只有 get()、一个只有 getSnapshot().value，这里统一。
     * @param {object | null} scope 设置作用域
     * @returns {object} 当前设置值（缺席时为空对象）
     */
    function scopeValue(scope) {
      if (!scope) return {}
      if (typeof scope.get === 'function') {
        var v = scope.get()
        if (v && typeof v === 'object') return v
      }
      if (typeof scope.getSnapshot === 'function') {
        var snap = scope.getSnapshot() || {}
        if (snap.value && typeof snap.value === 'object') return snap.value
      }
      return {}
    }

    var NOTICE_PROJECTION_KEY = 'session-complete-notify' // 宿主投影单元 key（每个会话都带）
    var QUESTION_PROJECTION_KEY = 'session-complete-notify-question' // 提问中投影 key（客户端据此推送提问提醒）
    var APPROVAL_PROJECTION_KEY = 'session-complete-notify-approval' // 审批中投影 key（客户端据此推送审批提醒）

    /** 语言代码与在原声展示名（所有语言面板统一用各自原声名）。 */
    var LANG_OPTIONS = [
      { id: 'zh', label: '简体中文' },
      { id: 'zh-tw', label: '繁體中文' },
      { id: 'en', label: 'English' },
      { id: 'ja', label: '日本語' },
      { id: 'ko', label: '한국어' },
    ]
    var LANG_IDS = ['zh', 'zh-tw', 'en', 'ja', 'ko']

    /**
     * 设置面板 i18n：标题/预设/字段/标签/按钮/提示，5 语言。
     * 按 cur.language 取用；切换语言即时重渲染整个面板。
     */
    var I18N = {
      zh: {
        title: '会话完成提醒', subtitle: '完成推送的语言与文案模板（保存后刷新生效）',
        preset: '预设', choosePreset: '选择预设…', language: '语言',
        fields: { completed: '完成', error: '出错', aborted: '中止', blocked: '阻塞', 'max-tokens': '上限', question: '提问' },
        titlesGroup: '标题', titleLabel: '推送标题', titleHint: '通用推送标题，留空时则使用默认标题，优先级低于下方自定义标题', titleTplLabel: '按原因定制标题（可选）', tplLabel: '内容', ttPlaceholders: { completed: '任务已完成', error: '任务出错', aborted: '任务已中止', blocked: '任务被阻塞', 'max-tokens': '任务达到上限', question: 'AI 正在向你提问' },
        kindLabels: { completed: '会话已完成', error: '会话出错', aborted: '会话已中止', blocked: '会话被阻塞', 'max-tokens': '会话达到上限', question: '提问' },
        tokens: { title: '会话标题', label: '完成标签', duration: '用时', usage: '消耗', error: '错误', cache: '缓存命中', tps: '速度 TPS', image: '图片', icon: '图标', audio: '音频', question: '提问' },
        samples: { title: '示例会话', label: '会话已完成', duration: '12 秒', usage: '1,240 输入 / 3,560 输出', error: '连接超时', cache: '96.5%', tps: '92 tok/s', image: '[图片]', icon: '[图标]', audio: '[音频]', question: '要继续生成报告吗？' },
        imagePickTitle: '选择本地图片（自动压缩为通知大图）', iconPickTitle: '选择本地图片（自动压缩为通知图标）', audioPickTitle: '选择本地音频文件（作为该状态的提示音）', imageFailed: '图片读取失败', audioFailed: '音频读取失败',
        audioTooLarge: '音频文件约 {kb} KB，将原样存入设置文件并随通知加载。仍要继续吗？',
        volume: '音量', volumeTest: '试听', volumeStop: '停止', audioPreview: '试听该提示音',
        maxDuration: '时长', maxDurationUnit: '秒', maxDurationHint: '0 = 不限制（默认）；超过该时长时 0.5 秒音量淡出后停止',
        audioGroup: '音频',
        imageGroup: '图片',
        bellTitle: '打开会话完成提醒设置', close: '关闭',
        presetSound: '预设提示音', globalAudio: '全局提示音', globalAudioAdd: '添加音频', globalAudioReplace: '替换', globalAudioPickTitle: '选择本地音频文件（作为全局提示音）',
        clearMedia: '清除',
        mediaNote: '本地上传会自动处理：大图按通知显示比例 16:9 居中裁切（512×288）、图标 1:1 方形裁切（128×128），裁切后即通知中显示的效果',
        presets: { custom: '自定义预设', unnamed: '未命名预设', default: '默认', kaomoji: '颜文字', felyne: '艾露猫', neko: '猫娘', deepseekChan: 'DeepSeek 娘' },
        placeholder: '留空则使用默认文案',
        insertInfo: '＋ 插入信息', insertTitle: '在光标处插入信息', sendTestTitle: '发送测试通知（当前模板渲染）',
        skipSubagents: '跳过子代理会话',
        pushDual: '系统通知 + 页内提示', pushSystem: '仅系统通知', pushToast: '仅页内提示', pushOff: '不通知',
        pushModeBlur: '失焦时', pushModeFocus: '聚焦时',
        imageUrl: '通知大图', iconUrl: '通知图标',
        discard: '放弃', save: '保存', saving: '保存中…', saved: '已保存 ✓ · 刷新页面后生效', customDeleteConfirm: '确定删除该自定义预设？此操作不可恢复。', presetDeletedKeepApplied: '已应用的配置不受影响；如需恢复默认请点「重置」', presetNameExists: '已存在同名预设，请换一个名称', saveDuringEdit: '已保存，但保存期间有新修改未保存。', noChange: '当前配置与默认一致，无需保存', saveFailed: '保存失败：', refresh: '点击刷新', reset: '重置', resetDone: '已重置为默认值 · 刷新页面后生效',
        permTitle: '通知权限', permGranted: '已授权：系统通知可用', permDefault: '尚未授权', permDenied: '已被浏览器屏蔽', permUnsupported: '当前环境不支持系统通知',
        permDefaultHint: '点击「请求授权」；若浏览器未弹出询问，请用地址栏权限图标手动允许', permDeniedHint: '浏览器阻止了本网站的通知：点击地址栏左侧权限图标 → 网站设置 → 通知 → 允许，然后刷新页面', permUnsupportedHint: '系统通知需要 HTTPS 或 localhost 访问；可改用「仅页内提示」', permRequest: '请求授权',
        saveAs: '新增', rename: '重命名', update: '修改', remove: '删除', presetNamePlaceholder: '预设名称', confirm: '确定', cancel: '取消', customSaved: '自定义预设已保存', customUpdated: '自定义预设已更新', customDeleted: '自定义预设已删除', saveAsTitle: '将当前配置另存为自定义预设', renameTitle: '重命名当前自定义预设', updateTitle: '更新当前自定义预设', removeTitle: '删除当前自定义预设', fromPreset: '来自：', modifiedSuffix: ' · 已修改',
      presetNameRequired: '请输入预设名称',
      loading: '加载中…', unavailable: '设置不可用（宿主未注册命名空间）',
      },
      'zh-tw': {
        title: '會話完成提醒', subtitle: '完成推送的語言與文案模板（儲存後重新整理生效）',
        preset: '預設', choosePreset: '選擇預設…', language: '語言',
        fields: { completed: '完成', error: '出錯', aborted: '中止', blocked: '阻塞', 'max-tokens': '上限', question: '提問' },
        titlesGroup: '標題', titleLabel: '推送標題', titleHint: '通用推送標題，留空時則使用預設標題，優先級低於下方自訂標題', titleTplLabel: '按原因自訂標題（選填）', tplLabel: '內容', ttPlaceholders: { completed: '任務已完成', error: '任務出錯', aborted: '任務已中止', blocked: '任務被阻塞', 'max-tokens': '任務達到上限', question: 'AI 正在向你提問' },
        kindLabels: { completed: '會話已完成', error: '會話出錯', aborted: '會話已中止', blocked: '會話被阻塞', 'max-tokens': '會話達到上限', question: '提問' },
        tokens: { title: '會話標題', label: '完成標籤', duration: '用時', usage: '消耗', error: '錯誤', cache: '快取命中', tps: '速度 TPS', image: '圖片', icon: '圖示', audio: '音訊', question: '提問' },
        samples: { title: '範例會話', label: '會話已完成', duration: '12 秒', usage: '1,240 輸入 / 3,560 輸出', error: '連線逾時', cache: '96.5%', tps: '92 tok/s', image: '[圖片]', icon: '[圖示]', audio: '[音訊]', question: '要繼續產生報告嗎？' },
        imagePickTitle: '選擇本機圖片（自動壓縮為通知大圖）', iconPickTitle: '選擇本機圖片（自動壓縮為通知圖示）', audioPickTitle: '選擇本機音訊檔（作為該狀態的提示音）', imageFailed: '圖片讀取失敗', audioFailed: '音訊讀取失敗',
        audioTooLarge: '音訊檔約 {kb} KB，將原樣存入設定檔並隨通知載入。仍要繼續嗎？',
        volume: '音量', volumeTest: '試聽', volumeStop: '停止', audioPreview: '試聽該提示音',
        maxDuration: '時長', maxDurationUnit: '秒', maxDurationHint: '0 = 不限制（預設）；超過該時長時 0.5 秒音量淡出後停止',
        audioGroup: '音訊',
        imageGroup: '圖片',
        bellTitle: '開啟工作階段完成提醒設定', close: '關閉',
        presetSound: '預設提示音', globalAudio: '全域提示音', globalAudioAdd: '新增音訊', globalAudioReplace: '替換', globalAudioPickTitle: '選擇本機音訊檔（作為全域提示音）',
        clearMedia: '清除',
        mediaNote: '本機上傳會自動處理：大圖按通知顯示比例 16:9 居中裁切（512×288）、圖示 1:1 方形裁切（128×128），裁切後即通知中顯示的效果',
        presets: { custom: '自訂預設', unnamed: '未命名預設', default: '預設', kaomoji: '顏文字', felyne: '艾露貓', neko: '貓娘', deepseekChan: 'DeepSeek 娘' },
        placeholder: '留空則使用預設文案',
        insertInfo: '＋ 插入資訊', insertTitle: '在游標處插入資訊', sendTestTitle: '傳送測試通知（目前範本渲染）',
        skipSubagents: '跳過子代理會話',
        pushDual: '系統通知 + 頁內提示', pushSystem: '僅系統通知', pushToast: '僅頁內提示', pushOff: '不通知',
        pushModeBlur: '失焦時', pushModeFocus: '聚焦時',
        imageUrl: '通知大圖', iconUrl: '通知圖示',
        discard: '放棄', save: '儲存', saving: '儲存中…', saved: '已儲存 ✓ · 重新整理頁面後生效', customDeleteConfirm: '確定刪除該自訂預設？此操作不可復原。', presetDeletedKeepApplied: '已套用的設定不受影響；如需恢復預設請點「重設」', presetNameExists: '已存在同名預設，請換一個名稱', saveDuringEdit: '已儲存，但儲存期間有新修改未儲存。', noChange: '目前設定與預設一致，無需儲存', saveFailed: '儲存失敗：', refresh: '點擊重新整理', reset: '重置', resetDone: '已重置為預設值 · 重新整理頁面後生效',
        permTitle: '通知權限', permGranted: '已授權：系統通知可用', permDefault: '尚未授權', permDenied: '已被瀏覽器封鎖', permUnsupported: '目前環境不支援系統通知',
        permDefaultHint: '點擊「請求授權」；若瀏覽器未彈出詢問，請用網址列權限圖示手動允許', permDeniedHint: '瀏覽器封鎖了本網站的通知：點擊網址列左側權限圖示 → 網站設定 → 通知 → 允許，然後重新整理頁面', permUnsupportedHint: '系統通知需要 HTTPS 或 localhost 存取；可改用「僅頁內提示」', permRequest: '請求授權',
        saveAs: '新增', rename: '重新命名', update: '修改', remove: '刪除', presetNamePlaceholder: '預設名稱', confirm: '確定', cancel: '取消', customSaved: '自訂預設已儲存', customUpdated: '自訂預設已更新', customDeleted: '自訂預設已刪除', saveAsTitle: '將當前設定另存為自訂預設', renameTitle: '重新命名目前自訂預設', updateTitle: '更新目前自訂預設', removeTitle: '刪除目前自訂預設', fromPreset: '來自：', modifiedSuffix: ' · 已修改',
      presetNameRequired: '請輸入預設名稱',
      loading: '載入中…', unavailable: '設定不可用（宿主未註冊命名空間）',
      },
      en: {
        title: 'Session completion alert', subtitle: 'Language & message templates for completion pushes (refresh after save)',
        preset: 'Preset', choosePreset: 'Choose preset…', language: 'Language',
        fields: { completed: 'Completed', error: 'Error', aborted: 'Aborted', blocked: 'Blocked', 'max-tokens': 'Cap', question: 'Question' },
        titlesGroup: 'Title', titleLabel: 'Push title', titleHint: 'Generic push title; leave empty to use the default title (per-reason titles below take precedence)', titleTplLabel: 'Per-reason titles (optional)', tplLabel: 'Content', ttPlaceholders: { completed: 'Task completed', error: 'Task failed', aborted: 'Task aborted', blocked: 'Task blocked', 'max-tokens': 'Task hit the cap', question: 'AI is asking you a question' },
        kindLabels: { completed: 'Session completed', error: 'Session failed', aborted: 'Session aborted', blocked: 'Session blocked', 'max-tokens': 'Session hit the cap', question: 'Question' },
        tokens: { title: 'Session title', label: 'Label', duration: 'Duration', usage: 'Usage', error: 'Error', cache: 'Cache hit', tps: 'Speed TPS', image: 'Image', icon: 'Icon', audio: 'Audio', question: 'Question' },
        samples: { title: 'Example session', label: 'Session completed', duration: '12s', usage: '1,240 in / 3,560 out', error: 'connection timeout', cache: '96.5%', tps: '92 tok/s', image: '[image]', icon: '[icon]', audio: '[audio]', question: 'Should I continue generating the report?' },
        imagePickTitle: 'Pick a local image (auto-compressed for the notification)', iconPickTitle: 'Pick a local image (auto-compressed for the notification icon)', audioPickTitle: 'Pick a local audio file (used as this state’s alert sound)', imageFailed: 'Failed to read the image', audioFailed: 'Failed to read the audio file',
        audioTooLarge: 'The audio file is about {kb} KB and will be stored as-is in the settings file and loaded with each notification. Continue?',
        volume: 'Volume', volumeTest: 'Test', volumeStop: 'Stop', audioPreview: 'Play this alert sound',
        maxDuration: 'Duration', maxDurationUnit: 's', maxDurationHint: '0 = no limit (default); past the limit the volume fades out over 0.5 s and stops',
        audioGroup: 'Audio',
        imageGroup: 'Image',
        bellTitle: 'Open the session-completion alert settings', close: 'Close',
        presetSound: 'Preset sound', globalAudio: 'Global alert sound', globalAudioAdd: 'Add audio', globalAudioReplace: 'Replace', globalAudioPickTitle: 'Pick a local audio file (used as the global alert sound)',
        clearMedia: 'Clear',
        mediaNote: 'Local uploads are processed automatically: large images are center-cropped to the notification ratio 16:9 (512×288) and icons to 1:1 square (128×128) — the cropped result is exactly what shows in the notification',
        presets: { custom: 'Custom preset', unnamed: 'Untitled preset', default: 'Default', kaomoji: 'Kaomoji', felyne: 'Felyne (MH cat)', neko: 'Neko girl', deepseekChan: 'DeepSeek-chan' },
        placeholder: 'Leave empty to use the default text',
        insertInfo: '＋ Insert info', insertTitle: 'Insert info at cursor', sendTestTitle: 'Send test notification (rendered from current template)',
        skipSubagents: 'Skip subagent sessions',
        pushDual: 'System + in-page', pushSystem: 'System only', pushToast: 'In-page only', pushOff: 'Off',
        pushModeBlur: 'Unfocused', pushModeFocus: 'Focused',
        imageUrl: 'Notification image', iconUrl: 'Notification icon',
        discard: 'Discard', save: 'Save', saving: 'Saving…', saved: 'Saved ✓ · refresh page to apply', customDeleteConfirm: 'Delete this custom preset? This cannot be undone.', presetDeletedKeepApplied: 'The applied configuration is unaffected; to restore defaults, click Reset', presetNameExists: 'A preset with this name already exists; please use another name', saveDuringEdit: 'Saved, but there are unsaved changes made during saving.', noChange: 'Current config matches the default; nothing to save.', saveFailed: 'Save failed: ', refresh: 'Refresh', reset: 'Reset', resetDone: 'Reset to defaults ✓ · refresh page to apply',
        permTitle: 'Notification permission', permGranted: 'Granted: system notifications available', permDefault: 'Not yet granted', permDenied: 'Blocked by browser', permUnsupported: 'System notifications not supported here',
        permDefaultHint: 'Click "Request"; if the browser shows no prompt, allow via the address-bar permissions icon', permDeniedHint: 'This browser blocked notifications for this site: click the address-bar permissions icon → Site settings → Notifications → Allow, then reload', permUnsupportedHint: 'System notifications require HTTPS or localhost; use "In-page only" instead', permRequest: 'Request',
        saveAs: 'New', rename: 'Rename', update: 'Edit', remove: 'Delete', presetNamePlaceholder: 'Preset name', confirm: 'OK', cancel: 'Cancel', customSaved: 'Custom preset saved', customUpdated: 'Custom preset updated', customDeleted: 'Custom preset deleted', saveAsTitle: 'Save current config as custom preset', renameTitle: 'Rename current custom preset', updateTitle: 'Update current custom preset', removeTitle: 'Delete current custom preset', fromPreset: 'From: ', modifiedSuffix: ' · modified',
      presetNameRequired: 'Please enter a preset name',
      loading: 'Loading…', unavailable: 'Unavailable (namespace not registered on host)',
      },
      ja: {
        title: 'セッション完了通知', subtitle: '完了プッシュの言語とメッセージテンプレート（保存後に再読み込みで反映）',
        preset: 'プリセット', choosePreset: 'プリセットを選択…', language: '言語',
        fields: { completed: '完了', error: 'エラー', aborted: '中止', blocked: 'ブロック', 'max-tokens': '上限', question: '質問' },
        titlesGroup: 'タイトル', titleLabel: 'プッシュタイトル', titleHint: '共通のプッシュタイトル。空欄の場合はデフォルトタイトルを使用（下の理由別タイトルが優先）', titleTplLabel: '理由ごとのタイトル（任意）', tplLabel: 'コンテンツ', ttPlaceholders: { completed: 'タスク完了', error: 'タスクエラー', aborted: 'タスク中止', blocked: 'タスクがブロックされました', 'max-tokens': '上限に到達', question: 'AI からの質問が届きました' },
        kindLabels: { completed: 'セッション完了', error: 'セッションエラー', aborted: 'セッション中止', blocked: 'セッションがブロックされました', 'max-tokens': '上限に到達', question: '質問' },
        tokens: { title: 'セッションタイトル', label: '完了ラベル', duration: '所要時間', usage: '消費', error: 'エラー', cache: 'キャッシュヒット', tps: '速度 TPS', image: '画像', icon: 'アイコン', audio: '音声', question: '質問' },
        samples: { title: 'サンプルセッション', label: 'セッション完了', duration: '12 秒', usage: '1,240 入力 / 3,560 出力', error: '接続タイムアウト', cache: '96.5%', tps: '92 tok/s', image: '[画像]', icon: '[アイコン]', audio: '[音声]', question: 'レポートの生成を続けますか？' },
        imagePickTitle: 'ローカル画像を選択（通知用に自動圧縮）', iconPickTitle: 'ローカル画像を選択（通知アイコン用に自動圧縮）', audioPickTitle: 'ローカル音声ファイルを選択（この状態の通知音として使用）', imageFailed: '画像の読み込みに失敗しました', audioFailed: '音声の読み込みに失敗しました',
        audioTooLarge: '音声ファイルは約 {kb} KB です。設定ファイルにそのまま保存され、通知ごとに読み込まれます。続行しますか？',
        volume: '音量', volumeTest: '試聴', volumeStop: '停止', audioPreview: 'この通知音を試聴',
        maxDuration: '長さ', maxDurationUnit: '秒', maxDurationHint: '0 = 無制限（既定）；超過時は 0.5 秒の音量フェードアウト後に停止',
        audioGroup: 'オーディオ',
        imageGroup: '画像',
        bellTitle: 'セッション完了通知の設定を開く', close: '閉じる',
        presetSound: 'プリセット通知音', globalAudio: 'グローバル通知音', globalAudioAdd: '音声を追加', globalAudioReplace: '差し替え', globalAudioPickTitle: 'ローカル音声ファイルを選択（グローバル通知音として使用）',
        clearMedia: 'クリア',
        mediaNote: 'ローカルアップロードは自動処理されます：大きな画像は通知表示比率 16:9（512×288）に中央クロップ、アイコンは 1:1 正方形（128×128）。クロップ後の見た目がそのまま通知に表示されます',
        presets: { custom: 'カスタムプリセット', unnamed: '未命名プリセット', default: 'デフォルト', kaomoji: '顔文字', felyne: 'アイルー', neko: 'ネコ娘', deepseekChan: 'DeepSeekちゃん' },
        placeholder: '空欄の場合はデフォルトの文面を使用',
        insertInfo: '＋ 情報を挿入', insertTitle: 'カーソル位置に情報を挿入', sendTestTitle: 'テスト通知を送信（現在のテンプレートで描画）',
        skipSubagents: 'サブエージェントセッションをスキップ',
        pushDual: 'システム + ページ内', pushSystem: 'システムのみ', pushToast: 'ページ内のみ', pushOff: '通知しない',
        pushModeBlur: '非フォーカス時', pushModeFocus: 'フォーカス時',
        imageUrl: '通知イメージ', iconUrl: '通知アイコン',
        discard: '破棄', save: '保存', saving: '保存中…', saved: '保存しました ✓ · ページを再読み込み', customDeleteConfirm: 'このカスタムプリセットを削除しますか？この操作は取り消せません。', presetDeletedKeepApplied: '適用済みの設定には影響しません。デフォルトに戻すには「リセット」をクリック', presetNameExists: '同名のプリセットが既に存在します。別の名前を付けてください', saveDuringEdit: '保存しましたが、保存中に新しい変更があります（未保存）。', noChange: '現在の設定はデフォルトと同じです。保存の必要はありません', saveFailed: '保存失敗：', refresh: '再読み込み', reset: 'リセット', resetDone: 'デフォルトに戻しました ✓ · ページを再読み込み',
        permTitle: '通知権限', permGranted: '許可済み：システム通知が利用可能', permDefault: '未許可', permDenied: 'ブラウザがブロック', permUnsupported: 'この環境ではシステム通知を利用できません',
        permDefaultHint: '「許可をリクエスト」をクリック。ブラウザに確認が出ない場合は、アドレスバーの権限アイコンから手動で許可', permDeniedHint: 'このサイトの通知がブロックされています：アドレスバー左の権限アイコン → サイト設定 → 通知 → 許可 → ページを再読み込み', permUnsupportedHint: 'システム通知には HTTPS または localhost が必要です。「ページ内のみ」を推奨', permRequest: '許可をリクエスト',
        saveAs: '新規', rename: '名前を変更', update: '編集', remove: '削除', presetNamePlaceholder: 'プリセット名', confirm: '決定', cancel: 'キャンセル', customSaved: 'カスタムプリセットを保存しました', customUpdated: 'カスタムプリセットを更新しました', customDeleted: 'カスタムプリセットを削除しました', saveAsTitle: '現在の設定をカスタムプリセットとして保存', renameTitle: '現在のカスタムプリセットの名前を変更', updateTitle: '現在のカスタムプリセットを更新', removeTitle: '現在のカスタムプリセットを削除', fromPreset: '由来：', modifiedSuffix: ' · 変更あり',
      presetNameRequired: 'プリセット名を入力してください',
      loading: '読み込み中…', unavailable: '利用不可（ホストに名前空間未登録）',
      },
      ko: {
        title: '세션 완료 알림', subtitle: '완료 푸시의 언어 및 메시지 템플릿(저장 후 새로고침 시 적용)',
        preset: '프리셋', choosePreset: '프리셋 선택…', language: '언어',
        fields: { completed: '완료', error: '오류', aborted: '중단', blocked: '차단', 'max-tokens': '한도', question: '질문' },
        titlesGroup: '제목', titleLabel: '푸시 제목', titleHint: '공통 푸시 제목. 비우면 기본 제목 사용(아래 사유별 제목이 우선)', titleTplLabel: '이유별 제목 (선택)', tplLabel: '콘텐츠', ttPlaceholders: { completed: '작업 완료', error: '작업 오류', aborted: '작업 중단됨', blocked: '작업 차단됨', 'max-tokens': '한도 도달', question: 'AI가 질문했습니다' },
        kindLabels: { completed: '세션 완료', error: '세션 오류', aborted: '세션 중단됨', blocked: '세션 차단됨', 'max-tokens': '한도 도달', question: '질문' },
        tokens: { title: '세션 제목', label: '완료 라벨', duration: '소요 시간', usage: '소모', error: '오류', cache: '캐시 히트', tps: '속도 TPS', image: '이미지', icon: '아이콘', audio: '오디오', question: '질문' },
        samples: { title: '예시 세션', label: '세션 완료', duration: '12초', usage: '1,240 입력 / 3,560 출력', error: '연결 시간 초과', cache: '96.5%', tps: '92 tok/s', image: '[이미지]', icon: '[아이콘]', audio: '[오디오]', question: '보고서 생성을 계속할까요?' },
        imagePickTitle: '로컬 이미지 선택(알림용으로 자동 압축)', iconPickTitle: '로컬 이미지 선택(알림 아이콘용으로 자동 압축)', audioPickTitle: '로컬 오디오 파일 선택(이 상태의 알림음으로 사용)', imageFailed: '이미지를 읽지 못했습니다', audioFailed: '오디오를 읽지 못했습니다',
        audioTooLarge: '오디오 파일이 약 {kb} KB입니다. 설정 파일에 그대로 저장되어 알림마다 로드됩니다. 계속할까요?',
        volume: '볼륨', volumeTest: '미리듣기', volumeStop: '정지', audioPreview: '이 알림음 미리듣기',
        maxDuration: '길이', maxDurationUnit: '초', maxDurationHint: '0 = 제한 없음(기본); 초과 시 0.5초 볼륨 페이드아웃 후 정지',
        audioGroup: '오디오',
        imageGroup: '이미지',
        bellTitle: '세션 완료 알림 설정 열기', close: '닫기',
        presetSound: '기본 제공 알림음', globalAudio: '전역 알림음', globalAudioAdd: '오디오 추가', globalAudioReplace: '교체', globalAudioPickTitle: '로컬 오디오 파일 선택(전역 알림음으로 사용)',
        clearMedia: '지우기',
        mediaNote: '로컬 업로드는 자동 처리됩니다: 큰 이미지는 알림 표시 비율 16:9(512×288) 중앙 크롭, 아이콘은 1:1 정사각(128×128). 크롭 후 모습이 그대로 알림에 표시됩니다',
        presets: { custom: '사용자 지정 프리셋', unnamed: '이름 없는 프리셋', default: '기본', kaomoji: '카오모지', felyne: '아이루', neko: '네코무스메', deepseekChan: 'DeepSeek짱' },
        placeholder: '비우면 기본 문구 사용',
        insertInfo: '＋ 정보 삽입', insertTitle: '커서 위치에 정보 삽입', sendTestTitle: '테스트 알림 보내기 (현재 템플릿으로 렌더링)',
        skipSubagents: '하위 에이전트 세션 건너뛰기',
        pushDual: '시스템 + 페이지 내', pushSystem: '시스템만', pushToast: '페이지 내만', pushOff: '알림 안 함',
        pushModeBlur: '비포커스 시', pushModeFocus: '포커스 시',
        imageUrl: '알림 이미지', iconUrl: '알림 아이콘',
        discard: '포기', save: '저장', saving: '저장 중…', saved: '저장됨 ✓ · 새로고침 후 적용', customDeleteConfirm: '이 사용자 지정 프리셋을 삭제할까요? 이 작업은 되돌릴 수 없습니다.', presetDeletedKeepApplied: '적용된 구성에는 영향이 없습니다. 기본값으로 되돌리려면 「초기화」를 클릭하세요', presetNameExists: '같은 이름의 프리셋이 이미 있습니다. 다른 이름을 사용하세요', saveDuringEdit: '저장되었지만, 저장 중에 새로 수정된 내용이 있어 아직 저장되지 않았습니다.', noChange: '현재 설정이 기본값과 동일합니다. 저장할 필요가 없습니다', saveFailed: '저장 실패: ', refresh: '새로고침', reset: '초기화', resetDone: '기본값으로 초기화됨 ✓ · 새로고침 후 적용',
        permTitle: '알림 권한', permGranted: '허용됨: 시스템 알림 사용 가능', permDefault: '아직 허용되지 않음', permDenied: '브라우저에서 차단됨', permUnsupported: '이 환경에서는 시스템 알림을 사용할 수 없음',
        permDefaultHint: '「권한 요청」클릭. 브라우저에 확인이 없으면 주소 표시줄 권한 아이콘에서 수동 허용', permDeniedHint: '이 사이트의 알림이 차단되었습니다: 주소 표시줄 왼쪽 권한 아이콘 → 사이트 설정 → 알림 → 허용 후 새로고침', permUnsupportedHint: '시스템 알림은 HTTPS 또는 localhost가 필요합니다. 「페이지 내만」사용 권장', permRequest: '권한 요청',
        saveAs: '추가', rename: '이름 변경', update: '수정', remove: '삭제', presetNamePlaceholder: '프리셋 이름', confirm: '확인', cancel: '취소', customSaved: '사용자 지정 프리셋 저장됨', customUpdated: '사용자 지정 프리셋 업데이트됨', customDeleted: '사용자 지정 프리셋 삭제됨', saveAsTitle: '현재 구성을 사용자 지정 프리셋으로 저장', renameTitle: '현재 사용자 지정 프리셋 이름 변경', updateTitle: '현재 사용자 지정 프리셋 업데이트', removeTitle: '현재 사용자 지정 프리셋 삭제', fromPreset: '출처: ', modifiedSuffix: ' · 수정됨',
      presetNameRequired: '프리셋 이름을 입력하세요',
      loading: '불러오는 중…', unavailable: '사용 불가(호스트에 네임스페이스 미등록)',
      },
    }

    /** 取当前语言的文案表（未知语言回落 zh）。 */
    function tOf(lang) {
      return I18N[lang] || I18N.zh
    }
    var TOAST_TTL_MS = 10000
    var TOAST_MAX = 3 // 同时保留的 toast 上限：超出则移除最旧（新弹窗永远可见）
    var permissionRequested = false // 每页加载只发起一次授权请求（后续完成事件不再触发询问）

    exports.apply = function apply(ctx) {
      var list = ctx.sessions.list
      var notifyScope = null
      try { notifyScope = bindSettingsScope(ctx) } catch (e) { /* 无设置作用域时用默认 */ }
      var prevRunning = new Map() // sessionId -> 上次观测的 running 位
      var seenNotices = new Map() // sessionId -> 已处理的最新完成投影 seq（首次只建基线，不补弹旧完成）
      var pushedQuestions = new Map() // sessionId -> 已推送的提问 callId（避免同一问题重复推送）
      var pushedApprovals = new Map() // sessionId -> 已推送的审批片段（信号来源标记，避免重复推送）
      var uiPending = null // uiSession.pendingInteractions（可选服务，ctx.get 取到才赋值；缺席保持 null）
      var primed = false // 首次观测只记录基线（已在 idle 的会话不补发），与官方 sidebar 提醒同策略
      var retryTimers = new Map() // sessionId -> 等待旧版正文的定时器

      function cancelRetry(id) {
        if (!retryTimers.has(id)) return
        clearTimeout(retryTimers.get(id))
        retryTimers.delete(id)
      }
      var debugHook = null // window.__dsch_notify_debug 引用（卸载时按引用删除，防闭包泄漏）

      try {
        console.log('[' + PLUGIN_TAG + '-client] active, watching session activity for completion pushes')
      } catch (e) { /* noop */ }

      /** 是否跳过子代理会话：读设置文档 skipSubagents（面板复选框保存的值），缺省/异常按 true 处理。 */
      function subagentSkipped() {
        try {
          var st = scopeValue(notifyScope)
          return !(st && typeof st.skipSubagents === 'boolean') ? true : st.skipSubagents
        } catch (e) { return true }
      }

      /** 新宿主完成投影：仅含原始完成事实 + seq 一次性令牌，不再携带渲染后的系统消息。 */
      function isProjectedCompletion(pv) {
        return !!(pv && typeof pv === 'object' && typeof pv.seq === 'number' && pv.seq >= -1 && typeof pv.kind === 'string')
      }

      /** 取该会话可用的全部投影值（含 tokenUsage/sessionStats/title，用于与状态栏同口径渲染）。 */
      function allProjectionValues(id, s, snap) {
        var out = {}
        try {
          if (s && s.projectionValues && typeof s.projectionValues === 'object') {
            var keys = Object.keys(s.projectionValues)
            for (var i = 0; i < keys.length; i++) out[keys[i]] = s.projectionValues[keys[i]]
          }
        } catch (e) { /* 摘要缺失时仍可走官方投影表 */ }
        try {
          var short = snap && snap.projectionsBySession && snap.projectionsBySession[id]
          var full = short && short.values
          if (full && typeof full === 'object') {
            var fkeys = Object.keys(full)
            for (var j = 0; j < fkeys.length; j++) out[fkeys[j]] = full[fkeys[j]]
          }
        } catch (e) { /* 老宿主无 projectionsBySession：回退到摘要/单轮用量估算 */ }
        return out
      }

      /**
       * 新链路：完成投影 seq 变化即触发（无需等 running 边沿）。
       * 先用当前已保存设置渲染标题/正文/媒体标签，再把官方 cached-rate/tok/s 并入；
       * 整个链路不读取也不写入任何模型上下文。
       */
      function pushProjectedCompletion(id, s, snap, pv) {
        if ((pv.subagent === true || s.origin === 'subagent') && subagentSkipped()) return
        var mode = pushModeOf()
        if (mode === 'off') {
          log('completion suppressed (this focus state is set to off): ' + id)
          return
        }
        var st = scopeValue(notifyScope) || {}
        var official = allProjectionValues(id, s, snap)
        var rendered = COMPLETION_RENDER.render(pv, st, s, official)
        var media = mediaOf(rendered.kind, currentVolume())
        // 模板里的 {audio} 是开关：未插入时该状态的自定义音频不生效，只回落到全局提示音。
        if (rendered.tags && rendered.tags.audio === false) media.audioData = media.globalAudio
        log('completion push (projection): ' + id + ' seq=' + pv.seq + ' kind=' + rendered.kind)
        notifyUser(rendered.title, rendered.text, mode, media)
      }

      function onSnapshot() {
        var snap = list.getSnapshot()
        if (!snap || typeof snap.byId !== 'object' || snap.byId === null) return
        var entries = Object.keys(snap.byId)
        for (var i = 0; i < entries.length; i++) {
          var id = entries[i]
          var s = snap.byId[id]
          if (!s) continue
          var pv = null
          try { pv = s.projectionValues && s.projectionValues[NOTICE_PROJECTION_KEY] } catch (e) { pv = null }
          var projected = isProjectedCompletion(pv) ? pv : null
          var was = prevRunning.get(id)
          var ended = primed && was === true && s.running === false
          if (projected !== null) {
            var token = projected.seq
            var previous = seenNotices.get(id)
            // 首次投影可能与结束边沿同时到达，也可能在旧版轮询期间才到达。
            var pending = retryTimers.has(id)
            cancelRetry(id)
            if (previous === undefined || token > previous) {
              seenNotices.set(id, token)
              if (token >= 0 && (previous !== undefined || ended || pending)) {
                try { pushProjectedCompletion(id, s, snap, projected) } catch (e) {
                  log('completion push failed: ' + (e && e.message ? e.message : e))
                }
              }
            }
          }
          if (typeof s.running !== 'boolean') continue
          prevRunning.set(id, s.running)
          // 提问推送不依赖 running 边沿：页面加载时已有 pending 问题也应立即提醒。
          checkQuestion(id, s)
          // 审批推送同口径：approval/asked 期间 running 仍为 true，不能走边沿检测。
          checkApproval(id, s)
          if (!primed) continue
          // 兼容旧宿主：没有新投影 seq 时仍以 running true → false 触发旧版正文读取。
          if (ended) {
            if (s.origin === 'subagent' && subagentSkipped()) continue // 子代理会话由父会话编排（可取消跳过）
            if (projected === null) pushCompletion(id, s)
          }
        }
        primed = true
      }

      /**
       * 提问推送：优先读会话投影里的 pending ask_user_question（含 5 语言默认/自定义
       * 标题与正文、问题全文）。同一轮提问只推一次；问题被 tool/result 或 turn/end
       * 清除后重置记录。
       *
       * 兜底：宿主投影是「tool/call → session-complete-notify-question」链路，部分
       * harness 版本（如 0.1.2）下该投影可能不到达客户端，或 ask_user_question 不再
       * 走 tool/call——此时完成通知尚有「会话事件窗口」可兜底，提问通知却无任何兜底，
       * 导致提问从不弹窗。而 harness 原生有独立于本插件投影的「待提问」交互标记
       * `pendingInteraction`（由 question/requested 帧驱动，即提问弹窗本体），任意
       * harness 版本都必发，故以其作第二触发源：投影缺失但存在待提问时也提醒一次，
       * 保证「提问时至少弹一个提示」。
       *
       * 去重：pushedQuestions 记「本会话当前是否已为该轮提问提醒过」，无论来自投影
       * 还是 pendingInteraction 兜底，一律只推一次；问题 resolved 后（两个信号都消失）
       * 清除记录，下个问题可再弹。避免投影先清除、pendingInteraction 仍挂着的瞬间
       * 误触发第二次（通用文案）提醒。
       */
      function checkQuestion(id, s) {
        if (s.origin === 'subagent' && subagentSkipped()) return // 子代理不能直接向人类提问（可取消跳过）
        var pv = null
        try {
          pv = s.projectionValues && s.projectionValues[QUESTION_PROJECTION_KEY]
        } catch (e) { /* 投影缺失 → 走 pendingInteraction 兜底 */ }
        var hasProjection = !!(pv && typeof pv === 'object' && pv.id && pv.text)
        var pending = s.pendingInteraction
        var hasPending = (pending === 'question' || pending === 'plan-review')
        var active = hasProjection || hasPending
        if (!active) {
          if (pushedQuestions.has(id)) pushedQuestions.delete(id)
          return
        }
        if (pushedQuestions.has(id)) return // 已为当前提问提醒过（投影/兜底二选一，不重复弹）
        var qMode = pushModeOf()
        // 该时机设为「不通知」：不推送、也不记去重——页面切到另一时机后同一次提问仍会提醒
        if (qMode === 'off') return
        pushedQuestions.set(id, true)
        if (hasProjection) {
          var name = s.displayTitle || s.title || id
          // 标题：宿主按 5 语言默认/自定义模板渲染（titleTemplates.question）；老宿主投影无 title 时回落「会话名 想问你」
          var title = (typeof pv.title === 'string' && pv.title.trim() !== '') ? (name ? name + ' · ' : '') + pv.title.trim() : (name ? name + ' 想问你' : '有新的提问')
          // 正文：宿主渲染（templates.question 或语言默认，含问题文本）；老宿主投影无 body 时回落原拼接
          var body = (typeof pv.body === 'string' && pv.body.trim() !== '') ? pv.body.trim() : ((name ? '会话「' + name + '」想问你：\n' : '') + pv.text)
          log('question push (projection): ' + id + ' ' + pv.id + ' ' + title)
          notifyUser(title, body, qMode, mediaOf('question', currentVolume()))
          return
        }
        // 兜底：宿主投影缺失，用 harness 原生「待提问」交互标记触发提醒。
        var fname = s.displayTitle || s.title || id
        var ftitle = fname ? (fname + ' · AI 正在向你提问') : 'AI 正在向你提问'
        var fbody = fname ? '会话「' + fname + '」正在等待你的回答，请前往查看。' : 'AI 正在向你提问，请前往查看。'
        log('question push (pendingInteraction fallback): ' + id + ' ' + pending)
        notifyUser(ftitle, fbody, qMode, mediaOf('question', currentVolume()))
      }

      /**
       * 审批推送（三信号优先级）：
       *  1. uiSession.pendingInteractions（harness 原生挂起交互，approval/asked 即注册、
       *     decided 即移除；仅部分宿主提供该服务，缺席时跳过——含 toolName/reason）；
       *  2. 宿主审批投影（approval/asked 时写入，title/body 宿主已渲染，含 toolName/reason）；
       *  3. 列表快照 pendingInteraction === 'approval'（各宿主通用的折叠字段）。
       * 同一会话的同一审批片段只推一次；审批结束（所有信号消失）后清除记录。
       */
      function approvalSignalOf(id, s) {
        try {
          var it = uiPending && uiPending.getSnapshot && uiPending.getSnapshot().get(id)
          if (it && it.kind === 'approval') return { source: 'uiPending', it: it }
        } catch (e) { /* 老宿主无 uiSession → 走后续信号 */ }
        try {
          var pv = s.projectionValues && s.projectionValues[APPROVAL_PROJECTION_KEY]
          if (pv && typeof pv === 'object' && pv.id) return { source: 'projection', pv: pv }
        } catch (e) { /* 投影缺失 → 走快照字段 */ }
        if (s.pendingInteraction === 'approval') return { source: 'snapshot' }
        return null
      }

      function checkApproval(id, s) {
        if (s.origin === 'subagent' && subagentSkipped()) return // 子代理审批由父会话编排（可取消跳过）
        var sig = approvalSignalOf(id, s)
        if (!sig) {
          if (pushedApprovals.has(id)) pushedApprovals.delete(id) // 审批结束，下个审批可再弹
          return
        }
        if (pushedApprovals.has(id)) return // 已为当前审批片段提醒过，不重复弹
        var aMode = pushModeOf()
        // 该时机设为「不通知」：不推送、也不记去重——页面切到另一时机后同一次审批仍会提醒
        if (aMode === 'off') return
        pushedApprovals.set(id, sig.source)
        var name = s.displayTitle || s.title || id
        var title
        var body
        if (sig.source === 'projection') {
          // 标题/正文：宿主已渲染（title 不含会话名，客户端与提问通道同口径拼 displayTitle）
          var pv = sig.pv
          title = (typeof pv.title === 'string' && pv.title.trim() !== '') ? (name ? name + ' · ' : '') + pv.title.trim() : (name ? name + ' 需要权限审批' : '需要权限审批')
          body = (typeof pv.body === 'string' && pv.body.trim() !== '') ? pv.body.trim() : (name ? '会话「' + name + '」正在等待权限审批。' : '正在等待权限审批。')
        } else {
          // uiPending / 快照兜底：PendingApproval 带 toolName 与可选 reason，客户端本地渲染
          var tool = sig.it && sig.it.toolName ? String(sig.it.toolName) : ''
          var reason = sig.it && typeof sig.it.reason === 'string' ? sig.it.reason.trim() : ''
          title = name ? (name + ' · 需要权限审批') : '需要权限审批'
          body = name ? ('会话「' + name + '」' + (tool ? '请求使用 ' + tool : '正在等待权限审批') + (reason ? '（原因：' + reason + '）' : '') + '，请前往审批。')
                      : ((tool ? '请求使用 ' + tool : '') + '正在等待权限审批，请前往查看。')
        }
        log('approval push (' + sig.source + '): ' + id + ' ' + title)
        notifyUser(title, body, aMode, mediaOf('approval', currentVolume()))
      }

      /**
       * 旧宿主兜底：仅在会话列表里没有新完成投影（无 seq 令牌）时，才按
       * running true→false 读取旧版已渲染投影或会话事件窗口的 notice 节点。
       * 新宿主不再写 notice 节点，也不会进入这条轮询路径。
       */
      function pushCompletion(id, s) {
        cancelRetry(id)
        // 该时机设为「不通知」：完成是边沿事件（running true→false），静默即不补发
        if (pushModeOf() === 'off') {
          log('completion suppressed (this focus state is set to off): ' + id)
          return
        }
        var name = s.displayTitle || s.title || id
        var cwdLine = workspaceLine(s)
        var start = Date.now()
        function attempt() {
          // 等待期间新投影（seq 令牌）到达：交给主链路，旧链路退出，避免重复提醒。
          try {
            var currentSnap = list.getSnapshot()
            var current = currentSnap && currentSnap.byId && currentSnap.byId[id]
            var currentPv = current && current.projectionValues && current.projectionValues[NOTICE_PROJECTION_KEY]
            if (isProjectedCompletion(currentPv)) { onSnapshot(); return }
          } catch (e) { /* 保持旧链路 */ }
          var proj = readNoticeAny(id)
          if (proj || Date.now() - start > 6000) {
            retryTimers.delete(id)
            var mkind = proj && proj.kind ? proj.kind : 'completed' // 本次完成的原因 → 按原因取自定义媒体/提示音
            var media = mediaOf(mkind, currentVolume())
            // 标签即开关：宿主下发「该原因模板里插了哪些媒体标签」。没插 {audio} = 内容没为该状态
            // 指定音频 → 回落到全局提示音（mediaOf 已把它算进 audioData，这里显式取回）；
            // 两者都没有才不播放。
            if (proj && proj.tags && proj.tags.audio === false) media.audioData = media.globalAudio
            var fallbackTitle = pushTitle(name, proj ? proj.title : '', '')
            var fallbackBody = (proj && proj.text) || ((cwdLine ? cwdLine + ' · ' : '') + '会话已结束，请点击查看。')
            notifyUser(fallbackTitle, fallbackBody, pushModeOf(), media)
            return
          }
          retryTimers.set(id, setTimeout(attempt, 400))
        }
        attempt()
      }

      /** 页面是否失焦：不可见（后台标签/最小化）或无焦点（其他窗口在前）都算失焦。 */
      function isBlurred() {
        try {
          if (typeof document === 'undefined') return false
          if (document.visibilityState === 'hidden') return true
          if (typeof document.hasFocus === 'function') return !document.hasFocus()
        } catch (e) { /* 环境不支持 → 视为聚焦 */ }
        return false
      }

      /** 当前页面状态下该走的推送通道。 */
      function pushModeOf() {
        var st = null
        try {
          if (notifyScope) {
            var snap = notifyScope.getSnapshot()
            if (snap && snap.value) st = snap.value
          }
        } catch (e) { /* 默认 */ }
        return effectiveModeOf(st, !isBlurred())
      }

      /** 通知媒体：iconUrl = 全局小图标 URL；iconData = 该原因上传的图标（icons[kind]，data URI）；
       *  imageData = 该原因上传的大图（images[kind]，data URI）；imageUrl = 全局大图 URL 兜底；
       *  audioData = 提示音（audios[kind] 优先，缺失时回落 globalAudio）；globalAudio 单独留一份，
       *  让调用方在「内容没插 {audio}」时能明确回落到它；volume = 提示音音量（0~1）；
       *  maxDuration = 提示音最长播放时长（秒，0 = 不限制，到点 0.5 秒淡出）。
       *  kind 缺失（投影降级）时只用全局 URL + 全局提示音。 */
      function mediaOf(kind, volume) {
        var out = { imageUrl: '', iconUrl: '', imageData: '', iconData: '', audioData: '', globalAudio: '', volume: typeof volume === 'number' ? volume : 1, maxDuration: currentMaxDuration() }
        try {
          if (notifyScope) {
            var st = notifyScope.getSnapshot()
            if (st && st.value) {
              out.imageUrl = String(st.value.imageUrl || '')
              out.iconUrl = String(st.value.iconUrl || '')
              var imgs = st.value.images
              if (kind && imgs && typeof imgs[kind] === 'string') out.imageData = imgs[kind]
              var ics = st.value.icons
              if (kind && ics && typeof ics[kind] === 'string') out.iconData = ics[kind]
              var aus = st.value.audios
              if (kind && aus && typeof aus[kind] === 'string') out.audioData = aus[kind]
              out.globalAudio = String(st.value.globalAudio || '')
              // 优先级：按原因的音频（= 内容里为这个状态指定的）> 全局提示音。
              if (!out.audioData) out.audioData = out.globalAudio
            }
          }
        } catch (e) { /* 默认 */ }
        return out
      }

      /** 当前生效的音量（0~1；未设置/越界回落默认；字符串容忍以兼容手工改过的设置文档）。 */
      function currentVolume() {
        try {
          if (notifyScope) {
            var snap = notifyScope.getSnapshot()
            var v = snap && snap.value ? snap.value.volume : undefined
            if (typeof v === 'string' && v.trim() !== '') v = Number(v)
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1) return v
          }
        } catch (e) { /* 默认 */ }
        return 0.6
      }

      /** 当前生效的最长播放时长（秒；未设置/<=0/非数 = 不限制）。字符串容忍以兼容手工改过的设置文档。 */
      function currentMaxDuration() {
        try {
          if (notifyScope) {
            var snap = notifyScope.getSnapshot()
            var v = snap && snap.value ? snap.value.maxDuration : undefined
            if (typeof v === 'string' && v.trim() !== '') v = Number(v)
            if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
          }
        } catch (e) { /* 默认 */ }
        return 0
      }

      /**
       * 推送标题：优先级——
       *  1. 宿主投影渲染好的该原因标题（projTitle，含 {title} 替换）；
       *  2. 用户全局 titleTemplate（{title} = 会话标题）；
       *  3. 默认「任务已完成」。
       * 无通知正文时（降级）附带完成标记 suffix。
       */
      function pushTitle(name, projTitle, suffix) {
        if (typeof projTitle === 'string' && projTitle.trim() !== '') return projTitle.trim() + (suffix || '')
        var tpl = '任务已完成'
        try {
          if (notifyScope) {
            var st = notifyScope.getSnapshot()
            if (st && st.value && typeof st.value.titleTemplate === 'string' && st.value.titleTemplate.trim() !== '') tpl = st.value.titleTemplate
          }
        } catch (e) { /* 默认 */ }
        // P1-5：与宿主 renderTitle 对齐——替换全部信息位，缺数据时替换为空串（剥除），避免 {duration} 等字面量泄漏到通知标题
        var out = String(tpl)
          .replace(/\{image\}/g, '').replace(/\{icon\}/g, '').replace(/\{label\}/g, '')
          .replaceAll('{title}', name)
          .replace(/\{duration\}/g, '').replace(/\{usage\}/g, '').replace(/\{error\}/g, '').replace(/\{cache\}/g, '').replace(/\{tps\}/g, '')
          .trim()
        if (out === '') out = '任务已完成'
        return out + (suffix || '')
      }

      /**
       * 读取旧宿主完成通知：返回 { text, title, kind, tags } | null。
       * 仅兼容旧版已渲染投影（对象 {kind,text,title,tags} 或旧字符串值），以及
       * 更老版本写入事件窗口的 notice 节点。新投影（含 seq）由主链路直接渲染，
       * 不经过这里。
       * kind 用于按原因取自定义媒体（`{image}` / `{icon}` / `{audio}` 对应的 images/icons/audios[kind]）；
       * tags 由宿主随通知下发「该原因模板里实际插了哪些媒体标签」，用于判断媒体是否生效
       * （提示音尤其依赖它：插入标签与选定音频是两个动作，中间可能被用户取消）——
       * 旧版宿主（无 tags）视为三项皆插，行为与修复前一致。
       * 旧版字符串投影与窗口降级路径拿不到 kind，按 completed 兜底（完成推送的默认原因）。
       */
      function readNoticeAny(id) {
        try {
          var snap = list.getSnapshot()
          var cur = snap && snap.byId && snap.byId[id]
          var pv = cur && cur.projectionValues && cur.projectionValues[NOTICE_PROJECTION_KEY]
          if (pv != null) {
            if (typeof pv === 'string' && pv.trim() !== '') return { text: pv, title: '', kind: 'completed', tags: DEFAULT_TAGS }
            if (typeof pv === 'object' && pv !== null) {
              var txt = typeof pv.text === 'string' ? pv.text : ''
              if (txt.trim() !== '') {
                return {
                  text: txt,
                  title: typeof pv.title === 'string' ? pv.title : '',
                  kind: typeof pv.kind === 'string' && pv.kind !== '' ? pv.kind : 'completed',
                  tags: (pv.tags && typeof pv.tags === 'object') ? pv.tags : DEFAULT_TAGS,
                }
              }
            }
          }
        } catch (e) { /* 投影缺失 → 走窗口路径 */ }
        var fallback = readNotice(id)
        return fallback ? { text: fallback, title: '', kind: 'completed', tags: DEFAULT_TAGS } : null
      }

      /** 从会话事件窗口找宿主写入的最新 notice 全文（kind=context + form=notice）。 */
      function readNotice(id) {
        try {
          var binding = ctx.sessions.binding(id)
          var session = binding && binding.session
          if (!session || typeof session.getSnapshot !== 'function') return null
          var snap = session.getSnapshot()
          var nodes = snap && snap.nodes
          if (!Array.isArray(nodes)) return null
          for (var i = nodes.length - 1; i >= 0; i--) {
            var node = nodes[i]
            if (!node || node.kind !== 'context' || node.form !== 'notice') continue
            var text = ''
            var blocks = node.content || []
            for (var j = 0; j < blocks.length; j++) {
              if (blocks[j] && blocks[j].type === 'text') text += blocks[j].text || ''
            }
            if (text) return text
          }
          return null
        } catch (e) {
          return null
        }
      }

      /** 工作区一行（取 cwd 最后一段）；无 cwd 返回空串。 */
      function workspaceLine(s) {
        if (!s.cwd) return ''
        var parts = String(s.cwd).split(/[\\/]/).filter(Boolean)
        return '工作区：' + (parts.length ? parts[parts.length - 1] : s.cwd)
      }

      onSnapshot()
      var dispose = list.subscribe(onSnapshot)
      // 审批可选信号源：uiSession.pendingInteractions（独立于列表快照，approval/asked
      // 即注册、decided 即移除）。用 ctx.get 可选查找而非 ctx.uiSession——动态客户端
      // 上下文只放行 inject 里声明过的服务，直接取未声明服务会被守卫拒绝；ctx.get
      // 是官方给出的可选读取口，服务缺席返回 undefined。订阅后任何挂起交互变化都会
      // 重跑 onSnapshot 全量扫描；缺席时审批退化为投影/快照信号。
      var disposeUiPending = null
      try {
        var uiSession = typeof ctx.get === 'function' ? ctx.get('uiSession') : undefined
        if (uiSession && uiSession.pendingInteractions && typeof uiSession.pendingInteractions.subscribe === 'function') {
          uiPending = uiSession.pendingInteractions
          disposeUiPending = uiPending.subscribe(function () { onSnapshot() })
        }
      } catch (e) { /* 宿主不提供 uiSession：审批退化为快照/投影信号 */ }

      // 设置卡片（官方设置面板各槽位）+ 侧边栏页脚铃铛入口（自绘浮层）
      try {
        var settingsCard = makeSettingsCard(require('react'), ctx)
        registerSettingsCard(ctx, settingsCard)
        registerFooterBell(ctx, settingsCard)
      } catch (e) {
        log('settings card registration failed: ' + (e && e.message ? e.message : e))
      }

      // 调试钩子（仅探针/排障用）：window.__dsch_notify_debug
      try {
        if (typeof window !== 'undefined') {
          debugHook = {
            readNotice: readNotice,
            /** 用当前已保存设置渲染一条原始完成载荷（排障/自动化断言，不触发通知）。 */
            renderCompletion: function (pv, session, official) {
              try {
                return JSON.stringify(COMPLETION_RENDER.render(pv || {}, scopeValue(notifyScope) || {}, session || {}, official || {}))
              } catch (e) {
                return JSON.stringify({ error: String(e && e.message ? e.message : e) })
              }
            },
            /** 查看各会话已处理的完成投影 seq 及其原始载荷。 */
            completionDebug: function () {
              try {
                var snap = list.getSnapshot()
                var byId = (snap && snap.byId) || {}
                var out = []
                Object.keys(byId).forEach(function (k) {
                  var s = byId[k]
                  var pv = null
                  try { pv = s.projectionValues && s.projectionValues[NOTICE_PROJECTION_KEY] } catch (e) { /* 缺失 */ }
                  out.push({
                    id: String(k).slice(0, 8),
                    running: s.running,
                    seenSeq: seenNotices.has(k) ? seenNotices.get(k) : null,
                    notice: isProjectedCompletion(pv) ? pv : null,
                  })
                })
                return JSON.stringify(out)
              } catch (e) {
                return JSON.stringify({ ok: false, reason: String(e && e.message ? e.message : e) })
              }
            },
            /**
             * 提示音探针：`alertAudio('play'|'stop'|'toggle'|'state', src, volume, maxSeconds)`
             * → 返回调用后的「当前播放音源」（'' = 未播放）。仅用于自动化测试/排障，
             * 断言播放/暂停图标与最长时长淡出的真实行为。
             */
            alertAudio: function (action, src, volume, maxSeconds) {
              try {
                if (action === 'play') playAlertSound(src, volume, maxSeconds)
                else if (action === 'toggle') toggleAlertSound(src, volume, maxSeconds)
                else if (action === 'stop') stopAlertSound(0)
                return playingAudioSrc()
              } catch (e) {
                return 'error: ' + (e && e.message ? e.message : e)
              }
            },
            /** 审批/提问链路探针：列出每个会话的 pendingInteraction 与两个投影的到达情况。 */
            approvalState: function () {
              try {
                var snap = list.getSnapshot()
                var byId = (snap && snap.byId) || {}
                var out = []
                var uiMap = null
                try { uiMap = uiPending && uiPending.getSnapshot ? uiPending.getSnapshot() : null } catch (e) { /* 老宿主 */ }
                Object.keys(byId).forEach(function (k) {
                  var s = byId[k]
                  var apv = null
                  var qpv = null
                  try { apv = s.projectionValues && s.projectionValues[APPROVAL_PROJECTION_KEY] } catch (e) { /* 缺失 */ }
                  try { qpv = s.projectionValues && s.projectionValues[QUESTION_PROJECTION_KEY] } catch (e) { /* 缺失 */ }
                  var uiIt = null
                  try { uiIt = uiMap && uiMap.get ? uiMap.get(k) : null } catch (e) { /* 缺失 */ }
                  out.push({
                    id: String(k).slice(0, 8),
                    title: s.displayTitle || s.title || '',
                    origin: s.origin,
                    running: s.running,
                    pending: s.pendingInteraction || null,
                    uiPending: uiIt && uiIt.kind ? uiIt.kind + (uiIt.toolName ? '/' + uiIt.toolName : '') : null,
                    approvalProj: apv && apv.id ? String(apv.id).slice(0, 8) + '/' + (apv.toolName || '') : null,
                    questionProj: qpv && qpv.id ? String(qpv.id).slice(0, 8) : null,
                  })
                })
                return JSON.stringify(out)
              } catch (e) {
                return JSON.stringify({ ok: false, reason: String(e && e.message) })
              }
            },
            snapshotDebug: function (id) {
              try {
                var binding = ctx.sessions.binding(id)
                var session = binding && binding.session
                if (!session || typeof session.getSnapshot !== 'function') return JSON.stringify({ ok: false, reason: 'no session face' })
                var snap = session.getSnapshot()
                var nodes = Array.isArray(snap && snap.nodes) ? snap.nodes : []
                var tail = nodes.slice(-8).map(function (n) { return (n && n.kind) + (n && n.form ? ':' + n.form : '') })
                var notices = nodes.filter(function (n) { return n && n.kind === 'context' && n.form === 'notice' })
                return JSON.stringify({ ok: true, nodes: nodes.length, tail: tail, notices: notices.length, lastNotice: notices.length ? (notices[notices.length - 1].content || []).map(function (b) { return b.text || '' }).join('').slice(0, 200) : null })
              } catch (e) {
                return JSON.stringify({ ok: false, reason: String(e && e.message) })
              }
            },
          }
          window.__dsch_notify_debug = debugHook
        }
      } catch (e) { /* noop */ }

      // 卸载清理（Cordis 教程第 2 章生命周期纪律）：取消会话订阅、清除正文轮询
      // 定时器（不在已拆 fiber 上继续弹通知）、按引用删除调试钩子（防闭包持有
      // ctx/list 泄漏）、移除页内 toast 容器。settings 卡片为 slot 托管 effect，
      // 自定义预设存于 localStorage（用户数据），两者卸载时均保留。
      function cleanup() {
        try { dispose() } catch (e) { /* 订阅已取消则忽略 */ }
        if (disposeUiPending !== null) {
          try { disposeUiPending() } catch (e) { /* 订阅已取消则忽略 */ }
          disposeUiPending = null
        }
        retryTimers.forEach(function (timer) { clearTimeout(timer) })
        retryTimers.clear()
        try {
          if (typeof window !== 'undefined' && window.__dsch_notify_debug === debugHook) {
            delete window.__dsch_notify_debug
          }
        } catch (e) { /* noop */ }
        try {
          if (typeof document !== 'undefined') {
            var toastRoot = document.querySelector('[data-dsh-notify-root]')
            if (toastRoot) toastRoot.remove()
          }
        } catch (e) { /* noop */ }
        // 提示音：释放解码缓存（每首 AudioBuffer 可达数百 KB）并关闭 AudioContext，
        // 避免热重载/卸载后音频解码结果常驻内存。
        try {
          stopAlertSound(0) // 正在试听的提示音随卸载停下，不留残响
          audioSubs = [] // 订阅者（面板）随宿主卸载一并作废
          audioBufCache.clear()
          if (audioCtx && typeof audioCtx.close === 'function') audioCtx.close()
          audioCtx = null
        } catch (e) { /* noop */ }
        log('unloaded: subscription, retry timer, debug hook, toast root, audio cache released')
      }

      // 与宿主插件生命周期一致：ctx.effect 登记清理，fiber 卸载时释放。
      if (ctx.effect && typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return cleanup
        })
      } else {
        try {
          var oc = ((ctx.onDispose && ctx.onDispose(cleanup)) || undefined)
          void oc
        } catch (e) {
          /* 老接口缺失时仅内存泄漏，不影响功能 */
        }
      }
    }

    /**
     * 推送：按 pushMode 决定通道——
     *  - dual（默认）：系统通知（每次独立 tag，避免同 tag 替换/分组折叠导致后续弹窗不可见）+ 页内 toast 保底；
     *  - system：仅系统通知（QQ 浏览器等 Chromium 壳把 Notification 渲染成页内横幅时配合关闭 toast）；
     *  - toast：仅页内 toast（Chromium 壳浏览器推不了 Windows 通知时用——不再调用 Notification API，
     *    浏览器横幅/气泡不会出现，页内只有插件自己的小 toast）。
     * 通道前的「提示音」：media.audioData（该状态设置的自定义音频，仅当对应模板插了 {audio} 标签
     * 时才会被 mediaOf 带上）按 media.volume 播放一次——音量走 Web Audio GainNode
     * （HTMLAudioElement.volume 在部分环境只读，无法可靠控制音量）。
     */
    function notifyUser(title, body, pushMode, media) {
      if (pushMode === 'off') {
        log('suppressed (this focus state is set to off): ' + title)
        return
      }
      var mode = pushMode === 'system' || pushMode === 'toast' ? pushMode : 'dual'
      var send = mode === 'toast' ? null : function (silent) {
        showSystemNotification(title, body, media, silent)
      }
      if (media && media.audioData) playAlertSound(media.audioData, media.volume, media.maxDuration, send)
      else if (send) send(false)
      if (mode !== 'system') showToast(title, body)
    }

    function showSystemNotification(title, body, media, silent) {
      try {
        if (typeof Notification !== 'undefined') {
          if (Notification.permission === 'granted') {
            // 每次完成事件的独立 tag：不与前一次互相替换，也不被折叠成一个分组条目；
            // 自定义媒体：icon = 通知小图标（按原因 iconData 优先，其次全局 iconUrl；空 = 站点默认），
            // image = 通知卡片中的大图（按原因 imageData 优先，其次全局 imageUrl）
            var opts = { body: body, tag: PLUGIN_TAG + ':' + Date.now(), silent: silent }
            var mediaIcon = media ? (media.iconData || media.iconUrl || '') : ''
            if (mediaIcon) opts.icon = mediaIcon
            var mediaImg = media ? (media.imageData || media.imageUrl || '') : ''
            if (mediaImg) opts.image = mediaImg
            var n = new Notification(title, opts)
            try {
              n.onclick = function () { window.focus(); n.close() }
            } catch (e) { /* noop */ }
            log('notification shown: ' + title)
          } else if (Notification.permission === 'default') {
            if (!permissionRequested) {
              permissionRequested = true
              log('notification permission default, requesting…')
              var req = Notification.requestPermission()
              if (req && typeof req.then === 'function') {
                req.then(function (p) {
                  if (p === 'granted') log('notification permission granted (subsequent completions will use it)')
                  else log('notification permission ' + p + ', toast always shows')
                }).catch(function () { /* 权限拒绝 → toast 兜底 */ })
              }
            } else {
              log('notification permission still pending, toast only')
            }
          } else {
            log('notification permission denied, toast shows')
          }
        }
      } catch (e) { /* 环境不支持 Notification → toast 兜底 */ }
    }

    function log(message) {
      try { console.log('[' + PLUGIN_TAG + '-client] ' + message) } catch (e) { /* noop */ }
    }

    // ============ 自定义提示音播放（音量 / 最长时长可控 + 可停止 + 淡出） ============

    /** 音频上下文（懒建；用户手势内首次创建，随后通知里的播放不受自动播放策略限制）。 */
    var audioCtx = null
    /** 解码缓存：data URI → AudioBuffer（同一提示音反复播放不再重复解码）。 */
    var audioBufCache = new Map()
    /** 最长播放时长到点后的淡出时长（毫秒）——固定 0.5 秒。 */
    var FADE_OUT_MS = 500
    /** 当前播放会话：{ src, stop(fadeMs) }，null = 无播放。同一时刻只播一个提示音：
     *  「试听」再点一次即停（播放图标 ↔ 暂停图标的判据），新的播放会先掐掉上一个。 */
    var activePlay = null
    /** 播放态订阅者（设置面板：胶囊 ▶/⏸、「试听」↔「停止」随实际播放实时刷新）。 */
    var audioSubs = []

    /** 当前正在播放的提示音（data URI）；无播放 = 空串。 */
    function playingAudioSrc() {
      return activePlay ? activePlay.src : ''
    }

    function notifyAudioSubs() {
      var src = playingAudioSrc()
      var subs = audioSubs.slice() // 快照：订阅回调里可能退订
      for (var i = 0; i < subs.length; i++) {
        try { subs[i](src) } catch (e) { /* 面板已卸载等：忽略 */ }
      }
    }

    /** 订阅播放态变化（返回退订函数）——面板卸载时退订，避免持有已卸载组件的 setState。 */
    function subscribeAudioState(fn) {
      if (typeof fn !== 'function') return function () {}
      audioSubs.push(fn)
      return function () {
        var i = audioSubs.indexOf(fn)
        if (i >= 0) audioSubs.splice(i, 1)
      }
    }

    /** 停止播放（fadeMs 内淡出后停；0 = 立即停）。播放态**立刻**清空——UI 即时回到「未播放」。
     *  @returns {boolean} 是否真的停掉了一个播放 */
    function stopAlertSound(fadeMs) {
      var session = activePlay
      if (!session) return false
      activePlay = null
      notifyAudioSubs()
      try { session.stop(fadeMs) } catch (e) { /* noop */ }
      session.report(true) // 主动停止或被新提醒替换，不补响系统音
      return true
    }

    /** 播放 / 停止切换：同一个提示音再点一次即停止（胶囊按钮与音量行「试听/停止」共用）。
     *  @returns {boolean} 切换后是否处于播放中 */
    function toggleAlertSound(dataUri, volume, maxSeconds) {
      if (typeof dataUri !== 'string' || dataUri === '') return false
      if (activePlay && activePlay.src === dataUri) { stopAlertSound(0); return false }
      playAlertSound(dataUri, volume, maxSeconds)
      return true
    }

    /** 最长播放时长规整：<=0 / 非数值 / NaN = 不限制（返回 0）。 */
    function normalizeMaxSeconds(value) {
      var v = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
      return (typeof v === 'number' && Number.isFinite(v) && v > 0) ? v : 0
    }

    /** 回退通道（HTMLAudioElement）的淡出：setInterval 分步降 volume，到 0 后 pause。
     *  （当前只有「立即停止」在用——fadeMs = 0 时等价于 pause；保留淡出能力以便需要时平滑收尾。） */
    function fadeAudioElementOut(el, fadeMs) {
      var fade = (typeof fadeMs === 'number' && fadeMs > 0) ? fadeMs : 0
      if (fade <= 0) {
        try { if (el && typeof el.pause === 'function') el.pause() } catch (e) { /* noop */ }
        return
      }
      var base = (typeof el.volume === 'number' && Number.isFinite(el.volume)) ? el.volume : 1
      var steps = 10
      var i = 0
      var timer = setInterval(function () {
        i += 1
        try { el.volume = Math.max(0, base * (1 - i / steps)) } catch (e) { /* noop */ }
        if (i >= steps) {
          clearInterval(timer)
          try { if (typeof el.pause === 'function') el.pause() } catch (e) { /* noop */ }
        }
      }, Math.max(16, fade / steps))
    }

    /** 懒建 AudioContext（浏览器不支持时返回 null，调用方回退 Audio 元素）。 */
    function getAudioCtx() {
      if (audioCtx) return audioCtx
      try {
        var Ctor = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext)
        if (!Ctor) return null
        audioCtx = new Ctor()
      } catch (e) { audioCtx = null }
      return audioCtx
    }

    /** 在用户手势内解锁音频上下文：suspended 状态在非手势时 resume() 不会被兑现，
     *  故面板里点「试听」/胶囊 ▶ 时顺手 resume 一次，之后通知里的播放即被允许。 */
    function unlockAudio() {
      try {
        var ac = getAudioCtx()
        if (ac && ac.state === 'suspended' && typeof ac.resume === 'function') {
          var p = ac.resume()
          if (p && typeof p.catch === 'function') p.catch(function () { /* 忽略 */ })
        }
      } catch (e) { /* noop */ }
    }

    /** 回退通道：HTMLAudioElement（无 Web Audio 时；音量仅能尽力设置）。
     *  @param {{src: string}} session - 已登记的播放会话（本函数补上它的 stop 实现）
     *  @param {number} maxSeconds - 最长播放时长（0 = 不限制） */
    function playWithAudioElement(session, dataUri, volume, maxSeconds) {
      if (activePlay !== session) return // 已被停止 / 被新的播放替换
      try {
        var el = new Audio(dataUri)
        el.volume = Math.max(0, Math.min(1, volume))
        var max = normalizeMaxSeconds(maxSeconds)
        var timer = null
        var endSession = function () {
          if (timer !== null) { clearTimeout(timer); timer = null }
          if (activePlay === session) { activePlay = null; notifyAudioSubs() }
        }
        session.stop = function (fadeMs) {
          if (timer !== null) { clearTimeout(timer); timer = null }
          fadeAudioElementOut(el, fadeMs)
        }
        try { el.onended = endSession } catch (e) { /* noop */ }
        var pr = el.play()
        if (pr && typeof pr.then === 'function') {
          pr.then(function () { session.report(true) }, function () {
            endSession()
            session.report(false)
            log('alert sound playback rejected')
          })
        } else session.report(true)
        // 最长播放时长：到点仍未播完 → 0.5 秒淡出后停（与 Web Audio 通道同口径）
        if (max > 0) {
          timer = setTimeout(function () {
            timer = setTimeout(endSession, FADE_OUT_MS)
            fadeAudioElementOut(el, FADE_OUT_MS)
          }, max * 1000)
        }
        log('alert sound requested (Audio element, volume ' + el.volume + ')')
      } catch (e) {
        session.report(false)
        log('alert sound failed: ' + (e && e.message ? e.message : e))
        if (activePlay === session) { activePlay = null; notifyAudioSubs() }
      }
    }

    /**
     * 播放提示音（**可停止**）：Web Audio（GainNode 控制音量，最可靠）优先，失败/不支持时回退 Audio 元素。
     * 全程 try/catch——提示音是尽力而为，绝不打断通知链路。
     * 同一时刻只播一个：调用即登记播放会话（解码是异步的，期间再点一下也能立刻停掉，
     * 否则会叠着播第二遍），并掐掉上一个。
     * @param {string} dataUri - 音频 data URI（设置面板上传的本地文件）
     * @param {number} [volume] - 0~1
     * @param {number} [maxSeconds] - 最长播放时长（秒）；>0 时到点做 0.5 秒音量淡出，0/缺省 = 不限制
     */
    function playAlertSound(dataUri, volume, maxSeconds, onReady) {
      if (typeof dataUri !== 'string' || dataUri === '') { if (onReady) onReady(false); return }
      var vol = (typeof volume === 'number' && Number.isFinite(volume)) ? Math.max(0, Math.min(1, volume)) : 1
      var max = normalizeMaxSeconds(maxSeconds)
      if (vol === 0) {
        log('alert sound skipped (volume 0)')
        if (onReady) onReady(true)
        return
      }
      stopAlertSound(0) // 同一时刻只播一个：新的播放先掐掉上一个
      // 先登记会话（解码完成前就已是「播放中」）：UI 立刻变暂停图标，再点一次可立即停止
      var session = { src: dataUri, stop: function () { /* 由具体通道补上实现 */ } }
      // 系统横幅只发一次。启动超时先取消迟到的音频，再交给系统发声。
      var deadline = null
      session.report = function (silent) {
        if (!onReady) return
        clearTimeout(deadline)
        var send = onReady
        onReady = null
        send(silent)
      }
      if (onReady) deadline = setTimeout(function () {
        session.report(false)
        if (activePlay === session) stopAlertSound(0)
      }, 1200)
      activePlay = session
      notifyAudioSubs()
      unlockAudio() // 用户手势内点过试听时上下文已 running；未点过则尽力解锁
      var ac = getAudioCtx()
      if (!ac) { playWithAudioElement(session, dataUri, vol, max); return }
      var cached = audioBufCache.get(dataUri)
      try {
        if (cached) { startSource(session, ac, cached, vol, max); return }
        if (typeof ac.decodeAudioData !== 'function') { playWithAudioElement(session, dataUri, vol, max); return }
        // decodeAudioData：新浏览器返回 Promise，老实现走回调；两种形态都兼容（必须在 try 内
        // 调用——老实现收到多余的回调参数时可能同步抛错）。回调与 Promise 可能同时到达，
        // 用 handled 保证只播一次。
        var handled = false
        var fallback = function () {
          if (handled) return
          handled = true
          playWithAudioElement(session, dataUri, vol, max)
        }
        var p = ac.decodeAudioData.call(ac, base64ToArrayBuffer(dataUri), function (buf) {
          if (handled || !buf) return
          handled = true
          audioBufCache.set(dataUri, buf)
          startSource(session, ac, buf, vol, max)
        }, fallback)
        if (p && typeof p.then === 'function') {
          p.then(function (buf) {
            if (handled || !buf) return
            handled = true
            audioBufCache.set(dataUri, buf)
            startSource(session, ac, buf, vol, max)
          }).catch(fallback)
        }
      } catch (e) {
        log('alert sound failed: ' + (e && e.message ? e.message : e))
        playWithAudioElement(session, dataUri, vol, max)
      }
    }

    /** 播放已解码的音频缓冲：音量用 GainNode（0~1 线性增益）。
     *  最长播放时长到点（音频仍未播完）→ 0.5 秒音量淡出后停止。
     *  @param {{src: string, stop: Function}} session - 播放会话（本函数补上它的 stop 实现） */
    function startSource(session, ac, buffer, vol, max) {
      if (activePlay !== session) return // 解码期间已被停止 / 被新的播放替换
      if (ac.state && ac.state !== 'running') {
        playWithAudioElement(session, session.src, vol, max)
        return
      }
      try {
        var now0 = (typeof ac.currentTime === 'number' && Number.isFinite(ac.currentTime)) ? ac.currentTime : 0
        var gain = ac.createGain()
        gain.gain.value = vol
        var src = ac.createBufferSource()
        src.buffer = buffer
        src.connect(gain)
        gain.connect(ac.destination)
        var timer = null
        var endSession = function () {
          if (timer !== null) { clearTimeout(timer); timer = null }
          if (activePlay === session) { activePlay = null; notifyAudioSubs() }
        }
        session.stop = function (fadeMs) {
          if (timer !== null) { clearTimeout(timer); timer = null }
          var ms = (typeof fadeMs === 'number' && fadeMs > 0) ? fadeMs : 0
          var now = (typeof ac.currentTime === 'number' && Number.isFinite(ac.currentTime)) ? ac.currentTime : 0
          try {
            if (ms > 0) {
              // 先锁定当前增益（可能正处在「最长时长」的淡出中途）再线性降到 0，避免音量回跳
              try { gain.gain.cancelScheduledValues(now) } catch (e) { /* noop */ }
              try { gain.gain.setValueAtTime(gain.gain.value, now) } catch (e) { /* noop */ }
              try { gain.gain.linearRampToValueAtTime(0, now + ms / 1000) } catch (e) { /* noop */ }
            } else {
              try { gain.gain.value = 0 } catch (e) { /* noop */ }
            }
            src.stop(now + ms / 1000)
          } catch (e) {
            try { src.stop() } catch (e2) { /* noop */ }
          }
        }
        // 自然播完 / 定时停止到点 → 清播放态（UI 回到播放图标）
        try { src.onended = endSession } catch (e) { /* noop */ }
        src.start(0)
        session.started = true
        session.report(true)
        // 最长播放时长：>0 时到点若仍在播 → 0.5 秒音量淡出后停止（0 = 不限制）。
        // 已知音频总时长且不超上限 → 让它自然播完，不必排淡出。
        var total = (buffer && typeof buffer.duration === 'number' && Number.isFinite(buffer.duration)) ? buffer.duration : 0
        if (max > 0 && (!(total > 0) || total > max)) {
          var fadeAt = now0 + max
          var endAt = fadeAt + FADE_OUT_MS / 1000
          try { gain.gain.setValueAtTime(vol, fadeAt) } catch (e) { /* noop */ }
          try { gain.gain.linearRampToValueAtTime(0, endAt) } catch (e) { /* noop */ }
          try { src.stop(endAt) } catch (e) { /* noop */ }
          // 兜底清态（onended 在个别实现里不触发 / 被掐掉）
          timer = setTimeout(endSession, (max + FADE_OUT_MS / 1000) * 1000 + 30)
        }
        log('alert sound played (volume ' + vol + (max > 0 ? ', max ' + max + 's + ' + FADE_OUT_MS + 'ms fade' : '') + ')')
      } catch (e) {
        log('Web Audio failed: ' + (e && e.message ? e.message : e))
        if (!session.started) playWithAudioElement(session, session.src, vol, max)
      }
    }

    /** data URI → ArrayBuffer（decodeAudioData 需要二进制）。base64 走 atob，URL 编码走 decodeURIComponent。 */
    function base64ToArrayBuffer(dataUri) {
      var comma = String(dataUri).indexOf(',')
      if (comma < 0) throw new Error('bad audio data uri')
      var meta = String(dataUri).slice(0, comma)
      var payload = String(dataUri).slice(comma + 1)
      var bin
      if (meta.indexOf('base64') >= 0) bin = atob(payload)
      else bin = decodeURIComponent(payload)
      var buf = new Uint8Array(bin.length)
      for (var i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i) & 0xff
      return buf.buffer
    }

    /** 旧宿主兜底：投影缺 tags（0.1.x 老宿主）时视为三项媒体标签皆插——与升级前的行为一致，
     *  即「设置文档里有媒体数据就照发」，不会因为拿不到标签信息而让老用户的图片/提示音失效。 */
    var DEFAULT_TAGS = { image: true, icon: true, audio: true }

    /** 页内浮动 toast（零依赖，右下角，点击关闭，10 秒自动消失）。 */
    function showToast(title, body) {
      if (typeof document === 'undefined') return
      try {
        var root = document.querySelector('[data-dsh-notify-root]')
        if (!root) {
          root = document.createElement('div')
          root.setAttribute('data-dsh-notify-root', '')
          root.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;display:flex;flex-direction:column;gap:8px;pointer-events:none;font-family:system-ui,sans-serif'
          document.body.appendChild(root)
        }
        var el = document.createElement('div')
        el.style.cssText = 'pointer-events:auto;cursor:pointer;background:rgba(28,30,38,0.96);color:#f5f6f8;padding:10px 14px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,0.35);max-width:340px;min-width:220px;opacity:0;transform:translateY(8px);transition:opacity 0.2s,transform 0.2s'
        var t1 = document.createElement('div')
        t1.textContent = title
        t1.style.cssText = 'font-size:13px;font-weight:600;line-height:1.5'
        var t2 = document.createElement('div')
        t2.textContent = body
        t2.style.cssText = 'font-size:12px;line-height:1.5;opacity:0.8;margin-top:2px'
        el.appendChild(t1)
        el.appendChild(t2)
        var close = function () { el.remove() }
        el.addEventListener('click', close)
        // 上限：移除最旧 toast，保证新弹窗始终可见（不被堆叠遮挡/顶出屏幕）
        while (root.children.length >= TOAST_MAX) root.firstChild.remove()
        root.appendChild(el)
        requestAnimationFrame(function () {
          el.style.opacity = '1'
          el.style.transform = 'translateY(0)'
        })
        setTimeout(close, TOAST_TTL_MS)
      } catch (e) { /* DOM 不可用时放弃 */ }
    }

    // ============ 设置卡片：官方「设置 → 插件」面板 ============

    var REASON_FIELDS = ['completed', 'error', 'aborted', 'blocked', 'max-tokens', 'question']
    var REASON_LABELS = { completed: '完成', error: '出错', aborted: '中止', blocked: '阻塞', 'max-tokens': '输出上限', question: '提问' }

    /**
     * 注册设置卡片：settings.plugin.item（keyed，key = 宿主注册的 settings 命名空间）。
     * 面板按命名空间枚举（宿主注册后自动出现），卡片负责表单与保存。
     */
    /** 合法推送通道：off=不通知（该时机完全静默）；dual=系统通知+页内提示；system=仅系统通知；toast=仅页内提示。 */
    var PUSH_MODES = ['off', 'dual', 'system', 'toast']

    /** 老配置迁移兜底：pushModeBlur/pushModeFocus 未设置时沿用旧版单一通道 pushMode。 */
    function legacyModeOf(st) {
      return st && PUSH_MODES.indexOf(st.pushMode) >= 0 ? st.pushMode : 'dual'
    }

    /** 生效通道（设置面板展示与运行期共用）：按聚焦与否各取一路；未设置则沿用旧版通道。 */
    function effectiveModeOf(st, focused) {
      var v = st ? (focused ? st.pushModeFocus : st.pushModeBlur) : ''
      return PUSH_MODES.indexOf(v) >= 0 ? v : legacyModeOf(st)
    }

    /** 测试通知用的通道：优先聚焦那一路；它设为「不通知」时改用失焦那一路，都关则 dual（预览总有反馈）。 */
    function previewModeOf(st) {
      var f = effectiveModeOf(st, true)
      if (f !== 'off') return f
      var b = effectiveModeOf(st, false)
      return b === 'off' ? 'dual' : b
    }

    /**
     * 完成通知渲染器（与 core.js 的 buildNotice / renderTitle 保持同口径）。
     *
     * 宿主现在只下发原始完成载荷（turn/end.seq、kind、起止时间、用量、错误摘要、
     * 会话标题快照），不把语言/模板渲染进投影状态。这里在客户端用**当前已保存
     * 设置**渲染通知文案，再用宿主列表快照里的官方 tokenUsage/sessionStats 投影
     * 计算缓存率与 tok/s；官方投影缺席时回退到单轮用量估算。
     */
    var COMPLETION_RENDER = (function () {
      var LABELS = {
        zh: { completed: '会话已完成', aborted: '会话已中止', blocked: '会话被阻塞', error: '会话出错', 'max-tokens': '会话达到上限', interrupted: '会话已中断', generic: '会话已结束', sep: '：', dur: '用时', use: '消耗' },
        'zh-tw': { completed: '會話已完成', aborted: '會話已中止', blocked: '會話被阻塞', error: '會話出錯', 'max-tokens': '會話達到上限', interrupted: '會話已中斷', generic: '會話已結束', sep: '：', dur: '用時', use: '消耗' },
        en: { completed: 'Session completed', aborted: 'Session aborted', blocked: 'Session blocked', error: 'Session failed', 'max-tokens': 'Session hit the cap', interrupted: 'Session interrupted', generic: 'Session ended', sep: ': ', dur: 'took', use: 'used' },
        ja: { completed: 'セッション完了', aborted: 'セッション中止', blocked: 'セッションがブロックされました', error: 'セッションエラー', 'max-tokens': '上限に到達', interrupted: 'セッションが中断されました', generic: 'セッション終了', sep: '：', dur: '所要', use: '消費' },
        ko: { completed: '세션 완료', aborted: '세션 중단됨', blocked: '세션 차단됨', error: '세션 오류', 'max-tokens': '한도 도달', interrupted: '세션 중단됨', generic: '세션 종료', sep: ': ', dur: '소요', use: '소모' },
      }
      var DEFAULT_TITLES = {
        zh: { completed: '任务已完成', aborted: '任务已中止', blocked: '任务被阻塞', error: '任务出错', 'max-tokens': '任务达到上限', question: 'AI 正在向你提问' },
        'zh-tw': { completed: '任務已完成', aborted: '任務已中止', blocked: '任務被阻塞', error: '任務出錯', 'max-tokens': '任務達到上限', question: 'AI 正在向你提問' },
        en: { completed: 'Task completed', aborted: 'Task aborted', blocked: 'Task blocked', error: 'Task failed', 'max-tokens': 'Task hit the cap', question: 'AI is asking you a question' },
        ja: { completed: 'タスク完了', aborted: 'タスク中止', blocked: 'タスクがブロックされました', error: 'タスクエラー', 'max-tokens': '上限に到達', question: 'AI からの質問が届きました' },
        ko: { completed: '작업 완료', aborted: '작업 중단됨', blocked: '작업 차단됨', error: '작업 오류', 'max-tokens': '한도 도달', question: 'AI가 질문했습니다' },
      }
      var DEFAULT_PHRASES = {
        zh: {
          completed: '会话{titleBlock}已完成，请点击查看。', aborted: '会话{titleBlock}已中止，请点击查看。', blocked: '会话{titleBlock}被阻塞，请点击查看。',
          error: '会话{titleBlock}出错，请点击查看。', 'max-tokens': '会话{titleBlock}达到上限，请点击查看。', generic: '会话{titleBlock}已结束，请点击查看。',
        },
        'zh-tw': {
          completed: '會話{titleBlock}已完成，請點擊查看。', aborted: '會話{titleBlock}已中止，請點擊查看。', blocked: '會話{titleBlock}被阻塞，請點擊查看。',
          error: '會話{titleBlock}出錯，請點擊查看。', 'max-tokens': '會話{titleBlock}達到上限，請點擊查看。', generic: '會話{titleBlock}已結束，請點擊查看。',
        },
        en: {
          completed: 'Session {titleBlock} completed. Click to view.', aborted: 'Session {titleBlock} aborted. Click to view.', blocked: 'Session {titleBlock} blocked. Click to view.',
          error: 'Session {titleBlock} failed. Click to view.', 'max-tokens': 'Session {titleBlock} hit the cap. Click to view.', generic: 'Session {titleBlock} ended. Click to view.',
        },
        ja: {
          completed: 'セッション{titleBlock}完了。クリックして表示。', aborted: 'セッション{titleBlock}中止。クリックして表示。', blocked: 'セッション{titleBlock}がブロックされました。クリックして表示。',
          error: 'セッション{titleBlock}エラー。クリックして表示。', 'max-tokens': 'セッション{titleBlock}上限に到達。クリックして表示。', generic: 'セッション{titleBlock}終了。クリックして表示。',
        },
        ko: {
          completed: '세션{titleBlock} 완료. 클릭하여 확인.', aborted: '세션{titleBlock} 중단됨. 클릭하여 확인.', blocked: '세션{titleBlock} 차단됨. 클릭하여 확인.',
          error: '세션{titleBlock} 오류. 클릭하여 확인.', 'max-tokens': '세션{titleBlock} 한도 도달. 클릭하여 확인.', generic: '세션{titleBlock} 종료. 클릭하여 확인.',
        },
      }
      function tableFor(language) { return LABELS[language] || LABELS.zh }
      function labelFor(kind, language) { return tableFor(language)[kind] ?? tableFor(language).generic }
      function titleValueBlock(language, titleValue) {
        var v = typeof titleValue === 'string' ? titleValue.trim() : ''
        if (!v) return ''
        return language === 'en' ? '"' + v + '"' : '「' + v + '」'
      }
      function formatDuration(ms, language) {
        var totalSeconds = Math.max(0, Math.round(ms / 1000))
        var lang = LABELS[language] ? language : 'zh'
        if (lang === 'en') {
          if (totalSeconds < 60) return totalSeconds + 's'
          var minutes = Math.floor(totalSeconds / 60)
          var seconds = totalSeconds % 60
          if (minutes < 60) return seconds ? minutes + 'm' + seconds + 's' : minutes + 'm'
          return Math.floor(minutes / 60) + 'h' + (minutes % 60) + 'm'
        }
        if (lang === 'ja') {
          if (totalSeconds < 60) return totalSeconds + ' 秒'
          var jm = Math.floor(totalSeconds / 60)
          var js = totalSeconds % 60
          if (jm < 60) return js ? jm + ' 分 ' + js + ' 秒' : jm + ' 分'
          return Math.floor(jm / 60) + ' 時間 ' + (jm % 60) + ' 分'
        }
        if (lang === 'ko') {
          if (totalSeconds < 60) return totalSeconds + '초'
          var km = Math.floor(totalSeconds / 60)
          var ks = totalSeconds % 60
          if (km < 60) return ks ? km + '분 ' + ks + '초' : km + '분'
          return Math.floor(km / 60) + '시간 ' + (km % 60) + '분'
        }
        if (totalSeconds < 60) return totalSeconds + ' 秒'
        var cm = Math.floor(totalSeconds / 60)
        var cs = totalSeconds % 60
        if (cm < 60) return cs ? cm + ' 分 ' + cs + ' 秒' : cm + ' 分钟'
        return Math.floor(cm / 60) + ' 小时 ' + (cm % 60) + ' 分'
      }
      function summarizeUsage(usage, language) {
        if (!usage) return null
        var input = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
        var output = usage.outputTokens ?? 0
        var fmt = function (n) { return Number(n).toLocaleString('en-US') }
        var lang = LABELS[language] ? language : 'zh'
        var iw = { zh: '输入', 'zh-tw': '輸入', en: 'in', ja: '入力', ko: '입력' }[lang]
        var ow = { zh: '输出', 'zh-tw': '輸出', en: 'out', ja: '出力', ko: '출력' }[lang]
        return fmt(input) + ' ' + iw + ' / ' + fmt(output) + ' ' + ow
      }
      function summarizeCache(usage) {
        if (!usage) return ''
        var read = usage.cacheReadTokens ?? 0
        var write = usage.cacheWriteTokens ?? 0
        var plain = usage.inputTokens ?? 0
        var total = plain + read + write
        if (!(total > 0)) return ''
        return Math.round((read / total) * 1000) / 10 + '%'
      }
      function officialCacheRate(usage) {
        if (!usage) return ''
        var read = usage.cacheReadTokens ?? 0
        var total = (usage.uncachedInputTokens ?? 0) + read + (usage.cacheWriteTokens ?? 0)
        if (!(total > 0)) return ''
        return Math.round((read / total) * 1000) / 10 + '%'
      }
      function officialTps(stats) {
        if (!stats || !(stats.decodeMs > 0)) return ''
        return Math.round((stats.decodeTokens ?? 0) / (stats.decodeMs / 1000)) + ' tok/s'
      }
      function tpsOf(usage, ms) {
        if (!usage || !(ms > 0)) return ''
        return Math.round((usage.outputTokens ?? 0) / (ms / 1000)) + ' tok/s'
      }
      function plainError(reasonData) {
        var message = reasonData?.error?.message
        if (!message) return ''
        var flat = String(message).replace(/[\r\n]+/g, ' ').trim()
        return flat.length > 80 ? flat.slice(0, 80) + '…' : flat
      }
      function detailFor(reasonData, language) {
        var message = reasonData?.error?.message
        if (!message) return ''
        var flat = String(message).replace(/[\r\n]+/g, ' ').trim()
        if (!flat) return ''
        var sep = tableFor(language).sep
        return sep + (flat.length > 40 ? flat.slice(0, 40) + '…' : flat)
      }
      function bound(text, max) { return text.length > max ? text.slice(0, max - 1) + '…' : text }
      function renderTemplate(template, vars) {
        return String(template)
          .replace(/\{label\}/g, '').replace(/\{image\}/g, '').replace(/\{icon\}/g, '').replace(/\{audio\}/g, '').replace(/\{question\}/g, '')
          .replaceAll('{title}', vars.title ?? '').replaceAll('{duration}', vars.duration).replaceAll('{usage}', vars.usage)
          .replaceAll('{error}', vars.error).replaceAll('{cache}', vars.cache).replaceAll('{tps}', vars.tps)
      }
      function buildBody(kind, errorText, info, custom) {
        var language = LABELS[custom.language] ? custom.language : 'zh'
        var L = tableFor(language)
        var templates = custom.templates ?? {}
        var label = labelFor(kind, language)
        var detail = detailFor({ error: { message: errorText } }, language)
        var errText = plainError({ error: { message: errorText } })
        var summary = label + detail
        var durationLine = info.includeDuration ? formatDuration(info.endedAt - info.startedAt, language) : null
        var usageLine = info.includeUsage ? summarizeUsage(info.usage, language) : null
        var cacheLine = typeof info.cacheValue === 'string' ? info.cacheValue : (info.includeUsage ? summarizeCache(info.usage) : '')
        var tpsLine = typeof info.tpsValue === 'string' ? info.tpsValue : (info.includeUsage ? tpsOf(info.usage, info.endedAt - info.startedAt) : '')
        var parts = []
        if (durationLine) parts.push(L.dur + ' ' + durationLine)
        if (usageLine) parts.push(L.use + ' ' + usageLine)
        var suffix = parts.length ? '（' + parts.join('，') + '）' : ''
        var template = templates[kind]
        var phraseTpl = (DEFAULT_PHRASES[language] && DEFAULT_PHRASES[language][kind]) || (DEFAULT_PHRASES[language] && DEFAULT_PHRASES[language].generic) || ''
        var text
        if (typeof template === 'string' && template.trim() !== '') {
          text = renderTemplate(template, { label: label, duration: durationLine ?? '', usage: usageLine ?? '', error: errText || 'none', cache: cacheLine, tps: tpsLine, title: typeof info.titleValue === 'string' ? info.titleValue : '' })
        } else if (durationLine && usageLine && phraseTpl) {
          var errBlock = errText ? L.sep + errText : ''
          var titleBlock = titleValueBlock(language, info.titleValue)
          text = phraseTpl.replaceAll('{label}', label).replaceAll('{titleBlock}', titleBlock).replaceAll('{errBlock}', errBlock).replaceAll('{dur}', durationLine).replaceAll('{use}', usageLine)
        } else if (language === 'en') {
          text = summary + (suffix ? ' (' + parts.join(', ') + ').' : '.')
        } else if (language === 'ja') {
          text = summary + (suffix ? '（' + parts.join('、') + '）。' : '。')
        } else if (language === 'ko') {
          text = summary + (suffix ? '（' + parts.join(', ') + '）。' : '。')
        } else {
          text = summary + suffix + '。'
        }
        return { summary: bound(text, 120), text: text, duration: durationLine ?? '', usage: usageLine ?? '', error: errText || 'none', cache: cacheLine ?? '', tps: tpsLine ?? '' }
      }
      function renderTitle(kind, opts, titleValue) {
        var language = LABELS[opts.language] ? opts.language : 'zh'
        var per = (opts.titleTemplates && typeof opts.titleTemplates[kind] === 'string' && opts.titleTemplates[kind].trim() !== '') ? opts.titleTemplates[kind] : ''
        var global = typeof opts.titleTemplate === 'string' && opts.titleTemplate.trim() !== '' ? opts.titleTemplate : ''
        var fallback = (DEFAULT_TITLES[language] && DEFAULT_TITLES[language][kind]) || DEFAULT_TITLES.zh[kind] || '任务已完成'
        var tpl = per || global || fallback
        var out = String(tpl)
          .replace(/\{image\}/g, '').replace(/\{icon\}/g, '').replace(/\{audio\}/g, '').replace(/\{label\}/g, '')
          .replaceAll('{title}', titleValue ?? '')
          .replaceAll('{duration}', opts.duration ?? '').replaceAll('{usage}', opts.usage ?? '').replaceAll('{error}', opts.error ?? '')
          .replaceAll('{cache}', opts.cache ?? '').replaceAll('{tps}', opts.tps ?? '').replaceAll('{question}', kind === 'question' ? (opts.questionText ?? '') : '')
          .trim()
        return out || fallback
      }
      function mediaTagsFor(kind, templates) {
        var tpl = (templates && typeof templates === 'object' && typeof templates[kind] === 'string') ? templates[kind] : ''
        return { image: tpl.indexOf('{image}') >= 0, icon: tpl.indexOf('{icon}') >= 0, audio: tpl.indexOf('{audio}') >= 0 }
      }
      function render(pv, settings, session, official) {
        var st = settings && typeof settings === 'object' ? settings : {}
        var templates = st.templates && typeof st.templates === 'object' ? st.templates : {}
        var kind = typeof pv.kind === 'string' && pv.kind ? pv.kind : 'completed'
        var startedAt = Number(pv.startedAt)
        var endedAt = Number(pv.endedAt)
        if (!Number.isFinite(startedAt)) startedAt = 0
        if (!Number.isFinite(endedAt)) endedAt = startedAt
        var usage = pv.usage && typeof pv.usage === 'object' ? pv.usage : null
        var titleValue = typeof pv.title === 'string' ? pv.title.trim() : ''
        if (!titleValue && official && typeof official.title === 'string') titleValue = official.title.trim()
        if (!titleValue && session) titleValue = String(session.title || session.displayTitle || session.id || '').trim()
        var tokenUsage = official && official.tokenUsage ? official.tokenUsage : null
        var sessionStats = official && official.sessionStats ? official.sessionStats : null
        var info = {
          startedAt: startedAt, endedAt: endedAt, usage: usage,
          includeDuration: true, includeUsage: true,
          cacheValue: tokenUsage ? officialCacheRate(tokenUsage) : summarizeCache(usage),
          tpsValue: sessionStats ? officialTps(sessionStats) : tpsOf(usage, endedAt - startedAt),
          titleValue: titleValue,
        }
        var notice = buildBody(kind, typeof pv.error === 'string' ? pv.error : '', info, { language: st.language, templates: templates })
        var title = renderTitle(kind, {
          language: st.language, titleTemplate: st.titleTemplate, titleTemplates: st.titleTemplates,
          duration: notice.duration, usage: notice.usage, error: notice.error, cache: notice.cache, tps: notice.tps,
        }, titleValue)
        return { title: title, text: notice.text, kind: kind, tags: mediaTagsFor(kind, templates) }
      }
      return { render: render, buildBody: buildBody, renderTitle: renderTitle, mediaTagsFor: mediaTagsFor }
    })()

    /**
     * 把设置卡片注册进官方设置入口。两代宿主用的是**不同的槽位**：
     *  - 0.2.0 插件页（dsh-client-ui-plugin-manager 声明 slots）把「某个 bundle 的配置」
     *    派发在 `plugins.bundle.config`（keyed，key = **bundle 包名**，只渲染 view:'page'），
     *    行级配置走 `plugins.row.config`（key = `包名#行 id`），该行会因此出现「配置」入口。
     *    官方文档明确：bundle 的配置属于这两个槽位，`plugins.item` 已被官方设置页占用。
     *  - 0.1.x 设置页把「某命名空间的配置」派发在 `settings.plugin.item`（keyed，key = 命名空间）。
     * 三个都注册：宿主只派发自己认识的那个，多余的注册不会渲染，也不会报错。
     */
    function registerSettingsCard(ctx, Card) {
      if (typeof Card !== 'function') { log('settings card skipped: no component'); return }
      // 逐个槽位独立兜底：不同宿主代际只认其中一个（甚至都不认），某次注册抛错
      // 不能连累其余注册——否则一处失败会让设置界面整体消失。
      var register = function (name, options) {
        try {
          ctx.slots.inject(name, function* () {
            yield ctx.slots.register(Object.assign({ name: name, id: PLUGIN_TAG }, options), Card)
          })
          return true
        } catch (e) {
          log('settings card slot ' + name + ' unavailable: ' + (e && e.message ? e.message : e))
          return false
        }
      }
      var ok = []
      if (register('settings.plugin.item', { key: SETTINGS_NS, order: 40 })) ok.push('settings.plugin.item')
      if (register('plugins.bundle.config', { key: BUNDLE_NAME })) ok.push('plugins.bundle.config')
      if (register('plugins.row.config', { key: BUNDLE_NAME + '#' + SETTINGS_NS_ENTRY })) ok.push('plugins.row.config')
      // 设置 → 内置插件：官方契约 settings.plugins.tab 是「Plugins 设置区里的一页」，
      // 区段属主把各贡献的 label 渲染成页签、把组件挂进对应页签面板。这是 0.2.0 里本插件
      // 把设置面板放进**设置**的正规入口（插件页的 plugins.* 是另一处，两者互补）。
      // label 支持 () => string：宿主每次投影都重读，自动跟随界面语言，无需重注册。
      var tabLabel = function () {
        var lang = 'zh'
        try {
          var loc = ctx.get('locale')
          var active = loc && typeof loc.getLocale === 'function' ? loc.getLocale().active : ''
          if (LANG_IDS.indexOf(active) >= 0) lang = active
        } catch (e) { /* 无 locale 服务时用默认 */ }
        return tOf(lang).title
      }
      if (register('settings.plugins.tab', { order: 40, label: tabLabel })) ok.push('settings.plugins.tab')
      log('settings card registered in slots: ' + (ok.length ? ok.join(', ') : '(none)'))
    }

    /**
     * 侧边栏页脚「设置」旁的铃铛入口：点开一个**本插件自绘的浮层**，里面直接是设置面板。
     *
     * 为什么自己画而不去打开官方设置：官方对该槽位的契约是
     * `SidebarFooterActionOwnerProps = { wide: boolean }` —— **不含 openSettings**
     * （唯一带 openSettings 的 `settings.launcher` 是 single 槽位，已被账号菜单占用）；
     * 官方设置面板也没有暴露「打开到指定分区」的 API。所以自绘浮层既不需要依赖官方
     * 内部结构，也天然做到「一步到位」。
     *
     * 槽位只传 { wide }（轨道态同样渲染），故做成固定尺寸的纯图标按钮；浮层用
     * position: fixed 并挂在页脚节点里（同卡片内既有的 lightbox 做法），
     * 遮罩点击 / Esc / 右上角 × 三种方式关闭。
     */
    function makeFooterBell(react, ctx, Card) {
      var h = react.createElement
      return function FooterBell() {
        var title = tOf('zh').bellTitle
        var ui = tOf('zh')
        try {
          var loc = ctx.get('locale')
          var active = loc && typeof loc.getLocale === 'function' ? loc.getLocale().active : ''
          if (LANG_IDS.indexOf(active) >= 0) { title = tOf(active).bellTitle; ui = tOf(active) }
        } catch (e) { /* 无 locale 服务时用默认 */ }
        var openState = react.useState(false)
        // 用对象承载「按下时看得见」的状态：官方页脚按钮没有全局 hover 样式可复用
        var hoverState = react.useState(false)
        var open = openState[0]
        var setOpen = openState[1]
        var hover = hoverState[0]
        var setHover = hoverState[1]
        react.useEffect(function () {
          if (!open) return undefined
          var onKey = function (e) { if (e && e.key === 'Escape') setOpen(false) }
          document.addEventListener('keydown', onKey)
          return function () { document.removeEventListener('keydown', onKey) }
        }, [open])
        var overlay = null
        if (open && typeof Card === 'function') {
          overlay = h('div', {
            key: 'popover',
            onClick: function (e) { if (e.target === e.currentTarget) setOpen(false) }, // 点遮罩关闭
            style: {
              position: 'fixed', inset: '0', zIndex: 9000, padding: '16px',
              background: 'rgba(0,0,0,0.45)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            },
          }, h('div', {
            role: 'dialog', 'aria-modal': 'true', 'aria-label': title,
            style: {
              width: '100%', maxWidth: '640px',
              // 高度 74.8vh（用户要 72vh 并希望"首屏正好落在折叠区分界"）：
              // 实测 72vh 会切在「标题」头部内部约 31px 处，不是分界。分界对应的面板高度是
              // 内容偏移 + 面板内边距：音频 397 / 图片 631 / 标题 690 / 内容 749（视口 1002px）。
              // 取 749 → 74.8vh，首屏正好停在「标题」与「内容」之间的分割线上，且比 61.8vh 高。
              // ⚠️ 该值依赖当前面板内容高度（预设/语言/通道两行 + 展开的「音频」区），
              // 增删行后需重新量；折叠状态变化（如收起「音频」）也会改变落点。
              maxHeight: '74.8vh', overflow: 'auto',
              background: 'var(--dsw-alias-bg-layer-1, #191a1e)',
              border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
              borderRadius: '14px', boxShadow: '0 18px 48px rgba(0,0,0,0.5)',
              color: 'var(--dsw-alias-label-primary, inherit)',
            },
          }, [
            h('div', {
              key: 'head',
              style: {
                display: 'flex', alignItems: 'center', gap: '12px', padding: '14px 16px',
                borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                // 吸顶：面板内滚动时标题与关闭按钮始终可见，不会跟着滚走
                position: 'sticky', top: '0', zIndex: 1,
                background: 'var(--dsw-alias-bg-layer-1, #191a1e)', borderRadius: '14px 14px 0 0',
              },
            }, [
              h('div', { key: 'title', style: { flex: 1, minWidth: 0, fontSize: '14px', fontWeight: 600 } }, ui.title),
              h('button', {
                key: 'close', type: 'button', title: ui.close, 'aria-label': ui.close,
                onClick: function () { setOpen(false) },
                style: {
                  flex: 'none', width: '26px', height: '26px', padding: '0', lineHeight: '1',
                  appearance: 'none', background: 'none', border: 'none', borderRadius: '8px',
                  color: 'inherit', cursor: 'pointer', fontSize: '16px',
                },
              }, '×'),
            ]),
            // 卡片以 popover 模式渲染：跳过自带的折叠头（浮层标题已承担），始终展开。
            // 底部 24px 留白：滚到底时内容与面板下沿之间有空隙，不会贴边被切断。
            h('div', { key: 'body', style: { padding: '8px 12px 24px' } }, h(Card, { popover: true })),
          ]))
        }
        return h('div', { style: { display: 'contents' } }, [
          h('button', {
            key: 'bell', type: 'button', title: title, 'aria-label': title,
            'aria-expanded': open,
            onMouseEnter: function () { setHover(true) },
            onMouseLeave: function () { setHover(false) },
            onClick: function () { setOpen(!open) },
            style: {
              flex: 'none', width: '28px', height: '28px', padding: '0',
              // order 让它排在官方「设置」区之后：footArea 是 flex-wrap:wrap，用量面板
              // 占满整行（flex:1 1 100%），而官方 settingsArea 自带 order:3 —— 用 4 才会
              // 落在「设置」右侧（正是官方对该槽位的描述 "beside Settings"）。
              // 默认 DOM 顺序（order:0）会被挤到用量面板上面那一行。
              order: 4,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              appearance: 'none', border: 'none', borderRadius: '8px',
              background: open || hover ? 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.14))' : 'none',
              color: 'inherit', cursor: 'pointer', opacity: open || hover ? 1 : 0.85,
            },
          }, h('svg', {
            width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
            stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
            'aria-hidden': 'true', focusable: 'false',
          }, [
            h('path', { key: 'bell', d: 'M12.5 6.5a4.5 4.5 0 1 0-9 0c0 3.2-1 4-1 4h11s-1-.8-1-4' }),
            h('path', { key: 'clapper', d: 'M6.6 13a1.6 1.6 0 0 0 2.8 0' }),
          ])),
          overlay,
        ])
      }
    }

    /** 注册页脚铃铛（点开自绘浮层，内含同一份设置卡片）。 */
    function registerFooterBell(ctx, Card) {
      try {
        var Bell = makeFooterBell(require('react'), ctx, Card)
        ctx.slots.inject('sidebar.footer.action', function* () {
          yield ctx.slots.register({ name: 'sidebar.footer.action', id: PLUGIN_TAG, order: 60 }, Bell)
        })
        log('footer bell registered (sidebar.footer.action)')
      } catch (e) {
        log('footer bell skipped: ' + (e && e.message ? e.message : e))
      }
    }

    /** 设置卡片组件。chrome 逐值复刻原生插件卡片（modlens 同款）：
     *  12px 圆角容器、展开/收起两层背景、旋转 chevron 头部、
     *  footer 状态位 + 弃置 ghost + 主色保存按钮；字段用 primitives Input。 */
    function makeSettingsCard(react, ctx) {
      // 内置音频沿用上传文件的 data URI 格式，保存后可直接由现有播放链路读取。
      var PRESET_SOUND = 'data:audio/mpeg;base64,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G11+ZkztqriErzFm3o6sU1I0Skecf3MzM0NkBiW6LOAzIcwfKUS4AoUjdCKpN1PrNVj2JARhhAgWRDGEzlScflTVX8StxTinlcNrTC1yRDUEwtVAACIFKpRkn6GQ6ZFL4hTCd4eZNGAfJSWMbD5J5OMJpbh9Mfrw69Zypuddio2c5dreLN10pMRr7BtT0f/uvy/WXPbEISmhrq2z/nOtGOaU6cMvlHHnThaG4VaNYd2+mqzHIxUlvO9HKvPX2ZqSm3ulrv5qs52vCXfa/7bRwPHxLW5vCViIgFg6xzVAVQiaqMwxK6GoVayqUnJQgqS4g2R4qKpIgMwMzQsxiqQiloQiVaZChiqiFRP/+3DE+AIU5gT8oejDikTBH4C9DKlcaRWhlqQWJpSlKKzVLIkWoZLItoUBAShnYKsrMwEBMxhRRhhVVcMqqJjMKWgJVVWdJgomVfonP4xaquzMqlG1XY1VVLW//DvAwpiqEKbYf/wov8Kwugw2FNLCG/5MV4VCV+KCmgoKy4FFZcCVTEFNRTMuMTAxIChiZXRhIDMpVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//tyxO2AEfGXASM8xQJQLB1A9I3xVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVMQU1FMy4xMDEgKGJldGEgMylVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+3DEbYPAAAGkAAAAIAAANIAAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV'

      var h = react.createElement
      var useState = react.useState
      var useEffect = react.useEffect
      var useRef = react.useRef
      // 不在这里绑定：卡片注册发生在 apply 早期，此时设置服务可能尚未就绪
      // （都是可选服务），立即 bind 会拿到 null。scope 只在组件渲染与事件回调里
      // 用到，延迟到组件首次渲染时绑定一次（实例内缓存）。
      var bindScope = function () { return bindSettingsScope(ctx) }

      var CARD = {
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
        borderRadius: '12px',
        transition: 'border-color .16s, background .16s',
      }
      var SUBTLE = 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))'
      var DIVIDER = '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))'
      var SELECT_STYLE = {
        appearance: 'none', width: '100%', padding: '8px 12px', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
        background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '13px',
        outline: 'none', // 去掉聚焦白框/选中态描边
        // 关键：声明深色 color-scheme——Chromium 的原生下拉弹层按它渲染；
        // 否则弹层保持白底而文字继承深色主题的浅色 → 白底白字不可见。
        colorScheme: 'dark',
      }
      /** option 显式深色（弹层若不跟随 colorScheme，也至少保证文字/底均深色）。 */
      var OPTION_STYLE = {
        color: 'var(--dsw-alias-label-primary, #e8e8ea)',
        background: 'var(--dsw-alias-bg-layer-2, #26272c)',
      }
      /** 深色 option：style + 常规属性一次给齐。 */
      function darkOption(attrs, children) {
        return h('option', Object.assign({ style: OPTION_STYLE }, attrs || {}), children)
      }
      var GHOST = {
        appearance: 'none', font: 'inherit', fontSize: '13px', lineHeight: 1.5, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', borderRadius: '8px',
        padding: '5px 14px', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)',
      }
      var PRIMARY = {
        appearance: 'none', font: 'inherit', fontSize: '13px', lineHeight: 1.5, cursor: 'pointer',
        border: 0, borderRadius: '8px', padding: '5px 14px',
        background: 'var(--dsw-alias-label-primary, currentColor)', color: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.05))',
      }

      /** 预设：应用后继续可手改，保存才写入宿主。（结构见下方统一声明） */

      /** 可插入的动态信息 token 名（标签/示例值按语言从 I18N 取）。
       *  注意：{label} 已从插入菜单移除（旧模板中的 {label} 仍兼容渲染/预览）。 */
      var TOKEN_KEYS = ['title', 'duration', 'usage', 'error', 'cache', 'tps', 'question']

      /** 插入菜单可选 token：提问标签 {question} 仅限「提问」状态（标题行/内容行）可插入，
       *  其他行（全局标题/其他原因）的插入按钮不出现提问标签。field 为 ''/undefined（全局标题）或 REASON_FIELDS 成员。 */
      function insertableKeys(field) {
        return field === 'question' ? TOKEN_KEYS : TOKEN_KEYS.filter(function (k) { return k !== 'question' })
      }

      /** 系统预设：「默认」为基线 + 4 套风格预设（简体中文文案，颜文字/口癖跨语言不自然，故固定 zh；切换语言仅界面翻译，模板保留）。 */
      var PRESETS = [
        { id: 'default', labelKey: 'default', language: 'zh', titleTemplate: '', titleTemplates: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' }, templates: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' } },
        // 风格内置预设：i18n[语言] 存放各语言文案（zh 为用户编辑版）；language 为 null → 载入不强制切换界面语言，
        // 载入/切换语言时自动取当前语言的文案（缺语言回退 zh）
        {
          id: 'kaomoji', labelKey: 'kaomoji', language: null,
          i18n: {
            zh: {
              titleTemplates: { completed: '任务完成 (＾▽＾)', error: '任务出错 (；д；)', aborted: '任务中止 (；ω；)', blocked: '任务被阻塞 (・_・;)', 'max-tokens': '任务到上限 (￣▽￣)', question: 'AI 提问 (・ω・)ノ' },
              templates: {
                completed: '会话「{title}」已完成 (๑•̀ㅂ•́)و✧，请点击查看～',
                error: '会话「{title}」出错啦 (｡•́︿•̀｡)，请点击查看。',
                aborted: '会话「{title}」被中止了 (；ω；)，请点击查看。',
                blocked: '会话「{title}」被阻塞了 (・_・;)，请点击查看。',
                'max-tokens': '会话「{title}」达到上限了 (￣▽￣)ゞ，建议拆分任务，请点击查看。',
                question: 'AI 向你提问 (・ω・)ノ：{question}',
              },
            },
            'zh-tw': {
              titleTemplates: { completed: '任務完成 (＾▽＾)', error: '任務出錯 (；д；)', aborted: '任務中止 (；ω；)', blocked: '任務被阻塞 (・_・;)', 'max-tokens': '任務到上限 (￣▽￣)', question: 'AI 提問 (・ω・)ノ' },
              templates: {
                completed: '會話「{title}」已完成 (๑•̀ㅂ•́)و✧，請點擊查看～',
                error: '會話「{title}」出錯啦 (｡•́︿•̀｡)，請點擊查看。',
                aborted: '會話「{title}」被中止了 (；ω；)，請點擊查看。',
                blocked: '會話「{title}」被阻塞了 (・_・;)，請點擊查看。',
                'max-tokens': '會話「{title}」達到上限了 (￣▽￣)ゞ，建議拆分任務，請點擊查看。',
                question: 'AI 向你提問 (・ω・)ノ：{question}',
              },
            },
            en: {
              titleTemplates: { completed: 'Task done (＾▽＾)', error: 'Task failed (；д；)', aborted: 'Task aborted (；ω；)', blocked: 'Task blocked (・_・;)', 'max-tokens': 'Task hit the cap (￣▽￣)', question: 'AI asks (・ω・)ノ' },
              templates: {
                completed: 'Session "{title}" completed (๑•̀ㅂ•́)و✧ — click to view~',
                error: 'Session "{title}" failed (｡•́︿•̀｡) — click to view.',
                aborted: 'Session "{title}" was aborted (；ω；) — click to view.',
                blocked: 'Session "{title}" was blocked (・_・;) — click to view.',
                'max-tokens': 'Session "{title}" hit the cap (￣▽￣)ゞ — consider splitting the task. Click to view.',
                question: 'AI is asking you (・ω・)ノ: {question}',
              },
            },
            ja: {
              titleTemplates: { completed: 'タスク完了 (＾▽＾)', error: 'タスクエラー (；д；)', aborted: 'タスク中止 (；ω；)', blocked: 'タスクブロック (・_・;)', 'max-tokens': '上限到達 (￣▽￣)', question: 'AI からの質問 (・ω・)ノ' },
              templates: {
                completed: 'セッション「{title}」完了 (๑•̀ㅂ•́)و✧ — クリックして表示～',
                error: 'セッション「{title}」エラー (｡•́︿•̀｡) — クリックして表示。',
                aborted: 'セッション「{title}」が中止されました (；ω；) — クリックして表示。',
                blocked: 'セッション「{title}」がブロックされました (・_・;) — クリックして表示。',
                'max-tokens': 'セッション「{title}」が上限に到達 (￣▽￣)ゞ — タスク分割をおすすめ。クリックして表示。',
                question: 'AI からの質問 (・ω・)ノ：{question}',
              },
            },
            ko: {
              titleTemplates: { completed: '작업 완료 (＾▽＾)', error: '작업 오류 (；д；)', aborted: '작업 중단 (；ω；)', blocked: '작업 차단 (・_・;)', 'max-tokens': '한도 도달 (￣▽￣)', question: 'AI 질문 (・ω・)ノ' },
              templates: {
                completed: '세션 "{title}" 완료 (๑•̀ㅂ•́)و✧ — 클릭하여 확인~',
                error: '세션 "{title}" 오류 (｡•́︿•̀｡) — 클릭하여 확인.',
                aborted: '세션 "{title}" 중단됨 (；ω；) — 클릭하여 확인.',
                blocked: '세션 "{title}" 차단됨 (・_・;) — 클릭하여 확인.',
                'max-tokens': '세션 "{title}" 한도 도달 (￣▽￣)ゞ — 작업 분할 권장. 클릭하여 확인.',
                question: 'AI가 질문합니다 (・ω・)ノ: {question}',
              },
            },
          },
        },
        {
          id: 'felyne', labelKey: 'felyne', language: null,
          i18n: {
            zh: {
              titleTemplates: { completed: '喵～任务完成', error: '喵…任务出错', aborted: '喵？任务中止', blocked: '喵…任务被挡住', 'max-tokens': '喵喵 任务到上限', question: '喵～AI 在问你' },
              templates: {
                completed: '喵～任务「{title}」完成啦！老大快去看看吧喵～',
                error: '喵……任务「{title}」出错了喵，老大快来看看喵。',
                aborted: '喵？！任务「{title}」中止了喵。',
                blocked: '喵……任务「{title}」遇到困难了喵。',
                'max-tokens': '喵喵，会话「{title}」到上限啦喵！拆开任务再试喵～',
                question: '喵～AI 有话想问你：{question}',
              },
            },
            'zh-tw': {
              titleTemplates: { completed: '喵～任務完成', error: '喵…任務出錯', aborted: '喵？任務中止', blocked: '喵…任務被擋住', 'max-tokens': '喵喵 任務到上限', question: '喵～AI 在問你' },
              templates: {
                completed: '喵～任務「{title}」完成啦！老大快去看看吧喵～',
                error: '喵……任務「{title}」出錯了喵，老大快來看看喵。',
                aborted: '喵？！任務「{title}」中止了喵。',
                blocked: '喵……任務「{title}」遇到困難了喵。',
                'max-tokens': '喵喵，會話「{title}」到上限啦喵！拆開任務再試喵～',
                question: '喵～AI 有話想問你：{question}',
              },
            },
            en: {
              titleTemplates: { completed: 'Meow~ Task done', error: 'Meow… Task failed', aborted: 'Meow? Task aborted', blocked: 'Meow… Task stuck', 'max-tokens': 'Meow meow, cap reached', question: 'Meow~ AI is asking' },
              templates: {
                completed: 'Meow~ Task "{title}" done! Boss, go check it out meow~',
                error: 'Meow…… Task "{title}" failed meow. Boss, come take a look meow.',
                aborted: 'Meow?! Task "{title}" was aborted meow.',
                blocked: 'Meow…… Task "{title}" hit a snag meow.',
                'max-tokens': 'Meow meow, session "{title}" hit the cap meow! Split the task and try again meow~',
                question: 'Meow~ AI wants to ask you: {question}',
              },
            },
            ja: {
              titleTemplates: { completed: 'にゃ～タスク完了', error: 'にゃ…タスクエラー', aborted: 'にゃ？タスク中止', blocked: 'にゃ…タスク詰まり', 'max-tokens': 'にゃにゃ 上限到達', question: 'にゃ～AI からの質問' },
              templates: {
                completed: 'にゃ～タスク「{title}」完了だよ！ボス、見に行ってにゃ～',
                error: 'にゃ……タスク「{title}」エラーにゃ。ボス、見に来てにゃ。',
                aborted: 'にゃ？！タスク「{title}」中止にゃ。',
                blocked: 'にゃ……タスク「{title}」詰まっちゃったにゃ。',
                'max-tokens': 'にゃにゃ、セッション「{title}」上限に到達にゃ！タスクを分けて再挑戦にゃ～',
                question: 'にゃ～AI が聞きたいことあるにゃ：{question}',
              },
            },
            ko: {
              titleTemplates: { completed: '냐~ 작업 완료', error: '냐… 작업 오류', aborted: '냐? 작업 중단', blocked: '냐… 작업 막힘', 'max-tokens': '냐냐 한도 도달', question: '냐~ AI가 물어봐요' },
              templates: {
                completed: '냐~ 작업 "{title}" 완료다옹! 사장님 얼른 보러 가주세요 냐~',
                error: '냐…… 작업 "{title}" 오류냐옹. 사장님 이리 와서 보세요 냐.',
                aborted: '냐?! 작업 "{title}" 중단됐다냐옹.',
                blocked: '냐…… 작업 "{title}" 막혔다냐옹.',
                'max-tokens': '냐냐, 세션 "{title}" 한도 도달했다냐옹! 작업을 나눠 다시 시도하세요 냐~',
                question: '냐~ AI가 물어볼 게 있어요 냐: {question}',
              },
            },
          },
        },
        {
          id: 'neko', labelKey: 'neko', language: null,
          i18n: {
            zh: {
              titleTemplates: { completed: '主人，任务完成喵～', error: '主人…任务出错喵', aborted: '喵！任务中止', blocked: '主人，任务被挡住喵', 'max-tokens': '主人，任务到上限喵', question: '主人，AI 在问你喵～' },
              templates: {
                completed: '主人～会话「{title}」已经完成啦喵～，快来看看喵！',
                error: '主人……会话「{title}」出错了喵呜，人家好担心呢……',
                aborted: '喵！会话「{title}」被中止了喵。',
                blocked: '主人，会话「{title}」被挡住了喵呜。',
                'max-tokens': '主人～会话「{title}」到上限了喵……，要不要拆开任务喵？',
                question: '主人～AI 有件事想问你喵：{question}',
              },
            },
            'zh-tw': {
              titleTemplates: { completed: '主人，任務完成喵～', error: '主人…任務出錯喵', aborted: '喵！任務中止', blocked: '主人，任務被擋住喵', 'max-tokens': '主人，任務到上限喵', question: '主人，AI 在問你喵～' },
              templates: {
                completed: '主人～會話「{title}」已經完成啦喵～，快來看看喵！',
                error: '主人……會話「{title}」出錯了喵嗚，人家好擔心呢……',
                aborted: '喵！會話「{title}」被中止了喵。',
                blocked: '主人，會話「{title}」被擋住了喵嗚。',
                'max-tokens': '主人～會話「{title}」到上限了喵……，要不要拆開任務喵？',
                question: '主人～AI 有件事想問你喵：{question}',
              },
            },
            en: {
              titleTemplates: { completed: 'Master, task done nya~', error: 'Master… task failed nya', aborted: 'Nya! Task aborted', blocked: 'Master, task stuck nya', 'max-tokens': 'Master, cap reached nya', question: 'Master, AI is asking nya~' },
              templates: {
                completed: 'Master~ session "{title}" is done nya~, come check it out nya!',
                error: 'Master…… session "{title}" failed nya…, I\'m so worried……',
                aborted: 'Nya! Session "{title}" was aborted nya.',
                blocked: 'Master, session "{title}" got stuck nya…….',
                'max-tokens': 'Master~ session "{title}" hit the cap nya……, want to split the task nya?',
                question: 'Master~ AI has something to ask you nya: {question}',
              },
            },
            ja: {
              titleTemplates: { completed: 'ご主人様、タスク完了にゃ～', error: 'ご主人様…タスクエラーにゃ', aborted: 'にゃ！タスク中止', blocked: 'ご主人様、タスク詰まりにゃ', 'max-tokens': 'ご主人様、上限にゃ', question: 'ご主人様、AI からの質問にゃ～' },
              templates: {
                completed: 'ご主人様～セッション「{title}」完了にゃ～、見てみてにゃ！',
                error: 'ご主人様……セッション「{title}」エラーにゃう、心配です……',
                aborted: 'にゃ！セッション「{title}」中止にゃ。',
                blocked: 'ご主人様、セッション「{title}」詰まりにゃう……。',
                'max-tokens': 'ご主人様～セッション「{title}」上限にゃ……、タスク分けるにゃ？',
                question: 'ご主人様～AI から聞きたいことがあるにゃ：{question}',
              },
            },
            ko: {
              titleTemplates: { completed: '주인님, 작업 완료냐~', error: '주인님… 작업 오류냐', aborted: '냐! 작업 중단', blocked: '주인님, 작업 막힘냐', 'max-tokens': '주인님, 한도 도달냐', question: '주인님, AI가 물어봐요 냐~' },
              templates: {
                completed: '주인님~ 세션 "{title}" 완료됐냐~, 얼른 보러 오세요 냐!',
                error: '주인님…… 세션 "{title}" 오류났냐옹, 걱정돼요……',
                aborted: '냐! 세션 "{title}" 중단됐냐옹.',
                blocked: '주인님, 세션 "{title}" 막혔냐옹…….',
                'max-tokens': '주인님~ 세션 "{title}" 한도 도달냐옹……, 작업 나눠볼까 냐?',
                question: '주인님~ AI가 물어볼 게 있어요 냐: {question}',
              },
            },
          },
        },
        {
          id: 'deepseek-chan', labelKey: 'deepseekChan', language: null,
          i18n: {
            zh: {
              titleTemplates: { completed: '任务完成～', error: '任务出错…', aborted: '任务中止', blocked: '任务阻塞', 'max-tokens': '任务到上限', question: '深酱提问～' },
              templates: {
                completed: '深酱报告！会话「{title}」已完成啦～，请点击查看～',
                error: '深酱道歉……会话「{title}」出错了呢，非常抱歉！',
                aborted: '深酱遗憾……会话「{title}」被中止了。',
                blocked: '深酱呜咽……会话「{title}」被阻塞了。',
                'max-tokens': '深酱提示！会话「{title}」达到输出上限了～，建议拆分任务哦！',
                question: '深酱呼叫！AI 想请你确认：{question}',
              },
            },
            'zh-tw': {
              titleTemplates: { completed: '任務完成～', error: '任務出錯…', aborted: '任務中止', blocked: '任務阻塞', 'max-tokens': '任務到上限', question: '深醬提問～' },
              templates: {
                completed: '深醬報告！會話「{title}」已完成啦～，請點擊查看～',
                error: '深醬道歉……會話「{title}」出錯了呢，非常抱歉！',
                aborted: '深醬遺憾……會話「{title}」被中止了。',
                blocked: '深醬嗚咽……會話「{title}」被阻塞了。',
                'max-tokens': '深醬提示！會話「{title}」達到輸出上限了～，建議拆分任務哦！',
                question: '深醬呼叫！AI 想請你確認：{question}',
              },
            },
            en: {
              titleTemplates: { completed: 'Task done~', error: 'Task failed…', aborted: 'Task aborted', blocked: 'Task blocked', 'max-tokens': 'Cap reached', question: 'Shen-chan asks~' },
              templates: {
                completed: 'Shen-chan reporting! Session "{title}" is done~, click to view~',
                error: 'Shen-chan apologizes…… session "{title}" failed, so sorry!',
                aborted: 'Shen-chan regrets…… session "{title}" was aborted.',
                blocked: 'Shen-chan whimpers…… session "{title}" was blocked.',
                'max-tokens': 'Shen-chan tip! Session "{title}" hit the output cap~, consider splitting the task!',
                question: 'Shen-chan calling! AI wants to confirm with you: {question}',
              },
            },
            ja: {
              titleTemplates: { completed: 'タスク完了～', error: 'タスクエラー…', aborted: 'タスク中止', blocked: 'タスクブロック', 'max-tokens': '上限到達', question: '深ちゃん質問～' },
              templates: {
                completed: '深ちゃん報告！セッション「{title}」完了～、クリックして表示～',
                error: '深ちゃん謝罪……セッション「{title}」エラー、ごめんなさい！',
                aborted: '深ちゃん残念……セッション「{title}」中止。',
                blocked: '深ちゃんしくしく……セッション「{title}」ブロック。',
                'max-tokens': '深ちゃんお知らせ！セッション「{title}」上限到達～、タスク分割おすすめ！',
                question: '深ちゃん呼び出し！AI からの確認です：{question}',
              },
            },
            ko: {
              titleTemplates: { completed: '작업 완료~', error: '작업 오류…', aborted: '작업 중단', blocked: '작업 차단', 'max-tokens': '한도 도달', question: '심짱 질문~' },
              templates: {
                completed: '심짱 보고! 세션 "{title}" 완료~, 클릭하여 확인~',
                error: '심짱 사과…… 세션 "{title}" 오류났어요, 정말 죄송해요!',
                aborted: '심짱 아쉬움…… 세션 "{title}" 중단됐어요.',
                blocked: '심짱 훌쩍…… 세션 "{title}" 차단됐어요.',
                'max-tokens': '심짱 알림! 세션 "{title}" 출력 한도 도달~, 작업 분할 추천!',
                question: '심짱 호출! AI가 확인 요청해요: {question}',
              },
            },
          },
        },
      ]

      /** 重置目标：与宿主 DEFAULT_SETTINGS 一致（设置面板可编辑字段子集；语言保留当前值）。 */
      var DEFAULT_IMAGES = { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' }
      var DEFAULT_VOLUME = 0.6
      /** 最长播放时长默认值（秒）：0 = 不限制（用户可在面板「音频」区自行设置）。 */
      var DEFAULT_MAX_DURATION = 0
      /** 「时长」滑块的量程与步长（秒）：0 = 不限制 … 15 秒，步长 0.1。 */
      var MAX_DURATION_SLIDER_MAX = 15
      var MAX_DURATION_SLIDER_STEP = 0.1
      /** 秒数取整到 1 位小数（滑块浮点步进会给出 3.3000000000000003 这类值）。 */
      function roundSeconds(value) {
        var v = Number(value)
        if (!Number.isFinite(v) || v <= 0) return 0
        return Math.round(v * 10) / 10
      }
      var DEFAULT_FLAT = {
        language: 'zh',
        titleTemplate: '',
        titleTemplates: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
        pushModeBlur: 'dual',
        pushModeFocus: 'dual',
        skipSubagents: true,
        imageUrl: '',
        iconUrl: '',
        imagePreviewUrl: '',
        iconPreviewUrl: '',
        images: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
        icons: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
        imagePreviews: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
        iconPreviews: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
        audios: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
        globalAudio: '',
        volume: DEFAULT_VOLUME,
        maxDuration: DEFAULT_MAX_DURATION,
        templates: { completed: '', error: '', aborted: '', blocked: '', 'max-tokens': '', question: '' },
      }

      /** 本地存储的用户自定义预设库。 */
      var CUSTOM_PRESETS_KEY = 'dsh-scn-custom-presets'
      function loadCustomPresets() {
        try {
          var raw = window.localStorage.getItem(CUSTOM_PRESETS_KEY)
          var list = raw ? JSON.parse(raw) : []
          return Array.isArray(list) ? list : []
        } catch (e) { return [] }
      }
      function saveCustomPresets(list) {
        try { window.localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(list)) } catch (e) { /* noop */ }
      }

      /** 当前（语言+模板）与哪个预设一致；无匹配返回 'custom'（自定义预设）。 */
      function presetIdOf(cur, customPresets) {
        var i
        for (i = 0; i < PRESETS.length; i++) {
          if (matchesPreset(cur, PRESETS[i])) return PRESETS[i].id
        }
        for (i = 0; i < (customPresets || []).length; i++) {
          if (customPresets[i] && matchesPreset(cur, customPresets[i])) return customPresets[i].id
        }
        return 'custom'
      }

      /** 预设自动同步辅助：未命名预设识别/编号/命名。 */
      function isUnnamedId(id) {
        return id === 'unnamed' || /^unnamed-\d+$/.test(id)
      }
      function unnamedNumber(id) {
        if (id === 'unnamed') return 1
        var m = /^unnamed-(\d+)$/.exec(id)
        return m ? parseInt(m[1], 10) : 0
      }
      function nextUnnamedNumber(list) {
        var max = 0
        for (var i = 0; i < (list || []).length; i++) {
          if (isUnnamedId(list[i].id)) max = Math.max(max, unnamedNumber(list[i].id))
        }
        return max + 1
      }
      function unnamedDisplayName(id, t) {
        var n = unnamedNumber(id)
        return n > 1 ? t.presets.unnamed + ' ' + n : t.presets.unnamed
      }

      /** 表单（语言+模板）与某预设内容是否一致（用于「已修改」指示）。 */
      function matchesPreset(cur, p) {
        if (!p) return false
        var lang = LANG_IDS.indexOf(cur.language) >= 0 ? cur.language : 'zh'
        // 内置预设 language 为 null → 任意语言均可匹配（多语言风格预设）；default 等固定语言预设按原规则
        if (p.language !== null && p.language !== undefined && p.language !== lang) return false
        if (String(cur.titleTemplate ?? '') !== String(p.titleTemplate ?? '')) return false
        // 通知媒体参与匹配：上传了全局大图/图标的配置 ≠ 无图的默认/旧预设（否则保存后重开面板会误匹配默认）
        if (String(cur.imageUrl ?? '') !== String(p.imageUrl ?? '')) return false
        if (String(cur.iconUrl ?? '') !== String(p.iconUrl ?? '')) return false
        var loc = p.i18n ? (p.i18n[lang] || p.i18n.zh || p) : p
        var pt = (loc.templates && typeof loc.templates === 'object') ? loc.templates : {}
        var ptt = (loc.titleTemplates && typeof loc.titleTemplates === 'object') ? loc.titleTemplates : {}
        var pimg = (p.images && typeof p.images === 'object') ? p.images : {}
        var picon = (p.icons && typeof p.icons === 'object') ? p.icons : {}
        var paudio = (p.audios && typeof p.audios === 'object') ? p.audios : {}
        for (var j = 0; j < REASON_FIELDS.length; j++) {
          var f = REASON_FIELDS[j]
          if (templateOf(cur, f) !== String(pt[f] ?? '').trim()) return false
          if (titleTplOf(cur, f) !== String(ptt[f] ?? '').trim()) return false
          // 按原因图片/图标数据也参与匹配（P1-4：用 imageOf/iconOf 兼容扁平草稿键与宿主嵌套结构，
          // 否则刷新后（宿主 value 为嵌套 images/icons）扁平键恒空 → 匹配失败 → 下拉显示「自定义」）
          if (imageOf(cur, f) !== String(pimg[f] ?? '')) return false
          if (iconOf(cur, f) !== String(picon[f] ?? '')) return false
          // 提示音同口径参与匹配：设过提示音的配置 ≠ 无提示音的预设
          if (audioOf(cur, f) !== String(paudio[f] ?? '')) return false
        }
        return true
      }

      /** 把模板拆成 [text|token] 片段（token = {label|duration|usage|error|cache|tps|image|icon|audio|question}）。 */
      function parseTemplate(tpl) {
        var parts = []
        var re = /\{(title|label|duration|usage|error|cache|tps|image|icon|audio|question)\}/g
        var last = 0
        var m
        while ((m = re.exec(tpl)) !== null) {
          if (m.index > last) parts.push({ type: 'text', value: tpl.slice(last, m.index) })
          parts.push({ type: 'token', key: m[1] })
          last = re.lastIndex
        }
        if (last < tpl.length) parts.push({ type: 'text', value: tpl.slice(last) })
        return parts
      }
      /** 从模板中移除第一个指定 token（点击预览胶囊 × 时用）。 */
      function removeToken(tpl, key) {
        return String(tpl).replace(new RegExp('\\{' + key + '\\}'), '')
      }

      /** 扁平化读取：草稿键 tpl-<field> 优先，其次已保存的 templates[<field>]。
       *  兼容清理：{label} 已全面移除——读取时直接剥除（保存即写净）。 */
      function templateOf(cur, field) {
        var tpl = (cur && cur.templates) || {}
        return String(cur && cur['tpl-' + field] !== undefined ? cur['tpl-' + field] : (tpl[field] ?? ''))
          .replace(/\{label\}/g, '').trim()
      }
      /** 按原因定制标题：草稿键 tt-<field> 优先，其次已保存的 titleTemplates[<field>]。 */
      function titleTplOf(cur, field) {
        var tt = (cur && cur.titleTemplates) || {}
        return String(cur && cur['tt-' + field] !== undefined ? cur['tt-' + field] : (tt[field] ?? '')).trim()
      }
      /** 按原因上传的通知大图：草稿键 img-<field> 优先，其次已保存的 images[<field>]（data URI）。 */
      function imageOf(cur, field) {
        var im = (cur && cur.images) || {}
        return String(cur && cur['img-' + field] !== undefined ? cur['img-' + field] : (im[field] ?? ''))
      }
      /** 按原因上传的通知图标：草稿键 icon-<field> 优先，其次已保存的 icons[<field>]（data URI）。 */
      function iconOf(cur, field) {
        var ic = (cur && cur.icons) || {}
        return String(cur && cur['icon-' + field] !== undefined ? cur['icon-' + field] : (ic[field] ?? ''))
      }
      /** 按原因上传的提示音：草稿键 audio-<field> 优先，其次已保存的 audios[<field>]（data URI）。
       *  与图片/图标同口径：仅「模板里有 {audio} 标签」时才被读取（标签即数据开关）。 */
      function audioOf(cur, field) {
        var au = (cur && cur.audios) || {}
        return String(cur && cur['audio-' + field] !== undefined ? cur['audio-' + field] : (au[field] ?? ''))
      }
      /** 全局提示音（data URI）。**不受 {audio} 标签约束**——它就是「没指定音频时」的兜底，
       *  草稿态与已存态同键名（globalAudio），无需扁平前缀。 */
      function globalAudioOf(cur) {
        return String((cur && cur.globalAudio) ?? '')
      }
      /** 按原因的提示音集合（仅保留模板中仍含 {audio} 的原因；丢弃重复标签，同状态只允许一个）。 */
      function audioMapOf(cur) {
        var out = {}
        for (var i = 0; i < REASON_FIELDS.length; i++) {
          var f = REASON_FIELDS[i]
          out[f] = hasAudioTag(templateOf(cur, f)) ? audioOf(cur, f) : ''
        }
        return out
      }
      /** 模板是否含 {audio} 开关标签。 */
      function hasAudioTag(tpl) {
        return String(tpl).indexOf('{audio}') >= 0
      }
      /** 去掉模板中多余的 {audio} 标签：同个状态只允许存在一个（首个保留，其余剥除）。 */
      function dedupeAudioTag(tpl) {
        var s = String(tpl)
        var first = s.indexOf('{audio}')
        if (first < 0) return s
        // 首个之后的 {audio} 一律删除：先切出尾部再剥除，避免影响首个的索引
        return s.slice(0, first + 7) + s.slice(first + 7).replace(/\{audio\}/g, '')
      }
      /** 完整预览图（lightbox 查看原图用）：等比 1024 未裁切版。kind ∈ 'img'|'icon'|'imageUrl'|'iconUrl'。
       *  草稿键 pv-img-<field> / pv-icon-<field> / preview-imageUrl / preview-iconUrl 优先，
       *  其次已保存的 imagePreviews / iconPreviews / imagePreviewUrl / iconPreviewUrl；无则空串（回退裁切版）。 */
      function previewOf(cur, kind, field) {
        if (kind === 'imageUrl') {
          return String(cur && cur['preview-imageUrl'] !== undefined ? cur['preview-imageUrl'] : ((cur && cur.imagePreviewUrl) || ''))
        }
        if (kind === 'iconUrl') {
          return String(cur && cur['preview-iconUrl'] !== undefined ? cur['preview-iconUrl'] : ((cur && cur.iconPreviewUrl) || ''))
        }
        var saved = kind === 'img' ? ((cur && cur.imagePreviews) || {}) : ((cur && cur.iconPreviews) || {})
        return String(cur && cur['pv-' + kind + '-' + field] !== undefined ? cur['pv-' + kind + '-' + field] : (saved[field] ?? ''))
      }
      /** 音量（0~1）：未知/越界一律回落默认（0 = 静音是合法值）。 */
      function volumeOf(cur) {
        var v = cur ? cur.volume : undefined
        if (typeof v === 'string' && v.trim() === '') return 1
        v = Number(v)
        return Number.isFinite(v) && v >= 0 && v <= 1 ? v : DEFAULT_VOLUME
      }
      /** 最长播放时长（秒）：缺失/非数/负数 → 默认（0 = 不限制）；**0 是合法值**，原样保留；
       *  小数秒（如 2.5）保留。 */
      function maxDurationOf(cur) {
        var v = cur ? cur.maxDuration : undefined
        if (v === undefined || v === null) return DEFAULT_MAX_DURATION
        if (typeof v === 'string' && v.trim() === '') return DEFAULT_MAX_DURATION
        v = Number(v)
        return Number.isFinite(v) && v >= 0 ? v : DEFAULT_MAX_DURATION
      }

      // ---- 「只写变化字段」用的已保存值派生（与 save() 写库口径逐字段对齐）----

      /** 已保存的 language（越界回落 zh，与 save 写入口径一致）。 */
      function langOfValue(value) {
        var v = value ? value.language : undefined
        return LANG_IDS.indexOf(v) >= 0 ? v : 'zh'
      }
      /** 已保存的字符串字段（null/undefined → 空串）。 */
      function strOfValue(value, key) {
        var v = value ? value[key] : undefined
        return v === undefined || v === null ? '' : String(v)
      }
      /** 已保存的「按原因映射」字段（templates / images / audios…）→ 6 键全字符串。 */
      function savedMapOf(value, key) {
        var src = (value && value[key] && typeof value[key] === 'object') ? value[key] : {}
        var out = {}
        for (var i = 0; i < REASON_FIELDS.length; i++) {
          var f = REASON_FIELDS[i]
          var v = src[f]
          out[f] = v === undefined || v === null ? '' : String(v)
        }
        return out
      }
      /** 两个待写值是否等价：标量直接比，映射逐键比字符串（同一字符串实例走引用快路径，几十 MB 也不慢）。 */
      function samePlanValue(a, b) {
        var aObj = a !== null && typeof a === 'object'
        var bObj = b !== null && typeof b === 'object'
        if (!aObj || !bObj) return a === b
        var keys = Object.keys(a)
        if (keys.length !== Object.keys(b).length) return false
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i]
          var av = a[k]
          var bv = b[k]
          av = av === undefined || av === null ? '' : String(av)
          bv = bv === undefined || bv === null ? '' : String(bv)
          if (av !== bv) return false
        }
        return true
      }

      /** 扁平快照（用于 dirty 对比与模板打包）。 */
      function flatOf(cur) {
        var out = {
          language: LANG_IDS.indexOf(cur.language) >= 0 ? cur.language : 'zh',
          titleTemplate: String(cur.titleTemplate ?? ''),
          includeDuration: !!cur.includeDuration, includeUsage: !!cur.includeUsage,
          skipSubagents: cur.skipSubagents !== false,
          pushModeBlur: effectiveModeOf(cur, false),
          pushModeFocus: effectiveModeOf(cur, true),
          imageUrl: String(cur.imageUrl ?? ''),
          iconUrl: String(cur.iconUrl ?? ''),
          globalAudio: globalAudioOf(cur),
          volume: String(volumeOf(cur)),
          maxDuration: String(maxDurationOf(cur)),
        }
        for (var i = 0; i < REASON_FIELDS.length; i++) out['tpl-' + REASON_FIELDS[i]] = templateOf(cur, REASON_FIELDS[i])
        for (var j = 0; j < REASON_FIELDS.length; j++) out['tt-' + REASON_FIELDS[j]] = titleTplOf(cur, REASON_FIELDS[j])
        for (var k = 0; k < REASON_FIELDS.length; k++) out['img-' + REASON_FIELDS[k]] = imageOf(cur, REASON_FIELDS[k])
        for (var m = 0; m < REASON_FIELDS.length; m++) out['icon-' + REASON_FIELDS[m]] = iconOf(cur, REASON_FIELDS[m])
        for (var q = 0; q < REASON_FIELDS.length; q++) out['audio-' + REASON_FIELDS[q]] = audioOf(cur, REASON_FIELDS[q])
        for (var n = 0; n < REASON_FIELDS.length; n++) out['pv-img-' + REASON_FIELDS[n]] = previewOf(cur, 'img', REASON_FIELDS[n])
        for (var p = 0; p < REASON_FIELDS.length; p++) out['pv-icon-' + REASON_FIELDS[p]] = previewOf(cur, 'icon', REASON_FIELDS[p])
        out['preview-imageUrl'] = previewOf(cur, 'imageUrl')
        out['preview-iconUrl'] = previewOf(cur, 'iconUrl')
        return out
      }
      function sameFlat(a, b) {
        var keys = Object.keys(a)
        if (keys.length !== Object.keys(b).length) return false
        for (var i = 0; i < keys.length; i++) if (a[keys[i]] !== b[keys[i]]) return false
        return true
      }

      var InputPrimary = null
      try {
        var ui = require('@deepseek-ai/dsh-client-ui-primitives')
        InputPrimary = (ui && ui.Input) || null
      } catch (e) {
        log('primitives Input unavailable, styled fallback: ' + (e && e.message ? e.message : e))
      }
      var TextInput = InputPrimary || function PlainInput(props) {
        return h('input', Object.assign({}, props, { style: Object.assign({}, SELECT_STYLE, props.style || {}, { height: '36px' }) }))
      }

      function chevron(open) {
        return h('svg', {
          width: 16, height: 16, viewBox: '0 0 16 16',
          style: { color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))', flex: 'none', transition: 'transform .16s', transform: open ? 'rotate(180deg)' : 'none' },
        }, h('path', { d: 'M4 6l4 4 4-4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }))
      }
      /** 一行控件 = label（flex column，6px 间距，上边框分隔，13px 次级标签）。 */
      function fieldRow(labelText, control, key) {
        return h('div', {
          key: key,
          style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER },
        }, h('div', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, labelText), control)
      }
      function checkRow(labelText, checked, onChange, key) {
        return h('label', { key: key, style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' } },
          h('input', { type: 'checkbox', checked: checked, onChange: onChange }),
          h('span', null, labelText))
      }

      /**
       * 通知权限状态区块：实时显示浏览器对 Notification API 的授权状态与下一步引导。
       *  - granted：系统通知可用（按 pushMode 生效）；
       *  - default：未授权，提供「请求授权」按钮（用户手势内请求——Chromium 忽略非手势的自动请求）；
       *  - denied：浏览器已屏蔽（如 Edge 对"不熟悉"站点的自动阻止），引导到地址栏手动允许；
       *  - undefined：非安全上下文（http://IP）或浏览器不支持，引导改用页内提示。
       */
      function notificationPermissionRow(t, onRequest) {
        var statusText, hintText, statusColor = SUBTLE
        var hasApi = typeof Notification !== 'undefined'
        if (!hasApi) {
          statusText = t.permUnsupported
          hintText = t.permUnsupportedHint
        } else if (Notification.permission === 'granted') {
          statusText = t.permGranted
          hintText = ''
          statusColor = 'var(--dsw-alias-success, #2ecc71)'
        } else if (Notification.permission === 'denied') {
          statusText = t.permDenied
          hintText = t.permDeniedHint
          statusColor = 'var(--dsw-alias-warning, #e67e22)'
        } else {
          statusText = t.permDefault
          hintText = t.permDefaultHint
        }
        return h('div', {
          key: 'perm',
          style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER },
        },
          h('div', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t.permTitle),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '12px', color: statusColor } }, statusText),
            hasApi && Notification.permission === 'default'
              ? h('button', {
                type: 'button', onClick: onRequest,
                style: { appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '2px 10px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)' },
              }, t.permRequest)
              : null,
          ),
          hintText
            ? h('div', { style: { fontSize: '12px', color: SUBTLE, lineHeight: 1.6, wordBreak: 'break-word' } }, hintText)
            : null,
        )
      }

      /**
       * 音频胶囊里的播放/暂停图标（内联 SVG，成对使用）：
       *  两者同一 10×10 视图框、同一线重、同一 currentColor，因此外形、大小、基线完全一致。
       *  为什么不用字符：播放字符 ▶（U+25B6）是单色字形，而暂停字符 ⏸（U+23F8）带
       *  Emoji_Presentation，在 Windows 上会渲染成彩色 emoji（大小/基线/颜色都对不上）。
       *  @param {'play'|'pause'} kind
       */
      function audioIconEl(kind) {
        var NS = 'http://www.w3.org/2000/svg'
        var svg = document.createElementNS(NS, 'svg')
        svg.setAttribute('data-icon', kind)
        svg.setAttribute('viewBox', '0 0 10 10')
        svg.setAttribute('width', '9')
        svg.setAttribute('height', '9')
        svg.setAttribute('fill', 'currentColor')
        svg.setAttribute('aria-hidden', 'true')
        svg.style.cssText = 'display:' + (kind === 'play' ? 'block' : 'none') + ';flex:none'
        if (kind === 'play') {
          var tri = document.createElementNS(NS, 'path')
          tri.setAttribute('d', 'M2.2 1.3 8.3 5 2.2 8.7Z')
          svg.appendChild(tri)
        } else {
          var barA = document.createElementNS(NS, 'rect')
          barA.setAttribute('x', '2.1')
          barA.setAttribute('y', '1.3')
          barA.setAttribute('width', '2.2')
          barA.setAttribute('height', '7.4')
          barA.setAttribute('rx', '0.4')
          var barB = document.createElementNS(NS, 'rect')
          barB.setAttribute('x', '5.7')
          barB.setAttribute('y', '1.3')
          barB.setAttribute('width', '2.2')
          barB.setAttribute('height', '7.4')
          barB.setAttribute('rx', '0.4')
          svg.appendChild(barA)
          svg.appendChild(barB)
        }
        return svg
      }

      /**
       * Chip 模板编辑器（contentEditable）：
       *  - 普通文字就是文字，动态信息渲染成内联胶囊（{duration} 等代码永不露出）；
       *  - 胶囊点击移除、＋ 在**光标处**插入（支持插到文字中间）；
       *  - 通栏自适应换行（多行文字全可见），模板字符串无损往返；
       *  - 外部模板变化（预设/载入）重建 DOM；用户输入期间不打扰光标。
       */
      function ChipEditor(props) {
        var editorRef = useRef(null)
        var propsRef = useRef(props)
        propsRef.current = props // 每次渲染刷新：回调用最新 props（挂载句柄不再持有陈旧闭包）
        var lastTpl = useRef(typeof props.template === 'string' ? props.template : '')
        var lastLang = useRef(props.lang || 'zh')
        var everEdited = useRef(false) // 用户是否编辑过（输入/插入）：编辑后删空不再显示默认文案（hint），只留占位提示

        function chipEl(key) {
          var t = tOf(propsRef.current.lang || 'zh')
          var label = t.tokens[key] || key
          // blockMedia：按原因定制标题等纯文字标题场景——{image}/{icon}/{audio} 保持字面文本，不渲染胶囊
          // （+ 插入菜单本就不含它们，这里防手输；发送时 renderTitle 会剥除）
          if (propsRef.current.blockMedia && (key === 'image' || key === 'icon' || key === 'audio')) {
            return document.createTextNode('{' + key + '}')
          }
          var el = document.createElement('span')
          el.setAttribute('data-tok', key)
          el.setAttribute('contenteditable', 'false')
          el.style.cssText = 'display:inline-block;margin:0 3px;padding:0 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,0.35));background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,0.15));color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:20px;cursor:pointer;user-select:none'
          var isMedia = key === 'image' || key === 'icon'
          var isAudio = key === 'audio'
          var mediaSrc = isMedia ? (key === 'image' ? propsRef.current.imageData : propsRef.current.iconData) : ''
          if (isAudio) {
            // 音频标签：喇叭符号 + 试听/暂停按钮 + 独立 ×（点 × 才删除，点本体 = 试听/暂停）
            // 注意：**不在胶囊上缓存音频源**——胶囊是「插标签时」建好的，之后才选音频文件的话
            // 快照会一直停在空串，于是点了试听图标也不切换（bug）。判据一律实时读 props，
            // 见 syncAudioChipIcon。
            el.title = label
            var sp = document.createElement('span')
            sp.textContent = '🔊'
            sp.style.cssText = 'margin-right:3px;vertical-align:-1px'
            el.appendChild(sp)
            el.appendChild(document.createTextNode(label))
            var play = document.createElement('span')
            play.setAttribute('data-play', '1')
            play.title = t.audioPreview
            // 播放/暂停图标统一用内联 SVG（同尺寸、同线重、同为 currentColor）：
            // 原先播放用字符 ▶（U+25B6，单体字/单色），暂停用字符 ⏸（U+23F8）——后者在 Windows 上
            // 命中彩色 emoji 字形，两块图标观感、大小、基线都不一样。现在两个图标同形同款，
            // 只切换显示（见 syncAudioChipIcon）。
            play.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:20px;height:16px;margin-left:5px;border-radius:4px;vertical-align:-1px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,0.22))'
            play.appendChild(audioIconEl('play'))
            play.appendChild(audioIconEl('pause'))
            el.appendChild(play)
            var rmAudio = document.createElement('span')
            rmAudio.setAttribute('data-rm', '1')
            rmAudio.title = t.clearMedia
            rmAudio.style.cssText = 'margin-left:4px;font-weight:bold;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,0.8))'
            rmAudio.textContent = ' ×'
            el.appendChild(rmAudio)
            syncAudioChipIcon(el)
          } else if (isMedia) {
            // 图片/图标标签：缩略图 + 独立 × ——点 × 才删除，点缩略图/文字查看大图（防误删）
            el.title = label
            if (mediaSrc) {
              var th = document.createElement('img')
              th.src = mediaSrc
              th.alt = ''
              th.style.cssText = key === 'icon'
                ? 'width:16px;height:16px;object-fit:cover;border-radius:3px;vertical-align:-3px;margin-right:3px'
                : 'width:24px;height:15px;object-fit:cover;border-radius:3px;vertical-align:-3px;margin-right:3px'
              el.appendChild(th)
            }
            el.appendChild(document.createTextNode(label))
            var rm = document.createElement('span')
            rm.setAttribute('data-rm', '1')
            rm.title = t.clearMedia
            rm.style.cssText = 'margin-left:4px;font-weight:bold;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,0.8))'
            rm.textContent = ' ×'
            el.appendChild(rm)
          } else {
            el.title = label + '（点击移除）'
            el.textContent = label + ' ×'
          }
          el.addEventListener('click', function (e) {
            var attr = (e.target && e.target.getAttribute) ? e.target.getAttribute.bind(e.target) : function () { return null }
            // 只有 × 才删除；音频胶囊的 × 只删标签（不再「点本体即删」，避免误删整段文案）
            if (attr('data-rm')) { removeChipAt(el); return }
            // 音频标签的 ▶ = 试听 / 暂停（同一个提示音再点一次即停）；点本体与 ▶ 同义。
            // 音量/最长播放时长由面板经 onPlayAudio 传入（与「音频」折叠区的试听同口径）；
            // 标题编辑器里手输的 {audio} 没有音频数据、也没有回调，点击即无动作。
            if (isAudio) {
              if (propsRef.current.onPlayAudio) propsRef.current.onPlayAudio(propsRef.current.audioData || '')
              return
            }
            if (isMedia) {
              // 预览 = 完整原图（等比未裁切版，优先），无则回退裁切版
              var s = key === 'image'
                ? (propsRef.current.imagePreview || propsRef.current.imageData)
                : (propsRef.current.iconPreview || propsRef.current.iconData)
              if (s && propsRef.current.onPreview) propsRef.current.onPreview(s)
              return
            }
            removeChipAt(el)
          })
          return el
        }

        /** 刷新音频胶囊的播放图标：正在播自己的提示音 → 暂停图标（再点即停），否则播放图标。
         *  两个图标是同一套内联 SVG（同尺寸同线重），这里只切换显示——
         *  就地进行、不重建 DOM（重建会挪走光标、打断连续删除）。
         *  音频源**实时读 props**（一个编辑器只会属于一个原因、且同状态只允许一个音频标签，
         *  所以这里取 props.audioData 即为该胶囊的音源）：胶囊 DOM 是插标签时建的，
         *  若缓存当时的值，之后再选音频文件就会一直匹配不上、图标永远不切换。 */
        function syncAudioChipIcon(chip) {
          if (!chip || !chip.querySelector) return
          var play = chip.querySelector('[data-play]')
          if (!play) return
          var t = tOf(propsRef.current.lang || 'zh')
          var src = String(propsRef.current.audioData || '')
          var playing = !!src && src === propsRef.current.playingSrc
          var playIcon = play.querySelector('[data-icon="play"]')
          var pauseIcon = play.querySelector('[data-icon="pause"]')
          if (playIcon && pauseIcon) {
            playIcon.style.display = playing ? 'none' : 'block'
            pauseIcon.style.display = playing ? 'block' : 'none'
          } else {
            // 兜底（DOM 被外部改动过等）：退回字符图标，行为不受影响
            play.textContent = playing ? '⏸' : '▶'
          }
          play.title = playing ? t.volumeStop : t.audioPreview
          if (playing) play.setAttribute('data-playing', '1')
          else play.removeAttribute('data-playing')
        }

        /** 播放态变化 → 就地刷新本编辑器内所有音频胶囊的 ▶/⏸（不重建 DOM）。 */
        function syncAllAudioChipIcons() {
          var editor = editorRef.current
          if (!editor || !editor.querySelectorAll) return
          var chips = editor.querySelectorAll('[data-tok="audio"]')
          for (var i = 0; i < chips.length; i++) syncAudioChipIcon(chips[i])
        }

        /** 移除胶囊并把光标恢复到原位置（不再跳到编辑器开头）。 */
        function removeChipAt(el) {
          var editor = editorRef.current
          var next = el.nextSibling
          var prev = el.previousSibling
          // contentEditable 中标签/文本之间常有空文本节点或 <br>（换行占位）。
          // 跳过它们定位光标，让光标落在真实内容旁（可视位置正确）。
          // 注意：连环删标签的真正根因在 onKeyDown 找胶囊时跳过了非空文本节点，见那里。
          while (next && ((next.nodeType === 3 && next.textContent === '') || (next.nodeType === 1 && next.tagName === 'BR'))) next = next.nextSibling
          while (prev && ((prev.nodeType === 3 && prev.textContent === '') || (prev.nodeType === 1 && prev.tagName === 'BR'))) prev = prev.previousSibling
          el.remove()
          if (editor) {
            var range = document.createRange()
            if (next) range.setStartBefore(next)
            else if (prev) range.setStartAfter(prev)
            else { range.selectNodeContents(editor); range.collapse(true) }
            range.collapse(true)
            var sel = window.getSelection()
            sel.removeAllRanges()
            sel.addRange(range)
            editor.focus()
          }
          syncFromDom()
        }

        function domToTemplate() {
          var editor = editorRef.current
          if (!editor) return ''
          var out = ''
          Array.prototype.forEach.call(editor.childNodes, function (node) {
            if (node.nodeType === 3) out += node.textContent
            else if (node.nodeType === 1 && node.hasAttribute('data-tok')) out += '{' + node.getAttribute('data-tok') + '}'
            else if (node.nodeType === 1 && !node.hasAttribute('data-ph')) out += node.textContent || ''
          })
          // 内容仍等于默认文案 → 视为「未改动」，模板保持空（默认语义）
          if (typeof propsRef.current.hint === 'string' && propsRef.current.hint !== '' && out === propsRef.current.hint) return ''
          return out
        }

        function syncFromDom() {
          everEdited.current = true // 任何用户编辑（输入/删除/插入标签）都标记，删空后不再复原默认文案
          var tpl = domToTemplate()
          lastTpl.current = tpl
          // 占位提示只随内容变化：有输入 → 隐藏；清空 → 恢复（hint 可编辑内容或 placeholder）
          if (tpl !== '') clearPlaceholder()
          else if (!domIsEmpty()) {
            // 编辑器里还有内容，但模板渲染结果 === 默认文案（hint）：说明用户删掉的只是媒体标签
            // （如 {audio}），剩下的正文正好回到默认文案。此时若走 rebuild('')，everEdited 为真会让
            // 编辑器变成空白——就是「删掉音频标签后文本框里的字全没了」的根因。
            // 这里只把状态回到「未改动」语义：模板为空串（默认文案），显示原样保留。
            everEdited.current = false
            clearPlaceholder()
            updatePlaceholderState()
          } else {
            rebuild('')
            // 删空后光标恢复到编辑器末尾：否则 rebuild 重建 DOM 会丢光标，
            // 按住 Backspace 无法继续连续删除，且视觉上像「内容自动复原」
            var ed = editorRef.current
            if (ed && document.activeElement === ed) {
              try {
                var range = document.createRange()
                range.selectNodeContents(ed)
                range.collapse(false)
                var sel = window.getSelection()
                sel.removeAllRanges()
                sel.addRange(range)
              } catch (e) { /* noop */ }
            }
          }
          propsRef.current.onChange(tpl)
        }

        /** 编辑器是否真的空了（无文字、无胶囊）——用于区分「用户删空」与「内容恰好等于默认文案」：
         *  前者要保持空（可继续退格），后者不能被抹成空白。 */
        function domIsEmpty() {
          var editor = editorRef.current
          if (!editor) return true
          if (editor.textContent !== '') return false
          return !(editor.querySelector && editor.querySelector('[data-tok]'))
        }

        function clearPlaceholder() {
          // CSS 伪元素占位：输入内容后移除 data-ph-empty 属性即消失（不可选中、不可删除）
          var editor = editorRef.current
          if (!editor) return false
          var had = editor.hasAttribute('data-ph-empty')
          editor.removeAttribute('data-ph-empty')
          return had
        }

        /** 记录光标在编辑器内的「字符/胶囊偏移」（文本节点按字符数、胶囊按 1）。
         *  供 rebuild 重建 DOM 后恢复（图片上传/替换/删除触发重建时保持输入位置，不跳开头）。 */
        function saveCaret(editor) {
          var sel = window.getSelection()
          if (!sel || sel.rangeCount === 0) return null
          var range = sel.getRangeAt(0)
          if (!range.collapsed || !editor.contains(range.startContainer)) return null
          var offset = 0
          var found = false
          function walk(node) {
            if (found) return
            if (node === range.startContainer) { offset += range.startOffset; found = true; return }
            // 胶囊（data-tok）整体算 1 个位置，不深入内部文字——内部文字长度因标签而异
            // （图片胶囊「图片 ×」与文字胶囊「用时 ×」不同），深入会导致偏移权重不一致、恢复漂移
            if (node.nodeType === 1 && node.hasAttribute && node.hasAttribute('data-tok')) { offset += 1; return }
            if (node.nodeType === 3) offset += node.textContent.length
            else {
              for (var i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i])
            }
          }
          walk(editor)
          return found ? offset : null
        }

        /** 按偏移恢复光标；偏移超出内容（编辑器已变空等）→ 落到末尾。 */
        function restoreCaret(editor, offset) {
          if (offset === null || offset === undefined) return
          var target = null
          var targetOffset = 0
          var done = false
          function walk(node) {
            if (done) return
            // 胶囊整体算 1 个位置（与 saveCaret 一致）
            if (node.nodeType === 1 && node.hasAttribute && node.hasAttribute('data-tok')) {
              if (offset <= 0) { target = node; targetOffset = 0; done = true; return }
              offset -= 1
              return
            }
            if (node.nodeType === 3) {
              if (offset <= node.textContent.length) { target = node; targetOffset = offset; done = true; return }
              offset -= node.textContent.length
            } else {
              for (var i = 0; i < node.childNodes.length; i++) { if (done) return; walk(node.childNodes[i]) }
            }
          }
          walk(editor)
          try {
            var range = document.createRange()
            if (!done) { range.selectNodeContents(editor); range.collapse(false) }
            else if (target.nodeType === 3) { range.setStart(target, targetOffset); range.collapse(true) }
            else { range.setStartAfter(target); range.collapse(true) }
            var sel = window.getSelection()
            sel.removeAllRanges()
            sel.addRange(range)
          } catch (e) { /* noop */ }
        }

        /** 占位状态：编辑器真正为空（无文本且无胶囊）时挂 data-ph-empty + data-placeholder（CSS ::before 渲染）。
         *  注意：空模板但显示了 hint（默认文案）时编辑器有内容 → 不显示占位。 */
        function updatePlaceholderState() {
          var editor = editorRef.current
          if (!editor) return
          var hasContent = false
          Array.prototype.forEach.call(editor.childNodes, function (node) {
            if (hasContent) return
            if (node.nodeType === 3 && node.textContent !== '') hasContent = true
            else if (node.nodeType === 1 && node.hasAttribute && node.hasAttribute('data-tok')) hasContent = true
          })
          if (!hasContent) {
            editor.setAttribute('data-ph-empty', '1')
            editor.setAttribute('data-placeholder', typeof propsRef.current.placeholder === 'string' ? propsRef.current.placeholder : '')
          } else {
            editor.removeAttribute('data-ph-empty')
          }
        }

        function rebuild(tpl) {
          var editor = editorRef.current
          if (!editor) return
          // 重建前保存光标（图片上传/替换/删除等触发 rebuild 时保持输入位置，不跳开头）
          var caret = saveCaret(editor)
          lastTpl.current = typeof tpl === 'string' ? tpl : ''
          editor.textContent = ''
          var tplStr = typeof tpl === 'string' ? tpl : ''
          // 空模板：优先显示默认文案（hint，可编辑的真实内容——默认预设下所见即默认推送文案）；
          // 用户编辑过再删空（everEdited）→ 不显示默认文案（避免「删完自动复原」），只留 CSS 占位提示
          var shown = tplStr !== ''
            ? tplStr
            : (everEdited.current ? '' : (typeof propsRef.current.hint === 'string' ? propsRef.current.hint : ''))
          if (shown !== '') {
            var parts = parseTemplate(shown)
            parts.forEach(function (seg) {
              if (seg.type === 'text') {
                if (seg.value !== '') editor.appendChild(document.createTextNode(seg.value))
              } else {
                editor.appendChild(chipEl(seg.key))
              }
            })
          }
          updatePlaceholderState()
          // 重建后恢复光标（若原光标在编辑器内；内容变化导致偏移漂移时尽量贴近原位置）
          restoreCaret(editor, caret)
        }

        function insertAtCaret(key) {
          var editor = editorRef.current
          if (!editor) return
          clearPlaceholder()
          var sel = window.getSelection()
          var range = null
          if (sel && sel.rangeCount > 0 && editor.contains(sel.anchorNode)) range = sel.getRangeAt(0)
          if (!range) {
            range = document.createRange()
            range.selectNodeContents(editor)
            range.collapse(false)
          }
          var chip = chipEl(key)
          range.deleteContents()
          range.insertNode(chip)
          range.setStartAfter(chip)
          range.collapse(true)
          sel.removeAllRanges()
          sel.addRange(range)
          editor.focus()
          syncFromDom()
        }

        useEffect(function () {
          var lang = props.lang || 'zh'
          if (props.template !== lastTpl.current || lang !== lastLang.current) {
            lastLang.current = lang
            // 外部模板变化（载入预设/切换语言）= 新上下文 → 重置「已编辑」标记，默认预设下重新显示默认文案
            if (props.template !== lastTpl.current) everEdited.current = false
            rebuild(props.template)
          }
          // 仅外部变化（模板/语言）时重建；用户输入路径 lastTpl 已同步，不打扰光标
        }, [props.template, props.lang])

        // 图片/图标数据变化（上传完成/替换/清除）→ 按需重建 DOM，让 {image}/{icon} 标签立即显示新缩略图。
        // 删除胶囊路径（点 × / Backspace）removeChipAt 已同步 DOM：模板中已无该媒体标签、DOM 中也没有
        // 对应胶囊 → 无需重建（重建会因偏移近似把光标挪走，导致「跳前/消失」，无法连贯删除）。
        useEffect(function () {
          var ed = editorRef.current
          var need = false
          if (!ed) need = true
          else {
            var chips = ed.querySelectorAll('[data-tok="image"], [data-tok="icon"]')
            for (var i = 0; i < chips.length && !need; i++) {
              var key = chips[i].getAttribute('data-tok')
              var cur = key === 'image' ? props.imageData : props.iconData
              var img = chips[i].querySelector('img')
              // 有数据但胶囊里没有对应缩略图（或缩略图是旧图）→ 需要重建刷新
              if (cur && (!img || img.getAttribute('src') !== cur)) need = true
            }
          }
          if (need) rebuild(props.template)
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [props.imageData, props.iconData])

        // 提示音播放态变化（点 ▶ / 停止 / 播完 / 换成播另一首）→ 就地刷新音频胶囊的 ▶ ↔ ⏸。
        // 就地改图标而不 rebuild：重建会挪光标、也会把正在输入的 DOM 重写一遍。
        useEffect(function () {
          syncAllAudioChipIcons()
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [props.playingSrc])

        useEffect(function () {
          var editor = editorRef.current
          if (editor) rebuild(props.template)
          if (props.onReady) props.onReady({ insertAtCaret: insertAtCaret })
          // 注入占位 CSS：contentEditable 无原生 placeholder，用 ::before 伪元素模拟
          // （不可选中、不可删除、不进入文本流——与 input 的 placeholder 行为一致）。
          // 按「当前 document 里是否有该 style」判断（幂等），而非 window 标志——
          // 宿主重建/切换 document 时 window 标志残留会导致不再注入、占位消失。
          try {
            if (!document.querySelector('style[data-dsn-ph-css]')) {
              var st = document.createElement('style')
              st.setAttribute('data-dsn-ph-css', '1')
              st.textContent = '[data-dsn-ph][data-ph-empty]::before{content:attr(data-placeholder);color:rgba(127,127,127,0.5);pointer-events:none;user-select:none;white-space:pre-wrap}select:focus{outline:none!important;box-shadow:none!important}'
              ;(document.head || document.documentElement).appendChild(st)
            }
          } catch (e) { /* noop */ }
          return function () { if (props.onReady) props.onReady(null) }
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [])

        return h('div', {
          ref: editorRef,
          'data-dsn-ph': '1',
          contentEditable: true,
          suppressContentEditableWarning: true,
          onInput: syncFromDom,
          onMouseDown: function () {
            // 空编辑器点击：光标移到最前（占位位置）——与原生 input placeholder 一致，输入文字从最左开始
            var ed = editorRef.current
            if (ed && !ed.textContent && !ed.querySelector('[data-tok]')) {
              try {
                var range = document.createRange()
                range.selectNodeContents(ed)
                range.collapse(true)
                var sel = window.getSelection()
                sel.removeAllRanges()
                sel.addRange(range)
              } catch (e) { /* noop */ }
            }
          },
          onKeyDown: function (e) {
            if (e.key === 'Enter') { e.preventDefault(); return }
            // Ctrl/Cmd+A：手动扩选“全部子节点（含胶囊）”——浏览器全选天然跳过
            // contenteditable=false 的胶囊，导致全选删除后胶囊残留
            if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
              var editor = editorRef.current
              if (editor) {
                e.preventDefault()
                var range = document.createRange()
                range.selectNodeContents(editor)
                var sel = window.getSelection()
                sel.removeAllRanges()
                sel.addRange(range)
              }
              return
            }
            if (e.key === 'Backspace' || e.key === 'Delete') {
              // 删除紧邻的胶囊时手动处理：浏览器删除 contenteditable=false 元素后会把光标乱跳
              // （常跳到编辑器开头），这里走 removeChipAt（光标恢复到删除位置）
              var sel = window.getSelection()
              var range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null
              var target = null
              if (range && range.collapsed) {
                var cc = range.startContainer
                if (e.key === 'Backspace') {
                  if (cc.nodeType === 3 && range.startOffset === 0) target = cc.previousSibling
                  else if (cc.nodeType === 3 && range.startOffset > 0) { /* 文本中间，正常删字符 */ }
                  // 光标停在元素容器内（如胶囊后、编辑器末尾）：按子节点序号取前一个
                  else if (cc.nodeType === 1 && range.startOffset > 0) target = cc.childNodes[range.startOffset - 1]
                } else {
                  if (cc.nodeType === 3 && range.startOffset === cc.length) target = cc.nextSibling
                  // 光标停在元素容器内（如胶囊前）：按子节点序号取当前一个
                  else if (cc.nodeType === 1 && range.startOffset < cc.childNodes.length) target = cc.childNodes[range.startOffset]
                }
                // 只跳过「空文本节点」找胶囊；一遇到非空文本必须停——
                // 此时光标紧邻的是真实文字，应交给浏览器删字符。
                // 若跳过文字继续找胶囊，连按 Back 会把标签全删光、删完标签才轮到文字
                //（例：【A】123【B】456【C】末尾按 3 下：修复前删掉 C、B、A 得 "123456"；
                //  修复后删掉 C、"6"、"5" 得 【A】123【B】4）。
                while (target && target.nodeType === 3 && target.textContent === '') target = e.key === 'Backspace' ? target.previousSibling : target.nextSibling
                if (target && target.hasAttribute && target.hasAttribute('data-tok')) {
                  e.preventDefault()
                  removeChipAt(target)
                  return
                }
              }
              // 普通文本删除：交给浏览器（会在下一拍触发 input），删除文本的残留交给 syncFromDom
              setTimeout(syncFromDom, 0)
            }
          },
          onPaste: function (e) {
            e.preventDefault()
            clearPlaceholder()
            var text = (e.clipboardData || window.clipboardData || {}).getData ? (e.clipboardData || window.clipboardData).getData('text/plain') : ''
            if (!text) return
            try { document.execCommand('insertText', false, text) } catch (err) { /* noop */ }
            setTimeout(syncFromDom, 0)
          },
          style: {
            minHeight: '38px', padding: props.compact ? '9px 8px' : '9px 10px', borderRadius: '8px',
            border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
            background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '13px',
            lineHeight: '20px', outline: 'none', wordBreak: 'break-word',
            boxSizing: 'border-box', // 与普通 input 高度一致（minHeight 含 padding/border）
          },
        })
      }

      /** 各语言「会话」前缀（用于默认提示中在标签内插入会话标题标签）。 */
      var SESSION_PREFIX = { zh: '会话', 'zh-tw': '會話', en: 'Session ', ja: 'セッション', ko: '세션 ' }

      /** 各语言「请点击查看」尾句。 */
      var CLICK_SEE = { zh: '，请点击查看。', 'zh-tw': '，請點擊查看。', en: '. Click to view.', ja: '。クリックして表示。', ko: '. 클릭하여 확인.' }

      /** 提问行的默认文案（空模板时编辑器显示的 hint，与宿主 DEFAULT_PHRASES.question 逐字对齐；
       *  {question} 是胶囊标签，发送时替换为实际提问文本——所见即所推）。 */
      var QUESTION_DEFAULT_HINTS = {
        zh: 'AI 向你提问：{question}',
        'zh-tw': 'AI 向你提問：{question}',
        en: 'AI is asking: {question}',
        ja: 'AI からの質問：{question}',
        ko: 'AI가 질문합니다: {question}',
      }

      /** 内置默认内容的提示串（空模板时直接展示真实默认效果：会话「{title}」已{状态}，请点击查看）。
       *  提问行为专属句式（AI 向你提问：{question}），不走「会话…」拼装。 */
      function defaultHintOf(field, langCode) {
        var lang = LANG_IDS.indexOf(langCode) >= 0 ? langCode : 'zh'
        if (field === 'question') return QUESTION_DEFAULT_HINTS[lang] || 'AI 向你提问：{question}'
        var tt = tOf(lang)
        var label = (tt.kindLabels && tt.kindLabels[field]) || tt.samples.label
        var prefix = SESSION_PREFIX[lang] || '会话'
        var rest = String(label).slice(prefix.length) // 剥掉「会话」前缀，保留原因后缀（已完成/中止/…）
        var titleTag = lang === 'en' ? '"{title}"' : '「{title}」'
        return prefix + titleTag + ((lang === 'en' || lang === 'ko') ? ' ' : '') + rest + (CLICK_SEE[lang] || '，请点击查看。')
      }

      return function SettingsCard(props) {
        // 首次渲染时才绑定设置服务（apply 早期它可能还没就绪），此后复用同一实例。
        var scopeRef = useRef(null)
        var boundRef = useRef(false)
        if (!boundRef.current) { boundRef.current = true; scopeRef.current = bindScope() }
        var scope = scopeRef.current
        // 设置服务缺席（极老宿主或未装载设置插件）→ 不渲染卡片，避免空指针崩掉设置页。
        if (scope === null || typeof scope.getSnapshot !== 'function') return null
        // 0.2.0 插件页的 keyed 槽位会按 view 取用：'summary' 只要一行说明（缺描述时的
        // 行内回退），'page' 才是完整表单。两处都注册了本组件，用同一个 scope。
        if (props && props.view === 'summary') {
          var sumSnap = scope.getSnapshot() || {}
          var sumLang = ((sumSnap && sumSnap.value) || {}).language
          return h('span', null, tOf(LANG_IDS.indexOf(sumLang) >= 0 ? sumLang : 'zh').subtitle)
        }
        var statePair = useState(scope.getSnapshot())
        var snap = statePair[0]
        var setSnap = statePair[1]
        useEffect(function () {
          return scope.subscribe(function () {
            setSnap(scope.getSnapshot())
          })
        }, [])

        // 展开态按宿主给的上下文分流：
        //  - popover（页脚铃铛的自绘浮层）：不渲染折叠头、恒展开——标题由浮层承担；
        //  - 独立页签（宿主不传 view）：默认展开，整页就是本面板；
        //  - 插件页的 bundle/row 配置位（view:'page'）：保持折叠，免得一进插件页就占满。
        var isPopover = !!(props && props.popover)
        var openState = useState(isPopover || !(props && props.view))
        var open = openState[0]
        var setOpen = openState[1]
        var draftState = useState(null)
        var draft = draftState[0]
        var setDraft = draftState[1]
        // 最新 draft 引用：保存回调等异步路径读取「此刻」的草稿（闭包里的 draft 是触发时快照，P0-3）
        var draftRef = useRef(null)
        draftRef.current = draft
        var noteState = useState('')
        var note = noteState[0]
        var setNote = noteState[1]
        // 保存中（写库期间禁用保存/重置/放弃）：一次保存是多次串行写，大音频下可能持续数秒，
        // 不禁用的话连点会叠加多轮写入（每轮都是一次全量落盘 + 整段设置回传给客户端）。
        var savingState = useState(false)
        var saving = savingState[0]
        var setSaving = savingState[1]
        var justSavedState = useState(false) // 保存成功后显示「点击刷新」链接
        var justSaved = justSavedState[0]
        var setJustSaved = justSavedState[1]
        var menuState = useState(null) // 当前展开「＋插入信息」菜单的字段名（null=关闭）
        var menuFor = menuState[0]
        var setMenuFor = menuState[1]
        var editorRefs = useRef({}) // field -> { insertAtCaret } 句柄
        // 提示音播放态：订阅播放器（胶囊 ▶ ↔ ⏸、「试听」↔「停止」随实际播放刷新；
        // 试听播完/被停止/卸载时自动回到 ▶）。面板卸载即退订，不留已卸载组件的 setState。
        var playingState = useState(playingAudioSrc())
        var playingSrc = playingState[0]
        var setPlayingSrc = playingState[1]
        useEffect(function () { return subscribeAudioState(setPlayingSrc) }, [])
        var customState = useState(loadCustomPresets()) // 用户自定义预设库（localStorage）
        var customPresets = customState[0]
        var setCustomPresets = customState[1]
        var activeState = useState(null) // 当前表单「来自」哪个预设：{ id, name, custom, src } | null（只读来源指示/覆盖目标）
        var activePreset = activeState[0]
        var setActivePreset = activeState[1]
        var namingState = useState(false) // 另存为的名字输入行
        var naming = namingState[0]
        var setNaming = namingState[1]
        var renameTargetState = useState(null) // 重命名模式：非 null = 正在重命名的自定义预设 id
        var renameTarget = renameTargetState[0]
        var setRenameTarget = renameTargetState[1]
        var nameState = useState('')
        var newName = nameState[0]
        var setName = nameState[1]
        var permTickState = useState(0) // 通知权限状态刷新计数（请求授权后 setPermTick(+1) 重渲染）
        var permTick = permTickState[0]
        var setPermTick = permTickState[1]
        var titleFoldState = useState(false) // 「标题」折叠区（全局推送标题 + 按原因定制标题）展开状态
        var titleFoldOpen = titleFoldState[0]
        var setTitleFoldOpen = titleFoldState[1]
        var audioFoldState = useState(true) // 「音频」折叠区（提示音音量 + 最长播放时长）展开状态：**默认展开**
        var audioFoldOpen = audioFoldState[0]
        var setAudioFoldOpen = audioFoldState[1]
        var imageFoldState = useState(false) // 「图片」折叠区（通知大图 / 通知图标）展开状态：默认收起（与「标题」一致）
        var imageFoldOpen = imageFoldState[0]
        var setImageFoldOpen = imageFoldState[1]
        var titleMenuState = useState(false) // 推送标题的「＋ 插入信息」菜单展开状态
        var titleMenuOpen = titleMenuState[0]
        var setTitleMenuOpen = titleMenuState[1]
        var ttMenuState = useState(null) // 「按原因定制标题」某行的「+」插入菜单展开状态（null = 收起）
        var ttMenuFor = ttMenuState[0]
        var setTtMenuFor = ttMenuState[1]
        var ttHandles = useRef({}) // 按原因定制标题各行的 ChipEditor 句柄（插入信息到光标处）
        var tplOpenState = useState(true) // 「内容」折叠区展开状态（默认展开：打开面板即可编辑各原因正文）
        var tplOpen = tplOpenState[0]
        var setTplOpen = tplOpenState[1]
        var previewState = useState(null) // 大图预览（lightbox）：非空 = 正在预览该 data URI/URL
        var previewUrl = previewState[0]
        var setPreviewUrl = previewState[1]

        /** 用户手势内请求通知权限（Chromium 忽略非手势的自动请求，必须由点击触发）；授权结果经重渲染刷新状态区。 */
        function requestPermissionNow() {
          try {
            if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
              var req = Notification.requestPermission()
              if (req && typeof req.then === 'function') {
                req.then(function (p) {
                  log('user-gesture notification permission → ' + p)
                  setPermTick(permTick + 1)
                }).catch(function () { setPermTick(permTick + 1) })
              } else {
                setPermTick(permTick + 1)
              }
            }
          } catch (e) { /* noop */ }
        }

        var ready = snap.status === 'ready'
        var value = (snap && snap.value) || {}
        var cur = draft === null ? value : draft
        var dirty = draft !== null && !sameFlat(flatOf(draft), flatOf(value))
        var t = tOf(cur.language) // 面板语言随「语言」切换即时更新
        // 预设下拉显示「当前应用的预设」：载入来源优先，其次自动匹配（进入面板即显示当前应用项）
        var shownPresetId = activePreset !== null ? activePreset.id : presetIdOf(cur, customPresets)
        var shownEntry = null
        var shownCustom = false
        var ei
        for (ei = 0; ei < PRESETS.length; ei++) if (PRESETS[ei].id === shownPresetId) { shownEntry = PRESETS[ei]; break }
        if (!shownEntry && shownPresetId !== 'custom') {
          for (ei = 0; ei < customPresets.length; ei++) if (customPresets[ei].id === shownPresetId) { shownEntry = customPresets[ei]; shownCustom = true; break }
        }

        function setVal(key, x) {
          // 函数式更新：以**最新** draft 为基准（而非渲染闭包 cur）——
          // 图片上传等异步回调（FileReader/压缩）晚于点击事件执行，若用旧 cur
          // Object.assign 会把期间刚插入的 {image} 等模板更新覆盖掉（标签消失 bug）。
          setDraft(function (prev) {
            var base = prev === null ? value : prev
            var next = Object.assign({}, base)
            next[key] = x
            return next
          })
          setNote('')
          setJustSaved(false)
        }

        /** 载入内置或自定义预设到表单（下拉只负责载入，不跟踪表单状态）。 */
        function loadPreset(entry, custom) {
          var flat = flatOf(cur)
          var next = Object.assign({}, cur)
          // 多语言风格预设：按当前语言取文案；language 为 null/空 → 保留当前界面语言（不强制切换）
          var lang = LANG_IDS.indexOf(cur.language) >= 0 ? cur.language : 'zh'
          var loc = entry.i18n ? (entry.i18n[lang] || entry.i18n.zh || entry) : entry
          next.language = entry.language || cur.language
          next.titleTemplate = String(entry.titleTemplate ?? '')
          var lt = (loc.templates && typeof loc.templates === 'object') ? loc.templates : {}
          for (var j = 0; j < REASON_FIELDS.length; j++) next['tpl-' + REASON_FIELDS[j]] = typeof lt[REASON_FIELDS[j]] === 'string' ? lt[REASON_FIELDS[j]] : ''
          // 按原因定制标题（旧预设可能没有 → 空）
          var et = (loc.titleTemplates && typeof loc.titleTemplates === 'object') ? loc.titleTemplates : {}
          for (var t2 = 0; t2 < REASON_FIELDS.length; t2++) next['tt-' + REASON_FIELDS[t2]] = typeof et[REASON_FIELDS[t2]] === 'string' ? et[REASON_FIELDS[t2]] : ''
          // 通知媒体（大图/图标 + 完整预览版；旧预设缺失 → 清空）
          next.imageUrl = String(entry.imageUrl ?? '')
          next.iconUrl = String(entry.iconUrl ?? '')
          next['preview-imageUrl'] = String(entry.imagePreviewUrl ?? '')
          next['preview-iconUrl'] = String(entry.iconPreviewUrl ?? '')
          // 音量随预设一并载入（旧预设无此字段 → 保留当前值）
          if (typeof entry.volume === 'number' && Number.isFinite(entry.volume) && entry.volume >= 0 && entry.volume <= 1) next.volume = entry.volume
          // 最长播放时长同理（旧预设无此字段 → 保留当前值；0 = 不限制是合法值）
          if (typeof entry.maxDuration === 'number' && Number.isFinite(entry.maxDuration) && entry.maxDuration >= 0) next.maxDuration = entry.maxDuration
          var ei = (entry.images && typeof entry.images === 'object') ? entry.images : {}
          var eic = (entry.icons && typeof entry.icons === 'object') ? entry.icons : {}
          var eip = (entry.imagePreviews && typeof entry.imagePreviews === 'object') ? entry.imagePreviews : {}
          var eicp = (entry.iconPreviews && typeof entry.iconPreviews === 'object') ? entry.iconPreviews : {}
          for (var t3 = 0; t3 < REASON_FIELDS.length; t3++) {
            var f3 = REASON_FIELDS[t3]
            next['img-' + f3] = typeof ei[f3] === 'string' ? ei[f3] : ''
            next['icon-' + f3] = typeof eic[f3] === 'string' ? eic[f3] : ''
            next['pv-img-' + f3] = typeof eip[f3] === 'string' ? eip[f3] : ''
            next['pv-icon-' + f3] = typeof eicp[f3] === 'string' ? eicp[f3] : ''
          }
          // 提示音（旧预设缺失 → 清空）：载入后再按新模板的 {audio} 标签过滤一遍——
          // 预设正文里没有该标签就不保留数据（标签即数据开关，与保存路径同口径）
          var eau = (entry.audios && typeof entry.audios === 'object') ? entry.audios : {}
          for (var t4 = 0; t4 < REASON_FIELDS.length; t4++) {
            var f4 = REASON_FIELDS[t4]
            next['audio-' + f4] = typeof eau[f4] === 'string' ? eau[f4] : ''
          }
          var eflux = audioMapOf(next)
          for (var t5 = 0; t5 < REASON_FIELDS.length; t5++) next['audio-' + REASON_FIELDS[t5]] = eflux[REASON_FIELDS[t5]]
          setDraft(next)
          setNote('')
          setJustSaved(false)
          setActivePreset({ id: entry.id, name: custom ? entry.name : null, custom: custom, src: entry })
        }

        function flatTemplatesOf(x) {
          var flat = flatOf(x)
          var templates = {}
          for (var i = 0; i < REASON_FIELDS.length; i++) {
            var k = REASON_FIELDS[i]
            templates[k] = flat['tpl-' + k]
          }
          return templates
        }

        function saveAsCustom() {
          var name = newName.trim()
          if (!name) { setNote(t.presetNameRequired); return }
          // P2-2：同名预设提示（下拉同名条目无法区分）
          for (var ni = 0; ni < customPresets.length; ni++) {
            if (String(customPresets[ni].name ?? '').trim() === name) { setNote(t.presetNameExists); return }
          }
          var flat = flatOf(cur)
          var images = {}
          var icons = {}
          var imagePreviews = {}
          var iconPreviews = {}
          for (var si = 0; si < REASON_FIELDS.length; si++) {
            var sk = REASON_FIELDS[si]
            images[sk] = flat['img-' + sk]
            icons[sk] = flat['icon-' + sk]
            imagePreviews[sk] = flat['pv-img-' + sk]
            iconPreviews[sk] = flat['pv-icon-' + sk]
          }
          var audios = audioMapOf(cur)
          var cp = {
            // P2-1：加随机后缀，避免同毫秒两次另存为 id 冲突（与 renameCustom 一致）
            id: 'cu-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            name: name,
            language: LANG_IDS.indexOf(cur.language) >= 0 ? cur.language : 'zh',
            titleTemplate: flat.titleTemplate,
            titleTemplates: flat.titleTemplates,
            templates: flatTemplatesOf(cur),
            // 通知媒体（大图/图标 + 完整预览版）一并存入预设；默认预设保持留空
            imageUrl: flat.imageUrl,
            iconUrl: flat.iconUrl,
            imagePreviewUrl: flat['preview-imageUrl'],
            iconPreviewUrl: flat['preview-iconUrl'],
            images: images,
            icons: icons,
            imagePreviews: imagePreviews,
            iconPreviews: iconPreviews,
            // 提示音（仅模板带 {audio} 的原因）+ 音量 + 最长播放时长：一并存入预设
            audios: audios,
            volume: volumeOf(cur),
            maxDuration: maxDurationOf(cur),
          }
          var next = customPresets.concat([cp])
          setCustomPresets(next)
          saveCustomPresets(next)
          setActivePreset({ id: cp.id, name: name, custom: true, src: cp })
          setNaming(false)
          setName('')
          setNote(t.customSaved)
          log('custom preset saved: ' + name)
        }

        function deleteCustom() {
          if (!shownCustom || !shownEntry) return
          // P0-1：误点即永久丢失（预设含 5 原因模板 + 图片 data URI）→ 删除前确认
          if (!window.confirm(t.customDeleteConfirm)) return
          var next = customPresets.filter(function (cp) { return cp.id !== shownEntry.id })
          setCustomPresets(next)
          saveCustomPresets(next)
          setActivePreset(null)
          // 删除的是当前使用的预设：表单恢复为**宿主已保存值**（而非默认值）——
          // 避免「表单变默认 → dirty → 用户误点保存 → 宿主配置被覆盖为默认」的不可恢复覆盖（P0-2）；
          // 宿主值含当前语言，天然满足「删除保留语言」（P1-1）
          if (shownEntry.id === (activePreset && activePreset.id)) {
            setDraft(Object.assign({}, value))
            setNote(t.presetDeletedKeepApplied) // 「已应用配置不受影响」提示
          } else {
            setNote(t.customDeleted)
          }
          log('custom preset deleted')
        }

        function renameCustom() {
          if (!renameTarget) return
          var name = newName.trim()
          if (!name) { setNote(t.presetNameRequired); return }
          var renamed = null
          // 未命名预设（自动保存产生、无名字）重命名时升级为具名预设：换用 cu- 前缀 id。
          // 否则 isUnnamedId(id) 恒真，下拉永远显示「未命名」，改名看似无效。
          var newId = isUnnamedId(renameTarget)
            ? 'cu-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
            : renameTarget
          var next = customPresets.map(function (cp) {
            if (cp.id === renameTarget) {
              renamed = Object.assign({}, cp, { name: name })
              if (newId !== renameTarget) renamed.id = newId
              return renamed
            }
            return cp
          })
          setCustomPresets(next)
          saveCustomPresets(next)
          setRenameTarget(null)
          setName('')
          setNote(t.customUpdated)
          log('custom preset renamed: ' + name)
          // 若重命名的是当前使用的预设 → 同步 activePreset（下拉显示新名字）
          if (activePreset && activePreset.id === renameTarget && renamed) {
            setActivePreset({ id: newId, name: name, custom: true, src: renamed })
          }
        }

        function save() {
          var flat = flatOf(cur)
          var templates = {}
          var titleTemplates = {}
          var images = {}
          var icons = {}
          var imagePreviews = {}
          var iconPreviews = {}
          var audios = {}
          for (var i = 0; i < REASON_FIELDS.length; i++) {
            var k = REASON_FIELDS[i]
            // 写库前强制「同个状态只允许一个 {audio}」：编辑器已拦，仍防手输/粘贴残留的重复标签
            templates[k] = dedupeAudioTag(flat['tpl-' + k])
            titleTemplates[k] = flat['tt-' + k]
            // 标签即数据开关：模板里没有 {image}/{icon}/{audio} 时对应数据一并清空（删除标签即删除该媒体数据）
            var hasImg = String(flat['tpl-' + k]).indexOf('{image}') >= 0
            var hasIcon = String(flat['tpl-' + k]).indexOf('{icon}') >= 0
            var hasAudio = hasAudioTag(templates[k])
            images[k] = hasImg ? flat['img-' + k] : ''
            imagePreviews[k] = hasImg ? flat['pv-img-' + k] : ''
            icons[k] = hasIcon ? flat['icon-' + k] : ''
            iconPreviews[k] = hasIcon ? flat['pv-icon-' + k] : ''
            audios[k] = hasAudio ? flat['audio-' + k] : ''
          }
          setNote(t.saving)
          setSaving(true)
          // 只写**变化**的字段：一次 scope.set 就是一次「取文件锁 + 全量 YAML 解析/渲染/落盘 +
          // 整段设置视图回传客户端」，18 个字段全写在大音频下会被放大 18 倍（实测 5 MB 音频时
          // 单次回传 13 MB、18 次约 240 MB）。逐字段比对已保存值，没变的一律不写——
          // 上传/删除音频后典型只有 2~3 个字段变化，等于直接砍掉约 85% 的保存开销。
          var plans = [
            { key: 'language', next: flat.language, prev: langOfValue(value) },
            { key: 'templates', next: templates, prev: savedMapOf(value, 'templates') },
            { key: 'titleTemplate', next: flat.titleTemplate, prev: strOfValue(value, 'titleTemplate') },
            { key: 'titleTemplates', next: titleTemplates, prev: savedMapOf(value, 'titleTemplates') },
            { key: 'pushModeBlur', next: flat.pushModeBlur, prev: effectiveModeOf(value, false) },
            { key: 'pushModeFocus', next: flat.pushModeFocus, prev: effectiveModeOf(value, true) },
            { key: 'skipSubagents', next: flat.skipSubagents === true, prev: value.skipSubagents === true },
            { key: 'imageUrl', next: flat.imageUrl, prev: strOfValue(value, 'imageUrl') },
            { key: 'iconUrl', next: flat.iconUrl, prev: strOfValue(value, 'iconUrl') },
            { key: 'imagePreviewUrl', next: flat['preview-imageUrl'], prev: strOfValue(value, 'imagePreviewUrl') },
            { key: 'iconPreviewUrl', next: flat['preview-iconUrl'], prev: strOfValue(value, 'iconPreviewUrl') },
            { key: 'images', next: images, prev: savedMapOf(value, 'images') },
            { key: 'icons', next: icons, prev: savedMapOf(value, 'icons') },
            { key: 'imagePreviews', next: imagePreviews, prev: savedMapOf(value, 'imagePreviews') },
            { key: 'iconPreviews', next: iconPreviews, prev: savedMapOf(value, 'iconPreviews') },
            { key: 'audios', next: audios, prev: savedMapOf(value, 'audios') },
            { key: 'globalAudio', next: globalAudioOf(cur), prev: strOfValue(value, 'globalAudio') },
            { key: 'volume', next: volumeOf(cur), prev: volumeOf(value) },
            { key: 'maxDuration', next: maxDurationOf(cur), prev: maxDurationOf(value) },
          ]
          var tasks = []
          for (var pi = 0; pi < plans.length; pi++) {
            if (!samePlanValue(plans[pi].next, plans[pi].prev)) tasks.push(scope.set(plans[pi].key, plans[pi].next))
          }
          log('settings save: ' + tasks.length + '/' + plans.length + ' fields changed')
          // P1-3：串行写 scope 字段（失败即停，明确已写数量；不再 Promise.all 静默部分成功）
          var serialDone = 0
          var chain = Promise.resolve()
          for (var si2 = 0; si2 < tasks.length; si2++) {
            ;(function (task) {
              chain = chain.then(function () { return task }).then(function () { serialDone++ })
            })(tasks[si2])
          }
          chain.then(function () {
            setSaving(false)
            // P0-3：保存快照——回调使用触发保存时的值，避免保存期间用户操作（删预设/编辑）导致闭包陈旧竞态
            var snapCustom = customPresets.slice()
            var snapShownCustom = shownCustom
            var snapShownEntry = shownEntry
            var snapFlat = flatOf(cur)
            // 预设自动同步：
            //  - 来源是自定义预设（含未命名预设）→ 更新它；
            //  - 来源是默认/空白 → 【若已有未命名预设则继续编号新建】未命名预设 2/3…
            var lang = LANG_IDS.indexOf(snapFlat.language) >= 0 ? snapFlat.language : 'zh'
            var targetId
            var entry
            var list
            var found = null
            // 通知媒体随预设一并保存（全局 + 按原因）：否则保存后的新/更新预设丢图，
            // 且重开面板时 presetIdOf 会误匹配无图的默认预设
            var media = {
              imageUrl: String(snapFlat.imageUrl ?? ''),
              iconUrl: String(snapFlat.iconUrl ?? ''),
              imagePreviewUrl: String(snapFlat['preview-imageUrl'] ?? ''),
              iconPreviewUrl: String(snapFlat['preview-iconUrl'] ?? ''),
              images: images,
              icons: icons,
              imagePreviews: imagePreviews,
              iconPreviews: iconPreviews,
              audios: audios,
              volume: volumeOf(cur),
              maxDuration: maxDurationOf(cur),
            }
            if (snapShownCustom && snapShownEntry) {
              targetId = snapShownEntry.id
              entry = Object.assign({}, snapShownEntry, { language: lang, titleTemplate: snapFlat.titleTemplate, titleTemplates: titleTemplates, templates: templates }, media)
              list = snapCustom.map(function (cp) {
                if (cp.id === targetId) { found = Object.assign({}, cp, entry); return found }
                return cp
              })
              if (!found) { list = list.concat([entry]); found = entry }
            } else {
              // P2-6：当前配置与默认完全一致（未做任何修改）→ 保存无意义，跳过重复新建
              if (presetIdOf(cur, customPresets) === 'default') {
                setNote(t.noChange)
                setDraft(null)
                setJustSaved(true)
                log('settings saved (matches default); no new preset created')
                return
              }
              var n = nextUnnamedNumber(snapCustom)
              targetId = n === 1 ? 'unnamed' : 'unnamed-' + n
              entry = Object.assign({ id: targetId, name: null, auto: true, language: lang, titleTemplate: snapFlat.titleTemplate, titleTemplates: titleTemplates, templates: templates }, media)
              list = snapCustom.concat([entry])
              found = entry
            }
            setCustomPresets(list)
            saveCustomPresets(list)
            setActivePreset({ id: targetId, custom: true, src: found })
            // P0-3：保存期间用户是否又改了草稿？改了则保留草稿并提示（不清空用户输入）
            var nowDraft = draftRef.current
            if (nowDraft !== null && !sameFlat(flatOf(nowDraft), snapFlat)) {
              setNote(t.saveDuringEdit)
              setJustSaved(true)
              log('settings saved; preset synced: ' + targetId + ' (edits during save kept)')
            } else {
              setDraft(null)
              setNote(t.saved)
              setJustSaved(true)
              log('settings saved; preset synced: ' + targetId + ' (wrote ' + serialDone + '/' + tasks.length + ')')
            }
          }).catch(function (e) {
            setSaving(false)
            setNote(t.saveFailed + (e && e.message ? e.message : e) + '（已写入 ' + serialDone + '/' + tasks.length + ' 项）')
            log('settings save failed at ' + serialDone + '/' + tasks.length + ': ' + (e && e.message ? e.message : e))
          })
        }

        /**
         * 本地图片 → 两份 data URI（canvas、JPEG 0.8），回调 cb({ media, full })：
         *  - media：通知媒体版——maxSize 宽 + cropAspect>0 时**中心裁切（cover）**（Windows toast hero 约 16:9、
         *    图标 1:1），裁切后 = 通知里显示的图（所见即所得）；cropAspect=0 时等比不裁切。小图不放大。
         *  - full：完整预览版——等比缩放至最长边 1024px（不裁切，保原比例），供点击缩略图时 lightbox 查看原图
         *    （不被裁切；小图不放大）。单张约 60~250KB。
         */
        function compressImageFile(file, cb, maxSize, cropAspect) {
          try {
            if (!file || String(file.type || '').indexOf('image/') !== 0) { cb(null); return }
            var reader = new FileReader()
            reader.onload = function () {
              var img = new Image()
              img.onload = function () {
                try {
                  var w0 = img.width || 1
                  var h0 = img.height || 1
                  // 完整预览版：等比 1024（不裁切）
                  var fscale = Math.min(1, 1024 / Math.max(w0, h0))
                  var fw = Math.max(1, Math.round(w0 * fscale))
                  var fh = Math.max(1, Math.round(h0 * fscale))
                  var fcanvas = document.createElement('canvas')
                  fcanvas.width = fw
                  fcanvas.height = fh
                  fcanvas.getContext('2d').drawImage(img, 0, 0, fw, fh)
                  var full = fcanvas.toDataURL('image/jpeg', 0.8)
                  // 通知媒体版：maxSize 宽 + 裁切（cropAspect>0）或等比（0）
                  var MAX = maxSize || 512
                  var ratio = cropAspect && cropAspect > 0 ? cropAspect : 0
                  var TW, TH, sx, sy, sw, sh
                  if (ratio > 0) {
                    // cover 中心裁切到 ratio：目标宽 = min(MAX, 裁切后源宽)（小图不放大）
                    var srcAspect = w0 / h0
                    var dstAspect = ratio
                    if (srcAspect > dstAspect) { sh = h0; sw = Math.round(h0 * dstAspect); sx = Math.round((w0 - sw) / 2); sy = 0 }
                    else { sw = w0; sh = Math.round(w0 / dstAspect); sx = 0; sy = Math.round((h0 - sh) / 2) }
                    TW = Math.max(1, Math.min(MAX, sw))
                    TH = Math.max(1, Math.round(TW / ratio))
                  } else {
                    // 等比缩放（不裁切）
                    var scale = Math.min(1, MAX / Math.max(w0, h0))
                    TW = Math.max(1, Math.round(w0 * scale))
                    TH = Math.max(1, Math.round(h0 * scale))
                    sx = 0; sy = 0; sw = w0; sh = h0
                  }
                  var canvas = document.createElement('canvas')
                  canvas.width = TW
                  canvas.height = TH
                  canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, TW, TH)
                  cb({ media: canvas.toDataURL('image/jpeg', 0.8), full: full })
                } catch (e) { cb(null) }
              }
              img.onerror = function () { cb(null) }
              img.src = String(reader.result || '')
            }
            reader.onerror = function () { cb(null) }
            reader.readAsDataURL(file)
          } catch (e) { cb(null) }
        }

        /** 全局通知大图/图标的本地上传：压缩（裁切版 + 完整预览版）后写入 imageUrl/iconUrl（通知用）
         *  与 preview-imageUrl/preview-iconUrl（lightbox 查看原图用）草稿。 */
        function pickMediaUrl(key, maxSize, cropAspect) {
          try {
            var input = document.createElement('input')
            input.type = 'file'
            input.accept = 'image/*'
            input.onchange = function () {
              var file = input.files && input.files[0]
              compressImageFile(file, function (res) {
                input.remove()
                if (res) {
                  setVal(key, res.media)
                  setVal('preview-' + key, res.full)
                  log('media uploaded for ' + key + ' (' + Math.round((res.media.length + res.full.length) / 1024) + 'KB)')
                } else {
                  setNote(t.imageFailed)
                  log('media upload failed for ' + key)
                }
              }, maxSize, cropAspect)
            }
            input.click()
          } catch (e) { /* noop */ }
        }

        /** 通知媒体卡片（供「通知图片」行横排复用）：label 在上 + 卡片在下。
         *  空态 = 圆角矩形 + 号（点击上传）；有图 = 缩略图 + 右上角 ×（点击删除）。
         *  兼容旧数据：值可为 data URI 或 https URL（img 直接显示，加载失败隐藏留空矩形，× 仍可删除）。 */
        function mediaCard(key, maxSize, cropAspect, label) {
          var val = String(cur[key] ?? '')
          var hasMedia = val !== ''
          // 预览 = 完整原图（等比未裁切版，优先），无则回退裁切版/URL
          var pvSrc = previewOf(cur, key === 'iconUrl' ? 'iconUrl' : 'imageUrl') || val
          var square = cropAspect === 1
          // 两卡等高（64px）：图标 1:1 = 64×64，大图 16:9 = 114×64
          var CARD_H = 64
          var w = square ? CARD_H + 'px' : Math.round(CARD_H * (16 / 9)) + 'px'
          var hh = CARD_H + 'px' // 注意：不可命名为 h（会遮蔽模块级 react.createElement）
          var cardBorder = '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))'
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' } },
            h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, label),
            h('div', { style: { position: 'relative', width: w, height: hh } },
              hasMedia
                ? h('img', {
                  src: val, alt: '', title: label,
                  onClick: function () { setPreviewUrl(pvSrc) }, // 点击缩略图查看完整原图（等比未裁切）
                  style: {
                    width: '100%', height: '100%', objectFit: 'cover', borderRadius: '8px', display: 'block',
                    border: cardBorder, background: 'rgba(127,127,127,0.12)', cursor: 'zoom-in',
                  },
                  onError: function (e) { e.target.style.visibility = 'hidden' },
                })
                : h('button', {
                  type: 'button',
                  title: square ? t.iconPickTitle : t.imagePickTitle,
                  onClick: function () { pickMediaUrl(key, maxSize, cropAspect) },
                  style: {
                    width: '100%', height: '100%', cursor: 'pointer', padding: '0',
                    fontSize: '26px', lineHeight: '1', color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))',
                    borderRadius: '8px', border: '1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,0.5))',
                    background: 'rgba(127,127,127,0.06)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                  },
                }, '+'),
              hasMedia
                ? h('button', {
                  type: 'button', title: t.clearMedia,
                  // P1-2：裁切版与预览版一并清除，避免 preview-* 残留脏 data URI（与 save() 按原因路径一致）
                  onClick: function () { setVal(key, ''); setVal('preview-' + key, '') },
                  style: {
                    position: 'absolute', top: '-7px', right: '-7px', width: '20px', height: '20px', padding: '0',
                    borderRadius: '50%', border: 'none', cursor: 'pointer',
                    background: 'rgba(20,22,28,0.75)', color: '#fff', fontSize: '12px', lineHeight: '20px', textAlign: 'center',
                  },
                }, '×')
                : null,
            ),
          )
        }

        /** 为某原因选择本地图片：文件选择 → 压缩 → 写入 img-<field> 草稿（保存时随设置文档持久化）。 */
        /** 为某原因上传媒体（大图 img / 图标 icon）：压缩（裁切版 + 完整预览版）→ 写入 img-<field>/icon-<field>（通知用）
         *  与 pv-img-<field>/pv-icon-<field>（lightbox 查看原图用）草稿。 */
        function pickReasonMedia(field, key, maxSize, cropAspect) {
          try {
            var input = document.createElement('input')
            input.type = 'file'
            input.accept = 'image/*'
            input.onchange = function () {
              var file = input.files && input.files[0]
              compressImageFile(file, function (res) {
                input.remove()
                if (res) {
                  setVal(key + '-' + field, res.media)
                  setVal('pv-' + key + '-' + field, res.full)
                  log(key + ' picked for ' + field + ' (' + Math.round((res.media.length + res.full.length) / 1024) + 'KB)')
                } else {
                  setNote(t.imageFailed)
                  log(key + ' pick failed for ' + field)
                }
              }, maxSize, cropAspect)
            }
            input.click()
          } catch (e) { /* noop */ }
        }

        /** 选本地音频文件 → 原样读为 data URI → 写入草稿键 draftKey。
         *  音频**不做压缩、不截断**（浏览器端没有内置编码器；时长由面板「音频」区试听/停止控制）；
         *  大文件先确认再读；保存时随设置文档持久化（按原因的音频另受 {audio} 标签约束）。 */
        function pickAudioInto(draftKey, label) {
          try {
            var input = document.createElement('input')
            input.type = 'file'
            input.accept = 'audio/*'
            input.onchange = function () {
              var file = input.files && input.files[0]
              input.remove()
              if (!file) return
              // 体积提示：音频以 base64 存入设置文件，过大时设置文档臃肿、每次推送都要解码
              if (file.size > 512 * 1024) {
                var kb = Math.round(file.size / 1024)
                if (!window.confirm(String(t.audioTooLarge).replace('{kb}', String(kb)))) {
                  log('audio pick cancelled for ' + label + ' (' + kb + 'KB)')
                  return
                }
              }
              var reader = new FileReader()
              reader.onload = function () {
                var uri = String(reader.result || '')
                if (!uri) { setNote(t.audioFailed); return }
                setVal(draftKey, uri)
                log('audio picked for ' + label + ' (' + Math.round(uri.length / 1024) + 'KB)')
              }
              reader.onerror = function () { setNote(t.audioFailed); log('audio pick failed for ' + label) }
              reader.readAsDataURL(file)
            }
            input.click()
          } catch (e) { /* noop */ }
        }

        /** 为某状态选择本地提示音（内容区的 {audio} 对应文件）。 */
        function pickReasonAudio(field) { pickAudioInto('audio-' + field, field) }

        /** 选择全局提示音（「音频」区的兜底音，不受 {audio} 标签约束）。 */
        function pickGlobalAudio() { pickAudioInto('globalAudio', 'global') }

        /** 发送测试通知：用当前模板（空模板用默认文案）渲染该原因的通知；标题按原因优先级。 */
        function sendTestNotice(field) {
          try {
            var samples = t.samples
            var titleTpl = titleTplOf(cur, field) || String(cur.titleTemplate || '').trim() || t.ttPlaceholders[field]
            var title = String(titleTpl)
              .replace(/\{image\}/g, '').replace(/\{icon\}/g, '').replace(/\{audio\}/g, '')
              .replaceAll('{title}', samples.title)
              .replaceAll('{duration}', samples.duration)
              .replaceAll('{usage}', samples.usage)
              .replaceAll('{error}', samples.error)
              .replaceAll('{cache}', samples.cache)
              .replaceAll('{tps}', samples.tps)
              .replaceAll('{question}', field === 'question' ? samples.question : '')
              .trim() || samples.title
            var tpl = templateOf(cur, field)
            var bodyTpl = tpl !== '' ? tpl : defaultHintOf(field, cur.language)
            var body = String(bodyTpl)
              .replace(/\{label\}/g, '')
              .replace(/\{image\}/g, '') // {image}/{icon}/{audio} 是开关标签：正文只剥除，媒体由 notifyUser 按 data 附加
              .replace(/\{icon\}/g, '')
              .replace(/\{audio\}/g, '')
              .replaceAll('{title}', samples.title)
              .replaceAll('{duration}', samples.duration)
              .replaceAll('{usage}', samples.usage)
              .replaceAll('{error}', samples.error)
              .replaceAll('{cache}', samples.cache)
              .replaceAll('{tps}', samples.tps)
              .replaceAll('{question}', field === 'question' ? samples.question : '')
            // 测试通知：优先用「聚焦时」通道预览；它设为「不通知」时改用「失焦时」，
            // 两者都关时回落 dual——保证预览按钮始终有可见反馈
            notifyUser(title, body, previewModeOf(cur), {
              iconUrl: String(cur.iconUrl || ''),
              imageUrl: String(cur.imageUrl || ''),
              imageData: imageOf(cur, field),
              iconData: iconOf(cur, field),
              // 试听/测试按**当前音量设置**播放（音量滑块真正生效；与真实通知同口径），
              // 最长播放时长同样生效——测试即真实行为（超时同样 0.5 秒淡出）
              // 提示音与真实推送同优先级：该状态模板插了 {audio} 就用它的音频，否则回落全局提示音。
              audioData: (hasAudioTag(templateOf(cur, field)) ? audioOf(cur, field) : '') || globalAudioOf(cur),
              volume: volumeOf(cur),
              maxDuration: maxDurationOf(cur),
            })
            log('test notice sent: ' + field)
          } catch (e) {
            log('test notice failed: ' + (e && e.message ? e.message : e))
          }
        }

        /**
         * 音量行（在「音频」折叠区里）：「音量」标签 + 滑块（0~100）+ 百分比 +「试听 / 停止」。
         *  - 标签放在滑块**前面**（滑块吃掉剩余宽度）；
         *  - 试听按**当前（草稿）音量**播放：拖完滑块直接点试听就能听出效果，不必先保存
         *    （此前试听固定满音量，于是「音量」滑块怎么拖都没变化，看起来像功能无效）；
         *  - 按钮是开关：播放中显示「停止」，再点一次即停；无提示音时禁用（一眼看出还没设置音频）。
         * 参数命名避开 cur（SettingsCard 的当前值），避免遮蔽：form = 当前草稿/已存值。
         */
        function volumeRow(form, tt) {
          var vol = volumeOf(form)
          var pct = Math.round(vol * 100)
          var preview = firstAudioOf(form)
          var playing = !!playingSrc // 有任一提示音在播（含胶囊试听与真实通知）→ 按钮变「停止」
          var maxSec = maxDurationOf(form)
          return h('div', {
            key: 'volume',
            style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', padding: '0 0 12px' },
          },
            h('span', { style: { flex: 'none', whiteSpace: 'nowrap', fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, tt.volume),
            h('input', {
              type: 'range', min: 0, max: 100, step: 1, value: pct,
              onChange: function (e) { setVal('volume', Number(e.target.value) / 100) },
              style: { flex: 1, minWidth: 0, accentColor: 'var(--dsw-alias-label-primary, currentColor)', cursor: 'pointer' },
            }),
            h('span', { style: { flex: 'none', width: '34px', textAlign: 'right', fontSize: '12px', color: SUBTLE } }, pct + '%'),
            h('button', {
              type: 'button',
              title: playing ? tt.volumeStop : tt.audioPreview,
              disabled: !preview && !playing,
              onClick: function () {
                // 播放中 → 停；空闲 → 从首个已设置的提示音开始试听（按当前音量；最长时长同样生效）
                if (playing) stopAlertSound(0)
                else toggleAlertSound(preview, vol, maxSec)
              },
              style: {
                flex: 'none', appearance: 'none', font: 'inherit', fontSize: '12px', padding: '3px 10px',
                borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)',
                cursor: (preview || playing) ? 'pointer' : 'not-allowed',
                opacity: (preview || playing) ? 1 : 0.4,
              },
            }, playing ? tt.volumeStop : tt.volumeTest),
          )
        }

        /**
         * 「时长」行：标签 + 滑块（0~15 秒，步长 0.1）+ 数值框（秒），下方一行说明。
         * 0 = 不限制（默认，滑块拉到最左就是 0）；>0 时音频到点仍未播完 → 0.5 秒音量淡出后停止
         * （试听与真实通知同口径）。只影响**播放**：上传的音频文件原样保存，不做截断。
         */
        function maxDurationRow(form, tt) {
          var maxSec = maxDurationOf(form)
          var sliderSec = Math.max(0, Math.min(MAX_DURATION_SLIDER_MAX, maxSec))
          var boxStyle = {
            width: '64px', flex: 'none', padding: '4px 6px', borderRadius: '8px', font: 'inherit', fontSize: '13px',
            border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', background: 'transparent', color: 'inherit',
          }
          return h('div', {
            key: 'max-duration',
            style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              // 标签 → 滑块 → 数值框 → 单位（同一行）
              h('span', { style: { flex: 'none', whiteSpace: 'nowrap', fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, tt.maxDuration),
              h('input', {
                type: 'range', min: 0, max: MAX_DURATION_SLIDER_MAX, step: MAX_DURATION_SLIDER_STEP, value: sliderSec,
                // 滑块值保留 1 位小数（浮点步进会产生 3.3000000000000003 这类噪声）
                onChange: function (e) { setVal('maxDuration', roundSeconds(e.target.value)) },
                title: tt.maxDuration,
                style: { flex: 1, minWidth: 0, accentColor: 'var(--dsw-alias-label-primary, currentColor)', cursor: 'pointer' },
              }),
              h('input', {
                type: 'number', min: 0, step: MAX_DURATION_SLIDER_STEP,
                // 受控显示：0 就显示 "0"（不限制）；空/非法 → 按 0 写入草稿
                value: maxSec === 0 ? '0' : String(maxSec),
                onChange: function (e) {
                  var v = Number(e && e.target ? e.target.value : '')
                  setVal('maxDuration', Number.isFinite(v) && v > 0 ? roundSeconds(v) : 0)
                },
                style: boxStyle,
              }),
              h('span', { style: { flex: 'none', fontSize: '12px', color: SUBTLE } }, tt.maxDurationUnit),
            ),
            h('div', { style: { fontSize: '12px', color: SUBTLE, lineHeight: 1.6 } }, tt.maxDurationHint),
          )
        }

        /** 提示音摘要（从 data URI 头推类型 + 按 base64 长度估算体积）：面板上只显示摘要，
         *  绝不把整段 base64 铺出来（几 MB 的串会把面板撑爆）。 */
        function audioSummary(uri) {
          var m = /^data:audio\/([a-z0-9.+-]+)/i.exec(uri)
          var kind = m ? m[1].toUpperCase() : 'AUDIO'
          var kb = Math.max(1, Math.round((uri.length * 3) / 4 / 1024))
          return kind + ' · ' + kb + ' KB'
        }

        /**
         * 「全局提示音」行（在「音频」折叠区里，排在音量/时长之后）：
         *  - 未设置：「添加音频」按钮（走同一个文件选择 → data URI 草稿）；
         *  - 已设置：显示类型/体积摘要 + 「试听 / 停止」开关 + 「清除」；
         *  - 下方说明写清优先级：内容里插了 {audio} 的状态用自己的音，其余用这个。
         *  与按原因提示音的区别：不受 {audio} 标签约束——它本身就是「没指定音频」时的兜底。
         */
        function globalAudioRow(form, tt) {
          var src = globalAudioOf(form)
          var playing = !!src && playingSrc === src
          var btn = {
            flex: 'none', appearance: 'none', font: 'inherit', fontSize: '12px', padding: '3px 10px',
            borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
            background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)', cursor: 'pointer',
          }
          return h('div', {
            key: 'global-audio',
            style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
              h('span', { style: { flex: 'none', whiteSpace: 'nowrap', fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, tt.globalAudio),
              h('span', {
                style: { flex: 1, minWidth: 0, fontSize: '12px', color: SUBTLE, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: src ? tt.globalAudioReplace : '',
              }, src && src !== PRESET_SOUND ? audioSummary(src) : ''),
              h('button', {
                type: 'button', 'aria-pressed': src === PRESET_SOUND,
                onClick: function () { setVal('globalAudio', PRESET_SOUND) },
                style: Object.assign({}, btn, src === PRESET_SOUND ? { borderColor: 'currentColor' } : null),
              }, (src === PRESET_SOUND ? '✓ ' : '') + tt.presetSound),
              h('button', {
                type: 'button', title: tt.globalAudioPickTitle,
                onClick: function () { pickGlobalAudio() },
                style: btn,
              }, src ? tt.globalAudioReplace : tt.globalAudioAdd),
              src ? h('button', {
                type: 'button', title: playing ? tt.volumeStop : tt.audioPreview,
                onClick: function () {
                  if (playing) stopAlertSound(0)
                  else toggleAlertSound(src, volumeOf(form), maxDurationOf(form))
                },
                style: btn,
              }, playing ? tt.volumeStop : tt.volumeTest) : null,
              src ? h('button', {
                type: 'button', title: tt.clearMedia,
                onClick: function () { setVal('globalAudio', '') },
                style: btn,
              }, tt.clearMedia) : null,
            ),
          )
        }

        /** 首个已设置的提示音（按原因顺序；无 = 空串）——音量行的试听按钮用。 */
        function firstAudioOf(form) {
          for (var i = 0; i < REASON_FIELDS.length; i++) {
            var a = audioOf(form, REASON_FIELDS[i])
            if (a) return a
          }
          return globalAudioOf(form) // 只有全局提示音时，「试听」也该可用
        }

        /** 一键重置：除语言外全部还原为默认值（语言保留当前选择）并立即保存。 */
        function resetAll() {
          var def = DEFAULT_FLAT
          var lang = LANG_IDS.indexOf(cur.language) >= 0 ? cur.language : 'zh' // 重置不改变语言
          setNote(t.saving)
          setSaving(true)
          var tasks = [
            scope.set('language', lang),
            scope.set('templates', def.templates),
            scope.set('titleTemplate', def.titleTemplate),
            scope.set('titleTemplates', def.titleTemplates),
            scope.set('pushModeBlur', def.pushModeBlur),
            scope.set('pushModeFocus', def.pushModeFocus),
            scope.set('skipSubagents', def.skipSubagents),
            scope.set('imageUrl', def.imageUrl),
            scope.set('iconUrl', def.iconUrl),
            scope.set('imagePreviewUrl', def.imagePreviewUrl),
            scope.set('iconPreviewUrl', def.iconPreviewUrl),
            scope.set('images', def.images),
            scope.set('icons', def.icons),
            scope.set('imagePreviews', def.imagePreviews),
            scope.set('iconPreviews', def.iconPreviews),
            scope.set('audios', def.audios),
            scope.set('globalAudio', def.globalAudio),
            scope.set('volume', def.volume),
            scope.set('maxDuration', def.maxDuration),
          ]
          // P1-3：串行写（与 save() 一致，失败即停并报告已写数量）
          var serialDone = 0
          var chain = Promise.resolve()
          for (var si3 = 0; si3 < tasks.length; si3++) {
            ;(function (task) {
              chain = chain.then(function () { return task }).then(function () { serialDone++ })
            })(tasks[si3])
          }
          chain.then(function () {
            setDraft(null)
            setSaving(false)
            setNote(t.resetDone)
            setJustSaved(true)
            log('settings reset to defaults (language kept: ' + lang + ')')
          }).catch(function (e) {
            setSaving(false)
            setNote(t.saveFailed + (e && e.message ? e.message : e) + '（已写入 ' + serialDone + '/' + tasks.length + ' 项）')
            log('settings reset failed at ' + serialDone + '/' + tasks.length + ': ' + (e && e.message ? e.message : e))
          })
        }

        function discard() {
          setDraft(null)
          setNote('')
          setJustSaved(false)
        }

        var body = null
        if (!ready) {
          body = h('div', { style: { padding: '12px 0', color: SUBTLE, fontSize: '13px' } }, snap.status === 'unavailable' ? t.unavailable : t.loading)
        } else {
          /** 行内小按钮（矩形、垂直居中）：内容行的「+/-」与纸飞机、按原因定制标题的「+」共用。 */
          var ICON_BTN = {
            appearance: 'none', width: '28px', height: '28px', borderRadius: '6px', padding: '0', flex: 'none',
            border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
            background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)', cursor: 'pointer',
            fontSize: '16px', lineHeight: '1', display: 'flex', alignItems: 'center', justifyContent: 'center',
          }
          var rows = [
            h('div', {
              key: 'preset-row',
              style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER },
            },
              h('div', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t.preset),
              h('div', { style: { display: 'flex', gap: '6px' } },
                h('select', {
                  value: shownPresetId,
                  onChange: function (e) {
                    var v = e.target.value
                    if (v === 'custom') return // 仅显示兜底，不可选
                    var builtin = null
                    var custom = null
                    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].id === v) builtin = PRESETS[i]
                    for (var j = 0; j < customPresets.length; j++) if (customPresets[j].id === v) custom = customPresets[j]
                    if (builtin) loadPreset(builtin, false)
                    else if (custom) loadPreset(custom, true)
                  },
                  style: SELECT_STYLE,
                },
                  PRESETS.map(function (p) {
                    return darkOption({ value: p.id, key: p.id }, t.presets[p.labelKey] || p.labelKey)
                  }),
                  customPresets.map(function (cp) {
                    // 有名字显示名字（含重命名升级后的预设）；无名字（自动未命名预设）才显示「未命名」
                    return darkOption({ value: cp.id, key: cp.id }, cp.name ? cp.name : unnamedDisplayName(cp.id, t))
                  })),
                h('button', {
                  type: 'button', title: t.saveAsTitle, onClick: function () { setNaming(!naming); setName('') },
                  style: { flex: 'none', appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '3px 10px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)' },
                }, t.saveAs),
                shownCustom
                  ? h('button', {
                    type: 'button', title: t.renameTitle,
                    onClick: function () { setRenameTarget(shownEntry.id); setNaming(false); setName(shownEntry.name) },
                    style: { flex: 'none', appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '3px 10px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)' },
                  }, t.rename)
                  : null,
                shownCustom
                  ? h('button', {
                    type: 'button', title: t.removeTitle, onClick: deleteCustom,
                    style: { flex: 'none', appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '3px 10px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)' },
                  }, t.remove)
                  : null,
              ),
              (naming || renameTarget)
                ? h('div', { style: { display: 'flex', gap: '6px', marginTop: '2px' } },
                  h('input', {
                    value: newName,
                    placeholder: t.presetNamePlaceholder,
                    autoFocus: true,
                    onKeyDown: function (e) {
                      if (e.key === 'Enter') { if (renameTarget) renameCustom(); else saveAsCustom() }
                      if (e.key === 'Escape') { setNaming(false); setRenameTarget(null); setName('') }
                    },
                    onChange: function (e) { setName(e.target.value) },
                    style: Object.assign({}, SELECT_STYLE, { flex: 1, fontSize: '13px' }),
                  }),
                  h('button', {
                    type: 'button',
                    onClick: function () { if (renameTarget) renameCustom(); else saveAsCustom() },
                    style: { flex: 'none', appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '5px 12px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)' },
                  }, t.confirm),
                  h('button', {
                    type: 'button',
                    onClick: function () { setNaming(false); setRenameTarget(null); setName('') },
                    style: { flex: 'none', appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '5px 12px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)' },
                  }, t.cancel),
                )
                : null,
            ),
            fieldRow(t.language, h('select', {
              value: LANG_IDS.indexOf(cur.language) >= 0 ? cur.language : 'zh',
              onChange: function (e) { setVal('language', e.target.value) }, style: SELECT_STYLE,
            }, LANG_OPTIONS.map(function (o) {
              return darkOption({ value: o.id, key: o.id }, o.label)
            })), 'language'),
            // 时机分流：失焦/聚焦各选自己的通道，任一可为「不通知」
            // （例如失焦系统通知 + 聚焦不通知；或失焦不通知 + 聚焦页内提示）
            fieldRow(t.pushModeBlur, h('select', {
              value: effectiveModeOf(cur, false),
              onChange: function (e) { setVal('pushModeBlur', e.target.value) }, style: SELECT_STYLE,
            }, [
              darkOption({ value: 'off', key: 'blur-off' }, t.pushOff),
              darkOption({ value: 'dual', key: 'blur-dual' }, t.pushDual),
              darkOption({ value: 'system', key: 'blur-system' }, t.pushSystem),
              darkOption({ value: 'toast', key: 'blur-toast' }, t.pushToast),
            ]), 'pushModeBlur'),
            fieldRow(t.pushModeFocus, h('select', {
              value: effectiveModeOf(cur, true),
              onChange: function (e) { setVal('pushModeFocus', e.target.value) }, style: SELECT_STYLE,
            }, [
              darkOption({ value: 'off', key: 'focus-off' }, t.pushOff),
              darkOption({ value: 'dual', key: 'focus-dual' }, t.pushDual),
              darkOption({ value: 'system', key: 'focus-system' }, t.pushSystem),
              darkOption({ value: 'toast', key: 'focus-toast' }, t.pushToast),
            ]), 'pushModeFocus'),
            // 音频折叠区（默认收起）：提示音音量 + 最长播放时长——各状态 {audio} 标签的提示音统一设置。
            // 折叠头样式与「标题」「内容」两区一致（点击展开/收起，右侧 ▸/▾）。
            h('div', { key: 'audio-fold', style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER } },
              h('button', {
                type: 'button',
                onClick: function () { setAudioFoldOpen(!audioFoldOpen) },
                style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', appearance: 'none', background: 'none', border: 'none', cursor: 'pointer', padding: '8px 10px', borderRadius: '8px', font: 'inherit', textAlign: 'left', width: '100%' },
              },
                h('span', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t.audioGroup),
                h('span', { style: { fontSize: '18px', lineHeight: '1', color: SUBTLE, display: 'inline-block', width: '18px', textAlign: 'center' } }, audioFoldOpen ? '▾' : '▸'),
              ),
            ),
            audioFoldOpen
              ? h('div', { key: 'audio-fold-body', style: { display: 'flex', flexDirection: 'column', padding: '12px 12px 0', borderTop: DIVIDER, borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))' } },
                volumeRow(cur, t),
                maxDurationRow(cur, t),
                globalAudioRow(cur, t),
              )
              : null,
            // 图片折叠区（默认收起）：通知大图 / 通知图标（本地文件自动裁切），仅系统通知通道生效。
            // 折叠头的 borderTop 同时充当「音频」区的收尾分割线——与音量/时长同用 DIVIDER，不新增样式。
            h('div', { key: 'image-fold', style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER } },
              h('button', {
                type: 'button',
                onClick: function () { setImageFoldOpen(!imageFoldOpen) },
                style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', appearance: 'none', background: 'none', border: 'none', cursor: 'pointer', padding: '8px 10px', borderRadius: '8px', font: 'inherit', textAlign: 'left', width: '100%' },
              },
                h('span', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t.imageGroup),
                h('span', { style: { fontSize: '18px', lineHeight: '1', color: SUBTLE, display: 'inline-block', width: '18px', textAlign: 'center' } }, imageFoldOpen ? '▾' : '▸'),
              ),
            ),
            imageFoldOpen
              ? h('div', { key: 'image-fold-body', style: { display: 'flex', flexDirection: 'column', padding: '12px 12px 0', borderTop: DIVIDER, borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))' } },
                // 处理方式说明 + 两张上传卡片（并排，中间留白）
                h('div', { key: 'media-note', style: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))', lineHeight: 1.6, padding: '0 0 8px' } }, t.mediaNote),
                h('div', { key: 'media-row', style: { display: 'flex', alignItems: 'flex-start', gap: '36px', padding: '0 0 12px' } },
                  mediaCard('iconUrl', 128, 1, t.iconUrl),
                  mediaCard('imageUrl', 512, 16 / 9, t.imageUrl),
                ),
              )
              : null,
            // 标题折叠区（默认收起）：全局推送标题 + 按原因定制标题
            h('div', { key: 'title-fold', style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER } },
              h('button', {
                type: 'button',
                onClick: function () { setTitleFoldOpen(!titleFoldOpen) },
                style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', appearance: 'none', background: 'none', border: 'none', cursor: 'pointer', padding: '8px 10px', borderRadius: '8px', font: 'inherit', textAlign: 'left', width: '100%' },
              },
                h('span', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t.titlesGroup),
                h('span', { style: { fontSize: '18px', lineHeight: '1', color: SUBTLE, display: 'inline-block', width: '18px', textAlign: 'center' } }, titleFoldOpen ? '▾' : '▸'),
              ),
            ),
            titleFoldOpen
              ? h('div', { key: 'title-fold-body', style: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '12px 0 12px 12px', borderTop: DIVIDER, borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))' } },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                  h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
                    h('span', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t.titleLabel),
                    h('button', {
                      type: 'button', title: t.insertTitle,
                      onClick: function () { setTitleMenuOpen(!titleMenuOpen) },
                      style: { appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '3px 10px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)' },
                    }, t.insertInfo),
                  ),
                  // 推送标题的信息插入菜单：与原因栏同款（可插 {title}{duration}{usage}{error}{cache}{tps}，不含图片）
                  titleMenuOpen
                    ? h('div', {
                      key: 'title-menu',
                      style: {
                        display: 'flex', flexWrap: 'wrap', gap: '6px', padding: '8px',
                        borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                        background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))',
                      },
                    }, insertableKeys('').map(function (k) {
                      return h('button', {
                        key: k, type: 'button',
                        onClick: function () {
                          var handle = editorRefs.current.__title
                          if (handle) handle.insertAtCaret(k)
                          else setVal('titleTemplate', String(cur.titleTemplate ?? '') + '{' + k + '}')
                          // 插入后保持菜单展开：方便连续插入多个标签，由用户自行折叠
                        },
                        style: {
                          appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '4px 10px',
                          borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                          background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)',
                        },
                      }, '＋ ' + t.tokens[k])
                    }))
                    : null,
                  // 推送标题 = Chip 编辑器（标签化显示，与正文模板同款交互：光标处插入胶囊、点击移除）
                  h(ChipEditor, {
                    template: String(cur.titleTemplate ?? ''),
                    lang: cur.language,
                    placeholder: t.titleHint,
                    imageData: '',
                    iconData: '',
                    imagePreview: '',
                    iconPreview: '',
                    onChange: function (tpl) { setVal('titleTemplate', tpl) },
                    onReady: function (handle) {
                      if (handle) editorRefs.current.__title = handle
                      else delete editorRefs.current.__title
                    },
                    onPreview: function (src) { setPreviewUrl(src) },
                  }),
                ),
                // 按原因定制标题：留空 = 用上方全局模板或语言默认标题；
                // 每行 Chip 编辑器（标签化显示，同推送标题）+ 「+」插入按钮（只插信息标签，不含图片/图标）
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                  h('span', { style: { fontSize: '13px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t.titleTplLabel),
                  REASON_FIELDS.map(function (field) {
                    return h('div', { key: 'tt-' + field, style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                        h('span', { style: { width: '50px', flex: 'none', whiteSpace: 'nowrap', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))' } }, t.fields[field]),
                        h('div', { style: { flex: 1, minWidth: 0 } },
                          h(ChipEditor, {
                            template: titleTplOf(cur, field),
                            lang: cur.language,
                            compact: true,
                            blockMedia: true, // 只允许信息标签，{image}/{icon} 保持字面文本（发送时剥除）
                            placeholder: t.ttPlaceholders[field],
                            imageData: '',
                            iconData: '',
                            imagePreview: '',
                            iconPreview: '',
                            onChange: function (tpl) { setVal('tt-' + field, tpl) },
                            onReady: function (handle) {
                              if (handle) ttHandles.current[field] = handle
                              else delete ttHandles.current[field]
                            },
                          }),
                        ),
                        h('button', {
                          type: 'button', title: t.insertTitle,
                          onClick: function () { setTtMenuFor(ttMenuFor === field ? null : field) },
                          style: ICON_BTN,
                        }, ttMenuFor === field
                          ? h('svg', { width: '14', height: '14', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '2.5', strokeLinecap: 'round', style: { display: 'block' } },
                            h('line', { x1: '5', y1: '12', x2: '19', y2: '12' }))
                          : h('svg', { width: '14', height: '14', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '2.5', strokeLinecap: 'round', style: { display: 'block' } },
                            h('line', { x1: '12', y1: '5', x2: '12', y2: '19' }),
                            h('line', { x1: '5', y1: '12', x2: '19', y2: '12' }))),
                        // 发送预览箭头：复用 sendTestNotice（标题优先用本行定制标题 titleTplOf，正文用该原因正文模板）
                        h('button', {
                          type: 'button', title: t.sendTestTitle,
                          onClick: function () { sendTestNotice(field) },
                          style: ICON_BTN,
                        }, h('svg', { width: '15', height: '15', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '2', strokeLinecap: 'round', strokeLinejoin: 'round', style: { display: 'block' } },
                          h('path', { d: 'M5 12h14' }),
                          h('path', { d: 'm12 5 7 7-7 7' }))),
                      ),
                      ttMenuFor === field
                        ? h('div', {
                          key: 'tt-menu-' + field,
                          style: {
                            display: 'flex', flexWrap: 'wrap', gap: '6px', padding: '8px',
                            borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                            background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))',
                          },
                        }, insertableKeys(field).map(function (k) {
                          return h('button', {
                            key: k, type: 'button',
                            onClick: function () {
                              var handle = ttHandles.current[field]
                              if (handle) handle.insertAtCaret(k)
                              else setVal('tt-' + field, String(titleTplOf(cur, field) ?? '') + '{' + k + '}')
                            },
                            style: {
                              appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '4px 10px',
                              borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                              background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)',
                            },
                          }, '＋ ' + t.tokens[k])
                        }))
                        : null,
                    )
                  }),
                ),
              )
              : null,
          ]
          // 内容折叠区（默认收起，保持面板简洁）：展开后才是 5 条原因的正文模板编辑器
          rows.push(h('div', {
            key: 'tpl-fold',
            style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER },
          },
            h('button', {
              type: 'button',
              onClick: function () { setTplOpen(!tplOpen) },
              style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', appearance: 'none', background: 'none', border: 'none', cursor: 'pointer', padding: '8px 10px', borderRadius: '8px', font: 'inherit', textAlign: 'left', width: '100%' },
            },
              h('span', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t.tplLabel),
              h('span', { style: { fontSize: '18px', lineHeight: '1', color: SUBTLE, display: 'inline-block', width: '18px', textAlign: 'center' } }, tplOpen ? '▾' : '▸'),
            ),
          ))
          // 模板（forEach：每条回调独立绑定字段，避免 var 闭包串写）
          // 每栏 = 标签行（左文案 + 右「＋插入信息」）+ ChipEditor（文字+内联胶囊，光标处插入）
          //      + 实时预览（正文普通文本、信息为示例值）
          if (tplOpen) {
            var tplRows = []
            REASON_FIELDS.forEach(function (field) {
              var tplValue = templateOf(cur, field)
            // 一行式：原因标签 + Chip 编辑器（紧凑内边距）+ 「+/−」插入菜单按钮 + 发送箭头按钮
            tplRows.push(h('div', {
              key: 'tpl-' + field,
              style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 0' },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                h('span', { style: { width: '50px', flex: 'none', whiteSpace: 'nowrap', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.8))' } }, t.fields[field]),
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h(ChipEditor, {
                    template: tplValue,
                    lang: cur.language,
                    compact: true,
                    hint: defaultHintOf(field, cur.language), // 空模板（默认预设）时显示默认文案，所见即所推
                    placeholder: t.placeholder, // 用户编辑后删空 → 显示占位提示（CSS 伪元素，不可选中/删除）
                    imageData: imageOf(cur, field),
                    iconData: iconOf(cur, field),
                    imagePreview: previewOf(cur, 'img', field),
                    iconPreview: previewOf(cur, 'icon', field),
                    audioData: audioOf(cur, field),
                    maxDuration: maxDurationOf(cur),
                    playingSrc: playingSrc, // 播放/暂停图标随播放态刷新（订阅播放器得到）
                    onPlayAudio: function (src) { toggleAlertSound(src, volumeOf(cur), maxDurationOf(cur)) }, // 胶囊按钮：试听/暂停（按当前音量与最长时长设置）
                    onChange: function (tpl) {
                      // 同个状态只允许一个 {audio}：多插/粘贴产生的重复标签当场剥除（首个保留）
                      var next = dedupeAudioTag(tpl)
                      setVal('tpl-' + field, next)
                      // 标签即数据开关：模板中不再含 {image}/{icon}/{audio} → 即时清除该原因已上传的对应数据
                      if (next.indexOf('{image}') === -1) setVal('img-' + field, '')
                      if (next.indexOf('{icon}') === -1) setVal('icon-' + field, '')
                      if (!hasAudioTag(next)) setVal('audio-' + field, '')
                    },
                    onReady: function (handle) {
                      if (handle) editorRefs.current[field] = handle
                      else delete editorRefs.current[field]
                    },
                    onPreview: function (src) { setPreviewUrl(src) },
                  }),
                ),
                h('button', {
                  type: 'button', title: t.insertTitle,
                  onClick: function () { setMenuFor(menuFor === field ? null : field) },
                  style: ICON_BTN,
                }, menuFor === field
                  ? h('svg', { width: '14', height: '14', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '2.5', strokeLinecap: 'round', style: { display: 'block' } },
                    h('line', { x1: '5', y1: '12', x2: '19', y2: '12' }))
                  : h('svg', { width: '14', height: '14', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '2.5', strokeLinecap: 'round', style: { display: 'block' } },
                    h('line', { x1: '12', y1: '5', x2: '12', y2: '19' }),
                    h('line', { x1: '5', y1: '12', x2: '19', y2: '12' }))),
                h('button', {
                  type: 'button', title: t.sendTestTitle,
                  onClick: function () { sendTestNotice(field) },
                  style: ICON_BTN,
                }, h('svg', { width: '15', height: '15', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '2', strokeLinecap: 'round', strokeLinejoin: 'round', style: { display: 'block' } },
                  h('path', { d: 'M5 12h14' }),
                  h('path', { d: 'm12 5 7 7-7 7' }))),
              ),
              menuFor === field
                ? h('div', {
                  key: 'menu-' + field,
                  style: {
                    display: 'flex', flexWrap: 'wrap', gap: '6px', padding: '8px',
                    borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                    background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))',
                  },
                }, insertableKeys(field).map(function (k) {
                  return h('button', {
                    key: k, type: 'button',
                    onClick: function () {
                      var handle = editorRefs.current[field]
                      if (handle) handle.insertAtCaret(k)
                      else setVal('tpl-' + field, templateOf(cur, field) + '{' + k + '}')
                      // 插入后保持菜单展开：方便连续插入多个标签，由用户自行折叠
                    },
                    style: {
                      appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '4px 10px',
                      borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                      background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)',
                    },
                  }, '＋ ' + t.tokens[k])
                }).concat([
                  h('button', {
                    key: 'image', type: 'button', title: t.imagePickTitle,
                    onClick: function () {
                      // 插入 {image} 标签 + 弹文件选择（上传的图压缩后存 img-<field>，保存时随设置文档持久化）；
                      // 已有图再点 = 替换。渲染时 {image} 只作开关被剥除，图片本体不进会话日志
                      var handle = editorRefs.current[field]
                      if (handle) handle.insertAtCaret('image')
                      else setVal('tpl-' + field, templateOf(cur, field) + '{image}')
                      pickReasonMedia(field, 'img', 512, 16 / 9)
                    },
                    style: {
                      appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '4px 10px',
                      borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                      background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)',
                    },
                  }, '＋ ' + t.tokens.image),
                  h('button', {
                    key: 'icon', type: 'button', title: t.iconPickTitle,
                    onClick: function () {
                      // 插入 {icon} 标签 + 弹文件选择（图标 128×128 方形裁切，存 icon-<field>）
                      var handle = editorRefs.current[field]
                      if (handle) handle.insertAtCaret('icon')
                      else setVal('tpl-' + field, templateOf(cur, field) + '{icon}')
                      pickReasonMedia(field, 'icon', 128, 1)
                    },
                    style: {
                      appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', padding: '4px 10px',
                      borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                      background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)',
                    },
                  }, '＋ ' + t.tokens.icon),
                  [false, true].map(function (preset) {
                    return h('button', {
                      key: preset ? 'preset-audio' : 'audio', type: 'button',
                      title: preset ? t.presetSound : t.audioPickTitle,
                      disabled: hasAudioTag(tplValue),
                      onClick: function () {
                        if (hasAudioTag(templateOf(cur, field))) return
                        var handle = editorRefs.current[field]
                        if (handle) handle.insertAtCaret('audio')
                        else setVal('tpl-' + field, templateOf(cur, field) + '{audio}')
                        if (preset) setVal('audio-' + field, PRESET_SOUND)
                        else pickReasonAudio(field)
                      },
                      style: {
                        appearance: 'none', font: 'inherit', fontSize: '12px', padding: '4px 10px',
                        borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
                        background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)',
                        opacity: hasAudioTag(tplValue) ? 0.4 : 1, cursor: hasAudioTag(tplValue) ? 'not-allowed' : 'pointer',
                      },
                    }, '＋ ' + (preset ? t.presetSound : t.tokens.audio))
                  }),
                ]))
                : null,
            ))
          })
          rows.push(h('div', { key: 'tpl-fold-body', style: { display: 'flex', flexDirection: 'column', padding: '12px 0 0 12px', borderTop: DIVIDER, borderLeft: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))' } }, tplRows))
          }
          // 通知权限状态区（footer 之上）：授权状态 + 引导（Edge 自动屏蔽等场景一目了然）
          rows.push(notificationPermissionRow(t, requestPermissionNow))
          // 跳过子代理会话：复选框随保存写入设置文档；host 侧实际跳过判断读取该值（任一为真即跳过）
          rows.push(h('div', {
            key: 'skip-subagents',
            style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0', borderTop: DIVIDER },
          },
            checkRow(t.skipSubagents, cur.skipSubagents !== false, function (e) { setVal('skipSubagents', e.target.checked) }, 'skip-subagents')))
          rows.push(h('div', {
            key: 'footer',
            style: { borderTop: DIVIDER, display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '8px', padding: '12px 0 4px' },
          },
            h('span', { role: 'status', style: { marginRight: 'auto', marginLeft: '10px', fontSize: '12px', color: SUBTLE } },
              note,
              justSaved
                ? h('button', {
                  type: 'button',
                  onClick: function () { try { window.location.reload() } catch (e) { /* noop */ } },
                  style: {
                    appearance: 'none', font: 'inherit', fontSize: '12px', cursor: 'pointer', marginLeft: '8px',
                    padding: '0', border: 'none', background: 'none',
                    color: 'var(--dsw-alias-label-secondary, inherit)',
                    textDecoration: 'underline', textUnderlineOffset: '2px',
                  },
                }, t.refresh)
                : null,
            ),
            h('button', {
              // P2-5：无修改（!dirty）时禁用重置，避免无意义写库；保存中一并禁用（连点会叠加多轮写入）
              type: 'button', disabled: !dirty || saving, onClick: resetAll,
              style: Object.assign({}, GHOST, { opacity: (!dirty || saving) ? 0.4 : 1 }),
            }, t.reset),
            h('button', {
              type: 'button', disabled: !dirty || saving, onClick: discard,
              style: Object.assign({}, GHOST, { opacity: (!dirty || saving) ? 0.4 : 1 }),
            }, t.discard),
            h('button', {
              type: 'button', disabled: !dirty || saving, onClick: save,
              style: Object.assign({}, PRIMARY, { opacity: (!dirty || saving) ? 0.4 : 1 }),
            }, t.save),
          ))
          body = h('div', null, rows)
        }

        return h('div', {
          style: Object.assign({}, CARD, {
            background: open ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))' : 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.05))',
          }),
        },
          // 浮层模式下不画折叠头：标题/关闭由浮层头部提供，避免两层标题重复
          isPopover ? null : h('button', {
            type: 'button', 'aria-expanded': open,
            onClick: function () { setOpen(!open) },
            style: {
              appearance: 'none', width: '100%', font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer',
              background: 'none', border: 0, borderRadius: '12px', display: 'flex', alignItems: 'center', gap: '12px', padding: '14px 16px',
            },
          },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: '14px', fontWeight: 600 } }, t.title),
              h('div', { style: { color: SUBTLE, fontSize: '13px', lineHeight: 1.5 } }, t.subtitle),
            ),
            chevron(open),
          ),
          open ? h('div', { style: { margin: '0 16px', paddingBottom: '8px' } }, body) : null,
          // 大图预览（lightbox）：点击图片/图标缩略图时全屏查看，点击任意处关闭
          previewUrl
            ? h('div', {
              key: 'lightbox',
              onClick: function () { setPreviewUrl(null) },
              style: {
                position: 'fixed', inset: '0', zIndex: 9999, cursor: 'zoom-out',
                background: 'rgba(0,0,0,0.82)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px',
              },
            },
              h('img', {
                src: previewUrl, alt: '',
                style: { maxWidth: '92%', maxHeight: '92%', borderRadius: '8px', objectFit: 'contain', boxShadow: '0 8px 40px rgba(0,0,0,0.5)' },
              }),
            )
            : null,
        )
      }
    }

    return module.exports
  }
})
