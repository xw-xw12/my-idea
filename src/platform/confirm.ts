import { reactive } from 'vue'

/**
 * 自绘居中弹窗（替代原生 confirm/prompt/alert：白色系统窗与深色主题不一致、位置偏上）。
 * 用法：if (!(await askConfirm('确定？'))) return
 *       const name = await askPrompt('新分支名'); if (!name) return
 * 渲染端是 App.vue 里的 <ConfirmDialog />，同一时刻只弹一个，后来的排队。
 */
export interface ConfirmOptions {
  title?: string
  message: string
  confirmText?: string
  cancelText?: string
  /** 危险操作：确认按钮变红 */
  danger?: boolean
}

export interface Pending {
  title: string
  message: string
  confirmText: string
  cancelText: string
  danger: boolean
  /** 输入框（askPrompt 用）；null 表示纯确认 */
  input: { value: string; placeholder: string } | null
  resolve: (v: any) => void
}

export const confirmState = reactive<{ current: Pending | null }>({ current: null })
const queue: Pending[] = []

function enqueue(p: Pending) {
  if (confirmState.current) queue.push(p)
  else confirmState.current = p
}

export function askConfirm(opts: string | ConfirmOptions): Promise<boolean> {
  const o: ConfirmOptions = typeof opts === 'string' ? { message: opts } : opts
  return new Promise((resolve) => enqueue({
    title: o.title ?? '确认',
    message: o.message,
    confirmText: o.confirmText ?? '确定',
    cancelText: o.cancelText ?? '取消',
    danger: o.danger ?? false,
    input: null,
    resolve,
  }))
}

export function askPrompt(title: string, placeholder = '', initial = ''): Promise<string | null> {
  return new Promise((resolve) => enqueue({
    title, message: '', confirmText: '确定', cancelText: '取消', danger: false,
    input: { value: initial, placeholder },
    resolve,
  }))
}

/** ok=true 时：确认类返回 true，输入类返回输入值（空串按 null 处理由调用方判断） */
export function settleConfirm(ok: boolean) {
  const cur = confirmState.current
  if (cur) cur.resolve(cur.input ? (ok ? cur.input.value : null) : ok)
  confirmState.current = queue.shift() ?? null
}
