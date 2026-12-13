import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // 隧道（aitun 等）把应用挂在 /<key>/ 子路径下：资源必须用相对路径，
  // 否则 /assets、/vendor、/logo64.png 会打到网关根，被 401 JSON 拒绝。
  base: './',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8080'
    },
    // 沙箱 inotify 上限 8192，.pyruntime（内嵌 Python 工具链）会耗尽 watcher
    // 导致 dev server 启动失败 —— 排除之（HMR 只关心 src/）。
    watch: {
      ignored: ['**/.pyruntime/**', '**/dist-web/**', '**/node_modules/**']
    }
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    // 单个 1.27MB 的 JS 走 aitun 公网隧道时会被截断（浏览器报
    // "SyntaxError: Unexpected end of input"，前端错误浮层直接盖住界面）。
    // 按依赖组切块，让每个响应都远小于截断阈值。
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react'
          if (/node_modules\/(prosemirror|@tiptap|orderedmap|w3c-keyname|rope-sequence)/.test(id)) return 'editor'
          if (/node_modules\/(xlsx|exceljs|jszip|pako)\//.test(id)) return 'sheet'
          if (/node_modules\/(pdfjs-dist|pdf-lib|jspdf)\//.test(id)) return 'pdf'
          if (/node_modules\/(katex|marked|highlight\.js|dompurify)/.test(id)) return 'markdown'
          return 'vendor'
        }
      }
    }
  }
})
