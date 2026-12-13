// 同时起 git sidecar(1421) + vite(默认1420)，Ctrl+C 一起停。零依赖。
// 指定前端端口：npm run dev:all -- --port 5173（git 服务固定 1421，前端写死连它，不要改）
// 端口被占时自动顺延找空闲端口并打印实际地址，不再报 Port already in use 直接退出；
// 1421 若已有本项目 sidecar 在跑则复用（Ctrl+C 不杀它）；被别的程序占则报错并给出排查命令。
// 注意：Tauri 的 devUrl 写死 1420，顺延到其他端口只适合浏览器调试，tauri dev 仍需 1420 空闲。
import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const GIT_PORT = 1421

const portIdx = process.argv.indexOf('--port')
const portEq = process.argv.find((a) => a.startsWith('--port='))
const wanted = Number(portEq ? portEq.split('=')[1] : portIdx >= 0 ? process.argv[portIdx + 1] : 1420)
if (!Number.isInteger(wanted) || wanted < 1 || wanted > 65535) {
  console.error(`[my-idea] 端口号不对：${process.argv.slice(2).join(' ')}，用法 npm run dev:all -- --port 5173`)
  process.exit(1)
}

const portFree = (port) =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })

async function sidecarAlive() {
  try {
    const r = await fetch(`http://127.0.0.1:${GIT_PORT}/api/health`, { signal: AbortSignal.timeout(800) })
    const j = await r.json()
    return j?.service === 'my-idea-git-sidecar'
  } catch {
    return false
  }
}

const procs = []
const stop = () => procs.forEach((p) => p.kill())
process.on('SIGINT', () => { stop(); process.exit(0) })
process.on('SIGTERM', () => { stop(); process.exit(0) })
const watch = (p) => p.on('exit', (code) => { if (code) { stop(); process.exit(code) } })

// 1) git sidecar：已在跑就复用，被别的程序占就停下说清，不乱杀进程
if (await sidecarAlive()) {
  console.log(`[my-idea] git sidecar 已在跑，复用 http://127.0.0.1:${GIT_PORT}（本次 Ctrl+C 不会停它）`)
} else if (!(await portFree(GIT_PORT))) {
  console.error(`[my-idea] ${GIT_PORT} 被别的程序占着，且不是本项目 sidecar。查占用：netstat -ano | findstr :${GIT_PORT}，确认进程后再 taskkill /PID <数字> /F`)
  process.exit(1)
} else {
  const git = spawn(process.execPath, [path.join(root, 'server/git-server.mjs')], { stdio: 'inherit' })
  procs.push(git)
  watch(git)
  for (let i = 0; i < 50 && !(await sidecarAlive()); i++) await new Promise((r) => setTimeout(r, 100))
}

// 2) vite：想要的端口被占就顺延（跳过 1421），最多找 20 个
let port = wanted
while (port === GIT_PORT || !(await portFree(port))) {
  port++
  if (port > wanted + 20) {
    console.error(`[my-idea] ${wanted} 起连续 20 个端口都被占，先关掉旧 dev 进程再试：netstat -ano | findstr :${wanted}`)
    stop()
    process.exit(1)
  }
}
if (port !== wanted) console.log(`[my-idea] ${wanted} 被占（多半是旧 dev 没关干净），前端改用 ${port}`)
console.log(`[my-idea] 前端 http://localhost:${port}${port !== 1420 ? '（浏览器调试用；tauri dev 仍连 1420）' : ''}`)

const vite = spawn(
  process.execPath,
  [path.join(root, 'node_modules/vite/bin/vite.js'), '--port', String(port), '--strictPort'],
  { stdio: 'inherit', cwd: root },
)
procs.push(vite)
watch(vite)
