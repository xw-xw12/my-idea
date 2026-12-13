<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
const DiffView = defineAsyncComponent(() => import('./components/DiffView.vue'))
import type * as MonacoNs from './platform/monaco'
// Monaco 懒加载：主 chunk 原 3.4MB，同步解析拖慢冷启动首屏；欢迎页先渲染，
// onMounted 后台动态 import，打开文件前 ensureMonaco 保证就绪。
let monaco: typeof MonacoNs
let monacoReady: Promise<void> | undefined
function ensureMonaco() {
  monacoReady ??= import('./platform/monaco')
    .then((m) => { monaco = m; setupMonaco() })
    .catch((e) => {
      // 编辑器加载失败只降级编辑功能，首屏/欢迎页照常渲染，绝不黑屏；重置后可重试
      monacoReady = undefined
      notice.value = `编辑器加载失败（界面其余功能可用，点文件可重试）：${e?.message ?? e}`
      console.error('[my-idea] Monaco 加载失败', e)
    })
  return monacoReady
}
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import FileTree from './components/FileTree.vue'
import CommitPanel from './components/CommitPanel.vue'

import BranchPopup from './components/BranchPopup.vue'
import MergeWindow from './components/MergeWindow.vue'
import LogPanel from './components/LogPanel.vue'
import SearchPanel from './components/SearchPanel.vue'
import ToolsPanel from './components/ToolsPanel.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import { askConfirm, askPrompt } from './platform/confirm'
import { pickFolderNative, readFile, writeFile } from './platform/files'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  gitApi, ideApi, lspApi, SIDECAR_BASE, type Branch, type Change, type ConflictDetail,
  type ConflictInfo, type FileDiff, type GitStatus, type LspRange,
} from './platform/git'
import type { EditorMode, FileNode, IdeConfig, OpenTab, RunConfig, RunState } from './types'

self.MonacoEnvironment = {
  getWorker: (_id: string, label: string) => {
    if (label === 'typescript' || label === 'javascript') return new tsWorker()
    if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker()
    if (label === 'html') return new htmlWorker()
    if (label === 'json') return new jsonWorker()
    return new editorWorker()
  },
}
// 注册 vue 语言 id（模型 URI 与 sidecar 的 file:// 路径一致，LSP 靠它认 .vue）；
// 高亮用近似 HTML 的 Monarch，语义（跳转/补全/悬停）走真 LSP providers，见下方 registerLspProviders。
// Monaco 内置 TS 服务保留作 LSP 起不来时的降级。
// 与界面色板一致的编辑器主题（底色/行号/选区/滚动条滑块）
function setupMonaco() {
monaco.editor.defineTheme('my-idea-dark', {
  base: 'vs-dark', inherit: true,
  rules: [
    { token: 'keyword', foreground: 'cf8e6d' },
    { token: 'type', foreground: '4ec9b0' },
    { token: 'type.identifier', foreground: '4ec9b0' },
    { token: 'decorator', foreground: 'c77dbb' },
    { token: 'string', foreground: '6aab73' },
    { token: 'number', foreground: '2aacb8' },
    { token: 'tag', foreground: 'e8b45a' },
    { token: 'attribute.name', foreground: 'bababa' },
    { token: 'attribute.value', foreground: '6aab73' },
    { token: 'variable', foreground: 'c9ccd4' },
    { token: 'comment', foreground: '7a7e85', fontStyle: 'italic' },
  ],
  colors: {
    'editor.background': '#1e1f22',
    'editor.lineHighlightBackground': '#26282e',
    'editorLineNumber.foreground': '#5a5e68',
    'editorLineNumber.activeForeground': '#c9ccd4',
    'editor.selectionBackground': '#2e436e',
    'editor.inactiveSelectionBackground': '#2a3247',
    'editorIndentGuide.background1': '#2c2e34',
    'editorIndentGuide.activeBackground1': '#43454d',
    'scrollbarSlider.background': '#a0a6b438',
    'scrollbarSlider.hoverBackground': '#b4bac873',
    'scrollbarSlider.activeBackground': '#b4bac899',
    'editorWidget.background': '#2b2d31',
    'editorWidget.border': '#43454d',
    'editorSuggestWidget.background': '#2b2d31',
    'editorSuggestWidget.selectedBackground': '#2e436e',
    'editorHoverWidget.background': '#2b2d31',
    'editorHoverWidget.border': '#43454d',
  },
})
monaco.editor.defineTheme('my-idea-light', {
  base: 'vs', inherit: true,
  rules: [
    { token: 'keyword', foreground: '0033b3' },
    { token: 'type', foreground: '067d17' },
    { token: 'type.identifier', foreground: '067d17' },
    { token: 'decorator', foreground: '9e4b9e' },
    { token: 'string', foreground: '067d17' },
    { token: 'number', foreground: '1750eb' },
    { token: 'tag', foreground: '0033b3' },
    { token: 'attribute.name', foreground: '174ad4' },
    { token: 'attribute.value', foreground: '067d17' },
    { token: 'variable', foreground: '3c3f46' },
    { token: 'comment', foreground: '8c8c8c', fontStyle: 'italic' },
  ],
  colors: {
    'editor.background': '#ffffff',
    'editor.lineHighlightBackground': '#f5f8fe',
    'editorLineNumber.foreground': '#a8adba',
    'editorLineNumber.activeForeground': '#4a4d57',
    'editor.selectionBackground': '#a6d2ff',
    'editor.inactiveSelectionBackground': '#d7e9fd',
    'editorIndentGuide.background1': '#e6e8ee',
    'editorIndentGuide.activeBackground1': '#c4c9d4',
    'scrollbarSlider.background': '#8a8f9c40',
    'scrollbarSlider.hoverBackground': '#8a8f9c73',
    'scrollbarSlider.activeBackground': '#8a8f9c99',
    'editorWidget.background': '#ffffff',
    'editorWidget.border': '#d3d5db',
    'editorSuggestWidget.background': '#ffffff',
    'editorSuggestWidget.selectedBackground': '#d7e9fd',
    'editorHoverWidget.background': '#ffffff',
    'editorHoverWidget.border': '#d3d5db',
  },
})
monaco.languages.register({ id: 'vue', extensions: ['.vue'], aliases: ['Vue'] })
monaco.languages.setLanguageConfiguration('vue', {
  comments: { lineComment: '//', blockComment: ['<!--', '-->'] },
  brackets: [['{', '}'], ['[', ']'], ['(', ')'], ['<', '>']],
  autoClosingPairs: [
    { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' },
    { open: '"', close: '"' }, { open: "'", close: "'" }, { open: '`', close: '`' },
  ],
})
// .vue 高亮：script/style 走 Monaco 内置 TS/SCSS/CSS 嵌入语言，
// template 自定义规则（标签/组件/指令/插值/属性表达式），三段分别正确着色
monaco.languages.setMonarchTokensProvider('vue', {
  defaultToken: '',
  tokenPostfix: '.vue',
  brackets: [
    { open: '{', close: '}', token: 'delimiter.curly' },
    { open: '[', close: ']', token: 'delimiter.bracket' },
    { open: '(', close: ')', token: 'delimiter.parenthesis' },
    { open: '<', close: '>', token: 'delimiter.angle' },
  ],
  tokenizer: {
    root: [
      [/<!--/, 'comment', '@comment'],
      [/(<)(script)(\b[^>]*)(>)/, ['delimiter.angle', 'tag', 'attribute.name', 'delimiter.angle'], '@script'],
      [/(<)(style)(\b[^>]*)(>)/, ['delimiter.angle', 'tag', 'attribute.name', 'delimiter.angle'], '@style'],
      [/(<)(template)(\b[^>]*)(>)/, ['delimiter.angle', 'tag', 'attribute.name', 'delimiter.angle'], '@template'],
      [/<\/?[\w-]+/, 'tag', '@tag'],
      [/\{\{/, 'delimiter.bracket', '@interp'],
    ],
    comment: [[/-->/, 'comment', '@pop'], [/./, 'comment']],
    // script 段嵌入 TypeScript（lang="ts"/setup 都按 TS 着色，JS 亦兼容）
    script: [
      [/<\/script\s*>/, { token: 'tag', next: '@pop' }],
      [/./, { token: '', next: '@scriptEmbedded', nextEmbedded: 'typescript' }],
    ],
    scriptEmbedded: [
      [/<\/script\s*>/, { token: '@rematch', next: '@pop', nextEmbedded: '@pop' }],
      [/./, ''],
    ],
    // style 段嵌入 SCSS（嵌套/变量/$ 都覆盖，纯 CSS 亦兼容）
    style: [
      [/<\/style\s*>/, { token: 'tag', next: '@pop' }],
      [/./, { token: '', next: '@styleEmbedded', nextEmbedded: 'scss' }],
    ],
    styleEmbedded: [
      [/<\/style\s*>/, { token: '@rematch', next: '@pop', nextEmbedded: '@pop' }],
      [/./, ''],
    ],
    template: [
      [/<\/template\s*>/, 'tag', '@pop'],
      [/<!--/, 'comment', '@comment'],
      [/\{\{/, 'delimiter.bracket', '@interp'],
      [/(<\/?)([A-Z][\w-]*)/, ['delimiter.angle', 'type'], '@tag'], // 组件名
      [/(<\/?)([\w-]+)/, ['delimiter.angle', 'tag'], '@tag'],
      [/[^<{]+/, ''],
    ],
    tag: [
      [/\/?>/, 'tag', '@pop'],
      // 指令与绑定：v-if / v-for / @click / :prop / #slot / .modifier
      [/(v-[\w-]+|@[\w.-]+|:[\w.-]+|#[\w-]+)(\s*=\s*)(")/, ['keyword', '', 'attribute.value'], '@attrExpr'],
      [/([\w-]+)(\s*=\s*)(")/, ['attribute.name', '', 'attribute.value'], '@attrValue'],
      [/([\w-]+)(\s*=\s*)(')/, ['attribute.name', '', 'attribute.value'], '@attrValueSq'],
      [/(v-[\w-]+|@[\w.-]+|:[\w.-]+|#[\w-]+)/, 'keyword'],
      [/[\w-]+/, 'attribute.name'],
      [/\s+/, ''],
    ],
    attrValue: [[/"/, 'attribute.value', '@pop'], [/[^"]+/, 'attribute.value']],
    attrValueSq: [[/'/, 'attribute.value', '@pop'], [/[^']+/, 'attribute.value']],
    // 指令/绑定属性值是 JS 表达式：标识符、字符串、数字、关键字分别着色
    attrExpr: [
      [/"/, 'attribute.value', '@pop'],
      [/'([^'\\]|\\.)*'/, 'string'],
      [/`([^`\\]|\\.)*`/, 'string'],
      [/\b(true|false|null|undefined)\b/, 'keyword'],
      [/\b\d+(\.\d+)?\b/, 'number'],
      [/[A-Za-z_$][\w$]*/, 'variable'],
      [/./, 'delimiter'],
    ],
    interp: [
      [/\}\}/, 'delimiter.bracket', '@pop'],
      [/'([^'\\]|\\.)*'/, 'string'],
      [/`([^`\\]|\\.)*`/, 'string'],
      [/\b(true|false|null|undefined)\b/, 'keyword'],
      [/\b\d+(\.\d+)?\b/, 'number'],
      [/[A-Za-z_$][\w$]*/, 'variable'],
      [/./, 'delimiter'],
    ],
  },
} as monaco.languages.IMonarchLanguage)
for (const d of [monaco.languages.typescript.typescriptDefaults, monaco.languages.typescript.javascriptDefaults]) {
  d.setCompilerOptions({
    target: monaco.languages.typescript.ScriptTarget.ESNext,
    module: monaco.languages.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
    jsx: monaco.languages.typescript.JsxEmit.Preserve,
    allowNonTsExtensions: true, allowJs: true, checkJs: false, strict: true,
  })
  d.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false })
}

}

// ---- 自定义标题栏窗口控制（decorations:false，顶栏兼作标题栏） ----
// 浏览器 dev 模式没有 Tauri 运行时：isTauri 为 false 时不渲染窗口按钮、不调 API
const isTauri = '__TAURI_INTERNALS__' in window
const isMaximized = ref(false)
let unlistenResize: (() => void) | undefined
async function setupWindowControls() {
  if (!isTauri) return
  const win = getCurrentWindow()
  isMaximized.value = await win.isMaximized().catch(() => false)
  unlistenResize = await win.onResized(async () => {
    isMaximized.value = await win.isMaximized().catch(() => isMaximized.value)
  }).catch(() => undefined)
}
const winMinimize = () => { if (isTauri) getCurrentWindow().minimize().catch(() => {}) }
const winToggleMaximize = () => { if (isTauri) getCurrentWindow().toggleMaximize().catch(() => {}) }
const winClose = () => { if (isTauri) getCurrentWindow().close().catch(() => {}) }

// ---- 主题：深/浅两套色板（CSS 变量）+ Monaco 主题同步，存 localStorage ----
const theme = ref<'dark' | 'light'>(localStorage.getItem('my-idea-theme') === 'light' ? 'light' : 'dark')
function applyTheme() {
  document.documentElement.dataset.theme = theme.value
  localStorage.setItem('my-idea-theme', theme.value)
  monaco?.editor.setTheme(theme.value === 'light' ? 'my-idea-light' : 'my-idea-dark')
}
function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  applyTheme()
}
applyTheme()

// ---- 配置：默认只预览，Ctrl+E 解锁（已拍板） ----
const CONFIG_KEY = 'my-idea-config'
const config = ref<IdeConfig>(
  JSON.parse(localStorage.getItem(CONFIG_KEY) ?? 'null') ?? { editor: { mode: 'preview', unlockPerFile: true } },
)
const mode = computed<EditorMode>(() => config.value.editor.mode)
watch(config, (c) => localStorage.setItem(CONFIG_KEY, JSON.stringify(c)), { deep: true })

// ---- 项目 / 标签页 ----
const projectName = ref('未打开项目')
const tree = ref<FileNode[]>([])
// 文件树最外层根节点：打开/连接的项目目录本身；未打开时为空串（树显示空状态）
const rootName = ref('')
const folderHandle = ref<any>(null)
const tabs = ref<OpenTab[]>([])
const activePath = ref('')
const activeTab = computed(() => tabs.value.find((t) => t.path === activePath.value))
const isDirty = (t: OpenTab) => t.content !== t.savedContent
const notice = ref('')
const busy = ref(false)
const centerView = ref<'editor' | 'diff' | 'merge'>('editor')
const bottomTab = ref<'log' | 'search' | 'problems' | 'scripts' | 'preview'>('log')
const logRefreshKey = ref(0)
// 左侧活动栏（借鉴 WebStorm）：项目/Git 切左栏，搜索/问题/脚本切底部面板
const activity = ref<'project' | 'git' | 'search' | 'problems' | 'scripts'>('project')
const sidebarVisible = ref(true)
const bottomVisible = ref(true)
function onActivity(kind: typeof activity.value) {
  if (kind === 'project' || kind === 'git') {
    if (activity.value === kind && sidebarVisible.value) sidebarVisible.value = false
    else { sidebarVisible.value = true; activity.value = kind }
    if (kind === 'git') { bottomVisible.value = true; bottomTab.value = 'log' }
    return
  }
  if (activity.value === kind && bottomVisible.value) { bottomVisible.value = false; return }
  activity.value = kind
  bottomVisible.value = true
  bottomTab.value = kind
  if (kind === 'search') requestAnimationFrame(() => searchPanel.value?.focus())
}
// 文件树「始终选择打开的文件」（Autoscroll from Source），默认开
const autoscroll = ref(localStorage.getItem('my-idea-autoscroll') !== '0')
const fileTreeRef = ref<InstanceType<typeof FileTree>>()
watch(autoscroll, (on) => {
  localStorage.setItem('my-idea-autoscroll', on ? '1' : '0')
  if (on && activePath.value) fileTreeRef.value?.locate(activePath.value)
})
watch(activePath, (path) => {
  if (autoscroll.value && path) requestAnimationFrame(() => fileTreeRef.value?.locate(path))
})
// 状态栏右侧：光标行列 + 缩进探测
const cursor = ref({ line: 1, column: 1 })
const indentLabel = computed(() => {
  const content = activeTab.value?.content ?? ''
  const m = content.match(/^(\t| +)\S/m)
  if (!m) return '2 个空格'
  return m[1] === '\t' ? 'Tab' : `${m[1].length} 个空格`
})
// 标签显示相对路径区分同名文件（row-col/column-offset.vue 风格），悬停看完整路径
function tabLabel(tab: OpenTab) {
  const rel = tab.relPath ?? (rootName.value && tab.path.startsWith(rootName.value + '/')
    ? tab.path.slice(rootName.value.length + 1) : tab.path)
  const parts = rel.split('/')
  return parts.length > 1 ? `${parts.at(-2)}/${parts.at(-1)}` : tab.name
}
function tabTitle(tab: OpenTab) {
  return repoRoot.value && tab.relPath ? `${repoRoot.value}/${tab.relPath}` : tab.path
}
// 底部面包屑：项目 > 目录 > 文件，点击定位到树
const breadcrumb = computed(() => {
  const tab = activeTab.value
  if (!tab) return []
  const rel = tab.relPath ?? (rootName.value && tab.path.startsWith(rootName.value + '/')
    ? tab.path.slice(rootName.value.length + 1) : null)
  if (!rel) return [{ label: tab.name, path: tab.path }]
  const parts = rel.split('/')
  const segs = [{ label: rootName.value || projectName.value, path: '' }]
  parts.forEach((part, i) => segs.push({ label: part, path: parts.slice(0, i + 1).join('/') }))
  return segs
})
function onBreadcrumb(path: string) {
  sidebarVisible.value = true
  if (path) fileTreeRef.value?.locate(path)
  else fileTreeRef.value?.locate(activePath.value)
}
const searchPanel = ref<InstanceType<typeof SearchPanel>>()

// ---- 导航历史：文件打开/跳转/切标签入栈，后退/前进（Ctrl+Alt+←/→） ----
interface NavEntry { path: string; line: number; column: number; external?: boolean }
const navStack = ref<NavEntry[]>([])
const navIndex = ref(-1)
let navJumping = false
const canBack = computed(() => navIndex.value > 0)
const canForward = computed(() => navIndex.value < navStack.value.length - 1)
function pushNav(path: string, line = 1, column = 1, external = false) {
  if (navJumping || !path) return
  const cur = navStack.value[navIndex.value]
  if (cur && cur.path === path) { cur.line = line; cur.column = column; return }
  navStack.value = [...navStack.value.slice(0, navIndex.value + 1), { path, line, column, external }].slice(-100)
  navIndex.value = navStack.value.length - 1
}
async function navGo(delta: number) {
  const next = navIndex.value + delta
  const entry = navStack.value[next]
  if (!entry) return
  navIndex.value = next
  navJumping = true
  try {
    if (entry.external) await openExternalAt(entry.path, entry.line, entry.column)
    else await openAt(entry.path, entry.line, entry.column)
  } finally { navJumping = false }
}
function selectTab(tab: OpenTab) {
  activePath.value = tab.path
  centerView.value = 'editor'
  pushNav(tab.path, cursor.value.line, cursor.value.column, !tab.relPath && !!repoRoot.value)
}

// ---- 可拖拽布局：左栏宽 / 底部高 / Commit 区高，尺寸记忆、双击复位 ----
const LAYOUT_KEY = 'my-idea-layout'
const LAYOUT_DEFAULT = { sidebar: 300, bottom: 280, commit: 330 }
const layout = ref({ ...LAYOUT_DEFAULT, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') })
const LAYOUT_RANGE = { sidebar: [200, 560], bottom: [120, 640], commit: [170, 720] } as const
type LayoutKind = keyof typeof LAYOUT_DEFAULT
function saveLayout() { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout.value)) }
function resetLayout(kind: LayoutKind) { layout.value[kind] = LAYOUT_DEFAULT[kind]; saveLayout() }
function startDrag(kind: LayoutKind, e: MouseEvent) {
  e.preventDefault()
  const horizontal = kind === 'sidebar'
  const startPos = horizontal ? e.clientX : e.clientY
  const startVal = layout.value[kind]
  const [min, max] = LAYOUT_RANGE[kind]
  document.body.classList.add(horizontal ? 'dragging-x' : 'dragging-y')
  const onMove = (ev: MouseEvent) => {
    const delta = (horizontal ? ev.clientX : ev.clientY) - startPos
    // 底部面板向上拖变高，Commit 区向上拖变高（分隔条在其上沿）
    const next = kind === 'sidebar' ? startVal + delta : startVal - delta
    layout.value[kind] = Math.min(max, Math.max(min, next))
  }
  const onUp = () => {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
    document.body.classList.remove('dragging-x', 'dragging-y')
    saveLayout()
    editor?.layout()
  }
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
}

// inlay hints 开关（参数名/类型推断），默认开
const inlayHintsOn = ref(localStorage.getItem('my-idea-inlay') !== '0')
watch(inlayHintsOn, (on) => {
  localStorage.setItem('my-idea-inlay', on ? '1' : '0')
  editor?.updateOptions({ inlayHints: { enabled: on ? 'on' : 'off' } })
})

// ---- 真 LSP 状态 ----
const lspState = ref<'off' | 'starting' | 'on' | 'error'>('off')
const lspError = ref('')
const LSP_EXT = new Set(['ts', 'mts', 'cts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'vue'])
const lspSupported = (p?: string) => !!p && LSP_EXT.has(p.split('.').at(-1)?.toLowerCase() ?? '')
const changeTimers = new Map<string, ReturnType<typeof setTimeout>>()
function lspSyncOpen(tab: OpenTab) {
  if (!repoRoot.value || !lspSupported(tab.relPath) || lspState.value !== 'on') return
  lspApi.open(repoRoot.value, tab.relPath!, tab.content).catch((e) => { lspState.value = 'error'; lspError.value = e.message })
}
function lspSyncChange(tab: OpenTab) {
  if (!repoRoot.value || !lspSupported(tab.relPath) || lspState.value !== 'on') return
  clearTimeout(changeTimers.get(tab.path))
  changeTimers.set(tab.path, setTimeout(async () => {
    await lspApi.change(repoRoot.value, tab.relPath!, tab.content)
      .catch((e) => { lspState.value = 'error'; lspError.value = e.message })
    setTimeout(() => refreshDiagnostics(tab), 700) // 等 publishDiagnostics 回来再刷波浪线
  }, 400))
}
function lspSyncClose(tab: OpenTab) {
  if (!repoRoot.value || !lspSupported(tab.relPath)) return
  lspApi.close(repoRoot.value, tab.relPath!).catch(() => {})
}
// LSP 在线时关掉 Monaco 内置 TS 的同类 provider，避免 Ctrl+点击弹两个定义；离线恢复作降级
watch(lspState, (s) => {
  if (!monaco) return
  const on = s === 'on'
  for (const d of [monaco.languages.typescript.typescriptDefaults, monaco.languages.typescript.javascriptDefaults]) {
    d.setModeConfiguration({
      definitions: !on, references: !on, hovers: !on, completionItems: !on, rename: !on,
    })
  }
})
async function startLsp() {
  if (!repoRoot.value) return
  lspState.value = 'starting'; lspError.value = ''
  try {
    const r = await lspApi.start(repoRoot.value)
    lspState.value = r.running ? 'on' : 'error'
    if (!r.running) lspError.value = r.error ?? 'LSP 未运行'
    else for (const tab of tabs.value) lspSyncOpen(tab)
  } catch (e: any) {
    lspState.value = 'error'; lspError.value = e.message
    notice.value = `LSP 启动失败，已回退 Monaco 内置服务（跨文件/.vue 跳转不可用）：${e.message}`
  }
}
let lspWarmupTimer: ReturnType<typeof setTimeout> | undefined
function scheduleLspWarmup() {
  clearTimeout(lspWarmupTimer)
  lspWarmupTimer = setTimeout(() => { if (lspState.value === 'off') startLsp() }, 2000)
}
function ensureLsp() { // 打开第一个代码文件时立即拉起，不等预热计时
  clearTimeout(lspWarmupTimer)
  if (repoRoot.value && lspState.value === 'off') startLsp()
}
const diagSeverity = (n: number) => [0, monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint][n] ?? monaco.MarkerSeverity.Error
async function refreshDiagnostics(tab?: OpenTab) {
  const t = tab ?? activeTab.value
  if (!repoRoot.value || !t?.relPath || !lspSupported(t.relPath) || lspState.value !== 'on') return
  const model = models.get(t.path)
  if (!model || model.isDisposed()) return
  const r = await lspApi.diagnostics(repoRoot.value, t.relPath).catch(() => null)
  if (!r) return
  monaco.editor.setModelMarkers(model, 'my-idea-lsp', r.diagnostics.map((d) => ({
    severity: diagSeverity(d.severity),
    message: d.code ? `${d.message} (${d.source} ${d.code})` : `${d.message} (${d.source})`,
    startLineNumber: d.range.start.line + 1, startColumn: d.range.start.character + 1,
    endLineNumber: d.range.end.line + 1, endColumn: Math.max(d.range.end.character + 1, d.range.start.character + 2),
  })))
}
let diagTimer: ReturnType<typeof setInterval> | undefined
watch(lspState, (st) => {
  clearInterval(diagTimer)
  if (st === 'on') {
    refreshDiagnostics()
    diagTimer = setInterval(() => refreshDiagnostics(), 4000)
  }
})
watch(activePath, () => setTimeout(() => refreshDiagnostics(), 600))

interface Recent { label: string; path?: string }
const recents = ref<Recent[]>(JSON.parse(localStorage.getItem('my-idea-recents') ?? '[]'))
function rememberRecent(r: Recent) {
  recents.value = [r, ...recents.value.filter((x) => x.path !== r.path || x.label !== r.label)].slice(0, 10)
  localStorage.setItem('my-idea-recents', JSON.stringify(recents.value))
}
function openRecent(v: string) {
  const r = recents.value[Number(v)]
  if (!r) return
  if (!r.path) { notice.value = `「${r.label}」没有保存路径，点「打开项目」填绝对路径`; return }
  repoInput.value = r.path; connectRepo()
}

// 浏览器版「打开项目」：自绘居中主题弹窗填绝对路径（彻底不用 File System Access，
// 不再弹「是否允许此网站查看和复制文件」系统窗）；桌面版走原生选择器。
const showFolderDialog = ref(false)
const folderPathInput = ref('')
const folderInputEl = ref<HTMLInputElement>()
async function pickFolder() {
  if (isTauri) {
    const path = await pickFolderNative().catch((e: any) => { notice.value = `打开项目失败：${e?.message ?? e}`; return null })
    if (!path) return
    repoInput.value = path
    await connectRepo()
    return
  }
  folderPathInput.value = repoInput.value
  showFolderDialog.value = true
  requestAnimationFrame(() => { folderInputEl.value?.focus(); folderInputEl.value?.select() })
}
async function confirmFolderDialog(path?: string) {
  const target = (path ?? folderPathInput.value).trim()
  if (!target) { notice.value = '先填仓库绝对路径'; return }
  showFolderDialog.value = false
  repoInput.value = target
  await connectRepo()
}
async function refreshTree() {
  if (repoRoot.value) {
    const r = await gitApi.openRepo(repoRoot.value).catch((e: any) => { notice.value = e.message; return null })
    if (r) { tree.value = r.tree; applyStatus(r.status); notice.value = '文件树已刷新' }
  } else notice.value = '先打开项目'
}
async function loadDir(node: FileNode) {
  if (!repoRoot.value || !node.truncated) return
  try {
    const r = await gitApi.tree(repoRoot.value, node.path)
    node.children = r.tree; node.truncated = false
    tree.value = [...tree.value] // 触发重渲染
  } catch (e: any) { notice.value = `读取目录 ${node.path} 失败：${e.message}` }
}
async function openNode(node: FileNode) {
  await ensureMonaco()
  if (!monaco) return // notice 已由 ensureMonaco 设置
  centerView.value = 'editor'
  const existing = tabs.value.find((t) => t.path === node.path)
  if (!existing) {
    let content: string
    try {
      content = repoRoot.value
        ? (await gitApi.readFile(repoRoot.value, node.path)).content
        : await readFile(node)
    } catch (e: any) {
      notice.value = `打开 ${node.path} 失败：${e.message}` // 以前无 catch，点了像没反应
      return
    }
    const tab: OpenTab = {
      path: node.path, name: node.name, content, savedContent: content,
      handle: node.handle, relPath: repoRoot.value ? node.path : undefined,
    }
    tabs.value.push(tab)
    if (lspSupported(node.path)) ensureLsp()
    lspSyncOpen(tab) // 只预览打开也 didOpen，跳转/悬停才有数据
  }
  activePath.value = node.path
  pushNav(node.path)
}
async function closeTab(tab: OpenTab) {
  if (isDirty(tab) && !(await askConfirm({ title: '关闭标签', message: `${tab.name} 有未保存改动，确定关闭？`, confirmText: '关闭', danger: true }))) return
  lspSyncClose(tab)
  models.get(tab.path)?.dispose()
  models.delete(tab.path)
  tabs.value = tabs.value.filter((t) => t !== tab)
  if (activePath.value === tab.path) activePath.value = tabs.value.at(-1)?.path ?? ''
}
async function toggleMode() {
  if (mode.value === 'edit' && tabs.value.some(isDirty)) {
    if (!(await askConfirm('有未保存改动，切回只预览？（改动保留在标签页）'))) return
  }
  config.value.editor.mode = mode.value === 'preview' ? 'edit' : 'preview'
}
async function save() {
  const tab = activeTab.value
  if (!tab) return
  try {
    if (repoRoot.value && tab.relPath) await gitApi.writeFile(repoRoot.value, tab.relPath, tab.content)
    else if (!(await writeFile(tab.handle, tab.content))) {
      notice.value = '示例文件无法写回磁盘；打开项目后可保存'; return
    }
    tab.savedContent = tab.content
    notice.value = `已保存 ${tab.name}`
    refreshStatus()
  } catch (e: any) { notice.value = e.message }
}

// ---- Git 状态 ----
const repoInput = ref(localStorage.getItem('my-idea-repo') ?? '')
const repoRoot = ref('')
const status = ref<GitStatus | null>(null)
const checked = ref<Record<string, boolean>>({})
const hunkSel = ref<Record<string, number[] | null>>({})
const conflicts = ref<ConflictInfo[]>([])

const CL_KEY = () => `my-idea-changelists:${repoRoot.value}`
const groups = ref<string[]>(['默认'])
const assign = ref<Record<string, string>>({})
function loadChangelists() {
  const saved = JSON.parse(localStorage.getItem(CL_KEY()) ?? 'null')
  groups.value = saved?.groups?.length ? saved.groups : ['默认']
  assign.value = saved?.assign ?? {}
}
watch([groups, assign], () => {
  if (repoRoot.value) localStorage.setItem(CL_KEY(), JSON.stringify({ groups: groups.value, assign: assign.value }))
}, { deep: true })

function applyStatus(st: GitStatus) {
  status.value = st
  for (const c of st.changes) if (!(c.path in checked.value)) checked.value[c.path] = !c.conflict
  const alive = new Set(st.changes.map((c) => c.path))
  for (const p of Object.keys(hunkSel.value)) if (!alive.has(p)) delete hunkSel.value[p]
  conflicts.value = st.changes.filter((c) => c.conflict).map((c) => ({ path: c.path, binary: false }))
  if (conflicts.value.length) refreshConflicts()
}
async function refreshConflicts() {
  if (!repoRoot.value) return
  const r = await gitApi.conflicts(repoRoot.value).catch(() => null)
  if (r) conflicts.value = r.conflicts
}
async function refreshStatus() {
  if (!repoRoot.value) return
  try { applyStatus(await gitApi.status(repoRoot.value)) } catch (e: any) { notice.value = e.message }
}
async function connectRepo() {
  const repo = repoInput.value.trim()
  if (!repo) return
  busy.value = true
  try {
    const r = await gitApi.openRepo(repo)
    repoRoot.value = r.root
    localStorage.setItem('my-idea-repo', r.root)
    rememberRecent({ label: r.root.split(/[\\/]/).at(-1) ?? r.root, path: r.root })
    repoInput.value = r.root
    projectName.value = r.root.split(/[\\/]/).at(-1) ?? r.root
    rootName.value = projectName.value; folderHandle.value = null
    tree.value = r.tree
    for (const m of models.values()) m.dispose()
    models.clear()
    tabs.value = []; activePath.value = ''
    navStack.value = []; navIndex.value = -1
    checked.value = {}; hunkSel.value = {}
    loadChangelists()
    applyStatus(r.status)
    notice.value = `已打开项目 ${r.root}（${r.status.branch}）`
    // LSP 三进程不在打开项目瞬间拉起（冷启动卡顿来源）：延后 2 秒后台预热，
    // 若用户先打开代码文件，openNode 会立即触发（见 ensureLsp）
    scheduleLspWarmup()
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}

// ---- 提交 ----
async function doCommit(message: string, amend: boolean, push: boolean) {
  if (!repoRoot.value || !status.value) return
  const files = status.value.changes
    .filter((c) => !c.conflict && checked.value[c.path])
    .map((c) => ({ path: c.path, ...(hunkSel.value[c.path] ? { hunks: hunkSel.value[c.path]! } : {}) }))
  busy.value = true
  try {
    const r = await gitApi.commit(repoRoot.value, message, amend, files)
    applyStatus(r.status)
    notice.value = `已提交 ${r.hash}`
    if (push) {
      const out = await gitApi.outgoing(repoRoot.value)
      const list = out.commits.map((c) => `${c.hash} ${c.subject}`).join('\n') || '（无待推送 commit）'
      if (!(await askConfirm({ title: '推送', message: `推送到 ${out.upstream || 'origin/' + out.branch}？\n\n将推送 ${out.commits.length} 个 commit：\n${list}`, confirmText: '推送' }))) {
        notice.value = `已提交 ${r.hash}，未推送`; return
      }
      const p = await gitApi.push(repoRoot.value)
      applyStatus(p.status)
      notice.value = `已提交并推送 ${r.hash}`
    }
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}

// ---- Diff / hunk ----
const currentDiff = ref<FileDiff | null>(null)
async function openDiff(change: Change) {
  if (!repoRoot.value) return
  try {
    currentDiff.value = await gitApi.diff(repoRoot.value, change.path)
    centerView.value = 'diff'
  } catch (e: any) { notice.value = e.message }
}
function onHunkSelect(hunks: number[] | null) {
  if (!currentDiff.value) return
  hunkSel.value[currentDiff.value.path] = hunks
  checked.value[currentDiff.value.path] = true
}

// ---- 分支 ----
const showBranches = ref(false)
const branchLocal = ref<Branch[]>([])
const branchRemote = ref<Branch[]>([])
const branchBtnEl = ref<HTMLElement>()
const branchAnchor = ref<{ left: number; top: number } | null>(null)
async function openBranches(e?: MouseEvent) {
  if (!repoRoot.value) { notice.value = '先打开项目'; return }
  // popover 锚定在分支胶囊下方弹出（Git 菜单入口也锚到胶囊），不再居中弹窗
  const el = (e?.currentTarget as HTMLElement | undefined) ?? branchBtnEl.value
  const rect = el?.getBoundingClientRect()
  branchAnchor.value = rect ? { left: rect.left, top: rect.bottom + 6 } : null
  try {
    const r = await gitApi.branches(repoRoot.value)
    branchLocal.value = r.local; branchRemote.value = r.remote
    showBranches.value = true
  } catch (e: any) { notice.value = e.message }
}
async function afterBranchOp(st: GitStatus, msg: string) {
  applyStatus(st); showBranches.value = false; notice.value = msg
  const r = await gitApi.openRepo(repoRoot.value).catch(() => null)
  if (r) tree.value = r.tree
}
async function doCheckout(branch: string, smart = false) {
  busy.value = true
  try {
    let r = await gitApi.checkout(repoRoot.value, branch, smart)
    if (smart && !r.needsSmart) {
      await afterBranchOp(r.status, r.popConflict
        ? `已切到 ${branch}，恢复本地改动时冲突，请在冲突列表处理`
        : `Smart Checkout 完成，已切到 ${branch}，本地改动已恢复`)
      return
    }
    if (r.needsSmart) {
      const ok = await askConfirm({
        title: 'Smart Checkout',
        message: `本地改动与 ${branch} 重叠（${r.overlap?.join(', ')}）。\nSmart Checkout：先 stash 本地改动 → 切换 → 恢复，冲突进合并流程。继续？`,
        confirmText: '继续切换',
      })
      if (!ok) return
      r = await gitApi.checkout(repoRoot.value, branch, true)
      await afterBranchOp(r.status, r.popConflict
        ? `已切到 ${branch}，恢复本地改动时冲突，请在冲突列表处理`
        : `Smart Checkout 完成，已切到 ${branch}，本地改动已恢复`)
      return
    }
    await afterBranchOp(r.status, `已切到 ${branch}`)
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}
async function doNewBranch(name: string) {
  busy.value = true
  try {
    const r = await gitApi.newBranch(repoRoot.value, name)
    await afterBranchOp(r.status, `已新建并切到 ${name}`)
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}
async function doMerge(branch: string) {
  busy.value = true
  try {
    const r = await gitApi.merge(repoRoot.value, branch)
    await afterBranchOp(r.status, r.conflict
      ? `合并 ${branch} 有冲突，在冲突列表逐个解决`
      : `已合并 ${branch}`)
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}

// ---- 冲突 / 三方合并 ----
const mergeDetail = ref<ConflictDetail | null>(null)
async function openMerge(path: string) {
  try {
    mergeDetail.value = await gitApi.conflict(repoRoot.value, path)
    centerView.value = 'merge'
  } catch (e: any) { notice.value = e.message }
}
async function acceptSide(path: string, side: 'ours' | 'theirs') {
  busy.value = true
  try {
    const r = await gitApi.acceptSide(repoRoot.value, path, side)
    conflicts.value = r.conflicts; applyStatus(r.status)
    if (mergeDetail.value?.path === path) centerView.value = 'editor'
    notice.value = `${path} 已接受 ${side === 'ours' ? 'Yours' : 'Theirs'}`
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}
async function resolveMerge(content: string) {
  if (!mergeDetail.value) return
  busy.value = true
  try {
    const r = await gitApi.resolve(repoRoot.value, mergeDetail.value.path, content)
    conflicts.value = r.conflicts; applyStatus(r.status)
    notice.value = `${mergeDetail.value.path} 已解决`
    centerView.value = 'editor'
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}
async function completeMerge() {
  busy.value = true
  try {
    const r = await gitApi.completeMerge(repoRoot.value)
    applyStatus(r.status); conflicts.value = r.conflicts.conflicts
    notice.value = r.status.state === 'none' ? '合并完成' : '已继续，下一个冲突待处理'
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}

async function openAt(path: string, line: number, column = 1) {
  await openNode({ name: path.split('/').at(-1) ?? path, path, kind: 'file' })
  pushNav(path, line, column)
  requestAnimationFrame(() => {
    editor?.revealLineInCenter(line)
    editor?.setPosition({ lineNumber: line, column })
    editor?.focus()
  })
}
async function openExternalAt(absPath: string, line: number, column = 1) {
  // 跳到仓库外定义（类型声明等）：只读标签，内容经 sidecar 白名单读取
  const existing = tabs.value.find((t) => t.path === absPath)
  if (!existing) {
    const r = await lspApi.readExternal(repoRoot.value, absPath)
    tabs.value.push({
      path: absPath, name: absPath.split(/[\\/]/).at(-1) ?? absPath,
      content: r.content, savedContent: r.content,
    })
  }
  centerView.value = 'editor'
  activePath.value = absPath
  pushNav(absPath, line, column, true)
  requestAnimationFrame(() => {
    editor?.revealLineInCenter(line)
    editor?.setPosition({ lineNumber: line, column })
    editor?.focus()
  })
}
async function formatCurrent() {
  const tab = activeTab.value
  if (!tab) return
  if (mode.value === 'preview') { notice.value = '只预览模式不格式化，Ctrl+E 解锁后可格式化'; return }
  if (repoRoot.value && tab.relPath) {
    try {
      const r = await ideApi.format(repoRoot.value, tab.relPath, tab.content)
      if (r.formatted !== null) { tab.content = r.formatted; syncEditor(); notice.value = r.message; return }
      notice.value = r.message
    } catch (e: any) { notice.value = e.message; return }
  }
  await editor?.getAction('editor.action.formatDocument')?.run()
}
function syncModel(tab: OpenTab) {
  const model = models.get(tab.path)
  if (model && model.getValue() !== tab.content) {
    syncing = true; model.setValue(tab.content); syncing = false
  }
}
function syncEditor() {
  if (!editor || !activeTab.value) return
  const pos = editor.getPosition(); const scroll = editor.getScrollTop()
  syncModel(activeTab.value)
  if (pos) editor.setPosition(pos)
  editor.setScrollTop(scroll)
}
async function pushOnly() {
  if (!repoRoot.value) { notice.value = '先打开项目'; return }
  try {
    const out = await ideApiLogOutgoing()
    const list = out.commits.map((c: any) => `${c.hash} ${c.subject}`).join('\n') || '（无待推送 commit）'
    if (!(await askConfirm({ title: '推送', message: `推送到 ${out.upstream || 'origin/' + out.branch}？\n\n将推送 ${out.commits.length} 个 commit：\n${list}`, confirmText: '推送' }))) return
    const p = await gitApi.push(repoRoot.value)
    applyStatus(p.status); notice.value = '已推送'
  } catch (e: any) { notice.value = e.message }
}
const ideApiLogOutgoing = () => gitApi.outgoing(repoRoot.value)
async function updateProject() {
  if (!repoRoot.value) { notice.value = '先打开项目'; return }
  const method = (await askConfirm({ title: 'Update Project', message: 'fetch 后如何整合上游？', confirmText: 'Merge', cancelText: 'Rebase' })) ? 'merge' : 'rebase'
  busy.value = true
  try {
    const r = await ideApi.update(repoRoot.value, method)
    applyStatus(r.status); logRefreshKey.value++
    notice.value = r.conflict ? 'Update 有冲突，在冲突列表处理' : `Update Project 完成（${method}）`
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}
function onPanelStatus(st: GitStatus, msg: string) {
  applyStatus(st); notice.value = msg; logRefreshKey.value++
  if (repoRoot.value) gitApi.openRepo(repoRoot.value).then((r) => { tree.value = r.tree }).catch(() => {})
}

// ---- 顶栏：提交聚焦 / 回滚 ----
function focusCommit() {
  if (!repoRoot.value) { notice.value = '先打开项目'; return }
  sidebarVisible.value = true
  activity.value = 'git'
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.commit textarea')?.focus())
}
const showRollback = ref(false)
const rollbackUntracked = ref(false)
const rollbackTracked = computed(() => status.value?.changes.filter((c) => !c.conflict && c.status !== '?') ?? [])
const rollbackUntrackedList = computed(() => status.value?.changes.filter((c) => c.status === '?') ?? [])
function openRollback() {
  if (!repoRoot.value || !status.value) { notice.value = '先打开项目'; return }
  if (!rollbackTracked.value.length && !rollbackUntrackedList.value.length) { notice.value = '没有可回滚的改动'; return }
  rollbackUntracked.value = false
  showRollback.value = true
}
async function doRollback() {
  showRollback.value = false
  busy.value = true
  try {
    const r = await gitApi.rollback(repoRoot.value, { includeUntracked: rollbackUntracked.value })
    applyStatus(r.status)
    checked.value = {}; hunkSel.value = {}
    const treeR = await gitApi.openRepo(repoRoot.value).catch(() => null)
    if (treeR) tree.value = treeR.tree
    // 已打开标签同步磁盘新内容（回滚后文件变回 HEAD 版）
    for (const tab of tabs.value) {
      if (!tab.relPath || isDirty(tab)) continue
      const fresh = await gitApi.readFile(repoRoot.value, tab.relPath).catch(() => null)
      if (fresh && fresh.content !== tab.savedContent) {
        tab.content = fresh.content; tab.savedContent = fresh.content; syncModel(tab)
      }
    }
    notice.value = `已回滚 ${r.restored.length} 个文件${r.removedUntracked.length ? `，删除 ${r.removedUntracked.length} 个未跟踪文件` : ''}${r.keptUntracked.length ? `，保留 ${r.keptUntracked.length} 个未跟踪文件` : ''}`
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}


// ---- 菜单栏（文件 / Git popover）+ 关闭项目 ----
const openMenu = ref<'file' | 'git' | null>(null)
interface MenuItem {
  label: string; shortcut?: string; disabled?: boolean; danger?: boolean
  separator?: boolean; section?: string; hint?: string; action?: () => void
}
function toggleMenu(name: 'file' | 'git') { openMenu.value = openMenu.value === name ? null : name }
function hoverMenu(name: 'file' | 'git') { if (openMenu.value && openMenu.value !== name) openMenu.value = name }
function runMenuItem(item: MenuItem) {
  if (item.disabled || !item.action) return
  openMenu.value = null
  item.action()
}
function onMenuKeydown(e: KeyboardEvent) {
  if (!openMenu.value) return
  if (e.key === 'Escape') { openMenu.value = null; return }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  e.preventDefault()
  const items = [...document.querySelectorAll<HTMLButtonElement>('.menu-popover .menu-item:not(:disabled)')]
  if (!items.length) return
  const idx = items.indexOf(document.activeElement as HTMLButtonElement)
  const next = e.key === 'ArrowDown'
    ? items[(idx + 1) % items.length]
    : items[(idx - 1 + items.length) % items.length]
  next.focus()
}
function onDocClick(e: MouseEvent) {
  if (!(e.target as HTMLElement).closest('.menubar')) openMenu.value = null
}
function removeRecent(i: number) {
  recents.value = recents.value.filter((_, x) => x !== i)
  localStorage.setItem('my-idea-recents', JSON.stringify(recents.value))
}
async function closeProject() {
  if (!repoRoot.value) return
  if (tabs.value.some(isDirty) && !(await askConfirm({ title: '关闭项目', message: '有未保存改动，关闭项目将丢弃这些标签，确定？', confirmText: '关闭项目', danger: true }))) return
  watcher?.close(); watcher = undefined
  for (const m of models.values()) m.dispose()
  models.clear()
  tabs.value = []; activePath.value = ''
  tree.value = []; rootName.value = ''; projectName.value = '未打开项目'
  status.value = null; conflicts.value = []
  checked.value = {}; hunkSel.value = {}
  navStack.value = []; navIndex.value = -1
  centerView.value = 'editor'; currentDiff.value = null; mergeDetail.value = null
  lspState.value = 'off'; lspError.value = ''
  repoRoot.value = '' // watch 触发：运行配置清空
  notice.value = '已关闭项目'
}
async function menuNewBranch() {
  const name = await askPrompt('新建分支', '分支名（从当前分支切出并切换）')
  if (name?.trim()) doNewBranch(name.trim())
}
async function menuMergeBranch() {
  const name = await askPrompt('合并分支', '要合并进当前分支的分支名')
  if (name?.trim()) doMerge(name.trim())
}
async function menuCherryPick() {
  const hash = await askPrompt('Cherry-Pick', 'commit hash（也可在 Log 里选中后操作）')
  if (!hash?.trim()) return
  busy.value = true
  try {
    const r = await ideApi.cherryPick(repoRoot.value, hash.trim())
    onPanelStatus(r.status, r.conflict ? 'cherry-pick 有冲突，在冲突列表处理' : `已 cherry-pick ${hash.trim().slice(0, 7)}`)
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}
async function menuRevert() {
  const hash = await askPrompt('Revert', '要撤销的 commit hash（也可在 Log 里选中后操作）')
  if (!hash?.trim()) return
  busy.value = true
  try {
    const r = await ideApi.revert(repoRoot.value, hash.trim())
    onPanelStatus(r.status, r.conflict ? 'revert 有冲突，在冲突列表处理' : `已 revert ${hash.trim().slice(0, 7)}`)
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}
async function menuTag() {
  const name = await askPrompt('打标签', '标签名（打在当前 HEAD）')
  if (!name?.trim()) return
  try {
    await ideApi.tag(repoRoot.value, name.trim(), 'HEAD')
    logRefreshKey.value++
    notice.value = `已打标签 ${name.trim()}`
  } catch (e: any) { notice.value = e.message }
}
async function menuReset(mode: 'soft' | 'mixed' | 'hard') {
  const rev = await askPrompt(`Reset ${mode[0].toUpperCase()}${mode.slice(1)}`, '目标 rev（如 HEAD~1 或 commit hash）', 'HEAD~1')
  if (!rev?.trim()) return
  const target = rev.trim()
  if (mode === 'hard' && !(await askConfirm({ title: 'Reset Hard', message: `reset --hard 到 ${target} 会丢弃工作区全部改动，确定？`, confirmText: 'Reset Hard', danger: true }))) return
  if (mode !== 'hard' && !(await askConfirm(`reset --${mode} 到 ${target}？`))) return
  busy.value = true
  try {
    const r = await ideApi.reset(repoRoot.value, target, mode, mode === 'hard')
    onPanelStatus(r.status, `已 reset --${mode} 到 ${target}`)
  } catch (e: any) { notice.value = e.message } finally { busy.value = false }
}
function showLog() {
  bottomVisible.value = true; bottomTab.value = 'log'; activity.value = 'git'; sidebarVisible.value = true
  logRefreshKey.value++
}
const fileMenuItems = computed<MenuItem[]>(() => [
  { label: '打开项目…', action: pickFolder },
  ...(recents.value.length
    ? [{ label: '', section: '最近项目' } as MenuItem,
       ...recents.value.slice(0, 6).map((r, i) => ({
         label: r.label, hint: r.path ?? '', disabled: !r.path,
         action: () => openRecent(String(i)),
       }))]
    : []),
  { label: '', separator: true },
  { label: '保存', shortcut: 'Ctrl+S', disabled: !activeTab.value, action: save },
  { label: '格式化', disabled: !activeTab.value, action: formatCurrent },
  { label: mode.value === 'preview' ? '解锁编辑' : '切回只预览', shortcut: 'Ctrl+E', action: toggleMode },
  { label: '关闭当前标签', disabled: !activeTab.value, action: () => activeTab.value && closeTab(activeTab.value) },
  { label: inlayHintsOn.value ? '关闭 Inlay Hints（参数名提示）' : '开启 Inlay Hints（参数名提示）', action: () => { inlayHintsOn.value = !inlayHintsOn.value } },
  { label: '', separator: true },
  { label: '关闭项目', disabled: !repoRoot.value, action: closeProject },
])
const gitMenuItems = computed<MenuItem[]>(() => {
  const off = !repoRoot.value || busy.value
  return [
    ...(!repoRoot.value ? [{ label: '', section: '未打开项目，Git 命令不可用' } as MenuItem] : []),
    { label: '更新项目…', shortcut: 'Ctrl+T', disabled: off, action: updateProject },
    { label: '提交…', shortcut: 'Ctrl+K', disabled: off, action: focusCommit },
    { label: '推送…', shortcut: 'Ctrl+Shift+K', disabled: off, action: pushOnly },
    { label: '回滚…', danger: true, disabled: off, action: openRollback },
    { label: '', separator: true },
    { label: '切换分支…', disabled: off, action: openBranches },
    { label: '新建分支…', disabled: off, action: menuNewBranch },
    { label: '合并分支…', disabled: off, action: menuMergeBranch },
    { label: '查看 Log', shortcut: 'Alt+9', disabled: !repoRoot.value, action: showLog },
    { label: '', separator: true },
    { label: 'Cherry-Pick…', disabled: off, action: menuCherryPick },
    { label: 'Revert…', disabled: off, action: menuRevert },
    { label: '打标签…', disabled: off, action: menuTag },
    { label: '', separator: true },
    { label: 'Reset Soft…', disabled: off, action: () => menuReset('soft') },
    { label: 'Reset Mixed…', disabled: off, action: () => menuReset('mixed') },
    { label: 'Reset Hard…', danger: true, disabled: off, action: () => menuReset('hard') },
  ]
})

// ---- 运行配置：下拉选择（按仓库记忆）+ 参数/工作目录编辑 + 运行/停止 ----
const runScripts = ref<Record<string, string>>({})
const runConfigs = ref<RunConfig[]>([])
const selectedRunId = ref('')
const runState = ref<RunState>({ id: '', name: '', label: '', output: '', running: false, code: null })
let runPoll: ReturnType<typeof setInterval> | undefined
const selectedRun = computed(() => runConfigs.value.find((c) => c.id === selectedRunId.value))
const RUN_KEY = () => `my-idea-run-configs:${repoRoot.value}`
function saveRunConfigs() {
  if (repoRoot.value) localStorage.setItem(RUN_KEY(), JSON.stringify({ selected: selectedRunId.value, configs: runConfigs.value }))
}
async function loadRunConfigs() {
  runConfigs.value = []; selectedRunId.value = ''; runScripts.value = {}
  if (!repoRoot.value) return
  const saved = JSON.parse(localStorage.getItem(RUN_KEY()) ?? 'null')
  const r = await ideApi.scripts(repoRoot.value).catch(() => ({ scripts: {} as Record<string, string>, suggestedPorts: [] }))
  runScripts.value = r.scripts
  const configs: RunConfig[] = Array.isArray(saved?.configs) ? saved.configs : []
  // package.json 里有、配置里没有的 script 自动补一条默认配置
  for (const name of Object.keys(r.scripts)) {
    if (!configs.some((c) => c.script === name && !c.cwd)) {
      configs.push({ id: `cfg-${name}`, name, script: name, args: '', cwd: '' })
    }
  }
  runConfigs.value = configs
  selectedRunId.value = configs.some((c) => c.id === saved?.selected)
    ? saved.selected
    : (configs.find((c) => c.script === 'dev') ?? configs[0])?.id ?? ''
  saveRunConfigs()
}
watch(repoRoot, () => { loadRunConfigs() })
watch(selectedRunId, () => saveRunConfigs())
async function runConfig(cfg?: RunConfig) {
  const target = cfg ?? selectedRun.value
  if (!repoRoot.value || !target || runState.value.running) return
  try {
    const r = await ideApi.runScript(repoRoot.value, target.script, { args: target.args, cwd: target.cwd })
    bottomVisible.value = true; bottomTab.value = 'scripts'; activity.value = 'scripts'
    runState.value = {
      id: r.id, name: target.script, label: target.name, running: true, code: null,
      output: `$ npm run ${target.script}${target.args ? ` -- ${target.args}` : ''}${target.cwd ? `  (cwd: ${target.cwd})` : ''}\n`,
    }
    clearInterval(runPoll)
    runPoll = setInterval(async () => {
      const o = await ideApi.scriptOutput(runState.value.id).catch(() => null)
      if (!o) return
      const head = runState.value.output.split('\n')[0]
      runState.value.output = `${head}\n${o.output}`
      if (o.done) {
        runState.value.running = false; runState.value.code = o.code
        runState.value.output += `\n[结束 code=${o.code}]`
        clearInterval(runPoll)
      }
    }, 600)
  } catch (e: any) { notice.value = e.message }
}
function runByScriptName(name: string) {
  const cfg = runConfigs.value.find((c) => c.script === name && !c.cwd)
    ?? { id: `cfg-${name}`, name, script: name, args: '', cwd: '' }
  selectedRunId.value = cfg.id
  runConfig(cfg)
}
async function stopRun() {
  if (runState.value.id) await ideApi.stopScript(runState.value.id).catch(() => {})
}
// 配置编辑弹窗
const showRunEdit = ref(false)
const runDraft = ref<RunConfig>({ id: '', name: '', script: '', args: '', cwd: '' })
const draftScripts = ref<Record<string, string>>({})
async function openRunEdit() {
  if (!repoRoot.value) { notice.value = '先打开项目'; return }
  runDraft.value = selectedRun.value
    ? { ...selectedRun.value }
    : { id: '', name: '', script: Object.keys(runScripts.value)[0] ?? '', args: '', cwd: '' }
  draftScripts.value = runScripts.value
  showRunEdit.value = true
}
async function onDraftCwd() {
  const cwd = runDraft.value.cwd.trim()
  const r = await ideApi.scripts(repoRoot.value, cwd).catch(() => null)
  if (r) {
    draftScripts.value = r.scripts
    if (!Object.hasOwn(r.scripts, runDraft.value.script)) runDraft.value.script = Object.keys(r.scripts)[0] ?? ''
  }
}
function saveRunDraft() {
  const d = { ...runDraft.value, name: runDraft.value.name.trim() || runDraft.value.script, cwd: runDraft.value.cwd.trim() }
  if (!d.script) { notice.value = '先选一个 script（该目录 package.json 里要有）'; return }
  if (d.id && runConfigs.value.some((c) => c.id === d.id)) {
    runConfigs.value = runConfigs.value.map((c) => (c.id === d.id ? d : c))
  } else {
    d.id = `cfg-${Date.now()}`
    runConfigs.value = [...runConfigs.value, d]
  }
  selectedRunId.value = d.id
  saveRunConfigs()
  showRunEdit.value = false
  notice.value = `运行配置已保存：${d.name}`
}
function newRunDraft() {
  runDraft.value = { id: '', name: '', script: Object.keys(draftScripts.value)[0] ?? '', args: '', cwd: '' }
}
function deleteRunDraft() {
  if (!runDraft.value.id) return
  runConfigs.value = runConfigs.value.filter((c) => c.id !== runDraft.value.id)
  if (selectedRunId.value === runDraft.value.id) selectedRunId.value = runConfigs.value[0]?.id ?? ''
  saveRunConfigs()
  showRunEdit.value = false
}


// ---- 文件监听：AI 外部改文件自动刷新 ----
let watcher: EventSource | undefined
function startWatch(root: string) {
  watcher?.close()
  watcher = new EventSource(`${SIDECAR_BASE}/api/watch?repo=${encodeURIComponent(root)}`)
  watcher.onmessage = async (ev) => {
    const data = JSON.parse(ev.data)
    if (data.type === 'error') { notice.value = data.message; return }
    if (data.type !== 'change') return
    refreshStatus()
    gitApi.openRepo(root).then((r) => { tree.value = r.tree }).catch(() => {})
    for (const tab of tabs.value) {
      if (!tab.relPath || !data.paths.includes(tab.relPath)) continue
      if (isDirty(tab)) { notice.value = `${tab.name} 被外部修改，但你有未保存改动，未覆盖`; continue }
      const fresh = await gitApi.readFile(root, tab.relPath).catch(() => null)
      if (fresh && fresh.content !== tab.savedContent) {
        tab.content = fresh.content; tab.savedContent = fresh.content
        if (tab.path === activePath.value) syncEditor()
        else syncModel(tab)
        lspSyncChange(tab) // 外部改动同步给 LSP，避免跳转位置漂移
        notice.value = `${tab.name} 已被外部（AI）修改并自动刷新`
      }
    }
  }
}
watch(repoRoot, (root) => { if (root) startWatch(root) })

// ---- 快捷键 ----
function onKeydown(e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey
  if (mod && e.key.toLowerCase() === 'e') { e.preventDefault(); toggleMode() }
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); save() }
  if (mod && e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); pushOnly() }
  else if (mod && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    focusCommit()
  }
  if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault(); bottomVisible.value = true; activity.value = 'search'; bottomTab.value = 'search'
    requestAnimationFrame(() => searchPanel.value?.focus())
  }
  if (mod && e.key.toLowerCase() === 't') { e.preventDefault(); updateProject() }
  if (e.altKey && e.key === '9') { e.preventDefault(); bottomVisible.value = true; bottomTab.value = 'log'; logRefreshKey.value++ }
  if (mod && e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); navGo(-1) }
  if (mod && e.altKey && e.key === 'ArrowRight') { e.preventDefault(); navGo(1) }
}

// ---- Monaco ----
const editorEl = ref<HTMLElement>()
let editor: monaco.editor.IStandaloneCodeEditor | undefined
let syncing = false
const models = new Map<string, monaco.editor.ITextModel>()
const LANG: Record<string, string> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact',
  vue: 'vue', html: 'html', css: 'css', scss: 'scss', json: 'json', md: 'markdown',
}
function modelFor(tab: OpenTab) {
  let model = models.get(tab.path)
  if (model && !model.isDisposed()) return model
  const ext = tab.name.split('.').at(-1)?.toLowerCase() ?? ''
  // 模型 URI 用真实 file:// 路径（Windows 盘符/反斜杠由 monaco.Uri.file 处理），与 sidecar LSP 的 URI 一致
  const uri = repoRoot.value && tab.relPath
    ? monaco.Uri.file(`${repoRoot.value.replace(/\\/g, '/')}/${tab.relPath}`)
    : monaco.Uri.parse(`inmemory:///${tab.path}`)
  model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(tab.content, LANG[ext] ?? 'plaintext', uri)
  if (model.getValue() !== tab.content) { syncing = true; model.setValue(tab.content); syncing = false }
  model.onDidChangeContent(() => {
    if (syncing) return
    tab.content = model!.getValue()
    lspSyncChange(tab) // 可编辑改动防抖同步 LSP
  })
  models.set(tab.path, model)
  return model
}
const toMonacoRange = (r: LspRange) => new monaco.Range(
  r.start.line + 1, r.start.character + 1, r.end.line + 1, r.end.character + 1,
)
function lspTarget(model: monaco.editor.ITextModel) {
  const tab = tabs.value.find((t) => models.get(t.path) === model)
  if (!repoRoot.value || !tab?.relPath || !lspSupported(tab.relPath) || lspState.value !== 'on') return null
  return tab.relPath
}
// 注意：不能在 setup 顶层求值 monaco.*（懒加载未完成时 monaco 为 undefined，
// setup 抛错会让整个 app 不挂载黑屏，v1.9.0 实机事故）。首次补全时再构建。
let completionKindMap: Record<number, monaco.languages.CompletionItemKind> | undefined
function completionKind(kind: number) {
  const K = monaco.languages.CompletionItemKind
  completionKindMap ??= {
    1: K.Text, 2: K.Method, 3: K.Function, 4: K.Constructor, 5: K.Field, 6: K.Variable,
    7: K.Class, 8: K.Interface, 9: K.Module, 10: K.Property, 12: K.Value, 13: K.Enum,
    14: K.Keyword, 15: K.Snippet, 17: K.File, 19: K.Folder,
  }
  return completionKindMap[kind] ?? K.Text
}
function registerLspProviders() {
  const langs = ['typescript', 'javascript', 'typescriptreact', 'javascriptreact', 'vue']
  const locs = (list: { absPath: string; range: LspRange }[]) =>
    list.map((l) => ({ uri: monaco.Uri.file(l.absPath), range: toMonacoRange(l.range) }))
  for (const lang of langs) {
    monaco.languages.registerDefinitionProvider(lang, {
      async provideDefinition(model, position) {
        const rel = lspTarget(model)
        if (!rel) return null // LSP 不可用时返回空，Monaco 内置服务降级接管
        const r = await lspApi.definition(repoRoot.value, rel,
          { line: position.lineNumber - 1, character: position.column - 1 }).catch(() => null)
        return r?.locations.length ? locs(r.locations) : null
      },
    })
    monaco.languages.registerReferenceProvider(lang, {
      async provideReferences(model, position) {
        const rel = lspTarget(model)
        if (!rel) return null
        const r = await lspApi.references(repoRoot.value, rel,
          { line: position.lineNumber - 1, character: position.column - 1 }).catch(() => null)
        return r?.locations.length ? locs(r.locations) : null
      },
    })
    monaco.languages.registerHoverProvider(lang, {
      async provideHover(model, position) {
        const rel = lspTarget(model)
        if (!rel) return null
        const r = await lspApi.hover(repoRoot.value, rel,
          { line: position.lineNumber - 1, character: position.column - 1 }).catch(() => null)
        if (!r?.contents) return null
        return { contents: [{ value: r.contents }], range: r.range ? toMonacoRange(r.range) : undefined }
      },
    })
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: ['.', '<', ':', '@', '#', '/', '"', "'", ' ', '(', ',', '=', '-', '{'],
      async provideCompletionItems(model, position) {
        const rel = lspTarget(model)
        if (!rel) return { suggestions: [] }
        const r = await lspApi.completion(repoRoot.value, rel,
          { line: position.lineNumber - 1, character: position.column - 1 }).catch(() => null)
        if (!r) return { suggestions: [] }
        const word = model.getWordUntilPosition(position)
        const fallback = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn)
        return {
          suggestions: r.items.map((it) => ({
            label: it.label,
            kind: completionKind(it.kind),
            detail: it.detail,
            documentation: it.documentation ? { value: it.documentation } : undefined,
            insertText: it.insertText,
            insertTextRules: it.snippet ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
            range: it.range ? toMonacoRange(it.range) : fallback,
            // 原始项存下来，选中时 resolve 拉类型/文档详情
            _lspItem: it,
          } as monaco.languages.CompletionItem)),
        }
      },
      async resolveCompletionItem(item) {
        const raw = (item as any)._lspItem
        if (!raw || !repoRoot.value || (raw.detail && raw.documentation)) return item
        const r = await lspApi.completionResolve(repoRoot.value, raw).catch(() => null)
        if (r) {
          if (r.detail) item.detail = r.detail
          if (r.documentation) item.documentation = { value: r.documentation }
        }
        return item
      },
    })
    monaco.languages.registerSignatureHelpProvider(lang, {
      signatureHelpTriggerCharacters: ['(', ','],
      signatureHelpRetriggerCharacters: [',', ')'],
      async provideSignatureHelp(model, position) {
        const rel = lspTarget(model)
        if (!rel) return null
        const r = await lspApi.signature(repoRoot.value, rel,
          { line: position.lineNumber - 1, character: position.column - 1 }).catch(() => null)
        if (!r?.signatures.length) return null
        return {
          value: {
            signatures: r.signatures.map((sig) => ({
              label: sig.label,
              documentation: sig.documentation ? { value: sig.documentation } : undefined,
              parameters: sig.parameters.map((pr) => ({
                label: pr.label,
                documentation: pr.documentation ? { value: pr.documentation } : undefined,
              })),
            })),
            activeSignature: r.activeSignature,
            activeParameter: r.activeParameter,
          },
          dispose: () => {},
        }
      },
    })
    monaco.languages.registerInlayHintsProvider(lang, {
      async provideInlayHints(model) {
        const rel = lspTarget(model)
        if (!rel || !inlayHintsOn.value) return { hints: [], dispose: () => {} }
        const r = await lspApi.inlayHints(repoRoot.value, rel).catch(() => null)
        return {
          hints: (r?.hints ?? []).map((h) => ({
            position: { lineNumber: h.position.line + 1, column: h.position.character + 1 },
            label: h.label,
            kind: h.kind === 2 ? monaco.languages.InlayHintKind.Parameter : monaco.languages.InlayHintKind.Type,
            paddingLeft: h.paddingLeft, paddingRight: h.paddingRight,
          })),
          dispose: () => {},
        }
      },
    })
    monaco.languages.registerRenameProvider(lang, {
      resolveRenameLocation(model, position) {
        const word = model.getWordAtPosition(position)
        if (!word) return { range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column), text: '', rejectReason: '此处没有可重命名的符号' }
        return { range: new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn), text: word.word }
      },
      async provideRenameEdits(model, position, newName) {
        const rel = lspTarget(model)
        if (!rel) return { edits: [], rejectReason: 'LSP 未运行，无法跨文件重命名' }
        const preview = await lspApi.rename(repoRoot.value, rel,
          { line: position.lineNumber - 1, character: position.column - 1 }, newName)
        if (!preview.edits.length) return { edits: [], rejectReason: '语言服务器没有返回可应用的编辑' }
        const dirtyNote = tabs.value.some(isDirty) ? '\n注意：有未保存改动，受影响文件会以当前内容为准写盘。' : ''
        if (!(await askConfirm({ title: '重命名', message: `重命名为 ${newName}：将修改 ${preview.files.length} 个文件共 ${preview.edits.length} 处\n${preview.files.join('\n')}${dirtyNote}\n\n确认应用？`, confirmText: '应用' }))) {
          return { edits: [], rejectReason: '已取消重命名' }
        }
        const applied = await lspApi.renameApply(repoRoot.value, preview.edits)
        // 已落盘：刷新受影响的已打开标签（内容与 savedContent 一起更新）
        for (const tab of tabs.value) {
          if (!tab.relPath || !applied.changed.includes(tab.relPath)) continue
          const fresh = await gitApi.readFile(repoRoot.value, tab.relPath).catch(() => null)
          if (fresh) {
            tab.content = fresh.content; tab.savedContent = fresh.content
            syncModel(tab)
          }
        }
        refreshStatus()
        notice.value = `已重命名为 ${newName}（${applied.changed.length} 个文件）`
        return { edits: [] } // 编辑已由 sidecar 落盘，Monaco 不再二次应用
      },
    })
  }
  // Ctrl+点击/F12 跳到其他文件：Monaco 把目标 URI 交给 opener，我们开标签定位
  monaco.editor.registerEditorOpener({
    async openCodeEditor(_source, resource, selectionOrPosition) {
      const abs = resource.fsPath
      const line = selectionOrPosition
        ? ('startLineNumber' in selectionOrPosition ? selectionOrPosition.startLineNumber : selectionOrPosition.lineNumber)
        : 1
      const column = selectionOrPosition
        ? ('startColumn' in selectionOrPosition ? selectionOrPosition.startColumn : selectionOrPosition.column)
        : 1
      const rootNorm = repoRoot.value.replace(/\\/g, '/').replace(/\/$/, '')
      const absNorm = abs.replace(/\\/g, '/')
      if (rootNorm && absNorm.toLowerCase().startsWith(rootNorm.toLowerCase() + '/')) {
        await openAt(absNorm.slice(rootNorm.length + 1), line, column)
      } else {
        await openExternalAt(abs, line, column)
      }
      return true
    },
  })
}
onMounted(async () => {
  setupWindowControls()
  window.addEventListener('keydown', onKeydown, true)
  window.addEventListener('keydown', onMenuKeydown)
  document.addEventListener('click', onDocClick)
  if (repoInput.value) connectRepo() // 不等 Monaco，项目数据与编辑器并行加载
  await ensureMonaco()
  if (!monaco) return // 编辑器加载失败已在状态栏报错，界面其余部分照常可用
  registerLspProviders()
  editor = monaco.editor.create(editorEl.value!, {
    value: '// 点「打开项目」选择仓库；Ctrl+E 解锁编辑\n// 打开项目后 LSP 自动启动：Ctrl+点击/F12 跳定义、Shift+F12 查引用、F2 重命名\n',
    language: 'typescript', theme: theme.value === 'light' ? 'my-idea-light' : 'my-idea-dark',
    readOnly: mode.value === 'preview', automaticLayout: true,
    minimap: { enabled: false }, fontSize: 13.5, lineHeight: 21,
    fontFamily: "'JetBrains Mono', 'Cascadia Code', 'Cascadia Mono', Consolas, 'Courier New', monospace",
    padding: { top: 10, bottom: 10 },
    renderLineHighlight: 'all', smoothScrolling: true, cursorSmoothCaretAnimation: 'on',
    hover: { enabled: true, delay: 300 },
    quickSuggestions: { other: true, comments: false, strings: true },
    suggestOnTriggerCharacters: true,
    parameterHints: { enabled: true, cycle: true },
    inlayHints: { enabled: inlayHintsOn.value ? 'on' : 'off' },
    guides: { indentation: true, bracketPairs: true },
    scrollbar: {
      verticalScrollbarSize: 10, horizontalScrollbarSize: 10,
      verticalSliderSize: 10, horizontalSliderSize: 10,
      useShadows: false, alwaysConsumeMouseWheel: false,
    },
  })
  if (activeTab.value) editor.setModel(modelFor(activeTab.value)) // Monaco 加载期间已打开文件时补上
  editor.onDidChangeCursorPosition((e) => {
    cursor.value = { line: e.position.lineNumber, column: e.position.column }
  })
})
onBeforeUnmount(() => { window.removeEventListener('keydown', onKeydown, true); window.removeEventListener('keydown', onMenuKeydown); document.removeEventListener('click', onDocClick); watcher?.close(); editor?.dispose(); unlistenResize?.(); clearInterval(runPoll) })
watch(mode, (m) => editor?.updateOptions({ readOnly: m === 'preview' }))
watch(activeTab, (tab) => {
  if (!editor || !tab) return
  editor.setModel(modelFor(tab))
  // 编辑器是在欢迎页遮挡（display:none）时创建的，首次显示后强制 layout 一次防空白
  requestAnimationFrame(() => editor?.layout())
})
</script>

<template>
  <div class="ide">
<header class="topbar">
      <!-- 第一行：菜单栏（兼作标题栏拖拽区，窗口按钮在最右同行） -->
      <div class="menubar" data-tauri-drag-region>
        <span class="logo-mark" aria-hidden="true" data-tauri-drag-region>&lt;/&gt;</span>
        <span class="app-name" data-tauri-drag-region>my-idea</span>
        <span class="menu-wrap">
          <button class="menu-btn" :class="{ on: openMenu === 'file' }" aria-haspopup="menu"
            :aria-expanded="openMenu === 'file'" @click="toggleMenu('file')" @mouseenter="hoverMenu('file')">文件</button>
          <div v-if="openMenu === 'file'" class="menu-popover" role="menu">
            <template v-for="(item, i) in fileMenuItems" :key="i">
              <div v-if="item.separator" class="menu-sep" />
              <div v-else-if="item.section" class="menu-section">{{ item.section }}</div>
              <button v-else class="menu-item" role="menuitem" :disabled="item.disabled"
                :class="{ danger: item.danger }" :title="item.hint || item.label" @click="runMenuItem(item)">
                <span class="menu-label">{{ item.label }}</span>
                <span v-if="item.shortcut" class="menu-shortcut">{{ item.shortcut }}</span>
              </button>
            </template>
          </div>
        </span>
        <span class="menu-wrap">
          <button class="menu-btn" :class="{ on: openMenu === 'git' }" aria-haspopup="menu"
            :aria-expanded="openMenu === 'git'" @click="toggleMenu('git')" @mouseenter="hoverMenu('git')">Git</button>
          <div v-if="openMenu === 'git'" class="menu-popover" role="menu">
            <template v-for="(item, i) in gitMenuItems" :key="i">
              <div v-if="item.separator" class="menu-sep" />
              <div v-else-if="item.section" class="menu-section">{{ item.section }}</div>
              <button v-else class="menu-item" role="menuitem" :disabled="item.disabled"
                :class="{ danger: item.danger }" :title="item.hint || item.label" @click="runMenuItem(item)">
                <span class="menu-label">{{ item.label }}</span>
                <span v-if="item.shortcut" class="menu-shortcut">{{ item.shortcut }}</span>
              </button>
            </template>
          </div>
        </span>
        <span class="menubar-spacer" data-tauri-drag-region />
        <!-- 窗口控制与菜单栏同一行（自定义标题栏）；浏览器 dev 模式隐藏 -->
        <span v-if="isTauri" class="win-controls">
          <button class="win-btn" title="最小化" @click="winMinimize">
            <svg viewBox="0 0 12 12" width="12" height="12" stroke="currentColor" stroke-width="1.1"><path d="M1.5 6h9"/></svg>
          </button>
          <button class="win-btn" :title="isMaximized ? '还原' : '最大化'" @click="winToggleMaximize">
            <svg v-if="!isMaximized" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.1"><rect x="1.8" y="1.8" width="8.4" height="8.4"/></svg>
            <svg v-else viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.1"><rect x="1.5" y="3.5" width="7" height="7"/><path d="M3.5 3.5v-2h7v7h-2"/></svg>
          </button>
          <button class="win-btn win-close" title="关闭" @click="winClose">
            <svg viewBox="0 0 12 12" width="12" height="12" stroke="currentColor" stroke-width="1.1"><path d="M2 2l8 8M10 2l-8 8"/></svg>
          </button>
        </span>
      </div>
      <!-- 第二行：工具栏（项目 / 分支 / Git 图标组 / 导航 / 打开项目 / 运行配置） -->
      <div class="toolbar">
      <!-- 项目名下拉：当前项目 + 最近项目切换（借鉴 WebStorm 顶栏） -->
      <span class="project-select-wrap">
        <select class="project-select" :title="repoRoot || projectName" :value="''"
          @change="openRecent(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''">
          <option value="">{{ projectName }}</option>
          <option v-for="(r, i) in recents" :key="i" :value="i">{{ r.label }}{{ r.path ? '' : '（文件夹）' }}</option>
        </select>
        <svg class="select-caret" viewBox="0 0 10 10" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="m2 3.5 3 3 3-3"/></svg>
      </span>
      <!-- 当前分支胶囊：分支名 + ↑↓，点击切换分支 -->
      <button ref="branchBtnEl" class="branch" :disabled="!status"  :title="status ? `当前分支 ${status.branch}，点击切换分支` : '未打开项目'" @click="openBranches">
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="4.5" cy="3.5" r="1.8"/><circle cx="4.5" cy="12.5" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.3v5.4M11.5 7.8c0 2.6-3.4 2.4-5.2 3.4"/></svg>
        {{ status ? `${status.branch}${status.ahead ? ` ↑${status.ahead}` : ''}${status.behind ? ` ↓${status.behind}` : ''}` : '未打开项目' }}
        <svg viewBox="0 0 10 10" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="m2 3.5 3 3 3-3"/></svg>
      </button>
      <!-- Git 操作组：更新项目 / 提交 / 推送 / 回滚 -->
      <span class="top-group" role="group" aria-label="Git 操作">
        <button class="icon-btn" :disabled="!status || busy" title="更新项目（fetch + Merge/Rebase，Ctrl+T）" @click="updateProject">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.7 1.8v2.8h-2.8"/></svg>
        </button>
        <button class="icon-btn" :disabled="!status" title="提交（打开 Commit 面板，Ctrl+K）" @click="focusCommit">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8.5 3.2 3.2L13 5"/></svg>
        </button>
        <button class="icon-btn" :disabled="!status || busy" title="推送（Ctrl+Shift+K）" @click="pushOnly">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13.5v-9M4.8 7 8 3.8 11.2 7M3 14h10" transform="translate(0,-.5)"/></svg>
        </button>
        <button class="icon-btn danger-hover" :disabled="!status || busy" title="回滚（丢弃工作区改动）" @click="openRollback">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 3.5 3.8 6.2l2.7 2.7M3.8 6.2h5.7a3.6 3.6 0 0 1 0 7.2H7"/></svg>
        </button>
      </span>
      <!-- 后退 / 前进导航 -->
      <span class="top-group" role="group" aria-label="导航">
        <button class="icon-btn" :disabled="!canBack" title="后退（Ctrl+Alt+←）" @click="navGo(-1)">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3 5 8l5 5"/></svg>
        </button>
        <button class="icon-btn" :disabled="!canForward" title="前进（Ctrl+Alt+→）" @click="navGo(1)">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 3 5 5-5 5"/></svg>
        </button>
      </span>
      <span class="toolbar-spacer" />
      <button :class="repoRoot ? 'ghost-btn' : 'open-btn'" :disabled="busy" title="打开项目（桌面版原生选择器 / 浏览器版填路径）" @click="pickFolder">打开项目</button>
      <!-- 运行配置：下拉 + 编辑 + 运行/停止 + 状态 -->
      <span class="run-group" role="group" aria-label="运行配置">
        <span class="run-dot" :class="{ running: runState.running }" :title="runState.running ? `运行中：${runState.label}` : '未运行'" />
        <span class="project-select-wrap run-select-wrap">
          <select v-model="selectedRunId" class="run-select" :disabled="!runConfigs.length"
            :title="selectedRun ? `npm run ${selectedRun.script}${selectedRun.args ? ` -- ${selectedRun.args}` : ''}${selectedRun.cwd ? `（${selectedRun.cwd}）` : ''}` : '无运行配置（package.json 里没有 scripts）'">
            <option v-if="!runConfigs.length" value="">无运行配置</option>
            <option v-for="c in runConfigs" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
          <svg class="select-caret" viewBox="0 0 10 10" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="m2 3.5 3 3 3-3"/></svg>
        </span>
        <button class="icon-btn" :disabled="!repoRoot" title="编辑运行配置（名称 / script / 参数 / 工作目录）" @click="openRunEdit">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M12.4 3.6 11 5M5 11l-1.4 1.4"/></svg>
        </button>
        <button v-if="!runState.running" class="icon-btn run-btn" :disabled="!selectedRun" title="运行所选配置" @click="runConfig()">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor"><path d="M4.5 2.8v10.4c0 .8.9 1.3 1.6.9l8-5.2c.6-.4.6-1.4 0-1.8l-8-5.2c-.7-.4-1.6.1-1.6.9Z"/></svg>
        </button>
        <button v-else class="icon-btn stop-btn" :title="`停止 ${runState.label}`" @click="stopRun">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>
        </button>
      </span>
      <button class="ghost-btn theme-btn" :title="theme === 'dark' ? '切换浅色主题' : '切换深色主题'" @click="toggleTheme">
        <svg v-if="theme === 'dark'" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2 3.4 12.6"/></svg>
        <svg v-else viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 9.5A5.8 5.8 0 0 1 6.5 2.5a5.8 5.8 0 1 0 7 7Z"/></svg>
      </button>
      <span class="hint" title="Ctrl+E 模式 · Ctrl+点击/F12 跳定义 · Shift+F12 引用 · F2 重命名 · Ctrl+K 提交 · Ctrl+Shift+K 推送 · Ctrl+T 更新项目 · Ctrl+Alt+←/→ 后退/前进 · Ctrl+Shift+F 搜索 · Alt+9 Log">?</span>
      </div>
    </header>

    <div class="main">
      <!-- 左侧窄活动栏（借鉴 WebStorm）：项目/Git/搜索/问题/脚本 -->
      <nav class="activity-bar">
        <button class="activity-btn" :class="{ on: activity === 'project' && sidebarVisible }" title="项目" @click="onActivity('project')">
          <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M1.8 3.5A1.3 1.3 0 0 1 3.1 2.2h3l1.6 1.8h5.2a1.3 1.3 0 0 1 1.3 1.3v7.2a1.3 1.3 0 0 1-1.3 1.3H3.1a1.3 1.3 0 0 1-1.3-1.3Z"/></svg>
          <span>项目</span>
        </button>
        <button class="activity-btn" :class="{ on: activity === 'git' && sidebarVisible }" title="Git（提交 + Log）" @click="onActivity('git')">
          <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="4.5" cy="3.5" r="1.8"/><circle cx="4.5" cy="12.5" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.3v5.4M11.5 7.8c0 2.6-3.4 2.4-5.2 3.4"/></svg>
          <span>Git</span>
        </button>
        <button class="activity-btn" :class="{ on: activity === 'search' && bottomVisible }" title="全局搜索（Ctrl+Shift+F）" @click="onActivity('search')">
          <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="7" cy="7" r="4.6"/><path d="m10.6 10.6 3.4 3.4"/></svg>
          <span>搜索</span>
        </button>
        <button class="activity-btn" :class="{ on: activity === 'problems' && bottomVisible }" title="Problems 诊断" @click="onActivity('problems')">
          <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.3"/><path d="M8 4.8v3.7M8 11.2v.1"/></svg>
          <span>问题</span>
        </button>
        <button class="activity-btn" :class="{ on: activity === 'scripts' && bottomVisible }" title="Scripts（npm 脚本）" @click="onActivity('scripts')">
          <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.6"/><path d="m4.5 6 2.4 2-2.4 2M8.6 10.4h2.9"/></svg>
          <span>脚本</span>
        </button>
      </nav>
      <aside v-show="sidebarVisible" class="sidebar" :style="{ width: layout.sidebar + 'px' }">
        <div class="tree-card">
        <FileTree
          ref="fileTreeRef"
          :nodes="tree" :active-path="activePath"
          :root-name="rootName" :root-title="repoRoot || rootName"
          :autoscroll="autoscroll"
          @open="openNode" @refresh="refreshTree" @load-dir="loadDir"
          @toggle-autoscroll="autoscroll = !autoscroll"
        />
        </div>

        <div class="splitter splitter-h" title="拖拽调整 Commit 区高度，双击复位"
          @mousedown="startDrag('commit', $event)" @dblclick="resetLayout('commit')" />
        <div class="commit-wrap" :style="{ height: layout.commit + 'px' }">
        <div v-if="conflicts.length || (status && status.state !== 'none')" class="conflicts">
          <div class="panel-title warn-title">
            冲突（{{ status?.state }}）· {{ conflicts.length }} 个文件
          </div>
          <div v-for="c in conflicts" :key="c.path" class="conflict-row">
            <span class="path" :title="c.path">{{ c.path }}{{ c.binary ? '（二进制）' : '' }}</span>
            <button class="mini" @click="acceptSide(c.path, 'ours')">Yours</button>
            <button class="mini" @click="acceptSide(c.path, 'theirs')">Theirs</button>
            <button class="mini" @click="openMerge(c.path)">Merge…</button>
          </div>
          <button
            v-if="!conflicts.length && status?.state !== 'none'"
            class="primary complete" :disabled="busy" @click="completeMerge"
          >
            完成 {{ status?.state }}（提交合并结果）
          </button>
        </div>

        <CommitPanel
          :status="status" :checked="checked" :hunk-sel="hunkSel"
          :groups="groups" :assign="assign" :busy="busy"
          @toggle="(p, on) => (checked[p] = on)"
          @diff="openDiff"
          @commit="doCommit"
          @move="(p, g) => (assign[p] = g)"
          @new-group="(name) => { if (!groups.includes(name)) groups.push(name) }"
          @refresh="refreshStatus"
        />
        </div>
      </aside>
      <div v-show="sidebarVisible" class="splitter splitter-v" title="拖拽调整左栏宽度，双击复位"
        @mousedown="startDrag('sidebar', $event)" @dblclick="resetLayout('sidebar')" />

      <section class="editor-pane">
        <div v-if="tabs.length || centerView !== 'editor'" class="tabs">
          <div
            v-for="tab in tabs" :key="tab.path"
            class="tab" :class="{ on: tab.path === activePath && centerView === 'editor' }"
            :title="tabTitle(tab)"
            @click="selectTab(tab)"
          >
            <span class="tab-label">{{ tabLabel(tab) }}</span><span v-if="isDirty(tab)" class="dot" title="未保存">●</span>
            <span class="close" @click.stop="closeTab(tab)">×</span>
          </div>
          <div v-if="centerView === 'diff' && currentDiff" class="tab on">Diff: {{ currentDiff.path }}</div>
          <div v-if="centerView === 'merge' && mergeDetail" class="tab on">Merge: {{ mergeDetail.path }}</div>
        </div>
        <DiffView
          v-if="centerView === 'diff' && currentDiff"
          :diff="currentDiff" :selected="hunkSel[currentDiff.path] ?? null"
          @select="onHunkSelect" @close="centerView = 'editor'"
        />
        <MergeWindow
          v-else-if="centerView === 'merge' && mergeDetail"
          :detail="mergeDetail"
          @resolve="resolveMerge"
          @accept="(side) => acceptSide(mergeDetail!.path, side)"
          @close="centerView = 'editor'"
        />
        <div v-if="centerView === 'editor' && !tabs.length" class="welcome">
          <div class="welcome-card">
            <div class="welcome-logo">&lt;/&gt;</div>
            <h1>my-idea</h1>
            <p class="welcome-sub">AI 写代码，你验收：看 diff、勾选、提交、合并</p>
            <template v-if="!repoRoot">
              <button class="open-btn welcome-open" :disabled="busy" @click="pickFolder">打开项目</button>
              <template v-if="recents.some((r) => r.path)">
                <div class="welcome-recents-title">最近项目</div>
                <div class="welcome-recents">
                  <div v-for="(r, i) in recents" :key="i" class="welcome-recent">
                    <button class="welcome-recent-main" :disabled="!r.path" :title="r.path || '没有保存路径'"
                      @click="openRecent(String(i))">
                      <span class="folder-recent-name">{{ r.label }}</span>
                      <span class="folder-recent-path">{{ r.path || '没有保存路径' }}</span>
                    </button>
                    <button class="welcome-recent-remove" title="从最近项目移除" @click="removeRecent(i)">×</button>
                  </div>
                </div>
              </template>
            </template>
            <p v-else class="welcome-tip">从左侧文件树点开一个文件开始</p>
            <div class="welcome-keys">
              <div><kbd>Ctrl+E</kbd><span>只预览 / 可编辑切换</span></div>
              <div><kbd>Ctrl+点击</kbd><span>跳定义（跨文件 / .vue）</span></div>
              <div><kbd>Ctrl+K</kbd><span>提交窗</span></div>
              <div><kbd>Alt+9</kbd><span>Git Log 图谱</span></div>
              <div><kbd>Ctrl+Shift+F</kbd><span>全局搜索</span></div>
            </div>
          </div>
        </div>
        <div v-show="centerView === 'editor' && tabs.length" ref="editorEl" class="editor" />
        <div v-show="bottomVisible" class="splitter splitter-h" title="拖拽调整底部面板高度，双击复位"
          @mousedown="startDrag('bottom', $event)" @dblclick="resetLayout('bottom')" />
        <div v-show="bottomVisible" class="bottom" :style="{ height: layout.bottom + 'px' }">
          <div class="bottom-tabs">
            <button v-for="t in ([['log','Git Log'],['search','搜索'],['problems','Problems'],['scripts','Scripts'],['preview','应用预览']] as const)"
              :key="t[0]" class="btab" :class="{ on: bottomTab === t[0] }" @click="bottomTab = t[0]">{{ t[1] }}</button>
          </div>
          <LogPanel v-if="bottomTab === 'log'" :repo="repoRoot" :refresh-key="logRefreshKey"
            @diff="(d) => { currentDiff = d; centerView = 'diff' }"
            @status="onPanelStatus" @notice="(m) => (notice = m)" />
          <SearchPanel v-else-if="bottomTab === 'search'" ref="searchPanel" :repo="repoRoot"
            @open="openAt" @status="onPanelStatus" @notice="(m) => (notice = m)" />
          <ToolsPanel v-else :repo="repoRoot" :tab="bottomTab" :run-state="runState"
            @open="openAt" @notice="(m) => (notice = m)" @run="runByScriptName" @stop="stopRun" />
        </div>
      </section>
    </div>

    <BranchPopup
      v-if="showBranches"
      :local="branchLocal" :remote="branchRemote" :current="status?.branch ?? ''"
      :anchor="branchAnchor"
      @checkout="(b) => doCheckout(b)" @checkout-smart="(b) => doCheckout(b, true)"
      @merge="doMerge" @new-branch="doNewBranch"
      @close="showBranches = false"
    />



    <!-- 打开项目（浏览器版）：居中主题弹窗填路径 + 最近项目，Enter 确认 Esc 取消 -->
    <div v-if="showFolderDialog" class="modal-mask confirm-mask" @click.self="showFolderDialog = false"
      @keydown.esc="showFolderDialog = false">
      <div class="modal confirm-modal folder-modal">
        <div class="modal-head">打开项目</div>
        <div class="run-edit-form">
          <label>仓库绝对路径
            <input ref="folderInputEl" v-model="folderPathInput" class="run-field" spellcheck="false"
              placeholder="如 D:\work\my-vue-app" @keydown.enter="confirmFolderDialog()" @keydown.esc="showFolderDialog = false" />
          </label>
          <p class="dim folder-tip">按路径连接本地服务，git / LSP 全通；不会弹浏览器文件权限窗。</p>
          <template v-if="recents.some((r) => r.path)">
            <span class="dim">最近项目</span>
            <div class="folder-recents">
              <button v-for="(r, i) in recents.filter((x) => x.path)" :key="i" class="folder-recent"
                :title="r.path" @click="confirmFolderDialog(r.path)">
                <span class="folder-recent-name">{{ r.label }}</span>
                <span class="folder-recent-path">{{ r.path }}</span>
              </button>
            </div>
          </template>
        </div>
        <div class="confirm-foot">
          <button class="ghost-btn confirm-btn" @click="showFolderDialog = false">取消</button>
          <button class="primary confirm-btn" :disabled="!folderPathInput.trim()" @click="confirmFolderDialog()">连接</button>
        </div>
      </div>
    </div>

    <!-- 回滚确认：居中危险弹窗，列出将丢弃的文件，未跟踪单独勾选 -->
    <div v-if="showRollback" class="modal-mask confirm-mask" @click.self="showRollback = false">
      <div class="modal confirm-modal rollback-modal">
        <div class="modal-head">回滚（丢弃工作区改动）</div>
        <div class="confirm-message">将丢弃 {{ rollbackTracked.length }} 个已跟踪文件的改动，恢复到 HEAD 版本，此操作不可撤销。
<template v-if="rollbackTracked.length">{{ rollbackTracked.slice(0, 12).map((c) => c.path).join('\n') }}{{ rollbackTracked.length > 12 ? `\n…等 ${rollbackTracked.length} 个文件` : '' }}</template></div>
        <label v-if="rollbackUntrackedList.length" class="rollback-untracked">
          <input v-model="rollbackUntracked" type="checkbox" />
          同时删除 {{ rollbackUntrackedList.length }} 个未跟踪文件（{{ rollbackUntrackedList.slice(0, 5).map((c) => c.path).join('、') }}{{ rollbackUntrackedList.length > 5 ? '…' : '' }}）
        </label>
        <div class="confirm-foot">
          <button class="ghost-btn confirm-btn" @click="showRollback = false">取消</button>
          <button class="danger-btn confirm-btn" :disabled="busy || (!rollbackTracked.length && !rollbackUntracked)" @click="doRollback">回滚</button>
        </div>
      </div>
    </div>

    <!-- 运行配置编辑：名称 / script / 追加参数 / 工作目录 -->
    <div v-if="showRunEdit" class="modal-mask confirm-mask" @click.self="showRunEdit = false">
      <div class="modal confirm-modal run-edit-modal">
        <div class="modal-head">运行配置</div>
        <div class="run-edit-form">
          <label>名称<input v-model="runDraft.name" class="run-field" placeholder="如 dev（本地）" spellcheck="false" /></label>
          <label>工作目录（仓库相对，空 = 根目录）
            <input v-model="runDraft.cwd" class="run-field" placeholder="如 apps/docs" spellcheck="false" @change="onDraftCwd" />
          </label>
          <label>Script（该目录 package.json）
            <select v-model="runDraft.script" class="run-field">
              <option v-if="!Object.keys(draftScripts).length" value="">该目录没有 scripts</option>
              <option v-for="(cmd, name) in draftScripts" :key="name" :value="name">{{ name }} — {{ cmd }}</option>
            </select>
          </label>
          <label>追加参数（npm run 后加 --）
            <input v-model="runDraft.args" class="run-field" placeholder="如 --port 5173 --host" spellcheck="false" />
          </label>
        </div>
        <div class="confirm-foot run-edit-foot">
          <button class="ghost-btn confirm-btn" @click="newRunDraft">新增配置</button>
          <button v-if="runDraft.id" class="ghost-btn confirm-btn danger-text" @click="deleteRunDraft">删除</button>
          <span class="spacer" />
          <button class="ghost-btn confirm-btn" @click="showRunEdit = false">取消</button>
          <button class="primary confirm-btn" @click="saveRunDraft">保存</button>
        </div>
      </div>
    </div>

    <footer class="statusbar">
      <button class="mode" :class="mode" title="点击切换模式（Ctrl+E）" @click="toggleMode">
        {{ mode === 'preview' ? '只预览' : '可编辑' }}
      </button>
      <!-- 当前文件面包屑：项目 > 目录 > 文件，点击定位到文件树 -->
      <span v-if="breadcrumb.length" class="breadcrumb">
        <template v-for="(seg, i) in breadcrumb" :key="i">
          <span v-if="i" class="crumb-sep">›</span>
          <button class="crumb" :class="{ last: i === breadcrumb.length - 1 }" :title="seg.path || rootName" @click="onBreadcrumb(seg.path)">{{ seg.label }}</button>
        </template>
      </span>
      <span v-else>{{ status ? `${status.branch} · ${status.changes.length} 个改动` : '未打开项目' }}</span>
      <span
        class="lsp" :class="lspState"
        :title="lspState === 'on' ? 'LSP 运行中：Ctrl+点击/F12 跳定义 · Shift+F12 引用 · F2 重命名（TS + Vue 语言服务器）'
          : lspState === 'error' ? `LSP 失败，已回退 Monaco 内置服务：${lspError}` : 'LSP 未启动（打开项目后自动启动）'"
      >LSP {{ lspState === 'on' ? '●' : lspState === 'starting' ? '…' : '○' }}</span>
      <span v-if="activeTab && isDirty(activeTab)" class="dirty">未保存</span>
      <span class="notice">{{ notice }}</span>
      <!-- 右侧信息区：行列 / 编码 / 缩进 / 分支（借鉴 WebStorm 状态栏） -->
      <span v-if="activeTab" class="status-right">
        <span title="光标位置">{{ cursor.line }}:{{ cursor.column }}</span>
        <span>LF</span>
        <span>UTF-8</span>
        <span>{{ indentLabel }}</span>
        <span v-if="status" class="status-branch" title="当前分支">⎇ {{ status.branch }}</span>
      </span>
    </footer>
    <ConfirmDialog />
  </div>
</template>
