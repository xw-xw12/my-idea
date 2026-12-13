<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ideApi, type CommitFile, type FileDiff, type GitStatus, type LogCommit } from '../platform/git'
import { askConfirm, askPrompt } from '../platform/confirm'

const props = defineProps<{ repo: string; refreshKey: number }>()
const emit = defineEmits<{
  diff: [d: FileDiff]
  status: [st: GitStatus, msg: string]
  notice: [msg: string]
}>()

const commits = ref<LogCommit[]>([])
const selected = ref<LogCommit | null>(null)
const files = ref<CommitFile[]>([])
const fBranch = ref(''); const fAuthor = ref(''); const fPath = ref(''); const fKeyword = ref('')
const busy = ref(false)
const COLORS = ['#c77dbb', '#56a8f5', '#6aab73', '#e2c08d', '#f75464', '#4ec9b0']

// 车道分配：每条车道记住它在等哪个 commit；merge 的第二父开新车道
interface Row { c: LogCommit; lane: number; lanes: (string | null)[]; parentLanes: number[] }
const rows = computed<Row[]>(() => {
  const lanes: (string | null)[] = []
  return commits.value.map((c) => {
    let lane = lanes.indexOf(c.hash)
    if (lane < 0) { lane = lanes.indexOf(null); if (lane < 0) { lanes.push(c.hash); lane = lanes.length - 1 } else lanes[lane] = c.hash }
    const parentLanes: number[] = []
    c.parents.forEach((p, i) => {
      if (i === 0) { lanes[lane] = p; parentLanes.push(lane) }
      else {
        let pl = lanes.indexOf(p)
        if (pl < 0) { pl = lanes.indexOf(null); if (pl < 0) { lanes.push(p); pl = lanes.length - 1 } else lanes[pl] = p }
        parentLanes.push(pl)
      }
    })
    if (!c.parents.length) lanes[lane] = null
    // 合并掉指向同一 commit 的重复车道
    for (let i = 0; i < lanes.length; i++) {
      if (i !== lane && lanes[i] && lanes[i] === lanes[lane]) lanes[i] = null
    }
    return { c, lane, lanes: [...lanes], parentLanes }
  })
})
const graphWidth = computed(() => Math.max(1, ...rows.value.map((r) => r.lanes.length)) * 14 + 8)
const X = (lane: number) => 10 + lane * 14

async function load() {
  if (!props.repo) return
  busy.value = true
  try {
    const r = await ideApi.log(props.repo, {
      branch: fBranch.value || undefined, author: fAuthor.value || undefined,
      path: fPath.value || undefined, keyword: fKeyword.value || undefined, limit: 200,
    })
    commits.value = r.commits
    if (selected.value && !r.commits.some((c) => c.hash === selected.value!.hash)) {
      selected.value = null; files.value = []
    }
  } catch (e: any) { emit('notice', e.message) } finally { busy.value = false }
}
async function pick(c: LogCommit) {
  selected.value = c
  try { files.value = (await ideApi.commitFiles(props.repo, c.hash)).files }
  catch (e: any) { emit('notice', e.message) }
}
async function openFileDiff(f: CommitFile) {
  if (!selected.value) return
  try { emit('diff', await ideApi.commitDiff(props.repo, selected.value.hash, f.path)) }
  catch (e: any) { emit('notice', e.message) }
}
async function act(kind: string) {
  const c = selected.value
  if (!c) return
  busy.value = true
  try {
    if (kind === 'cherry') {
      const r = await ideApi.cherryPick(props.repo, c.hash)
      emit('status', r.status, r.conflict ? 'cherry-pick 有冲突，在冲突列表处理' : `已 cherry-pick ${c.hash.slice(0, 7)}`)
    } else if (kind === 'revert') {
      const r = await ideApi.revert(props.repo, c.hash)
      emit('status', r.status, r.conflict ? 'revert 有冲突，在冲突列表处理' : `已 revert ${c.hash.slice(0, 7)}`)
    } else if (kind === 'branch') {
      const name = await askPrompt('从此 commit 新建分支', '分支名'); if (!name) return
      const r = await ideApi.branchFrom(props.repo, name.trim(), c.hash, true)
      emit('status', r.status, `已从 ${c.hash.slice(0, 7)} 新建并切到 ${name}`)
    } else if (kind === 'tag') {
      const name = await askPrompt('打标签', '标签名'); if (!name) return
      await ideApi.tag(props.repo, name.trim(), c.hash)
      emit('notice', `已打标签 ${name} → ${c.hash.slice(0, 7)}`); load()
    } else if (kind.startsWith('reset')) {
      const mode = kind.slice(5)
      if (mode === 'hard' && !(await askConfirm({ title: 'Reset Hard', message: `reset --hard 到 ${c.hash.slice(0, 7)} 会丢弃工作区全部改动，确定？`, confirmText: 'Reset Hard', danger: true }))) return
      if (mode !== 'hard' && !(await askConfirm(`reset --${mode} 到 ${c.hash.slice(0, 7)}？`))) return
      const r = await ideApi.reset(props.repo, c.hash, mode, mode === 'hard')
      emit('status', r.status, `已 reset --${mode} 到 ${c.hash.slice(0, 7)}`)
    }
    load()
  } catch (e: any) { emit('notice', e.message) } finally { busy.value = false }
}
watch(() => [props.repo, props.refreshKey], load)
onMounted(load)
const fmtDate = (d: string) => d.replace('T', ' ').slice(0, 16)
</script>

<template>
  <div class="log-panel">
    <div class="log-filters">
      <input v-model="fBranch" placeholder="分支" @keydown.enter="load" />
      <input v-model="fAuthor" placeholder="作者" @keydown.enter="load" />
      <input v-model="fPath" placeholder="路径" @keydown.enter="load" />
      <input v-model="fKeyword" placeholder="关键词" @keydown.enter="load" />
      <button class="mini" :disabled="busy" @click="load">过滤</button>
      <button class="mini" @click="fBranch = fAuthor = fPath = fKeyword = ''; load()">清除</button>
      <span class="dim">{{ commits.length }} 条</span>
    </div>
    <div class="log-body">
      <div class="log-list">
        <div
          v-for="row in rows" :key="row.c.hash" class="log-row"
          :class="{ on: selected?.hash === row.c.hash }" @click="pick(row.c)"
        >
          <svg :width="graphWidth" height="26" class="graph">
            <template v-for="(l, i) in row.lanes" :key="i">
              <line v-if="l && i !== row.lane" :x1="X(i)" y1="0" :x2="X(i)" y2="26" :stroke="COLORS[i % COLORS.length]" stroke-width="1.6" />
            </template>
            <line :x1="X(row.lane)" y1="0" :x2="X(row.lane)" y2="13" :stroke="COLORS[row.lane % COLORS.length]" stroke-width="1.6" />
            <template v-for="(pl, i) in row.parentLanes" :key="'p' + i">
              <path
                :d="`M ${X(row.lane)} 13 C ${X(row.lane)} 20, ${X(pl)} 19, ${X(pl)} 26`"
                fill="none" :stroke="COLORS[pl % COLORS.length]" stroke-width="1.6"
              />
            </template>
            <circle :cx="X(row.lane)" cy="13" r="4" :fill="COLORS[row.lane % COLORS.length]" stroke="#1e1f22" />
          </svg>
          <span class="hash">{{ row.c.hash.slice(0, 7) }}</span>
          <span v-for="ref in row.c.refs" :key="ref" class="ref">{{ ref }}</span>
          <span class="subject">{{ row.c.subject }}</span>
          <span class="dim meta">{{ row.c.author }} · {{ fmtDate(row.c.date) }}</span>
        </div>
        <p v-if="!repo" class="empty">打开项目后，这里显示 Git Log。</p>
        <p v-else-if="!commits.length" class="empty">无 commit（或过滤太严）</p>
      </div>
      <div v-if="selected" class="log-detail">
        <div class="detail-head">
          <strong>{{ selected.subject }}</strong>
          <span class="dim">{{ selected.hash.slice(0, 10) }} · {{ selected.author }} · 父 {{ selected.parents.length }} 个</span>
        </div>
        <div class="detail-actions">
          <button class="mini" :disabled="busy" @click="act('cherry')">Cherry-Pick</button>
          <button class="mini" :disabled="busy" @click="act('revert')">Revert</button>
          <button class="mini" :disabled="busy" @click="act('branch')">新建分支</button>
          <button class="mini" :disabled="busy" @click="act('tag')">打标签</button>
          <button class="mini" :disabled="busy" @click="act('resetsoft')">Reset Soft</button>
          <button class="mini" :disabled="busy" @click="act('resetmixed')">Reset Mixed</button>
          <button class="mini danger" :disabled="busy" @click="act('resethard')">Reset Hard…</button>
        </div>
        <div v-for="f in files" :key="f.path" class="detail-file" @click="openFileDiff(f)">
          <span :class="f.status === 'A' ? 'add' : f.status === 'D' ? 'del' : 'mod'">{{ f.status }}</span>
          {{ f.origPath ? `${f.origPath} → ` : '' }}{{ f.path }}
        </div>
        <p v-if="!files.length" class="empty">该 commit 无文件改动</p>
      </div>
    </div>
  </div>
</template>
