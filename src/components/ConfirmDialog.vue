<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { confirmState, settleConfirm } from '../platform/confirm'

// 居中 + 主题一致的确认/输入弹窗：毛玻璃遮罩、圆角、深/浅色随 CSS 变量走。
// Enter 确认 / Esc 取消；点遮罩取消。
const confirmBtn = ref<HTMLButtonElement>()
const inputEl = ref<HTMLInputElement>()
watch(() => confirmState.current, async (c) => {
  if (!c) return
  await nextTick()
  if (c.input) { inputEl.value?.focus(); inputEl.value?.select() }
  else confirmBtn.value?.focus()
})
function onKey(e: KeyboardEvent) {
  if (!confirmState.current) return
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); settleConfirm(false) }
  if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); settleConfirm(true) }
}
onMounted(() => window.addEventListener('keydown', onKey, true))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey, true))
</script>

<template>
  <div v-if="confirmState.current" class="modal-mask confirm-mask" @click.self="settleConfirm(false)">
    <div class="modal confirm-modal" role="alertdialog" aria-modal="true">
      <div class="modal-head">{{ confirmState.current.title }}</div>
      <p v-if="confirmState.current.message" class="confirm-message">{{ confirmState.current.message }}</p>
      <input
        v-if="confirmState.current.input"
        ref="inputEl"
        v-model="confirmState.current.input.value"
        class="confirm-input"
        :placeholder="confirmState.current.input.placeholder"
        spellcheck="false"
      />
      <div class="confirm-foot">
        <button class="ghost-btn confirm-btn" @click="settleConfirm(false)">
          {{ confirmState.current.cancelText }}
        </button>
        <button
          ref="confirmBtn"
          class="confirm-btn"
          :class="confirmState.current.danger ? 'danger-btn' : 'open-btn'"
          @click="settleConfirm(true)"
        >
          {{ confirmState.current.confirmText }}
        </button>
      </div>
    </div>
  </div>
</template>
