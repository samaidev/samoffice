// VBA 宏解释器的本地桥接层：通过 SamOffice Go 内嵌 HTTP 服务执行
// 网络请求、文件读写、编码转换和系统文件对话框。
// 桌面版（Wails）用 HTTPPort 绑定取端口；浏览器/网关模式用 appBase()。

import { appBase } from './urls'

let basePromise: Promise<string> | null = null

async function bridgeBase(): Promise<string> {
  if (!basePromise) {
    basePromise = (async () => {
      const override = (globalThis as any).__SAMOFFICE_API_BASE__
      if (typeof override === 'string' && override) return override
      let wailsApp: any = null
      try { wailsApp = (globalThis as any).window?.go?.main?.App } catch { wailsApp = null }
      if (wailsApp && typeof wailsApp.HTTPPort === 'function') {
        try {
          const port = await wailsApp.HTTPPort()
          if (port > 0) return `http://127.0.0.1:${port}`
        } catch { /* 回退到页面目录 */ }
      }
      try { return appBase() } catch { return '' }
    })()
  }
  try { return await basePromise } catch { basePromise = null; return '' }
}

export interface VbaHttpResult {
  status: number
  statusText: string
  headers: Record<string, string>
  body: Uint8Array
  error?: string
}

export async function vbaBridgeHttp(req: {
  method: string
  url: string
  headers?: Record<string, string>
  body?: Uint8Array | null
  timeoutMs?: number
}): Promise<VbaHttpResult> {
  const base = await bridgeBase()
  const r = await fetch(`${base}/api/vba/http`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: req.method,
      url: req.url,
      headers: req.headers || {},
      body: req.body ? bytesToB64(req.body) : '',
      timeoutMs: req.timeoutMs || 0,
    }),
  })
  if (!r.ok) throw new Error(`HTTP 桥接失败: ${r.status} ${await r.text()}`)
  const data = await r.json()
  return {
    status: data.status || 0,
    statusText: data.statusText || '',
    headers: data.headers || {},
    body: data.body ? b64ToBytes(data.body) : new Uint8Array(),
    error: data.error || undefined,
  }
}

export interface VbaFsResult {
  ok: boolean
  error?: string
  data?: string      // base64
  content?: string
  exists?: boolean
  isDir?: boolean
  size?: number
  modTime?: number
  name?: string
  entries?: { name: string; isDir: boolean; size: number; modTime: number }[]
  paths?: string[]
  path?: string
}

export async function vbaBridgeFs(req: {
  op: string
  path?: string
  path2?: string
  data?: string      // base64
  content?: string
  encoding?: string
  recursive?: boolean
  pattern?: string
}): Promise<VbaFsResult> {
  const base = await bridgeBase()
  const r = await fetch(`${base}/api/vba/fs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  })
  if (!r.ok) return { ok: false, error: `文件桥接失败: ${r.status}` }
  const data = await r.json()
  return data as VbaFsResult
}

export async function vbaBridgeDialog(kind: 'open' | 'save' | 'folder', opts?: { defaultName?: string; format?: string; title?: string }): Promise<string> {
  try {
    const base = await bridgeBase()
    const r = await fetch(`${base}/api/vba/dialog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, ...(opts || {}) }),
    })
    if (!r.ok) return ''
    const data = await r.json()
    return data.path || ''
  } catch { return '' }
}

// ---- 字节/Base64 工具 ----

export function bytesToB64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as any)
  }
  return btoa(bin)
}

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function textToBytes(text: string, encoding = 'utf-8'): Uint8Array {
  const enc = (encoding || 'utf-8').toLowerCase()
  if (enc === 'utf-16le' || enc === 'unicode' || enc === 'utf-16') {
    const out: number[] = []
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      out.push(code & 0xff, (code >> 8) & 0xff)
    }
    return new Uint8Array(out)
  }
  // 浏览器 TextEncoder 只支持 UTF-8；GBK 等走 Go 桥接（调用方使用 encodeTextWithBridge）
  return new TextEncoder().encode(text)
}

export async function encodeTextWithBridge(text: string, encoding: string): Promise<Uint8Array> {
  const enc = (encoding || 'utf-8').toLowerCase().trim()
  if (!enc || enc === 'utf-8' || enc === 'utf8') return new TextEncoder().encode(text)
  if (enc === 'utf-16le' || enc === 'unicode' || enc === 'utf-16') return textToBytes(text, 'utf-16le')
  try {
    const res = await vbaBridgeFs({ op: 'encode', content: text, encoding: enc })
    if (res.ok && res.data) return b64ToBytes(res.data)
  } catch { /* 回退 UTF-8 */ }
  return new TextEncoder().encode(text)
}

export function bytesToText(bytes: Uint8Array, charset = 'utf-8'): string {
  let cs = (charset || 'utf-8').toLowerCase().trim()
  if (cs === 'gb2312' || cs === 'gbk' || cs === 'gb18030' || cs === 'cp936' || cs === 'ansi') cs = 'gb18030'
  if (cs === 'utf-16' || cs === 'unicode') cs = 'utf-16le'
  // 自动识别 BOM
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) cs = 'utf-16le'
  else if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) cs = 'utf-8'
  try {
    return new TextDecoder(cs).decode(bytes)
  } catch {
    try { return new TextDecoder('utf-8').decode(bytes) } catch { return '' }
  }
}
