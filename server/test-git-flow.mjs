// 集成测试：在 /tmp 建临时仓库，起真实 sidecar，走真实 HTTP API，断言 git 结果。
// 运行：node server/test-git-flow.mjs
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = 17421
const BASE = `http://127.0.0.1:${PORT}`
const here = path.dirname(fileURLToPath(import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'my-idea-test-'))
const repo = path.join(tmp, 'repo')
const bare = path.join(tmp, 'bare.git')
let passed = 0
function ok(cond, name) {
  if (!cond) throw new Error(`断言失败：${name}`)
  console.log(`  ✓ ${name}`); passed++
}
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), s) }
const read = (p) => fs.readFileSync(path.join(repo, p), 'utf8')
async function api(method, p, body) {
  const r = await fetch(BASE + p, {
    method, headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await r.json()
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status}: ${data.error}`)
  return data
}
const qs = (o) => '?' + new URLSearchParams(o)

fs.mkdirSync(repo)
execFileSync('git', ['init', '-q', '-b', 'main', repo])
execFileSync('git', ['init', '-q', '--bare', bare])
git('config', 'user.email', 'test@my-idea.local'); git('config', 'user.name', 'my-idea test')
git('remote', 'add', 'origin', bare)
const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
write('a.txt', lines.join('\n') + '\n'); write('b.txt', 'b v1\n')
git('add', '.'); git('commit', '-qm', 'init')

const server = spawn(process.execPath, [path.join(here, 'git-server.mjs')], {
  env: { ...process.env, MY_IDEA_GIT_PORT: String(PORT) }, stdio: 'pipe',
})
try {
  for (let i = 0; ; i++) {
    try { await api('GET', '/api/health'); break } catch { if (i > 50) throw new Error('sidecar 起不来'); await new Promise(r => setTimeout(r, 100)) }
  }
  console.log('sidecar 已起，临时仓库', repo)

  // 1) status + 只勾选部分文件提交
  write('a.txt', lines.map((l, i) => i === 0 ? 'line 1 changed' : l).join('\n') + '\n')
  write('b.txt', 'b v2\n'); write('c.txt', 'new file\n')
  let st = await api('GET', '/api/status' + qs({ repo }))
  ok(st.branch === 'main' && st.changes.length === 3, 'status: main 分支 + 3 个改动')
  ok(st.changes.find(c => c.path === 'c.txt').status === '?', 'status: c.txt 未跟踪')
  // 回归（v1.8）：Windows 上 git 返回正斜杠根路径，读文件曾被 safeJoin 前缀校验误杀报「路径越界」，
  // 前端 openNode 又无 catch，表现为点文件右侧不显示。用正斜杠 repo 路径读文件断言内容返回。
  const fwdRepo = repo.split(path.sep).join('/')
  const opened = await api('GET', '/api/file' + qs({ repo: fwdRepo, path: 'a.txt' }))
  ok(opened.content.includes('line 1 changed'), '打开文件: 正斜杠仓库路径读 a.txt 内容返回')
  const openedDiff = await api('GET', '/api/diff' + qs({ repo: fwdRepo, path: 'b.txt' }))
  ok(openedDiff.work.includes('b v2'), '打开 diff: 正斜杠仓库路径 diff 内容返回')
  await api('POST', '/api/commit', { repo, message: 'only a', files: [{ path: 'a.txt' }] })
  ok(git('show', '--name-only', '--format=', 'HEAD') === 'a.txt', '只提交勾选的 a.txt')
  st = await api('GET', '/api/status' + qs({ repo }))
  ok(st.changes.map(c => c.path).sort().join() === 'b.txt,c.txt', '未勾选 b/c 完好保留')
  ok(read('b.txt') === 'b v2\n', 'b.txt 工作区内容未被吞')

  // 2) Amend
  await api('POST', '/api/commit', { repo, message: 'only a (amended)', amend: true, files: [] })
  ok(git('log', '-1', '--format=%s') === 'only a (amended)', 'amend 改提交信息')

  // 3) 部分 hunk 提交：a.txt 两处远距离改动，只提交第一处
  const cur = read('a.txt').split('\n')
  cur[1] = 'line 2 changed'; cur[28] = 'line 29 changed'
  write('a.txt', cur.join('\n'))
  const diff = await api('GET', '/api/diff' + qs({ repo, path: 'a.txt' }))
  ok(diff.hunks.length === 2, `diff 解析出 2 个 hunk（实际 ${diff.hunks.length}）`)
  await api('POST', '/api/commit', { repo, message: 'partial hunk', files: [{ path: 'a.txt', hunks: [0] }] })
  const committed = git('show', 'HEAD:a.txt')
  ok(committed.includes('line 2 changed') && !committed.includes('line 29 changed'), '提交只含选中的 hunk')
  ok(read('a.txt').includes('line 29 changed'), '未选 hunk 留在工作区')
  st = await api('GET', '/api/status' + qs({ repo }))
  ok(st.changes.some(c => c.path === 'a.txt'), 'a.txt 仍显示为改动')

  // 收尾干净工作区并首次 push（建 upstream）
  git('add', '.'); git('commit', '-qm', 'rest')
  let out = await api('GET', '/api/outgoing' + qs({ repo }))
  ok(out.commits.length >= 3, `outgoing 预览 ${out.commits.length} 个 commit`)
  await api('POST', '/api/push', { repo })
  st = await api('GET', '/api/status' + qs({ repo }))
  ok(st.upstream === 'origin/main' && st.ahead === 0, 'push 成功并建立 upstream')

  // 4) 分支新建/checkout + Smart Checkout
  await api('POST', '/api/branch', { repo, name: 'feature/x' })
  st = await api('GET', '/api/status' + qs({ repo }))
  ok(st.branch === 'feature/x', '新建并切到 feature/x')
  write('b.txt', 'b feature\n'); git('add', '.'); git('commit', '-qm', 'feature b')
  await api('POST', '/api/checkout', { repo, branch: 'main' })
  write('b.txt', 'b local dirty\n') // 与 feature/x 的 b.txt 差异重叠
  const need = await api('POST', '/api/checkout', { repo, branch: 'feature/x' })
  ok(need.needsSmart === true && need.overlap.includes('b.txt'), 'checkout 预检给出 Smart Checkout')
  const smart = await api('POST', '/api/checkout', { repo, branch: 'feature/x', smart: true })
  ok(smart.status.branch === 'feature/x', 'smart checkout 切到 feature/x')
  ok(smart.popConflict === true, 'stash pop 冲突被报告（不吞）')
  // 用 Accept Theirs 解掉 pop 冲突（theirs = stash 里的本地改动）
  let conflicts = await api('GET', '/api/conflicts' + qs({ repo }))
  ok(conflicts.conflicts.some(c => c.path === 'b.txt'), '冲突列表含 b.txt')
  await api('POST', '/api/conflict/accept', { repo, path: 'b.txt', side: 'theirs' })
  ok(read('b.txt') === 'b local dirty\n', 'Accept Theirs 恢复本地改动')
  git('add', '.'); git('commit', '-qm', 'keep local b')

  // 5) 真合并冲突 -> 三栏数据 -> resolve -> complete
  await api('POST', '/api/checkout', { repo, branch: 'main' })
  write('b.txt', 'b main version\n'); git('add', '.'); git('commit', '-qm', 'main b')
  const merged = await api('POST', '/api/merge', { repo, branch: 'feature/x' })
  ok(merged.conflict === true && merged.status.state === 'merge', 'merge 冲突进入 merge 状态')
  const conf = await api('GET', '/api/conflict' + qs({ repo, path: 'b.txt' }))
  ok(conf.ours.includes('b main version') && conf.theirs.includes('b local dirty'), '三栏 ours/theirs 正确')
  ok(conf.segments.some(s => s.type === 'conflict'), '冲突块解析正确')
  await api('POST', '/api/conflict/resolve', { repo, path: 'b.txt', content: 'b merged final\n' })
  conflicts = await api('GET', '/api/conflicts' + qs({ repo }))
  ok(conflicts.conflicts.length === 0, 'resolve 后无冲突')
  const done = await api('POST', '/api/merge/complete', { repo })
  ok(done.status.state === 'none' && done.status.changes.length === 0, 'merge commit 完成且工作区干净')
  ok(read('b.txt') === 'b merged final\n', '合并结果落盘')
  ok(git('log', '-1', '--format=%P').split(' ').length === 2, 'HEAD 是双亲 merge commit')


  // 6) v0.5 Log 图谱数据 + 过滤 + commit 文件/diff
  let log = await api('GET', '/api/log' + qs({ repo, limit: '50' }))
  ok(log.commits.length >= 6, `log 返回 ${log.commits.length} 条 commit`)
  ok(log.commits[0].parents.length === 2, 'log 首条 merge commit 双亲（图谱连线数据）')
  ok(log.commits[0].refs.some(r => r.includes('main')), 'log refs 含 main')
  log = await api('GET', '/api/log' + qs({ repo, keyword: 'partial' }))
  ok(log.commits.length === 1 && log.commits[0].subject === 'partial hunk', 'log 关键词过滤')
  log = await api('GET', '/api/log' + qs({ repo, author: 'my-idea test', path: 'b.txt' }))
  ok(log.commits.length >= 3 && log.commits.every(c => c.author === 'my-idea test'), 'log 作者+路径过滤')
  log = await api('GET', '/api/log' + qs({ repo, branch: 'feature/x' }))
  ok(!log.commits.some(c => c.subject === 'main b'), 'log 分支过滤不含 main 独有 commit')
  const mergeHash = git('rev-parse', 'HEAD')
  const cfiles = await api('GET', '/api/log/files' + qs({ repo, hash: mergeHash }))
  ok(cfiles.files.some(f => f.path === 'b.txt'), 'commit 文件清单含 b.txt')
  const cdiff = await api('GET', '/api/log/diff' + qs({ repo, hash: mergeHash, path: 'b.txt' }))
  ok(cdiff.work.includes('b merged final') && cdiff.head.includes('b main version'), 'commit diff 父版/此版正确')

  // 7) cherry-pick / revert / reset / tag / 从 commit 建分支
  git('checkout', '-qb', 'topic'); write('d.txt', 'from topic\n'); git('add', '.'); git('commit', '-qm', 'add d')
  const topicHash = git('rev-parse', 'HEAD')
  await api('POST', '/api/checkout', { repo, branch: 'main' })
  await api('POST', '/api/cherry-pick', { repo, hash: topicHash })
  ok(read('d.txt') === 'from topic\n', 'cherry-pick 落盘')
  await api('POST', '/api/revert', { repo, hash: git('rev-parse', 'HEAD') })
  ok(!fs.existsSync(path.join(repo, 'd.txt')), 'revert 后 d.txt 消失')
  await api('POST', '/api/reset', { repo, rev: 'HEAD~1', mode: 'soft' })
  st = await api('GET', '/api/status' + qs({ repo }))
  ok(st.changes.length > 0, 'reset --soft 后改动回到暂存区')
  let hardRejected = false
  try { await api('POST', '/api/reset', { repo, rev: 'HEAD', mode: 'hard' }) } catch { hardRejected = true }
  ok(hardRejected, 'reset --hard 无确认被拒绝')
  git('reset', '--hard', '-q', 'HEAD')
  await api('POST', '/api/tag', { repo, name: 'v-test', rev: 'HEAD' })
  ok(git('tag', '-l', 'v-test') === 'v-test', '打标签成功')
  await api('POST', '/api/branch', { repo, name: 'from-commit', from: topicHash, checkout: false })
  ok(git('rev-parse', 'from-commit') === topicHash, '从指定 commit 建分支')

  // 8) Update Project：另一个克隆推新 commit，本地 fetch+merge
  git('push', '-q', 'origin', 'main')
  const other = path.join(tmp, 'other')
  execFileSync('git', ['clone', '-q', '-b', 'main', bare, other])
  const ogit = (...args) => execFileSync('git', args, { cwd: other, encoding: 'utf8' }).trim()
  ogit('config', 'user.email', 'other@my-idea.local'); ogit('config', 'user.name', 'other')
  fs.writeFileSync(path.join(other, 'e.txt'), 'from other\n')
  ogit('add', '.'); ogit('commit', '-qm', 'other e'); ogit('push', '-q')
  const upd = await api('POST', '/api/update', { repo, method: 'merge' })
  ok(!upd.conflict && read('e.txt') === 'from other\n', 'Update Project fetch+merge 上游')

  // 9) v1 全局搜索 / 替换 / scripts
  write('src/hello.txt', 'needle one\nneedle two\nother\n')
  write('package.json', JSON.stringify({ name: 'fixture', scripts: {
    hello: 'node -e "console.log(\'hello-from-script\')"',
    dev: 'vite --port 5199',
  } }, null, 2))
  let found = await api('POST', '/api/search', { repo, query: 'needle', regex: false, caseSensitive: false })
  ok(found.matches.length === 2 && found.matches[0].path === 'src/hello.txt', `全局搜索命中 2 处（${found.engine}）`)
  found = await api('POST', '/api/search', { repo, query: 'needle (one|two)', regex: true, caseSensitive: true })
  ok(found.matches.length === 2, '正则搜索命中')
  const rep = await api('POST', '/api/replace', { repo, query: 'needle', replacement: 'pin', regex: false, caseSensitive: false, confirm: true })
  ok(rep.count === 2 && read('src/hello.txt').includes('pin one'), '全局替换 2 处落盘')
  const scripts = await api('GET', '/api/scripts' + qs({ repo }))
  ok(scripts.scripts.hello && scripts.suggestedPorts.includes(5199), 'scripts 列表 + dev 端口探测候选')
  const run = await api('POST', '/api/scripts/run', { repo, name: 'hello' })
  let outRec
  for (let i = 0; i < 50; i++) {
    outRec = await api('GET', '/api/scripts/output?id=' + run.id)
    if (outRec.done) break
    await new Promise(r => setTimeout(r, 200))
  }
  ok(outRec.done && outRec.output.includes('hello-from-script'), 'script 运行输出流式回传')
  let badScript = false
  try { await api('POST', '/api/scripts/run', { repo, name: 'rm -rf /' }) } catch { badScript = true }
  ok(badScript, '非白名单 script 被拒绝')


  // 9.5) v1.6 回滚 + 运行配置参数/子目录
  write('rb.txt', 'original\n')
  await api('POST', '/api/commit', { repo, message: 'rb base', files: [{ path: 'rb.txt' }] })
  write('rb.txt', 'modified\n')
  write('rb-untracked.txt', 'keep me\n')
  let noConfirm = false
  try { await api('POST', '/api/rollback', { repo }) } catch { noConfirm = true }
  ok(noConfirm, '回滚无二次确认被拒绝')
  const rb = await api('POST', '/api/rollback', { repo, confirm: true })
  ok(read('rb.txt') === 'original\n' && rb.restored.includes('rb.txt'), '回滚恢复已跟踪文件改动')
  ok(fs.existsSync(path.join(repo, 'rb-untracked.txt')) && rb.keptUntracked.includes('rb-untracked.txt'), '回滚默认保留未跟踪文件')
  const rb2 = await api('POST', '/api/rollback', { repo, paths: ['rb-untracked.txt'], includeUntracked: true, confirm: true })
  ok(!fs.existsSync(path.join(repo, 'rb-untracked.txt')) && rb2.removedUntracked.length === 1, '勾选后回滚删除未跟踪文件')
  write('package.json', JSON.stringify({ name: 'fixture', scripts: {
    hello: 'node -e "console.log(\'hello-from-script\')"',
    echoargs: 'node -e "console.log(process.argv.slice(1).join(\',\'))" --',
  } }, null, 2))
  write('sub/package.json', JSON.stringify({ name: 'sub', scripts: { subhello: 'node -e "console.log(\'from-sub\')"' } }))
  const runArgs = await api('POST', '/api/scripts/run', { repo, name: 'echoargs', args: '--port 5199' })
  let outArgs
  for (let i = 0; i < 50; i++) {
    outArgs = await api('GET', '/api/scripts/output?id=' + runArgs.id)
    if (outArgs.done) break
    await new Promise(r => setTimeout(r, 200))
  }
  ok(outArgs.done && outArgs.output.includes('--port,5199'), '运行配置追加参数传到 script')
  const subScripts = await api('GET', '/api/scripts' + qs({ repo, cwd: 'sub' }))
  ok(!!subScripts.scripts.subhello, '子目录 package.json scripts 可读')
  let badArgs = false
  try { await api('POST', '/api/scripts/run', { repo, name: 'hello', args: '--port 1 & calc' }) } catch { badArgs = true }
  ok(badArgs, '运行参数 shell 元字符被拒绝')

  // 10) 文件监听 SSE：外部改文件收到事件
  const ac = new AbortController()
  const watchRes = await fetch(`${BASE}/api/watch?repo=${encodeURIComponent(repo)}`, { signal: ac.signal })
  ok(watchRes.ok && (watchRes.headers.get('content-type') || '').includes('text/event-stream'), 'watch SSE 已连接')
  const reader = watchRes.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const readUntil = async (needle, ms = 8000) => {
    const deadline = Date.now() + ms
    while (!buf.includes(needle) && Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise(r => setTimeout(() => r({ done: false, value: undefined }), 500)),
      ])
      if (done) break
      if (value) buf += decoder.decode(value)
    }
    return buf.includes(needle)
  }
  ok(await readUntil('"ready"'), 'watch ready 事件')
  write('src/external.txt', 'ai wrote this\n')
  ok(await readUntil('src/external.txt'), '外部改动事件推送（含路径）')
  ac.abort()

  // 11) v0.6 诊断 / 格式化（先无工具，再放假工具验证解析）
  let diag = await api('POST', '/api/diagnose', { repo })
  ok(diag.tools.length === 0 && diag.message.includes('未检测到'), '无项目工具时明确提示不乱装')
  write('node_modules/typescript/bin/tsc', "console.log('src/hello.txt(1,1): error TS9999: fake diag'); process.exit(2)\n")
  write('node_modules/prettier/bin/prettier.cjs',
    "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(s.toUpperCase()))\n")
  diag = await api('POST', '/api/diagnose', { repo })
  ok(diag.diagnostics.length === 1 && diag.diagnostics[0].path === 'src/hello.txt' && diag.diagnostics[0].line === 1,
    'tsc 诊断解析为文件/行/列')
  const fmt = await api('POST', '/api/format', { repo, path: 'src/hello.txt', content: 'abc\n' })
  ok(fmt.formatted === 'ABC\n', '项目 Prettier 格式化当前内容')

  // 12) v1.9 审计修复回归：懒加载树 / 二进制与大文件保护 / CORS 任意本机端口 / detached HEAD 推送守卫
  write('deep/a/b/c/d/e/f.txt', 'deep\n')
  const repoRes = await api('POST', '/api/repo', { repo })
  const findNode = (ns, path) => { for (const n of ns) { if (n.path === path) return n; const r = findNode(n.children ?? [], path); if (r) return r } }
  const deepDir = findNode(repoRes.tree, 'deep/a/b/c/d')
  ok(deepDir?.truncated === true && deepDir.children.length === 0, '文件树只读浅层，深层目录标 truncated 懒加载')
  const sub = await api('GET', '/api/tree' + qs({ repo, path: 'deep/a/b/c/d' }))
  ok(findNode(sub.tree, 'deep/a/b/c/d/e/f.txt')?.kind === 'file', '展开 truncated 目录可按需读子树')
  write('bin.dat', 'a\0b')
  let binErr = ''
  try { await api('GET', '/api/file' + qs({ repo, path: 'bin.dat' })) } catch (e) { binErr = e.message }
  ok(binErr.includes('二进制'), '二进制文件拒绝打开并明确报错')
  const cors = await fetch(`${BASE}/api/health`, { headers: { origin: 'http://localhost:5173' } })
  ok(cors.headers.get('access-control-allow-origin') === 'http://localhost:5173', 'CORS 放行本机任意 dev 端口')
  const corsBad = await fetch(`${BASE}/api/health`, { headers: { origin: 'https://evil.example.com' } })
  ok(!corsBad.headers.get('access-control-allow-origin'), 'CORS 仍拒绝外部来源')
  git('checkout', '-q', '--detach', 'HEAD')
  let pushErr = ''
  try { await api('POST', '/api/push', { repo }) } catch (e) { pushErr = e.message }
  ok(pushErr.includes('detached HEAD'), 'detached HEAD 推送明确拒绝不拼非法命令')
  git('checkout', '-q', 'main')

  console.log(`\n全部通过：${passed} 项断言`)
} finally {
  server.kill()
  fs.rmSync(tmp, { recursive: true, force: true })
}
