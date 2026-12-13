// my-idea git sidecar：浏览器跑不了 git CLI，先用本地 Node 服务调系统 git。
// 只监听 127.0.0.1；所有 git 命令参数数组执行，禁止拼 shell 字符串。
// API 与未来 Tauri Rust command 一一对应（见 README 平移表），前端只认 src/platform/git.ts。
import http from 'node:http'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  lspStart, lspStatus, lspOpen, lspChange, lspClose, lspStop,
  lspDefinition, lspReferences, lspHover, lspCompletion, lspDiagnostics, lspSignature, lspInlayHints, lspCompletionResolve,
  lspRename, lspRenameApply, lspReadExternal, lspShutdownAll,
} from './lsp.mjs'

const PORT = Number(process.env.MY_IDEA_GIT_PORT || 1421)

function git(repo, args, { input, env } = {}) {
  // 用 spawn 手动关 stdin（execFile 的 input 在部分环境不结束 stdin，会挂死 hash-object --stdin）
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd: repo,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
    })
    const out = [], err = []
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 1, stdout: '', stderr: e.message }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() })
    })
    child.stdin.end(input)
  })
}
async function gitOk(repo, args, opts) {
  const r = await git(repo, args, opts)
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} 失败`).trim())
  return r.stdout
}

// ---------- 仓库与路径校验 ----------
async function repoRoot(repo) {
  if (!repo || typeof repo !== 'string') throw new Error('缺少仓库路径')
  const r = await git(repo, ['rev-parse', '--show-toplevel'])
  if (r.code !== 0) throw new Error(`不是 git 仓库：${repo}`)
  // Windows 上 git 返回正斜杠路径（D:/main/repo），必须规范化成本机分隔符，
  // 否则 safeJoin 的前缀校验（root + path.sep）永远不匹配，读文件全报「路径越界」
  return path.resolve(r.stdout.trim())
}
function safeJoin(root, rel) {
  const base = path.resolve(root) // 规范化分隔符，防正/反斜杠混写时前缀校验误杀
  const abs = path.resolve(base, rel)
  if (abs !== base && !abs.startsWith(base + path.sep)) throw new Error(`路径越界：${rel}`)
  return abs
}
async function hasHead(root) {
  return (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0
}
async function gitState(root) {
  const p = async (name) => (await gitOk(root, ['rev-parse', '--git-path', name])).trim()
  const exists = async (name) => fs.existsSync(path.resolve(root, await p(name)))
  if (await exists('MERGE_HEAD')) return 'merge'
  if ((await exists('rebase-merge')) || (await exists('rebase-apply'))) return 'rebase'
  if (await exists('CHERRY_PICK_HEAD')) return 'cherry-pick'
  return 'none'
}

// ---------- status ----------
const CONFLICT_XY = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
async function getStatus(root) {
  const out = await gitOk(root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'])
  const parts = out.split('\0')
  const info = { root, branch: '', upstream: '', ahead: 0, behind: 0, state: await gitState(root), changes: [] }
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]
    if (!line) continue
    if (line.startsWith('# branch.head ')) info.branch = line.slice(14)
    else if (line.startsWith('# branch.upstream ')) info.upstream = line.slice(18)
    else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+) -(\d+)/)
      if (m) { info.ahead = +m[1]; info.behind = +m[2] }
    } else if (line.startsWith('? ')) {
      info.changes.push({ path: line.slice(2), status: '?', xy: '??', conflict: false })
    } else if (line.startsWith('u ')) {
      const f = line.split(' ')
      info.changes.push({ path: f.slice(10).join(' '), status: '!', xy: f[1], conflict: true })
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const f = line.split(' ')
      const xy = f[1]
      const isRename = line[0] === '2'
      const p = f.slice(isRename ? 9 : 8).join(' ')
      const origPath = isRename ? parts[++i] : undefined
      const letter = CONFLICT_XY.has(xy) ? '!' : (xy[1] !== '.' ? xy[1] : xy[0])
      info.changes.push({ path: p, origPath, status: letter, xy, conflict: CONFLICT_XY.has(xy) })
    }
  }
  return info
}

// ---------- diff 与 hunk ----------
function parseHunks(diffText) {
  const hunks = []
  let cur = null
  for (const line of diffText.split('\n')) {
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/)
    if (m) {
      cur = {
        id: hunks.length, header: line,
        oldStart: +m[1], oldCount: m[2] === undefined ? 1 : +m[2],
        newStart: +m[3], newCount: m[4] === undefined ? 1 : +m[4],
        lines: [],
      }
      hunks.push(cur)
    } else if (cur && (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-') || line.startsWith('\\'))) {
      cur.lines.push(line)
    }
  }
  return hunks
}
// 用 HEAD 内容 + 选中 hunk 拼出要提交的内容；未选 hunk 保留 HEAD 原样
function applyHunks(headText, hunks, selected) {
  const headLines = headText === '' ? [] : headText.replace(/\n$/, '').split('\n')
  const out = []
  let pos = 0 // 已消费的 HEAD 行数
  for (const h of hunks) {
    const startIdx = h.oldCount === 0 ? h.oldStart : h.oldStart - 1
    while (pos < startIdx) out.push(headLines[pos++])
    const take = selected.has(h.id)
    for (const line of h.lines) {
      if (line.startsWith('\\')) continue
      const tag = line[0], text = line.slice(1)
      if (tag === ' ') out.push(text)
      else if (tag === '-' && !take) out.push(text)
      else if (tag === '+' && take) out.push(text)
    }
    pos = startIdx + h.oldCount
  }
  while (pos < headLines.length) out.push(headLines[pos++])
  return out.length ? out.join('\n') + '\n' : ''
}
async function headContent(root, p) {
  const r = await git(root, ['show', `HEAD:${p}`])
  return r.code === 0 ? r.stdout : null
}
async function getDiff(root, p) {
  const st = await getStatus(root)
  const change = st.changes.find((c) => c.path === p)
  const abs = safeJoin(root, p)
  const work = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : ''
  const head = (await headContent(root, p)) ?? ''
  if (change?.status === '?') {
    const lines = work === '' ? [] : work.replace(/\n$/, '').split('\n')
    return {
      path: p, head: '', work, binary: false, untracked: true,
      hunks: lines.length ? [{ id: 0, header: `@@ -0,0 +1,${lines.length} @@`, oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length, lines: lines.map((l) => '+' + l) }] : [],
    }
  }
  const numstat = await gitOk(root, ['diff', 'HEAD', '--numstat', '-z', '--', p])
  const binary = numstat.startsWith('-\t-\t')
  if (binary) return { path: p, head: '', work: '', binary: true, hunks: [] }
  const diffText = await gitOk(root, ['diff', 'HEAD', '--no-color', '--', p])
  return { path: p, head, work, binary: false, hunks: parseHunks(diffText) }
}

// ---------- 提交（临时索引，不碰真实暂存区；git commit 跑 hooks） ----------
async function commitChanges(root, { message, amend = false, files = [] }) {
  if (!message?.trim()) throw new Error('提交信息不能为空')
  const st = await getStatus(root)
  if (st.changes.some((c) => c.conflict)) throw new Error('有未解决冲突，先处理冲突再提交')
  const byPath = new Map(st.changes.map((c) => [c.path, c]))
  for (const f of files) if (!byPath.has(f.path)) throw new Error(`文件不在改动列表：${f.path}`)
  if (!files.length && !amend) throw new Error('没有勾选任何文件')

  const tmpIndex = path.join(os.tmpdir(), `my-idea-index-${process.pid}-${Date.now()}`)
  const env = { GIT_INDEX_FILE: tmpIndex }
  try {
    if (await hasHead(root)) await gitOk(root, ['read-tree', 'HEAD'], { env })
    else await gitOk(root, ['read-tree', '--empty'], { env })

    for (const f of files) {
      const change = byPath.get(f.path)
      const abs = safeJoin(root, f.path)
      const allHunks = !f.hunks // null/undefined = 整文件
      if (change.origPath) await git(root, ['update-index', '--force-remove', '--', change.origPath], { env })
      if (allHunks && !fs.existsSync(abs)) {
        await gitOk(root, ['update-index', '--force-remove', '--', f.path], { env })
        continue
      }
      let content
      if (allHunks) {
        content = fs.readFileSync(abs) // Buffer，二进制也走这里
      } else {
        const d = await getDiff(root, f.path)
        if (d.binary) throw new Error(`二进制文件不能部分提交：${f.path}`)
        content = applyHunks(d.head, d.hunks, new Set(f.hunks))
        if (content === '' && !fs.existsSync(abs) && f.hunks.length === d.hunks.length) {
          await gitOk(root, ['update-index', '--force-remove', '--', f.path], { env })
          continue
        }
      }
      const blob = (await gitOk(root, ['hash-object', '-w', '--stdin'], { input: content })).trim()
      let mode = '100644'
      const ls = await git(root, ['ls-tree', 'HEAD', '--', f.path])
      if (ls.code === 0 && ls.stdout) mode = ls.stdout.split(' ')[0]
      else if (fs.existsSync(abs) && (fs.statSync(abs).mode & 0o111)) mode = '100755'
      await gitOk(root, ['update-index', '--add', '--cacheinfo', `${mode},${blob},${f.path}`], { env })
    }

    const args = ['commit', '-m', message]
    if (amend) args.push('--amend')
    const r = await git(root, args, { env })
    if (r.code !== 0) throw new Error((r.stderr + r.stdout).trim() || '提交失败')
  } finally {
    fs.rmSync(tmpIndex, { force: true })
  }
  // 同步真实索引中已提交路径到新 HEAD，未勾选改动留在工作区（显示为未暂存）
  const paths = files.flatMap((f) => [f.path, byPath.get(f.path)?.origPath].filter(Boolean))
  if (paths.length) await git(root, ['reset', '-q', 'HEAD', '--', ...paths])
  const hash = (await gitOk(root, ['rev-parse', '--short', 'HEAD'])).trim()
  return { hash, status: await getStatus(root) }
}

async function outgoing(root) {
  const st = await getStatus(root)
  const range = st.upstream ? `${st.upstream}..HEAD` : 'HEAD --not --remotes'
  const args = ['log', '--format=%h%x00%s%x00%an', ...(st.upstream ? [range] : ['HEAD', '--not', '--remotes'])]
  const out = await git(root, args)
  const commits = out.code === 0 && out.stdout.trim()
    ? out.stdout.trim().split('\n').map((l) => { const [hash, subject, author] = l.split('\0'); return { hash, subject, author } })
    : []
  return { upstream: st.upstream, branch: st.branch, commits }
}
async function push(root) {
  const st = await getStatus(root)
  if (!st.branch || st.branch.startsWith('(')) throw new Error('当前是 detached HEAD，没有分支可推送；先建分支再推送')
  const args = st.upstream ? ['push'] : ['push', '-u', 'origin', st.branch]
  const r = await git(root, args)
  if (r.code !== 0) throw new Error((r.stderr + r.stdout).trim() || '推送失败')
  return { output: (r.stderr + r.stdout).trim(), status: await getStatus(root) }
}

// ---------- 分支 ----------

// ---------- 回滚（丢弃工作区改动，WebStorm Rollback） ----------
// 默认只回滚已跟踪文件（restore --staged --worktree 从 HEAD 恢复，新增已暂存文件会被删除）；
// 未跟踪文件只有 includeUntracked=true 才删除。必须 confirm=true，冲突文件拒绝（先走合并流程）。
async function rollback(root, { paths, includeUntracked = false, confirm = false } = {}) {
  if (!confirm) throw new Error('回滚需要二次确认')
  const st = await getStatus(root)
  let selected = st.changes
  if (Array.isArray(paths) && paths.length) {
    const wanted = new Set(paths.map((x) => {
      if (typeof x !== 'string' || !x) throw new Error('回滚路径不合法')
      safeJoin(root, x)
      return x
    }))
    selected = st.changes.filter((c) => wanted.has(c.path))
    const missing = [...wanted].filter((x) => !selected.some((c) => c.path === x))
    if (missing.length) throw new Error(`这些文件没有可回滚的改动：${missing.join(', ')}`)
  }
  const conflicted = selected.filter((c) => c.conflict)
  if (conflicted.length) throw new Error(`冲突文件不能回滚，先解决冲突：${conflicted.map((c) => c.path).join(', ')}`)
  const tracked = selected.filter((c) => c.status !== '?')
  const untracked = selected.filter((c) => c.status === '?')
  const restored = []
  if (tracked.length) {
    const args = tracked.flatMap((c) => [c.path, c.origPath].filter(Boolean))
    await gitOk(root, ['restore', '--staged', '--worktree', '--', ...args])
    restored.push(...tracked.map((c) => c.path))
  }
  const removedUntracked = []
  if (includeUntracked) {
    for (const c of untracked) {
      fs.rmSync(safeJoin(root, c.path), { force: true })
      removedUntracked.push(c.path)
    }
  }
  return { restored, removedUntracked, keptUntracked: includeUntracked ? [] : untracked.map((c) => c.path), status: await getStatus(root) }
}

async function listBranches(root) {
  const out = await gitOk(root, ['for-each-ref', '--format=%(refname)%00%(refname:short)%00%(HEAD)', 'refs/heads', 'refs/remotes'])
  const local = [], remote = []
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref, short, head] = line.split('\0')
    if (ref.startsWith('refs/heads/')) local.push({ name: short, current: head === '*' })
    else if (!short.endsWith('/HEAD')) remote.push({ name: short, current: false })
  }
  return { local, remote, branch: (await getStatus(root)).branch }
}
async function checkout(root, branch, smart = false) {
  const { local, remote } = await listBranches(root)
  const isLocal = local.some((b) => b.name === branch)
  const isRemote = remote.some((b) => b.name === branch)
  if (!isLocal && !isRemote) throw new Error(`分支不存在：${branch}`)
  const target = isLocal ? branch : branch.split('/').slice(1).join('/')
  const checkoutArgs = isLocal ? ['checkout', branch] : ['checkout', '-b', target, '--track', branch]

  // 预检：脏文件与目标分支差异重叠 = 直接 checkout 会冲突
  const st = await getStatus(root)
  const dirty = st.changes.filter((c) => c.status !== '?').map((c) => c.path)
  let overlap = []
  if (dirty.length && (await hasHead(root))) {
    const diff = await git(root, ['diff', '--name-only', '-z', `HEAD..${branch}`])
    if (diff.code === 0) {
      const changed = new Set(diff.stdout.split('\0').filter(Boolean))
      overlap = dirty.filter((p) => changed.has(p))
    }
  }
  if (overlap.length && !smart) return { needsSmart: true, overlap, status: st }

  let stashed = false
  if (overlap.length && smart) {
    await gitOk(root, ['stash', 'push', '--include-untracked', '-m', 'my-idea smart checkout'])
    stashed = true
  }
  const r = await git(root, checkoutArgs)
  if (r.code !== 0) {
    if (stashed) await git(root, ['stash', 'pop'])
    throw new Error((r.stderr + r.stdout).trim())
  }
  let popConflict = false
  if (stashed) {
    const pop = await git(root, ['stash', 'pop'])
    popConflict = pop.code !== 0
  }
  return { needsSmart: false, popConflict, status: await getStatus(root) }
}
async function newBranch(root, name, doCheckout = true, from) {
  const check = await git(root, ['check-ref-format', '--branch', name])
  if (check.code !== 0) throw new Error(`分支名不合法：${name}`)
  const start = from ? [await validRev(root, from)] : []
  await gitOk(root, doCheckout ? ['checkout', '-b', name, ...start] : ['branch', name, ...start])
  return { branches: await listBranches(root), status: await getStatus(root) }
}
async function mergeBranch(root, branch) {
  const { local, remote } = await listBranches(root)
  if (![...local, ...remote].some((b) => b.name === branch)) throw new Error(`分支不存在：${branch}`)
  const r = await git(root, ['merge', '--no-edit', branch])
  const status = await getStatus(root)
  if (r.code !== 0 && !status.changes.some((c) => c.conflict)) {
    throw new Error((r.stderr + r.stdout).trim() || '合并失败')
  }
  return { conflict: status.changes.some((c) => c.conflict), output: (r.stdout + r.stderr).trim(), status }
}

// ---------- 三方合并 ----------
async function listConflicts(root) {
  const st = await getStatus(root)
  const conflicts = []
  for (const c of st.changes.filter((x) => x.conflict)) {
    const numstat = await git(root, ['diff', '--numstat', '-z', '--', c.path])
    conflicts.push({ path: c.path, binary: numstat.stdout.startsWith('-\t-\t') })
  }
  return { state: st.state, conflicts, status: st }
}
function parseConflictSegments(text) {
  const segments = []
  const lines = text.split('\n')
  let common = [], cur = null, side = null
  const flushCommon = () => { if (common.length) { segments.push({ type: 'common', text: common.join('\n') }); common = [] } }
  for (const line of lines) {
    if (line.startsWith('<<<<<<<')) { flushCommon(); cur = { type: 'conflict', ours: [], theirs: [], base: [] }; side = 'ours' }
    else if (cur && line.startsWith('|||||||')) side = 'base'
    else if (cur && line.startsWith('=======')) side = 'theirs'
    else if (cur && line.startsWith('>>>>>>>')) {
      segments.push({ type: 'conflict', ours: cur.ours.join('\n'), theirs: cur.theirs.join('\n'), base: cur.base.join('\n') })
      cur = null; side = null
    } else if (cur) cur[side].push(line)
    else common.push(line)
  }
  flushCommon()
  return segments
}
async function getConflict(root, p) {
  const abs = safeJoin(root, p)
  const stage = async (n) => {
    const r = await git(root, ['show', `:${n}:${p}`])
    return r.code === 0 ? r.stdout : ''
  }
  const [base, ours, theirs] = [await stage(1), await stage(2), await stage(3)]
  const work = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : ''
  const numstat = await git(root, ['diff', '--numstat', '-z', '--', p])
  const binary = numstat.stdout.startsWith('-\t-\t')
  return { path: p, base, ours, theirs, work, binary, segments: binary ? [] : parseConflictSegments(work) }
}
async function acceptSide(root, p, side) {
  if (!['ours', 'theirs'].includes(side)) throw new Error('side 只能是 ours/theirs')
  safeJoin(root, p)
  await gitOk(root, ['checkout', `--${side}`, '--', p])
  await gitOk(root, ['add', '--', p])
  return listConflicts(root)
}
async function resolveConflict(root, p, content) {
  fs.writeFileSync(safeJoin(root, p), content)
  await gitOk(root, ['add', '--', p])
  return listConflicts(root)
}
async function completeMerge(root, message) {
  const state = await gitState(root)
  const st = await getStatus(root)
  if (st.changes.some((c) => c.conflict)) throw new Error('还有未解决冲突')
  if (state === 'merge') {
    const r = await git(root, message ? ['commit', '-m', message] : ['commit', '--no-edit'])
    if (r.code !== 0) throw new Error((r.stderr + r.stdout).trim())
  } else if (state === 'rebase') {
    const r = await git(root, ['rebase', '--continue'], { env: { GIT_EDITOR: 'true' } })
    if (r.code !== 0 && !(await getStatus(root)).changes.some((c) => c.conflict)) {
      throw new Error((r.stderr + r.stdout).trim())
    }
  } else if (state === 'cherry-pick') {
    const r = await git(root, ['cherry-pick', '--continue'], { env: { GIT_EDITOR: 'true' } })
    if (r.code !== 0) throw new Error((r.stderr + r.stdout).trim())
  } else throw new Error('当前不在 merge/rebase 状态')
  return { status: await getStatus(root), conflicts: await listConflicts(root) }
}


// ---------- v0.5 Log 图谱 ----------
function validHash(h) { return /^[0-9a-f]{4,64}$/i.test(h || '') }
async function validRev(root, rev) {
  if (!rev || /[\s;|&$`\\]/.test(rev)) throw new Error(`不合法的 revision：${rev}`)
  const r = await git(root, ['rev-parse', '--verify', '-q', `${rev}^{commit}`])
  if (r.code !== 0) throw new Error(`revision 不存在：${rev}`)
  return r.stdout.trim()
}
async function getLog(root, q) {
  const limit = Math.min(500, Math.max(1, Number(q.get('limit') || 100)))
  const skip = Math.max(0, Number(q.get('skip') || 0))
  const args = ['log', '--date-order', `--max-count=${limit}`, `--skip=${skip}`,
    '--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%D%x1e']
  const branch = q.get('branch')
  if (branch) { await validRev(root, branch); args.push(branch) } else args.push('--all')
  if (q.get('author')) args.push(`--author=${q.get('author')}`)
  if (q.get('keyword')) args.push(`--grep=${q.get('keyword')}`, '-i')
  if (q.get('path')) { safeJoin(root, q.get('path')); args.push('--', q.get('path')) }
  const out = await git(root, args)
  if (out.code !== 0) {
    if (/does not have any commits|unknown revision.*HEAD/i.test(out.stderr)) return { commits: [], limit, skip }
    throw new Error((out.stderr || out.stdout).trim())
  }
  const commits = out.stdout.split('\x1e').map(x => x.trim()).filter(Boolean).map(rec => {
    const [hash, parents, author, email, date, subject, refs] = rec.split('\0')
    return { hash, parents: parents ? parents.split(' ') : [], author, email, date, subject,
      refs: refs ? refs.split(', ').filter(Boolean) : [] }
  })
  return { commits, limit, skip }
}
async function commitFiles(root, hash) {
  const full = await validRev(root, hash)
  const parents = (await gitOk(root, ['show', '-s', '--format=%P', full])).trim().split(' ').filter(Boolean)
  const args = parents.length
    ? ['diff', '--name-status', '-z', parents[0], full]
    : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', full]
  const out = await gitOk(root, args)
  const parts = out.split('\0').filter(Boolean)
  const files = []
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i]
    if (/^[RC]/.test(status)) files.push({ status: status[0], origPath: parts[++i], path: parts[++i] })
    else files.push({ status, path: parts[++i] })
  }
  return { hash: full, parents, files }
}
async function commitDiff(root, hash, p) {
  const full = await validRev(root, hash)
  safeJoin(root, p)
  const parents = (await gitOk(root, ['show', '-s', '--format=%P', full])).trim().split(' ').filter(Boolean)
  const show = async (rev) => { const r = await git(root, ['show', `${rev}:${p}`]); return r.code === 0 ? r.stdout : '' }
  const head = parents.length ? await show(parents[0]) : ''
  const work = await show(full)
  const binary = head.includes('\0') || work.includes('\0')
  return { path: p, head: binary ? '' : head, work: binary ? '' : work, binary, hunks: [],
    headLabel: parents.length ? parents[0].slice(0, 7) : '(无父提交)', workLabel: full.slice(0, 7) }
}
async function cherryPick(root, hash) {
  const full = await validRev(root, hash)
  const r = await git(root, ['cherry-pick', full])
  const status = await getStatus(root)
  if (r.code !== 0 && !status.changes.some(c => c.conflict)) throw new Error((r.stderr + r.stdout).trim())
  return { conflict: status.changes.some(c => c.conflict), output: (r.stdout + r.stderr).trim(), status }
}
async function revertCommit(root, hash) {
  const full = await validRev(root, hash)
  const parents = (await gitOk(root, ['show', '-s', '--format=%P', full])).trim().split(' ').filter(Boolean)
  const args = ['revert', '--no-edit']
  if (parents.length > 1) args.push('-m', '1')
  args.push(full)
  const r = await git(root, args)
  const status = await getStatus(root)
  if (r.code !== 0 && !status.changes.some(c => c.conflict)) throw new Error((r.stderr + r.stdout).trim())
  return { conflict: status.changes.some(c => c.conflict), output: (r.stdout + r.stderr).trim(), status }
}
async function resetTo(root, rev, mode, confirmHard) {
  if (!['soft', 'mixed', 'hard'].includes(mode)) throw new Error('reset 模式只能是 soft/mixed/hard')
  if (mode === 'hard' && confirmHard !== true) throw new Error('reset --hard 会丢弃工作区改动，需要二次确认')
  const full = await validRev(root, rev || 'HEAD')
  await gitOk(root, ['reset', `--${mode}`, full])
  return { status: await getStatus(root) }
}
async function newTag(root, name, rev) {
  const check = await git(root, ['check-ref-format', `refs/tags/${name}`])
  if (check.code !== 0 || !name) throw new Error(`标签名不合法：${name}`)
  const full = await validRev(root, rev || 'HEAD')
  await gitOk(root, ['tag', name, full])
  return { ok: true, name, hash: full }
}
async function updateProject(root, method = 'merge') {
  const st = await getStatus(root)
  if (!st.upstream) throw new Error('当前分支没有 upstream，先推送建立 upstream 再 Update Project')
  const fetch = await git(root, ['fetch'])
  if (fetch.code !== 0) throw new Error((fetch.stderr + fetch.stdout).trim() || 'fetch 失败')
  if (!['merge', 'rebase'].includes(method)) throw new Error('Update 方式只能是 merge/rebase')
  const r = method === 'merge'
    ? await git(root, ['merge', '--no-edit', st.upstream])
    : await git(root, ['rebase', st.upstream])
  const status = await getStatus(root)
  if (r.code !== 0 && !status.changes.some(c => c.conflict)) throw new Error((r.stderr + r.stdout).trim() || 'Update 失败')
  return { conflict: status.changes.some(c => c.conflict), output: (r.stdout + r.stderr).trim(), status }
}

// ---------- 通用本地命令（诊断/格式化/搜索工具，参数数组） ----------
function runCmd(cmd, args, { cwd, input, timeout = 120_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', CI: '1' } })
    const out = [], err = []
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.stdout.on('data', d => out.push(d)); child.stderr.on('data', d => err.push(d))
    child.on('error', e => { clearTimeout(timer); resolve({ code: 1, stdout: '', stderr: e.message, spawnError: e.code }) })
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }) })
    child.stdin.end(input)
  })
}
function toolEntry(root, candidates) {
  for (const rel of candidates) {
    const abs = path.join(root, rel)
    if (fs.existsSync(abs)) return abs
  }
  return null
}
function parseDiagnostics(text, root) {
  const diags = []
  for (const line of text.split('\n')) {
    let m = line.match(/^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+:\s*)?(.*)$/)
    if (m) { diags.push({ path: path.relative(root, path.resolve(root, m[1])).split(path.sep).join('/'), line: +m[2], column: +m[3], severity: m[4], message: (m[5] || '') + m[6] }); continue }
    m = line.match(/^(.+?):(\d+):(\d+):\s+(.*)$/)
    if (m && !line.startsWith('http')) diags.push({ path: path.relative(root, path.resolve(root, m[1])).split(path.sep).join('/'), line: +m[2], column: +m[3], severity: /error/i.test(m[4]) ? 'error' : 'warning', message: m[4] })
  }
  return diags
}
async function diagnose(root) {
  const tools = []
  const diagnostics = []
  const vueTsc = toolEntry(root, ['node_modules/vue-tsc/bin/vue-tsc.js'])
  const tsc = toolEntry(root, ['node_modules/typescript/bin/tsc'])
  const eslint = toolEntry(root, ['node_modules/eslint/bin/eslint.js'])
  const typeTool = vueTsc ? { name: 'vue-tsc', entry: vueTsc } : tsc ? { name: 'tsc', entry: tsc } : null
  if (typeTool) {
    const r = await runCmd(process.execPath, [typeTool.entry, '--noEmit', '--pretty', 'false'], { cwd: root })
    tools.push({ name: typeTool.name, code: r.code })
    diagnostics.push(...parseDiagnostics(r.stdout + '\n' + r.stderr, root).map(d => ({ ...d, source: typeTool.name })))
  }
  if (eslint) {
    const r = await runCmd(process.execPath, [eslint, '.', '--format', 'unix', '--no-error-on-unmatched-pattern'], { cwd: root })
    tools.push({ name: 'eslint', code: r.code })
    diagnostics.push(...parseDiagnostics(r.stdout + '\n' + r.stderr, root).map(d => ({ ...d, source: 'eslint' })))
  }
  return { tools, diagnostics,
    message: tools.length ? `已运行 ${tools.map(t => t.name).join(' + ')}，${diagnostics.length} 条诊断`
      : '未检测到项目自带的 vue-tsc/tsc/eslint（node_modules 里没有），不自动安装；装好后点重新诊断' }
}
async function formatFile(root, p, content) {
  safeJoin(root, p)
  const prettier = toolEntry(root, ['node_modules/prettier/bin/prettier.cjs', 'node_modules/prettier/bin-prettier.js'])
  if (!prettier) return { formatted: null, message: '项目未装 Prettier，已回退 Monaco 内置格式化' }
  const r = await runCmd(process.execPath, [prettier, '--stdin-filepath', p], { cwd: root, input: content, timeout: 30_000 })
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || 'Prettier 格式化失败')
  return { formatted: r.stdout, message: '已用项目 Prettier 格式化' }
}

// ---------- v1 全局搜索 / 替换 ----------
function searchRegex(query, regex, caseSensitive) {
  const src = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(src, caseSensitive ? 'g' : 'gi')
}
async function searchFiles(root, { query, regex = false, caseSensitive = false }) {
  if (!query) throw new Error('搜索关键词不能为空')
  try { searchRegex(query, regex, caseSensitive) } catch (e) { throw new Error(`正则不合法：${e.message}`) }
  const rgArgs = ['--json', '--line-number', '--max-count', '50']
  if (!regex) rgArgs.push('-F')
  if (!caseSensitive) rgArgs.push('-i')
  rgArgs.push('--', query, '.')
  const rg = await runCmd('rg', rgArgs, { cwd: root, timeout: 60_000 })
  const matches = []
  if (!rg.spawnError) {
    for (const line of rg.stdout.split('\n').filter(Boolean)) {
      let ev; try { ev = JSON.parse(line) } catch { continue }
      if (ev.type !== 'match') continue
      const p = ev.data.path.text.replace(/^\.\//, '').split('\\').join('/')
      for (const sm of ev.data.submatches) {
        matches.push({ path: p, line: ev.data.line_number, column: sm.start + 1,
          text: ev.data.lines.text.replace(/\n$/, ''), match: sm.match.text })
        if (matches.length >= 500) break
      }
      if (matches.length >= 500) break
    }
    return { engine: 'ripgrep', matches, total: matches.length, truncated: matches.length >= 500 }
  }
  const grepArgs = ['grep', '-n', '-I', regex ? '-E' : '-F']
  if (!caseSensitive) grepArgs.push('-i')
  grepArgs.push('-e', query, '--', '.')
  const r = await git(root, grepArgs)
  if (r.code > 1) throw new Error((r.stderr || r.stdout).trim())
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const m = line.match(/^(.+?):(\d+):(.*)$/)
    if (m) matches.push({ path: m[1], line: +m[2], column: 1, text: m[3], match: query })
    if (matches.length >= 500) break
  }
  return { engine: 'git grep', matches, total: matches.length, truncated: matches.length >= 500 }
}
async function replaceAll(root, opts) {
  if (opts.confirm !== true) throw new Error('全局替换需要先预览并确认')
  const found = await searchFiles(root, opts)
  const files = [...new Set(found.matches.map(m => m.path))]
  const re = searchRegex(opts.query, opts.regex, opts.caseSensitive)
  let count = 0; const changed = []
  for (const p of files) {
    const abs = safeJoin(root, p)
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue
    const buf = fs.readFileSync(abs)
    if (buf.includes(0)) continue
    const before = buf.toString('utf8')
    let n = 0
    const after = before.replace(re, () => { n++; return opts.replacement ?? '' })
    if (n && after !== before) { fs.writeFileSync(abs, after); count += n; changed.push({ path: p, count: n }) }
  }
  return { count, files: changed, status: await getStatus(root) }
}

// ---------- v1 npm scripts ----------
function readPackage(root, sub = '') {
  const dir = sub ? safeJoin(root, sub) : root
  const p = path.join(dir, 'package.json')
  if (!fs.existsSync(p)) return { scripts: {}, suggestedPorts: [] }
  const pkg = JSON.parse(fs.readFileSync(p, 'utf8'))
  const scripts = pkg.scripts || {}
  const ports = new Set()
  for (const v of Object.values(scripts)) {
    for (const m of String(v).matchAll(/--port[= ](\d{2,5})|PORT=(\d{2,5})/g)) ports.add(Number(m[1] || m[2]))
  }
  for (const p2 of [5173, 8080, 3000, 1420]) ports.add(p2)
  return { scripts, suggestedPorts: [...ports] }
}
// 杀进程树：Windows 上 npm 经 cmd.exe 拉起，只 kill 直接子进程会留孤儿 dev server 占端口
function killTree(child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
  }
}
function killAllScripts() { for (const rec of scriptProcs.values()) if (!rec.done) killTree(rec.child) }
const scriptProcs = new Map()
let scriptSeq = 0
function parseScriptArgs(args) {
  if (!args) return []
  if (typeof args !== 'string' || args.length > 500) throw new Error('运行参数不合法')
  const tokens = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(args))) tokens.push(m[1] ?? m[2] ?? m[3])
  // Windows 走 cmd.exe，拒绝 shell 元字符防注入；常见 --port 5173 / --flag=value 都放行
  for (const t of tokens) {
    if (!/^[\w@+=:,./\\-]+$/.test(t)) throw new Error(`运行参数含不允许的字符：${t}`)
  }
  return tokens
}
function runScript(root, name, { args = '', cwd = '' } = {}) {
  const dir = cwd ? safeJoin(root, cwd) : root
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`工作目录不存在：${cwd}`)
  const { scripts } = readPackage(root, cwd)
  if (!Object.hasOwn(scripts, name)) throw new Error(`script 不在 ${cwd || '根目录'} package.json 白名单：${name}`)
  if (!/^[\w:.-]+$/.test(name)) throw new Error(`script 名不合法：${name}`)
  const extra = parseScriptArgs(args)
  const id = String(++scriptSeq)
  const isWin = process.platform === 'win32'
  const npmArgs = ['run', name, ...(extra.length ? ['--', ...extra] : [])]
  // Windows 上 npm 是 .cmd，Node 不能无 shell 直接 spawn；用 cmd.exe 固定参数，name/args 已白名单+字符校验
  const child = isWin
    ? spawn('cmd.exe', ['/d', '/s', '/c', 'npm', ...npmArgs], { cwd: dir, env: { ...process.env, CI: '1' } })
    : spawn('npm', npmArgs, { cwd: dir, env: { ...process.env, CI: '1' }, detached: true })
  const rec = { id, name, child, output: '', done: false, code: null }
  const append = d => { rec.output = (rec.output + d.toString()).slice(-100_000) }
  child.stdout.on('data', append); child.stderr.on('data', append)
  child.on('error', e => { rec.output += `\n[启动失败] ${e.message}\n`; rec.done = true; rec.code = 1 })
  child.on('close', code => { rec.done = true; rec.code = code })
  scriptProcs.set(id, rec)
  return { id, name, command: scripts[name], args, cwd }
}
async function probePorts(root, ports) {
  const list = ports?.length ? ports : readPackage(root).suggestedPorts
  const results = []
  for (const port of list.slice(0, 8)) {
    let reachable = false
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(700) })
      reachable = r.status < 500
    } catch { reachable = false }
    results.push({ port, reachable, url: `http://localhost:${port}` })
  }
  return { results }
}

// ---------- 文件树 / 读写（repo 路径模式，替代浏览器句柄） ----------
const IGNORED = new Set(['node_modules', '.git', 'dist', '.idea'])
// 懒加载：只读浅层（默认 4 层）+ 节点预算，大仓库打开不再全量递归卡首屏；
// 更深目录标 truncated，前端展开时走 /api/tree?path= 再读。无权限目录跳过不整树报错。
function readTree(root, rel = '', depth = 0, budget = { left: 20000 }) {
  let entries
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }) }
  catch { return [] }
  const nodes = []
  for (const e of entries) {
    if (IGNORED.has(e.name) || budget.left-- <= 0) continue
    const p = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (depth >= 4) nodes.push({ name: e.name, path: p, kind: 'directory', children: [], truncated: true })
      else nodes.push({ name: e.name, path: p, kind: 'directory', children: readTree(root, p, depth + 1, budget) })
    } else nodes.push({ name: e.name, path: p, kind: 'file' })
  }
  return nodes.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1))
}

// ---------- HTTP ----------
const routes = {
  'GET /api/health': async () => ({ ok: true, service: 'my-idea-git-sidecar' }),
  'POST /api/repo': async (b) => { const root = await repoRoot(b.repo); const [status, tree] = await Promise.all([getStatus(root), Promise.resolve().then(() => readTree(root))]); return { root, status, tree } },
  'GET /api/status': async (b, q) => getStatus(await repoRoot(q.get('repo'))),
  'GET /api/tree': async (b, q) => {
    const root = await repoRoot(q.get('repo'))
    const rel = q.get('path') || ''
    if (rel) safeJoin(root, rel)
    return { tree: readTree(root, rel) }
  },
  'GET /api/file': async (b, q) => {
    const root = await repoRoot(q.get('repo'))
    const abs = safeJoin(root, q.get('path'))
    const st = fs.statSync(abs)
    if (!st.isFile()) throw new Error('不是文件')
    if (st.size > 5 * 1024 * 1024) throw new Error(`文件过大（${(st.size / 1048576).toFixed(1)}MB），IDE 内不打开，防卡死`)
    const buf = fs.readFileSync(abs)
    if (buf.includes(0)) throw new Error('二进制文件，IDE 内不打开')
    return { path: q.get('path'), content: buf.toString('utf8') }
  },
  'POST /api/file': async (b) => {
    const root = await repoRoot(b.repo)
    fs.writeFileSync(safeJoin(root, b.path), b.content)
    return { ok: true }
  },
  'GET /api/diff': async (b, q) => getDiff(await repoRoot(q.get('repo')), q.get('path')),
  'POST /api/commit': async (b) => commitChanges(await repoRoot(b.repo), b),
  'GET /api/outgoing': async (b, q) => outgoing(await repoRoot(q.get('repo'))),
  'POST /api/push': async (b) => push(await repoRoot(b.repo)),
  'POST /api/rollback': async (b) => rollback(await repoRoot(b.repo), b),
  'GET /api/branches': async (b, q) => listBranches(await repoRoot(q.get('repo'))),
  'POST /api/branch': async (b) => newBranch(await repoRoot(b.repo), b.name, b.checkout !== false, b.from),
  'POST /api/checkout': async (b) => checkout(await repoRoot(b.repo), b.branch, !!b.smart),
  'POST /api/merge': async (b) => mergeBranch(await repoRoot(b.repo), b.branch),
  'GET /api/conflicts': async (b, q) => listConflicts(await repoRoot(q.get('repo'))),
  'GET /api/conflict': async (b, q) => getConflict(await repoRoot(q.get('repo')), q.get('path')),
  'POST /api/conflict/accept': async (b) => acceptSide(await repoRoot(b.repo), b.path, b.side),
  'POST /api/conflict/resolve': async (b) => resolveConflict(await repoRoot(b.repo), b.path, b.content),
  'POST /api/merge/complete': async (b) => completeMerge(await repoRoot(b.repo), b.message),
  'GET /api/log': async (b, q) => getLog(await repoRoot(q.get('repo')), q),
  'GET /api/log/files': async (b, q) => commitFiles(await repoRoot(q.get('repo')), q.get('hash')),
  'GET /api/log/diff': async (b, q) => commitDiff(await repoRoot(q.get('repo')), q.get('hash'), q.get('path')),
  'POST /api/cherry-pick': async (b) => cherryPick(await repoRoot(b.repo), b.hash),
  'POST /api/revert': async (b) => revertCommit(await repoRoot(b.repo), b.hash),
  'POST /api/reset': async (b) => resetTo(await repoRoot(b.repo), b.rev, b.mode, b.confirmHard),
  'POST /api/tag': async (b) => newTag(await repoRoot(b.repo), b.name, b.rev),
  'POST /api/update': async (b) => updateProject(await repoRoot(b.repo), b.method),
  'POST /api/diagnose': async (b) => diagnose(await repoRoot(b.repo)),
  'POST /api/format': async (b) => formatFile(await repoRoot(b.repo), b.path, b.content),
  'POST /api/search': async (b) => searchFiles(await repoRoot(b.repo), b),
  'POST /api/replace': async (b) => replaceAll(await repoRoot(b.repo), b),
  'GET /api/scripts': async (b, q) => readPackage(await repoRoot(q.get('repo')), q.get('cwd') || ''),
  'POST /api/scripts/run': async (b) => runScript(await repoRoot(b.repo), b.name, { args: b.args || '', cwd: b.cwd || '' }),
  'GET /api/scripts/output': async (b, q) => {
    const rec = scriptProcs.get(q.get('id'))
    if (!rec) throw new Error('进程不存在（sidecar 可能已重启）')
    return { id: rec.id, name: rec.name, output: rec.output, done: rec.done, code: rec.code }
  },
  'POST /api/scripts/stop': async (b) => {
    const rec = scriptProcs.get(b.id)
    if (!rec) throw new Error('进程不存在')
    if (!rec.done) killTree(rec.child)
    return { ok: true }
  },
  'GET /api/preview/probe': async (b, q) => probePorts(await repoRoot(q.get('repo')),
    (q.get('ports') || '').split(',').map(Number).filter(Boolean)),
  // 真 LSP（见 server/lsp.mjs）：definition/references/hover/completion/rename
  'POST /api/lsp/start': async (b) => lspStart(await repoRoot(b.repo)),
  'GET /api/lsp/status': async (b, q) => lspStatus(q.get('repo') ? await repoRoot(q.get('repo')) : null),
  'POST /api/lsp/open': async (b) => lspOpen(await repoRoot(b.repo), b.path, b.content),
  'POST /api/lsp/change': async (b) => lspChange(await repoRoot(b.repo), b.path, b.content),
  'POST /api/lsp/close': async (b) => lspClose(await repoRoot(b.repo), b.path),
  'POST /api/lsp/stop': async (b) => lspStop(b.repo ? await repoRoot(b.repo) : null),
  'POST /api/lsp/definition': async (b) => lspDefinition(await repoRoot(b.repo), b.path, b.position),
  'POST /api/lsp/references': async (b) => lspReferences(await repoRoot(b.repo), b.path, b.position),
  'POST /api/lsp/hover': async (b) => lspHover(await repoRoot(b.repo), b.path, b.position),
  'POST /api/lsp/completion': async (b) => lspCompletion(await repoRoot(b.repo), b.path, b.position),
  'POST /api/lsp/completion/resolve': async (b) => lspCompletionResolve(await repoRoot(b.repo), b.item),
  'POST /api/lsp/signature': async (b) => lspSignature(await repoRoot(b.repo), b.path, b.position),
  'GET /api/lsp/diagnostics': async (b, q) => lspDiagnostics(await repoRoot(q.get('repo')), q.get('path') || null),
  'GET /api/lsp/inlay-hints': async (b, q) => lspInlayHints(await repoRoot(q.get('repo')), q.get('path')),
  'POST /api/lsp/rename': async (b) => lspRename(await repoRoot(b.repo), b.path, b.position, b.newName),
  'POST /api/lsp/rename/apply': async (b) => lspRenameApply(await repoRoot(b.repo), b.edits, b.confirm),
  'GET /api/lsp/read-external': async (b, q) => lspReadExternal(await repoRoot(q.get('repo')), q.get('absPath')),
}

// CORS 白名单：开发版 Vite + 打包版 Tauri WebView（Windows 上是 tauri.localhost）。
// 只放行这些来源，1421 仍只监听 127.0.0.1，不要改成 *。
const ALLOWED_ORIGINS = new Set([
  'http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost',
])
// 本机开发任意端口放行（1420 被占换 5173 是常事）；仍只认 localhost/127.0.0.1 来源
const isAllowedOrigin = (o) => ALLOWED_ORIGINS.has(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)
const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  res.setHeader('Access-Control-Allow-Headers', 'content-type')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
  const url = new URL(req.url, 'http://127.0.0.1')

  if (req.method === 'GET' && url.pathname === '/api/watch') {
    let root
    try { root = await repoRoot(url.searchParams.get('repo')) }
    catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: e.message })) }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    res.write(`data: ${JSON.stringify({ type: 'ready', root })}\n\n`)
    const pending = new Set()
    let timer = null
    const flush = () => {
      timer = null
      const paths = [...pending].slice(0, 100); pending.clear()
      res.write(`data: ${JSON.stringify({ type: 'change', paths })}\n\n`)
    }
    let watcher
    try {
      watcher = fs.watch(root, { recursive: true }, (event, filename) => {
        if (!filename) return
        const rel = filename.toString().split(path.sep).join('/')
        if (rel.split('/').some(seg => IGNORED.has(seg))) return
        pending.add(rel)
        if (!timer) timer = setTimeout(flush, 300)
      })
    } catch (e) {
      res.write(`data: ${JSON.stringify({ type: 'error', message: `文件监听不可用：${e.message}` })}\n\n`)
    }
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)
    req.on('close', () => { clearInterval(heartbeat); if (timer) clearTimeout(timer); watcher?.close() })
    return
  }
  const handler = routes[`${req.method} ${url.pathname}`]
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)) }
  if (!handler) return send(404, { error: '接口不存在' })
  let body = {}
  if (req.method === 'POST') {
    const chunks = []
    let size = 0
    for await (const c of req) {
      size += c.length
      if (size > 16 * 1024 * 1024) return send(413, { error: '请求体过大' })
      chunks.push(c)
    }
    try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch { return send(400, { error: 'JSON 不合法' }) }
  }
  try { send(200, await handler(body, url.searchParams)) }
  catch (e) { send(400, { error: e.message }) }
})
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE'
    ? `[my-idea] 端口 ${PORT} 已被占用，sidecar 起不来。关闭占用进程后重试（netstat -ano | findstr :${PORT}）。`
    : `[my-idea] sidecar 启动失败：${e.message}`)
  process.exit(1)
})
server.listen(PORT, '127.0.0.1', () => console.log(`[my-idea] git sidecar http://127.0.0.1:${PORT}`))
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => { killAllScripts(); await lspShutdownAll().catch(() => {}); process.exit(0) })
}
// 父进程看门狗：Tauri 壳拉起时传 MY_IDEA_PARENT_PID，壳崩溃/被强杀后 sidecar 自行退出，
// 避免孤儿进程长期占 1421（正常退出由壳 taskkill /T 杀进程树，不靠这里）。
const parentPid = Number(process.env.MY_IDEA_PARENT_PID || 0)
if (parentPid > 0) {
  setInterval(() => {
    try { process.kill(parentPid, 0) } catch {
      console.error('[my-idea] 父进程已退出，sidecar 自行关闭')
      killAllScripts(); lspShutdownAll().catch(() => {}).finally(() => process.exit(0))
    }
  }, 2000).unref()
}
