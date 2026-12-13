import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  server: { port: 1420, strictPort: true },
  // Tauri 套壳时需要固定端口与相对资源路径，见 README
  clearScreen: false,
})
