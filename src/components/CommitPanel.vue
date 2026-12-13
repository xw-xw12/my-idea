<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Change, GitStatus } from '../platform/git'
import { askConfirm, askPrompt } from '../platform/confirm'

const props = defineProps<{
  status: GitStatus | null
  checked: Record<string, boolean>
  hunkSel: Record<string, number[] | null>
  groups: string[]
  assign: Record<string, string>
  busy: boolean
}>()
const emit = defineEmits<{
  toggle: [path: string, on: boolean]
  diff: [change: Change]
  commit: [message: string, amend: boolean, push: boolean]
  move: [path: string, group: string]
  newGroup: [name: string]
  refresh: []
}>()
const message = ref('')
const amend = ref(false)
const changes = computed(() => props.status?.changes.filter((c) => !c.conflict) ?? [])
const checkedCount = computed(() => changes.value.filter((c) => props.checked[c.path]).length)
const color = (s: string) => (s === 'A' || s === '?' ? 'add' : s === 'D' ? 'del' : 'mod')

// ---- 改动文件目录层级树（Johnson 反馈：changelist 没有文件层级）----
interface DirNode {
  kind: 'dir'; name: string; path: string
  dirs: Map<string, DirNode>; files: Change[]
}
interface Row {
  kind: 'dir' | 'file'; depth: number; key: string
  label: string; dirPath?: string; change?: Change; fileCount: number
}
function buildTree(items: Change[]): DirNode {
  const root: DirNode = { kind: 'dir', name: '', path: '', dirs: new Map(), files: [] }
  for (const c of items) {
    const parts = c.path.split('/')
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts.slice(0, i + 1).join('/')
      if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { kind: 'dir', name: parts[i], path: p, dirs: new Map(), files: [] })
      node = node.dirs.get(parts[i])!
    }
    node.files.push(c)
  }
  return root
}
function dirFiles(node: DirNode): Change[] {
  return [...node.files, ...[...node.dirs.values()].flatMap(dirFiles)]
}
const collapsedDirs = ref(new Set<string>())
function toggleDir(path: string) {
  const next = new Set(collapsedDirs.value)
  next.has(path) ? next.delete(path) : next.add(path)
  collapsedDirs.value = next
}
// 展平为行：单子目录链压缩成 a/b/c 一行，避免层级过深
function flatten(node: DirNode, depth: number, out: Row[]) {
  const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))
  for (const dir of dirs) {
    let label = dir.name
    let cur = dir
    while (!cur.files.length && cur.dirs.size === 1) {
      cur = [...cur.dirs.values()][0]
      label += '/' + cur.name
    }
    const files = dirFiles(cur)
    out.push({ kind: 'dir', depth, key: 'd:' + cur.path, label, dirPath: cur.path, fileCount: files.length })
    if (!collapsedDirs.value.has(cur.path)) flatten(cur, depth + 1, out)
  }
  for (const c of [...node.files].sort((a, b) => a.path.localeCompare(b.path))) {
    out.push({ kind: 'file', depth, key: 'f:' + c.path, label: c.path.split('/').at(-1) ?? c.path, change: c, fileCount: 1 })
  }
}
const grouped = computed(() =>
  props.groups.map((g) => {
    const items = changes.value.filter((c) => (props.assign[c.path] ?? '默认') === g)
    const rows: Row[] = []
    flatten(buildTree(items), 0, rows)
    return { name: g, items, rows }
  }).filter((g) => g.items.length || g.name === '默认'),
)
// 目录/组勾选态：全选 / 半选 / 未选
function checkState(items: Change[]): { checked: boolean; indeterminate: boolean } {
  const n = items.filter((c) => props.checked[c.path]).length
  return { checked: n > 0 && n === items.length, indeterminate: n > 0 && n < items.length }
}
function rowFiles(group: { items: Change[] }, row: Row): Change[] {
  if (row.kind === 'file') return row.change ? [row.change] : []
  const prefix = (row.dirPath ?? '') + '/'
  return group.items.filter((c) => c.path.startsWith(prefix))
}
function toggleMany(items: Change[], on: boolean) {
  for (const c of items) emit('toggle', c.path, on)
}
async function addGroup() {
  const name = await askPrompt('新 changelist', 'changelist 名称')
  if (name?.trim()) emit('newGroup', name.trim())
}
function doCommit(push: boolean) {
  if (!message.value.trim()) { askConfirm({ title: '提交', message: '先写提交信息', confirmText: '知道了', cancelText: '关闭' }); return }
  emit('commit', message.value, amend.value, push)
}
</script>

<template>
  <div class="commit">
    <div class="panel-title">
      COMMIT · CHANGELIST
      <button class="mini" title="刷新" @click="emit('refresh')">↻</button>
      <button class="mini" title="新建 changelist" @click="addGroup">＋组</button>
    </div>
    <p v-if="!status" class="empty">打开项目后，这里显示 git 改动。</p>
    <template v-else>
      <div v-for="g in grouped" :key="g.name">
        <div class="group-name">
          <input
            v-if="g.items.length" type="checkbox"
            :checked="checkState(g.items).checked" :indeterminate="checkState(g.items).indeterminate"
            title="全选/取消本组"
            @change="toggleMany(g.items, ($event.target as HTMLInputElement).checked)"
          />
          <span>{{ g.name }}（{{ g.items.length }}）</span>
        </div>
        <template v-for="row in g.rows" :key="row.key">
          <div
            v-if="row.kind === 'dir'" class="change change-dir"
            :style="{ paddingLeft: `${12 + row.depth * 16}px` }"
          >
            <input
              type="checkbox"
              :checked="checkState(rowFiles(g, row)).checked"
              :indeterminate="checkState(rowFiles(g, row)).indeterminate"
              title="全选/取消该目录"
              @change="toggleMany(rowFiles(g, row), ($event.target as HTMLInputElement).checked)"
            />
            <span class="arrow" @click="toggleDir(row.dirPath!)">{{ collapsedDirs.has(row.dirPath!) ? '▸' : '▾' }}</span>
            <span class="folder-icon" :class="{ open: !collapsedDirs.has(row.dirPath!) }" @click="toggleDir(row.dirPath!)" />
            <span class="path dir-label" :title="row.dirPath" @click="toggleDir(row.dirPath!)">
              {{ row.label }}<span class="dir-count">{{ row.fileCount }}</span>
            </span>
          </div>
          <div
            v-else class="change"
            :style="{ paddingLeft: `${12 + row.depth * 16 + 14}px` }"
          >
            <input
              type="checkbox" :checked="!!checked[row.change!.path]"
              @change="emit('toggle', row.change!.path, ($event.target as HTMLInputElement).checked)"
            />
            <span :class="color(row.change!.status)">{{ row.change!.status }}</span>
            <span
              class="path" :title="row.change!.origPath ? `${row.change!.origPath} → ${row.change!.path}` : row.change!.path"
              @click="emit('diff', row.change!)"
            >
              {{ row.label }}<span v-if="hunkSel[row.change!.path]" class="partial">部分</span>
            </span>
            <select
              v-if="groups.length > 1" class="move" title="移到 changelist"
              :value="assign[row.change!.path] ?? '默认'"
              @change="emit('move', row.change!.path, ($event.target as HTMLSelectElement).value)"
            >
              <option v-for="name in groups" :key="name" :value="name">{{ name }}</option>
            </select>
          </div>
        </template>
        <p v-if="!g.items.length" class="empty">无改动</p>
      </div>
      <textarea v-model="message" rows="2" placeholder="提交信息（Ctrl+K 聚焦到这里）" />
      <label class="amend"><input v-model="amend" type="checkbox" /> Amend 上一次提交</label>
      <div class="btns">
        <button class="primary" :disabled="busy || (!checkedCount && !amend)" @click="doCommit(false)">
          Commit{{ checkedCount ? ` (${checkedCount})` : '' }}
        </button>
        <button :disabled="busy || (!checkedCount && !amend)" @click="doCommit(true)">Commit and Push…</button>
      </div>
    </template>
  </div>
</template>
