<script setup lang="ts">
import { ref, watch } from 'vue'
import { ideApi, type Diagnostic } from '../platform/git'
import type { RunState } from '../types'

const props = defineProps<{ repo: string; tab: 'problems' | 'scripts' | 'preview'; runState: RunState }>()
const emit = defineEmits<{ open: [path: string, line: number]; notice: [msg: string]; run: [name: string]; stop: [] }>()

// Problems
const diags = ref<Diagnostic[]>([]); const diagMsg = ref('点「运行诊断」用项目自带的 vue-tsc/tsc/eslint 检查（没装会明确提示，不自动安装）')
const diagBusy = ref(false)
async function diagnose() {
  diagBusy.value = true
  try {
    const r = await ideApi.diagnose(props.repo)
    diags.value = r.diagnostics; diagMsg.value = r.message
  } catch (e: any) { emit('notice', e.message) } finally { diagBusy.value = false }
}

// Scripts
const scripts = ref<Record<string, string>>({})
const ports = ref<number[]>([])
// 运行状态由 App 持有（顶栏运行配置与本面板共用同一份输出/轮询）
const runName = ref('')
watch(() => props.runState.name, (n) => { if (n) runName.value = n })
async function run(name: string) { runName.value = name; emit('run', name) }
async function stop() { emit('stop') }

// Preview
const previewUrl = ref(''); const device = ref<'desktop' | 'tablet' | 'phone'>('desktop')
const probeMsg = ref('')
async function probe() {
  try {
    const r = await ideApi.probe(props.repo)
    const hit = r.results.find((x) => x.reachable)
    probeMsg.value = r.results.map((x) => `${x.port}${x.reachable ? ' ✓' : ' ✗'}`).join(' · ')
    if (hit && !previewUrl.value) previewUrl.value = hit.url
  } catch (e: any) { emit('notice', e.message) }
}
const deviceWidth = () => (device.value === 'phone' ? '390px' : device.value === 'tablet' ? '768px' : '100%')

watch(() => props.repo, () => { loadScripts(); diags.value = [] }, { immediate: true })
watch(() => props.tab, (t) => { if (t === 'scripts') loadScripts(); if (t === 'preview') probe() })
</script>

<template>
  <div v-if="tab === 'problems'" class="tools-panel">
    <div class="tools-bar">
      <button class="mini" :disabled="diagBusy || !repo" @click="diagnose">{{ diagBusy ? '诊断中…' : '运行诊断' }}</button>
      <span class="dim">{{ diagMsg }}</span>
    </div>
    <div class="tools-list">
      <div v-for="(d, i) in diags" :key="i" class="diag-row" @click="emit('open', d.path, d.line)">
        <span :class="d.severity === 'error' ? 'del' : 'warn'">{{ d.severity === 'error' ? '✕' : '⚠' }}</span>
        <span class="dim">{{ d.source }}</span> {{ d.path }}:{{ d.line }}:{{ d.column }} — {{ d.message }}
      </div>
      <p v-if="!diags.length" class="empty">暂无诊断结果。.vue 补全/跳转受 Monaco 内置服务限制，类型问题以 vue-tsc 诊断为准。</p>
    </div>
  </div>

  <div v-else-if="tab === 'scripts'" class="tools-panel scripts-panel">
    <div class="script-list">
      <div v-for="(cmd, name) in scripts" :key="name" class="script-row">
        <button class="mini" :disabled="runState.running" @click="run(name)">▶ {{ name }}</button>
        <span class="dim cmd">{{ cmd }}</span>
      </div>
      <p v-if="!Object.keys(scripts).length" class="empty">package.json 里没有 scripts</p>
      <button v-if="runState.running" class="mini danger" @click="stop">■ 停止 {{ runState.label || runName }}</button>
    </div>
    <pre class="term">{{ runState.output || '点左侧 script 或顶栏运行按钮运行，输出流式显示在这里（只能跑 package.json 里定义的命令）' }}</pre>
  </div>

  <div v-else class="tools-panel preview-panel">
    <div class="tools-bar">
      <input v-model="previewUrl" class="preview-url" placeholder="http://localhost:5173" @keydown.enter="probe" />
      <button class="mini" @click="probe">探测端口</button>
      <button v-for="d in (['desktop', 'tablet', 'phone'] as const)" :key="d"
        class="mini" :class="{ on: device === d }" @click="device = d">
        {{ d === 'desktop' ? '桌面' : d === 'tablet' ? '平板' : '手机' }}
      </button>
      <a v-if="previewUrl" :href="previewUrl" target="_blank" class="mini link">新窗口打开</a>
      <span class="dim">{{ probeMsg }}</span>
    </div>
    <div class="preview-wrap">
      <iframe v-if="previewUrl" :src="previewUrl" :style="{ width: deviceWidth() }" class="preview-frame" />
      <p v-else class="empty">先在 Scripts 面板跑 dev，再点「探测端口」自动填地址；或手动填 dev server 地址。</p>
    </div>
  </div>
</template>
