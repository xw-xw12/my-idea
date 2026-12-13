<script setup lang="ts">
import { computed, ref } from 'vue'
import { ideApi, type GitStatus, type SearchMatch } from '../platform/git'
import { askConfirm } from '../platform/confirm'

const props = defineProps<{ repo: string }>()
const emit = defineEmits<{
  open: [path: string, line: number]
  status: [st: GitStatus, msg: string]
  notice: [msg: string]
}>()
const query = ref(''); const replacement = ref('')
const regex = ref(false); const caseSensitive = ref(false)
const matches = ref<SearchMatch[]>([]); const engine = ref(''); const truncated = ref(false)
const busy = ref(false); const searched = ref(false)
const grouped = computed(() => {
  const m = new Map<string, SearchMatch[]>()
  for (const x of matches.value) { if (!m.has(x.path)) m.set(x.path, []); m.get(x.path)!.push(x) }
  return [...m.entries()]
})
async function search() {
  if (!props.repo || !query.value) return
  busy.value = true
  try {
    const r = await ideApi.search(props.repo, query.value, regex.value, caseSensitive.value)
    matches.value = r.matches; engine.value = r.engine; truncated.value = r.truncated; searched.value = true
  } catch (e: any) { emit('notice', e.message) } finally { busy.value = false }
}
async function replace() {
  if (!matches.value.length) return
  const files = new Set(matches.value.map((m) => m.path)).size
  if (!(await askConfirm({ title: '全局替换', message: `把 ${matches.value.length} 处命中（${files} 个文件）全部替换为「${replacement.value}」？\n替换后可在 Commit 面板用 diff 审阅，git 可回退。`, confirmText: '全部替换' }))) return
  busy.value = true
  try {
    const r = await ideApi.replace(props.repo, query.value, replacement.value, regex.value, caseSensitive.value)
    emit('status', r.status, `已替换 ${r.count} 处（${r.files.length} 个文件），去 Commit 面板审阅 diff`)
    search()
  } catch (e: any) { emit('notice', e.message) } finally { busy.value = false }
}
defineExpose({ focus: () => document.querySelector<HTMLInputElement>('.search-panel .q')?.focus() })
</script>

<template>
  <div class="search-panel">
    <div class="search-bar">
      <input v-model="query" class="q" placeholder="全局搜索（Ctrl+Shift+F）" @keydown.enter="search" />
      <input v-model="replacement" placeholder="替换为" @keydown.enter="replace" />
      <label><input v-model="regex" type="checkbox" /> 正则</label>
      <label><input v-model="caseSensitive" type="checkbox" /> 区分大小写</label>
      <button class="mini" :disabled="busy" @click="search">搜索</button>
      <button class="mini" :disabled="busy || !matches.length" @click="replace">全部替换…</button>
      <span v-if="searched" class="dim">{{ engine }} · {{ matches.length }} 处{{ truncated ? '（已截断 500）' : '' }}</span>
    </div>
    <div class="search-results">
      <div v-for="[path, list] in grouped" :key="path">
        <div class="group-name">{{ path }}（{{ list.length }}）</div>
        <div v-for="(m, i) in list" :key="i" class="search-row" @click="emit('open', m.path, m.line)">
          <span class="dim">{{ m.line }}:{{ m.column }}</span> {{ m.text.trim() }}
        </div>
      </div>
      <p v-if="searched && !matches.length" class="empty">无命中</p>
    </div>
  </div>
</template>
