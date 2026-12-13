<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { Branch } from '../platform/git'
import { askPrompt } from '../platform/confirm'

// 分支 popover：锚定在分支胶囊下方弹出（Johnson 明确不要居中弹窗）
const props = defineProps<{
  local: Branch[]; remote: Branch[]; current: string
  anchor: { left: number; top: number } | null
}>()
const emit = defineEmits<{
  checkout: [branch: string]
  checkoutSmart: [branch: string]
  merge: [branch: string]
  newBranch: [name: string]
  close: []
}>()
const query = ref('')
const rootEl = ref<HTMLElement>()
const filter = (list: Branch[]) => list.filter((b) => b.name.toLowerCase().includes(query.value.toLowerCase()))
const local = computed(() => filter(props.local))
const remote = computed(() => filter(props.remote))
// 锚定定位并夹在视口内：宽度 380，左右留 8px，底部不够时内部滚动（max-height）
const popStyle = computed(() => {
  const w = 380
  const left = Math.max(8, Math.min(props.anchor?.left ?? 8, window.innerWidth - w - 8))
  const top = props.anchor?.top ?? 96
  return { left: `${left}px`, top: `${top}px`, maxHeight: `${Math.max(240, window.innerHeight - top - 12)}px` }
})
async function create() {
  const name = await askPrompt('新分支', '分支名（从当前分支切出并切换）')
  if (name?.trim()) emit('newBranch', name.trim())
}
function onDocClick(e: MouseEvent) {
  if (rootEl.value && !rootEl.value.contains(e.target as Node)) emit('close')
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => {
  // 下一帧再挂点外关闭，避免打开它的那次点击立刻把自己关掉
  requestAnimationFrame(() => document.addEventListener('click', onDocClick))
  window.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick)
  window.removeEventListener('keydown', onKey)
})
</script>

<template>
  <div ref="rootEl" class="branch-popover" :style="popStyle" role="dialog" aria-label="分支">
    <div class="branch-pop-head">
      <strong>分支</strong><span class="dim">当前 {{ current }}</span>
      <button class="mini" @click="create">＋ New Branch</button>
      <button class="mini" title="关闭（Esc）" @click="emit('close')">×</button>
    </div>
    <input v-model="query" class="search" placeholder="搜索分支…" autofocus />
    <div class="branch-list">
      <div class="group-name">Local</div>
      <div v-for="b in local" :key="b.name" class="branch-row" :class="{ current: b.current }">
        <span class="bname" :title="b.name">{{ b.current ? '●' : '⎇' }} {{ b.name }}</span>
        <span class="actions" v-if="!b.current">
          <button class="mini" @click="emit('checkout', b.name)">Checkout</button>
          <button class="mini" title="先 stash 本地改动再切换并恢复" @click="emit('checkoutSmart', b.name)">Smart</button>
          <button class="mini" @click="emit('merge', b.name)">Merge</button>
        </span>
        <span v-else class="dim current-tag">当前</span>
      </div>
      <p v-if="!local.length" class="empty">没有匹配的本地分支</p>
      <div class="group-name">Remote</div>
      <div v-for="b in remote" :key="b.name" class="branch-row">
        <span class="bname" :title="b.name">⎇ {{ b.name }}</span>
        <span class="actions">
          <button class="mini" @click="emit('checkout', b.name)">Checkout</button>
          <button class="mini" title="先 stash 本地改动再切换并恢复" @click="emit('checkoutSmart', b.name)">Smart</button>
          <button class="mini" @click="emit('merge', b.name)">Merge</button>
        </span>
      </div>
      <p v-if="!remote.length" class="empty">没有匹配的远程分支</p>
    </div>
  </div>
</template>
