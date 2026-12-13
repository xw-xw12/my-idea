import type { FileNode } from '../types'

/**
 * 平台适配层（v1.6 起彻底移除 File System Access API）：
 * - 桌面版（Tauri）：pickFolderNative() 走原生文件夹选择器（tauri-plugin-dialog）。
 * - 浏览器 dev 版：「打开文件夹」弹自绘居中弹窗填仓库绝对路径，按路径连接 sidecar。
 * 任何模式都不再触发 WebView2/浏览器「是否允许此网站查看和复制文件」系统权限弹窗。
 */

/** 桌面版原生文件夹选择器：返回绝对路径，取消返回 null。动态 import，浏览器 dev 不加载插件。 */
export async function pickFolderNative(): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog')
  const picked = await open({ directory: true, multiple: false, title: '打开项目' })
  return typeof picked === 'string' ? picked : null
}

/** 未连接仓库时打开节点没有内容来源（正常流程都走 sidecar 按路径读） */
export async function readFile(_node: FileNode): Promise<string> {
  return ''
}

export async function writeFile(_handle: any, _content: string): Promise<boolean> {
  return false
}
