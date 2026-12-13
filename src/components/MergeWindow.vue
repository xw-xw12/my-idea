<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ConflictDetail } from '../platform/git'
import { askConfirm } from '../platform/confirm'

const props = defineProps<{ detail: ConflictDetail }>()
const emit = defineEmits<{
  resolve: [content: string]
  accept: [side: 'ours' | 'theirs']
  close: []
}>()
// 每个冲突块的选择：'ours' | 'theirs' | null（未选时 Result 里放 ours 并标红提示）
const choices = ref<(string | null)[]>([])
const result = ref('')
const conflictCount = computed(() => props.detail.segments.filter((s) => s.type === 'conflict').length)
const unresolved = computed(() => choices.value.filter((c) => !c).length)

function rebuild() {
  let idx = 0
  const parts: string[] = []
  for (const seg of props.detail.segments) {
    if (seg.type === 'common') parts.push(seg.text)
    else {
      const choice = choices.value[idx++]
      parts.push(choice === 'theirs' ? seg.theirs : seg.ours)
    }
  }
  result.value = parts.join('\n')
}
watch(() => props.detail, () => {
  choices.value = Array(conflictCount.value).fill(null)
  rebuild()
}, { immediate: true })
function choose(i: number, side: 'ours' | 'theirs') {
  choices.value[i] = side
  rebuild()
}
async function save() {
  if (unresolved.value && !(await askConfirm({ title: '保存合并结果', message: `还有 ${unresolved.value} 个冲突块未选（Result 里暂放 Yours），确定保存？` }))) return
  emit('resolve', result.value.endsWith('\n') ? result.value : result.value + '\n')
}
</script>

<template>
  <div class="merge-view">
    <div class="diff-head">
      <strong>Merge · {{ detail.path }}</strong>
      <span class="dim">左 Yours / 中 Result（可编辑）/ 右 Theirs；逐块点箭头接受，非冲突部分已自动合并</span>
      <button class="mini" @click="emit('close')">关闭</button>
    </div>
    <div v-if="detail.binary" class="binary-merge">
      <p>二进制文件冲突，不进文本合并，只能整文件二选一：</p>
      <button @click="emit('accept', 'ours')">Accept Yours</button>
      <button @click="emit('accept', 'theirs')">Accept Theirs</button>
    </div>
    <template v-else>
      <div class="merge-blocks">
        <div
          v-for="(seg, i) in detail.segments.filter((s) => s.type === 'conflict')"
          :key="i" class="merge-block"
        >
          <span>冲突块 {{ i + 1 }}</span>
          <button class="mini" :class="{ on: choices[i] === 'ours' }" @click="choose(i, 'ours')">» 接受 Yours</button>
          <button class="mini" :class="{ on: choices[i] === 'theirs' }" @click="choose(i, 'theirs')">« 接受 Theirs</button>
          <span v-if="!choices[i]" class="warn">未选</span>
        </div>
      </div>
      <div class="merge-cols">
        <div class="merge-col"><div class="col-title">Yours</div><pre>{{ detail.ours }}</pre></div>
        <div class="merge-col result">
          <div class="col-title">Result（可编辑）</div>
          <textarea v-model="result" spellcheck="false" />
        </div>
        <div class="merge-col"><div class="col-title">Theirs</div><pre>{{ detail.theirs }}</pre></div>
      </div>
      <div class="merge-foot">
        <span v-if="unresolved" class="warn">{{ unresolved }} 个冲突块未选</span>
        <span v-else class="ok">全部冲突块已选</span>
        <button class="primary" @click="save">保存结果并标记已解决</button>
      </div>
    </template>
  </div>
</template>
