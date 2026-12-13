// Git 平台适配层：当前调 Node sidecar（127.0.0.1:1421），
// 套 Tauri 后每个函数换成 invoke('git_xxx') 调 Rust，签名不变。
const BASE = 'http://127.0.0.1:1421'

export interface Change { path: string; origPath?: string; status: string; xy: string; conflict: boolean }
export interface GitStatus {
  root: string; branch: string; upstream: string; ahead: number; behind: number
  state: 'none' | 'merge' | 'rebase' | 'cherry-pick'; changes: Change[]
}
export interface Hunk { id: number; header: string; lines: string[] }
export interface FileDiff { path: string; head: string; work: string; binary: boolean; untracked?: boolean; hunks: Hunk[]; headLabel?: string; workLabel?: string }
export interface Branch { name: string; current: boolean }
export interface ConflictInfo { path: string; binary: boolean }
export type Segment =
  | { type: 'common'; text: string }
  | { type: 'conflict'; ours: string; theirs: string; base: string }
export interface ConflictDetail {
  path: string; base: string; ours: string; theirs: string; work: string
  binary: boolean; segments: Segment[]
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response
  try {
    r = await fetch(BASE + path, {
      method, headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new Error('git sidecar 没起：请用 npm run dev:all 启动（或另开终端 npm run sidecar）')
  }
  const data = await r.json()
  if (!r.ok) throw new Error(data.error || `请求失败 ${r.status}`)
  return data
}
const q = (o: Record<string, string>) => '?' + new URLSearchParams(o)

export const gitApi = {
  openRepo: (repo: string) => call<{ root: string; status: GitStatus; tree: any[] }>('POST', '/api/repo', { repo }),
  status: (repo: string) => call<GitStatus>('GET', '/api/status' + q({ repo })),
  tree: (repo: string, path: string) => call<{ tree: any[] }>('GET', '/api/tree' + q({ repo, path })),
  readFile: (repo: string, path: string) => call<{ content: string }>('GET', '/api/file' + q({ repo, path })),
  writeFile: (repo: string, path: string, content: string) => call('POST', '/api/file', { repo, path, content }),
  diff: (repo: string, path: string) => call<FileDiff>('GET', '/api/diff' + q({ repo, path })),
  commit: (repo: string, message: string, amend: boolean, files: { path: string; hunks?: number[] }[]) =>
    call<{ hash: string; status: GitStatus }>('POST', '/api/commit', { repo, message, amend, files }),
  outgoing: (repo: string) =>
    call<{ upstream: string; branch: string; commits: { hash: string; subject: string; author: string }[] }>('GET', '/api/outgoing' + q({ repo })),
  push: (repo: string) => call<{ output: string; status: GitStatus }>('POST', '/api/push', { repo }),
  rollback: (repo: string, opts: { paths?: string[]; includeUntracked?: boolean } = {}) =>
    call<{ restored: string[]; removedUntracked: string[]; keptUntracked: string[]; status: GitStatus }>(
      'POST', '/api/rollback', { repo, ...opts, confirm: true }),
  branches: (repo: string) => call<{ local: Branch[]; remote: Branch[]; branch: string }>('GET', '/api/branches' + q({ repo })),
  newBranch: (repo: string, name: string) => call<{ status: GitStatus }>('POST', '/api/branch', { repo, name }),
  checkout: (repo: string, branch: string, smart = false) =>
    call<{ needsSmart: boolean; overlap?: string[]; popConflict?: boolean; status: GitStatus }>('POST', '/api/checkout', { repo, branch, smart }),
  merge: (repo: string, branch: string) =>
    call<{ conflict: boolean; output: string; status: GitStatus }>('POST', '/api/merge', { repo, branch }),
  conflicts: (repo: string) =>
    call<{ state: string; conflicts: ConflictInfo[]; status: GitStatus }>('GET', '/api/conflicts' + q({ repo })),
  conflict: (repo: string, path: string) => call<ConflictDetail>('GET', '/api/conflict' + q({ repo, path })),
  acceptSide: (repo: string, path: string, side: 'ours' | 'theirs') =>
    call<{ conflicts: ConflictInfo[]; status: GitStatus }>('POST', '/api/conflict/accept', { repo, path, side }),
  resolve: (repo: string, path: string, content: string) =>
    call<{ conflicts: ConflictInfo[]; status: GitStatus }>('POST', '/api/conflict/resolve', { repo, path, content }),
  completeMerge: (repo: string) =>
    call<{ status: GitStatus; conflicts: { conflicts: ConflictInfo[] } }>('POST', '/api/merge/complete', { repo }),
}

export const SIDECAR_BASE = BASE
export interface LogCommit { hash: string; parents: string[]; author: string; email: string; date: string; subject: string; refs: string[] }
export interface CommitFile { status: string; path: string; origPath?: string }
export interface Diagnostic { path: string; line: number; column: number; severity: string; message: string; source: string }
export interface SearchMatch { path: string; line: number; column: number; text: string; match: string }

export const ideApi = {
  log: (repo: string, f: { branch?: string; author?: string; path?: string; keyword?: string; limit?: number; skip?: number }) =>
    call<{ commits: LogCommit[] }>('GET', '/api/log?' + new URLSearchParams({ repo, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v).map(([k, v]) => [k, String(v)])) })),
  commitFiles: (repo: string, hash: string) => call<{ hash: string; parents: string[]; files: CommitFile[] }>('GET', '/api/log/files' + q({ repo, hash })),
  commitDiff: (repo: string, hash: string, path: string) => call<FileDiff & { headLabel: string; workLabel: string }>('GET', '/api/log/diff' + q({ repo, hash, path })),
  cherryPick: (repo: string, hash: string) => call<{ conflict: boolean; status: GitStatus }>('POST', '/api/cherry-pick', { repo, hash }),
  revert: (repo: string, hash: string) => call<{ conflict: boolean; status: GitStatus }>('POST', '/api/revert', { repo, hash }),
  reset: (repo: string, rev: string, mode: string, confirmHard = false) => call<{ status: GitStatus }>('POST', '/api/reset', { repo, rev, mode, confirmHard }),
  tag: (repo: string, name: string, rev: string) => call('POST', '/api/tag', { repo, name, rev }),
  branchFrom: (repo: string, name: string, from: string, checkout: boolean) => call<{ status: GitStatus }>('POST', '/api/branch', { repo, name, from, checkout }),
  update: (repo: string, method: string) => call<{ conflict: boolean; status: GitStatus }>('POST', '/api/update', { repo, method }),
  diagnose: (repo: string) => call<{ tools: { name: string; code: number }[]; diagnostics: Diagnostic[]; message: string }>('POST', '/api/diagnose', { repo }),
  format: (repo: string, path: string, content: string) => call<{ formatted: string | null; message: string }>('POST', '/api/format', { repo, path, content }),
  search: (repo: string, query: string, regex: boolean, caseSensitive: boolean) =>
    call<{ engine: string; matches: SearchMatch[]; total: number; truncated: boolean }>('POST', '/api/search', { repo, query, regex, caseSensitive }),
  replace: (repo: string, query: string, replacement: string, regex: boolean, caseSensitive: boolean) =>
    call<{ count: number; files: { path: string; count: number }[]; status: GitStatus }>('POST', '/api/replace', { repo, query, replacement, regex, caseSensitive, confirm: true }),
  scripts: (repo: string, cwd = '') => call<{ scripts: Record<string, string>; suggestedPorts: number[] }>('GET', '/api/scripts' + q(cwd ? { repo, cwd } : { repo })),
  runScript: (repo: string, name: string, opts: { args?: string; cwd?: string } = {}) => call<{ id: string; name: string; command: string; args: string; cwd: string }>('POST', '/api/scripts/run', { repo, name, ...opts }),
  scriptOutput: (id: string) => call<{ output: string; done: boolean; code: number | null; name: string }>('GET', '/api/scripts/output?id=' + encodeURIComponent(id)),
  stopScript: (id: string) => call('POST', '/api/scripts/stop', { id }),
  probe: (repo: string) => call<{ results: { port: number; reachable: boolean; url: string }[] }>('GET', '/api/preview/probe' + q({ repo })),
}

// 真 LSP（sidecar 三进程：typescript-language-server + @vue/language-server + tsserver 桥）
export interface LspPosition { line: number; character: number } // 0-based，LSP 原生
export interface LspRange { start: LspPosition; end: LspPosition }
export interface LspLocation { path: string | null; absPath: string; uri: string; range: LspRange }
export interface LspCompletionItem {
  label: string; kind: number; detail: string; documentation: string
  insertText: string; range: LspRange | null; snippet: boolean
  server?: string; data?: unknown
}
export interface LspDiagnostic { range: LspRange; severity: number; message: string; source: string; code: string }
export interface LspSignature {
  label: string; documentation: string
  parameters: { label: string | [number, number]; documentation: string }[]
}
export interface LspInlayHint { position: LspPosition; label: string; kind: number; paddingLeft: boolean; paddingRight: boolean }
export interface LspEdit { path: string | null; absPath: string; range: LspRange; newText: string }

export const lspApi = {
  start: (repo: string) => call<{ running: boolean; servers: string[]; error: string | null }>('POST', '/api/lsp/start', { repo }),
  status: (repo: string) => call<{ running: boolean; servers: string[]; error: string | null }>('GET', '/api/lsp/status' + q({ repo })),
  open: (repo: string, path: string, content: string) => call('POST', '/api/lsp/open', { repo, path, content }),
  change: (repo: string, path: string, content: string) => call('POST', '/api/lsp/change', { repo, path, content }),
  close: (repo: string, path: string) => call('POST', '/api/lsp/close', { repo, path }),
  definition: (repo: string, path: string, position: LspPosition) =>
    call<{ locations: LspLocation[]; server: string | null }>('POST', '/api/lsp/definition', { repo, path, position }),
  references: (repo: string, path: string, position: LspPosition) =>
    call<{ locations: LspLocation[]; server: string | null }>('POST', '/api/lsp/references', { repo, path, position }),
  hover: (repo: string, path: string, position: LspPosition) =>
    call<{ contents: string | null; range: LspRange | null }>('POST', '/api/lsp/hover', { repo, path, position }),
  completion: (repo: string, path: string, position: LspPosition) =>
    call<{ items: LspCompletionItem[]; server: string }>('POST', '/api/lsp/completion', { repo, path, position }),
  rename: (repo: string, path: string, position: LspPosition, newName: string) =>
    call<{ edits: LspEdit[]; files: string[] }>('POST', '/api/lsp/rename', { repo, path, position, newName }),
  renameApply: (repo: string, edits: LspEdit[]) =>
    call<{ changed: string[] }>('POST', '/api/lsp/rename/apply', { repo, edits, confirm: true }),
  completionResolve: (repo: string, item: LspCompletionItem) =>
    call<{ label: string; detail: string; documentation: string }>('POST', '/api/lsp/completion/resolve', { repo, item }),
  signature: (repo: string, path: string, position: LspPosition) =>
    call<{ signatures: LspSignature[]; activeSignature: number; activeParameter: number }>(
      'POST', '/api/lsp/signature', { repo, path, position }),
  diagnostics: (repo: string, path: string) =>
    call<{ path: string; diagnostics: LspDiagnostic[] }>('GET', '/api/lsp/diagnostics' + q({ repo, path })),
  inlayHints: (repo: string, path: string) =>
    call<{ hints: LspInlayHint[] }>('GET', '/api/lsp/inlay-hints' + q({ repo, path })),
  readExternal: (repo: string, absPath: string) =>
    call<{ absPath: string; content: string }>('GET', '/api/lsp/read-external' + q({ repo, absPath })),
}
