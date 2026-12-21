import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { createBackend } from './services/backend'
import { downloadBlob } from './services/wasmBackend'
import { loadRecentFiles, recordRecentFile, removeRecentFile } from './services/recentFiles'
import type { Backend, Document, SpellError } from './types/udm'
import type { SlideData } from './lib/openroute'
import { DocumentEditor } from './editors/document/DocumentEditor'
import { SpreadsheetEditor } from './editors/spreadsheet/SpreadsheetEditor'
import { SlideEditor } from './editors/slide/SlideEditor'
import { MarkdownHtmlEditor } from './editors/markdown/MarkdownHtmlEditor'
import { PdfViewer } from './editors/pdf/PdfViewer'
import { AboutPage } from './components/AboutPage'
import { appBase } from './lib/urls'
import { sanitizeSharedUDM } from './lib/sanitizeShared'
import { useI18n } from './i18n'
import { usePopupAutoFlip } from './hooks/usePopupAutoFlip'
import { Dropdown } from './components/Dropdown'
import { ConfirmDialog } from './components/ConfirmDialog'
import NetworkShareDialog from './components/NetworkShareDialog'
import { AskTextHost } from './lib/askText'
import { VbaUiHost } from './components/VbaUiHost'
import type { ConfirmChoice } from './components/ConfirmDialog'
import { decideOpen } from './lib/openroute'

type Tab = 'document' | 'spreadsheet' | 'slide' | 'markdown' | 'html' | 'pdf' | 'about'

// 应用版本号（底部状态栏展示；发版时同步更新）
const APP_VERSION = 'v0.8.46'
// [err-report-v2] 暴露版本给 window —— index.html 的崩溃覆盖层报送时读取
;(window as any).samofficeVersion = APP_VERSION

// 模块级空拼写错误数组：空结果复用同一引用，避免每次 setSpellErrors(新 [])
// 触发 DocumentEditor [spellErrors] effect（装饰重建 + setTick 重渲染）。
const EMPTY_SPELL_ERRORS: SpellError[] = []

// 工作表数据（含 SpreadsheetEditor 的列宽/冻结窗格/浮动图片元数据）
type SheetData = {
  name: string
  cells: Record<string, any>
  rows?: number
  cols?: number
  // 0 基列号 → 像素宽（默认 80px 不写入）
  colWidths?: Record<number, number>
  // 冻结窗格锚点单元格名（如 "C3"），空表示未冻结
  freeze?: string
  // 浮动图片（base64 不含 data: 前缀）
  images?: { row: number; col: number; base64: string; ext: string; width: number; height: number }[]
}

// 一个已打开的文件窗口（标签页）。持有该窗口的完整数据快照，切换时恢复，避免多文件互相覆盖。
interface OpenWindow {
  id: number
  type: Tab                      // 不含 'about'
  path: string
  title: string                 // 文件名（不含路径）
  doc?: Document
  md?: string
  html?: string
  sheets?: SheetData[]
  slides?: SlideData[]
  sheetSnapshot?: SheetData[] | null
  slideSnapshot?: SlideData[] | null
  pdf?: { url: string; name: string; nonce: number } | null
  sheetEpoch: number
  slideEpoch: number
  zoom: number
  spellErrors: SpellError[]
  // 会话内已解锁的文档保护哈希（按 path 记忆）：切换标签再切回时不重复要密码。
  // 仅存内存，不落盘；应用重启后仍需重新输入。空串 = 本会话已解锁（protect.hash 为空）。
  unlockedHash?: string
  // 上次保存（或刚打开）时的内容指纹。与当前内容指纹比对得出"脏"状态，
  // 改回原样即不再算脏，避免误报。pdf 为只读视图，恒不脏。
  savedFingerprint: string
}

type Theme = 'light' | 'dark' | 'auto'

// 规范化外部传入的文件路径：去掉首尾引号/空白，以及 file:// / file:\\ 协议前缀，
// 并把 /C:/xxx 还原为 C:/xxx，确保 os.ReadFile / ReadFile 能正确定位文件。
function normalizePath(raw: string): string {
  let p = String(raw).trim().replace(/^["']|["']$/g, '')
  const m = p.match(/^file:\/\/+\/?(.+)$/i) || p.match(/^file:\\+(.+)$/i)
  if (m) p = m[1]
  p = p.replace(/^\/([A-Za-z]:[\\/])/, '$1')
  return p.trim()
}

// round74（用户主诉③：每次保存都弹"替换文件"确认，macOS 上必现）：真实磁盘
// 路径判断 —— 旧版只认 Windows 盘符（C:\），macOS/Linux 的绝对路径以 / 开头
// 永远判否 → "快速保存"每次都弹"另存为"对话框，目标文件已存在时系统必问
// 「替换？」。Windows 正常、Linux 同样中招。补 /（POSIX 绝对路径）与
// \\（UNC 网络路径），快速保存即可静默覆盖当前文件，另存为仍走对话框。
function isRealDiskPath(p: string): boolean {
  return /^([A-Za-z]:[\\/]|\/|\\\\)/.test(String(p))
}

// base64 → Blob，用于本地模式读取 PDF 等二进制文件后在 WebView 中预览
function base64ToBlob(b64: string, mime: string): Blob {
  const bin = atob(b64)
  const len = bin.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

// base64 → UTF-8 字符串，用于读取 Markdown/HTML 等文本文件原文
function base64ToUtf8(b64: string): string {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder('utf-8').decode(bytes)
}

// 读取文本文件原文（base64）：优先使用 OpenFile 一并返回的 rawContent，
// 这样在远程/网页模式下（readFile 不可用）也能正确加载 Markdown/HTML 内容；
// 本地模式则回退到 backend.readFile。
async function loadRawText(result: any, backend: Backend | null, path: string): Promise<string> {
  if (result && typeof result.rawContent === 'string' && result.rawContent.length > 0) {
    return result.rawContent
  }
  if (backend?.readFile) {
    return await backend.readFile(path)
  }
  throw new Error('无法读取文件原文：rawContent 为空且 readFile 不可用')
}



function App() {
  const { t, lang, setLang } = useI18n()
  // 全局 popup 自动定位：检测越界并翻转对齐
  usePopupAutoFlip()

  // 默认文档模板：保留一个空段落（ProseMirror 的 doc 节点必须有内容），
  // 但不带任何欢迎/占位文字，满足“默认模板为空”的需求。
  const emptyDoc = useMemo<Document>(() => ({
    meta: { title: '' },
    blocks: [{ inline: [{ content: '' }], style: '', align: '' }]
  }), [t])

  const sampleMd = useMemo(() => `${t('sample.md.title')}

${t('sample.md.intro')}

${t('sample.md.features')}

${t('sample.md.split')}
${t('sample.md.toc')}
${t('sample.md.highlight')}
${t('sample.md.tables')}

${t('sample.md.codeExample')}

\`\`\`go
package main

import "fmt"

func main() {
    fmt.Println("Hello, SamOffice!")
}
\`\`\`

\`\`\`python
def greet(name):
    return f"Hello, {name}!"

print(greet("SamAI"))
\`\`\`

${t('sample.md.table')}

| ${t('sample.md.feature')} | ${t('sample.md.status')} |
|------|------|
| ${t('sample.md.doc')} | ✅ |
| ${t('sample.md.sheet')} | ✅ |
| ${t('sample.md.slide')} | ✅ |
| Markdown | ✅ |

${t('sample.md.quote')}

${t('sample.md.h3')}

${t('sample.md.more')}
`, [t])

  const sampleHtml = useMemo(() => `<!DOCTYPE html>
<html>
<head>
  <style>
    body { font-family: sans-serif; padding: 2rem; }
    h1 { color: #4f46e5; }
    .card { background: #f8fafc; padding: 1rem; border-radius: 8px; margin: 1rem 0; }
  </style>
</head>
<body>
  <h1>Hello from SamOffice</h1>
  <p>${t('sample.html.body')}</p>
  <div class="card">
    <strong>SamAI Group</strong> · ${t('sample.html.opensource')}
  </div>
  <ul>
    <li>${t('sample.html.preview')}</li>
    <li>${t('sample.html.source')}</li>
    <li>${t('sample.html.sandbox')}</li>
  </ul>
</body>
</html>`, [t])

  const [backend, setBackend] = useState<Backend | null>(null)
  const [doc, setDoc] = useState<Document>(emptyDoc)
  // 同步保存最新文档：避免保存按钮在 React 状态回流前读到旧 doc（丢最近编辑/图片）
  const latestDocRef = useRef<Document>(emptyDoc)
  const [spellErrors, setSpellErrors] = useState<SpellError[]>([])
  // round24 拼写检查改造：默认【不加载词典、不检查拼写】。仅在用户于审阅页点击
  // "拼写检查"按钮时经 runManualSpellCheck 手动触发（期间 spellChecking 驱动按钮
  // 显示"检查中…"）。编辑文档会使检查结果失效（handleDocChange 清空）。
  const [spellChecking, setSpellChecking] = useState(false)
  // 最近一次手动检查的文本：learnWord 后若结果仍在展示，用它原样重查
  const lastSpellTextRef = useRef('')
  // 打开 xlsx/xls 时传入表格编辑器的初始 sheet 数据；epoch 用于强制重挂载以加载新文件
  const [sheetInitial, setSheetInitial] = useState<SheetData[] | null>(null)
  // SpreadsheetEditor 回传的完整工作簿快照（含边框/合并/填充/列宽/图片），用于保存 xlsx
  const [sheetSnapshot, setSheetSnapshot] = useState<SheetData[] | null>(null)
  const [sheetEpoch, setSheetEpoch] = useState(0)
  // 当前表格文件自带的宏（xlsx/xlsm 宏部件 + VBA 模块）与原 vbaProject.bin，保存时写回文件
  const [sheetMacros, setSheetMacros] = useState<any[] | null>(null)
  const [sheetVbaProject, setSheetVbaProject] = useState<string>('')
  // SlideEditor 回传的最新幻灯片快照（EMU 坐标），用于保存 pptx
  const [slideSnapshot, setSlideSnapshot] = useState<SlideData[] | null>(null)
  // 待打开的 PDF（通过 prop 传给 PdfViewer，避免 setTimeout+全局事件竞态导致 loadPdf 未触发）
  const [pdfOpenSignal, setPdfOpenSignal] = useState<{ url: string; name: string; nonce: number } | null>(null)
  // 打开 pptx/ppt 时传入幻灯片编辑器的初始幻灯片数据；epoch 用于强制重挂载以加载新文件
  const [slideInitial, setSlideInitial] = useState<{ title: string; content: string; notes?: string }[] | null>(null)
  const [slideEpoch, setSlideEpoch] = useState(0)

  // === 多窗口（多标签）模型 ===
  // 默认不显示任何类型选项卡，只有"关于"；打开文件后才出现对应类型的窗口标签。
  // 打开同类型多个文件时，每个窗口一个标签，形如"文档：文件名"。
  const [windows, setWindows] = useState<OpenWindow[]>([])
  const [activeWindowId, setActiveWindowId] = useState<number | null>(null)
  const [dragTabId, setDragTabId] = useState<number | null>(null)
  // round51（问题1）：拖拽悬停的目标标签与插入侧（before/after）——驱动插入指示线
  const [dragOverTabId, setDragOverTabId] = useState<number | null>(null)
  const [dragOverSide, setDragOverSide] = useState<'before' | 'after' | null>(null)
  const winIdRef = useRef(1)
  const activeWindow = windows.find(w => w.id === activeWindowId) || null
  // round29：handleSlideSnapshot（useCallback []）读取最新活动窗口用
  const activeWindowRef = useRef<OpenWindow | null>(null)
  activeWindowRef.current = activeWindow

  // 当前激活窗口对应的"逻辑 tab"（用于渲染对应编辑器）；无激活窗口时为 about
  const tab = activeWindow ? activeWindow.type : 'about'
  // 当前激活窗口的文件路径
  const filePath = activeWindow ? activeWindow.path : ''

  // 文件名截断：超过 maxLen 个字用 … 省略
  const truncateName = (s: string, maxLen = 6) =>
    !s ? '' : s.length > maxLen ? s.slice(0, maxLen) + '…' : s
  // 类型前缀
  const typePrefix = (type: Tab) =>
    ({ document: t('tab.document'), spreadsheet: t('tab.spreadsheet'), slide: t('tab.slide'), markdown: t('tab.markdown'), html: t('tab.html'), pdf: t('tab.pdf') } as Record<string, string>)[type] || '文档'

  // 文档指纹：从文件解析出的 UDM 与 proseMirrorToUDM 回流的 UDM 在结构上并不全等
  // （后者是 PM 归一化结果，字段更规整、可选属性被补齐或省略）。若直接 JSON 比对，
  // 打开→编辑→撤销回原样后仍会被判为脏。故统一提炼为"语义内容"再比对：
  // 逐块取 [块类型, 纯文本, 关键格式]，忽略纯表现层与 undefined/空值差异。
  const docFingerprint = (d: any): string => {
    if (!d) return 'null'
    const inlineText = (inline: any): string => {
      if (!Array.isArray(inline)) return ''
      return inline.map((r: any) => {
        if (r == null) return ''
        if (typeof r === 'string') return r
        // 文本内容在两种来源中可能落在 content / text 字段
        if (typeof r.content === 'string') return r.content
        if (typeof r.text === 'string') return r.text
        if (Array.isArray(r.inline)) return inlineText(r.inline)
        return ''
      }).join('')
    }
    const blockSig = (b: any): any => {
      if (!b) return null
      if (Array.isArray(b.rows)) {
        // 表格：逐单元格取文本
        return ['table', b.rows.map((row: any) =>
          (row?.cells ?? row ?? []).map((c: any) => inlineText(c?.inline ?? c?.content ?? [])))]
      }
      if (b.type === 'image' || b.src) return ['image', b.src ?? '']
      if (b.formula || b.type === 'math') return ['math', b.formula ?? b.latex ?? '']
      return [b.type ?? 'p', b.level ?? 0, b.style ?? '', inlineText(b.inline)]
    }
    const blocks = Array.isArray(d.blocks) ? d.blocks.map(blockSig) : []
    // 文档级配置也要纳入：改了密码保护 / 页码设置同样算未保存改动
    return JSON.stringify({
      title: d.meta?.title ?? '',
      blocks,
      protect: d.protect ?? null,
      pageNumber: d.pageNumber ?? null,
      styles: d.styles ?? null,
    })
  }

  // 计算一个窗口的内容指纹：只纳入"会被写盘的内容"，排除 zoom / 拼写结果 / epoch
  // 等纯视图状态，避免缩放、拼写检查之类的操作被误判为文档改动。
  const fingerprintOf = (w: Partial<OpenWindow>): string => {
    switch (w.type) {
      case 'document':
        return docFingerprint(w.doc)
      case 'markdown':
        return w.md ?? ''
      case 'html':
        return w.html ?? ''
      case 'spreadsheet': {
        // 编辑器挂载即回传 snapshot，其结构（含 rows/cols）比初始 sheets 更宽，
        // 直接比对会导致"一打开就脏"。故统一归一化到 {name, cells}，且剔除空单元格。
        const src = w.sheetSnapshot ?? w.sheets ?? null
        if (!src) return 'null'
        return JSON.stringify(src.map((s: any) => {
          const cells: Record<string, any> = {}
          for (const [k, v] of Object.entries(s.cells ?? {})) {
            // 空值单元格在两种来源中表现不一致（缺失 vs 空对象），统一忽略
            if (v == null) continue
            if (typeof v === 'object' && Object.keys(v as object).length === 0) continue
            cells[k] = v
          }
          return { name: s.name, cells }
        }))
      }
      case 'slide': {
        const src = w.slideSnapshot ?? w.slides ?? null
        if (!src) return 'null'
        // 完整序列化（含 shapes/bg/paras），否则形状编辑不会被判为“脏”，且指纹不一致
        return JSON.stringify(src)
      }
      default:
        return '' // pdf / about：只读，恒不脏
    }
  }

  // 把当前顶层编辑状态捕获为窗口快照（用于切换/打开时保存当前窗口的改动）
  // 注意：unlockedHash 不在此捕获（它是窗口自身属性，不随编辑状态变，避免被 undefined 覆盖）
  const captureActive = (): Partial<OpenWindow> => ({
    doc,
    md: mdContent,
    html: htmlContent,
    sheets: sheetInitial ?? undefined,
    slides: slideInitial ?? undefined,
    sheetSnapshot: sheetSnapshot ?? undefined,
    slideSnapshot: slideSnapshot ?? undefined,
    pdf: pdfOpenSignal ?? undefined,
    sheetEpoch,
    slideEpoch,
    zoom: docZoom,
    spellErrors,
  })
  // 把窗口快照写回顶层编辑状态（切换到该窗口时恢复）
  const applyWindow = (w: OpenWindow) => {
    latestDocRef.current = w.doc ?? emptyDoc
    setDoc(w.doc ?? emptyDoc)
    setMdContent(w.md ?? sampleMd)
    setHtmlContent(w.html ?? '')
    // 保留全部字段（colWidths/freeze/images 等），否则窗口切换后重挂载会丢元数据
    setSheetInitial(w.sheets ? w.sheets.map(s => ({ ...s })) : null)
    setSlideInitial(w.slides ? w.slides.map(s => ({ ...s })) : null)
    setSheetSnapshot(w.sheetSnapshot ?? null)
    setSlideSnapshot(w.slideSnapshot ?? null)
    setPdfOpenSignal(w.pdf ?? null)
    // 避免编辑器在「当前激活的表格窗口刚被编辑过，紧接着用同一窗口快照 applyWindow」
    // 时被 remount：编辑器 key 是 `${activeWindowId}-${sheetEpoch}`，对每一次键变都会重建
    // 实例并从 sheetInitial 重新初始化，从而擦掉用户刚输入的内容。已知触发点有两处：
    //  ① 新建/打开表格后异步 readXLSX 回来，win.sheetEpoch = sheetEpoch+1 被 captureActive
    //     写入顶层实时状态，而 activeWindow 的 sheetEpoch 还沿用旧值，随后某处（如窗口
    //     关闭/切换，或活性窗口快照同步）拿这个快照.applyWindow → sheetEpoch 变 → editor
    //     remount → 第一个输入格子被清掉。
    //  ② activateWindowData / openResult 中 `win.sheetEpoch = sheetEpoch + 1` 写入后，再次
    //     applyWindow 到当前激活窗口（同一 id）时发生同样的 epoch 跳变。
    // 结论：同一 activeWindowId 的表格窗口上，把 sheetEpoch 设为「快照里的值」只会让 editor
    // key 变化触发一次 remount；所以只有在实际切换窗口（activeWindowId 变化）时才往快照
    // 里带 sheetEpoch/sheetInitial，否则始终别往顶层实时修改器里同步它 —— 编辑器自己通过
    // onSheetsChange 回传脏指纹，不需要顶层实时回写同步 epoch。
    const wasSpreadsheet = activeWindow?.type === 'spreadsheet' && activeWindow.id === w.id
    if (!wasSpreadsheet) {
      setSheetEpoch(w.sheetEpoch)
      // 切换表格窗口：sheetInitial 随快照恢复，equals 切换才生效
      const hadSheet = !!sheetInitial
      if (w.sheets) setSheetInitial(w.sheets.map(s => ({ ...s })))
    }
    setSlideEpoch(w.slideEpoch)
    setDocZoom(Number.isFinite(w.zoom) && w.zoom >= 20 && w.zoom <= 300 ? w.zoom : 100)
    setSpellErrors(w.spellErrors ?? [])
  }

  // 某个窗口当前是否有未保存改动。激活窗口需先用顶层实时状态覆盖，
  // 因为编辑中的最新内容还没回写进 windows 数组。
  const isWindowDirty = (w: OpenWindow): boolean => {
    if (w.type === 'pdf' || w.type === 'about') return false
    const live = w.id === activeWindowId ? { ...w, ...captureActive(), type: w.type } : w
    return fingerprintOf(live) !== w.savedFingerprint
  }

  // 统一处理打开结果：表格类文件切换到表格视图，其余切换到文档视图
  const openResult = async (result: any) => {
    const path: string = result.path || ''
    const decision = decideOpen(path, result.document)
    const sheets = decision.sheets
    const slides = decision.slides
    const isSheet = decision.tab === 'spreadsheet'
    // 当前打开文件要进入的目标视图类型
    const targetTab: Tab = isSheet ? 'spreadsheet'
      : decision.tab === 'slide' ? 'slide'
      : decision.tab === 'markdown' ? 'markdown'
      : decision.tab === 'html' ? 'html'
      : decision.tab === 'pdf' ? 'pdf'
      : 'document'
    try {
      recordRecentFile(path)
    } catch {}
    // 先保存当前激活窗口的编辑内容（保证切换/打开不会丢失改动）
    let savedSnapshot: Partial<OpenWindow> | null = null
    setWindows(prev => {
      if (activeWindowId == null) return prev
      savedSnapshot = captureActive()
      return prev.map(w => (w.id === activeWindowId ? { ...w, ...savedSnapshot! } : w))
    })

    // 用局部变量承接本次要载入的状态，便于同时写进窗口快照
    const win: Partial<OpenWindow> = { type: targetTab, path, title: path.split(/[\\/]/).pop() || path }
    if (isSheet && sheets && sheets.length) {
      let finalSheets = sheets
      // xlsx 直接走原生读取，完整保留边框/合并/填充等格式（绕开有损的 UDM 中转）
      setSheetMacros(null)
      setSheetVbaProject('')
      if (/\.xls[xm]?$/i.test(path) && backend) {
        try {
          // serverPath：远端模式上传时服务端落盘的原件路径（原生读取才能保留全部格式）
          const json = await backend.readXLSX(result.serverPath || path)
          const parsed = JSON.parse(json)
          if (parsed && Array.isArray(parsed.sheets) && parsed.sheets.length) {
            finalSheets = parsed.sheets
          }
          if (parsed && Array.isArray(parsed.macros) && parsed.macros.length) setSheetMacros(parsed.macros)
          if (parsed && typeof parsed.vbaProject === 'string') setSheetVbaProject(parsed.vbaProject)
        } catch (e) {
          console.warn('readXLSX failed, fall back to UDM sheets', e)
        }
      }
      setSheetInitial(finalSheets)
      setSheetEpoch(e => e + 1)
      setSheetSnapshot(null)
      win.sheets = finalSheets
      win.sheetEpoch = sheetEpoch + 1
    } else if (decision.tab === 'slide') {
      // 演示文稿：把 pptx 解析出的幻灯片数据传入幻灯片编辑器
      const initSlides = slides && slides.length ? slides : []
      setSlideInitial(initSlides)
      setSlideEpoch(e => e + 1)
      setSlideSnapshot(null)
      win.slides = initSlides
      win.slideEpoch = slideEpoch + 1
    } else if (decision.tab === 'markdown') {
      setSheetInitial(null)
      let md = sampleMd
      try {
        const b64 = await loadRawText(result, backend, path)
        md = base64ToUtf8(b64)
      } catch (e: any) {
        console.error('read markdown failed', e)
      }
      setMdContent(md)
      win.md = md
    } else if (decision.tab === 'html') {
      setSheetInitial(null)
      let html = ''
      try {
        const b64 = await loadRawText(result, backend, path)
        html = base64ToUtf8(b64)
      } catch (e: any) {
        console.error('read html failed', e)
      }
      setHtmlContent(html)
      win.html = html
    } else if (decision.tab === 'pdf') {
      setSheetInitial(null)
      try {
        // 读取 PDF 原始字节：优先 backend.readFile；否则直接走 Wails 绑定兜底
        let b64: string | undefined
        if (backend?.readFile) {
          b64 = await backend.readFile(path)
        } else {
          const appRead = (window as any).go?.main?.App?.ReadFile
          if (typeof appRead === 'function') b64 = await appRead(path)
        }
        if (b64) {
          const blob = base64ToBlob(b64, 'application/pdf')
          const url = URL.createObjectURL(blob)
          const sig = { url, name: path, nonce: Date.now() }
          setPdfOpenSignal(sig)
          win.pdf = sig
        } else {
          showToast(t('doc.openPdfFailed', { name: path }) || 'PDF 读取失败')
        }
      } catch (e: any) {
        console.error('read pdf failed', e)
        showToast(t('doc.openPdfFailed', { name: path }) || 'PDF 读取失败')
      }
    } else {
      setSheetInitial(null)
      setDoc(result.document)
      // round24：打开文件不再自动拼写检查（默认不检查，审阅页手动触发）
      win.doc = result.document
    }
    // 写入默认窗口字段
    win.zoom = docZoom
    win.spellErrors = []

    // 同 path 的窗口已存在则更新，否则新建；切换窗口时通过 applyWindow 恢复
    // 注意：先在外面算出 targetId（setWindows 的回调是异步的，不能在回调里赋值后再同步读取）
    const existingIdx = windows.findIndex(w => w.path === path && w.type === targetTab)
    const targetId = existingIdx >= 0 ? windows[existingIdx].id : winIdRef.current++
    const fullWin: OpenWindow = {
      id: targetId, type: targetTab, path, title: win.title || path.split(/[\\/]/).pop() || path,
      ...win,
      sheetEpoch: win.sheetEpoch ?? 0, slideEpoch: win.slideEpoch ?? 0,
      zoom: win.zoom ?? 100, spellErrors: win.spellErrors ?? [],
      // 刚打开即为"已保存"基线
      savedFingerprint: fingerprintOf({ ...win, type: targetTab }),
    } as OpenWindow
    setWindows(prev => {
      const idx = prev.findIndex(w => w.path === path && w.type === targetTab)
      return idx >= 0 ? prev.map(w => (w.id === targetId ? fullWin : w)) : [...prev, fullWin]
    })
    setActiveWindowId(targetId)
    applyWindow({
      id: targetId, type: targetTab, path, title: win.title || path.split(/[\\/]/).pop() || path,
      ...win,
      sheetEpoch: win.sheetEpoch ?? 0, slideEpoch: win.slideEpoch ?? 0,
      zoom: win.zoom ?? 100, spellErrors: win.spellErrors ?? [],
    } as OpenWindow)
    showToast(t('app.opened', { name: path }))
  }

  // 直接用一个已准备好的数据对象（如已读取的 PDF blob）激活/新建一个窗口标签。
  // 与 openResult 共用"保存当前窗口快照 + 新建/复用窗口 + 切换激活"的逻辑。
  const activateWindowData = (win: Partial<OpenWindow> & { type: Tab; path: string; title: string }) => {
    setWindows(prev => activeWindowId == null ? prev : prev.map(w => (w.id === activeWindowId ? { ...w, ...captureActive() } : w)))
    const existingIdx = windows.findIndex(w => w.path === win.path && w.type === win.type)
    const targetId = existingIdx >= 0 ? windows[existingIdx].id : winIdRef.current++
    const full = {
      id: targetId, ...win,
      sheetEpoch: win.sheetEpoch ?? 0, slideEpoch: win.slideEpoch ?? 0,
      zoom: win.zoom ?? docZoom, spellErrors: win.spellErrors ?? [],
      savedFingerprint: fingerprintOf(win),
    } as OpenWindow
    setWindows(prev => {
      const idx = prev.findIndex(w => w.path === win.path && w.type === win.type)
      return idx >= 0 ? prev.map(w => (w.id === targetId ? full : w)) : [...prev, full]
    })
    setActiveWindowId(targetId)
    applyWindow({
      id: targetId, ...win,
      sheetEpoch: win.sheetEpoch ?? 0, slideEpoch: win.slideEpoch ?? 0,
      zoom: win.zoom ?? docZoom, spellErrors: win.spellErrors ?? [],
    } as OpenWindow)
  }
  // 新建空白窗口后，等编辑器首次回传规范化内容时重设“已保存”基线，
  // 避免新建标签立刻显示未保存脏点。until 过期后不再生效（防止吞掉真实编辑）。
  const pendingBaselineRef = useRef<{ path: string; kind: 'document' | 'slide'; until: number } | null>(null)

  // DocumentEditor 内容回流：命中新建基线窗口时以回传 UDM 重设指纹基线
  // round26：文档保护解锁状态回传 —— 把会话内已解锁的哈希记入当前窗口快照，
  // 切换标签再切回时作为 initialUnlockHash 传给编辑器，避免重复要求输入密码。
  const handleUnlockChange = (hash: string) => {
    setWindows(prev => prev.map(w => (w.id === activeWindowId ? { ...w, unlockedHash: hash } : w)))
  }

  const handleDocChange = (d: Document) => {
    latestDocRef.current = d
    setDoc(d)
    // round24：编辑使拼写检查结果失效 —— 装饰在文档变化时已清（spellPlugin），
    // 这里同步清空错误列表，审阅按钮回到"拼写检查"待触发态。
    setSpellErrors(prev => (prev.length ? EMPTY_SPELL_ERRORS : prev))
    const p = pendingBaselineRef.current
    if (p && p.kind === 'document' && Date.now() <= p.until && activeWindow && activeWindow.path === p.path) {
      pendingBaselineRef.current = null
      setWindows(prev => prev.map(w => (w.id === activeWindow.id
        ? { ...w, savedFingerprint: fingerprintOf({ ...w, doc: d }) } : w)))
    }
  }

  // E2E 测试钩子（不影响生产逻辑）：scripts/e2e/*.mjs 用它模拟"打开文件"——
  // 走 activateWindowData 正规路径（建窗口标签 + applyWindow 恢复编辑状态），
  // 与真实打开完全一致，避免绕过状态导致测不到真实渲染。
  useEffect(() => {
    ;(window as any).__setDocForTest = (d: any) => {
      activateWindowData({ type: 'document', path: 'e2e-test.docx', title: 'E2E', doc: d })
    }
    ;(window as any).__setPdfForTest = (url: string, name: string) => {
      const sig = { url, name, nonce: Date.now() }
      setPdfOpenSignal(sig)
      activateWindowData({ type: 'pdf', path: name, title: name, pdf: sig })
    }
    // server 模式打开 xlsx：上传后走 openResult 正规流程（解析→建表格窗口）
    ;(window as any).__setSheetForTest = async (name: string) => {
      const base = window.location.origin
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = '.xlsx,.xlsm,.xls,.csv'
      // E2E 由 playwright setInputFiles 触发；此处只挂 onchange
      input.onchange = async () => {
        const file = input.files?.[0]
        if (!file) return
        const form = new FormData()
        form.append('file', file)
        const r = await fetch(`${base}/api/doc/open`, { method: 'POST', body: form })
        const result = await r.json()
        await openResult({ ...result, path: file.name, serverPath: result.path })
      }
      input.click()
    }
    // 形态3（wasm）：e2e 直传 File 走真实 uploadFile→openResult 链路（含 xlsx 字节缓存）
    ;(window as any).__setFileForTest = async (file: File) => {
      // backend 在 mount effect 里异步注入（wasm 判定同样异步）—— 轮询等待就绪
      for (let i = 0; i < 100 && !backend; i++) await new Promise(r => setTimeout(r, 100))
      if (!backend) throw new Error('backend 未就绪（e2e）')
      const result = await backend.uploadFile(file)
      await openResult({ ...result, path: file.name })
    }
    // 形态3（wasm）：e2e 触发导出（走 handleDownload 真实链路，含 PDF 懒加载）
    ;(window as any).__exportForTest = async (fmt: 'docx' | 'pdf' | 'pptx') => {
      await handleDownload(fmt)
    }
    return () => {
      ;(window as any).__setDocForTest = undefined
      ;(window as any).__setPdfForTest = undefined
      ;(window as any).__setSheetForTest = undefined
      ;(window as any).__setFileForTest = undefined
      ;(window as any).__exportForTest = undefined
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  })
  // SlideEditor 快照回流：同理重设幻灯片窗口基线。
  // round29：必须 useCallback 稳定引用 —— SlideEditor 的 effect
  // [slides, onSlidesChange, slidesToData] 依赖本函数，普通 const 每次
  // App 渲染都换新引用 → effect 重跑 → onSlidesChange(新对象) →
  // setSlideSnapshot → App 重渲染 → 无限循环（Maximum update depth
  // exceeded，打开 PPT 后 6s 44 次警告）。activeWindow 改走 ref 读最新值。
  const handleSlideSnapshot = useCallback((slides: SlideData[]) => {
    setSlideSnapshot(slides)
    const p = pendingBaselineRef.current
    if (p && p.kind === 'slide' && Date.now() <= p.until && activeWindowRef.current && activeWindowRef.current.path === p.path) {
      pendingBaselineRef.current = null
      const winId = activeWindowRef.current.id
      setWindows(prev => prev.map(w => (w.id === winId
        ? { ...w, slideSnapshot: slides, savedFingerprint: fingerprintOf({ ...w, slideSnapshot: slides }) } : w)))
    }
  }, [])

  // 新建空白文件：不经过磁盘，直接用内存初始数据激活一个新窗口标签。
  // path 使用不带盘符的伪路径（含扩展名），保证保存时永远走“另存为”对话框。
  const handleNewFile = (kind: 'document' | 'spreadsheet' | 'slide' | 'markdown' | 'txt') => {
    setFilesOpen(false)
    setMenuOpen(false)
    const seq = Date.now()
    if (kind === 'document') {
      const path = `新建文档-${seq}.docx`
      pendingBaselineRef.current = { path, kind: 'document', until: Date.now() + 1500 }
      activateWindowData({ type: 'document', path, title: t('app.untitled'), doc: emptyDoc })
    } else if (kind === 'spreadsheet') {
      const path = `新建表格-${seq}.xlsx`
      setSheetMacros(null); setSheetVbaProject('')
      activateWindowData({
        type: 'spreadsheet', path, title: t('app.untitled'),
        sheets: [{ name: t('app.sheet1') || 'Sheet1', cells: {} }],
        sheetEpoch: sheetEpoch + 1,
      })
    } else if (kind === 'slide') {
      const path = `新建演示-${seq}.pptx`
      pendingBaselineRef.current = { path, kind: 'slide', until: Date.now() + 1500 }
      activateWindowData({
        type: 'slide', path, title: t('app.untitled'),
        slides: [{ title: '', content: '', bg: '#ffffff', shapes: [], pageW: 12192000, pageH: 6858000 } as SlideData],
        slideEpoch: slideEpoch + 1,
      })
    } else if (kind === 'txt') {
      // round63：新建纯文本 —— 同 markdown 编辑器载入，路径带 .txt 扩展
      //（保存/另存为沿用 txt；编辑器右键含复制/剪切/粘贴/全选）
      const path = `新建文本-${seq}.txt`
      activateWindowData({ type: 'markdown', path, title: t('app.newTextFile'), md: '' })
    } else {
      const path = `新建笔记-${seq}.md`
      activateWindowData({ type: 'markdown', path, title: t('app.untitled'), md: '' })
    }
  }

  const [toast, setToast] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const [, setRecentRev] = useState(0)
  const [isMobile, setIsMobile] = useState(false)
  const [spellPanelOpen, setSpellPanelOpen] = useState(false)
  const [apiDialogOpen, setApiDialogOpen] = useState(false)
  const [netDialogOpen, setNetDialogOpen] = useState(false)
  // 公网共享模式（aitun 隧道）是否运行中 —— 运行中才在文档右上角露出分享按钮
  const [remoteShareOn, setRemoteShareOn] = useState(false)
  // 分享打开完整编辑器：URL 含 ?share=<token>&mode=r|w
  const shareToken = useMemo(() => new URLSearchParams(window.location.search).get('share'), [])
  const shareMode = useMemo(() => new URLSearchParams(window.location.search).get('mode') || 'w', [])
  const [shareHtml, setShareHtml] = useState<string | null>(null)
  const [shareTitle, setShareTitle] = useState('')
  const [shareReady, setShareReady] = useState(!shareToken)
  useEffect(() => {
    if (!shareToken) return
    const seg = shareMode === 'r' ? 'r' : 'w'
    fetch(`/s/${seg}/${shareToken}/data`)
      .then(r => r.json())
      .then(d => { setShareHtml(String(d?.html || '')); setShareTitle(String(d?.title || '')); setShareReady(true) })
      .catch(() => setShareReady(true))
  }, [shareToken, shareMode])
  useEffect(() => {
    let cancelled = false
    const tick = async () => {
      const api = (window as any).go?.main?.App
      if (!api?.TunnelStatus) return
      try {
        const s = await api.TunnelStatus()
        if (!cancelled) setRemoteShareOn(!!s?.running)
      } catch { /* ignore */ }
    }
    void tick()
    const id = setInterval(tick, 8000)
    return () => { cancelled = true; clearInterval(id) }
  }, [])
  const [apiDocText, setApiDocText] = useState('')
  const [apiLiveBase, setApiLiveBase] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const [theme, setTheme] = useState<Theme>(
    () => (localStorage.getItem('samoffice_theme') as Theme) || 'auto'
  )
  const [wordCount, setWordCount] = useState(0)
  const [charCount, setCharCount] = useState(0)
  const [docZoom, setDocZoom] = useState(100)
  const [slideZoom, setSlideZoom] = useState(100)
  // 底部状态栏高度写进 CSS 变量，编辑器全屏浮层（多页视图）据此避开状态栏，
  // 让右下角的百分比/加减号缩放控件始终可见可用
  const footerRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const el = footerRef.current
    if (!el) return
    const upd = () => document.documentElement.style.setProperty('--app-footer-h', el.offsetHeight + 'px')
    upd()
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(upd); ro.observe(el) }
    window.addEventListener('resize', upd)
    return () => { ro?.disconnect(); window.removeEventListener('resize', upd) }
  }, [])
  const [mdContent, setMdContent] = useState(sampleMd)
  const [htmlContent, setHtmlContent] = useState(sampleHtml)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 2500)
  }, [])





  // === API 文档按钮：拉取 SamOffice-API.md，自动复制到剪贴板并弹窗展示 ===
  // 复制给智能体后，智能体即可通过 /api/lib/* 与 /api/doc/* 直接创建、编辑、保存、打开各类文档。
  const copyTextToClipboard = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text)
        return true
      }
    } catch {}
    // 回退：临时 textarea + execCommand（Wails WebView2 / 旧浏览器兼容）
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.focus()
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      return ok
    } catch {
      return false
    }
  }

  // Escape 关闭顶栏弹出菜单（Files 下拉、移动端汉堡菜单）
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (filesOpen) { setFilesOpen(false); e.preventDefault() }
      else if (menuOpen) { setMenuOpen(false); e.preventDefault() }
      else if (spellPanelOpen) { setSpellPanelOpen(false); e.preventDefault() }
      else if (apiDialogOpen) { setApiDialogOpen(false); e.preventDefault() }
      else if (netDialogOpen) { setNetDialogOpen(false); e.preventDefault() }
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [filesOpen, menuOpen, spellPanelOpen, apiDialogOpen, netDialogOpen])

  // 主题应用
  useEffect(() => {
    const applyTheme = () => {
      const isDark = theme === 'dark' ||
        (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light')
      // 切换 hljs 主题
      const lightLink = document.getElementById('hljs-light') as HTMLLinkElement
      const darkLink = document.getElementById('hljs-dark') as HTMLLinkElement
      if (lightLink && darkLink) {
        lightLink.disabled = isDark
        darkLink.disabled = !isDark
      }
    }
    applyTheme()
    if (theme === 'auto') {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      mq.addEventListener('change', applyTheme)
      return () => mq.removeEventListener('change', applyTheme)
    }
  }, [theme])

  const [apiBaseUrl, setApiBaseUrl] = useState('')
  // 人机共用文档同步状态（智能体写服务器上的同一份文档，界面每2秒拉新版本打开）
  const [sharedEpoch, setSharedEpoch] = useState(0)
  const sharedVersionRef = useRef(0)
  const sharedTokenRef = useRef<string>((() => { try { return sessionStorage.getItem('sam-shared-token') || '' } catch { return '' } })())
  const sharedPushedRef = useRef('')
  const sharedAppliedRef = useRef('')
  const sharedLiveRef = useRef<any>(null)
  const activateRef = useRef<any>(null)
  const getBaseRef = useRef<any>(null)
  const sheetEpochRef = useRef(0)
  const slideEpochRef = useRef(0)


  // Get API base URL — called on every save/open in case port wasn't ready on init
  const getApiBase = async (): Promise<string> => {
    if (apiBaseUrl) return apiBaseUrl
    const wailsApp = (window as any).go?.main?.App
    if (wailsApp && typeof wailsApp.HTTPPort === 'function') {
      try {
        const port = await wailsApp.HTTPPort()
        if (port > 0) {
          const url = `http://127.0.0.1:${port}`
          setApiBaseUrl(url)
          return url
        }
      } catch {}
    }
    // 普通浏览器/网关模式：用页面所在目录（相对），支持 /<key>/ 子路径挂载
    return appBase()
  }

  // === API 文档按钮：拉取 SamOffice-API.md，自动复制到剪贴板并弹窗展示 ===
  // 复制给智能体后，智能体即可通过 /api/lib/* 与 /api/doc/* 直接创建、编辑、保存、打开各类文档。
  // 每帧把最新闭包存进 ref，供共用文档轮询在两次渲染之间取到当前窗口内容
  activateRef.current = activateWindowData
  getBaseRef.current = getApiBase
  sheetEpochRef.current = sheetEpoch
  slideEpochRef.current = slideEpoch
  sharedLiveRef.current = { tab, filePath, doc, mdContent, htmlContent, sheetSnapshot, slideSnapshot, backendMode: backend?.mode }

  // 人机共用同一份文档：每2秒问一次服务器。智能体写了新版就立刻在本机打开；
  // 真人改了就推回去（updated_by=user），智能体下一次 GET 就能读到。不下载任何文件。
  useEffect(() => {
    if (shareToken) return
    let cancelled = false
    const specToUDM = (content: any, title: string): any => {
      const c = content && typeof content === 'object' ? content : {}
      const udm = c.document && typeof c.document === 'object' ? c.document : c
      // 智能体写入的 UDM 可能带方言字段（inlines/text/cells/list/HeadingN/非法 styles），
      // 进编辑器前统一归一化，避免 TypeError / ProseMirror RangeError 整页崩溃
      if (Array.isArray(udm.blocks)) return sanitizeSharedUDM(udm)
      const metaTitle = String(udm.title || title || '智能体文档')
      const els = Array.isArray(udm.elements) ? udm.elements : []
      const runsOf = (e: any) => Array.isArray(e.runs) && e.runs.length
        ? e.runs.map((r: any) => ({ content: String(r.text ?? r.content ?? ''), bold: !!r.bold, italic: !!r.italic, color: r.color || undefined, font: r.font || undefined, fontSize: r.size || e.fontSize || undefined }))
        : [{ content: String(e.text ?? ''), font: e.font || undefined, fontSize: e.fontSize || undefined }]
      const blocks = els.map((e: any) => {
        switch (e.type) {
          case 'heading': return { level: e.level || 1, inline: runsOf(e), align: e.align || '' }
          case 'list': return { items: (e.items || []).map((it: any) => [{ inline: [{ content: String(it) }], style: '', align: '' }]), ordered: !!e.ordered, style: '' }
          case 'table': return { rows: (e.rows || []).map((row: any, ri: number) => (row || []).map((cell: any) => ({ inline: [{ content: String(cell ?? '') }], isHeader: ri === 0 }))), width: [] }
          case 'code': return { language: e.language || '', code: e.code ?? e.text ?? '' }
          case 'toc': return { inline: [{ content: '目录' }], style: '', align: '' }
          default: {
            const b: any = { inline: runsOf(e), style: '', align: e.align || '' }
            const props: any = {}
            if (e.firstLineIndent) props.firstLine = `${e.firstLineIndent}em`
            if (e.lineSpacing) props.lineHeight = String(e.lineSpacing)
            if (e.spaceBefore) props.spaceBefore = e.spaceBefore
            if (e.spaceAfter) props.spaceAfter = e.spaceAfter
            if (Object.keys(props).length) b.props = props
            return b
          }
        }
      })
      return { meta: { title: metaTitle }, blocks: blocks.length ? blocks : [{ inline: [{ content: '' }], style: '', align: '' }] }
    }
    const xlsxToSheets = (content: any): any[] => {
      const rawSheets: any[] = Array.isArray(content) ? content : (Array.isArray(content?.sheets) ? content.sheets : [content && typeof content === 'object' ? content : []])
      const colToNum = (letters: string) => { let n = 0; for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1 }
      const keyOf = (k: string) => { const m = /^([A-Za-z]+)(\d+)$/.exec(k); if (m) return `${parseInt(m[2], 10) - 1}-${colToNum(m[1])}`; return k }
      return (rawSheets.length ? rawSheets : [{ name: 'Sheet1', cells: {} }]).map((sh: any, si: number) => {
        const cells: Record<string, any> = {}
        const put = (k: string, v: any) => { if (v == null) return; if (typeof v === 'object') { cells[keyOf(k)] = { ...v, value: v.value != null ? String(v.value) : '' } } else { cells[keyOf(k)] = { value: String(v) } } }
        if (sh && Array.isArray(sh.rows)) {
          (sh.headers || []).forEach((h: any, ci: number) => { cells[`0-${ci}`] = { value: String(h), bold: true } })
          sh.rows.forEach((row: any, ri: number) => { (row || []).forEach((v: any, ci: number) => put(`${ri + 1}-${ci}`, v)) })
        } else if (sh && sh.cells) {
          Object.entries(sh.cells).forEach(([k, v]) => put(k, v))
        }
        const colWidths: any = {}
        if (sh?.colWidths) { Object.entries(sh.colWidths).forEach(([k, v]: any) => { const idx = /^\d+$/.test(k) ? parseInt(k, 10) : colToNum(k); const w = Number(v); if (Number.isFinite(w) && w > 0) colWidths[idx] = w > 30 ? w : Math.round(w * 8) }) }
        const out: any = { name: String(sh?.name || `Sheet${si + 1}`), cells }
        if (Object.keys(colWidths).length) out.colWidths = colWidths
        if (sh?.freeze) out.freeze = String(sh.freeze)
        return out
      })
    }
    const pptxToSlides = (content: any): any[] => {
      const c = content && typeof content === 'object' ? content : {}
      const raw: any[] = Array.isArray(c.slides) ? c.slides : []
      const pageW = Number(c.pageW) || 12192000, pageH = Number(c.pageH) || 6858000
      return raw.map((s: any) => {
        if (Array.isArray(s.shapes)) return { title: String(s.title || ''), content: String(s.content || (Array.isArray(s.bullets) ? s.bullets.join('\n') : '')), notes: s.notes || '', bg: s.bg, shapes: s.shapes, pageW: s.pageW || pageW, pageH: s.pageH || pageH, transition: s.transition, masterShapes: s.masterShapes }
        const bullets: string[] = Array.isArray(s.bullets) ? s.bullets.map(String) : (typeof s.content === 'string' ? s.content.split('\n').filter(Boolean) : [])
        const titleText = String(s.title || '')
        const shapes: any[] = []
        if (titleText) shapes.push({ kind: 'text', x: Math.round(pageW * 0.06), y: Math.round(pageH * 0.08), cx: Math.round(pageW * 0.88), cy: Math.round(pageH * 0.16), text: titleText, sizePt: 36, bold: true, align: 'l', paras: [{ runs: [{ text: titleText, sizePt: 36, bold: true }] }] })
        if (bullets.length) shapes.push({ kind: 'text', x: Math.round(pageW * 0.06), y: Math.round(pageH * 0.3), cx: Math.round(pageW * 0.88), cy: Math.round(pageH * 0.6), text: bullets.join('\n'), sizePt: 20, align: 'l', paras: bullets.map(t => ({ runs: [{ text: t, sizePt: 20 }] })) })
        return { title: titleText, content: bullets.join('\n'), notes: String(s.notes || ''), bg: s.bg, shapes, pageW, pageH }
      })
    }
    const applyShared = (kind: string, title: string, content: any) => {
      const act = activateRef.current; if (!act) return
      const clean = (title || '').replace(/\.[^.]+$/, '').trim() || '智能体文档'
      setSharedEpoch(e => e + 1)
      if (kind === 'docx') act({ type: 'document', path: `${clean}.docx`, title: clean, doc: specToUDM(content, title) })
      else if (kind === 'xlsx') { act({ type: 'spreadsheet', path: `${clean}.xlsx`, title: clean, sheets: xlsxToSheets(content), sheetEpoch: sheetEpochRef.current + 1 }); setSheetEpoch(e => e + 1) }
      else if (kind === 'pptx') { act({ type: 'slide', path: `${clean}.pptx`, title: clean, slides: pptxToSlides(content), slideEpoch: slideEpochRef.current + 1 }); setSlideEpoch(e => e + 1) }
      else if (kind === 'md' || kind === 'markdown') act({ type: 'markdown', path: `${clean}.md`, title: clean, md: typeof content === 'string' ? content : String(content?.text || content?.content || '') })
      else if (kind === 'html') act({ type: 'html', path: `${clean}.html`, title: clean, html: typeof content === 'string' ? content : String(content?.html || content?.content || '') })
      else if (kind === 'pdf') {
        const b64 = String(typeof content === 'string' ? content : (content?.base64 || '')).replace(/^data:.*;base64,/, '')
        try {
          const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
          const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
          act({ type: 'pdf', path: `${clean}.pdf`, title: clean, pdf: { url, name: `${clean}.pdf`, nonce: Date.now() } })
        } catch {}
      }
    }
    const currentContent = () => {
      const L: any = sharedLiveRef.current; if (!L || !L.filePath) return null
      const title = L.filePath.split(/[\\/]/).pop() || ''
      switch (L.tab) {
        case 'document': return { kind: 'docx', title, content: L.doc }
        case 'spreadsheet': return L.sheetSnapshot ? { kind: 'xlsx', title, content: { sheets: L.sheetSnapshot } } : null
        case 'slide': return L.slideSnapshot ? { kind: 'pptx', title, content: { pageW: L.slideSnapshot[0]?.pageW, pageH: L.slideSnapshot[0]?.pageH, slides: L.slideSnapshot } } : null
        case 'markdown': return { kind: 'md', title, content: L.mdContent }
        case 'html': return { kind: 'html', title, content: L.htmlContent }
        default: return null
      }
    }
    const tick = async () => {
      if (cancelled) return
      const L: any = sharedLiveRef.current
      if (!L || L.backendMode === 'wasm') return
      try {
        const base = await (getBaseRef.current ? getBaseRef.current() : appBase())
        const tokQ = new URLSearchParams(window.location.search).get('token') || ''
        const q = tokQ ? `?token=${encodeURIComponent(tokQ)}` : ''
        const r = await fetch(`${base}/api/shared/heartbeat${q}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ since: sharedVersionRef.current, kind: (currentContent() as any)?.kind || '', title: L.filePath ? L.filePath.split(/[\\/]/).pop() : '', token: sharedTokenRef.current }) })
        if (!r.ok) return
        const d: any = await r.json().catch(() => null)
        if (!d || cancelled) return
        if (d.token) { sharedTokenRef.current = d.token; try { sessionStorage.setItem('sam-shared-token', d.token) } catch {} }
        if (d.exists && d.version > sharedVersionRef.current && d.changed && d.content !== undefined && d.updated_by !== 'user') {
          sharedVersionRef.current = d.version
          try { sharedAppliedRef.current = JSON.stringify(d.content) } catch {}
          applyShared(String(d.kind || 'docx'), String(d.title || ''), d.content)
          return
        }
        if (d.exists && d.version > sharedVersionRef.current) sharedVersionRef.current = d.version
        const cur: any = currentContent()
        if (cur && cur.content !== undefined && cur.content !== null) {
          let fp = ''
          try { fp = JSON.stringify(cur.content) } catch { return }
          if (fp && fp !== sharedPushedRef.current && fp !== sharedAppliedRef.current) {
            const pr = await fetch(`${base}/api/shared/session${q}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: cur.kind, title: cur.title, content: cur.content, updated_by: 'user' }) })
            if (pr.ok) {
              const pd: any = await pr.json().catch(() => null)
              sharedPushedRef.current = fp; sharedAppliedRef.current = fp
              if (pd && pd.version) sharedVersionRef.current = pd.version
            }
          }
        }
      } catch {}
    }
    void tick()
    const id = setInterval(() => { void tick() }, 2000)
    return () => { cancelled = true; clearInterval(id) }
  }, [shareToken])


    const openApiDialog = useCallback(async () => {
    let md = ''
    try {
      const resp = await fetch('SamOffice-API.md', { cache: 'no-store' })
      md = resp.ok ? await resp.text() : ''
    } catch {}
    if (!md) {
      showToast(t('app.apiCopyFailed'))
      return
    }
    let base = ''
    try { base = await getApiBase() } catch {}
    setApiLiveBase(base)
    // 复制文本 = 文档 + 当前实例基地址（智能体拿到即可直接调用）
    const liveNote = base
      ? `\n> **当前运行实例**：BASE = ${base} （立即可用，health 检查 GET ${base}/api/health）\n`
      : ''
    const full = md + '\n---\n' + liveNote
    setApiDocText(full)
    setApiDialogOpen(true)
    const ok = await copyTextToClipboard(full)
    showToast(ok ? t('app.apiCopied') : t('app.apiCopyFailed'))
  }, [getApiBase, showToast, t])

  useEffect(() => {
    try { (window as any).go?.main?.App?.LogError?.('MOUNT_OK') } catch {}
    // Try to get port immediately, then retry after 1s if not ready
    getApiBase()
    const timer = setTimeout(() => getApiBase(), 1000)
    const b = createBackend()
    setBackend(b)
    // 右键"打开方式"/命令行传入的文件：启动时直接打开该文件而非默认模板。
    let cancelled = false
    // 规范化启动参数路径：处理 Windows "打开方式"可能传入的 file:// / file:/// / file:\\ 形式，
    // 以及首尾引号；并把 /C:/xxx 还原为 C:/xxx（否则 openFile 读不到文件会静默回退到模板）。
    const normalizeStartupPath = (raw: string): string => normalizePath(raw)
    const tryOpenStartupFile = async () => {
      // 注意：此处不依赖 createBackend() 判定出的 b.mode，因为 Wails 绑定在挂载瞬间可能
      // 尚未注入，会导致 b 被误判为 RemoteBackend 而跳过本逻辑。改为直接探测 window.go.main.App。
      for (let attempt = 0; attempt < 20; attempt++) {
        if (cancelled) return
        const app = (window as any).go?.main?.App
        if (!app || !app.GetStartupArgs) {
          await new Promise(r => setTimeout(r, 150))
          continue
        }
        let rawArgs: string[] = []
        try { rawArgs = await app.GetStartupArgs() } catch { rawArgs = [] }
        try { app.LogError?.('STARTUP_ARGS: ' + JSON.stringify(rawArgs)) } catch {}
        const raw = (rawArgs || [])[0]
        const path = raw ? normalizeStartupPath(raw) : ''
        if (!path) {
          // 绑定就绪但确实没有文件参数：保留默认模板
          return
        }
        try {
          // 优先用 LocalBackend；若 createBackend 误判为 remote，则直接用 app 绑定打开
          const opener = (b && b.mode === 'local') ? b : { openFile: (pp: string) => app.OpenFile(pp) }
          const result = await opener.openFile(path)
          if (cancelled) return
          openResult(result)
          try { app.LogError?.('STARTUP_OPEN_OK: ' + (result.path || path)) } catch {}
          return
        } catch (e: any) {
          console.error('open startup file failed', e)
          try { app.LogError?.('STARTUP_OPEN_FAIL: ' + path + ' :: ' + (e?.message || String(e))) } catch {}
          showToast(t('app.openFailed', { msg: (e?.message || String(e)) + '  (' + path + ')' }))
          return
        }
      }
      try { (window as any).go?.main?.App?.LogError?.('STARTUP_NO_BINDING') } catch {}
    }
    tryOpenStartupFile()

    // 单实例：第二个 SamOffice 实例(或再次双击文档)启动时会把文件路径通过此事件转发过来。
    // 这里复用当前窗口打开该文件，窗口已在后端最大化，无需新建窗口。
    const onSecondInstance = (args: any) => {
      const arr = Array.isArray(args) ? args : [args]
      const path = arr.find((a: any) => typeof a === 'string' && /\.(docx?|xlsx?|pptx?|ppsx?|potx?|pdf|md|markdown|mdx|html?|txt|rtf|csv)$/i.test(a))
      if (!path) return
      void openViaApp(path)
    }
    const rt: any = (window as any).runtime
    if (rt && typeof rt.EventsOn === 'function') {
      rt.EventsOn('second-instance-open', onSecondInstance)
    }
    // 监听已就位：通知后端重放启动期间缓存的外部打开请求（macOS 双击文档冷启动时，
    // odoc 事件往往早于本组件挂载，后端会先缓存再由此处触发）。
    try { (window as any).go?.main?.App?.NotifyFrontendReady?.() } catch {}

    const checkMobile = () => setIsMobile(window.innerWidth <= 768)
    checkMobile()
    window.addEventListener('resize', checkMobile)
    return () => {
      cancelled = true
      clearTimeout(timer)
      window.removeEventListener('resize', checkMobile)
      const rt: any = (window as any).runtime
      if (rt && typeof rt.EventsOff === 'function') {
        rt.EventsOff('second-instance-open', onSecondInstance)
      }
    }
  }, [])

  // 从最近打开列表点击：先确认文件还在，不存在则移除该条记录，不再尝试打开
  const openRecentFile = async (path: string) => {
    const app: any = (window as any).go?.main?.App
    try {
      if (app && typeof app.FileExists === 'function' && !(await app.FileExists(path))) {
        removeRecentFile(path)
        setRecentRev(r => r + 1)
        showToast(t('app.recentMissing', { name: path.split(/[\\/]/).pop() || path }))
        return
      }
    } catch { /* 检查失败时按原流程尝试打开 */ }
    void openViaApp(path)
  }

  // 由单实例事件(onSecondInstance)调用：在当前窗口中打开文件，不新建窗口。
  // 直接复用统一的 openResult 处理各类型文件（docx/xlsx/pdf/md/html），后端已负责最大化窗口。
  const openViaApp = async (path: string) => {
    if (!path) return
    path = normalizePath(path)
    setLoading(true)
    showToast(t('app.opening', { name: path }))
    try {
      const app: any = (window as any).go?.main?.App
      if (!app) {
        showToast(t('app.openFailed', { msg: 'binding not ready' }))
        setLoading(false)
        return
      }
      const result = await app.OpenFile(path)
      if (!result || (result as any).error) {
        showToast(t('app.openFailed', { msg: (result as any)?.error || 'unknown' }))
        setLoading(false)
        return
      }
      // 确保 backend 已就绪（PDF 分支依赖 backend.readFile）
      if (!backend) {
        const b = createBackend()
        setBackend(b)
      }
      await openResult(result)
      setSpellErrors([])
      try { app.SetCurrentFilePath?.(path) } catch {}
    } catch (e: any) {
      console.error('open via app failed', e)
      const msg = e?.message || String(e)
      // 文件已不存在（被移动/删除）：顺手从最近打开列表清掉
      if (/no such file|cannot find the file|does not exist|not found|找不到|不存在/i.test(msg)) {
        removeRecentFile(path)
        setRecentRev(r => r + 1)
      }
      showToast(t('app.openFailed', { msg: msg + '  (' + path + ')' }))
    } finally {
      setLoading(false)
    }
  }

  // 字数统计
  useEffect(() => {
    const text = doc.blocks?.map(b => {
      if (b && Array.isArray((b as any).inline)) return (b as any).inline.map((i: any) => i.content || '').join('') || ''
      if ('code' in b) return (b as any).code || ''
      return ''
    }).join(' ') || ''
    setCharCount(text.length)
    setWordCount(text.trim() ? text.trim().split(/\s+/).length : 0)
  }, [doc])

  // round24 拼写检查改造：手动触发（审阅页按钮）。仅在此处调用后端 SpellCheck ——
  // 首次调用会让 Go 侧同步加载内置词典（数秒），spellChecking 驱动按钮显示"检查中"。
  // 不再有 500ms 防抖自动检查：打开文件/编辑文档都不触发（用户明确要求默认不检查）。
  const runManualSpellCheck = useCallback(async (text: string) => {
    if (!backend || !text.trim() || spellChecking) return
    // 形态3（wasm）：免字库设计，无内置词典 —— 兜底拦截（按钮已按 mode 隐藏）
    if (backend.mode === 'wasm') return
    setSpellChecking(true)
    lastSpellTextRef.current = text
    try {
      const errs = await backend.spellCheck(text, lang)
      // 引用稳定：结果为空时复用模块级空数组，避免无谓的装饰重建
      setSpellErrors(errs.length ? errs : EMPTY_SPELL_ERRORS)
    } catch (e) {
      console.error('spell check failed', e)
    } finally {
      setSpellChecking(false)
    }
  }, [backend, lang, spellChecking])

  const handleOpenFile = async () => {
    if (!backend) return
    setMenuOpen(false)

    // 本地模式：使用系统原生“打开”对话框，拿到真实磁盘路径（用于后续“保存”覆盖）
    if (backend.mode === 'local') {
      let path = ''
      try {
        path = await backend.openFileDialog()
      } catch (e: any) {
        showToast(t('app.openFailed', { msg: e.message }))
        return
      }
      if (!path) return // 用户取消

      // PDF 直接读取字节并打开（走 openResult 统一处理窗口标签）
      if (path.toLowerCase().endsWith('.pdf')) {
        setLoading(true)
        showToast(t('app.opening', { name: path }))
        try {
          if (!backend) { const b = createBackend(); setBackend(b) }
          const result = await (window as any).go?.main?.App?.OpenFile(normalizePath(path))
          if (result && !result.error) {
            await openResult(result)
          } else {
            showToast(t('app.openFailed', { msg: (result as any)?.error || 'unknown' }))
          }
        } catch (e: any) {
          showToast(t('app.openFailed', { msg: e.message }))
        } finally {
          setLoading(false)
        }
        return
      }

      setLoading(true)
      showToast(t('app.opening', { name: path }))
      try {
        const result = await backend.openFile(path)
        openResult(result)
      } catch (e: any) {
        showToast(t('app.openFailed', { msg: e.message }))
      } finally {
        setLoading(false)
      }
      return
    }

    // 远程模式：HTML 文件输入 → 上传
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.docx,.doc,.md,.markdown,.xlsx,.xlsm,.pptx,.pdf'
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return

      // PDF 文件：用 blob URL 加载，激活为 PDF 窗口标签
      if (file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf') {
        showToast(t('app.opening', { name: file.name }))
        // 通过 prop 传给 PdfViewer，避免全局事件在组件挂载前触发而丢失
        const url = URL.createObjectURL(file)
        const sig = { url, name: file.name, nonce: Date.now() }
        setPdfOpenSignal(sig)
        activateWindowData({ type: 'pdf', path: file.name, title: file.name, pdf: sig })
        return
      }

      setLoading(true)
      showToast(t('app.opening', { name: file.name }))
      try {
        // 形态3（wasm）：File 字节直通 wasm 解析（无服务器）；原始字节已由
        // WasmBackend 缓存，xlsx 打开时 readXLSX 按文件名回取（完整格式）
        if (backend.mode === 'wasm') {
          const result = await backend.uploadFile(file)
          await openResult({ ...result, path: file.name })
          showToast(t('app.opened', { name: file.name }))
          return
        }
        // Use HTTP API directly (works in both local and remote mode)
        const base = await getApiBase()
        const form = new FormData()
        form.append('file', file)
        const r = await fetch(`${base}/api/doc/open`, { method: 'POST', body: form })
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const result = await r.json()
        // 统一走 openResult 处理各类型（表格/MD/HTML/文档），并创建窗口标签。
        // openResult 内部会按 decideOpen 路由；MD/HTML 分支会读取原文。
        // serverPath = 服务端落盘的上传原件路径：xlsx 打开时用它走原生读取（完整格式）
        await openResult({ ...result, path: file.name, serverPath: result.path })
        showToast(t('app.opened', { name: file.name }))
      } catch (e: any) {
        showToast(t('app.openFailed', { msg: e.message }))
      } finally {
        setLoading(false)
      }
    }
    input.click()
  }

  // 本地模式：通过 Wails 的 OnFileDrop 获取拖放文件的真实磁盘路径（浏览器 File.path 不可得）
  const openLocalPaths = async (paths: string[]) => {
    if (!paths || paths.length === 0) return
    if (!backend) return

    for (const rawPath of paths) {
      const path = normalizePath(rawPath)
      const lower = path.toLowerCase()
      const name = path.split(/[\\/]/).pop() || path
      setLoading(true)
      showToast(t('app.opening', { name: path }))
      try {
        if (lower.endsWith('.pdf')) {
          const result = await (window as any).go?.main?.App?.OpenFile(path)
          if (result && !result.error) await openResult(result)
          else showToast(t('app.openFailed', { msg: (result as any)?.error || 'unknown' }))
        } else {
          const result = await backend.openFile(path)
          openResult(result)
        }
      } catch (e: any) {
        showToast(t('app.openFailed', { msg: e.message }))
      } finally {
        setLoading(false)
      }
    }
  }

  // 远程模式：用拖入的 File 对象走 /api/doc/open 上传
  const openDroppedFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    if (!backend) return

    for (const file of Array.from(files)) {
      const name = file.name || ''
      const lower = name.toLowerCase()
      if (lower.endsWith('.pdf') || file.type === 'application/pdf') {
        showToast(t('app.opening', { name }))
        const url = URL.createObjectURL(file)
        const sig = { url, name, nonce: Date.now() }
        setPdfOpenSignal(sig)
        activateWindowData({ type: 'pdf', path: name, title: name, pdf: sig })
        continue
      }
      setLoading(true)
      showToast(t('app.opening', { name }))
      try {
        // 形态3（wasm）：File 字节直通 wasm 解析（同 handleOpenFile 上传分支）
        if (backend.mode === 'wasm') {
          const result = await backend.uploadFile(file)
          await openResult({ ...result, path: name })
          showToast(t('app.opened', { name }))
          continue
        }
        const base = await getApiBase()
        const form = new FormData()
        form.append('file', file)
        const r = await fetch(`${base}/api/doc/open`, { method: 'POST', body: form })
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const result = await r.json()
        // 服务端已把上传内容落盘并回传 path：xlsx 走原生 readXLSX 需要该路径；
        // 回退为文件名，保证旧行为不变
        await openResult({ ...result, path: name, serverPath: result.path })
        showToast(t('app.opened', { name }))
      } catch (e: any) {
        showToast(t('app.openFailed', { msg: e.message }))
      } finally {
        setLoading(false)
      }
    }
  }

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    // 编辑器内部拖拽（如移动已嵌入的 base64 图片）没有真实磁盘文件，
    // 必须拦截、停止冒泡，否则会触发 Wails window 级 OnFileDrop 调用
    // ResolveFilePaths，报 “File object is not a file on the disk”。
    const hasFiles = !!(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0)
    if (!hasFiles) {
      e.stopPropagation()
      setDragOver(false)
      return
    }
    setDragOver(false)
    // 本地模式由 Wails OnFileDrop 提供真实路径；远程模式走上传
    if (backend?.mode !== 'local') openDroppedFiles(e.dataTransfer.files)
  }
  const onDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDragOver(true)
  }
  const onDragLeave = (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
  }

  // 注册 Wails 文件拖放（仅本地模式）：window.runtime.OnFileDrop 激活原生拖放，回调拿到真实磁盘路径
  useEffect(() => {
    if (!backend || backend.mode !== 'local') return
    const rt = (window as any).runtime
    if (!rt || typeof rt.OnFileDrop !== 'function') return
    // useDropTarget=true：仅当 drop 落在带 --wails-drop-target 样式的元素上才触发，
    // 避免编辑器内拖动已嵌入的图片（内存 blob File，非磁盘文件）误触发
    // window 级 OnFileDrop → ResolveFilePaths 报 "File object is not a file on the disk"。
    const off = rt.OnFileDrop((_x: number, _y: number, paths: string[]) => {
      setDragOver(false)
      openLocalPaths(paths || [])
    }, true)
    return () => { try { rt.OnFileDropOff() } catch { /* noop */ }; if (typeof off === 'function') off() }
  }, [backend])

  // 远程模式：沿用原下载逻辑（浏览器下载，带文件名）
  const handleDownload = async (format: 'docx' | 'pdf' | 'pptx') => {
    if (!backend) return
    setMenuOpen(false)
    setLoading(true)
    showToast(t('app.exporting', { format: format.toUpperCase() }))
    try {
      // pptx：幻灯片选项卡导出（远程/浏览器模式）。与桌面版 WritePPTX binding 同一
      // JSON 契约，POST /api/pptx/save 由 Go 内存生成完整 .pptx 字节后浏览器下载。
      if (format === 'pptx') {
        const snaps = slideSnapshot || []
        if (!snaps.length) {
          showToast(t('app.noSlides'))
          return
        }
        const snap0 = snaps[0] as any
        const pageW = snap0?.pageW && snap0.pageW > 0 ? Number(snap0.pageW) : 12192000
        const pageH = snap0?.pageH && snap0.pageH > 0 ? Number(snap0.pageH) : 6858000
        // round66：讲义母版随保存 JSON 传递（首页 handoutMaster → writePPTX.HandoutMaster）
        const handoutMaster = snap0?.handoutMaster && typeof snap0.handoutMaster === 'object' ? snap0.handoutMaster : undefined
        // 形态3（wasm）：主模块内存生成 pptx 字节后浏览器下载（无服务端）。
        // 与桌面版 WritePPTX binding / HTTP /api/pptx/save 同一 JSON 契约。
        if (backend.mode === 'wasm') {
          const title = (activeWindow?.title || 'untitled').replace(/\.(pptx?|ppsx?)$/i, '')
          await (backend as any).writePPTX(`${title}.pptx`, JSON.stringify({ pageW, pageH, slides: snaps, handoutMaster }))
          showToast(t('app.exported', { format: 'PPTX' }))
          return
        }
        const base = await getApiBase()
        const resp = await fetch(`${base}/api/pptx/save`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pageW, pageH, slides: snaps, handoutMaster }),
        })
        if (!resp.ok) {
          showToast(t('app.exportFailed', { msg: (await resp.text()).slice(0, 150) }))
          return
        }
        const blob = await resp.blob()
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        const title = (activeWindow?.title || 'untitled').replace(/\.(pptx?|ppsx?)$/i, '')
        a.href = url
        a.download = `${title}.pptx`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
        showToast(t('app.exported', { format: 'PPTX' }))
        return
      }
      const endpointMap: Record<string, string> = {
        docx: '/api/doc/save',
        pdf: '/api/doc/export-pdf',
      }
      const mimeMap: Record<string, string> = {
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        pdf: 'application/pdf',
      }
      const endpoint = endpointMap[format] || '/api/doc/save'
      const mime = mimeMap[format] || 'application/octet-stream'
      // 注意：这里是在原 doc 基础上"清洗 blocks"，而不是重建一个新对象。
      // 之前写成 { meta, blocks } 字面量，会把 protect / styles 等文档级字段整个丢掉，
      // 导致设了密码保护后导出的文件没有保护。
      const safeDoc: Document = {
        ...(doc as any),
        meta: doc.meta || { title: t('app.untitled') },
        blocks: (doc.blocks || []).map((b: any) => {
          // 结构型块（公式/图片/脚注/表格等）保持原样，不再误当成纯文本处理
          if (b && (b.formula || b.type === 'math' || b.type === 'image' || b.type === 'footnote' || b.type === 'table' || b.type === 'footnote_section' || b.src || b.rows || b.items)) return b
          if (b && Array.isArray(b.inline)) return b
          if (b && typeof b.code === 'string') return { inline: [{ content: b.code }] }
          if (b && typeof b.src === 'string') return { inline: [{ content: '[图片]' }] }
          return { inline: [{ content: '' }] }
        })
      }
      // 形态3（wasm）：docx 用主模块；PDF 用懒加载子模块（内嵌 15MB 字体，
      // 首次点导出才拉取 samoffice-pdf.wasm）
      if (backend.mode === 'wasm') {
        if (format === 'pdf') {
          const bytes: Uint8Array = await (backend as any).exportPdf(safeDoc)
          if (!bytes || !bytes.length) throw new Error('pdf bytes empty')
          const pdfName = `${(doc.meta?.title || 'untitled').replace(/[\\/:*?"<>|]/g, '_')}.pdf`
          downloadBlob(new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' }), pdfName)
          showToast(t('app.exported', { format: 'PDF' }))
          return
        }
        await (backend as any).writeDocument('', 'docx', safeDoc)
        showToast(t('app.exported', { format: 'DOCX' }))
        return
      }
      const base = await getApiBase()
      const resp = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(safeDoc)
      })
      if (resp.ok) {
        const blob = await resp.blob()
        const ct = resp.headers.get('content-type') || ''
        if (!ct.includes(mime.split('/')[1] || '') && !ct.includes('octet-stream') && blob.size < 2000) {
          const txt = await blob.text()
          showToast(t('app.exportFailed', { msg: txt.slice(0, 150) }))
          return
        }
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        const title = doc.meta?.title || 'untitled'
        a.download = `${title}.${format}`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
        showToast(t('app.exported', { format: format.toUpperCase() }))
      } else {
        const errText = await resp.text()
        showToast(t('app.exportFailed', { msg: errText.slice(0, 150) }))
      }
    } catch (e: any) {
      showToast(t('app.exportFailed', { msg: e.message }))
    } finally {
      setLoading(false)
    }
  }

  // 保存/另存为
  // format 为空表示“快速保存”（Ctrl+S）：若已有真实磁盘路径则直接覆盖，否则弹“另存为”。
  // forceDialog=true 时总是弹系统“保存/另存为”对话框（可输入文件名），用于菜单的“另存为/导出”。
  // 本地模式写盘；远程模式回退为浏览器下载。
  const handleSave = async (
    format: 'docx' | 'pdf' | '',
    opts: { forceDialog?: boolean } = {}
  ) => {
    if (!backend) return
    setMenuOpen(false)
    const saveDoc = latestDocRef.current

    // 保存成功后同步当前窗口标签的路径与文件名，并把当前内容记为新的"已保存"基线
    // （导出 PDF 不算保存原文档，故那条分支不调用本函数）
    const syncActivePath = (target: string) => {
      setWindows(prev => prev.map(w => {
        if (w.id !== activeWindowId) return w
        const merged = { ...w, ...captureActive(), type: w.type }
        return {
          ...merged,
          path: target,
          title: target.split(/[\\/]/).pop() || target,
          savedFingerprint: fingerprintOf(merged),
        } as OpenWindow
      }))
      // 保存成功 = 该文件进入"最近打开"列表（修复用户主诉：新建文件保存后
      // 不出现在 Files 菜单的最近列表 —— 旧实现只在打开时记录，保存从不记录）。
      // 记录逻辑与 openResult 完全一致（去重/排序/上限），收敛到公共模块。
      recordRecentFile(target)
    }

    // 形态3（wasm）：无磁盘路径概念，“保存”即按当前选项卡生成字节并浏览器下载
    if (backend.mode === 'wasm') {
      if (tab === 'slide') return handleDownload('pptx')
      if (tab === 'markdown' || tab === 'html') {
        const text = tab === 'markdown' ? mdContent : htmlContent
        const ext = tab === 'markdown' ? 'md' : 'html'
        setLoading(true)
        try {
          await backend.writeTextFile(filePath, text ?? '')
          showToast(t('app.saved', { name: filePath.split(/[\\/]/).pop() || `untitled.${ext}` }))
        } catch (e: any) {
          showToast(t('app.saveFailed', { msg: e.message }))
        } finally {
          setLoading(false)
        }
        return
      }
      if (tab === 'spreadsheet') {
        setLoading(true)
        try {
          await backend.writeXLSX(filePath, JSON.stringify({ sheets: sheetSnapshot || [], ...(sheetMacros && sheetMacros.length ? { macros: sheetMacros } : {}), ...(sheetVbaProject ? { vbaProject: sheetVbaProject } : {}) }))
          showToast(t('app.saved', { name: filePath.split(/[\\/]/).pop() || 'untitled.xlsx' }))
        } catch (e: any) {
          showToast(t('app.saveFailed', { msg: e.message }))
        } finally {
          setLoading(false)
        }
        return
      }
      // 文档选项卡：pdf 走导出链路（懒加载 PDF 子模块）；docx 由主模块生成后下载
      if (format === 'pdf') return handleDownload('pdf')
      return handleDownload('docx')
    }

    const isLocal = backend.mode === 'local'
    if (!isLocal) {
      // 远程/浏览器模式：演示文稿选项卡导出真 .pptx（旧版会退化成 docx 下载，
      // 即用户报告的“pptx 没有导出器”）；文档选项卡保持 docx/pdf 下载
      if (tab === 'slide') return handleDownload('pptx')
      return handleDownload((format || 'docx') as 'docx' | 'pdf')
    }

    // 本地模式：写盘
    // 演示文稿选项卡：把幻灯片（EMU 坐标）序列化为真正的 .pptx
    if (tab === 'slide') {
      const snaps = slideSnapshot || slideInitial || []
      if (!snaps.length) {
        showToast(t('app.noSlides'))
        return
      }
      // 页面尺寸取自快照（SlideEditor 会随“设计→幻灯片大小”同步）
      const snap0 = snaps[0] as any
      const pageW = snap0?.pageW && snap0.pageW > 0 ? Number(snap0.pageW) : 12192000
      const pageH = snap0?.pageH && snap0.pageH > 0 ? Number(snap0.pageH) : 6858000
      const hasRealPath = isRealDiskPath(filePath) && /\.pptx?$/i.test(filePath)
      let target = filePath
      if (opts.forceDialog || !hasRealPath) {
        const baseName = filePath.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || ''
        const defaultName = baseName || t('app.untitled')
        target = await backend.saveFileDialog(defaultName, 'pptx')
        if (!target) return // 用户取消
        if (!/\.pptx?$/i.test(target)) target += '.pptx'
      }
      setLoading(true)
      try {
        await backend.writePPTX(target, JSON.stringify({ pageW, pageH, slides: snaps }))
        syncActivePath(target)
        const name = target.split(/[\\/]/).pop() || target
        showToast(t('app.saved', { name }))
      } catch (e: any) {
        showToast(t('app.saveFailed', { msg: e.message }))
      } finally {
        setLoading(false)
      }
      return
    }
    // Markdown / HTML 选项卡：直接写纯文本（保留原文），不走 UDM。
    // round63：打开的 .txt 同走本分支 —— 扩展名沿用 txt（保存/另存为不换格式）。
    if (tab === 'markdown' || tab === 'html') {
      const text = tab === 'markdown' ? mdContent : htmlContent
      const isTxt = tab === 'markdown' && /\.txt$/i.test(filePath)
      const ext = tab === 'markdown' ? (isTxt ? 'txt' : 'md') : 'html'
      const hasRealPath = isRealDiskPath(filePath) && filePath.toLowerCase().endsWith('.' + ext)
      let target = filePath
      if (opts.forceDialog || !hasRealPath) {
        const baseName = filePath.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || ''
        const defaultName = baseName || t('app.untitled')
        target = await backend.saveFileDialog(defaultName, ext)
        if (!target) return // 用户取消
        if (!target.toLowerCase().endsWith('.' + ext)) target += '.' + ext
      }
      try {
        await backend.writeTextFile(target, text ?? '')
        syncActivePath(target)
        const name = target.split(/[\\/]/).pop() || target
        showToast(t('app.saved', { name }))
      } catch (e: any) {
        showToast(t('app.saveFailed', { msg: e.message }))
      } finally {
        setLoading(false)
      }
      return
    }

    // Excel 选项卡：走原生 xlsx 写盘（保留值/格式/合并/列宽/图片），必须放在
    // fmt 推断与通用“另存为”对话框之前，否则新建表格会按 docx 过滤器另存、
    // 甚至被 writeDocument 写成 docx（旧实现只判断 filePath 扩展名的遗留 bug）。
    if (tab === 'spreadsheet') {
      const hasRealXlsxPath = isRealDiskPath(filePath) && /\.xls[xm]?$/i.test(filePath)
      let target = filePath
      if (opts.forceDialog || !hasRealXlsxPath) {
        const baseName = filePath.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || ''
        const defaultName = baseName || t('app.untitled')
        target = await backend.saveFileDialog(defaultName, 'xlsx')
        if (!target) return // 用户取消
        if (!/\.xls[xm]?$/i.test(target)) target += (filePath.toLowerCase().endsWith('.xlsm') ? '.xlsm' : '.xlsx')
      }
      setLoading(true)
      try {
        await backend.writeXLSX(target, JSON.stringify({ sheets: sheetSnapshot || [], ...(sheetMacros && sheetMacros.length ? { macros: sheetMacros } : {}), ...(sheetVbaProject ? { vbaProject: sheetVbaProject } : {}) }))
        syncActivePath(target)
        const name = target.split(/[\\/]/).pop() || target
        showToast(t('app.saved', { name }))
      } catch (e: any) {
        showToast(t('app.saveFailed', { msg: e.message }))
      } finally {
        setLoading(false)
      }
      return
    }

    const fmt = (format ||
      (filePath.toLowerCase().endsWith('.pdf') ? 'pdf' : 'docx')) as 'docx' | 'pdf'

    // 仅当用户通过本地“打开”得到真实磁盘路径时（含盘符），才允许“快速保存”覆盖
    const hasRealPath = isRealDiskPath(filePath)
    let target = filePath
    if (opts.forceDialog || !hasRealPath) {
      const baseName = filePath.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || ''
      // 另存为时优先使用当前文件名的基名，方便用户在原文件名后追加后缀保存；
      // 仅在无文件路径（新建文档）时回退到文档标题或“未命名”。
      const defaultName = baseName || doc.meta?.title || t('app.untitled')
      target = await backend.saveFileDialog(defaultName, fmt)
      if (!target) return // 用户取消
    }

    setLoading(true)
    showToast(t('app.saving'))
    try {
      await backend.writeDocument(target, fmt, saveDoc)
      // 导出 PDF 不改变文档本体的"已保存"状态，也不应改写标签路径
      if (fmt !== 'pdf') syncActivePath(target)
      const name = target.split(/[\\/]/).pop() || target
      showToast(t('app.saved', { name }))
    } catch (e: any) {
      showToast(t('app.saveFailed', { msg: e.message }))
    } finally {
      setLoading(false)
    }
  }

  // === 未保存更改的关闭确认 ===
  // pending 描述"用户想做什么"，等确认框给出选择后再继续执行。
  // queue 为待处理的脏窗口 id 列表（退出应用时可能有多个，逐个询问）。
  const [pendingClose, setPendingClose] = useState<
    { kind: 'tab'; winId: number } | { kind: 'app'; queue: number[] } | null
  >(null)

  // 真正移除一个标签（不做任何询问）
  const removeWindow = (winId: number) => {
    setWindows(prev => {
      const next = prev.filter(x => x.id !== winId)
      if (winId === activeWindowId) {
        const first = next[0]
        if (first) { setActiveWindowId(first.id); applyWindow(first) }
        else { setActiveWindowId(null); applyWindow({ id: 0, type: 'about', path: '', title: '' } as OpenWindow) }
      }
      return next
    })
  }

  // 退出应用（绕过确认）
  const quitApp = () => {
    try { (window as any).go.main.App.WindowClose() } catch {}
  }

  // 关闭单个标签：脏则先问
  const requestCloseTab = (winId: number) => {
    const w = windows.find(x => x.id === winId)
    if (!w || !isWindowDirty(w)) { removeWindow(winId); return }
    setPendingClose({ kind: 'tab', winId })
  }

  // 关闭整个应用：收集所有脏窗口，逐个询问；都干净则直接退出
  const requestCloseApp = () => {
    const dirtyIds = windows.filter(isWindowDirty).map(w => w.id)
    if (dirtyIds.length === 0) { quitApp(); return }
    setPendingClose({ kind: 'app', queue: dirtyIds })
  }

  // 保存指定窗口：必要时先切换到它（handleSave 作用于当前激活窗口）
  const saveWindowById = async (winId: number) => {
    if (winId !== activeWindowId) {
      const target = windows.find(w => w.id === winId)
      if (!target) return
      setWindows(prev => activeWindowId == null ? prev : prev.map(x => (x.id === activeWindowId ? { ...x, ...captureActive() } : x)))
      setActiveWindowId(winId)
      applyWindow(target)
      // 等一帧，让 applyWindow 的状态生效后再保存
      await new Promise(r => setTimeout(r, 0))
    }
    await handleSave('', { forceDialog: false })
  }

  // 确认框的三种选择
  const onConfirmChoice = async (choice: ConfirmChoice) => {
    const pending = pendingClose
    if (!pending) return
    if (choice === 'cancel') { setPendingClose(null); return }

    if (pending.kind === 'tab') {
      if (choice === 'save') {
        await saveWindowById(pending.winId)
        // 保存可能被用户在系统对话框中取消，此时不关闭，避免丢数据
        const still = windowsRef.current.find(w => w.id === pending.winId)
        if (still && isWindowDirtyRef.current(still)) { setPendingClose(null); return }
      }
      setPendingClose(null)
      removeWindow(pending.winId)
      return
    }

    // kind === 'app'：逐个处理队列
    const [head, ...rest] = pending.queue
    if (choice === 'save') {
      await saveWindowById(head)
      const still = windowsRef.current.find(w => w.id === head)
      if (still && isWindowDirtyRef.current(still)) { setPendingClose(null); return } // 用户取消了保存 → 中止退出
    }
    if (rest.length > 0) {
      setPendingClose({ kind: 'app', queue: rest })
    } else {
      setPendingClose(null)
      quitApp()
    }
  }

  // 供异步回调读取最新值，避免闭包捕获旧 state
  const windowsRef = useRef(windows)
  useEffect(() => { windowsRef.current = windows }, [windows])
  const isWindowDirtyRef = useRef(isWindowDirty)
  useEffect(() => { isWindowDirtyRef.current = isWindowDirty })

  // 监听 Go 侧 OnBeforeClose 发来的关闭请求（标题栏 ✕ / Alt+F4 / 任务栏关闭）
  useEffect(() => {
    const rt = (window as any).runtime
    if (!rt?.EventsOn) return
    rt.EventsOn('app-close-requested', () => { requestCloseApp() })
    return () => { try { rt.EventsOff?.('app-close-requested') } catch {} }
  }, [windows, activeWindowId, doc, mdContent, htmlContent, sheetSnapshot, slideSnapshot])

  // 浏览器/远程模式下的兜底：有脏窗口时触发原生离开确认
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (windowsRef.current.some(w => isWindowDirtyRef.current(w))) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  // 全局快捷键：Ctrl/Cmd+S 保存，Ctrl/Cmd+O 打开（放在函数声明之后，避免 TDZ）
  useEffect(() => {
    const onShortcut = (e: KeyboardEvent) => {
      const k = (e.key || '').toLowerCase()
      if ((e.ctrlKey || e.metaKey) && k === 's') {
        e.preventDefault()
        if (shareToken) return // 分享打开模式由编辑器自行处理保存
        handleSave('', { forceDialog: false })
      } else if ((e.ctrlKey || e.metaKey) && k === 'o') {
        e.preventDefault()
        if (shareToken) return
        handleOpenFile()
      }
    }
    window.addEventListener('keydown', onShortcut)
    return () => window.removeEventListener('keydown', onShortcut)
  }, [handleSave, handleOpenFile, shareToken])

  const handleInsertImage = () => {
    setMenuOpen(false)
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/png,image/jpeg,image/gif'
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return
      const reader = new FileReader()
      reader.onload = () => {
        const dataUri = reader.result as string
        const base = latestDocRef.current
        const next = {
          ...base,
          blocks: [...base.blocks, { src: dataUri, width: 400, height: 300, alt: file.name } as any]
        } as Document
        latestDocRef.current = next
        setDoc(next)
        showToast(t('app.imageInserted', { name: file.name }))
      }
      reader.readAsDataURL(file)
    }
    input.click()
  }

  // 拼写面板点击定位：委托 DocumentEditor 暴露的 window.__docJumpToWord(word)。
  // 找到该词在文档中的首次出现 → 选中 + 滚动到可见 + 闪烁高亮。
  const handleJumpToSpellError = useCallback((word: string) => {
    const jump = (window as any).__docJumpToWord
    if (typeof jump === 'function') {
      const ok = jump(word)
      if (!ok) showToast(t('app.spellNotFound') || `未在文档中找到「${word}」`)
    }
  }, [t])

  const handleLearnWord = async (word: string) => {
    if (!backend) return
    await backend.learnWord(word, lang, 'manual')
    showToast(t('app.wordLearned', { word }))
    // 结果仍在展示时用原文本重查（校对会话中学习新词后立即反映）；否则不打扰
    if (lastSpellTextRef.current) runManualSpellCheck(lastSpellTextRef.current)
  }

  const toggleTheme = () => {
    setTheme(t => {
      const next = t === 'light' ? 'dark' : t === 'dark' ? 'auto' : 'light'
      localStorage.setItem('samoffice_theme', next)
      return next
    })
  }

  const themeIcon = theme === 'light' ? '☀️' : theme === 'dark' ? '🌙' : '🖥'
  const themeLabel = theme === 'light' ? t('app.theme.light') : theme === 'dark' ? t('app.theme.dark') : t('app.theme.auto')

  // 按当前 Tab 决定显示哪些导出/操作按钮
  // Excel 表格不显示 docx 按钮 (不该存成 docx); 演示/MD/HTML 各自合适
  // 顶栏 Files 下拉菜单项 (合并 打开/另存docx/导出PDF 为一个 Files 按钮)
  // 插入图片不放在顶栏 — 每个编辑器内部有自己的插入图片按钮
  // 注意: 不用 useMemo — 否则 fileItems 闭包捕获的 handleSave 会捕获到 backend=null 的初始版本，
  // 后续 backend 初始化后 fileItems 不会重建，导致 it.onClick 调用的是 stale handleSave。
  // 可保存/导出的选项卡（about 不可；pdf 为只读查看也不提供保存）
  const saveable = tab === 'document' || tab === 'spreadsheet' || tab === 'slide' || tab === 'markdown' || tab === 'html'

  const fileItems: { icon: string; label: string; onClick: () => void; shortcut?: string }[] = [
    // 新建各种文件类型（内存创建，首次保存时才落盘）
    { icon: '📝', label: t('app.newDocument'), onClick: () => handleNewFile('document') },
    { icon: '📝', label: t('app.newMarkdown'), onClick: () => handleNewFile('markdown') },
    { icon: '🗒', label: t('app.newTextFile'), onClick: () => handleNewFile('txt') },
    { icon: '📊', label: t('app.newSpreadsheet'), onClick: () => handleNewFile('spreadsheet') },
    { icon: '📽', label: t('app.newSlide'), onClick: () => handleNewFile('slide') },
    { icon: '🗒', label: t('app.newMarkdown'), onClick: () => handleNewFile('markdown') },
    { icon: '📂', label: t('app.openFile'), onClick: handleOpenFile, shortcut: 'Ctrl+O' },
    {
      icon: '🪟',
      label: t('app.newWindow'),
      onClick: () => {
        const go = (window as any).go?.main?.App
        if (go?.NewWindow) go.NewWindow()
        else if ((window as any).runtime?.WindowNew) (window as any).runtime.WindowNew()
      },
    },
  ]
  if (saveable) {
    // “保存”：直接覆盖当前选项卡文件（Ctrl+S）；无真实路径时自动转“另存为”
    fileItems.push({ icon: '💾', label: t('app.save'), onClick: () => handleSave('', { forceDialog: false }), shortcut: 'Ctrl+S' })
  }
  // 根据当前选项卡类型，动态生成对应的“存为 {ext}”选项
  const saveAsExtByTab: Record<string, string> = {
    document: 'docx',
    spreadsheet: 'xlsx',
    slide: 'pptx',
    markdown: 'md',
    html: 'html',
  }
  const saveAsExt = saveAsExtByTab[tab]
  if (saveAsExt) {
    // 非 document 选项卡（xlsx/pptx/md/html）在 handleSave 内部按 tab 分支处理，
    // 不会走到 fmt 推断，这里统一传 'docx' 作为占位；document 选项卡即真实的 docx。
    fileItems.push({ icon: '📄', label: t('app.saveAsExt', { ext: saveAsExt }), onClick: () => handleSave('docx', { forceDialog: true }) })
  }
  // 导出 PDF 归入“保存/导出”一组，排在最近文件列表之前
  if (saveable) {
    fileItems.push({ icon: '📕', label: t('app.exportPdf'), onClick: () => handleSave('pdf', { forceDialog: true }), shortcut: 'Ctrl+P' })
  }
  // Recent files
  const recentFiles: { name: string; path: string }[] = loadRecentFiles()
  if (recentFiles.length > 0) {
    fileItems.push({ icon: '🕐', label: t('app.recentFiles') || 'Recent Files', onClick: () => {}, shortcut: '' })
    recentFiles.slice(0, 5).forEach((f, i) => {
      fileItems.push({ icon: '  ' + (i+1) + '.', label: f.name, onClick: () => { void openRecentFile(f.path) } })
    })
  }

    if (shareToken) {
    if (!shareReady || shareHtml === null) {
      return (
        <div className="flex items-center justify-center h-screen" style={{ background: 'var(--color-bg)' }}>
          <div className="text-sm" style={{ color: 'var(--color-text-muted)' }}>加载分享文档…</div>
        </div>
      )
    }
    const shareSaveUrl = shareMode === 'r' ? undefined : `/s/w/${shareToken}/save`
    const saveShare = async () => {
      if (!shareSaveUrl) return
      const html = (document.querySelector('.ProseMirror') as HTMLElement | null)?.innerHTML || ''
      try {
        const r = await fetch(shareSaveUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html }) })
        if (!r.ok) throw new Error('HTTP ' + r.status)
        showToast(t('doc.shareRegenDone') ? '已保存' : '已保存')
      } catch (e: any) {
        showToast(String(e?.message || e))
      }
    }
    return (
      <div className="flex flex-col h-screen" style={{ background: 'var(--color-bg)' }}>
        <DocumentEditor
          document={emptyDoc}
          spellErrors={EMPTY_SPELL_ERRORS}
          onChange={() => {}}
          zoom={docZoom}
          onZoomChange={setDocZoom}
          backend={backend ?? undefined}
          onToast={showToast}
          onSave={() => { void saveShare() }}
          shareHtmlToLoad={shareHtml}
          shareSaveUrl={shareSaveUrl}
          shareReadOnly={shareMode === 'r'}
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col h-screen overflow-x-hidden relative"
      style={{ background: 'var(--color-bg)', ['--wails-drop-target' as any]: 'drop' }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragOver && (
        <div
          className="absolute inset-0 z-[80] flex items-center justify-center pointer-events-none"
          style={{ background: 'rgba(79,70,229,0.12)', border: '3px dashed rgba(79,70,229,0.6)' }}
        >
          <div className="px-5 py-3 rounded-lg text-sm font-semibold" style={{ background: 'rgba(79,70,229,0.9)', color: '#fff' }}>
            {t('app.dropToOpen')}
          </div>
        </div>
      )}
      {/* 合并后的顶部栏: LOGO + 菜单按钮 + Tab + 主题/语言 */}
      {/* 注意: header 不能用 overflow-x-hidden, 因为 CSS 规范规定 overflow-x:hidden 会把
          overflow-y 强制为 auto, 从而裁剪 Files 下拉菜单 (top:100% 垂直超出 header)。
          改用 overflow-visible, 子元素 flex-shrink-0 + whitespace-nowrap 已能避免横向溢出,
          最外层 div 的 overflow-x-hidden 兜底防止页面横向滚动。 */}
      <header
        className="text-white px-2 sm:px-4 py-0 flex items-center gap-1 flex-shrink-0"
        style={{
          background: 'linear-gradient(135deg, #4f46e5 0%, #6366f1 50%, #818cf8 100%)',
          boxShadow: '0 2px 12px rgba(79, 70, 229, 0.25)',
          paddingRight: '12px',
          position: 'relative',
          zIndex: 60,
          cursor: 'default',
          userSelect: 'none',
          '--wails-draggable': 'drag' as any, // Wails frameless 窗口 CSS 拖动 (官方方案, WebkitAppRegion 仅 Electron 有效)
        } as any}
        onMouseDown={(e) => {
          // round50（问题2）：标题栏空白处拖动移动窗口。
          // 旧实现调 WindowStartDrag() —— Go 侧是 no-op（v2.12 注释称交给
          // CSS --wails-draggable），但 header 内 flex 布局（tab 容器
          // flex-1 占满 + no-drag 覆盖）使得点击很难命中 header 元素本身，
          // CSS 方案实际失效，用户反馈"点空白处无法移动窗口"。
          // 改为直接走 Wails runtime 的原生拖动通道（与 CSS 方案最终汇合
          // 到同一条消息：WailsInvoke("drag") → Go startDrag() →
          // WM_NCLBUTTONDOWN HTCAPTION 系统拖动）。仅对交互元素豁免。
          const target = e.target as HTMLElement
          if (target.tagName === 'BUTTON' || target.tagName === 'SELECT' || target.tagName === 'INPUT'
            || target.closest('button') || target.closest('select') || target.closest('input')
            || target.closest('[data-testid^="tab-"]') /* tab 标签本身有切换/关闭语义，不拖 */
            || target.closest('.files-dropdown') /* round65：Files 下拉菜单区域不拖 */
            || target.closest('.menu-backdrop') /* round65：菜单遮罩 —— 拖动会吞掉它的 click，菜单就永远关不掉 */) return
          // round65（用户反馈：菜单出来后点击其他地方不会自动隐藏）：
          // 点击 header 其余空白区域（非 Files 开关按钮本身）→ 收起 Files 菜单；
          // 移动端汉堡菜单同理（非开关按钮 → 收起）。视口其他区域由 .menu-backdrop
          // 遮罩的 mousedown 收起。
          if (filesOpen && !target.closest('[data-testid="menu-files"]')) setFilesOpen(false)
          if (menuOpen && !target.closest('[data-testid="hamburger-toggle"]')) setMenuOpen(false)
          try {
            // 双击标题栏 = 最大化/还原（系统语义），不进入拖动
            if (e.detail !== 1) return
            const w = window as any
            if (w.WailsInvoke) { w.WailsInvoke('drag'); e.preventDefault() }
          } catch {}
        }}
        onDoubleClick={(e) => {
          // 双击标题栏空白处最大化/还原（对齐系统标题栏行为）
          const target = e.target as HTMLElement
          if (target.closest('button') || target.closest('select') || target.closest('input') || target.closest('[data-testid^="tab-"]')) return
          try { (window as any).go.main.App.WindowMaximize() } catch {}
        }}
      >
        {/* LOGO + 名称 */}
        <div className="font-bold text-sm sm:text-base flex items-center gap-1.5 flex-shrink-0 py-2 pl-1">
          <img src="logo64.png" alt="SamOffice" className="w-7 h-7 rounded-lg flex-shrink-0" style={{ boxShadow: '0 1px 4px rgba(0,0,0,0.25)' }} draggable={false} />
          <span className="hidden sm:inline tracking-tight">SamOffice</span>
        </div>

        <div className="w-px h-6 bg-white/20 mx-1 flex-shrink-0" />

        {/* 桌面端 Files 下拉按钮 (合并 打开/另存docx/导出PDF) */}
        {!isMobile && (
          <div className="relative flex-shrink-0" style={{ zIndex: 62, '--wails-draggable': 'no-drag' as any } as any}>
            <button
              onClick={() => setFilesOpen(!filesOpen)}
              disabled={loading}
              data-testid="menu-files"
              className="px-3 py-1.5 text-xs rounded-md transition-all hover:bg-white/15 disabled:opacity-50 flex items-center gap-1.5 whitespace-nowrap font-medium"
              style={{ position: 'relative', zIndex: 63 }}
            >
              <span>📁</span>
              <span>{t('app.files') || 'Files'}</span>
              <span style={{ fontSize: '9px', opacity: 0.7 }}>▾</span>
            </button>
            {filesOpen && (
              <>
                {/* round65：视口级遮罩 —— mousedown 即收起（click 可能被 header
                    窗口拖动语义吞掉/延迟到 mouseup 之后，mousedown 是最可靠的
                    "点外面了"信号）；filesOpen 状态下点击视口任何非菜单处都触发。 */}
                <div
                  className="menu-backdrop fixed inset-0"
                  style={{ zIndex: 55 }}
                  onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); setFilesOpen(false) }}
                  onClick={() => setFilesOpen(false)}
                />
                <div className="absolute files-dropdown ribbon-popup_compact min-w-[180px] mt-1 menu-backdrop" style={{ top: '100%', left: 0, zIndex: 60 }}>
                  {fileItems.map((it) => (
                    <button
                      key={it.label}
                      onClick={() => { it.onClick(); setFilesOpen(false) }}
                      disabled={loading}
                      data-testid={`menu-${it.label.replace(/\s+/g, '-').toLowerCase()}`}
                      className="flex w-full items-center gap-2.5 px-3 py-2 text-xs disabled:opacity-50 transition-colors text-left hover:bg-[var(--color-bg-alt)]"
                      style={{ color: 'var(--color-text)' }}
                    >
                      <span style={{ fontSize: '14px' }}>{it.icon}</span>
                      <span className="flex-1">{it.label}</span>
                      {it.shortcut && <span className="opacity-40 text-[10px]">{it.shortcut}</span>}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {/* 移动端汉堡 */}
        {isMobile && (
          <button
            onClick={() => setMenuOpen(!menuOpen)}
            className="p-2 rounded-md hover:bg-white/15 transition-colors flex-shrink-0"
            aria-label={t('app.menu')}
            data-testid="hamburger-toggle"
          >
            <div className="w-5 h-0.5 bg-white mb-1.5 rounded transition-all" style={{ transform: menuOpen ? 'rotate(45deg) translate(4px, 4px)' : '' }}></div>
            <div className="w-5 h-0.5 bg-white mb-1.5 rounded transition-all" style={{ opacity: menuOpen ? 0 : 1 }}></div>
            <div className="w-5 h-0.5 bg-white rounded transition-all" style={{ transform: menuOpen ? 'rotate(-45deg) translate(4px, -4px)' : '' }}></div>
          </button>
        )}

        <div className="w-px h-6 bg-white/20 mx-1 flex-shrink-0" />

        {/* Tab 切换（round25：flex-1 + min-w-0 —— 打开文件过多时标签动态压缩到
            min-width 再横向滚动，绝不把右上角最小化/最大化/关闭按钮挤出屏幕；
            旧版每标签 flex-shrink-0，整行被撑爆后窗口控制按钮越界消失）。
            默认只显示“关于”；打开文件后才出现对应类型的窗口标签，多窗口时每个标签形如“文档：文件名”。 */}
        <div
          className="header-tabs-scroll flex items-center gap-0.5 flex-1 min-w-0 overflow-x-auto overflow-y-hidden"
          onWheel={(e) => {
            // 垂直滚轮转标签栏横向滚动：无需碰隐藏的滚动条也能翻标签
            const el = e.currentTarget
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY
          }}
          style={{ '--wails-draggable': 'no-drag' as any } as any}
        >
          {windows.map((w) => {
            const active = w.id === activeWindowId
            const isDragging = dragTabId === w.id
            // round51（问题1）：拖拽悬停位置 —— 落点在目标标签左半=插到它前面，右半=插到它后面。
            // 旧实现只能在"整个标签"上 drop 且无左半插入，行为不完整；此状态驱动插入指示线。
            const dragSide = dragOverTabId === w.id ? dragOverSide : null
            return (
              <div
                key={w.id}
                draggable
                onDragStart={(e) => {
                  setDragTabId(w.id)
                  e.dataTransfer.effectAllowed = 'move'
                  // Firefox/部分内核要求 setData 才会真正开始拖拽
                  try { e.dataTransfer.setData('text/plain', String(w.id)) } catch {}
                }}
                onDragOver={(e) => {
                  if (dragTabId == null || dragTabId === w.id) return
                  // 必须 preventDefault 才允许 drop；按鼠标在标签内的横向位置决定插入侧
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                  const side = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
                  setDragOverTabId(w.id)
                  setDragOverSide(side)
                }}
                onDragLeave={() => {
                  if (dragOverTabId === w.id) { setDragOverTabId(null); setDragOverSide(null) }
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  const from = dragTabId
                  const target = w.id
                  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                  const side = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
                  setDragOverTabId(null); setDragOverSide(null)
                  setDragTabId(null)
                  if (from == null || from === target) return
                  setWindows(prev => {
                    const fromIdx = prev.findIndex(x => x.id === from)
                    const toIdx = prev.findIndex(x => x.id === target)
                    if (fromIdx < 0 || toIdx < 0) return prev
                    const next = [...prev]
                    const [moved] = next.splice(fromIdx, 1)
                    // 目标在移除后的新索引；before=插到它前面，after=后面
                    const newTargetIdx = next.findIndex(x => x.id === target)
                    next.splice(side === 'before' ? newTargetIdx : newTargetIdx + 1, 0, moved)
                    return next
                  })
                }}
                onDragEnd={() => { setDragTabId(null); setDragOverTabId(null); setDragOverSide(null) }}
                className="group flex items-center px-2.5 sm:px-3 py-2 text-xs sm:text-sm font-medium transition-all rounded-md min-w-0 flex-shrink overflow-hidden relative"
                style={{
                  // round25 动态缩放：单标签上限 200px，空间不足按比例压缩
                  //（活动标签保底 130px、非活动 56px），仍不足则容器横向滚动
                  minWidth: active ? 130 : 56,
                  maxWidth: 200,
                  background: active ? 'rgba(255,255,255,0.22)' : 'transparent',
                  color: active ? '#ffffff' : 'rgba(255,255,255,0.75)',
                  boxShadow: active ? 'inset 0 -2px 0 0 rgba(255,255,255,0.9)' : 'none',
                  cursor: 'grab',
                  opacity: isDragging ? 0.4 : 1,
                  outline: isDragging ? '1px dashed rgba(255,255,255,0.6)' : 'none',
                }}
                onClick={() => {
                  // 切换前先保存当前窗口快照，再恢复到目标窗口
                  setWindows(prev => activeWindowId == null ? prev : prev.map(x => (x.id === activeWindowId ? { ...x, ...captureActive() } : x)))
                  setActiveWindowId(w.id)
                  applyWindow(w)
                }}
                data-testid={`tab-${w.type}`}
              >
                {/* round51：拖拽插入指示线（2px 竖线，白色，指示松手后插入的位置） */}
                {dragSide === 'before' && <span aria-hidden className="absolute left-0 top-1 bottom-1 w-0.5 rounded" style={{ background: 'rgba(255,255,255,0.95)', boxShadow: '0 0 4px rgba(255,255,255,0.8)' }} />}
                {dragSide === 'after' && <span aria-hidden className="absolute right-0 top-1 bottom-1 w-0.5 rounded" style={{ background: 'rgba(255,255,255,0.95)', boxShadow: '0 0 4px rgba(255,255,255,0.8)' }} />}
                <span className="mr-1 truncate min-w-0" title={w.title}>{typePrefix(w.type)}：{truncateName(w.title, 18)}</span>
                {isWindowDirty(w) && (
                  <span
                    className="mr-1 text-[15px] leading-none flex-shrink-0"
                    title={t('confirm.unsavedTitle')}
                    data-testid={`tab-dirty-${w.id}`}
                  >•</span>
                )}
                <span
                  className="opacity-50 hover:opacity-100 hover:text-red-300 transition-colors flex-shrink-0"
                  style={{ cursor: 'default' }}
                  title={t('app.closeTab') || '关闭'}
                  onClick={(e) => {
                    e.stopPropagation()
                    requestCloseTab(w.id)
                  }}
                >✕</span>
              </div>
            )
          })}
          {/* 关于：始终可点，用于回到关于页（关闭所有窗口后默认停留） */}
          <button
            onClick={() => {
              setWindows(prev => activeWindowId == null ? prev : prev.map(x => (x.id === activeWindowId ? { ...x, ...captureActive() } : x)))
              setActiveWindowId(null)
              applyWindow({ id: 0, type: 'about', path: '', title: '' } as OpenWindow)
            }}
            data-testid="tab-about"
            className="px-2.5 sm:px-3 py-2 text-xs sm:text-sm font-medium whitespace-nowrap transition-all flex items-center gap-1 rounded-md flex-shrink-0"
            style={{
              background: activeWindowId == null ? 'rgba(255,255,255,0.22)' : 'transparent',
              color: activeWindowId == null ? '#ffffff' : 'rgba(255,255,255,0.75)',
              boxShadow: activeWindowId == null ? 'inset 0 -2px 0 0 rgba(255,255,255,0.9)' : 'none',
            }}
          >
            <span>ℹ️</span>
            <span className="hidden md:inline">{t('tab.about')}</span>
          </button>
        </div>

        {/* 主题切换 */}
        <button
          onClick={toggleTheme}
          data-tooltip={`${t('app.theme')}: ${themeLabel}`}
          data-testid="theme-toggle"
          aria-label={t('app.theme')}
          className="p-2 rounded-md hover:bg-white/15 transition-all flex-shrink-0" style={{ '--wails-draggable': 'no-drag' as any } as any}
        >
          <span className="text-sm">{themeIcon}</span>
        </button>

        {/* 语言下拉 */}
        <Dropdown
          className="text-xs rounded-md px-1 py-1"
          style={{ minWidth: '52px', background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.2)', height: 26, ['--wails-draggable' as any]: 'no-drag' }}
          value={lang}
          onChange={v => setLang(v as 'en' | 'zh' | 'mixed')}
          options={[
            { label: '中文', value: 'zh' },
            { label: 'EN', value: 'en' },
            { label: '中英', value: 'mixed' },
          ]}
        />

        {/* 模式标识 */}
        <div
          className="text-xs opacity-80 hidden lg:flex items-center gap-1 flex-shrink-0"
          data-testid="mode-badge"
          data-mode={backend?.mode || 'remote'}
        >
          <span className={`w-1.5 h-1.5 rounded-full ${backend?.mode === 'local' ? 'bg-green-300' : backend?.mode === 'wasm' ? 'bg-violet-300' : 'bg-blue-300'} animate-pulse`}></span>
          {backend?.mode === 'local' ? t('app.local') : backend?.mode === 'wasm' ? t('app.wasm') : t('app.remote')}
        </div>

        {/* API 按钮：打开并自动复制 SamOffice 全量 API 接口文档（MD），粘贴给智能体即可直创/编辑/保存/打开文档 */}
        <button
          onClick={openApiDialog}
          data-testid="api-doc-btn"
          data-tooltip={t('app.apiDoc')}
          aria-label={t('app.apiDoc')}
          className="px-2 py-1 text-xs font-semibold rounded-md flex items-center gap-1 flex-shrink-0 transition-all hover:bg-white/25"
          style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.25)', ['--wails-draggable' as any]: 'no-drag' }}
        >
          <span style={{ letterSpacing: '0.02em' }}>API</span>
        </button>

        {/* 公网访问：开关 aitun.cc 临时代理，展示带 token 的鉴权地址 + 二维码 */}
        <button
          onClick={() => setNetDialogOpen(true)}
          data-testid="api-net-btn"
          data-tooltip={t('app.netIconTitle')}
          aria-label={t('app.netIconTitle')}
          className="px-2 py-1 text-xs font-semibold rounded-md flex items-center gap-1 flex-shrink-0 transition-all hover:bg-white/25"
          style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.25)', ['--wails-draggable' as any]: 'no-drag' }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M3 12h18" />
            <path d="M12 3c2.6 2.8 2.6 15.2 0 18" />
            <path d="M12 3c-2.6 2.8-2.6 15.2 0 18" />
          </svg>
        </button>

        {/* 拼写错误徽章 */}
        {spellErrors.length > 0 && (
          <button
            onClick={() => setSpellPanelOpen(!spellPanelOpen)}
            className="px-2 py-1 text-xs rounded-full font-semibold flex items-center gap-1 animate-scale-in flex-shrink-0"
            style={{ background: 'rgba(225, 29, 72, 0.9)', minWidth: '28px', justifyContent: 'center' }}
            aria-label={`${spellErrors.length} spelling errors`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse"></span>
            <span>{spellErrors.length}</span>
          </button>
        )}

        {/* 窗口控制按钮 (最小化/最大化/关闭) — 右对齐到右上角 */}
        <div className="flex items-center gap-0.5 flex-shrink-0" style={{ marginLeft: 'auto', '--wails-draggable': 'no-drag' as any } as any}>
          <button
            onClick={() => { try { (window as any).go.main.App.WindowMinimize() } catch {} }}
            className="w-8 h-8 rounded-md hover:bg-white/20 transition-all flex items-center justify-center"
            title={t('app.minimize') || 'Minimize'}
          >
            <svg width="12" height="12" viewBox="0 0 12 12"><rect y="5" width="12" height="2" fill="white" /></svg>
          </button>
          <button
            onClick={() => { try { (window as any).go.main.App.WindowMaximize() } catch {} }}
            className="w-8 h-8 rounded-md hover:bg-white/20 transition-all flex items-center justify-center"
            title={t('app.maximize') || 'Maximize'}
          >
            <svg width="12" height="12" viewBox="0 0 12 12"><rect x="1" y="1" width="10" height="10" fill="none" stroke="white" strokeWidth="1.5" /></svg>
          </button>
          <button
            onClick={requestCloseApp}
            className="w-8 h-8 rounded-md hover:bg-red-500 transition-all flex items-center justify-center"
            title={t('app.close') || 'Close'}
          >
            <svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 1 L11 11 M11 1 L1 11" stroke="white" strokeWidth="1.5" /></svg>
          </button>
        </div>
      </header>

      {/* 移动端下拉菜单 — 复用 files-dropdown 样式保持视觉统一 */}
      {isMobile && menuOpen && (
        <>
          {/* round65：移动端菜单打开时点视口任意处收起（汉堡菜单此前只能再点
              汉堡按钮本身才关闭 —— 点击正文/其他 UI 均无反应）。 */}
          <div
            className="menu-backdrop fixed inset-0"
            style={{ zIndex: 45 }}
            onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); setMenuOpen(false) }}
            onClick={() => setMenuOpen(false)}
          />
          <div
            className="files-dropdown border-b animate-fade-in flex-shrink-0 menu-backdrop"
            style={{
              background: 'var(--color-surface)',
              borderColor: 'var(--color-border)',
              borderRadius: 0,
              boxShadow: 'none',
              position: 'relative',
              zIndex: 50,
            }}
          >
          {fileItems.map((it, idx) => (
            <button
              key={it.label}
              onClick={it.onClick}
              disabled={loading}
              data-testid={`mobile-menu-item-${idx}`}
              className="block w-full text-left px-4 py-3 text-sm border-b disabled:opacity-50 flex items-center gap-3 transition-colors hover:bg-[var(--color-bg-alt)]"
              style={{ borderColor: 'var(--color-border)', color: 'var(--color-text)' }}
            >
              <span className="text-base">{it.icon}</span>
              <span>{it.label}</span>
              {it.shortcut && <span className="ml-auto text-xs opacity-50">{it.shortcut}</span>}
            </button>
          ))}
          </div>
        </>
      )}

      {/* 主编辑区 */}
      <main className="flex-1 overflow-hidden min-h-0 flex">
        <div className="flex-1 overflow-hidden min-w-0">
          {tab === 'document' && (
            <DocumentEditor
              key={`${activeWindowId ?? 'about'}-s${sharedEpoch}`}
              document={doc}
              spellErrors={spellErrors}
              onChange={handleDocChange}
              onManualSpellCheck={runManualSpellCheck}
              spellChecking={spellChecking}
              zoom={docZoom}
              onZoomChange={setDocZoom}
              backend={backend ?? undefined}
              onToast={showToast}
              initialUnlockHash={activeWindow?.unlockedHash}
              onUnlockChange={handleUnlockChange}
              onSave={() => { void handleSave('', { forceDialog: false }) }}
              remoteShareEnabled={remoteShareOn}
              shareId={filePath || 'untitled'}
              shareTitle={filePath.split(/[\\/]/).pop() || t('doc.shareUntitled')}
            />
          )}
          {tab === 'spreadsheet' && (
            <SpreadsheetEditor
              key={`${activeWindowId}-${sheetEpoch}-s${sharedEpoch}`}
              title={t('app.sheet1')}
              initialSheets={sheetInitial || undefined}
              onSheetsChange={setSheetSnapshot}
              initialMacros={sheetMacros || undefined}
              onMacrosChange={(l) => setSheetMacros(l)}
              filePath={filePath}
              onSave={() => { void handleSave('', { forceDialog: false }) }}
              remoteShareEnabled={remoteShareOn}
              shareId={`${filePath || 'untitled'}-sheet`}
              shareTitle={filePath.split(/[\\/]/).pop() || t('doc.shareUntitled')}
              onToast={showToast}
            />
          )}
          {tab === 'slide' && (
            <SlideEditor
              key={`${activeWindowId}-${slideEpoch}-s${sharedEpoch}`}
              initialSlides={slideInitial || undefined}
              zoom={slideZoom}
              onZoomChange={setSlideZoom}
              onSlidesChange={handleSlideSnapshot}
              onSave={() => { void handleSave('', { forceDialog: false }) }}
              remoteShareEnabled={remoteShareOn}
              shareId={`${filePath || 'untitled'}-slide`}
              shareTitle={filePath.split(/[\\/]/).pop() || t('doc.shareUntitled')}
              onToast={showToast}
            />
          )}
          {tab === 'markdown' && (
            <MarkdownHtmlEditor
              key={`${activeWindowId ?? 'md'}-s${sharedEpoch}`}
              initialContent={mdContent}
              mode="markdown"
              onChange={setMdContent}
              onSave={() => { void handleSave('', { forceDialog: false }) }}
              remoteShareEnabled={remoteShareOn}
              shareId={`${filePath || 'untitled'}-md`}
              shareTitle={filePath.split(/[\\/]/).pop() || t('doc.shareUntitled')}
              onToast={showToast}
            />
          )}
          {tab === 'html' && (
            <MarkdownHtmlEditor
              key={`${activeWindowId ?? 'html'}-s${sharedEpoch}`}
              initialContent={htmlContent}
              mode="html"
              onChange={setHtmlContent}
              onSave={() => { void handleSave('', { forceDialog: false }) }}
              remoteShareEnabled={remoteShareOn}
              shareId={`${filePath || 'untitled'}-html`}
              shareTitle={filePath.split(/[\\/]/).pop() || t('doc.shareUntitled')}
              onToast={showToast}
            />
          )}
          {tab === 'pdf' && <PdfViewer key={activeWindowId ?? 'pdf'} pdfOpenSignal={pdfOpenSignal} />}
          {tab === 'about' && <AboutPage />}
        </div>

        {/* 拼写检查侧边面板 */}
        {spellErrors.length > 0 && spellPanelOpen && !isMobile && (
          <aside
            className="w-80 flex flex-col flex-shrink-0 animate-slide-in"
            style={{
              background: 'var(--color-surface)',
              borderLeft: '1px solid var(--color-border)',
              boxShadow: '-4px 0 12px rgba(15, 23, 42, 0.04)'
            }}
          >
            <div className="px-4 py-3 flex items-center justify-between" style={{ borderBottom: '1px solid var(--color-border)' }}>
              <div className="flex items-center gap-2">
                <span className="badge badge-danger">{spellErrors.length}</span>
                <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>{t('app.spellCheck')}</span>
              </div>
              <button
                onClick={() => setSpellPanelOpen(false)}
                className="px-1.5 hover:opacity-70 transition-opacity"
                style={{ color: 'var(--color-text-muted)' }}
              >✕</button>
            </div>
            <div className="flex-1 overflow-auto">
              {spellErrors.map((e, i) => (
                <div
                  key={i}
                  className="px-4 py-3 transition-colors hover:bg-slate-50 cursor-pointer"
                  style={{ borderBottom: '1px solid var(--color-border)' }}
                  onClick={() => handleJumpToSpellError(e.word)}
                  title={t('app.spellJump') || '点击定位到文档中的位置'}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="font-mono text-sm font-medium" style={{ color: 'var(--color-danger)' }}>{e.word}</span>
                    <button
                      onClick={() => handleLearnWord(e.word)}
                      className="text-xs hover:underline flex-shrink-0 ml-2"
                      style={{ color: 'var(--color-primary)' }}
                    >{t('app.addToDict')}</button>
                  </div>
                  {e.suggest.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {e.suggest.slice(0, 5).map((s, j) => (
                        <span
                          key={j}
                          className="text-xs px-2 py-0.5 rounded"
                          style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text-secondary)' }}
                        >{s}</span>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs italic" style={{ color: 'var(--color-text-muted)' }}>{t('app.noSuggestions')}</div>
                  )}
                </div>
              ))}
            </div>
          </aside>
        )}
      </main>

      {/* 移动端拼写检查浮层 */}
      {spellErrors.length > 0 && spellPanelOpen && isMobile && (
        <div
          className="fixed inset-0 z-50 flex items-end animate-fade-in-fast"
          style={{ background: 'rgba(15, 23, 42, 0.4)' }}
          onClick={() => setSpellPanelOpen(false)}
        >
          <div
            className="bg-white w-full max-h-[70vh] flex flex-col rounded-t-xl animate-slide-in-up"
            style={{ background: 'var(--color-surface)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 flex items-center justify-between" style={{ borderBottom: '1px solid var(--color-border)' }}>
              <div className="flex items-center gap-2">
                <span className="badge badge-danger">{spellErrors.length}</span>
                <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>{t('app.spellCheck')}</span>
              </div>
              <button
                onClick={() => setSpellPanelOpen(false)}
                className="px-1.5"
                style={{ color: 'var(--color-text-muted)' }}
              >✕</button>
            </div>
            <div className="flex-1 overflow-auto">
              {spellErrors.map((e, i) => (
                <div
                  key={i}
                  className="px-4 py-3 cursor-pointer hover:bg-slate-50"
                  style={{ borderBottom: '1px solid var(--color-border)' }}
                  onClick={() => { setSpellPanelOpen(false); handleJumpToSpellError(e.word) }}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="font-mono text-sm font-medium" style={{ color: 'var(--color-danger)' }}>{e.word}</span>
                    <button
                      onClick={() => handleLearnWord(e.word)}
                      className="text-xs hover:underline"
                      style={{ color: 'var(--color-primary)' }}
                    >{t('app.addToDict')}</button>
                  </div>
                  {e.suggest.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {e.suggest.slice(0, 5).map((s, j) => (
                        <span key={j} className="text-xs px-2 py-0.5 rounded" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text-secondary)' }}>{s}</span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* API 接口文档弹窗：展示全量 API（MD 原文），打开时已自动复制到剪贴板 */}
      {apiDialogOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 animate-fade-in-fast"
          style={{ background: 'rgba(15, 23, 42, 0.5)' }}
          onClick={() => setApiDialogOpen(false)}
          data-testid="api-doc-dialog"
        >
          <div
            className="w-full max-w-4xl max-h-[85vh] flex flex-col rounded-xl overflow-hidden shadow-2xl"
            style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 flex items-center justify-between gap-3" style={{ borderBottom: '1px solid var(--color-border)' }}>
              <div className="flex items-center gap-2 min-w-0">
                <span className="badge flex-shrink-0" style={{ background: 'var(--color-primary-50)', color: 'var(--color-primary)' }}>API</span>
                <span className="text-sm font-semibold truncate" style={{ color: 'var(--color-text)' }}>{t('app.apiDoc')}</span>
                {apiLiveBase && (
                  <span className="text-xs font-mono px-2 py-0.5 rounded flex-shrink-0" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-primary)' }} title={t('app.apiDoc')}>{apiLiveBase}</span>
                )}
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  onClick={async () => {
                    const ok = await copyTextToClipboard(apiDocText)
                    showToast(ok ? t('app.apiCopied') : t('app.apiCopyFailed'))
                  }}
                  className="px-3 py-1.5 text-xs font-semibold rounded-md transition-all"
                  style={{ background: 'var(--color-primary)', color: '#fff' }}
                >{t('app.apiCopy')}</button>
                <button
                  onClick={() => setApiDialogOpen(false)}
                  className="px-1.5"
                  style={{ color: 'var(--color-text-muted)' }}
                >✕</button>
              </div>
            </div>
            <div className="px-4 py-2 text-xs" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text-secondary)', borderBottom: '1px solid var(--color-border)' }}>
              {t('app.apiHint')}
            </div>
            <div className="flex-1 overflow-auto">
              <pre
                className="text-xs leading-relaxed p-4"
                style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', color: 'var(--color-text)', margin: 0, userSelect: 'text' }}
              >{apiDocText}</pre>
            </div>
          </div>
        </div>
      )}

      {/* 公网访问弹窗：aitun.cc 临时代理开关 + 带 token 鉴权地址 + 二维码 */}
      <NetworkShareDialog
        open={netDialogOpen}
        onClose={() => setNetDialogOpen(false)}
        onCopy={copyTextToClipboard}
        onToast={showToast}
      />

      {/* 应用内文本输入框：替代 WKWebView 不支持的 window.prompt */}
      <AskTextHost />

      {/* VBA 宏界面：MsgBox / InputBox / UserForm 窗口与控件 */}
      <VbaUiHost />

      {/* 底部状态栏 */}
      <footer
        ref={footerRef}
        className="text-xs px-3 sm:px-5 py-1.5 flex items-center gap-3 flex-shrink-0"
        style={{ background: 'var(--color-text)', color: 'var(--color-surface)', flexWrap: 'nowrap' }}
      >
        <div className="flex items-center gap-2 flex-shrink-0 min-w-0">
          {loading && (
            <span className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin flex-shrink-0"></span>
          )}
          <span
            className="flex items-center gap-1 flex-shrink min-w-0"
            style={{ maxWidth: '60vw', overflowX: 'auto', whiteSpace: 'nowrap', scrollbarWidth: 'thin' }}
            title={filePath || t('app.ready')}
          >
            <span style={{ flex: '0 0 auto' }}>📄</span>
            <span>{filePath || t('app.ready')}</span>
          </span>
        </div>
        <div className="flex-1 min-w-0" />
        {tab === 'document' && (
          <span className="hidden md:inline opacity-70 flex-shrink-0 whitespace-nowrap">
            {wordCount} {t('app.words')} · {charCount} {t('app.chars')}
          </span>
        )}
        {spellErrors.length > 0 && (
          <span className="opacity-70 hidden md:inline flex-shrink-0 whitespace-nowrap">{spellErrors.length} {t('app.spellErrors')}</span>
        )}
        {/* 缩放控件 (窗口整体右下角, Word / PPT Tab 显示)：百分比决定一屏显示多少页/张 */}
        {(tab === 'document' || tab === 'slide') && (() => {
          const z = tab === 'slide' ? slideZoom : docZoom
          const setZ = (v: number) => {
            const nv = Math.max(20, Math.min(300, v))
            if (tab === 'slide') setSlideZoom(nv); else setDocZoom(nv)
          }
          return (
            <div className="flex items-center gap-1 flex-shrink-0">
              <button onClick={() => setZ(z - 10)} className="px-1.5 py-0.5 rounded hover:bg-white/15 transition-colors" title={t('app.zoomOut') || '缩小 (Ctrl+-)'} style={{ minWidth: 20 }}>−</button>
              <input
                type="number"
                value={z}
                min={20}
                max={300}
                onChange={e => { const v = parseInt(e.target.value) || 100; setZ(v) }}
                className="text-center rounded w-10 px-0.5 py-0.5"
                style={{ background: 'rgba(255,255,255,0.15)', color: 'var(--color-surface)', border: '1px solid rgba(255,255,255,0.2)', fontSize: '10px' }}
                title={t('app.zoom') || '缩放'}
              />
              <span className="opacity-70" style={{ fontSize: '10px' }}>%</span>
              <button onClick={() => setZ(z + 10)} className="px-1.5 py-0.5 rounded hover:bg-white/15 transition-colors" title={t('app.zoomIn') || '放大 (Ctrl+=)'} style={{ minWidth: 20 }}>+</button>
              <button onClick={() => setZ(100)} className="px-1.5 py-0.5 rounded hover:bg-white/15 transition-colors opacity-80" style={{ fontSize: '10px' }}>100%</button>
            </div>
          )
        })()}
        <span className="opacity-50">{APP_VERSION}</span>
      </footer>

      {/* Toast */}
      {toast && (
        <div className="toast">
          <span className="w-1.5 h-1.5 rounded-full bg-green-400"></span>
          {toast}
        </div>
      )}

      {/* 未保存更改确认 */}
      <ConfirmDialog
        open={pendingClose !== null}
        title={t('confirm.unsavedTitle')}
        message={(() => {
          if (!pendingClose) return ''
          const id = pendingClose.kind === 'tab' ? pendingClose.winId : pendingClose.queue[0]
          const w = windows.find(x => x.id === id)
          const name = w?.title || w?.path || ''
          const remaining = pendingClose.kind === 'app' ? pendingClose.queue.length : 1
          return remaining > 1
            ? `${t('confirm.unsavedMany', { count: String(remaining) })}\n${t('confirm.unsavedOne', { name })}`
            : t('confirm.unsavedOne', { name })
        })()}
        hint={t('confirm.unsavedHint')}
        saveLabel={t('confirm.save')}
        discardLabel={t('confirm.dontSave')}
        cancelLabel={t('confirm.cancel')}
        onChoice={onConfirmChoice}
      />
    </div>
  )
}

export default App
