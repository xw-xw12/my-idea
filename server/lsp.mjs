// 真 LSP 层：sidecar 拉起三个进程（每个仓库一组，切换仓库重启）
// 1. typescript-language-server + @vue/typescript-plugin
//    —— definition/references/hover/rename/completion 的主力，.ts/.js 与 .vue 的 script/模板组件都靠它
//    （Vue 插件把 SFC 映射成 TS，模板里的组件名/变量也能跳）
// 2. @vue/language-server 3.x —— 模板补全（组件名/props）主力，其余作 fallback
//    3.x 是 always-on hybrid：它不自带 TS 服务，通过 tsserver/request 通知向客户端要 TS 信息
// 3. raw tsserver + @vue/typescript-plugin —— 回答 Vue server 的 tsserver/request（桥）
// 只监听由 git-server 负责；这里所有命令固定白名单、参数数组，不拼 shell。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// IDE 根目录（node_modules 所在处）两种布局都认：
// 开发：<仓库>/server/lsp.mjs → 上一级是仓库根，node_modules 在仓库根。
// 打包：<资源目录>/server/lsp.mjs → 上一级是资源目录，resources 把 node_modules 映射到同级。
// 两者其实同构；再兜底 MY_IDEA_HOME 环境变量与上两级，防 resources 映射细节变化。
function findIdeRoot() {
  const candidates = [
    process.env.MY_IDEA_HOME,
    path.resolve(HERE, '..'),
    path.resolve(HERE, '..', '..'),
    HERE,
  ].filter(Boolean)
  const marker = 'node_modules/typescript/lib/tsserver.js'
  return candidates.find(c => fs.existsSync(path.join(c, marker))) ?? candidates[1]
}
const IDE_ROOT = findIdeRoot()
const TS_LS = path.join(IDE_ROOT, 'node_modules/typescript-language-server/lib/cli.mjs')
const VUE_LS = path.join(IDE_ROOT, 'node_modules/@vue/language-server/bin/vue-language-server.js')
const TSSERVER = path.join(IDE_ROOT, 'node_modules/typescript/lib/tsserver.js')
const TSDK = path.join(IDE_ROOT, 'node_modules/typescript/lib')
const VUE_PLUGIN = path.join(IDE_ROOT, 'node_modules/@vue/typescript-plugin')

export const langIdOf = (p) => {
  const ext = p.split('.').at(-1)?.toLowerCase()
  return { ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact', vue: 'vue' }[ext] ?? null
}
const uriOf = (abs) => pathToFileURL(abs).href
function relOf(root, uri) {
  let abs
  try { abs = fileURLToPath(uri) } catch { return { path: null, absPath: uri } }
  const rel = path.relative(root, abs)
  const inside = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
  return { path: inside ? rel.split(path.sep).join('/') : null, absPath: abs }
}

// ---------- 通用 LSP stdio 客户端（Content-Length 分帧） ----------
class LspClient {
  constructor(name, script, args, cwd, onNotification, onExit) {
    this.name = name
    this.buf = Buffer.alloc(0)
    this.seq = 0
    this.pending = new Map()
    this.progress = new Set()
    this.stderrTail = ''
    this.dead = false
    this.onNotification = onNotification
    this.child = spawn(process.execPath, [script, ...args], { cwd, env: { ...process.env } })
    this.child.stderr.on('data', (d) => { this.stderrTail = (this.stderrTail + d).slice(-2000) })
    this.child.stdout.on('data', (d) => this.feed(d))
    this.child.on('error', (e) => this.failAll(e))
    this.child.on('exit', (code) => {
      const wasDead = this.dead
      this.dead = true
      this.failAll(new Error(`${name} 已退出（code ${code}）${this.stderrTail ? '：' + this.stderrTail.trim().split('\n').at(-1) : ''}`))
      if (!wasDead) onExit?.(this, code)
    })
  }
  failAll(e) {
    for (const { reject } of this.pending.values()) reject(e)
    this.pending.clear()
  }
  feed(d) {
    this.buf = Buffer.concat([this.buf, d])
    while (true) {
      const idx = this.buf.indexOf('\r\n\r\n')
      if (idx < 0) break
      const m = this.buf.slice(0, idx).toString().match(/Content-Length: (\d+)/i)
      if (!m) { this.buf = this.buf.slice(idx + 4); continue }
      const len = Number(m[1])
      if (this.buf.length < idx + 4 + len) break
      let msg
      try { msg = JSON.parse(this.buf.slice(idx + 4, idx + 4 + len).toString()) } catch { msg = null }
      this.buf = this.buf.slice(idx + 4 + len)
      if (msg) this.handle(msg)
    }
  }
  handle(msg) {
    if (msg.method === '$/progress') {
      const { token, value } = msg.params ?? {}
      if (value?.kind === 'begin') this.progress.add(token)
      if (value?.kind === 'end') this.progress.delete(token)
      return
    }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id)
      this.pending.delete(msg.id)
      msg.error ? reject(new Error(`${this.name}: ${msg.error.message || JSON.stringify(msg.error)}`)) : resolve(msg.result)
      return
    }
    if (msg.method && msg.id !== undefined) {
      // server -> client 请求
      let result = null
      if (msg.method === 'workspace/configuration') result = (msg.params?.items ?? []).map((item) => {
        const inlay = {
          parameterNames: { enabled: 'all' }, parameterTypes: { enabled: true },
          variableTypes: { enabled: true }, propertyDeclarationTypes: { enabled: true },
          functionLikeReturnTypes: { enabled: true }, enumMemberValues: { enabled: true },
        }
        if (item?.section === 'vue') return { inlayHints: { destructuredProps: true, inlineHandlerLeading: true, optionsWrapper: true, vBindShorthand: true } }
        if (item?.section === 'typescript' || item?.section === 'javascript') return { inlayHints: inlay }
        return {}
      })
      if (msg.method === 'window/workDoneProgress/create') result = null
      this.send({ jsonrpc: '2.0', id: msg.id, result })
      return
    }
    if (msg.method) this.onNotification?.(msg.method, msg.params)
  }
  send(obj) {
    if (this.dead || !this.child.stdin.writable) return
    const s = JSON.stringify(obj)
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`)
  }
  request(method, params, timeout = 30_000) {
    if (this.dead) return Promise.reject(new Error(`${this.name} 未运行`))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ jsonrpc: '2.0', id, method, params })
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${this.name} ${method} 超时`)) }
      }, timeout)
    })
  }
  notify(method, params) { this.send({ jsonrpc: '2.0', method, params }) }
  async waitIdle(maxMs = 8000) {
    const start = Date.now()
    // 给项目加载留时间：progress 活跃或刚启动 1.2s 内都等
    while (Date.now() - start < maxMs) {
      if (!this.progress.size && Date.now() - start > 1200) return
      await new Promise((r) => setTimeout(r, 150))
    }
  }
  async stop() {
    if (this.dead) return
    this.dead = true
    try { await Promise.race([this.request('shutdown', null, 1500), new Promise((r) => setTimeout(r, 1500))]) } catch {}
    this.notify('exit')
    const child = this.child
    setTimeout(() => { try { child.kill() } catch {} }, 500).unref?.()
  }
}

// ---------- raw tsserver 桥（回答 Vue server 的 tsserver/request） ----------
class TsServerBridge {
  constructor(cwd, onExit) {
    this.buf = Buffer.alloc(0)
    this.seq = 0
    this.pending = new Map()
    this.dead = false
    this.child = spawn(process.execPath, [
      TSSERVER,
      '--globalPlugins', '@vue/typescript-plugin',
      '--pluginProbeLocations', IDE_ROOT,
      '--allowLocalPluginLoads',
    ], { cwd, env: { ...process.env } })
    this.child.stderr.on('data', () => {})
    this.child.stdout.on('data', (d) => this.feed(d))
    this.child.on('error', () => { this.dead = true })
    this.child.on('exit', (code) => {
      const wasDead = this.dead
      this.dead = true
      for (const { resolve } of this.pending.values()) resolve(null)
      this.pending.clear()
      if (!wasDead) onExit?.(this, code)
    })
  }
  feed(d) {
    this.buf = Buffer.concat([this.buf, d])
    while (true) {
      const idx = this.buf.indexOf('\r\n\r\n')
      if (idx < 0) break
      const m = this.buf.slice(0, idx).toString().match(/Content-Length: (\d+)/i)
      if (!m) { this.buf = this.buf.slice(idx + 4); continue }
      const len = Number(m[1])
      if (this.buf.length < idx + 4 + len) break
      let msg
      try { msg = JSON.parse(this.buf.slice(idx + 4, idx + 4 + len).toString()) } catch { msg = null }
      this.buf = this.buf.slice(idx + 4 + len)
      if (msg?.type === 'response' && this.pending.has(msg.request_seq)) {
        const { resolve } = this.pending.get(msg.request_seq)
        this.pending.delete(msg.request_seq)
        resolve(msg.success ? (msg.body ?? null) : null)
      }
    }
  }
  request(command, args) {
    if (this.dead) return Promise.resolve(null)
    const seq = ++this.seq
    return new Promise((resolve) => {
      this.pending.set(seq, { resolve })
      this.child.stdin.write(JSON.stringify({ seq, type: 'request', command, arguments: args }) + '\n')
      setTimeout(() => {
        if (this.pending.has(seq)) { this.pending.delete(seq); resolve(null) }
      }, 15_000)
    })
  }
  open(abs, content) { return this.request('open', { file: abs, fileContent: content }) }
  async change(abs, oldText, newText) {
    const lines = oldText.split('\n')
    await this.request('change', {
      file: abs, line: 1, offset: 1,
      endLine: lines.length, endOffset: lines.at(-1).length + 1,
      insertString: newText,
    })
  }
  close(abs) { return this.request('close', { file: abs }) }
  stop() {
    this.dead = true
    try { this.child.kill() } catch {}
  }
}

// ---------- 每仓库一组 ----------
class LspSession {
  constructor(root) {
    this.root = root
    this.docs = new Map() // rel -> { version, content, languageId }
    this.diagnostics = new Map() // rel -> { ts: [], vue: [] } publishDiagnostics 收集
    this.restarts = 0
    this.error = null
    this.startedAt = 0
  }
  async start() {
    for (const [label, p] of [['typescript-language-server', TS_LS], ['@vue/language-server', VUE_LS], ['tsserver', TSSERVER]]) {
      if (!fs.existsSync(p)) throw new Error(`LSP 依赖缺失：${label} 未安装，请在 my-idea 目录 npm install`)
    }
    const onExit = (client) => {
      if (this.stopping) return
      this.error = `${client.name} 意外退出${this.restarts < 1 ? '，下次请求自动重启一次' : '，已重启过仍失败，请看 sidecar 日志'}`
    }
    this.bridge = new TsServerBridge(this.root, onExit)
    const onDiag = (source) => (method, params) => {
      if (method === 'textDocument/publishDiagnostics') {
        const { path: rel } = relOf(this.root, params?.uri ?? '')
        if (rel) {
          const entry = this.diagnostics.get(rel) ?? { ts: [], vue: [] }
          entry[source] = params.diagnostics ?? []
          this.diagnostics.set(rel, entry)
        }
      }
    }
    this.vue = new LspClient('vue-language-server', VUE_LS, ['--stdio', `--tsdk=${TSDK}`], this.root, (method, params) => {
      onDiag('vue')(method, params)
      if (method === 'tsserver/request') {
        // params 形如 [[id, command, args]]（vscode-languageserver 对数组参数的包装）
        const [id, command, args] = Array.isArray(params?.[0]) ? params[0] : params
        this.bridge.request(command, args).then((body) => {
          this.vue.notify('tsserver/response', [[id, body ?? null]])
        })
      }
    }, onExit)
    this.ts = new LspClient('typescript-language-server', TS_LS, ['--stdio'], this.root, onDiag('ts'), onExit)

    const caps = {
      textDocument: {
        definition: { linkSupport: true }, references: {},
        hover: { contentFormat: ['markdown', 'plaintext'] },
        completion: { completionItem: {
          snippetSupport: true, documentationFormat: ['markdown', 'plaintext'],
          resolveSupport: { properties: ['documentation', 'detail'] },
        } },
        signatureHelp: { signatureInformation: { documentationFormat: ['markdown', 'plaintext'], parameterInformation: { labelOffsetSupport: true } } },
        inlayHint: { resolveSupport: { properties: ['tooltip'] } },
        rename: { prepareSupport: true },
        publishDiagnostics: { relatedInformation: true, tagSupport: { valueSet: [1, 2] } },
        synchronization: { didSave: true },
      },
      workspace: { configuration: true, workspaceFolders: true, didChangeWatchedFiles: { dynamicRegistration: true } },
      window: { workDoneProgress: true },
    }
    const base = {
      processId: process.pid,
      rootUri: uriOf(this.root),
      workspaceFolders: [{ uri: uriOf(this.root), name: path.basename(this.root) }],
      capabilities: caps,
    }
    await this.ts.request('initialize', {
      ...base,
      initializationOptions: {
        plugins: [{ name: '@vue/typescript-plugin', location: VUE_PLUGIN, languages: ['vue'] }],
        tsserver: { path: TSSERVER },
        // inlay hints 偏好（参数名/变量类型/返回类型），不设 tsserver 默认全关
        preferences: {
          includeInlayParameterNameHints: 'all',
          includeInlayParameterNameHintsWhenArgumentMatchesName: true,
          includeInlayFunctionParameterTypeHints: true,
          includeInlayVariableTypeHints: true,
          includeInlayVariableTypeHintsWhenTypeMatchesName: true,
          includeInlayPropertyDeclarationTypeHints: true,
          includeInlayFunctionLikeReturnTypeHints: true,
          includeInlayEnumMemberValueHints: true,
        },
      },
    }, 30_000)
    this.ts.notify('initialized', {})
    await this.vue.request('initialize', {
      ...base,
      initializationOptions: { typescript: { tsdk: TSDK } },
    }, 30_000)
    this.vue.notify('initialized', {})
    this.startedAt = Date.now()
    this.error = null
    // 重开已打开文档（重启场景）
    for (const [rel, doc] of this.docs) await this.openDoc(rel, doc.content, true)
  }
  get alive() { return this.ts && !this.ts.dead && this.vue && !this.vue.dead && this.bridge && !this.bridge.dead }
  async ensure() {
    if (this.alive) return
    if (this.startedAt && this.restarts >= 1) {
      throw new Error(this.error || 'LSP 已退出且重启失败，已回退 Monaco 内置服务')
    }
    if (this.startedAt) this.restarts++
    await this.stop(true)
    await this.start()
  }
  async stop(keepDocs = false) {
    this.stopping = true
    await Promise.allSettled([this.ts?.stop(), this.vue?.stop()])
    this.bridge?.stop()
    this.ts = this.vue = this.bridge = null
    if (!keepDocs) this.docs.clear()
    this.stopping = false
  }
  absOf(rel) {
    const base = path.resolve(this.root) // Windows git 正斜杠根路径规范化，防前缀校验误杀
    const abs = path.resolve(base, rel)
    if (abs !== base && !abs.startsWith(base + path.sep)) throw new Error(`路径越界：${rel}`)
    return abs
  }
  async openDoc(rel, content, reopen = false) {
    const languageId = langIdOf(rel)
    if (!languageId) return { skipped: true, reason: '非 TS/JS/Vue 文件，LSP 不接管' }
    const abs = this.absOf(rel)
    const existing = this.docs.get(rel)
    if (existing && !reopen) return this.changeDoc(rel, content)
    this.docs.set(rel, { version: 1, content, languageId })
    const td = { uri: uriOf(abs), languageId, version: 1, text: content }
    this.ts.notify('textDocument/didOpen', { textDocument: td })
    this.vue.notify('textDocument/didOpen', { textDocument: td })
    await this.bridge.open(abs, content)
    return { ok: true }
  }
  async changeDoc(rel, content) {
    const doc = this.docs.get(rel)
    if (!doc) return this.openDoc(rel, content)
    if (doc.content === content) return { ok: true, unchanged: true }
    const abs = this.absOf(rel)
    const old = doc.content
    doc.version++
    doc.content = content
    const params = {
      textDocument: { uri: uriOf(abs), version: doc.version },
      contentChanges: [{ text: content }],
    }
    this.ts.notify('textDocument/didChange', params)
    this.vue.notify('textDocument/didChange', params)
    await this.bridge.change(abs, old, content)
    return { ok: true }
  }
  async closeDoc(rel) {
    const doc = this.docs.get(rel)
    if (!doc) return { ok: true }
    this.docs.delete(rel)
    const abs = this.absOf(rel)
    const params = { textDocument: { uri: uriOf(abs) } }
    this.ts.notify('textDocument/didClose', params)
    this.vue.notify('textDocument/didClose', params)
    await this.bridge.close(abs)
    return { ok: true }
  }
  async query(method, rel, position, extra = {}, { vueFirst = false } = {}) {
    await this.ensure()
    // 文档没打开过就先从磁盘打开（跳转目标文件做 references 时常见）
    if (!this.docs.has(rel)) {
      const abs = this.absOf(rel)
      if (fs.existsSync(abs)) await this.openDoc(rel, fs.readFileSync(abs, 'utf8'))
    }
    const params = { textDocument: { uri: uriOf(this.absOf(rel)) }, position, ...extra }
    const order = vueFirst ? [this.vue, this.ts] : [this.ts, this.vue]
    let lastErr = null
    for (const client of order) {
      try {
        await client.waitIdle()
        const r = await client.request(method, params)
        if (r && !(Array.isArray(r) && !r.length) && !(r.items && !r.items.length)) {
          return { result: r, server: client.name }
        }
      } catch (e) { lastErr = e }
    }
    if (lastErr && method !== 'textDocument/completion') throw lastErr
    return { result: null, server: null }
  }
  normalizeLocations(result) {
    const list = Array.isArray(result) ? result : result ? [result] : []
    return list.map((loc) => {
      const uri = loc.targetUri || loc.uri
      const range = loc.targetSelectionRange || loc.targetRange || loc.range
      return { ...relOf(this.root, uri), uri, range }
    }).filter((l) => l.range)
  }
}

let session = null
export async function lspStart(root) {
  if (session?.root === root && session.alive) return lspStatus(root)
  if (session) await session.stop()
  session = new LspSession(root)
  await session.start()
  return lspStatus(root)
}
export function lspStatus(root) {
  if (!session || (root && session.root !== root)) return { running: false, root: root ?? null }
  return {
    running: session.alive, root: session.root, error: session.error,
    servers: session.alive ? ['typescript-language-server', '@vue/language-server', 'tsserver(bridge)'] : [],
    openDocs: [...session.docs.keys()],
  }
}
async function need(root) {
  if (!session || session.root !== root) await lspStart(root)
  await session.ensure()
  return session
}
export async function lspOpen(root, rel, content) { return (await need(root)).openDoc(rel, content) }
export async function lspChange(root, rel, content) { return (await need(root)).changeDoc(rel, content) }
export async function lspClose(root, rel) {
  if (!session || session.root !== root) return { ok: true }
  return session.closeDoc(rel)
}
export async function lspStop(root) {
  if (session && (!root || session.root === root)) { await session.stop(); session = null }
  return { ok: true, running: false }
}
export async function lspDefinition(root, rel, position) {
  const s = await need(root)
  const { result, server } = await s.query('textDocument/definition', rel, position)
  return { locations: s.normalizeLocations(result), server }
}
export async function lspReferences(root, rel, position) {
  const s = await need(root)
  const { result, server } = await s.query('textDocument/references', rel, position, { context: { includeDeclaration: true } })
  return { locations: s.normalizeLocations(result), server }
}
export async function lspHover(root, rel, position) {
  const s = await need(root)
  const { result, server } = await s.query('textDocument/hover', rel, position)
  if (!result) return { contents: null, range: null, server }
  const c = result.contents
  const text = typeof c === 'string' ? c : Array.isArray(c)
    ? c.map((x) => (typeof x === 'string' ? x : x.value)).join('\n\n')
    : c?.value ?? ''
  return { contents: text, range: result.range ?? null, server }
}
function normalizeCompletion(result, server = 'ts') {
  const items = Array.isArray(result) ? result : result?.items ?? []
  return items.slice(0, 200).map((it) => ({
    server, data: it.data ?? null,
    label: typeof it.label === 'string' ? it.label : it.label?.label ?? '',
    kind: it.kind ?? 1,
    detail: it.detail ?? '',
    documentation: typeof it.documentation === 'string' ? it.documentation : it.documentation?.value ?? '',
    insertText: it.textEdit?.newText ?? it.insertText ?? (typeof it.label === 'string' ? it.label : ''),
    range: it.textEdit?.range ?? null,
    snippet: it.insertTextFormat === 2,
  })).filter((i) => i.label)
}
export async function lspCompletion(root, rel, position) {
  const s = await need(root)
  const isVue = rel.endsWith('.vue')
  // .vue 合并两边：Vue server 模板补全 + TS server script 补全，按 label 去重
  const results = []
  if (isVue) {
    const v = await s.query('textDocument/completion', rel, position, {}, { vueFirst: true }).catch(() => ({ result: null }))
    // query 已做 fallback，这里再单独问 TS 拿 script 侧
    results.push(...normalizeCompletion(v.result, 'vue'))
    try {
      const t = await s.ts.request('textDocument/completion', { textDocument: { uri: uriOf(s.absOf(rel)) }, position })
      results.push(...normalizeCompletion(t, 'ts'))
    } catch {}
  } else {
    const { result } = await s.query('textDocument/completion', rel, position)
    results.push(...normalizeCompletion(result, 'ts'))
  }
  const seen = new Set()
  const items = results.filter((i) => (seen.has(i.label) ? false : seen.add(i.label)))
  return { items, server: isVue ? 'vue+typescript' : 'typescript-language-server' }
}
export async function lspRename(root, rel, position, newName) {
  const s = await need(root)
  if (!/^[$_\p{L}][$_\p{L}\p{N}]*$/u.test(newName ?? '')) throw new Error(`新名字不合法：${newName}`)
  const { result, server } = await s.query('textDocument/rename', rel, position, { newName })
  const edits = []
  const push = (uri, list) => {
    const { path: relPath, absPath } = relOf(root, uri)
    for (const e of list ?? []) edits.push({ path: relPath, absPath, range: e.range, newText: e.newText })
  }
  if (result?.changes) for (const [uri, list] of Object.entries(result.changes)) push(uri, list)
  if (result?.documentChanges) {
    for (const dc of result.documentChanges) {
      if (dc.textDocument?.uri) push(dc.textDocument.uri, dc.edits)
    }
  }
  return { edits, files: [...new Set(edits.map((e) => e.path ?? e.absPath))], server }
}
export async function lspRenameApply(root, edits, confirm) {
  if (confirm !== true) throw new Error('重命名应用需要前端确认')
  const s = await need(root)
  const byFile = new Map()
  for (const e of edits ?? []) {
    if (!e.path) throw new Error(`重命名涉及仓库外文件，拒绝应用：${e.absPath ?? ''}`)
    if (!byFile.has(e.path)) byFile.set(e.path, [])
    byFile.get(e.path).push(e)
  }
  const changed = []
  for (const [rel, list] of byFile) {
    const abs = s.absOf(rel)
    // 已打开文档以内存内容为准（包含未保存改动，确认框已提示），否则读磁盘
    const text = s.docs.get(rel)?.content ?? fs.readFileSync(abs, 'utf8')
    const lines = text.split('\n')
    const offset = (pos) => lines.slice(0, pos.line).reduce((n, l) => n + l.length + 1, 0) + pos.character
    const sorted = [...list].sort((a, b) => offset(b.range.start) - offset(a.range.start))
    let out = text
    for (const e of sorted) out = out.slice(0, offset(e.range.start)) + e.newText + out.slice(offset(e.range.end))
    fs.writeFileSync(abs, out)
    if (s.docs.has(rel)) await s.changeDoc(rel, out)
    changed.push(rel)
  }
  return { changed }
}
export function lspReadExternal(root, absPath) {
  // 只允许读仓库内或本 IDE node_modules 内的文件（跳到类型定义时用），防任意文件读取
  const abs = path.resolve(absPath)
  const allowed = [root, path.join(IDE_ROOT, 'node_modules')].map((b) => path.resolve(b))
  if (!allowed.some((base) => abs === base || abs.startsWith(base + path.sep))) {
    throw new Error('仓库外文件不在允许范围（仅仓库与 IDE 自带 node_modules）')
  }
  return { absPath: abs, content: fs.readFileSync(abs, 'utf8') }
}
export async function lspShutdownAll() { if (session) { await session.stop(); session = null } }

export async function lspDiagnostics(root, rel) {
  const s = await need(root)
  if (rel && !s.docs.has(rel)) {
    const abs = s.absOf(rel)
    if (fs.existsSync(abs)) await s.openDoc(rel, fs.readFileSync(abs, 'utf8'))
  }
  const merge = (entry) => {
    const seen = new Set()
    return [...(entry?.ts ?? []), ...(entry?.vue ?? [])].filter((d) => {
      const k = `${d.range?.start?.line}:${d.range?.start?.character}:${d.range?.end?.line}:${d.range?.end?.character}:${d.message}`
      return seen.has(k) ? false : seen.add(k)
    }).map((d) => ({
      range: d.range, severity: d.severity ?? 1, message: d.message,
      source: d.source ?? 'lsp', code: d.code != null ? String(d.code) : '',
    }))
  }
  if (rel) return { path: rel, diagnostics: merge(s.diagnostics.get(rel)) }
  return { files: [...s.diagnostics.entries()].map(([path, e]) => ({ path, diagnostics: merge(e) })) }
}
export async function lspSignature(root, rel, position) {
  const s = await need(root)
  const { result, server } = await s.query('textDocument/signatureHelp', rel, position,
    { context: { triggerKind: 1, isRetrigger: false } }, { vueFirst: rel.endsWith('.vue') })
  if (!result?.signatures?.length) return { signatures: [], activeSignature: 0, activeParameter: 0, server }
  return {
    signatures: result.signatures.map((sig) => ({
      label: sig.label,
      documentation: typeof sig.documentation === 'string' ? sig.documentation : sig.documentation?.value ?? '',
      parameters: (sig.parameters ?? []).map((pr) => ({
        label: pr.label,
        documentation: typeof pr.documentation === 'string' ? pr.documentation : pr.documentation?.value ?? '',
      })),
    })),
    activeSignature: result.activeSignature ?? 0,
    activeParameter: result.activeParameter ?? 0,
    server,
  }
}
export async function lspInlayHints(root, rel) {
  const s = await need(root)
  if (!s.docs.has(rel)) {
    const abs = s.absOf(rel)
    if (fs.existsSync(abs)) await s.openDoc(rel, fs.readFileSync(abs, 'utf8'))
  }
  const content = s.docs.get(rel)?.content ?? ''
  const lines = content.split('\n')
  const range = { start: { line: 0, character: 0 }, end: { line: lines.length, character: 0 } }
  const params = { textDocument: { uri: uriOf(s.absOf(rel)) }, range }
  const order = rel.endsWith('.vue') ? [s.vue, s.ts] : [s.ts, s.vue]
  for (const client of order) {
    try {
      await client.waitIdle()
      const r = await client.request('textDocument/inlayHint', params)
      if (Array.isArray(r) && r.length) {
        return {
          hints: r.slice(0, 500).map((h) => ({
            position: h.position,
            label: typeof h.label === 'string' ? h.label : (h.label ?? []).map((x) => x.value).join(''),
            kind: h.kind ?? 1, paddingLeft: !!h.paddingLeft, paddingRight: !!h.paddingRight,
          })),
          server: client.name,
        }
      }
    } catch {}
  }
  return { hints: [], server: null }
}
export async function lspCompletionResolve(root, item) {
  const s = await need(root)
  const client = item?.server === 'vue' ? s.vue : s.ts
  // 还原成 LSP CompletionItem 再 resolve（data 是服务端回查详情的钥匙）
  const raw = {
    label: item?.label ?? '', kind: item?.kind, detail: item?.detail,
    documentation: item?.documentation, data: item?.data ?? undefined,
  }
  try {
    const r = await client.request('completionItem/resolve', raw)
    return {
      label: typeof r.label === 'string' ? r.label : item.label,
      detail: r.detail ?? item.detail ?? '',
      documentation: typeof r.documentation === 'string' ? r.documentation : r.documentation?.value ?? item.documentation ?? '',
    }
  } catch {
    return { label: item?.label ?? '', detail: item?.detail ?? '', documentation: item?.documentation ?? '' }
  }
}
