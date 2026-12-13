<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { FileNode } from '../types'

const props = defineProps<{
  nodes: FileNode[]
  activePath: string
  /** 项目根目录名；为空表示还没打开/连接项目 */
  rootName: string
  /** 根目录完整路径（tooltip 用），浏览器打开文件夹时只有名字 */
  rootTitle?: string
  /** 始终选择打开的文件（Autoscroll from Source）开关态，状态存 App/localStorage */
  autoscroll: boolean
}>()
const emit = defineEmits<{ open: [node: FileNode]; refresh: []; toggleAutoscroll: []; loadDir: [node: FileNode] }>()

// 折叠状态集中在本组件（旧版递归子组件各管一份，全部展开/收起无从下手）
const collapsed = ref(new Set<string>())
const rootCollapsed = ref(false)
const hint = ref('')
const scrollEl = ref<HTMLElement>()
let hintTimer: ReturnType<typeof setTimeout> | undefined
function showHint(msg: string) {
  hint.value = msg
  clearTimeout(hintTimer)
  hintTimer = setTimeout(() => (hint.value = ''), 3500)
}
// 换项目时重置折叠；同一项目刷新（文件监听）保留展开状态
watch(() => props.rootTitle || props.rootName, () => {
  collapsed.value = new Set()
  rootCollapsed.value = false
})

const allDirs = computed(() => {
  const out: string[] = []
  const walk = (ns: FileNode[]) => {
    for (const n of ns) if (n.kind === 'directory') { out.push(n.path); walk(n.children ?? []) }
  }
  walk(props.nodes)
  return out
})

interface Row { node: FileNode; depth: number }
const rows = computed<Row[]>(() => {
  if (rootCollapsed.value) return []
  const out: Row[] = []
  const walk = (ns: FileNode[], depth: number) => {
    for (const n of ns) {
      out.push({ node: n, depth })
      if (n.kind === 'directory' && !collapsed.value.has(n.path)) walk(n.children ?? [], depth + 1)
    }
  }
  walk(props.nodes, 1) // depth 0 留给根节点，子项在其下缩进
  return out
})

function toggle(node: FileNode) {
  if (node.kind === 'file') return emit('open', node)
  if (node.truncated) emit('loadDir', node) // 懒加载子目录，App 拉回来嫁接后自动展开
  const next = new Set(collapsed.value)
  next.has(node.path) ? next.delete(node.path) : next.add(node.path)
  collapsed.value = next
}

// 全部展开：大仓库防卡死——按 BFS 顺序最多展开 EXPAND_LIMIT 个目录，其余保持收起并提示
const EXPAND_LIMIT = 1200
function expandAll() {
  rootCollapsed.value = false
  const dirs = allDirs.value
  if (dirs.length <= EXPAND_LIMIT) {
    collapsed.value = new Set()
    showHint(`已展开全部 ${dirs.length} 个目录`)
    return
  }
  // BFS 收集：浅层目录优先展开，深层先收着，视觉上整树是打开的
  const queue = [...props.nodes.filter((n) => n.kind === 'directory')]
  const opened = new Set<string>()
  while (queue.length && opened.size < EXPAND_LIMIT) {
    const n = queue.shift()!
    opened.add(n.path)
    queue.push(...(n.children ?? []).filter((c) => c.kind === 'directory'))
  }
  collapsed.value = new Set(dirs.filter((d) => !opened.has(d)))
  showHint(`目录较多（${dirs.length} 个），已展开前 ${EXPAND_LIMIT} 个，其余点开即可`)
}
function collapseAll() {
  rootCollapsed.value = false // 只收子目录，根节点下仍能看到顶层项；整树收起是点根节点
  collapsed.value = new Set(allDirs.value)
  showHint('已收起全部目录')
}
/** 展开祖先目录、滚动到目标行；flash=true 时闪烁高亮（手动定位），自动定位不闪 */
async function locate(path: string, flash = false) {
  if (!path) return
  rootCollapsed.value = false
  const dirSet = new Set(allDirs.value)
  const parts = path.split('/')
  const next = new Set(collapsed.value)
  for (let i = 1; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join('/')
    if (dirSet.has(prefix)) next.delete(prefix)
  }
  collapsed.value = next
  await nextTick()
  const el = scrollEl.value?.querySelector(`[data-path="${CSS.escape(path)}"]`)
  if (el) {
    el.scrollIntoView({ block: 'center' })
    if (flash) {
      el.classList.add('flash')
      setTimeout(() => el.classList.remove('flash'), 900)
    }
  } else if (flash) showHint('当前文件不在项目树里')
}
async function locateActive() {
  if (!props.activePath) { showHint('还没有打开的文件'); return }
  await locate(props.activePath, true)
}
defineExpose({ locate })

// 文件类型小标签：扩展名缩写 + 品牌色，不引图标库
const BADGES: Record<string, [string, string]> = {
  vue: ['V', '#42b883'], ts: ['TS', '#3178c6'], tsx: ['TS', '#3178c6'], mts: ['TS', '#3178c6'],
  js: ['JS', '#e8c832'], jsx: ['JS', '#e8c832'], mjs: ['JS', '#e8c832'], cjs: ['JS', '#e8c832'],
  json: ['{}', '#cbcb41'], html: ['<>', '#e34c26'], css: ['#', '#42a5f5'], scss: ['#', '#cd6799'],
  less: ['#', '#6a9fd8'], md: ['M↓', '#8b9bb4'], png: ['▦', '#a074c4'], jpg: ['▦', '#a074c4'],
  jpeg: ['▦', '#a074c4'], gif: ['▦', '#a074c4'], svg: ['▦', '#ffb13b'], ico: ['▦', '#a074c4'],
  yml: ['Y', '#cb171e'], yaml: ['Y', '#cb171e'], toml: ['T', '#c97b4a'], lock: ['🔒', '#8b8e94'],
  gitignore: ['G', '#f05033'], env: ['⚙', '#e8c832'], sh: ['$', '#89e051'], ps1: ['PS', '#5391fe'],
  rs: ['RS', '#dea584'], py: ['PY', '#6a9fd8'],
}
function badge(name: string): [string, string] {
  if (name === '.gitignore') return BADGES.gitignore
  if (name.startsWith('.env')) return BADGES.env
  if (name.endsWith('-lock.yaml') || name.endsWith('-lock.json') || name === 'pnpm-lock.yaml') return ['🔒', '#8b8e94']
  const ext = name.split('.').at(-1)?.toLowerCase() ?? ''
  return BADGES[ext] ?? ['·', '#6e7681']
}
</script>

<template>
  <div class="tree-head">
    <span class="tree-title">项目</span>
    <span v-if="hint" class="tree-hint">{{ hint }}</span>
    <span class="tree-tools">
      <button class="tool-btn" title="全部展开" :disabled="!rootName" @click="expandAll">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5.5 8 10l5-4.5M3 2.5 8 7l5-4.5" transform="translate(0 1.5)"/></svg>
      </button>
      <button class="tool-btn" title="全部收起" :disabled="!rootName" @click="collapseAll">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 8 6l5 4.5M3 13.5 8 9l5 4.5" transform="translate(0 -1.5)"/></svg>
      </button>
      <button class="tool-btn" title="定位当前文件" :disabled="!rootName" @click="locateActive">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3"/></svg>
      </button>
      <button
        class="tool-btn" :class="{ on: autoscroll }"
        :title="autoscroll ? '始终选择打开的文件：开（打开/切换文件自动在树中定位）' : '始终选择打开的文件：关'"
        :aria-pressed="autoscroll"
        @click="emit('toggleAutoscroll')"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 9.5a3.2 3.2 0 0 0 4.5 0l2-2a3.2 3.2 0 1 0-4.5-4.5l-1 1M9.5 6.5a3.2 3.2 0 0 0-4.5 0l-2 2a3.2 3.2 0 1 0 4.5 4.5l1-1"/></svg>
      </button>
      <button class="tool-btn" title="刷新文件树" :disabled="!rootName" @click="emit('refresh')">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.7 1.8v3h-3"/></svg>
      </button>
    </span>
  </div>
  <div ref="scrollEl" class="tree">
    <template v-if="rootName">
      <!-- 最外层根节点常驻树顶：打开/连接的项目目录本身，收起它即整树收起 -->
      <div
        class="tree-row dir root-row"
        :title="rootTitle || rootName"
        @click="rootCollapsed = !rootCollapsed"
      >
        <span class="arrow">{{ rootCollapsed ? '▸' : '▾' }}</span>
        <span class="folder-icon root-folder" :class="{ open: !rootCollapsed }" />
        <span class="tree-name root-name">{{ rootName }}</span>
      </div>
      <div
        v-for="{ node, depth } in rows" :key="node.path"
        class="tree-row"
        :class="{ active: node.path === activePath, dir: node.kind === 'directory' }"
        :style="{ paddingLeft: `${10 + depth * 16}px` }"
        :title="node.path"
        :data-path="node.path"
        @click="toggle(node)"
      >
        <span class="guides" aria-hidden="true">
          <i v-for="i in depth" :key="i" :style="{ left: `${18 + (i - 1) * 16}px` }" />
        </span>
        <span class="arrow">{{ node.kind === 'directory' ? (collapsed.has(node.path) ? '▸' : '▾') : '' }}</span>
        <span v-if="node.kind === 'directory'" class="folder-icon" :class="{ open: !collapsed.has(node.path) }" />
        <span v-else class="file-badge" :style="{ color: badge(node.name)[1] }">{{ badge(node.name)[0] }}</span>
        <span class="tree-name">{{ node.name }}</span>
      </div>
      <p v-if="!nodes.length && !rootCollapsed" class="empty">这个目录是空的（或只剩被忽略的 node_modules / .git / dist）</p>
    </template>
    <div v-else class="tree-empty">
      <div class="tree-empty-icon">&lt;/&gt;</div>
      <p>还没打开项目</p>
      <p class="dim">点「打开项目」选择仓库</p>
    </div>
  </div>
</template>
