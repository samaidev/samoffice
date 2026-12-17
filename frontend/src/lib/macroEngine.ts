// 轻量 JS 宏：用户在宏对话框写脚本，脚本通过 api 对象操作当前电子表格 / 文档。
// 存储走 localStorage（按编辑器类型区分），运行用 AsyncFunction（支持 await）。

export type MacroKind = 'spreadsheet' | 'document'

export interface Macro {
  id: string
  name: string
  kind: MacroKind
  code: string
  lang?: 'js' | 'vba'
  updatedAt: number
}

const STORAGE_KEY = 'samoffice.macros.v1'

export const MACRO_TEMPLATES: Record<MacroKind, string> = {
  spreadsheet: `// 示例：A1:A5 的数值翻倍后写到 B1:B5
for (let r = 1; r <= 5; r++) {
  const src = 'A' + r
  const text = api.getCell(src)
  const n = Number(text)
  if (text !== '' && !isNaN(n)) api.setCell('B' + r, n * 2)
}
console.log('完成：已处理 ' + api.getActiveSheet())`,
  document: `// 示例：全文替换并追加一段文字
const n = api.replaceAll('公司', '企业')
api.appendParagraph('（由宏自动生成）')
console.log('替换 ' + n + ' 处，当前段落数：' + api.getParagraphCount())`,
}

function readAll(): Macro[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr : []
  } catch { return [] }
}

function writeAll(list: Macro[]) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)) } catch { /* 存储满时忽略 */ }
}

export function loadMacros(kind: MacroKind): Macro[] {
  return readAll().filter(m => m && m.kind === kind)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

export function saveMacro(m: Macro) {
  const rest = readAll().filter(x => x.id !== m.id)
  writeAll([m, ...rest])
}

export function deleteMacro(id: string) {
  writeAll(readAll().filter(x => x.id !== id))
}

export function makeMacro(kind: MacroKind, name: string): Macro {
  return {
    id: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    name,
    kind,
    code: MACRO_TEMPLATES[kind],
    updatedAt: Date.now(),
  }
}

// 各编辑器挂载时注册自己的 api 获取器（取最新渲染的 api，避免闭包过期）
const hosts: Partial<Record<MacroKind, () => any>> = {}

export function registerMacroHost(kind: MacroKind, getter: (() => any) | null) {
  if (getter) hosts[kind] = getter
  else delete hosts[kind]
}

export interface MacroResult { ok: boolean; logs: string[] }

function fmtArg(a: any): string {
  if (typeof a === 'string') return a
  if (a instanceof Error) return a.message
  if (typeof a === 'object' && a !== null) {
    try { return JSON.stringify(a) } catch { return String(a) }
  }
  return String(a)
}

export async function runMacro(kind: MacroKind, code: string, opts?: { lang?: string; entry?: string }): Promise<MacroResult> {
  const logs: string[] = []
  const getter = hosts[kind]
  const api = getter ? getter() : null
  if (!api) {
    return { ok: false, logs: ['当前编辑器不可用，无法运行宏'] }
  }
  if (opts && opts.lang === 'vba') {
    // VBA 语法由 JS 解释器执行（按需加载，避免拖慢首屏）
    const { runVbaMacro } = await import('./vbaInterpreter')
    return runVbaMacro(code, opts.entry || '', api)
  }
  const sink = (...args: any[]) => { logs.push(args.map(fmtArg).join(' ')) }
  const sandboxConsole = { log: sink, info: sink, warn: sink, error: sink, debug: sink }
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () { /* noop */ }).constructor as any
    const fn = new AsyncFunction('api', 'console', code)
    const ret = await fn(api, sandboxConsole)
    if (ret !== undefined) logs.push('返回值: ' + fmtArg(ret))
    return { ok: true, logs }
  } catch (e: any) {
    logs.push('错误: ' + (e && e.message ? e.message : String(e)))
    return { ok: false, logs }
  }
}
