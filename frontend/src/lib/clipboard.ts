/** 写文本到剪贴板：优先 Clipboard API，WebView 下回退 textarea + execCommand */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fallthrough */ }
  try {
    const ta = window.document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    window.document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = window.document.execCommand('copy')
    window.document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}
