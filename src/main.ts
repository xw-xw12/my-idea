import { createApp } from 'vue'
import App from './App.vue'
import './style.css'

// 防黑屏兜底：挂载失败也要给可见报错 + 重载入口，绝不整窗黑屏无声
function showBootError(err: unknown) {
  console.error('[my-idea] 启动失败', err)
  const el = document.querySelector('#app')
  if (!el || el.querySelector('.ide')) return // 已正常渲染则不覆盖
  const msg = err instanceof Error ? err.message : String(err)
  el.innerHTML = `
    <div style="height:100%;display:flex;align-items:center;justify-content:center;background:#131418;color:#ced0d6;font-family:'Segoe UI','Microsoft YaHei',sans-serif">
      <div style="max-width:520px;padding:36px 40px;background:#26272c;border:1px solid #3d3f47;border-radius:16px;text-align:center">
        <div style="width:52px;height:52px;margin:0 auto 16px;border-radius:14px;background:linear-gradient(135deg,#6d4dff,#00c2ff);color:#fff;font-weight:800;display:flex;align-items:center;justify-content:center">&lt;/&gt;</div>
        <h1 style="font-size:20px;margin:0 0 10px;color:#f2f3f5">my-idea 启动失败</h1>
        <p style="margin:0 0 20px;line-height:1.7;color:#8b8e98;word-break:break-word">${msg.replace(/</g, '&lt;')}</p>
        <button onclick="location.reload()" style="height:36px;padding:0 26px;border:0;border-radius:9px;background:#3574f0;color:#fff;font-weight:600;cursor:pointer">重新加载</button>
      </div>
    </div>`
}

try {
  const app = createApp(App)
  app.config.errorHandler = (err) => showBootError(err)
  app.mount('#app')
} catch (err) {
  showBootError(err)
}
