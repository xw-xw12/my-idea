// LSP 集成测试：临时 fixture 项目（tsconfig paths 别名 + .vue 组件），
// 起真实 sidecar 走 HTTP API，断言跨文件/模板跳转、引用、悬停、补全、重命名。
// 运行：node server/test-lsp.mjs
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = 17422
const BASE = `http://127.0.0.1:${PORT}`
const here = path.dirname(fileURLToPath(import.meta.url))
const ideRoot = path.resolve(here, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'my-idea-lsp-test-'))
const repo = path.join(tmp, 'repo')
let passed = 0
function ok(cond, name) {
  if (!cond) throw new Error(`断言失败：${name}`)
  console.log(`  ✓ ${name}`); passed++
}
const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), s) }
async function api(method, p, body) {
  const r = await fetch(BASE + p, {
    method, headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await r.json()
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status}: ${data.error}`)
  return data
}
function posOf(rel, needle, occurrence = 1) {
  const lines = fs.readFileSync(path.join(repo, rel), 'utf8').split('\n')
  let seen = 0
  for (let i = 0; i < lines.length; i++) {
    let idx = -1
    while ((idx = lines[i].indexOf(needle, idx + 1)) >= 0) {
      if (++seen === occurrence) return { line: i, character: idx + 1 }
    }
  }
  throw new Error(`fixture 里找不到 ${needle}（${rel} 第 ${occurrence} 处）`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// 项目加载需要时间，definition 轮询到命中期望或超时
async function defUntil(rel, needle, occ, expectPath, timeoutMs = 40_000) {
  const start = Date.now()
  let last = null
  while (Date.now() - start < timeoutMs) {
    last = await api('POST', '/api/lsp/definition', { repo, path: rel, position: posOf(rel, needle, occ) })
    if (last.locations.some((l) => l.path === expectPath)) return last
    await sleep(1000)
  }
  return last
}

fs.mkdirSync(repo, { recursive: true })
execFileSync('git', ['init', '-q', '-b', 'main', repo])
write('package.json', JSON.stringify({ name: 'fixture', private: true, type: 'module', dependencies: { vue: '^3.5.13' } }))
write('tsconfig.json', JSON.stringify({
  compilerOptions: {
    target: 'ESNext', module: 'ESNext', moduleResolution: 'bundler', strict: true,
    baseUrl: '.', paths: { '@/*': ['src/*'] },
  },
  include: ['src/**/*.ts', 'src/**/*.vue'],
}))
write('src/utils.ts', "export function greet(name: string): string {\n  return `hello ${name}`\n}\nexport const version = '1.0'\n")
write('src/main.ts', "import { greet } from '@/utils'\n\nconst msg = greet('Johnson')\nconsole.log(msg)\n")
write('src/components/HelloCard.vue',
  '<script setup lang="ts">\ndefineProps<{ title: string }>()\n</script>\n\n<template>\n  <div class="card">{{ title }}</div>\n</template>\n')
write('src/App.vue', [
  '<script setup lang="ts">',
  "import { ref } from 'vue'",
  "import HelloCard from './components/HelloCard.vue'",
  "import { greet } from '@/utils'",
  '',
  "const message = ref(greet('world'))",
  'function refresh() {',
  "  message.value = greet('again')",
  '}',
  '</script>',
  '',
  '<template>',
  '  <HelloCard :title="message" @click="refresh" />',
  '</template>',
  '',
].join('\n'))
// fixture 需要 vue 类型：把 IDE 自带 node_modules 链接进来（Windows 用 junction）
try {
  fs.symlinkSync(path.join(ideRoot, 'node_modules'), path.join(repo, 'node_modules'), 'junction')
} catch (e) {
  console.log(`  （node_modules 链接失败：${e.message}，vue 类型相关断言可能受影响）`)
}

const sidecar = spawn(process.execPath, [path.join(here, 'git-server.mjs')], {
  env: { ...process.env, MY_IDEA_GIT_PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let sidecarLog = ''
sidecar.stdout.on('data', (d) => { sidecarLog += d })
sidecar.stderr.on('data', (d) => { sidecarLog += d })

try {
  for (let i = 0; i < 50; i++) {
    try { await api('GET', '/api/health'); break } catch { await sleep(200) }
  }
  const started = await api('POST', '/api/lsp/start', { repo })
  ok(started.running && started.servers.length === 3, `LSP 三进程启动（${started.servers.join(' + ')}）`)

  for (const rel of ['src/main.ts', 'src/App.vue', 'src/utils.ts', 'src/components/HelloCard.vue']) {
    await api('POST', '/api/lsp/open', { repo, path: rel, content: fs.readFileSync(path.join(repo, rel), 'utf8') })
  }

  const d1 = await defUntil('src/main.ts', 'greet', 2, 'src/utils.ts')
  ok(d1.locations.some((l) => l.path === 'src/utils.ts' && l.range.start.line === 0),
    `跨文件别名跳转：main.ts greet -> utils.ts:1（server=${d1.server}）`)

  const d2 = await defUntil('src/App.vue', 'HelloCard', 3, 'src/components/HelloCard.vue')
  ok(d2.locations.some((l) => l.path === 'src/components/HelloCard.vue'),
    `模板组件跳转：App.vue <HelloCard> -> components/HelloCard.vue（server=${d2.server}）`)

  const d3 = await defUntil('src/App.vue', 'greet', 2, 'src/utils.ts')
  ok(d3.locations.some((l) => l.path === 'src/utils.ts' && l.range.start.line === 0),
    'script 方法跳转：App.vue greet -> utils.ts:1')

  const d4 = await defUntil('src/App.vue', 'message', 3, 'src/App.vue')
  ok(d4.locations.some((l) => l.path === 'src/App.vue' && l.range.start.line === 5),
    '模板变量跳转：:title="message" -> script 里 const message（第 6 行）')

  const d5 = await defUntil('src/App.vue', 'refresh', 2, 'src/App.vue')
  ok(d5.locations.some((l) => l.path === 'src/App.vue' && l.range.start.line === 6),
    '模板事件跳转：@click="refresh" -> function refresh（第 7 行）')

  const refs = await api('POST', '/api/lsp/references', { repo, path: 'src/utils.ts', position: posOf('src/utils.ts', 'greet', 1) })
  const refPaths = new Set(refs.locations.map((l) => l.path))
  ok(refs.locations.length >= 3 && refPaths.has('src/utils.ts') && refPaths.has('src/main.ts') && refPaths.has('src/App.vue'),
    `references 覆盖定义+跨文件调用（共 ${refs.locations.length} 处，文件 ${[...refPaths].join(',')}）`)

  const hover = await api('POST', '/api/lsp/hover', { repo, path: 'src/main.ts', position: posOf('src/main.ts', 'greet', 2) })
  ok(/greet\(name: string\)/.test(hover.contents ?? ''), `hover 有类型文本：${(hover.contents ?? '').replace(/\s+/g, ' ').slice(0, 80)}`)

  const hover2 = await api('POST', '/api/lsp/hover', { repo, path: 'src/App.vue', position: posOf('src/App.vue', 'message', 1) })
  ok(/Ref<string/.test(hover2.contents ?? ''), `hover .vue 变量类型：${(hover2.contents ?? '').replace(/\s+/g, ' ').slice(0, 80)}`)

  const compTpl = await api('POST', '/api/lsp/completion', { repo, path: 'src/App.vue', position: posOf('src/App.vue', 'HelloCard', 3) })
  ok(compTpl.items.some((i) => i.label === 'HelloCard'), `模板补全含组件名 HelloCard（共 ${compTpl.items.length} 项）`)

  const compScript = await api('POST', '/api/lsp/completion', { repo, path: 'src/App.vue', position: posOf('src/App.vue', 'greet', 2) })
  ok(compScript.items.some((i) => i.label === 'greet'), 'script 补全含导入方法 greet')

  // didChange 同步：内存里把 main.ts 改成调用 version，定义应跳到 utils 的 version
  const changedMain = "import { version } from '@/utils'\n\nconsole.log(version)\n"
  await api('POST', '/api/lsp/change', { repo, path: 'src/main.ts', content: changedMain })
  let d6 = null
  for (let i = 0; i < 20; i++) {
    d6 = await api('POST', '/api/lsp/definition', { repo, path: 'src/main.ts', position: { line: 2, character: 13 } })
    if (d6.locations.some((l) => l.path === 'src/utils.ts' && l.range.start.line === 3)) break
    await sleep(500)
  }
  ok(d6.locations.some((l) => l.path === 'src/utils.ts' && l.range.start.line === 3),
    'didChange 后跳转跟随新内容：version -> utils.ts:4')
  await api('POST', '/api/lsp/change', { repo, path: 'src/main.ts', content: fs.readFileSync(path.join(repo, 'src/main.ts'), 'utf8') })


  // 参数提示：greet( 后应给出 signature（name: string）
  const sig = await api('POST', '/api/lsp/signature', {
    repo, path: 'src/main.ts',
    position: { line: 2, character: "const msg = greet(".length },
  })
  ok(sig.signatures.length >= 1 && /greet/.test(sig.signatures[0].label) && /name/.test(sig.signatures[0].label),
    `signature help：${sig.signatures[0]?.label ?? '无'}`)

  // 补全 resolve：拿一项回查详情不报错且 label 一致
  const compItem = compScript.items.find((i) => i.label === 'greet')
  const resolved = await api('POST', '/api/lsp/completion/resolve', { repo, item: compItem })
  ok(resolved.label === 'greet', `completion resolve：label=${resolved.label} detail=${resolved.detail || '（空）'}`)

  // 诊断波浪线数据源：故意写类型错误，publishDiagnostics 应推回错误
  await api('POST', '/api/lsp/change', {
    repo, path: 'src/main.ts',
    content: "import { greet } from '@/utils'\nconst bad: number = greet('x')\nconsole.log(bad)\n",
  })
  let diags = []
  for (let i = 0; i < 30; i++) {
    const r = await api('GET', '/api/lsp/diagnostics?repo=' + encodeURIComponent(repo) + '&path=src%2Fmain.ts')
    diags = r.diagnostics
    if (diags.some((d) => d.severity === 1)) break
    await sleep(700)
  }
  ok(diags.some((d) => d.severity === 1 && /string|number/.test(d.message)),
    `diagnostics 推送类型错误（共 ${diags.length} 条：${diags[0]?.message?.slice(0, 60) ?? '无'}）`)
  await api('POST', '/api/lsp/change', { repo, path: 'src/main.ts', content: fs.readFileSync(path.join(repo, 'src/main.ts'), 'utf8') })

  // inlay hints 接口通（TS server 默认偏好下可能为空，只断言结构）
  const inlay = await api('GET', '/api/lsp/inlay-hints?repo=' + encodeURIComponent(repo) + '&path=src%2FApp.vue')
  ok(Array.isArray(inlay.hints), `inlay hints 接口返回数组（${inlay.hints.length} 个提示）`)

  const rename = await api('POST', '/api/lsp/rename', {
    repo, path: 'src/utils.ts', position: posOf('src/utils.ts', 'greet', 1), newName: 'salute',
  })
  ok(rename.edits.length >= 4 && rename.files.includes('src/utils.ts') && rename.files.includes('src/App.vue'),
    `rename 预览跨文件编辑集（${rename.edits.length} 处，文件 ${rename.files.join(',')}）`)

  let rejected = false
  try { await api('POST', '/api/lsp/rename/apply', { repo, edits: rename.edits }) } catch { rejected = true }
  ok(rejected, 'rename 未确认时拒绝应用')

  const applied = await api('POST', '/api/lsp/rename/apply', { repo, edits: rename.edits, confirm: true })
  ok(applied.changed.includes('src/utils.ts')
    && fs.readFileSync(path.join(repo, 'src/utils.ts'), 'utf8').includes('function salute')
    && fs.readFileSync(path.join(repo, 'src/App.vue'), 'utf8').includes('salute'),
    `rename 确认后应用落盘（${applied.changed.join(',')}）`)

  const stopped = await api('POST', '/api/lsp/stop', { repo })
  const status = await api('GET', '/api/lsp/status?repo=' + encodeURIComponent(repo))
  ok(stopped.ok && !status.running, 'LSP 停止后状态为未运行')

  console.log(`\nLSP 集成测试通过：${passed} 项断言`)
} catch (e) {
  console.error(e.message)
  console.error('sidecar 日志尾部：\n' + sidecarLog.slice(-1000))
  process.exitCode = 1
} finally {
  sidecar.kill('SIGTERM')
  await sleep(800)
  try { sidecar.kill('SIGKILL') } catch {}
  fs.rmSync(tmp, { recursive: true, force: true })
}
