import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { I18nProvider } from './i18n'
import { installWindowShim } from './lib/windowShim'
import './index.css'

// WKWebView（macOS）没有 alert/prompt 实现，先换上应用内实现再渲染
installWindowShim()

function logError(text: string) {
  let tries = 0
  const t = () => {
    try {
      const w = window as any
      if (w?.go?.main?.App?.LogError) { w.go.main.App.LogError(text); return }
    } catch {}
    if (tries++ < 80) setTimeout(t, 250)
  }
  t()
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null }
  static getDerivedStateFromError(err: Error) { return { err } }
  componentDidCatch(err: Error, info: React.ErrorInfo) {
    const text = 'BOUNDARY: ' + (err?.stack || err?.message || String(err)) + '\n' + (info?.componentStack || '')
    logError(text)
    console.error(err, info)
    // React 捕获的错误不会再冒泡到 window.error —— 转发一个 ErrorEvent，
    // 让 index.html 的 [err-report-v2] 覆盖层接管（带「报送错误/关闭页面」按钮）。
    // 之前只渲染纯 <pre>：无按钮且挡死界面，用户无法报送也无法退出。
    try {
      window.dispatchEvent(new ErrorEvent('error', { error: err, message: err?.message || String(err) }))
    } catch {}
  }
  render() {
    if (this.state.err) {
      // 覆盖层由 index.html 全局错误处理渲染；这里保留极简回退（覆盖层脚本失效时仍可见）
      return <pre style={{ color: '#f44', background: '#111', padding: 16, whiteSpace: 'pre-wrap', fontFamily: 'monospace', margin: 0 }}>{'前端崩溃：\n' + (this.state.err.stack || this.state.err.message)}</pre>
    }
    return this.props.children
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ErrorBoundary>
  </React.StrictMode>
)

// 渲染成功后上报（确认 window.go 就绪），用于验证前端是否真正渲染
setTimeout(() => logError('FRONTEND_RENDERED_OK'), 2000)
