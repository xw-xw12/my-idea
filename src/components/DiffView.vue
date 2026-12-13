<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as monaco from '../platform/monaco'
import type { FileDiff } from '../platform/git'

const props = defineProps<{ diff: FileDiff; selected: number[] | null }>()
const emit = defineEmits<{ select: [hunks: number[] | null]; close: [] }>()
const el = ref<HTMLElement>()
let editor: monaco.editor.IStandaloneDiffEditor | undefined

const LANG: Record<string, string> = {
  ts: 'typescript', js: 'javascript', vue: 'html', html: 'html', css: 'css',
  scss: 'scss', json: 'json', md: 'markdown',
}
function render() {
  if (!editor) return
  const ext = props.diff.path.split('.').at(-1) ?? ''
  const lang = LANG[ext] ?? 'plaintext'
  editor.setModel({
    original: monaco.editor.createModel(props.diff.head, lang),
    modified: monaco.editor.createModel(props.diff.work, lang),
  })
}
onMounted(() => {
  editor = monaco.editor.createDiffEditor(el.value!, {
    theme: localStorage.getItem('my-idea-theme') === 'light' ? 'my-idea-light' : 'my-idea-dark', readOnly: true, automaticLayout: true,
    minimap: { enabled: false }, fontSize: 13.5, lineHeight: 21, renderSideBySide: true,
    fontFamily: "'JetBrains Mono', Consolas, 'Courier New', monospace",
    padding: { top: 10, bottom: 10 }, smoothScrolling: true,
    scrollbar: {
      verticalScrollbarSize: 10, horizontalScrollbarSize: 10,
      verticalSliderSize: 10, horizontalSliderSize: 10, useShadows: false,
    },
  })
  render()
})
watch(() => props.diff, render)
onBeforeUnmount(() => editor?.dispose())

function toggleHunk(id: number, on: boolean) {
  const all = props.diff.hunks.map((h) => h.id)
  const cur = new Set(props.selected ?? all)
  on ? cur.add(id) : cur.delete(id)
  emit('select', cur.size === all.length ? null : [...cur].sort((a, b) => a - b))
}
const isOn = (id: number) => !props.selected || props.selected.includes(id)
</script>

<template>
  <div class="diff-view">
    <div class="diff-head">
      <strong>Diff · {{ diff.path }}</strong>
      <span v-if="diff.untracked" class="badge">未跟踪 · 全新增</span>
      <span class="dim">左 {{ diff.headLabel ?? 'HEAD' }} / 右 {{ diff.workLabel ?? '工作区' }}<template v-if="diff.hunks.length">；勾选 hunk 决定提交哪几块（全勾 = 整文件）</template></span>
      <button class="mini" @click="emit('close')">关闭</button>
    </div>
    <p v-if="diff.binary" class="empty">二进制文件：只能整文件勾选提交，不做 hunk 拆分。</p>
    <template v-else>
      <div class="hunks">
        <label v-for="h in diff.hunks" :key="h.id" class="hunk">
          <input type="checkbox" :checked="isOn(h.id)" @change="toggleHunk(h.id, ($event.target as HTMLInputElement).checked)" />
          <code>{{ h.header }}</code>
          <span class="dim">{{ h.lines.filter((l) => l.startsWith('+')).length }}+ / {{ h.lines.filter((l) => l.startsWith('-')).length }}-</span>
        </label>
        <span v-if="!diff.hunks.length" class="dim">无文本差异</span>
      </div>
      <div ref="el" class="diff-editor" />
    </template>
  </div>
</template>
