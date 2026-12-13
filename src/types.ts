export type EditorMode = 'preview' | 'edit'

export interface IdeConfig {
  editor: { mode: EditorMode; unlockPerFile: boolean }
}

export interface FileNode {
  name: string
  path: string
  kind: 'file' | 'directory'
  children?: FileNode[]
  /** 懒加载：子目录未读（大仓库只读浅层），展开时再向 sidecar 要 */
  truncated?: boolean
  // 浏览器版持有 FileSystemFileHandle；Tauri 版改为绝对路径字符串，由 Rust 读写
  handle?: any
}

export interface OpenTab {
  path: string
  name: string
  content: string
  savedContent: string
  handle?: any
  /** 仓库相对路径（repo 模式下经 sidecar 读写） */
  relPath?: string
}

/** 顶栏运行配置与 Scripts 面板共用的运行状态 */
export interface RunState {
  id: string; name: string; label: string; output: string; running: boolean; code: number | null
}
/** 运行配置：名称 + package.json script + 追加参数 + 工作目录（仓库相对，空=根） */
export interface RunConfig {
  id: string; name: string; script: string; args: string; cwd: string
}
