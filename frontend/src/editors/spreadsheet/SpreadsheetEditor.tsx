import { useState, useEffect, useRef } from 'react'
import { askText } from '../../lib/askText'
import { MacroDialog } from '../../components/MacroDialog'
import { registerMacroHost, runMacro } from '../../lib/macroEngine'
import { useI18n } from '../../i18n'
import { CN_FONT_SIZES } from '../../lib/cnFontSizes'
import { PrintDialog, PAPER_SIZES } from '../../components/PrintDialog'
import ShareDialog from '../../components/ShareDialog'
import { useDocShare } from '../../hooks/useDocShare'
import { copyText } from '../../lib/clipboard'
import PictureLayer from './PictureLayer'
import ControlLayer, { ControlActionReq } from './ControlLayer'
import ControlDialog from './ControlDialog'
import {
  SheetControl, ControlJSON, ControlView, ControlType, ctlFromJSON, ctlToJSON, makeControl,
  controlRect, setControlRect, pointFromXY, parseRefCell, parseRefRange, cellValueTruthy, controlTypeName,
} from './controls'
import PictureRibbon, { PicCommand } from './PictureRibbon'
import PicturePane from './PicturePane'
import IconLibrary from './IconLibrary'
import ChartRibbon, { ChartCommand } from './ChartRibbon'
import ChartRenderer from './ChartRenderer'
import {
  ChartSpec, ChartSpecJSON, ChartType, chartFromJSON, chartToJSON, defaultChart, newChartId,
  seriesFromRange, refreshChartSeries, absRefsForSeries, CHART_TYPES, chartRect, setChartRect,
  ChartDataAccess, parseRange, parseNum, AxisConfig,
} from './charts'
import {
  SheetPicture, SheetPictureJSON, PicGeometry, picFromJSON, picToJSON, picRect, setPicRect,
  defaultPicture, newPicId, touchPic, cropFill, cropFit, naturalRectSize, PICTURE_STYLES,
} from './pictures'

interface Cell {
  value: string; formula?: string
  bold?: boolean; color?: string; bg?: string
  align?: 'left' | 'center' | 'right'
  italic?: boolean; under?: boolean; strike?: boolean
  fontSize?: number; fontFamily?: string
  format?: 'percent' | 'decimal' | 'general'
  // fmt：数字格式 token（与后端 io.go 约定）：percent/percent2/0.00/thousands/thousands2/int/date
  fmt?: string
  // valid：数据验证下拉列表（逗号分隔），打开 xlsx 时由后端读入，保存时写回
  valid?: string
  border?: 'thin' | 'medium' | 'thick' | 'none'
  borderColor?: string
  // 合并单元格：mergeRange = { rowSpan, colSpan } 表示此单元格是合并区域的左上角
  // 被合并覆盖的单元格用 hiddenBy = "r-c" 标记（指向左上角）
  mergeRange?: { rowSpan: number; colSpan: number }
  hiddenBy?: string
  // valign 垂直对齐 / wrap 自动换行（与后端 io.go cellJSON 对应，excelize Alignment）
  valign?: 'top' | 'middle' | 'bottom'
  wrap?: boolean
}
interface Selection {
  r1: number; c1: number; r2: number; c2: number
  mode: 'cell' | 'row' | 'col'
}
// 筛选/排序对话框里的一个排序级别
interface SortLevel { col: number; asc: boolean }
// 自动筛选：headerRow 表头行；filters[列号] = 该列允许值集合（空对象=无列被筛选）
interface AutoFilterState { headerRow: number; filters: Record<number, string[]> }
// 空白值在筛选集合里的特殊键
const BLANK_KEY = '\u0000blank'
// 单个 sheet 快照（与后端 io.go sheetJSON 对应：列宽 / 行高 / 冻结 / 浮动图片）
interface SheetSnapshot {
  name: string; rows?: number; cols?: number; cells: Record<string, Cell>
  // colWidths：0 基列号 → 像素宽（默认 80px 不写入）
  colWidths?: Record<number, number>
  // rowHeights：0 基行号 → 像素高（round60：行高持久化，图片锚点保真）
  rowHeights?: Record<number, number>
  // freeze：冻结窗格锚点单元格名（如 "C3"），空表示未冻结
  freeze?: string
  // round54：打印标题行数（每页顶端重复的标题行数，来自 _xlnm.Print_Titles；0=不重复）
  printTitleRows?: number
  // images：浮动图片（round60 完整模型，与 io.go imageJSON 对应）
  images?: SheetPictureJSON[]
  // charts：浮动图表（round61 完整模型，与 io.go chartJSON 对应）
  charts?: ChartSpecJSON[]
  // controls：窗体控件（round69：按钮/复选框/选项按钮/组合框/列表框/微调项/标签）
  controls?: ControlJSON[]
}
// 快照回传类型（rows/cols 必填，另带 sheet 级元数据）
interface SheetSnapshotOut extends SheetSnapshot { rows: number; cols: number }
interface Props {
  initialRows?: number
  initialCols?: number
  title?: string
  // 外部传入的工作簿数据（如打开 xlsx 时），每个元素对应一个 sheet
  initialSheets?: SheetSnapshot[]
  // 编辑或切换 sheet 时把完整工作簿快照回传（供保存为 xlsx 使用）
  onSheetsChange?: (snapshot: SheetSnapshotOut[]) => void
  // 功能区「保存」按钮：由 App 注入（与 Files > 保存 / Ctrl+S 走同一条路径）
  onSave?: () => void
  // 工作簿内自带的宏（来自 xlsx/xlsm 文件）及保存时的回写回调
  initialMacros?: any[]
  onMacrosChange?: (list: any[]) => void
  // 当前打开的文件路径（VBA 宏的 ThisWorkbook.Path / 相对路径文件操作使用）
  filePath?: string
  // === 公网分享（aitun.cc） ===
  remoteShareEnabled?: boolean
  shareId?: string
  shareTitle?: string
  onToast?: (msg: string) => void
}

type RibbonTab = 'home' | 'insert' | 'data' | 'view' | 'picture' | 'chart'

function RibbonButton({ icon, label, onClick, active, disabled, title, ...rest }: any) {
  return (
    <button onClick={onClick} disabled={disabled} title={title || label} {...rest}
      className="flex flex-col items-center justify-center gap-0.5 px-1.5 py-1 rounded-md transition-colors min-w-[44px] disabled:opacity-40"
      style={{ background: active ? 'var(--color-primary-light)' : 'transparent', color: active ? 'var(--color-primary)' : 'var(--color-text-secondary)' }}
      onMouseEnter={e => { if (!disabled && !active) e.currentTarget.style.background = 'var(--color-bg-alt)' }}
      onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'transparent' }}>
      <span style={{ fontSize: '15px', lineHeight: 1 }}>{icon}</span>
      <span style={{ fontSize: '10px', fontWeight: 500, whiteSpace: 'nowrap' }}>{label}</span>
    </button>
  )
}
function RibbonGroup({ label, children }: any) {
  return (
    <div className="flex flex-col items-center px-2 border-r ribbon-group" style={{ borderColor: 'var(--color-border)' }}>
      <div className="flex items-center gap-1 py-1 flex-1">{children}</div>
      <div className="text-[10px] font-medium pb-0.5 whitespace-nowrap" style={{ color: 'var(--color-text-muted)' }}>{label}</div>
    </div>
  )
}

// 解析冻结窗格锚点字符串（如 "C3"）为 0 基行列；非法或 A1（无冻结）返回 null
function parseFreeze(s?: string | null): { r: number; c: number } | null {
  if (!s) return null
  const m = s.trim().toUpperCase().match(/^([A-Z]+)(\d+)$/)
  if (!m) return null
  const c = colToNum(m[1]) - 1
  const r = parseInt(m[2], 10) - 1
  if (isNaN(r) || isNaN(c) || r < 0 || c < 0 || (r === 0 && c === 0)) return null
  return { r, c }
}
// dataURL → { base64, ext }（快照回传后端用；base64 不含 data: 前缀）
function dataURLToBase64(src: string): { base64: string; ext: string } {
  const m = src.match(/^data:image\/([a-z0-9.+-]+);base64,([\s\S]*)$/)
  if (!m) return { base64: '', ext: 'png' }
  const ext = m[1] === 'jpg' ? 'jpeg' : m[1]
  return { base64: m[2], ext }
}
// round60：图片工具 —— UTF-8 文本/二进制 → base64，blob → dataURL
function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  bytes.forEach(b => { bin += String.fromCharCode(b) })
  return btoa(bin)
}
function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)) as number[])
  return btoa(bin)
}
function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(String(r.result))
    r.onerror = () => rej(r.error)
    r.readAsDataURL(blob)
  })
}

// === 筛选下拉面板（对齐 MS Excel 列头筛选）===
// 排序按钮 + 搜索框 + 全选 + 值多选列表；确定后按值集合筛选（非破坏性）
function FilterDropdown({ values, initial, labels, onSort, onApply, onCancel }: {
  values: string[]
  initial: string[]
  labels: { asc: string; desc: string; blank: string; all: string; search: string; ok: string; cancel: string }
  onSort: (asc: boolean) => void
  onApply: (checked: string[]) => void
  onCancel: () => void
}) {
  const [q, setQ] = useState('')
  const [checked, setChecked] = useState<Set<string>>(() => new Set(initial))
  const shown = values.filter(v => v === BLANK_KEY || !q || v.toLowerCase().includes(q.toLowerCase()))
  const allShownChecked = shown.length > 0 && shown.every(v => checked.has(v))
  const toggle = (v: string) => setChecked(prev => { const n = new Set(prev); if (n.has(v)) n.delete(v); else n.add(v); return n })
  const toggleAll = () => setChecked(prev => {
    const n = new Set(prev)
    if (allShownChecked) shown.forEach(v => n.delete(v))
    else shown.forEach(v => n.add(v))
    return n
  })
  return (
    <div className="absolute top-full right-0 ribbon-popup" style={{ zIndex: 70, width: 208, cursor: 'default' }} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
      <div className="flex gap-1 mb-2">
        <button className="btn btn-sm flex-1" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }} onClick={() => onSort(true)}>↑ {labels.asc}</button>
        <button className="btn btn-sm flex-1" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }} onClick={() => onSort(false)}>↓ {labels.desc}</button>
      </div>
      <input value={q} onChange={e => setQ(e.target.value)} placeholder={labels.search} autoFocus
        className="text-xs mb-2 border rounded px-2 py-1" style={{ width: '100%', background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }} />
      <label className="flex items-center gap-1.5 text-xs mb-1 cursor-pointer" style={{ color: 'var(--color-text)', fontWeight: 600 }}>
        <input type="checkbox" checked={allShownChecked} onChange={toggleAll} />
        {labels.all}
      </label>
      <div className="max-h-44 overflow-y-auto mb-2 border rounded" style={{ borderColor: 'var(--color-border)' }}>
        {shown.map(v => (
          <label key={v} className="flex items-center gap-1.5 text-xs py-0.5 px-1 cursor-pointer hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>
            <input type="checkbox" checked={checked.has(v)} onChange={() => toggle(v)} />
            <span className="truncate" title={v === BLANK_KEY ? labels.blank : v}>{v === BLANK_KEY ? labels.blank : v}</span>
          </label>
        ))}
        {!shown.length && <div className="text-xs py-2 text-center" style={{ color: 'var(--color-text-muted)' }}>—</div>}
      </div>
      <div className="flex gap-1">
        <button className="btn btn-primary btn-sm flex-1" onClick={() => onApply([...checked])}>{labels.ok}</button>
        <button className="btn btn-sm flex-1" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }} onClick={onCancel}>{labels.cancel}</button>
      </div>
    </div>
  )
}

// === 排序对话框（对齐 MS Excel 多级排序）===
function SortDialog({ cols, colName, headerText, initLevels, initHasHeader, labels, onClose, onApply }: {
  cols: number
  colName: (c: number) => string
  headerText: (c: number) => string
  initLevels: { col: number; asc: boolean }[]
  initHasHeader: boolean
  labels: { title: string; major: string; add: string; del: string; header: string; ok: string; cancel: string; asc: string; desc: string }
  onClose: () => void
  onApply: (levels: { col: number; asc: boolean }[], hasHeader: boolean) => void
}) {
  const [lv, setLv] = useState(initLevels)
  const [hdr, setHdr] = useState(initHasHeader)
  const colOpts = Array.from({ length: cols }, (_, c) => ({ v: c, label: `${colName(c)}${hdr && headerText(c) ? ' - ' + headerText(c).slice(0, 12) : ''}` }))
  const selStyle = { background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' } as const
  return (
    <div className="fixed inset-0 flex items-center justify-center" style={{ zIndex: 95, background: 'rgba(0,0,0,0.35)' }} onMouseDown={onClose}>
      <div className="rounded-lg shadow-xl border p-4" style={{ background: 'var(--color-surface)', borderColor: 'var(--color-border)', width: 440, maxWidth: '92vw' }} onMouseDown={e => e.stopPropagation()}>
        <div className="text-sm font-semibold mb-3" style={{ color: 'var(--color-text)' }}>{labels.title}</div>
        {lv.map((l, i) => (
          <div key={i} className="flex items-center gap-1.5 mb-2">
            <span className="text-xs flex-shrink-0" style={{ color: 'var(--color-text-muted)', width: 64 }}>{i === 0 ? labels.major : `${labels.major} ${i + 1}`}</span>
            <select value={l.col} onChange={e => setLv(p => p.map((x, j) => j === i ? { ...x, col: Number(e.target.value) } : x))}
              className="text-xs px-1 py-1 rounded border flex-1 min-w-0" style={selStyle}>
              {colOpts.map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
            </select>
            <select value={l.asc ? '1' : '0'} onChange={e => setLv(p => p.map((x, j) => j === i ? { ...x, asc: e.target.value === '1' } : x))}
              className="text-xs px-1 py-1 rounded border flex-shrink-0" style={{ ...selStyle, width: 76 }}>
              <option value="1">{labels.asc}</option>
              <option value="0">{labels.desc}</option>
            </select>
            {lv.length > 1 && (
              <button className="toolbar-btn flex-shrink-0" title={labels.del} style={{ width: 26, height: 26 }}
                onClick={() => setLv(p => p.filter((_, j) => j !== i))}>✕</button>
            )}
          </div>
        ))}
        <button className="btn btn-sm mb-3" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }}
          onClick={() => setLv(p => [...p, { col: 0, asc: true }])}>{labels.add}</button>
        <label className="flex items-center gap-1.5 text-xs mb-3 cursor-pointer" style={{ color: 'var(--color-text)' }}>
          <input type="checkbox" checked={hdr} onChange={e => setHdr(e.target.checked)} />
          {labels.header}
        </label>
        <div className="flex justify-end gap-2">
          <button className="btn btn-primary btn-sm" onClick={() => onApply(lv, hdr)}>{labels.ok}</button>
          <button className="btn btn-sm" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }} onClick={onClose}>{labels.cancel}</button>
        </div>
      </div>
    </div>
  )
}

// === 数字格式引擎（对齐 MS Excel 设置单元格格式）===
// token 支持两类：
// 1) 内置简写（历史兼容）：int / 0.00 / thousands / thousands2 / percent / percent2 / currency / date
// 2) 原生 Excel 数字格式串（新）：'0.00' '#,##0' '#,##0.00' '0.0%' '¥#,##0.00' '$#,##0.00'
//    'yyyy-mm-dd' 'yyyy/m/d' 'yyyy-mm-dd hh:mm' 'hh:mm:ss' 等（与后端 io.go numFmtFromToken 对应）

// Excel 日期序列号 → Date（Excel 纪元 1899-12-30）
function excelSerialToDate(serial: number): Date {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86400 * 1000))
}
// 尝试把字符串解析为 Date（ISO 日期 / 日期时间 / 斜杠日期），失败返回 null
function parseDateLike(v: string): Date | null {
  const s = v.trim()
  if (!s) return null
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s)
  if (m) {
    const [, y, mo, d, h = '0', mi = '0', se = '0'] = m
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se))
  }
  return null
}
// 按日期格式串渲染 Date。
// m 的歧义（月/分）按位置判定：出现在时间起始（hh/ss 段）之后是分钟，否则是月份。
function formatDateByPattern(d: Date, pattern: string): string {
  const p2 = (n: number) => String(n).padStart(2, '0')
  const tm = /(?:hh|h)\s*[:：]/i.exec(pattern)
  const timeStart = tm ? tm.index : pattern.length
  let out = pattern
    .replace(/dddd/gi, ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()])
    .replace(/mmm/gi, ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()])
    .replace(/yyyy/gi, String(d.getFullYear()))
    .replace(/yy/gi, p2(d.getFullYear() % 100))
    .replace(/dd/gi, p2(d.getDate()))
    .replace(/\bd\b/gi, String(d.getDate()))
  out = out.replace(/mm/gi, (s, off) => off < timeStart ? p2(d.getMonth() + 1) : p2(d.getMinutes()))
  out = out.replace(/\bm\b/gi, (s, off) => off < timeStart ? String(d.getMonth() + 1) : String(d.getMinutes()))
  out = out
    .replace(/hh/gi, p2(d.getHours()))
    .replace(/\bh\b/gi, String(d.getHours()))
    .replace(/ss/gi, p2(d.getSeconds()))
    .replace(/\bs\b/gi, String(d.getSeconds()))
  return out
}
// 从 "¥#,##0.00" / '"¥"#,##0' 等格式串提取货币符号（无则返回 ''）
function currencySymbolOf(pattern: string): string {
  const q = /^"([^"]+)"/.exec(pattern.trim())
  if (q) return q[1]
  const m = /^(¥|￥|\$|€|£)/.exec(pattern.trim())
  return m ? m[1] : ''
}
// 按数字格式串渲染数值（支持 #,##0.00 / 0.000 / 0% 形式），返回 null 表示不是纯数字格式
function formatNumberByPattern(n: number, pattern: string): string | null {
  const m = /^([#,0]*)(?:\.([0#]+))?(%?)$/.exec(pattern.trim())
  if (!m) return null
  const [, , decPart, pct] = m
  const decimals = decPart ? decPart.length : 0
  const useThou = m[1].includes(',')
  let v = pct ? n * 100 : n
  let s = v.toFixed(decimals)
  if (useThou) {
    const [int, dec] = s.split('.')
    s = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (dec ? '.' + dec : '')
  }
  return s + (pct ? '%' : '')
}
// 统一入口：按 token 渲染单元格显示值；无法识别时原样返回
function applyNumFmt(v: string, token?: string): string {
  if (!token || v === '' || v == null) return v ?? ''
  // 1) 历史内置 token
  switch (token) {
    case 'int': return isNaN(Number(v)) ? v : String(Math.round(Number(v)))
    case '0.00': return isNaN(Number(v)) ? v : Number(v).toFixed(2)
    case 'thousands': return isNaN(Number(v)) ? v : Number(v).toLocaleString('en-US')
    case 'thousands2': return isNaN(Number(v)) ? v : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    case 'percent': return isNaN(Number(v)) ? v : (Number(v) * 100).toFixed(0) + '%'
    case 'percent2': return isNaN(Number(v)) ? v : (Number(v) * 100).toFixed(2) + '%'
    case 'currency': return isNaN(Number(v)) ? v : '¥' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    case 'date': return v
  }
  // 2) 原生格式串
  const isDatePat = /[ymdhs]/i.test(token) && /[-\/ :]/.test(token)
  if (isDatePat) {
    if (!isNaN(Number(v)) && v.trim() !== '') {
      // 数值序列号 → 日期
      const serial = Number(v)
      if (serial > 0 && serial < 60000) return formatDateByPattern(excelSerialToDate(serial), token)
      return v
    }
    const d = parseDateLike(v)
    if (d) return formatDateByPattern(d, token)
    return v
  }
  if (!isNaN(Number(v)) && v.trim() !== '') {
    const n = Number(v)
    const sym = currencySymbolOf(token)
    const body = token.replace(/^"[^"]+"/, '').replace(/^(¥|￥|\$|€|£)/, '').trim()
    const num = formatNumberByPattern(n, body)
    if (num !== null) return sym + num
    if (/%$/.test(body)) {
      const m2 = /^([#,0]*)(?:\.([0#]+))?%$/.exec(body)
      if (m2) return (n * 100).toFixed(m2[2] ? m2[2].length : 0) + '%'
    }
  }
  return v
}

// === 设置单元格格式对话框（对齐 MS Excel「数字」选项卡）===
// round70：新增「对齐」分组 + 自动换行复选框（读写 cell.wrap；作用于整个选区）
function FormatCellsDialog({ sample, initToken, initWrap, labels, onClose, onApply }: {
  sample: string
  initToken?: string
  initWrap?: boolean
  labels: Record<string, string>
  onClose: () => void
  onApply: (token?: string, wrap?: boolean) => void
}) {
  const [wrap, setWrap] = useState<boolean>(() => !!initWrap)
  // category: general / number / currency / percent / date / text
  const [cat, setCat] = useState<string>(() => {
    if (!initToken) return 'general'
    if (initToken === 'int' || initToken === '0.00' || initToken === 'thousands' || initToken === 'thousands2' || /^([#,0]*)(\.[0#]+)?$/.test(initToken)) return 'number'
    if (initToken === 'currency' || /^(¥|￥|\$|€|£)/.test(initToken) || /^"/.test(initToken)) return 'currency'
    if (initToken === 'percent' || initToken === 'percent2' || /%$/.test(initToken)) return 'percent'
    if (initToken === 'date' || /[ymdhs]/i.test(initToken)) return 'date'
    return 'number'
  })
  const [decimals, setDecimals] = useState<number>(() => {
    if (initToken === 'int' || initToken === 'thousands' || initToken === 'percent' || initToken === 'currency') return 0
    if (initToken === '0.00' || initToken === 'thousands2' || initToken === 'percent2' || initToken === 'currency2') return 2
    const m = /\.([0#]+)/.exec(initToken || '')
    return m ? m[1].length : 2
  })
  const [useThou, setUseThou] = useState<boolean>(() => initToken === 'thousands' || initToken === 'thousands2' || /#,##/.test(initToken || ''))
  const [symbol, setSymbol] = useState<string>(() => {
    const s = currencySymbolOf(initToken || '')
    return s || '¥'
  })
  const dateFormats = ['yyyy-mm-dd', 'yyyy/m/d', 'yyyy年m月d日', 'yyyy-mm-dd hh:mm', 'hh:mm:ss', 'mmm d, yyyy']
  const [dateFmt, setDateFmt] = useState<string>(() => (initToken && dateFormats.includes(initToken) ? initToken : 'yyyy-mm-dd'))
  const num = parseFloat(sample)
  const preview = (() => {
    if (cat === 'general' || cat === 'text') return sample || '—'
    if (isNaN(num)) return labels.notNum || '不是数值'
    if (cat === 'number') return applyNumFmt(String(num), useThou ? (decimals > 0 ? `#,##0.${'0'.repeat(decimals)}` : '#,##0') : (decimals > 0 ? `0.${'0'.repeat(decimals)}` : '0'))
    if (cat === 'currency') return applyNumFmt(String(num), `${symbol === '"' ? '"¥"' : symbol}${useThou ? '#,##0' : '0'}${decimals > 0 ? '.' + '0'.repeat(decimals) : ''}`)
    if (cat === 'percent') return applyNumFmt(String(num), `0${decimals > 0 ? '.' + '0'.repeat(decimals) : ''}%`)
    if (cat === 'date') {
      const d = parseDateLike(sample) || (!isNaN(num) && num > 0 && num < 60000 ? excelSerialToDate(num) : null)
      return d ? formatDateByPattern(d, dateFmt) : (sample || '—')
    }
    return sample
  })()
  // 生成的实际 token（写回单元格 fmt）
  const tokenFor = (): string | undefined => {
    if (cat === 'general') return undefined
    if (cat === 'text') return '@'
    if (cat === 'date') return dateFmt
    if (cat === 'number') return useThou ? (decimals > 0 ? `#,##0.${'0'.repeat(decimals)}` : '#,##0') : (decimals > 0 ? `0.${'0'.repeat(decimals)}` : '0')
    if (cat === 'currency') return `${symbol}${useThou ? '#,##0' : '0'}${decimals > 0 ? '.' + '0'.repeat(decimals) : ''}`
    if (cat === 'percent') return `0${decimals > 0 ? '.' + '0'.repeat(decimals) : ''}%`
    return undefined
  }
  const selStyle = { background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' } as const
  const categories = [
    { v: 'general', label: labels.general }, { v: 'number', label: labels.number },
    { v: 'currency', label: labels.currency }, { v: 'percent', label: labels.percent },
    { v: 'date', label: labels.date }, { v: 'text', label: labels.text },
  ]
  return (
    <div className="fixed inset-0 flex items-center justify-center" style={{ zIndex: 95, background: 'rgba(0,0,0,0.35)' }} onMouseDown={onClose}>
      <div className="rounded-lg shadow-xl border p-4" style={{ background: 'var(--color-surface)', borderColor: 'var(--color-border)', width: 430, maxWidth: '92vw' }} onMouseDown={e => e.stopPropagation()}>
        <div className="text-sm font-semibold mb-3" style={{ color: 'var(--color-text)' }}>{labels.title}</div>
        <div className="flex gap-3">
          <div className="flex flex-col gap-0.5 flex-shrink-0">
            {categories.map(c => (
              <button key={c.v} onClick={() => setCat(c.v)}
                className="text-xs text-left px-2 py-1 rounded transition-colors"
                style={cat === c.v ? { background: 'var(--color-primary-light)', color: 'var(--color-primary)', fontWeight: 600 } : { color: 'var(--color-text)' }}>
                {c.label}
              </button>
            ))}
          </div>
          <div className="flex-1 min-w-0">
            {(cat === 'number' || cat === 'currency' || cat === 'percent') && (
              <>
                <label className="flex items-center gap-2 text-xs mb-2" style={{ color: 'var(--color-text)' }}>
                  <span style={{ width: 72 }}>{labels.decimals}</span>
                  <input type="number" min={0} max={10} value={decimals} onChange={e => setDecimals(Math.max(0, Math.min(10, Number(e.target.value) || 0)))}
                    className="text-xs px-1 py-0.5 rounded border" style={{ ...selStyle, width: 60 }} />
                </label>
                {(cat === 'number' || cat === 'currency') && (
                  <label className="flex items-center gap-2 text-xs mb-2 cursor-pointer" style={{ color: 'var(--color-text)' }}>
                    <input type="checkbox" checked={useThou} onChange={e => setUseThou(e.target.checked)} />
                    {labels.thousands}
                  </label>
                )}
                {cat === 'currency' && (
                  <label className="flex items-center gap-2 text-xs mb-2" style={{ color: 'var(--color-text)' }}>
                    <span style={{ width: 72 }}>{labels.symbol}</span>
                    <select value={symbol} onChange={e => setSymbol(e.target.value)} className="text-xs px-1 py-0.5 rounded border" style={{ ...selStyle, width: 90 }}>
                      <option value="¥">¥ CNY</option>
                      <option value="$">$ USD</option>
                      <option value="€">€ EUR</option>
                      <option value="£">£ GBP</option>
                    </select>
                  </label>
                )}
              </>
            )}
            {cat === 'date' && (
              <label className="flex items-center gap-2 text-xs mb-2" style={{ color: 'var(--color-text)' }}>
                <span style={{ width: 72 }}>{labels.type}</span>
                <select value={dateFmt} onChange={e => setDateFmt(e.target.value)} className="text-xs px-1 py-0.5 rounded border" style={{ ...selStyle, width: 170 }}>
                  {dateFormats.map(f => <option key={f} value={f}>{applyNumFmt(sample, f) || f}</option>)}
                </select>
              </label>
            )}
            {cat === 'text' && <div className="text-xs mb-2" style={{ color: 'var(--color-text-muted)' }}>{labels.textHint}</div>}
            <div className="text-xs mt-3 rounded border px-2 py-1.5" style={{ borderColor: 'var(--color-border)', background: 'var(--color-bg-alt)', color: 'var(--color-text)' }}>
              <span style={{ color: 'var(--color-text-muted)' }}>{labels.sample}：</span>
              <span className="font-mono">{preview}</span>
            </div>
            <div className="flex items-center gap-3 text-xs mt-2 pt-2 border-t" style={{ borderColor: 'var(--color-border)', color: 'var(--color-text)' }}>
              <span className="font-semibold" style={{ color: 'var(--color-text-muted)' }}>{labels.alignment}</span>
              <label className="flex items-center gap-1.5 cursor-pointer select-none">
                <input type="checkbox" data-testid="fmt-wrap-checkbox" checked={wrap} onChange={e => setWrap(e.target.checked)} />
                {labels.wrapText}
              </label>
            </div>
          </div>
        </div>
        <div className="flex justify-end gap-2 mt-4">
          <button className="btn btn-primary btn-sm" onClick={() => onApply(tokenFor(), wrap)}>{labels.ok}</button>
          <button className="btn btn-sm" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }} onClick={onClose}>{labels.cancel}</button>
        </div>
      </div>
    </div>
  )
}

// === SVG 图表渲染组件 ===
const CHART_COLORS = ['#4f46e5', '#06b6d4', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#6366f1']
function colToNum(name: string): number {
  let n = 0
  for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}
function cellValue(data: Record<string, Cell>, ref: string): number | string {
  const m = ref.match(/^\$?([A-Za-z]+)\$?(\d+)$/)
  if (!m) return 0
  const c = colToNum(m[1]) - 1
  const r = parseInt(m[2], 10) - 1
  const cell = data[`${r}-${c}`]
  if (!cell) return 0
  // String() 防护：异常类型（如历史遗留的数组 value）不再 .trim() 抛错导致渲染崩溃
  const v = (cell.value == null ? '' : String(cell.value)).trim()
  if (v === '') return 0
  const n = Number(v)
  return isNaN(n) ? v : n
}
// 范围求值上限：超出此单元格数的范围（如 =SUM(A1:ZZZZZZZ1) 手误/超大范围）不再逐格遍历，
// 否则前端会同步阻塞数十秒～无限（“公式输入错误前端崩溃”的根因）。Excel 超大范围也是惰性求值。
const MAX_RANGE_CELLS = 200_000
function rangeValues(a: string, b: string, data: Record<string, Cell>): number[] {
  const ma = a.match(/^\$?([A-Za-z]+)\$?(\d+)$/)
  const mb = b.match(/^\$?([A-Za-z]+)\$?(\d+)$/)
  if (!ma || !mb) return []
  const c1 = colToNum(ma[1]) - 1, r1 = parseInt(ma[2], 10) - 1
  const c2 = colToNum(mb[1]) - 1, r2 = parseInt(mb[2], 10) - 1
  const nR = Math.abs(r2 - r1) + 1, nC = Math.abs(c2 - c1) + 1
  if (nR * nC > MAX_RANGE_CELLS) return [] // 超限：不遍历（SUM 视为 0，避免页面冻结）
  const out: number[] = []
  for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) {
    for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) {
      const cell = data[`${r}-${c}`]
      const v = cell?.value ?? ''
      const n = Number(v)
      out.push(isNaN(n) ? 0 : n)
    }
  }
  return out
}
function applyFunc(name: string, args: any[]): number | string {
  const flat: number[] = []
  const collect = (a: any) => {
    if (Array.isArray(a)) a.forEach(collect)
    else {
      const n = typeof a === 'number' ? a : Number(a)
      flat.push(isNaN(n) ? 0 : n)
    }
  }
  switch (name.toUpperCase()) {
    case 'SUM': args.forEach(collect); return flat.reduce((s, x) => s + x, 0)
    case 'AVERAGE': case 'AVG': args.forEach(collect); return flat.length ? flat.reduce((s, x) => s + x, 0) / flat.length : 0
    // MIN/MAX 用 reduce 而非 Math.min(...flat)：数万级参数时 spread 会栈溢出
    case 'MIN': args.forEach(collect); return flat.length ? flat.reduce((m, x) => x < m ? x : m, Infinity) : 0
    case 'MAX': args.forEach(collect); return flat.length ? flat.reduce((m, x) => x > m ? x : m, -Infinity) : 0
    case 'COUNT': args.forEach(collect); return flat.length
    case 'ROUND': return Math.round(Number(args[0]) * Math.pow(10, Number(args[1] ?? 0))) / Math.pow(10, Number(args[1] ?? 0))
    case 'ABS': return Math.abs(Number(args[0]))
    default: return '#NAME?'
  }
}
interface Tok { t: string; v: string }
function tokenize(s: string): Tok[] {
  const toks: Tok[] = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (/\s/.test(ch)) { i++; continue }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(s[i + 1] || ''))) {
      let j = i, str = ''
      while (j < s.length && /[0-9.]/.test(s[j])) { str += s[j]; j++ }
      toks.push({ t: 'NUM', v: str }); i = j; continue
    }
    if (/[A-Za-z]/.test(ch)) {
      let j = i, str = ''
      while (j < s.length && /[A-Za-z]/.test(s[j])) { str += s[j]; j++ }
      if (s[j] === '(') { toks.push({ t: 'FUNC', v: str }); i = j; continue }
      let k = j, nums = ''
      while (k < s.length && /[0-9]/.test(s[k])) { nums += s[k]; k++ }
      toks.push({ t: 'REF', v: str + nums }); i = nums ? k : j; continue
    }
    if (ch === '$') { i++; continue }
    if ('()+,:+-*/^'.includes(ch)) toks.push({ t: ch === '(' ? 'LPAREN' : ch === ')' ? 'RPAREN' : ch === ',' ? 'COMMA' : ch === ':' ? 'COLON' : 'OP', v: ch })
    i++
  }
  return toks
}
function evalFormula(expr: string, data: Record<string, Cell>): number | string {
  expr = expr.trim()
  if (expr.startsWith('=')) expr = expr.slice(1)
  if (expr === '') return ''
  try {
    // tokenize 纳入 try：任何解析阶段异常统一返回 #ERROR，绝不让错误公式抛到渲染层导致前端崩溃
    const tokens = tokenize(expr)
    let i = 0
    const peek = () => tokens[i]
    const next = () => tokens[i++]

  function parseRangeRef(): { kind: 'ref' | 'range'; a: string; b?: string } {
    const a = next()
    if (a.t !== 'REF') throw new Error('expected ref')
    if (peek()?.t === 'COLON') { next(); const b = next(); return { kind: 'range', a: a.v, b: b.v } }
    return { kind: 'ref', a: a.v }
  }
  function parseArg(): any {
    if (peek()?.t === 'REF') {
      const r = parseRangeRef()
      return r.kind === 'range' ? rangeValues(r.a, r.b!, data) : cellValue(data, r.a)
    }
    return parseAddSub()
  }
  function parseAtom(): any {
    const tk = peek()
    if (!tk) throw new Error('unexpected end')
    if (tk.t === 'NUM') { next(); return parseFloat(tk.v) }
    if (tk.t === 'REF') {
      const r = parseRangeRef()
      return r.kind === 'range' ? rangeValues(r.a, r.b!, data) : cellValue(data, r.a)
    }
    if (tk.t === 'FUNC') {
      next()
      if (next()?.t !== 'LPAREN') throw new Error('expected (')
      const args: any[] = []
      if (peek() && peek()!.t !== 'RPAREN') {
        args.push(parseArg())
        while (peek()?.t === 'COMMA') { next(); args.push(parseArg()) }
      }
      if (next()?.t !== 'RPAREN') throw new Error('expected )')
      return applyFunc(tk.v, args)
    }
    if (tk.t === 'LPAREN') {
      next(); const v = parseAddSub()
      if (next()?.t !== 'RPAREN') throw new Error('expected )')
      return v
    }
    if (tk.t === 'OP' && tk.v === '-') { next(); return -parseAtom() as number }
    if (tk.t === 'OP' && tk.v === '+') { next(); return parseAtom() }
    throw new Error('unexpected token')
  }
  function parsePow(): any {
    let left = parseAtom()
    while (peek()?.t === 'OP' && peek()!.v === '^') { next(); left = Math.pow(Number(left), Number(parseAtom())) }
    return left
  }
  function parseMulDiv(): any {
    let left = parsePow()
    while (peek()?.t === 'OP' && (peek()!.v === '*' || peek()!.v === '/')) {
      const op = next()!.v; const right = parsePow()
      if (op === '/' && Number(right) === 0) { left = '#DIV/0!'; continue } // 对齐 MS Excel 除零错误
      left = op === '*' ? Number(left) * Number(right) : Number(left) / Number(right)
    }
    return left
  }
  function parseAddSub(): any {
    let left = parseMulDiv()
    while (peek()?.t === 'OP' && (peek()!.v === '+' || peek()!.v === '-')) {
      const op = next()!.v; const right = parseMulDiv()
      left = op === '+' ? Number(left) + Number(right) : Number(left) - Number(right)
    }
    return left
  }
  let res = parseAddSub()
    // 顶层区间引用（如 =A1:B2）返回数组：收拢为标量（单元素取该值，多元素取首格）。
    // 否则数组对象会被存进 cell.value，后续 .trim()/重算引用比较都会炸（前端崩溃红屏根因）
    if (Array.isArray(res)) res = res.length === 1 ? res[0] : (res.length ? res[0] : 0)
    return typeof res === 'number' && !isFinite(res) ? '#ERROR' : res
  } catch {
    return '#ERROR'
  }
}

export function SpreadsheetEditor({ initialRows = 30, initialCols = 12, title, initialSheets, onSheetsChange, onSave, initialMacros, onMacrosChange, filePath, remoteShareEnabled, shareId, shareTitle, onToast }: Props) {
  const { t, tf, lang } = useI18n()

  // 初始 sheet 标签：有外部数据时按传入的 sheet 名，否则给默认两个空 sheet
  const initialSheetList = initialSheets && initialSheets.length
    ? initialSheets.map((s, i) => ({ id: i + 1, name: s.name, active: i === 0 }))
    : [
        { id: 1, name: title || t('app.sheet1'), active: true },
        { id: 2, name: 'Sheet2', active: false },
      ]

  // 根据所有 sheet 的数据估算初始行列数，避免切换大 sheet 时被裁切
  const initialDims = (() => {
    if (!initialSheets || !initialSheets.length) return { r: initialRows, c: initialCols }
    let maxR = 0, maxC = 0
    for (const sh of initialSheets) {
      for (const key of Object.keys(sh.cells || {})) {
        const [r, c] = key.split('-').map(Number)
        if (r > maxR) maxR = r
        if (c > maxC) maxC = c
      }
    }
    return { r: Math.max(initialRows, maxR + 3), c: Math.max(initialCols, maxC + 3) }
  })()

  const [rows, setRows] = useState(initialDims.r)
  const [cols, setCols] = useState(initialDims.c)
  const [data, setData] = useState<Record<string, Cell>>(initialSheets && initialSheets[0]?.cells ? initialSheets[0].cells : {})
  // 每个 sheet 独立保存单元格数据，切换不丢
  const [sheetData, setSheetData] = useState<Record<number, Record<string, Cell>>>(() => {
    const init: Record<number, Record<string, Cell>> = {}
    if (initialSheets) initialSheets.forEach((s, i) => { init[i + 1] = s.cells || {} })
    return init
  })
  const [active, setActive] = useState<{ r: number; c: number }>({ r: 0, c: 0 })
  const [selection, setSelection] = useState<Selection>({ r1: 0, c1: 0, r2: 0, c2: 0, mode: 'cell' })
  // 多区域选择（对齐 MS Excel Ctrl+点选/Ctrl+拖拽）：主选区 + 附加区域
  const [extraAreas, setExtraAreas] = useState<Selection[]>([])
  const [lastSelection, setLastSelection] = useState<Selection>({ r1: 0, c1: 0, r2: 0, c2: 0, mode: 'cell' })
  // 撤销 / 重做历史栈（针对当前工作表单元格数据）
  const [past, setPast] = useState<Record<string, Cell>[]>([])
  const [future, setFuture] = useState<Record<string, Cell>[]>([])
  // 撤销栈的同步镜像：连续按 Ctrl+Z（同一帧内多次调用 undo）时，state 还没重渲染，
  // 闭包里的 past/future 是旧值 —— 旧实现会反复弹出同一条快照、并把同一个“当前值”
  // 反复压进 future，撤销一次只退一格却把 future 搞乱（用户说的“撤回到很奇怪的状态”）。
  // 栈以 ref 为准，state 只用来驱动按钮禁用态。
  const pastRef = useRef<Record<string, Cell>[]>(past); pastRef.current = past
  const futureRef = useRef<Record<string, Cell>[]>(future); futureRef.current = future
  const HISTORY_LIMIT = 100
  const [dragging, setDragging] = useState(false)
  // Ctrl+拖拽追加区域 / 行列头拖拽多选的拖拽状态
  const ctrlDragRef = useRef<{ r: number; c: number } | null>(null)
  // 单击直接编辑（round22，用户要求：单击即可编辑，无需双击）：
  // mousedown 记录起点格；若后续 mouseenter 未发生跨格拖拽且 mouseup 仍落在
  // 同一格，视为"纯单击" → 立即 startEdit。拖拽框选不受影响。
  const clickEditRef = useRef<{ r: number; c: number } | null>(null)
  const rowDragRef = useRef<{ anchor: number; additive: boolean } | null>(null)
  const colDragRef = useRef<{ anchor: number; additive: boolean } | null>(null)
  const rowAnchorRef = useRef(0)
  const colAnchorRef = useRef(0)
  const [colorMode, setColorMode] = useState<'font' | 'fill' | 'border'>('font')
  // round53（问题1）：右键菜单来源 —— cell=单元格 / col=列标头 / row=行标头 / pic=浮动图片。
  // 标头右键对齐 MS Excel：先选中整列/整行（已在选区内则保留多选），再弹对应菜单。
  const [menu, setMenu] = useState<{ x: number; y: number; r: number; c: number; kind?: 'cell' | 'col' | 'row' | 'pic' | 'chart' | 'control'; picId?: string } | null>(null)
  const [clipboard, setClipboard] = useState<{ r1: number; c1: number; r2: number; c2: number; cells: Record<string, Cell>; isCut: boolean } | null>(null)
  // 上次「表格内复制」写入系统剪贴板的文本，用于区分内部复制与外部复制
  const lastCopyTextRef = useRef<string>('')
  const [sheets, setSheets] = useState(initialSheetList)

  // === 公网分享：当前工作表导出为 HTML 表格（合并单元格用 rowSpan/colSpan 保留） ===
  const escShare = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))
  const buildShareHTML = () => {
    if (!rows || !cols) return ''
    const sheetName = sheets.find(s => s.active)?.name || sheets[0]?.name || 'Sheet1'
    let out = `<section data-sheet="0" style="margin:0 0 26px">`
    out += `<h2 style="font-size:16px;margin:0 0 10px">${escShare(sheetName)}</h2>`
    out += '<table style="border-collapse:collapse;width:100%;font-size:14px">'
    for (let r = 0; r < rows; r++) {
      out += '<tr>'
      for (let c = 0; c < cols; c++) {
        const cell = data[`${r}-${c}`]
        if (cell?.hiddenBy) continue
        const mr = cell?.mergeRange
        const span = mr ? ` rowspan="${mr.rowSpan}" colspan="${mr.colSpan}"` : ''
        const style = [
          'border:1px solid #cbd5e1', 'padding:4px 8px', 'vertical-align:top',
          cell?.bold ? 'font-weight:700' : '',
          cell?.italic ? 'font-style:italic' : '',
          cell?.color ? `color:${cell.color}` : '',
          cell?.bg ? `background:${cell.bg}` : '',
          cell?.align ? `text-align:${cell.align}` : '',
        ].filter(Boolean).join(';')
        out += `<td${span} data-cell="${r}-${c}" style="${style}">${escShare(cell?.value ?? '')}</td>`
      }
      out += '</tr>'
    }
    return out + '</table></section>'
  }

  // 分享页回写：按 data-cell 坐标把文本写回当前工作表（只回写值，格式保持本地不变）
  const applyShareHTML = (html: string) => {
    const doc = new window.DOMParser().parseFromString(html, 'text/html')
    const sec = doc.querySelector('section[data-sheet]')
    if (!sec) return
    const next: Record<string, Cell> = { ...data }
    sec.querySelectorAll('td[data-cell]').forEach(td => {
      const key = td.getAttribute('data-cell') || ''
      if (!key) return
      const text = (td.textContent || '').replace(/\u00a0/g, ' ')
      const cur = next[key]
      if (text === '') {
        if (cur) {
          const clone: Cell = { ...cur, value: '' }
          if (!clone.bold && !clone.bg && !clone.color && !clone.formula && !clone.border) delete next[key]
          else next[key] = clone
        }
      } else {
        next[key] = { ...(cur || { value: '' }), value: text }
      }
    })
    setData(next)
    onToast?.(t('doc.shareApplied'))
  }

  const docShare = useDocShare({
    enabled: remoteShareEnabled,
    shareId: shareId || 'untitled-sheet',
    shareTitle: shareTitle || title || t('doc.shareUntitled'),
    getHTML: buildShareHTML,
    applyHTML: applyShareHTML,
    onToast,
    t,
  })
  const activeId = sheets.find(s => s.active)?.id ?? 1
  // 每个 sheet 的列宽（0 基列号 → px）、行高（仅当前会话生效，不持久化）、浮动图片与冻结锚点
  const [colWidths, setColWidths] = useState<Record<number, Record<number, number>>>(() => {
    const init: Record<number, Record<number, number>> = {}
    if (initialSheets) initialSheets.forEach((s, i) => { if (s.colWidths && Object.keys(s.colWidths).length) init[i + 1] = { ...s.colWidths } })
    return init
  })
  const [rowHeights, setRowHeights] = useState<Record<number, Record<number, number>>>(() => {
    const init: Record<number, Record<number, number>> = {}
    if (initialSheets) initialSheets.forEach((s, i) => { if (s.rowHeights && Object.keys(s.rowHeights).length) init[i + 1] = { ...s.rowHeights } })
    return init
  })
  // round60：浮动图片完整模型（picFromJSON 兼容旧快照的 row/col/width/height）
  const [sheetImages, setSheetImages] = useState<Record<number, SheetPicture[]>>(() => {
    const init: Record<number, SheetPicture[]> = {}
    if (initialSheets) initialSheets.forEach((s, i) => {
      const pics = (s.images || []).filter(im => im && im.base64).map(im => picFromJSON(im))
      if (pics.length) init[i + 1] = pics
    })
    return init
  })
  const [sheetFreeze, setSheetFreeze] = useState<Record<number, string>>(() => {
    const init: Record<number, string> = {}
    if (initialSheets) initialSheets.forEach((s, i) => { if (s.freeze) init[i + 1] = s.freeze })
    return init
  })
  // round61：浮动图表状态（声明提前——历史快照 picSnapshot 在下方引用）
  const [sheetCharts, setSheetCharts] = useState<Record<number, ChartSpec[]>>(() => {
    const init: Record<number, ChartSpec[]> = {}
    if (initialSheets) initialSheets.forEach((s, i) => {
      const list = (s.charts || []).map(c => chartFromJSON(c))
      if (list.length) init[i + 1] = list
    })
    return init
  })
  // round69：每表窗体控件（按钮/复选框/选项按钮/组合框/列表框/微调项/标签）
  const [sheetControls, setSheetControls] = useState<Record<number, SheetControl[]>>(() => {
    const init: Record<number, SheetControl[]> = {}
    if (initialSheets) initialSheets.forEach((s, i) => {
      const list = (s.controls || []).map(c => ctlFromJSON(c))
      if (list.length) init[i + 1] = list
    })
    return init
  })
  // 当前选中的窗体控件 / 打开「设置控件格式」的控件 id
  const [selCtl, setSelCtl] = useState<string | null>(null)
  const [ctlDialog, setCtlDialog] = useState<string | null>(null)
  // round54：每表打印标题行数（_xlnm.Print_Titles，打印预览每页顶端重复）
  const [sheetPrintTitles, setSheetPrintTitles] = useState<Record<number, number>>(() => {
    const init: Record<number, number> = {}
    if (initialSheets) initialSheets.forEach((s, i) => { if (s.printTitleRows) init[i + 1] = s.printTitleRows })
    return init
  })
  // 当前选中的浮动图片 id 列表 / 焦点图片 / 裁剪模式图片 / 格式窗格
  const [selPics, setSelPics] = useState<string[]>([])
  const [focusPic, setFocusPic] = useState<string | null>(null)
  const [cropPic, setCropPic] = useState<string | null>(null)
  const [picPaneOpen, setPicPaneOpen] = useState(false)
  const [iconLibOpen, setIconLibOpen] = useState(false)
  // 图片内部剪贴板（跨表粘贴用；系统剪贴板图像优先级在它之后）
  const picClipRef = useRef<{
    pics: SheetPicture[]
    charts: ChartSpec[]
    rel: { dx: number; dy: number; w: number; h: number }[]
    baseX: number; baseY: number
    isCut: boolean; fromSheet: number
  } | null>(null)
  // === Excel 标准交互：单元格编辑态 / 公式引用选择 / 网格键盘焦点 ===
  // editCell 非空表示正在编辑该单元格（Excel 模型：单击只选中，输入/F2/双击才进入编辑）
  const [editCell, setEditCell] = useState<{ r: number; c: number; buf: string } | null>(null)
  // round61：编辑态镜像（window 键盘 effect 的闭包读不到最新 editCell —— deps 未含它）
  const editCellRef = useRef(editCell); editCellRef.current = editCell
  const [formulaBarFocused, setFormulaBarFocused] = useState(false)
  const gridRef = useRef<HTMLDivElement>(null)
  // round56：隐藏 IME 宿主输入框 —— 网格 DIV 无法接收 insertText/输入法组合
  //（中文字符无 keydown 事件，只有 insertText；回车提交后焦点回到 DIV，
  // 后续中文输入全部丢失 —— 用户连续键入中文只有第一格生效）。
  // 宿主 input 获得焦点后：ASCII 走容器 onKeyDown（preventDefault 阻止宿主插入），
  // 中文/emoji 走宿主 onChange → startEdit 开格编辑。
  const imeHostRef = useRef<HTMLInputElement>(null)
  const focusGrid = () => { try { imeHostRef.current?.focus({ preventScroll: true }) } catch { imeHostRef.current?.focus() } }
  // 表格滚动容器（overflow-auto）：活动单元格/粘贴区域自动滚进可视区用
  const scrollRef = useRef<HTMLDivElement>(null)
  const editInputRef = useRef<HTMLElement | null>(null)
  const fbInputRef = useRef<HTMLInputElement | null>(null)
  // Shift+方向键/Shift+点击 扩展选区时的固定锚点（Excel 行为）
  const navAnchorRef = useRef<{ r: number; c: number }>({ r: 0, c: 0 })
  // 公式引用选择拖拽：mousedown 插入 A1，拖到 B2 时扩展为 A1:B2
  const refDragRef = useRef<{ r: number; c: number; pos: number; len: number } | null>(null)
  // 公式编辑焦点载体：'cell'=单元格内输入框，'bar'=公式栏（决定点选引用时光标位置取自哪个输入框）
  const editViaRef = useRef<'cell' | 'bar'>('cell')
  // 底部查找替换条（Ctrl+F 呼出）
  const [findBar, setFindBar] = useState<{ find: string; replace: string } | null>(null)
  const curColWidths = colWidths[activeId] || {}
  const curRowHeights = rowHeights[activeId] || {}
  const curImages = sheetImages[activeId] || []
  // 列左缘 x（行标题列显示时含 48px 列宽）与行顶 y（px），用于冻结定位与浮动图片定位
  const colLeft = (c: number) => { let x = showHeadings ? 48 : 0; for (let i = 0; i < c; i++) x += curColWidths[i] || 80; return x }
  const rowH = (r: number) => curRowHeights[r] || 28
  const rowTop = (r: number) => { let y = 0; for (let i = 0; i < r; i++) y += rowH(i); return y }

  // === 表格自动扩充（无限表格体验，对齐 Google Sheets / Excel 扩表习惯）===
  // 行列不足时扩表：exact=false（导航扩表）按块扩（+GROW_*，按住方向键可连续下探）；
  // exact=true（粘贴/写入）精确扩到内容所需行列数。上限：行 3000（非虚拟化 DOM 渲染上限），
  // 列 702（"ZZ"，colName 双字母列名支持上限）。
  // 用函数式更新读取最新行列数，避免快速连按时闭包里的旧值导致扩表失效。
  const MAX_GRID_ROWS = 3000, MAX_GRID_COLS = 702
  const GROW_ROWS = 20, GROW_COLS = 6
  const ensureGrid = (minRows: number, minCols: number, exact = false) => {
    // 快路径：当前闭包行列已满足则直接返回，避免每次按键都进更新队列
    //（行列收缩如删除行后组件会重渲染、闭包刷新，快路径不会用到旧的大值）
    if (minRows <= rows && minCols <= cols) return
    setRows(r => minRows > r ? Math.min(MAX_GRID_ROWS, exact ? minRows : Math.max(minRows, r + GROW_ROWS)) : r)
    setCols(c => minCols > c ? Math.min(MAX_GRID_COLS, exact ? minCols : Math.max(minCols, c + GROW_COLS)) : c)
  }
  // 把 (r, c) 单元格滚进可视区：用 getBoundingClientRect 实测坐标，
  // 自动补偿 CSS zoom 缩放与 sticky 表头(h-8)/行头列的遮挡
  const ensureVisible = (r: number, c: number) => {
    requestAnimationFrame(() => {
      const sc = scrollRef.current
      const grid = gridRef.current
      if (!sc || !grid) return
      const td = grid.querySelector<HTMLElement>(`td[data-cell="${r}-${c}"]`)
      if (!td) return
      const z = zoom / 100 || 1
      const scr = sc.getBoundingClientRect()
      const box = td.getBoundingClientRect()
      const headH = (showHeadings ? 32 : 0) * z + 4
      const headW = (showHeadings ? 48 : 0) * z + 4
      if (box.top < scr.top + headH) sc.scrollTop += (box.top - (scr.top + headH)) / z
      else if (box.bottom > scr.bottom - 4) sc.scrollTop += (box.bottom - scr.bottom + 4) / z
      if (box.left < scr.left + headW) sc.scrollLeft += (box.left - (scr.left + headW)) / z
      else if (box.right > scr.right - 4) sc.scrollLeft += (box.right - scr.right + 4) / z
    })
  }
  // 活动单元格变化（方向键/回车/Tab 导航）时视图跟随滚动
  useEffect(() => {
    ensureVisible(active.r, active.c)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active.r, active.c])
  // 编辑后把当前 sheet 内容同步回 sheetData，保证切换 sheet 不丢数据
  useEffect(() => {
    setSheetData(sd => ({ ...sd, [activeId]: data }))
  }, [data, activeId])
  // 把完整工作簿快照回传父组件（用于保存为 xlsx，含边框/合并/填充/列宽/冻结/图片）
  useEffect(() => {
    if (!onSheetsChange) return
    const snapshot = sheets.map(s => ({
      name: s.name,
      rows,
      cols,
      cells: sheetData[s.id] || {},
      // 列宽只回传与默认 80px 不同的列，空表不携带该字段
      colWidths: Object.fromEntries(Object.entries(colWidths[s.id] || {}).filter(([, w]) => w !== 80)),
      // 行高（round60 持久化；与默认 28px 相同的不回传，保持快照简洁）
      rowHeights: Object.fromEntries(Object.entries(rowHeights[s.id] || {}).filter(([, h]) => h !== 28)),
      freeze: sheetFreeze[s.id] || undefined,
      printTitleRows: sheetPrintTitles[s.id] || 0,
      // 浮动图片：完整模型（锚点/效果/裁剪/透传片段）
      images: (sheetImages[s.id] || []).map(p => picToJSON(p)).filter(p => p.base64),
      // 浮动图表（round61/62）：带 rangeRef 的图表按 rangeRef+byRows 重建系列并生成
      // 一致的绝对引用（修复：撤销/切行/列后 series 与 byRows 脱钩导致引用错列）
      charts: (sheetCharts[s.id] || []).map(c => {
        const c2 = c.rangeRef ? absRefsForSeries(refreshChartSeries(c, chartAcc), chartAcc) : c
        return chartToJSON(c2)
      }),
      // 窗体控件（round69）
      ...((sheetControls[s.id] || []).length ? { controls: (sheetControls[s.id] || []).map(c => ctlToJSON(c)) } : {}),
    }))
    onSheetsChange(snapshot)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheetData, sheets, rows, cols, colWidths, rowHeights, sheetImages, sheetCharts, sheetFreeze, sheetPrintTitles, sheetControls])
  const [ribbonTab, setRibbonTab] = useState<RibbonTab>('home')
  const [zoom, setZoom] = useState(100)
  const [showChartPanel, setShowChartPanel] = useState(false)
  const [showShapePanel, setShowShapePanel] = useState(false)
  const [showFuncPanel, setShowFuncPanel] = useState(false)
  const [showCondPanel, setShowCondPanel] = useState(false)
  const [showValidPanel, setShowValidPanel] = useState(false)
  // 二级颜色弹出菜单 — 统一 click 触发，避免 hover 残留导致重叠
  const [showColorPopup, setShowColorPopup] = useState(false)
  // 弹出面板互斥：同时只允许一个面板打开，避免多个弹出菜单重叠
  type PanelName = 'chart' | 'shape' | 'func' | 'cond' | 'valid' | 'color' | 'freeze'
  const openPanel = (which: PanelName) => {
    setShowChartPanel(which === 'chart' ? !showChartPanel : false)
    setShowShapePanel(which === 'shape' ? !showShapePanel : false)
    setShowFuncPanel(which === 'func' ? !showFuncPanel : false)
    setShowCondPanel(which === 'cond' ? !showCondPanel : false)
    setShowValidPanel(which === 'valid' ? !showValidPanel : false)
    setShowColorPopup(which === 'color' ? !showColorPopup : false)
    setShowFreezePanel(which === 'freeze' ? !showFreezePanel : false)
  }
  const closeAllPanels = () => {
    setShowChartPanel(false); setShowShapePanel(false); setShowFuncPanel(false)
    setShowCondPanel(false); setShowValidPanel(false); setShowColorPopup(false)
    setShowFreezePanel(false); setShowPicInsertPanel(false)
  }
  // round54：冻结窗格下拉菜单（对齐 MS Excel 视图→冻结窗格：首行/首列/到当前格/取消）
  const [showFreezePanel, setShowFreezePanel] = useState(false)
  // round60：插入图片下拉（此设备/图标库/剪贴板）
  const [showPicInsertPanel, setShowPicInsertPanel] = useState(false)
  const anyPanelOpen = showChartPanel || showShapePanel || showFuncPanel || showCondPanel || showValidPanel || showColorPopup || showFreezePanel || showPicInsertPanel
  const [validList, setValidList] = useState('')
  // 数据验证下拉弹出框（当前打开列表的单元格）
  const [validDrop, setValidDrop] = useState<{ r: number; c: number } | null>(null)
  const [printDialogOpen, setPrintDialogOpen] = useState(false)
  // round56：打印选定区域 —— 打开前把当前选区渲染成 HTML 表格快照
  const [printSelectionHTML, setPrintSelectionHTML] = useState<string | null>(null)
  // round57：分页预览视图（覆盖层）—— 命名避让既有 viewMode（公式栏/编辑态）
  const [pbViewMode, setPbViewMode] = useState<'edit' | 'pages'>('edit')
  const [macroOpen, setMacroOpen] = useState(false)
  const [wbMacros, setWbMacros] = useState<any[]>(() => (initialMacros || []).map((m: any, i: number) => ({
    id: m.id || `file_${i}_${m.name}`, name: m.name, code: m.code, lang: m.lang || 'js',
    kind: 'spreadsheet', updatedAt: m.updatedAt || 0,
  })))
  // round57：Excel 打印视图构建（打印预览 / 拼版打印 / 分页预览共用）。
  // 从 renderPreview 回调原样抽出：真实单元格样式 + 分页 + 标题行重复（round51/54），
  // 每版页数拼版（round57）见函数尾部 papers 分组。
  const buildExcelPrintView = (settings: any): React.ReactNode => {
          // round51（问题3）：打印预览应用单元格真实样式。
          // 旧实现是硬编码骨架表 —— 只取 value.slice(0,10)，加粗/斜体/颜色/填充/边框/
          // 对齐/字号/合并/换行全部丢失，用户报告"打印预览完全没有应用现有的样式"。
          // 现按网格同源数据渲染：
          //  - 样式字段与显示态 span 的 common 对象一致（bold/italic/under/strike/color/
          //    fontSize/align/valign/wrap），填充色直接用 cell.bg
          //  - 边框用 cell.border/borderColor（未设置时 printGridlines=true 打浅灰网格线，
          //    对齐 Excel"打印网格线"选项；否则无边框，即 Excel 默认不打印网格线）
          //  - 合并单元格按 mergeRange 展开 rowSpan/colSpan，被 hiddenBy 的格子跳过
          //  - 行列标头（A/B/C… 1/2/3…）不进打印（Excel 打印不含行列标头）；
          //    列宽按 curColWidths 等比缩放，行数取到数据实际占用行（不为空行浪费纸张）
          // round54（问题3）：真实分页 + 顶端标题行重复（_xlnm.Print_Titles）——
          //   勾选"重复打印标题行"后按纸张可用高度把数据行切成多页，
          //   第 2 页起每页顶端先渲染标题行（$1:$N），每页渲染成独立"纸张"卡片。
          const bw2 = (b?: string) => b === 'thick' ? '3px' : b === 'medium' ? '2px' : b === 'thin' ? '1px' : undefined
          // 数据实际占用范围（最后一行/列有内容的格子，兜底 12×8）
          let maxR = 0, maxC = 0, any = false
          for (const k of Object.keys(data)) {
            const [rs, cs] = k.split('-').map(Number)
            const cell = data[k]
            if ((cell.value && cell.value.trim()) || cell.formula || cell.bg || (cell.border && cell.border !== 'none')) {
              any = true
              if (rs > maxR) maxR = rs
              if (cs > maxC) maxC = cs
            }
          }
          const pvRows = any ? Math.min(rows, maxR + 1) : Math.min(rows, 12)
          const pvCols = any ? Math.min(cols, maxC + 1) : Math.min(cols, 8)
          // round56：打印选定区域 —— 只渲染/打印当前选区（行列偏移 + 收窄范围）
          const selMode = settings.pageRange === 'selection' && !!printSelectionHTML
          const rOff = selMode ? Math.min(selection.r1, selection.r2) : 0
          const cOff = selMode ? Math.min(selection.c1, selection.c2) : 0
          const pvRowsE = selMode ? Math.max(selection.r1, selection.r2) - rOff + 1 : pvRows
          const pvColsE = selMode ? Math.max(selection.c1, selection.c2) - cOff + 1 : pvCols
          const valignMap2: Record<string, string> = { top: 'top', middle: 'middle', bottom: 'bottom' }
          // 页面几何（预览 1.5px/mm，与 PrintDialog 纸张卡片一致）
          const paper = PAPER_SIZES[settings.paperSize]
          const pageWpx = (settings.orientation === 'landscape' ? paper.h : paper.w) * 1.5
          const pageHpx = (settings.orientation === 'landscape' ? paper.w : paper.h) * 1.5
          const availH = Math.max(60, pageHpx - (settings.margins.top + settings.margins.bottom) * 1.5)
          const titleN = !selMode && settings.printTitle ? Math.max(0, Math.min(settings.printTitleRows || 1, pvRowsE - 1)) : 0
          const heights = Array.from({ length: pvRowsE }, (_, i) => rowH(rOff + i))
          const titleH = titleN > 0 ? heights.slice(0, titleN).reduce((a, b) => a + b, 0) : 0
          // 行分页：chunks = [from,to] 数据行区间（首页自然含标题行，后续页另加标题行）
          const chunks: [number, number][] = []
          let dataStart = 0
          while (dataStart < pvRowsE) {
            let used = dataStart === 0 ? 0 : titleH
            let end = dataStart
            for (let r = dataStart; r < pvRowsE; r++) {
              used += heights[r]
              if (used > availH && r > dataStart) break
              end = r
            }
            chunks.push([dataStart, end])
            dataStart = end + 1
          }
          const cellTd = (r: number, c: number, keyPrefix: string) => {
            const cell = getCell(r, c)
            if (cell.hiddenBy) return null
            const mr = cell.mergeRange
            const decoration = [cell.under ? 'underline' : '', cell.strike ? 'line-through' : ''].filter(Boolean).join(' ')
            const hasBorder = cell.border && cell.border !== 'none'
            const gridB = settings.printGridlines && !hasBorder ? '1px solid #d0d7de' : undefined
            return (
              <td key={`${keyPrefix}-${r}-${c}`} rowSpan={mr?.rowSpan} colSpan={mr?.colSpan}
                style={{
                  background: cell.bg || '#ffffff',
                  color: cell.color || '#000',
                  fontWeight: cell.bold ? 700 : 400,
                  fontStyle: cell.italic ? 'italic' : undefined,
                  textDecoration: decoration || undefined,
                  fontSize: cell.fontSize ? `${Math.max(8, cell.fontSize * 0.75)}px` : '11px',
                  fontFamily: cell.fontFamily || undefined,
                  textAlign: cell.align || (mr ? 'center' : 'left'),
                  verticalAlign: cell.valign ? valignMap2[cell.valign] : 'middle',
                  whiteSpace: cell.wrap ? 'pre-wrap' : 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  padding: '2px 4px',
                  border: hasBorder ? `${bw2(cell.border)} solid ${cell.borderColor || '#000'}` : gridB,
                  width: `${(curColWidths[c] || 80) * 0.6}px`,
                }}>
                {fmtDisplay(cell)}
              </td>
            )
          }
          const renderRow = (r: number, keyPrefix: string) => (
            <tr key={`${keyPrefix}-r${r}`} style={{ height: rowH(r) }}>
              {Array.from({ length: pvColsE }).map((_, i) => cellTd(r, cOff + i, keyPrefix))}
            </tr>
          )
          // round57：每版页数（1/2/4/6/8）—— perPage>1 时把分页 chunk 拼到一张纸卡
          // 的网格格里（对标 MS Word/Excel 每版打印页数；2→2×1、4→2×2、6→2×3、8→2×4）。
          const per = Math.max(1, Number(settings.perPage) || 1) as 1 | 2 | 4 | 6 | 8
          const gridCols = per === 1 ? 1 : 2
          const gridRows = per === 1 ? 1 : per === 2 ? 1 : per === 4 ? 2 : per === 6 ? 3 : 4
          const innerW = pageWpx - (settings.margins.left + settings.margins.right) * 1.5
          const innerH = pageHpx - (settings.margins.top + settings.margins.bottom) * 1.5
          const cellW = innerW / gridCols
          const cellH = innerH / gridRows
          const Kc = Math.min(cellW / innerW, cellH / innerH)
          const padCss = `${settings.margins.top * 1.5}px ${settings.margins.right * 1.5}px ${settings.margins.bottom * 1.5}px ${settings.margins.left * 1.5}px`
          // round66（问题1：打印预览看不到图表/图片）：页体改成两层结构 ——
          // 底层表格（原逻辑不动），上层浮层容器叠放浮动图片与图表（绝对定位
          // 按 picGeom 工作表坐标 → 页内偏移，与编辑视图同源几何，缩放与
          // 表格列宽缩放系数一致 0.6）。
          // 图表直接复用 ChartRenderer（交互裁掉，只出 SVG）；图片用纯
          // img/svg 引用（PicSvg 带编辑态裁剪手柄等，不适合打印场景）。
          // Excel 语义：浮层对象不参与行分页（跨页对象整块落首页），对齐
          // Excel 打印中图片覆盖在网格之上。
          const pageBody = (pi: number, from: number, to: number) => {
            const rowIdxs = pi === 0
              ? Array.from({ length: to - from + 1 }, (_, i) => from + i)
              : [...Array.from({ length: titleN }, (_, i) => i), ...Array.from({ length: to - from + 1 }, (_, i) => from + i)]
            // 该页可视行范围（工作表坐标 y 区间）→ 过滤落页内/跨到本页的浮层对象
            // round67：改用【绝对】工作表 y（rowH 从 0 累计）—— 旧 heights 是
            // rOff 相对值，选定区域打印（rOff>0）时浮层 y 全部错位。
            const pageY0Abs = Array.from({ length: from }, (_, i) => rowH(i)).reduce((a, b) => a + b, 0)
            const pageDataH = Array.from({ length: to - from + 1 }, (_, i) => rowH(from + i)).reduce((a, b) => a + b, 0)
            // 页 2+ 顶端重复标题行（titleN 行）占据页顶 band —— 浮层 y 要加上它
            const titleBand = pi > 0 ? Array.from({ length: titleN }, (_, i) => rowH(i)).reduce((a, b) => a + b, 0) : 0
            const SC = 0.6 // 浮层缩放系数（与 cellTd 列宽 0.6 同源）
            // round67（问题2：图表与表格不在同一纸面正确位置）：打印表格是
            // width:100% + fixed 布局 —— 列宽被按比例【拉伸到纸宽】（innerW），
            // 浮层 x 若只用 0.6 原始比例，落点与表格错位。浮层必须乘同一比例：
            // colScale = innerW / Σ(列宽×0.6)。
            let tableW = 0
            for (let i = 0; i < pvColsE; i++) tableW += (curColWidths[cOff + i] || 80) * SC
            const colScale = tableW > 0 ? innerW / tableW : 1
            const floatObj = (r2: { x: number; y: number; w: number; h: number }, k: string, node: React.ReactNode) => {
              const x = r2.x * SC * colScale
              const y = titleBand + (r2.y - pageY0Abs)
              const w = r2.w * SC * colScale
              const h = r2.h
              // 与本页数据行区间相交才渲染（页 2+ 标题带内的浮层不重复画）
              if (y + h <= titleBand || y > titleBand + pageDataH) return null
              return (
                <div key={k} style={{ position: 'absolute', left: x, top: y, width: Math.max(8, w), height: Math.max(8, h), pointerEvents: 'none' }}>
                  {node}
                </div>
              )
            }
            const floatPics = curPics.filter(p => {
              if (p.hidden) return false
              const r2 = picRect(p, picGeom)
              return r2.y + r2.h > pageY0Abs && r2.y < pageY0Abs + pageDataH
            }).map(p => {
              const r2 = picRect(p, picGeom)
              const inner = p.svgSrc
                ? <img src={p.svgSrc} width="100%" height="100%" style={{ objectFit: 'fill', display: 'block' }} alt="" />
                : p.src
                  ? <img src={p.src} width="100%" height="100%" style={{ objectFit: 'fill', display: 'block' }} alt="" />
                  : <div style={{ width: '100%', height: '100%', border: '1px dashed #b9b9b9', background: 'repeating-linear-gradient(45deg,#f3f4f6 0 8px,#e5e7eb 8px 16px)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#6b7280', fontSize: 9 }}>{(p.ext || 'img').toUpperCase()}</div>
              return floatObj(r2, `fp${p.id}`, inner)
            }).filter(Boolean)
            const floatCharts = curCharts.filter(c => {
              const r2 = chartRect(c, picGeom)
              return r2.y + r2.h > pageY0Abs && r2.y < pageY0Abs + pageDataH
            }).map(c => {
              const r2 = chartRect(c, picGeom)
              return floatObj(r2, `fc${c.id}`, <ChartRenderer spec={c} w={Math.max(60, r2.w * SC * colScale)} h={Math.max(50, r2.h)} />)
            }).filter(Boolean)
            return (
              <>
                <div style={{ position: 'relative' }}>
                  <table className="border-collapse" style={{ tableLayout: 'fixed', width: '100%' }}>
                    <tbody>
                      {rowIdxs.map((r, i) => renderRow(rOff + r, `p${pi}i${i}`))}
                    </tbody>
                  </table>
                  {(floatPics.length > 0 || floatCharts.length > 0) && (
                    <div style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none', overflow: 'hidden' }}>
                      {floatPics}
                      {floatCharts}
                    </div>
                  )}
                </div>
                {chunks.length > 1 && (
                  <div style={{ textAlign: 'center', fontSize: 10, color: '#94a3b8', marginTop: 4 }}>
                    {t('print.pageOf', { n: pi + 1, total: chunks.length }) || `第 ${pi + 1} 页 / 共 ${chunks.length} 页`}{pi > 0 && titleN > 0 ? ` · ${t('print.titleRepeated') || '标题行已重复'}` : ''}
                  </div>
                )}
              </>
            )
          }
          const groups: [number, number][][] = []
          for (let g = 0; g < chunks.length; g += per) groups.push(chunks.slice(g, g + per))
          return (
            <div style={{ color: '#000', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 20, padding: '8px 0 16px' }}>
              {groups.map((grp, gi) => (
                <div key={`pp${gi}`} className="print-paper" style={{ width: pageWpx, minHeight: pageHpx, background: '#fff', boxShadow: '0 4px 16px rgba(15,23,42,0.18)', padding: padCss, boxSizing: 'border-box' }}>
                  {per === 1 ? (
                    pageBody(gi, grp[0][0], grp[0][1])
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: `repeat(${gridCols}, ${cellW}px)`, gap: 6 }}>
                      {grp.map(([from, to], k) => (
                        <div key={k} style={{ width: cellW, height: cellH, overflow: 'hidden' }}>
                          <div style={{ transform: `scale(${Kc})`, transformOrigin: 'top left', width: innerW }}>
                            {pageBody(gi * per + k, from, to)}
                          </div>
                        </div>
                      ))}
                      {Array.from({ length: per - grp.length }).map((_, k) => (
                        <div key={'e' + k} style={{ width: cellW, height: cellH }} />
                      ))}
                    </div>
                  )}
                  <div style={{ textAlign: 'center', fontSize: 10, color: '#94a3b8', marginTop: 4 }}>- {gi + 1} -</div>
                </div>
              ))}
              {settings.printGridlines && !selMode && <div className="text-[8px] text-gray-500">{t('print.excelGridlines')} ✓</div>}
              {selMode && <div className="text-[8px] text-gray-500">{t('print.selection') || '选定区域'} · {selToRef(selection)}</div>}
            </div>
          )
  }

  const [showGrid, setShowGrid] = useState(true)
  const [showHeadings, setShowHeadings] = useState(true)
  const [showFormulaBar, setShowFormulaBar] = useState(true)
  // 冻结窗格：冻结到当前活动单元格上方/左侧（真实 sticky 实现）；初始值从打开的 xlsx 读取
  const [freezeAt, setFreezeAt] = useState<{ r: number; c: number } | null>(() => parseFreeze(initialSheets?.[0]?.freeze))
  const frozen = freezeAt !== null
  // 行分组（组/取消组）：折叠区间行
  const [rowGroups, setRowGroups] = useState<{ start: number; end: number; collapsed: boolean }[]>([])
  // 自动筛选（对齐 MS Excel）：列头下拉 → 按值集合筛选（非破坏性，仅隐藏不匹配行）
  const [autoFilter, setAutoFilter] = useState<AutoFilterState | null>(null)
  const [filterMenuCol, setFilterMenuCol] = useState<number | null>(null)
  // 排序对话框（MS Excel 多级排序）
  const [sortDialog, setSortDialog] = useState<null | { levels: SortLevel[]; hasHeader: boolean }>(null)
  // Ribbon 折叠（对齐 MS Office：仅保留选项卡栏；三编辑器共享同一持久化键）
  const [ribbonCollapsed, setRibbonCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('sam-ribbon-collapsed') === '1' } catch { return false }
  })
  const setRibbonCollapsedPersist = (v: boolean) => { try { localStorage.setItem('sam-ribbon-collapsed', v ? '1' : '0') } catch { /* ignore */ }; setRibbonCollapsed(v) }
  // 列头排序三角指示（col → asc），由 applySortLevels 写入；点击三角可反向重排
  const [sortMarks, setSortMarks] = useState<Record<number, boolean>>({})
  // 设置单元格格式对话框（对齐 MS Excel 数字选项卡）
  // round70：附带 wrap 初值（自动换行复选框）与当前选区活动格
  const [fmtDialog, setFmtDialog] = useState<null | { token?: string; sample: string; wrap?: boolean }>(null)
  // 自定义视图（localStorage 命名视图：缩放/网格线/标题/公式栏/冻结）
  const [customViewNames, setCustomViewNames] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('sam-xlsx-views') || '[]') } catch { return [] }
  })
  // 工作簿视图：normal / pageBreak / pageLayout（真实叠加页分隔参考线）
  const [viewMode, setViewMode] = useState<'normal' | 'pageBreak' | 'pageLayout'>('normal')
  // 最近一次条件格式 / 导入动作，供“重新应用 / 刷新”重放
  const lastCondRef = useRef<null | (() => void)>(null)
  const lastImportRef = useRef<null | (() => void)>(null)

  // 点击外部关闭数据验证下拉
  useEffect(() => {
    if (!validDrop) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      if (t && t.closest && t.closest('[data-testid="valid-dropdown"], [data-testid="valid-arrow"], [data-testid="valid-edit-arrow"]')) return
      setValidDrop(null)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [validDrop])

  // Escape 关闭查找条与所有弹出面板
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (validDrop) { setValidDrop(null); e.preventDefault(); return }
      if (findBar) { setFindBar(null); e.preventDefault(); return }
      if (cropPic) { setCropPic(null); e.preventDefault(); return }
      if (selCtl) { setSelCtl(null); e.preventDefault(); return }
      if (selPics.length) { selectPics([]); e.preventDefault(); return }
      if (anyPanelOpen) { closeAllPanels(); e.preventDefault() }
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [anyPanelOpen, findBar, cropPic, selPics, selCtl, validDrop])

  // === 全局快捷键：撤销/重做、复制/剪切/粘贴、字体、清除、创建表、导航 ===
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (document.activeElement?.tagName || '').toUpperCase()
      // ★ round60 修复：隐藏 IME 宿主（data-ime-host）不算输入框 —— 它只是中文输入的
      // 中转，焦点常驻于此；若按输入框处理，Ctrl+Z/C/X/V、Delete 等全部被跳过（失灵）。
      // 真正编辑单元格时焦点在编辑输入框（无此标记），快捷键照常让位给输入框。
      const ae = document.activeElement as HTMLElement | null
      const isImeHost = !!ae?.dataset?.imeHost
      const inInput = (tag === 'INPUT' || tag === 'TEXTAREA') && !isImeHost
      const mod = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()

      // 撤销 / 重做（对标 Excel；输入框内交给原生撤销，避免破坏输入法/输入框自身状态）
      if (!inInput && mod && key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return }
      if (!inInput && mod && (key === 'y' || (key === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return }

      // 查找替换（Ctrl+F / Ctrl+H 呼出底部查找条）
      if (mod && key === 'f') { e.preventDefault(); setFindBar({ find: '', replace: '' }); return }
      if (mod && key === 'h') { e.preventDefault(); setFindBar({ find: '', replace: '' }); return }

      // 复制 / 剪切 / 粘贴（输入框内使用原生复制，便于复制单元格内文本与公式）
      // round60：选中浮动图片时优先操作图片（Excel：图片与单元格剪贴板互斥）
      if (!inInput && mod && key === 'c') { e.preventDefault(); if (selPics.length) { copyPics(false); return } copyCells(false); return }
      if (!inInput && mod && key === 'x') { e.preventDefault(); if (selPics.length) { copyPics(true); return } copyCells(true); return }
      if (!inInput && mod && key === 'v') {
        e.preventDefault()
        // 对齐 Excel：内部图片剪贴板 → 粘贴图片；否则系统剪贴板 TSV 文本（可从外部
        // Excel/记事本粘贴）→ 系统剪贴板图像（截图粘贴）→ 内部单元格剪贴板
        if (selPics.length || picClipRef.current?.pics?.length) { pastePics(); return }
        ;(async () => {
          try {
            const txt = await navigator.clipboard?.readText?.()
            if (txt && txt.length && pasteText(txt)) return
          } catch { /* 无系统剪贴板读取权限 */ }
          if (await pasteSystemImage()) return
          pasteCells()
        })()
        return
      }
              // round60：Ctrl+D 复制选中图片（无图片选中时保持 Excel 的“向下填充”由网格键盘处理）
        if (!inInput && mod && key === 'd' && selPics.length) { e.preventDefault(); duplicatePics(); return }
        // round60：Ctrl+A 选中图片时全选本表所有图片
        if (!inInput && mod && key === 'a' && selPics.length) {
          e.preventDefault()
          selectPics([...(sheetImages[activeId] || []).map(p => p.id), ...(sheetCharts[activeId] || []).map(c => c.id)])
          return
        }

        // 粘贴（Cmd+V）：与右键/功能区粘贴共用 readSystemClipboard 与 pasteSmart，
        // 这样 macOS WKWebView（navigator.clipboard 失效）下也能从 Excel/记事本复制的内容粘贴进来。
        if (!inInput && mod && key === 'v') {
          e.preventDefault()
          const doPaste = async () => {
            try {
              const txt = await readSystemClipboard()
              const last = lastCopyTextRef.current
              if (txt && txt !== last) { if (pasteText(txt)) return }
              if (clipboard) { pasteCells(); return }
              if (txt) { pasteText(txt) }
            } catch {}
          }
          void doPaste()
          return
        }

        // 字体格式 加粗 / 斜体 / 下划线
      if (!inInput && mod && key === 'b') { e.preventDefault(); setCellFmtRange({ bold: !getCell(active.r, active.c).bold }); return }
      if (!inInput && mod && key === 'i') { e.preventDefault(); setCellFmtRange({ italic: !getCell(active.r, active.c).italic }); return }
      if (!inInput && mod && key === 'u') { e.preventDefault(); setCellFmtRange({ under: !getCell(active.r, active.c).under }); return }

      // 创建表（Excel 的 Ctrl+L）
      if (!inInput && mod && key === 'l') { e.preventDefault(); createTable(); return }

      // 清除内容（Delete / Backspace，仅在非输入框时）；选中浮动图片/窗体控件时优先删除对象
      if (!mod && (key === 'delete' || key === 'backspace') && !inInput) {
        e.preventDefault()
        if (selCtl) { removeControl(selCtl); return }
        if (selPics.length) { removePics(); return }
        clearCellsContent(); return
      }
      // 窗体控件选中时方向键微移（1px；Shift=10px）
      if (!mod && !inInput && selCtl && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault()
        const step = e.shiftKey ? 10 : 1
        if (e.key === 'ArrowUp') nudgeControl(0, -step)
        if (e.key === 'ArrowDown') nudgeControl(0, step)
        if (e.key === 'ArrowLeft') nudgeControl(-step, 0)
        if (e.key === 'ArrowRight') nudgeControl(step, 0)
        return
      }

      // round60：图片选中时的方向键 = 微移图片（1px；Shift=10px；Ctrl=吸附格线），
      // 不再移动单元格选区（Excel 行为）
      if (!mod && !inInput && selPics.length && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault()
        const step = e.shiftKey ? 10 : 1
        if (e.key === 'ArrowUp') nudgePics(0, -step)
        if (e.key === 'ArrowDown') nudgePics(0, step)
        if (e.key === 'ArrowLeft') nudgePics(-step, 0)
        if (e.key === 'ArrowRight') nudgePics(step, 0)
        return
      }
      if (mod && !inInput && selPics.length && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault()
        if (e.key === 'ArrowUp') nudgePics(0, -1, true)
        if (e.key === 'ArrowDown') nudgePics(0, 1, true)
        if (e.key === 'ArrowLeft') nudgePics(-1, 0, true)
        if (e.key === 'ArrowRight') nudgePics(1, 0, true)
        return
      }
      // Alt+↓：打开活动单元格的数据验证下拉（对齐 Excel）
      if (!inInput && e.altKey && e.key === 'ArrowDown') {
        const ccell = getCell(active.r, active.c)
        if (ccell.valid) {
          e.preventDefault(); e.stopPropagation()
          setValidDrop({ r: active.r, c: active.c })
          return
        }
      }

      // 单元格导航（方向键 / Tab / Enter），仅在非输入框时拦截
      if (!mod && !inInput) {
        const move = (dr: number, dc: number) => {
          const nr = Math.max(0, active.r + dr)
          const nc = Math.max(0, active.c + dc)
          // 下/右越界时自动扩表（无限表格体验），不再被钉在最后一行/列
          ensureGrid(nr + 1, nc + 1)
          selectCell(nr, nc)
        }
        if (e.key === 'ArrowUp') { e.preventDefault(); move(-1, 0); return }
        if (e.key === 'ArrowDown') { e.preventDefault(); move(1, 0); return }
        if (e.key === 'ArrowLeft') { e.preventDefault(); move(0, -1); return }
        if (e.key === 'ArrowRight') { e.preventDefault(); move(0, 1); return }
        if (e.key === 'Tab') {
          e.preventDefault()
          if (editCellRef.current) commitEdit({ dr: 0, dc: e.shiftKey ? -1 : 1 })
          else move(0, e.shiftKey ? -1 : 1)
          return
        }
        if (e.key === 'Enter') {
          e.preventDefault()
          if (editCellRef.current) commitEdit({ dr: 1, dc: 0 })
          else move(1, 0)
          return
        }
        // 兜底（网格焦点因 React 卸载编辑输入框短暂落在 body 时仍可继续键入）：
        // 可打印字符进入单元格编辑、F2 编辑，与 Excel 行为一致
        if (e.key === 'F2') { e.preventDefault(); startEdit(active.r, active.c); return }
        if (e.key.length === 1 && !e.altKey) {
          e.preventDefault()
          // ★ 编辑已开但焦点尚未落位（重渲染耗时，如含图表时）→ 追加字符，避免覆盖首字符
          const ec = editCellRef.current
          if (ec && ec.r === active.r && ec.c === active.c) {
            setEditCell(prev => prev ? { ...prev, buf: prev.buf + e.key } : prev)
          } else {
            startEdit(active.r, active.c, e.key)
          }
          return
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, selection, clipboard, rows, cols, data, sheets, past, future, selPics, sheetImages, activeId, cropPic, selCtl])

  // 鼠标在表格外松开时也结束选区拖拽（并结束公式引用/多区域/行列头拖拽）
  useEffect(() => {
    const onUp = () => {
      if (dragging) setDragging(false)
      refDragRef.current = null
      ctrlDragRef.current = null
      rowDragRef.current = null
      colDragRef.current = null
    }
    window.addEventListener('mouseup', onUp)
    return () => window.removeEventListener('mouseup', onUp)
  }, [dragging])

  // 挂载后把焦点交给网格容器，方向键/输入即编辑立即可用（Excel 行为）
  useEffect(() => { focusGrid() }, [])

  // 点击任意处关闭筛选下拉（面板内部已 stopPropagation；Escape 也关闭）
  useEffect(() => {
    if (filterMenuCol === null) return
    const onDown = () => setFilterMenuCol(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setFilterMenuCol(null) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [filterMenuCol])

  // 点击空白处关闭右键菜单
  useEffect(() => {
    if (!menu) return
    const onDown = () => setMenu(null)
    const onScroll = () => setMenu(null)
    window.addEventListener('mousedown', onDown)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu])

  const colName = (c: number) => {
    if (c < 26) return String.fromCharCode(65 + c)
    return String.fromCharCode(65 + Math.floor(c / 26) - 1) + String.fromCharCode(65 + (c % 26))
  }
  const getCell = (r: number, c: number): Cell => data[`${r}-${c}`] || { value: '' }
  // 数字格式化显示（只影响显示，不改存储值；与后端 xlsx fmt token 对应）
  const fmtDisplay = (cell: Cell): string => {
    // 统一走数字格式引擎：兼容历史 token（percent/currency/…）与新原生格式串（#,##0.00/0%/日期…）
    // String() 防护：异常类型（如历史遗留的数组 value）不再让格式引擎抛错导致渲染崩溃
    return applyNumFmt(cell.value == null ? '' : String(cell.value), cell.fmt)
  }
  // ---- JS 宏 API：通过宏对话框的脚本操作当前表格 ----
  const macroApiRef = useRef<any>(null)
  const macroDataRef = useRef<Record<string, Cell>>(data)
  macroDataRef.current = data
  const macroA1 = (ref: string) => {
    const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(String(ref).trim())
    if (!m) throw new Error('单元格地址无效: ' + ref)
    let c = 0
    for (const ch of m[1].toUpperCase()) c = c * 26 + (ch.charCodeAt(0) - 64)
    return { r: parseInt(m[2], 10) - 1, c: c - 1 }
  }
  const macroRange = (range: string) => {
    const parts = String(range).split(':')
    const a = macroA1(parts[0]); const b = parts[1] ? macroA1(parts[1]) : a
    return { r1: Math.min(a.r, b.r), r2: Math.max(a.r, b.r), c1: Math.min(a.c, b.c), c2: Math.max(a.c, b.c) }
  }
  const macroPatch = (updates: Array<{ r: number; c: number; patch: Partial<Cell> }>) => {
    if (!updates.length) return
    pushHistory()
    const next = { ...macroDataRef.current }
    let maxR = 0, maxC = 0
    for (const u of updates) {
      const k = `${u.r}-${u.c}`
      next[k] = { ...(next[k] || { value: '' }), ...u.patch }
      if (u.r + 1 > maxR) maxR = u.r + 1
      if (u.c + 1 > maxC) maxC = u.c + 1
    }
    macroDataRef.current = next
    setData(next)
    try { ensureGrid(maxR, maxC) } catch { /* 扩表失败不影响写入 */ }
  }
  const macroSheetsRef = useRef(sheets); macroSheetsRef.current = sheets
  const macroSheetDataRef = useRef(sheetData); macroSheetDataRef.current = sheetData
  const colWidthsRef = useRef(colWidths); colWidthsRef.current = colWidths
  const rowHeightsRef = useRef(rowHeights); rowHeightsRef.current = rowHeights
  const vbaPatch = (sheetName: string, r: number, c: number, patch: Partial<Cell>) => {
    const sh = macroSheetsRef.current.find(x => x.name === sheetName)
    if (!sh) throw new Error('工作表不存在: ' + sheetName)
    const key = `${r}-${c}`
    if (sh.active) { macroPatch([{ r, c, patch }]); return }
    const curData = macroSheetDataRef.current[sh.id] || {}
    const next = { ...curData, [key]: { ...(curData[key] || { value: '' }), ...patch } }
    macroSheetDataRef.current = { ...macroSheetDataRef.current, [sh.id]: next }
    setSheetData(sd => ({ ...sd, [sh.id]: next }))
  }
  macroApiRef.current = {
    // ---- VBA 子集引擎所需的表格代理 ----
    vbaSheetNames: () => macroSheetsRef.current.map(x => x.name),
    vbaGetCell: (sheetName: string, r: number, c: number) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) return ''
      const key = `${r}-${c}`
      if (sh.active) return macroDataRef.current[key]?.value ?? ''
      return macroSheetDataRef.current[sh.id]?.[key]?.value ?? ''
    },
    vbaSetCell: (sheetName: string, r: number, c: number, v: any) => {
      vbaPatch(sheetName, r, c, { formula: '', value: v == null ? '' : String(v) })
    },
    vbaSetNumberFormat: (sheetName: string, r: number, c: number, f: string) => {
      vbaPatch(sheetName, r, c, { fmt: f || undefined })
    },
    vbaGetFormula: (sheetName: string, r: number, c: number) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) return ''
      const key = `${r}-${c}`
      if (sh.active) return macroDataRef.current[key]?.formula || ''
      return macroSheetDataRef.current[sh.id]?.[key]?.formula || ''
    },
    vbaSetFormula: (sheetName: string, r: number, c: number, f: string) => {
      vbaPatch(sheetName, r, c, { formula: f || '', value: '' })
    },
    vbaGetCellStyle: (sheetName: string, r: number, c: number) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) return {}
      const key = `${r}-${c}`
      const cell: any = sh.active ? macroDataRef.current[key] : macroSheetDataRef.current[sh.id]?.[key]
      if (!cell) return {}
      const out: Record<string, any> = {}
      for (const k of ['bold', 'italic', 'under', 'strike', 'color', 'bg', 'fontSize', 'fontFamily', 'align', 'valign', 'wrap', 'border', 'borderColor', 'fmt', 'valid', 'mergeRange', 'hiddenBy']) {
        if (cell[k] !== undefined) out[k] = cell[k]
      }
      return out
    },
    vbaSetCellStyle: (sheetName: string, r: number, c: number, patch: Record<string, any>) => {
      vbaPatch(sheetName, r, c, patch as Partial<Cell>)
    },
    vbaGetUsedRange: (sheetName: string) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) return { rows: 1, cols: 1 }
      const cells = sh.active ? macroDataRef.current : (macroSheetDataRef.current[sh.id] || {})
      let maxR = 0, maxC = 0
      for (const k of Object.keys(cells)) {
        const cell: any = cells[k]
        if (!cell) continue
        const hasContent = (cell.value !== undefined && cell.value !== '') || cell.formula || cell.bg || cell.border || cell.valid || cell.mergeRange || cell.hiddenBy || cell.bold || cell.italic || cell.color || cell.fmt
        if (!hasContent) continue
        const [r, c] = k.split('-').map(Number)
        if (r + 1 > maxR) maxR = r + 1
        if (c + 1 > maxC) maxC = c + 1
      }
      return { rows: Math.max(1, maxR), cols: Math.max(1, maxC) }
    },
    vbaGetSelection: () => ({
      active: { r: active.r, c: active.c },
      r1: selection.r1, c1: selection.c1, r2: selection.r2, c2: selection.c2,
    }),
    vbaSelect: (sheetName: string, r1: number, c1: number, r2: number, c2: number) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) throw new Error('工作表不存在: ' + sheetName)
      if (!sh.active) switchSheet(sh.id)
      const nr1 = Math.min(r1, r2) - 1, nc1 = Math.min(c1, c2) - 1
      const nr2 = Math.max(r1, r2) - 1, nc2 = Math.max(c1, c2) - 1
      setActive({ r: nr1, c: nc1 })
      setSelection({ r1: nr1, c1: nc1, r2: nr2, c2: nc2, mode: 'cell' })
      try { ensureGrid(nr2 + 2, nc2 + 2) } catch { /* 扩表失败忽略 */ }
    },
    vbaGetActiveSheet: () => macroSheetsRef.current.find(x => x.active)?.name || macroSheetsRef.current[0]?.name || '',
    vbaActivateSheet: (name: string) => {
      const sh = macroSheetsRef.current.find(x => x.name === name || x.name.toLowerCase() === String(name).toLowerCase())
      if (!sh) throw new Error('工作表不存在: ' + name)
      switchSheet(sh.id)
    },
    vbaAddSheet: () => {
      const curSheets = macroSheetsRef.current
      const id = Math.max(0, ...curSheets.map(s => s.id)) + 1
      let nm = `Sheet${id}`
      let suffix = 1
      while (curSheets.some(s => s.name.toLowerCase() === nm.toLowerCase())) nm = `Sheet${id}_${suffix++}`
      const prevActive = curSheets.find(s => s.active)
      const nextSheetData = { ...macroSheetDataRef.current }
      if (prevActive) nextSheetData[prevActive.id] = macroDataRef.current
      nextSheetData[id] = {}
      macroSheetDataRef.current = nextSheetData
      setSheetData(nextSheetData)
      const nextSheets = [...curSheets.map(s => ({ ...s, active: false })), { id, name: nm, active: true }]
      macroSheetsRef.current = nextSheets
      setSheets(nextSheets)
      macroDataRef.current = {}
      setData({})
      setActive({ r: 0, c: 0 })
      setSelection({ r1: 0, c1: 0, r2: 0, c2: 0, mode: 'cell' })
      return nm
    },
    vbaDeleteSheet: (name: string) => {
      const curSheets = macroSheetsRef.current
      const sh = curSheets.find(x => x.name === name || x.name.toLowerCase() === String(name).toLowerCase())
      if (!sh) throw new Error('工作表不存在: ' + name)
      if (curSheets.length <= 1) throw new Error('不能删除唯一的工作表')
      const remaining = curSheets.filter(x => x.id !== sh.id)
      const nextSheetData = { ...macroSheetDataRef.current }
      delete nextSheetData[sh.id]
      macroSheetDataRef.current = nextSheetData
      setSheetData(nextSheetData)
      if (sh.active) {
        const nextActiveId = remaining[0].id
        const nextSheets = remaining.map((s, i) => ({ ...s, active: i === 0 }))
        macroSheetsRef.current = nextSheets
        setSheets(nextSheets)
        macroDataRef.current = nextSheetData[nextActiveId] || {}
        setData(nextSheetData[nextActiveId] || {})
        setActive({ r: 0, c: 0 })
        setSelection({ r1: 0, c1: 0, r2: 0, c2: 0, mode: 'cell' })
      } else {
        const nextSheets = remaining.map(s => ({ ...s }))
        macroSheetsRef.current = nextSheets
        setSheets(nextSheets)
      }
    },
    vbaRenameSheet: (oldName: string, newName: string) => {
      const curSheets = macroSheetsRef.current
      const sh = curSheets.find(x => x.name === oldName || x.name.toLowerCase() === String(oldName).toLowerCase())
      if (!sh) throw new Error('工作表不存在: ' + oldName)
      const nm = String(newName || '').trim()
      if (!nm) throw new Error('工作表名不能为空')
      if (curSheets.some(x => x.id !== sh.id && x.name.toLowerCase() === nm.toLowerCase())) throw new Error('工作表名已存在: ' + nm)
      const nextSheets = curSheets.map(x => (x.id === sh.id ? { ...x, name: nm } : x))
      macroSheetsRef.current = nextSheets
      setSheets(nextSheets)
    },
    vbaGetColWidth: (sheetName: string, c: number) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) return 80
      return (colWidthsRef.current[sh.id] || {})[c] ?? 80
    },
    vbaSetColWidth: (sheetName: string, c: number, w: number) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) return
      setColWidths(m => ({ ...m, [sh.id]: { ...(m[sh.id] || {}), [c]: w } }))
    },
    vbaGetRowHeight: (sheetName: string, r: number) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) return 28
      return (rowHeightsRef.current[sh.id] || {})[r] ?? 28
    },
    vbaSetRowHeight: (sheetName: string, r: number, h: number) => {
      const sh = macroSheetsRef.current.find(x => x.name === sheetName)
      if (!sh) return
      setRowHeights(m => ({ ...m, [sh.id]: { ...(m[sh.id] || {}), [r]: h } }))
    },
    // ---- round69：工作表窗体控件（Shapes / Buttons / CheckBoxes / OptionButtons / DropDowns ...）----
    vbaGetControls: (sheetName: string) => vbaGetControlsList(sheetName),
    vbaAddControl: (sheetName: string, spec: any) => {
      const sh = macroSheetsRef.current.find(x => x.name.toLowerCase() === String(sheetName).toLowerCase())
      if (!sh) throw new Error('工作表不存在: ' + sheetName)
      const g = geomForSheet(sh.id)
      const curList = sheetControlsRef.current[sh.id] || []
      const type = ((spec && spec.type) || 'button') as ControlType
      const base = makeControl(type, curList, g, 0, 0)
      const merged: any = { ...ctlToJSON(base), ...(spec || {}), id: base.id }
      merged.name = String((spec && spec.name) || base.name)
      merged.w = Math.max(8, Number(spec && spec.w) || base.w)
      merged.h = Math.max(8, Number(spec && spec.h) || base.h)
      if ((spec && spec.x !== undefined) || (spec && spec.y !== undefined)) {
        merged.from = pointFromXY(g, Number((spec && spec.x) || 0), Number((spec && spec.y) || 0))
      }
      const ctl = ctlFromJSON(merged as ControlJSON)
      pushHistory()
      const nextList = [...curList, ctl]
      const nextAll = { ...sheetControlsRef.current, [sh.id]: nextList }
      sheetControlsRef.current = nextAll
      setSheetControls(nextAll)
      return vbaControlDict(sh, ctl, nextList, g)
    },
    vbaUpdateControl: (sheetName: string, name: string, patch: any) => {
      const sh = macroSheetsRef.current.find(x => x.name.toLowerCase() === String(sheetName).toLowerCase())
      if (!sh) throw new Error('工作表不存在: ' + sheetName)
      const g = geomForSheet(sh.id)
      const curList = sheetControlsRef.current[sh.id] || []
      const ctl = curList.find(c => c.name.toLowerCase() === String(name).toLowerCase())
      if (!ctl) throw new Error('找不到控件: ' + name)
      pushHistory()
      const nextCtl: SheetControl = { ...ctl, from: { ...ctl.from } }
      const p = patch || {}
      if (p.name !== undefined && String(p.name).trim()) nextCtl.name = String(p.name).trim()
      if (p.caption !== undefined) nextCtl.caption = String(p.caption)
      if (p.onAction !== undefined) nextCtl.onAction = String(p.onAction)
      if (p.linkedCell !== undefined) nextCtl.linkedCell = String(p.linkedCell)
      if (p.listFillRange !== undefined) nextCtl.listFillRange = String(p.listFillRange)
      if (p.listItems !== undefined) nextCtl.listItems = Array.isArray(p.listItems) ? p.listItems.map(String) : String(p.listItems).split(/\r?\n/).filter(Boolean)
      if (p.groupName !== undefined) nextCtl.groupName = String(p.groupName)
      if (p.visible !== undefined) nextCtl.visible = !!p.visible
      if (p.min !== undefined) nextCtl.min = Number(p.min)
      if (p.max !== undefined) nextCtl.max = Number(p.max)
      if (p.step !== undefined) nextCtl.step = Math.max(1, Number(p.step) || 1)
      if (p.fontSize !== undefined) nextCtl.fontSize = Number(p.fontSize) || 12
      if (p.bold !== undefined) nextCtl.bold = !!p.bold
      if (p.print !== undefined) nextCtl.print = !!p.print
      if (p.w !== undefined) nextCtl.w = Math.max(8, Number(p.w) || nextCtl.w)
      if (p.h !== undefined) nextCtl.h = Math.max(8, Number(p.h) || nextCtl.h)
      if (p.x !== undefined || p.y !== undefined) {
        const r = controlRect(ctl, g)
        nextCtl.from = pointFromXY(g, p.x !== undefined ? Number(p.x) : r.x, p.y !== undefined ? Number(p.y) : r.y)
      }
      let linkedWrite: string | undefined
      if (p.checked !== undefined) {
        nextCtl.value = !!p.checked
        linkedWrite = nextCtl.value ? 'TRUE' : 'FALSE'
      }
      let list = curList.slice()
      if (p.selected !== undefined && nextCtl.type === 'optionbutton') {
        if (p.selected) {
          const group = optionGroupOf(nextCtl, list)
          list = list.map(x => {
            if (x.id === nextCtl.id) return nextCtl
            if (x.type === 'optionbutton' && group.some(gc => gc.id === x.id)) return { ...x, value: false }
            return x
          })
          nextCtl.value = true
          const idx = group.findIndex(x => x.id === nextCtl.id) + 1
          linkedWrite = String(idx)
        } else {
          nextCtl.value = false
        }
      }
      if (p.listIndex !== undefined) {
        const items = controlItemsFor(nextCtl, sh.id)
        const li = Math.trunc(Number(p.listIndex))
        if (li < 0 || li >= items.length) { nextCtl.value = -1; linkedWrite = '' }
        else { nextCtl.value = li; linkedWrite = items[li] }
      }
      if (p.value !== undefined) {
        if (nextCtl.type === 'spinbutton') {
          nextCtl.value = Number(p.value) || 0
          linkedWrite = String(nextCtl.value)
        } else if (nextCtl.type === 'combobox' || nextCtl.type === 'listbox') {
          const items = controlItemsFor(nextCtl, sh.id)
          const i = items.indexOf(String(p.value))
          if (i < 0) {
            if (nextCtl.type === 'combobox' && String(p.value) !== '') { nextCtl.listItems = [...items, String(p.value)]; nextCtl.value = items.length; linkedWrite = String(p.value) }
          } else { nextCtl.value = i; linkedWrite = items[i] }
        }
      }
      list = list.map(x => x.id === nextCtl.id ? nextCtl : x)
      const nextAll = { ...sheetControlsRef.current, [sh.id]: list }
      sheetControlsRef.current = nextAll
      setSheetControls(nextAll)
      if (linkedWrite !== undefined) writeControlLinked(nextCtl, linkedWrite, sh.id)
      return vbaControlDict(sh, nextCtl, list, g)
    },
    vbaDeleteControl: (sheetName: string, name: string) => {
      const sh = macroSheetsRef.current.find(x => x.name.toLowerCase() === String(sheetName).toLowerCase())
      if (!sh) return false
      const curList = sheetControlsRef.current[sh.id] || []
      const ctl = curList.find(c => c.name.toLowerCase() === String(name).toLowerCase())
      if (!ctl) return false
      pushHistory()
      const nextList = curList.filter(x => x.id !== ctl.id)
      const nextAll = { ...sheetControlsRef.current, [sh.id]: nextList }
      sheetControlsRef.current = nextAll
      setSheetControls(nextAll)
      return true
    },
    vbaGetFilePath: () => filePath || '',
    vbaSave: () => { onSave?.() },
    vbaMsgBox: (text: string, title: string) => { onToast?.(title ? `${title}：${text}` : text) },
    vbaStatus: () => {},
    getCell: (ref: string) => { const { r, c } = macroA1(ref); return macroDataRef.current[`${r}-${c}`]?.value ?? '' },
    getFormula: (ref: string) => { const { r, c } = macroA1(ref); return macroDataRef.current[`${r}-${c}`]?.formula || '' },
    setCell: (ref: string, value: any) => {
      const { r, c } = macroA1(ref)
      const str = value == null ? '' : String(value)
      macroPatch([{ r, c, patch: str.startsWith('=') ? { formula: str, value: '' } : { formula: '', value: str } }])
    },
    setFormula: (ref: string, formula: string) => {
      const { r, c } = macroA1(ref)
      const f = String(formula ?? '')
      macroPatch([{ r, c, patch: { formula: f ? (f.startsWith('=') ? f : '=' + f) : '', value: '' } }])
    },
    getRange: (range: string) => {
      const { r1, r2, c1, c2 } = macroRange(range)
      const out: string[][] = []
      for (let r = r1; r <= r2; r++) {
        const row: string[] = []
        for (let c = c1; c <= c2; c++) row.push(macroDataRef.current[`${r}-${c}`]?.value ?? '')
        out.push(row)
      }
      return out
    },
    setRange: (range: string, values: any) => {
      const { r1, c1 } = macroRange(range)
      const rows: any[][] = Array.isArray(values) && Array.isArray(values[0]) ? values : [Array.isArray(values) ? values : [values]]
      const updates: Array<{ r: number; c: number; patch: Partial<Cell> }> = []
      rows.forEach((row, ri) => (Array.isArray(row) ? row : [row]).forEach((v, ci) => {
        const str = v == null ? '' : String(v)
        updates.push({ r: r1 + ri, c: c1 + ci, patch: str.startsWith('=') ? { formula: str, value: '' } : { formula: '', value: str } })
      }))
      macroPatch(updates)
    },
    setFormat: (ref: string, fmt: Record<string, any>) => {
      const { r, c } = macroA1(ref)
      const allow = ['bold', 'italic', 'underline', 'strike', 'bg', 'color', 'fontSize', 'fontFamily', 'align', 'valign', 'wrap']
      const patch: any = {}
      for (const k of allow) if (fmt && fmt[k] !== undefined) patch[k] = fmt[k]
      macroPatch([{ r, c, patch }])
    },
    getSheets: () => sheets.map(s => s.name),
    getActiveSheet: () => sheets.find(s => s.active)?.name || sheets[0]?.name || '',
    activateSheet: (name: string) => {
      const sheet = sheets.find(x => x.name === name || String(x.id) === String(name))
      if (!sheet) throw new Error('工作表不存在: ' + name)
      switchSheet(sheet.id)
    },
    addSheet: () => { addSheet() },
    getActiveCell: () => colName(active.c) + (active.r + 1),
    selectCell: (ref: string) => { const { r, c } = macroA1(ref); selectCell(r, c) },
    getLastRow: () => {
      let max = 0
      for (const k of Object.keys(macroDataRef.current)) {
        const cell = macroDataRef.current[k]
        if (!cell || !(cell.value || cell.formula)) continue
        const r = parseInt(k.split('-')[0], 10) || 0
        if (r + 1 > max) max = r + 1
      }
      return max
    },
    getLastColumn: () => {
      let max = 0
      for (const k of Object.keys(macroDataRef.current)) {
        const cell = macroDataRef.current[k]
        if (!cell || !(cell.value || cell.formula)) continue
        const c = parseInt(k.split('-')[1], 10) || 0
        if (c + 1 > max) max = c + 1
      }
      return max
    },
  }
  useEffect(() => {
    registerMacroHost('spreadsheet', () => macroApiRef.current)
    return () => registerMacroHost('spreadsheet', null)
  }, [])
  const setCell = (r: number, c: number, value: string) => {
    pushHistory()
    setData(d => {
      const existing = d[`${r}-${c}`] || {}
      return { ...d, [`${r}-${c}`]: { ...existing, value } }
    })
  }
  const setCellFmt = (r: number, c: number, fmt: Partial<Cell>) => {
    pushHistory()
    setData(d => {
      const existing = d[`${r}-${c}`] || { value: '' }
      return { ...d, [`${r}-${c}`]: { ...existing, ...fmt } }
    })
  }
  // 数据变化时重算所有公式单元格的显示值（不改字体色，仅更新 value）
  useEffect(() => {
    // 兜底防护：公式求值任何异常都不允许冒泡到渲染层（否则 React 触发 ErrorBoundary 红屏崩溃）
    try {
      let changed = false
      const next: Record<string, Cell> = {}
      for (const key of Object.keys(data)) {
        const cell = data[key]
        if (cell.formula) {
          const res = evalFormula(cell.formula, data)
          // 统一字符串化：数组/对象等一律转字符串。此前直接存数组对象，
          // 引用比较 sres !== cell.value 恒成立 → 无限重算；且数组 value 会让下游 .trim() 崩溃
          const sres = res === '' ? '' : String(res)
          // 重算保护：求值结果为 #NAME?/#ERROR 等错误值且单元格已有缓存显示值时，
          // 不改写 value（保留原显示值，避免覆盖后端算好的结果）
          if (sres.startsWith('#') && cell.value !== '') {
            next[key] = cell
          } else if (sres !== cell.value) {
            next[key] = { ...cell, value: sres }
            changed = true
          } else {
            next[key] = cell
          }
        } else {
          next[key] = cell
        }
      }
      if (changed) setData(next)
    } catch (err) {
      console.error('formula recalc failed', err)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data])
  // === 多区域选择（对齐 MS Excel）：主选区 selection + 附加区域 extraAreas ===
  const normArea = (a: Selection): Selection => ({
    r1: Math.min(a.r1, a.r2), r2: Math.max(a.r1, a.r2),
    c1: Math.min(a.c1, a.c2), c2: Math.max(a.c1, a.c2), mode: a.mode,
  })
  const areaHas = (a: Selection, r: number, c: number): boolean => {
    const n = normArea(a)
    if (a.mode === 'row') return r >= n.r1 && r <= n.r2
    if (a.mode === 'col') return c >= n.c1 && c <= n.c2
    return r >= n.r1 && r <= n.r2 && c >= n.c1 && c <= n.c2
  }
  const allAreas = (): Selection[] => (extraAreas.length ? [selection, ...extraAreas] : [selection])
  const inSelection = (r: number, c: number) => allAreas().some(a => areaHas(a, r, c))
  // 行/列头高亮：任意 行/列 模式区域覆盖即高亮
  const rowInAnyArea = (r: number) => allAreas().some(a => a.mode === 'row' && r >= Math.min(a.r1, a.r2) && r <= Math.max(a.r1, a.r2))
  const colInAnyArea = (c: number) => allAreas().some(a => a.mode === 'col' && c >= Math.min(a.c1, a.c2) && c <= Math.max(a.c1, a.c2))
  // 对所有选中区域的每个单元格执行 fn（格式/清除等批量操作用）
  const forEachSelCell = (fn: (r: number, c: number) => void) => {
    for (const a of allAreas()) {
      const n = normArea(a)
      if (a.mode === 'row') { for (let r = n.r1; r <= n.r2; r++) for (let c = 0; c < cols; c++) fn(r, c) }
      else if (a.mode === 'col') { for (let c = n.c1; c <= n.c2; c++) for (let r = 0; r < rows; r++) fn(r, c) }
      else { for (let r = n.r1; r <= n.r2; r++) for (let c = n.c1; c <= n.c2; c++) fn(r, c) }
    }
  }
  // 拖拽中更新最后一个附加区域（Ctrl+拖拽新区域的临时区域固定在末尾）
  const updateLastExtraArea = (a: Selection) => setExtraAreas(prev => {
    if (!prev.length) return [a]
    const cp = prev.slice(0, -1)
    cp.push(a)
    return cp
  })
  // 统一更新选区并记录上一次选区（供公式自动填充引用使用）
  // additive=true（Ctrl+点选/拖拽）时把区域并入附加区域；重复追加同一单格/整行/整列则取消选中
  const commitSelection = (s: Selection, additive = false) => {
    if (additive) {
      const n = normArea(s)
      const same = (a: Selection) => { const m = normArea(a); return m.mode === n.mode && m.r1 === n.r1 && m.r2 === n.r2 && m.c1 === n.c1 && m.c2 === n.c2 }
      // 与主选区完全一致 → 收拢为单格（Excel 取消语义）
      if (same(selection) && !extraAreas.length) { setSelection({ r1: n.r1, c1: n.c1, r2: n.r1, c2: n.c1, mode: 'cell' }); setExtraAreas([]); return }
      setExtraAreas(prev => {
        const idx = prev.findIndex(same)
        if (idx >= 0) { const cp = [...prev]; cp.splice(idx, 1); return cp }
        return [...prev, n]
      })
      return
    }
    setLastSelection(selection)
    setSelection(s)
    setExtraAreas([])
  }
  // 对当前选区内（含全部附加区域）所有单元格批量应用格式（字体色/填充/边框/加粗等）

  // ===== round23: 填充柄（fill handle，对齐 MS Excel）=====
  // 活动单元格右下角小方块，拖拽向 8 个方向填充；填充规则：
  // - 源区无数字 → 复制源内容（循环）
  // - 源区是纯数字序列（1 个或多个）→ 按等差/等比延续（Excel 线性趋势）
  //   单个数字默认 +1（与 Excel 按住 Ctrl 拖拽相反：Excel 默认复制、Ctrl 才累加；
  //   但用户明确要求“下拉复制和数字累加”，中文场景习惯智能填充 —— 单数字累加、
  //   Ctrl 按下则纯复制，多数字按趋势延续）
  // - 含文本+数字混合（如 A1、一月）→ 循环复制
  const [fillDrag, setFillDrag] = useState<{ r: number; c: number } | null>(null)

  // round23: 填充柄拖拽 —— 全局 mousemove（预览高亮区）/mouseup（应用填充）
  const [fillPreview, setFillPreview] = useState<{ r1: number; c1: number; r2: number; c2: number } | null>(null)
  useEffect(() => {
    if (!fillDrag) { setFillPreview(null); return }
    const onMove = (e: MouseEvent) => {
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null
      const td = el?.closest?.('td[data-cell]') as HTMLElement | null
      if (!td) return
      const [r, c] = (td.getAttribute('data-cell') || '').split('-').map(Number)
      if (isNaN(r) || isNaN(c)) return
      // 拖拽方向判定：与源格的位移取主导轴
      const dr = r - fillDrag.r, dc = c - fillDrag.c
      let r1 = fillDrag.r, c1 = fillDrag.c, r2 = fillDrag.r, c2 = fillDrag.c
      if (Math.abs(dc) >= Math.abs(dr) && dc !== 0) {
        // 横向：扩展整行选区宽度（源选区可能多行 —— 单格场景横向展开源区行数）
        c1 = Math.min(fillDrag.c, c); c2 = Math.max(fillDrag.c, c)
        r1 = selection.r1; r2 = selection.r2
      } else if (dr !== 0) {
        r1 = Math.min(fillDrag.r, r); r2 = Math.max(fillDrag.r, r)
        c1 = selection.c1; c2 = selection.c2
      }
      setFillPreview({ r1, c1, r2, c2 })
    }
    const onUp = () => {
      const fp = fillPreviewRef.current
      if (fp) {
        // 目标区相对源选区的扩展方向（fp 含源区 —— 用边界差判断，右/下为 1）
        const srcR = fp.r2 > Math.max(selection.r1, selection.r2) ? 1 : fp.r1 < Math.min(selection.r1, selection.r2) ? -1 : 0
        const srcC = fp.c2 > Math.max(selection.c1, selection.c2) ? 1 : fp.c1 < Math.min(selection.c1, selection.c2) ? -1 : 0
        // 目标 = 预览区减去源选区
        const tR1 = Math.min(fp.r1, selection.r1), tR2 = Math.max(fp.r2, selection.r2)
        const tC1 = Math.min(fp.c1, selection.c1), tC2 = Math.max(fp.c2, selection.c2)
        applyFill(tR1, tC1, tR2, tC2, srcR, srcC)
        // 填充后选区变为整个填充区（Excel 行为）
        selectRange(tR1, tC1, tR2, tC2)
      }
      setFillDrag(null)
      fillCopyMode.current = false
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp) }
  }, [fillDrag])
  const fillPreviewRef = useRef<{ r1: number; c1: number; r2: number; c2: number } | null>(null)
  fillPreviewRef.current = fillPreview


  // 数字趋势分析：返回 (next)(i) => value 生成器
  const makeFillSeries = (vals: string[]): ((i: number) => string) | null => {
    const nums = vals.map(v => parseFloat(v))
    const allNum = vals.every((v, i) => v.trim() !== '' && !isNaN(nums[i]) && /^-?\d+(\.\d+)?$/.test(v.trim()))
    if (!allNum || vals.length === 0) return null
    if (vals.length === 1) {
      const step = 1
      return i => fmtNum(nums[0] + step * (i + 1))
    }
    // 等差检测
    const d = nums[1] - nums[0]
    let arith = true
    for (let i = 1; i < nums.length; i++) if (Math.abs(nums[i] - nums[i - 1] - d) > 1e-9) { arith = false; break }
    if (arith) return i => fmtNum(nums[nums.length - 1] + d * (i + 1))
    // 等比检测
    if (nums[0] !== 0) {
      const q = nums[1] / nums[0]
      let geo = true
      for (let i = 1; i < nums.length; i++) if (Math.abs(nums[i] / nums[i - 1] - q) > 1e-9) { geo = false; break }
      if (geo && q !== 1) return i => fmtNum(nums[nums.length - 1] * Math.pow(q, i + 1))
    }
    return null
  }
  const fmtNum = (n: number): string => {
    const r = Math.round(n * 1e9) / 1e9
    return String(r)
  }

  // 应用填充：src = 选区，target = 拖拽覆盖区（含源），dir = 主方向
  // ★ round59：copyMode 必须在【入口同步捕获】—— setData 的 updater 是异步执行的，
  //   而 onUp 里 applyFill() 之后紧跟着 fillCopyMode.current=false（同步），
  //   等 React 真正执行 updater 时 ref 已被重置 —— Ctrl 纯复制从未生效过（round23 起），
  //   Ctrl+拖拽始终走累加分支（用户报告"只能累加不能复制"的根因）。
  const applyFill = (r1: number, c1: number, r2: number, c2: number, srcR: number, srcC: number) => {
    const copyMode = fillCopyMode.current
    pushHistory()
    setData(d => {
      const nd = { ...d }
      const rowsN = r2 - r1 + 1, colsN = c2 - c1 + 1
      const srcRowsN = Math.abs(srcR) || 1, srcColsN = Math.abs(srcC) || 1
      for (let r = r1; r <= r2; r++) {
        for (let c = c1; c <= c2; c++) {
          if (r >= selection.r1 && r <= selection.r2 && c >= selection.c1 && c <= selection.c2) continue // 源区不动
          // 源格（循环取样）
          const sr = srcR !== 0
            ? selection.r1 + mod(r - (srcR > 0 ? r1 : r2), srcRowsN)
            : selection.r1 + mod(r - selection.r1, Math.abs(selection.r2 - selection.r1) + 1)
          const sc = srcC !== 0
            ? selection.c1 + mod(c - (srcC > 0 ? c1 : c2), srcColsN)
            : selection.c1 + mod(c - selection.c1, Math.abs(selection.c2 - selection.c1) + 1)
          const srcCell = nd[`${sr}-${sc}`] || { value: '' }
          let val: string
          if (srcR !== 0 && selection.r1 === selection.r2 && selection.c1 === selection.c2 && !copyMode) {
            // 纵向单格填充 → 数字累加
            const base = parseFloat((nd[`${selection.r1}-${selection.c1}`]?.value || '').trim())
            const isNum = !isNaN(base) && /^-?\d+(\.\d+)?$/.test((nd[`${selection.r1}-${selection.c1}`]?.value || '').trim())
            if (isNum) {
              const idx = srcR > 0 ? r - selection.r1 - 1 : selection.r1 - r - 1
              val = fmtNum(base + (idx + 1))
            } else val = srcCell.value
          } else if (srcC !== 0 && selection.r1 === selection.r2 && selection.c1 === selection.c2 && !copyMode) {
            // 横向单格填充 → 数字累加
            const raw = (nd[`${selection.r1}-${selection.c1}`]?.value || '').trim()
            const base = parseFloat(raw)
            const isNum = !isNaN(base) && /^-?\d+(\.\d+)?$/.test(raw)
            if (isNum) {
              const idx = srcC > 0 ? c - selection.c1 - 1 : selection.c1 - c - 1
              val = fmtNum(base + (idx + 1))
            } else val = srcCell.value
          } else if (!copyMode) {
            // 多格序列填充（round59：按列/按行【独立】取序列 —— MS Excel 行为：
            // A列=1,2 B列=10,20 下拖 → A 延续 3,4…，B 延续 30,40…。
            // 旧版只读首列/首行的序列，把同一个生成值糊给所有列/行）
            const horiz = srcC !== 0
            // 序列生成器按"线"缓存：纵向=每列一条，横向=每行一条
            const genCache = new Map<number, ReturnType<typeof makeFillSeries>>()
            const seqGen = (line: number) => {
              if (!genCache.has(line)) {
                const seq: string[] = []
                if (horiz) {
                  for (let cc = selection.c1; cc <= selection.c2; cc++) seq.push(nd[`${line}-${cc}`]?.value || '')
                } else {
                  for (let rr = selection.r1; rr <= selection.r2; rr++) seq.push(nd[`${rr}-${line}`]?.value || '')
                }
                genCache.set(line, makeFillSeries(seq))
              }
              return genCache.get(line)!
            }
            const gen = seqGen(horiz ? r : c)
            const idx = horiz
              ? (c < selection.c1 ? selection.c1 - c - 1 : c - selection.c2 - 1)
              : (r < selection.r1 ? selection.r1 - r - 1 : r - selection.r2 - 1)
            val = gen ? gen(idx) : srcCell.value
          } else val = srcCell.value
          const existing = nd[`${r}-${c}`] || { value: '' }
          nd[`${r}-${c}`] = { ...existing, value: val, formula: '' }
          void rowsN; void colsN
        }
      }
      return nd
    })
  }
  const mod = (a: number, n: number) => ((a % n) + n) % n
  // Ctrl 拖拽 = 纯复制（不累加）
  const fillCopyMode = useRef(false)

  const setCellFmtRange = (fmt: Partial<Cell>) => {
    pushHistory()
    setData(d => {
      const nd = { ...d }
      forEachSelCell((r, c) => {
        const existing = nd[`${r}-${c}`] || { value: '' }
        nd[`${r}-${c}`] = { ...existing, ...fmt }
      })
      return nd
    })
  }
  // 将选区转换为 A1 表示法（如 S2:S43）；单格返回 S2
  const selToRef = (s: Selection): string => {
    const r1 = Math.min(s.r1, s.r2), r2 = Math.max(s.r1, s.r2)
    const c1 = Math.min(s.c1, s.c2), c2 = Math.max(s.c1, s.c2)
    if (isNaN(r1) || isNaN(c1)) return ''
    const a = colName(c1) + (r1 + 1)
    if (r1 === r2 && c1 === c2) return a
    return a + ':' + colName(c2) + (r2 + 1)
  }
  const selectCell = (r: number, c: number) => {
    setActive({ r, c })
    // 对齐 MS Excel：普通单击收拢为单格选区并清空附加区域；
    // Ctrl+点选/拖拽 追加区域，Shift+方向键/点击 扩展主选区。
    navAnchorRef.current = { r, c }
    commitSelection({ r1: r, c1: c, r2: r, c2: c, mode: 'cell' })
  }

  // === 单元格编辑态（Excel 模型）===
  const startEdit = (r: number, c: number, initial?: string, selectAll = false) => {
    const cell = getCell(r, c)
    const raw = cell.formula || cell.value || ''
    setActive({ r, c })
    editViaRef.current = 'cell'
    setEditCell({ r, c, buf: initial !== undefined ? initial : raw })
    setTimeout(() => {
      const el = editInputRef.current as HTMLInputElement | null
      if (el) {
        el.focus()
        const n = (initial ?? raw).length
        // selectAll（单击进入编辑）：全选现有内容，直接打字即替换 —— 
        // 单击编辑模式下最顺手（Excel 双击是光标置尾，但单击=选中语义，
        // 用户单击后打字的预期是覆盖）
        try { el.setSelectionRange(selectAll ? 0 : n, selectAll ? n : n) } catch { /* select/textarea */ }
      }
    }, 0)
  }
  const commitEdit = (move?: { dr: number; dc: number }) => {
    const ec = editCellRef.current
    if (!ec) return
    const { r, c, buf } = ec
    if (buf.startsWith('=')) setCellFmt(r, c, { formula: buf, value: '' })
    else setCellFmt(r, c, { formula: '', value: buf })
    setEditCell(null)
    if (move) {
      const nr = Math.max(0, r + move.dr)
      const nc = Math.max(0, c + move.dc)
      // Enter/Tab 提交后下/右越界自动扩表
      ensureGrid(nr + 1, nc + 1)
      selectCell(nr, nc)
    }
    setTimeout(() => focusGrid(), 0)
  }
  const cancelEdit = () => { setEditCell(null); setTimeout(() => focusGrid(), 0) }
  // 单元格编辑态按键：Enter/Tab 提交并移动（Shift 反向），Escape 取消还原旧值；
  // 自动换行单元格内 Alt+Enter 手动换行。所有已处理按键 stopPropagation，防止冒泡到网格/全局快捷键。
  const onEditKeyDown = (e: React.KeyboardEvent, isArea: boolean) => {
    const key = e.key
    if (key === 'Enter') {
      if (isArea && e.altKey) { e.stopPropagation(); return } // textarea 内 Alt+Enter 手动换行（默认行为）
      e.preventDefault(); e.stopPropagation()
      commitEdit({ dr: e.shiftKey ? -1 : 1, dc: 0 })
      return
    }
    if (key === 'Tab') { e.preventDefault(); e.stopPropagation(); commitEdit({ dr: 0, dc: e.shiftKey ? -1 : 1 }); return }
    if (key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); return }
    // 方向键在编辑态内移动光标（Excel F2 编辑模式），不拦截
  }
  // 公式引用选择模式：编辑中的内容以 = 开头（单元格内或公式栏）时，点击单元格插入其引用
  const refModeActive = !!(
    (editCell && editCell.buf.trim().startsWith('=')) ||
    (formulaBarFocused && (getCell(active.r, active.c).formula || getCell(active.r, active.c).value || '').trim().startsWith('='))
  )
  // 在编辑焦点（单元格输入框或公式栏）的光标处插入单元格引用；拖拽时把上一次引用扩展为矩形区域
  const insertCellRef = (r: number, c: number, extend: boolean) => {
    const st = refDragRef.current
    let pos: number, oldLen: number, text: string
    if (extend && st) {
      pos = st.pos; oldLen = st.len
      text = selToRef({ r1: st.r, c1: st.c, r2: r, c2: c, mode: 'cell' })
    } else {
      text = colName(c) + (r + 1)
      // 光标位置取自当前编辑载体（单元格输入框或公式栏）
      pos = editViaRef.current === 'bar' && fbInputRef.current
        ? (fbInputRef.current.selectionStart ?? 0)
        : editCell ? ((editInputRef.current as HTMLInputElement | null)?.selectionStart ?? editCell.buf.length)
        : (fbInputRef.current?.selectionStart ?? 0)
      oldLen = 0
    }
    refDragRef.current = { r: extend && st ? st.r : r, c: extend && st ? st.c : c, pos, len: text.length }
    const caretTo = pos + text.length
    if (editCell) {
      const buf = editCell.buf.slice(0, pos) + text + editCell.buf.slice(pos + oldLen)
      setEditCell({ ...editCell, buf })
      setTimeout(() => { const el = (editViaRef.current === 'bar' ? fbInputRef.current : (editInputRef.current as HTMLInputElement | null)); if (el) { try { (el as HTMLInputElement).setSelectionRange(caretTo, caretTo) } catch { /* ignore */ } } }, 0)
    } else if (active) {
      const ac = getCell(active.r, active.c)
      const cur = ac.formula || ac.value || ''
      const v = cur.slice(0, pos) + text + cur.slice(pos + oldLen)
      setCellFmt(active.r, active.c, { formula: v.startsWith('=') ? v : '=' + v, value: '' })
      setTimeout(() => { const el = fbInputRef.current; if (el) { try { el.setSelectionRange(caretTo, caretTo) } catch { /* ignore */ } } }, 0)
    }
  }
  // Ctrl+方向键：跳到数据区边缘（相邻有数据→连续数据末端；无→下一个非空或表边界）
  const edgeOf = (r: number, c: number, dr: number, dc: number) => {
    const occupied = (rr: number, cc: number) => { const v = getCell(rr, cc); return !!(v.value || v.formula) }
    let nr = r, nc = c
    const inb = () => nr >= 0 && nr < rows && nc >= 0 && nc < cols
    if (inb() && occupied(nr + dr, nc + dc)) {
      nr += dr; nc += dc
      while (inb() && occupied(nr + dr, nc + dc)) { nr += dr; nc += dc }
      return { r: nr, c: nc }
    }
    nr += dr; nc += dc
    while (inb() && !occupied(nr, nc)) { nr += dr; nc += dc }
    if (!inb()) return { r: Math.max(0, Math.min(rows - 1, nr)), c: Math.max(0, Math.min(cols - 1, nc)) }
    return { r: nr, c: nc }
  }
  const usedBounds = () => {
    let maxR = 0, maxC = 0
    for (const key in data) {
      const cell = data[key]
      if (!cell.value && !cell.formula) continue
      const [rr, cc] = key.split('-').map(Number)
      if (rr > maxR) maxR = rr
      if (cc > maxC) maxC = cc
    }
    return { r: maxR, c: maxC }
  }
  // Shift+方向键 / Shift+点击：从锚点扩展选区（锚点不随扩展移动，Excel 行为）
  const extendTo = (r: number, c: number) => {
    const a = navAnchorRef.current
    setActive({ r, c })
    commitSelection({ r1: a.r, c1: a.c, r2: r, c2: c, mode: 'cell' })
  }
  // Ctrl+D / Ctrl+R：向下/向右填充（复制选区首行/首列的完整单元格对象，含样式与公式）
  const fillDown = () => {
    pushHistory()
    setData(d => {
      const nd = { ...d }
      const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
      const c1 = Math.min(selection.c1, selection.c2), c2 = Math.max(selection.c1, selection.c2)
      for (let c = c1; c <= c2; c++) {
        const src = d[`${r1}-${c}`]
        if (!src) continue
        for (let r = r1 + 1; r <= r2; r++) nd[`${r}-${c}`] = { ...src }
      }
      return nd
    })
  }
  const fillRight = () => {
    pushHistory()
    setData(d => {
      const nd = { ...d }
      const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
      const c1 = Math.min(selection.c1, selection.c2), c2 = Math.max(selection.c1, selection.c2)
      for (let r = r1; r <= r2; r++) {
        const src = d[`${r}-${c1}`]
        if (!src) continue
        for (let c = c1 + 1; c <= c2; c++) nd[`${r}-${c}`] = { ...src }
      }
      return nd
    })
  }
  // Ctrl+PageUp/PageDown：切换工作表
  const switchSheetById = (id: number) => {
    if (id === activeId || !sheets.some(s => s.id === id)) return
    setSheetData(sd => ({ ...sd, [activeId]: data }))
    setData(sheetData[id] || {})
    setFreezeAt(parseFreeze(sheetFreeze[id]))
    setSheets(s => s.map(x => ({ ...x, active: x.id === id })))
    setExtraAreas([])
    setSelPics([]); setFocusPic(null); setCropPic(null)
  }
  // === 网格键盘处理（容器持有焦点时；对齐 MS Excel 快捷键）===
  const onGridKeyDown = (e: React.KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey
    const tgt = e.target as HTMLElement
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT')) return
    const key = e.key
    // === 编辑态竞态保护 ===
    // startEdit 通过 setTimeout 把焦点切到单元格输入框；在焦点切换生效前的窗口期里，
    // 按键会到达网格容器。Excel 行为：Enter/Tab 提交并移动，Escape 取消，可打印字符追加，方向键提交并移动。
    if (editCell) {
      if (key === 'Enter' || key === 'Tab') {
        e.preventDefault(); e.stopPropagation()
        commitEdit(key === 'Enter' ? { dr: e.shiftKey ? -1 : 1, dc: 0 } : { dr: 0, dc: e.shiftKey ? -1 : 1 })
        return
      }
      if (key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); return }
      const edDR = key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0
      const edDC = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0
      if (edDR || edDC) { e.preventDefault(); e.stopPropagation(); commitEdit({ dr: edDR, dc: edDC }); return }
      if (key.length === 1 && !e.altKey && !e.ctrlKey) { e.preventDefault(); e.stopPropagation(); setEditCell({ ...editCell, buf: editCell.buf + key }); return }
      return
    }
    const move = (dr: number, dc: number) => {
      const nr = Math.max(0, active.r + dr)
      const nc = Math.max(0, active.c + dc)
      // 下/右越界时自动扩表（无限表格体验），不再被钉在最后一行/列
      ensureGrid(nr + 1, nc + 1)
      selectCell(nr, nc)
    }
    const arrowDR = key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0
    const arrowDC = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0
    const isArrow = key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight'
    if (mod && isArrow) {
      e.preventDefault(); e.stopPropagation()
      if (e.shiftKey) { const p = edgeOf(active.r, active.c, arrowDR, arrowDC); extendTo(p.r, p.c) }
      else { const p = edgeOf(active.r, active.c, arrowDR, arrowDC); selectCell(p.r, p.c) }
      return
    }
    if (mod && key === 'a') { e.preventDefault(); e.stopPropagation(); navAnchorRef.current = { r: 0, c: 0 }; setActive({ r: 0, c: 0 }); commitSelection({ r1: 0, c1: 0, r2: rows - 1, c2: cols - 1, mode: 'cell' }); return }
    if (mod && key === 'd') { e.preventDefault(); e.stopPropagation(); fillDown(); return }
    if (mod && key === 'r') { e.preventDefault(); e.stopPropagation(); fillRight(); return }
    if (mod && key === ' ') { e.preventDefault(); e.stopPropagation(); selectCol(active.c); return }
    if (!mod && e.shiftKey && key === ' ') { e.preventDefault(); e.stopPropagation(); selectRow(active.r); return }
    if (mod && (key === 'PageDown' || key === 'PageUp')) {
      e.preventDefault(); e.stopPropagation()
      const sorted = [...sheets].sort((x, y) => x.id - y.id)
      const idx = Math.max(0, sorted.findIndex(s => s.id === activeId))
      const next = sorted[key === 'PageDown' ? Math.min(sorted.length - 1, idx + 1) : Math.max(0, idx - 1)]
      if (next) switchSheetById(next.id)
      return
    }
    if (mod && key === ';') {
      e.preventDefault(); e.stopPropagation()
      const now = new Date()
      pushHistory()
      setCellFmt(active.r, active.c, { formula: '', value: e.shiftKey ? now.toTimeString().slice(0, 5) : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}` })
      return
    }
    // Alt+= 自动求和（Excel 快捷键）
    if (e.altKey && key === '=') { e.preventDefault(); e.stopPropagation(); insertAutoSum(); return }
    // Home / End（含 Ctrl 组合跳 A1 / 数据区末尾）——必须在 `if (mod) return` 之前处理
    if (key === 'Home') { e.preventDefault(); e.stopPropagation(); if (mod || e.ctrlKey) selectCell(0, 0); else selectCell(active.r, 0); return }
    if (key === 'End') {
      e.preventDefault(); e.stopPropagation()
      if (mod || e.ctrlKey) { const ub = usedBounds(); selectCell(ub.r, ub.c) }
      else { let nc = active.c; for (let c = cols - 1; c > active.c; c--) { const cell = getCell(active.r, c); if (cell.value || cell.formula) { nc = c; break } } selectCell(active.r, nc) }
      return
    }
    if (mod) return // 其余 Ctrl 组合（C/V/X/Z/Y/F/B/I/U/L…）交给 window 全局处理器
    if (e.shiftKey && isArrow) {
      e.preventDefault(); e.stopPropagation()
      // Shift+方向键扩展选区越过下/右边界时同样自动扩表
      const nr = Math.max(0, active.r + arrowDR), nc = Math.max(0, active.c + arrowDC)
      ensureGrid(nr + 1, nc + 1)
      extendTo(nr, nc)
      return
    }
    if (isArrow) { e.preventDefault(); e.stopPropagation(); move(arrowDR, arrowDC); return }
    if (key === 'Tab') { e.preventDefault(); e.stopPropagation(); move(0, e.shiftKey ? -1 : 1); return }
    if (key === 'Enter') { e.preventDefault(); e.stopPropagation(); move(e.shiftKey ? -1 : 1, 0); return }
    if (key === 'PageDown' || key === 'PageUp') { e.preventDefault(); e.stopPropagation(); const d = key === 'PageDown' ? 20 : -20; if (e.shiftKey) { const nr = Math.max(0, active.r + d); ensureGrid(nr + 1, cols); extendTo(nr, active.c) } else move(d, 0); return }
    if (key === 'F2') { e.preventDefault(); e.stopPropagation(); startEdit(active.r, active.c); return }
    if (key === 'Escape') {
      // Excel 行为：Esc 先收拢多格/多区域选区为活动格单格选区；其余（关查找条/面板）交给 window Esc 处理器
      const multi = selection.mode !== 'cell' || selection.r1 !== selection.r2 || selection.c1 !== selection.c2 || extraAreas.length > 0
      if (multi && !findBar) { e.preventDefault(); e.stopPropagation(); selectCell(active.r, active.c); return }
      return
    }
    if (key.length === 1 && !e.altKey && !e.ctrlKey) {
      e.preventDefault(); e.stopPropagation()
      const ec = editCellRef.current
      if (ec && ec.r === active.r && ec.c === active.c) {
        setEditCell(prev => prev ? { ...prev, buf: prev.buf + key } : prev)
      } else {
        startEdit(active.r, active.c, key)
      }
      return
    }
  }
  const selectRange = (r1: number, c1: number, r2: number, c2: number) =>
    commitSelection({ r1, c1, r2, c2, mode: 'cell' })
  // 选中整行（支持区间：拖拽/Shift 扩展时 r1≠r2）；additive=true 时 Ctrl 多选
  const selectRowSpan = (r1: number, r2: number, additive = false) => {
    setActive({ r: additive ? active.r : r1, c: active.c })
    commitSelection({ r1, r2, c1: 0, c2: cols - 1, mode: 'row' }, additive)
  }
  const selectRow = (r: number) => selectRowSpan(r, r)
  const selectColSpan = (c1: number, c2: number, additive = false) => {
    setActive({ r: active.r, c: additive ? active.c : c1 })
    commitSelection({ r1: 0, r2: rows - 1, c1, c2, mode: 'col' }, additive)
  }
  const selectCol = (c: number) => selectColSpan(c, c)

  // === 撤销 / 重做 ===
  // 在用户编辑动作前调用：记录当前数据快照
  // round60：图片撤销栈与单元格撤销栈并行推进（pushHistory 同时压两边；图片对象
  // 不可变，浅拷贝数组即可，不深拷贝 base64）
  const picPastRef = useRef<{ pics: Record<number, SheetPicture[]>; charts: Record<number, ChartSpec[]>; controls?: Record<number, SheetControl[]> }[]>([])
  const picFutureRef = useRef<{ pics: Record<number, SheetPicture[]>; charts: Record<number, ChartSpec[]>; controls?: Record<number, SheetControl[]> }[]>([])
  // 状态镜像（ref）：快照从 ref 读，避免任何 stale closure 拿到旧状态
  const sheetImagesRef = useRef(sheetImages); sheetImagesRef.current = sheetImages
  const sheetChartsRef = useRef(sheetCharts); sheetChartsRef.current = sheetCharts
  const sheetControlsRef = useRef(sheetControls); sheetControlsRef.current = sheetControls
  const dataRef = useRef(data); dataRef.current = data
  const picSnapshot = () => ({
    pics: Object.fromEntries(Object.entries(sheetImagesRef.current).map(([k, v]) => [Number(k), [...v]])) as Record<number, SheetPicture[]>,
    charts: Object.fromEntries(Object.entries(sheetChartsRef.current).map(([k, v]) => [Number(k), [...v]])) as Record<number, ChartSpec[]>,
    controls: Object.fromEntries(Object.entries(sheetControlsRef.current).map(([k, v]) => [Number(k), v.map(c => ({ ...c, from: { ...c.from } }))])) as Record<number, SheetControl[]>,
  })
  const pushHistory = () => {
    const np = [...pastRef.current, JSON.parse(JSON.stringify(dataRef.current))]
    if (np.length > HISTORY_LIMIT) np.shift()
    pastRef.current = np
    futureRef.current = []
    setPast(np)
    picPastRef.current = [...picPastRef.current, picSnapshot()].slice(-HISTORY_LIMIT)
    picFutureRef.current = []
    setFuture([])
  }
  const undo = () => {
    const p = pastRef.current
    if (p.length === 0) return
    const prev = p[p.length - 1]
    const f = futureRef.current
    futureRef.current = [...f, JSON.parse(JSON.stringify(dataRef.current))]
    pastRef.current = p.slice(0, -1)
    setFuture(futureRef.current)
    setPast(pastRef.current)
    setData(prev)
    if (picPastRef.current.length) {
      picFutureRef.current = [...picFutureRef.current, picSnapshot()]
      const snap = picPastRef.current.pop()!
      setSheetImages(snap.pics)
      setSheetCharts(snap.charts)
      if (snap.controls) setSheetControls(snap.controls)
    }
  }
  const redo = () => {
    const f = futureRef.current
    if (f.length === 0) return
    const next = f[f.length - 1]
    futureRef.current = f.slice(0, -1)
    pastRef.current = [...pastRef.current, JSON.parse(JSON.stringify(dataRef.current))]
    setFuture(futureRef.current)
    setPast(pastRef.current)
    setData(next)
    if (picFutureRef.current.length) {
      picPastRef.current = [...picPastRef.current, picSnapshot()]
      const snap = picFutureRef.current.pop()!
      setSheetImages(snap.pics)
      setSheetCharts(snap.charts)
      if (snap.controls) setSheetControls(snap.controls)
    }
  }
  // 清除选区内容（保留格式）：Delete / Backspace 快捷键；作用于全部选中区域
  const clearCellsContent = () => {
    // Excel 模型：正在编辑单元格时清除，先提交当前编辑缓冲，否则输入框里的 buf
    // 会一直遮盖写入的空值，且后续 Enter/点击另一格会把旧 buf 写回。
    if (editCellRef.current) { commitEdit() }
    pushHistory()
    setData(d => {
      const nd = { ...d }
      forEachSelCell((r, c) => {
        const k = `${r}-${c}`
        nd[k] = { ...(nd[k] || { value: '' }), value: '', formula: '' }
      })
      return nd
    })
  }
  // 清除选区格式（保留 value/formula/valid/合并信息）；作用于全部选中区域
  const clearSelectionFormat = () => {
    pushHistory()
    setData(d => {
      const nd = { ...d }
      forEachSelCell((r, c) => {
        const k = `${r}-${c}`
        const cell = nd[k]
        if (!cell) return
        nd[k] = {
          ...cell,
          bold: undefined, italic: undefined, under: undefined, strike: undefined,
          color: undefined, bg: undefined, border: undefined, borderColor: undefined,
          align: undefined, fmt: undefined, fontSize: undefined, fontFamily: undefined,
          valign: undefined, wrap: undefined,
        }
      })
      return nd
    })
  }
  // 手动重算全部公式（「刷新」按钮）：与自动重算同一套错误值保护
  const recalcAll = () => {
    setData(d => {
      const nd = { ...d }
      let changed = false
      for (const key of Object.keys(nd)) {
        const cell = nd[key]
        if (!cell.formula) continue
        const res = evalFormula(cell.formula, d)
        // 统一字符串化（同自动重算）：避免数组/对象引用比较导致无限重算
        const sres = res === '' ? '' : String(res)
        if (sres.startsWith('#') && cell.value !== '') continue
        if (sres !== cell.value) { nd[key] = { ...cell, value: sres }; changed = true }
      }
      return changed ? nd : d
    })
  }
  // 推断函数/自动求和的目标引用：多格选区直接用选区；单格时取活动列上方连续数字区
  const inferFuncRange = (): string => {
    const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
    const c1 = Math.min(selection.c1, selection.c2), c2 = Math.max(selection.c1, selection.c2)
    if (r1 !== r2 || c1 !== c2) {
      if (c1 === c2) return `${colName(c1)}${r1 + 1}:${colName(c1)}${r2 + 1}`
      if (r1 === r2) return `${colName(c1)}${r1 + 1}:${colName(c2)}${r1 + 1}`
      return selToRef(selection)
    }
    // 单格：活动列上方连续数字区域（不含活动格自身）
    let top = active.r
    while (top - 1 >= 0) {
      const v = (getCell(top - 1, active.c).value ?? '').trim()
      if (v === '' || isNaN(Number(v))) break
      top--
    }
    if (top >= active.r) return `${colName(active.c)}${active.r + 1}`
    return `${colName(active.c)}${top + 1}:${colName(active.c)}${active.r}`
  }
  // 自动求和 Σ：在活动单元格写入真公式 =SUM(...)（不写静态值）
  const insertAutoSum = () => {
    const ref = inferFuncRange()
    if (!ref) return
    setCellFmt(active.r, active.c, { formula: `=SUM(${ref})`, value: '' })
  }
  // ƒx 函数面板：写对应公式（=AVERAGE(...) 等）而非静态值
  const applySheetFunc = (fn: string) => {
    const ref = inferFuncRange()
    if (!ref) return
    setCellFmt(active.r, active.c, { formula: `=${fn}(${ref})`, value: '' })
    setShowFuncPanel(false)
  }
  // 全部替换：仅替换字面值单元格（公式单元格不直接改文本），一次历史记录可整体撤销
  const replaceAllMatches = () => {
    if (!findBar || !findBar.find) return
    pushHistory()
    const q = findBar.find, rep = findBar.replace
    setData(d => {
      const nd = { ...d }
      for (const key in nd) {
        const cell = nd[key]
        if (cell.formula) continue
        const v = cell.value ?? ''
        if (v.includes(q)) nd[key] = { ...cell, value: v.split(q).join(rep) }
      }
      return nd
    })
  }
  // ================= round60：浮动图片（完整交互套件） =================
  const curPics = curImages
  // 工作表几何（不含行/列标头偏移）：图片层用工作表坐标，锚点换算集中在这里
  const picGeom: PicGeometry = {
    colLeft: (c: number) => { let x = 0; for (let i = 0; i < c; i++) x += curColWidths[i] || 80; return x },
    rowTop: (r: number) => { let y = 0; for (let i = 0; i < r; i++) y += curRowHeights[i] || 28; return y },
    colW: (c: number) => curColWidths[c] || 80,
    rowH: (r: number) => curRowHeights[r] || 28,
  }
  const updatePics = (fn: (list: SheetPicture[]) => SheetPicture[]) => {
    setSheetImages(m => {
      const cur = m[activeId] || []
      const out = fn(cur)
      if (out === cur) return m
      return { ...m, [activeId]: out }
    })
  }
  // 选中图片：自动切到「图片格式」上下文选项卡（对齐 Excel），清空时回到「开始」
  const selectPics = (ids: string[], focusId?: string) => {
    setSelPics(ids)
    setFocusPic(focusId ?? ids[ids.length - 1] ?? null)
    if (!ids.length) setCropPic(null)
    if (ids.length) setSelCtl(null)
    // 语境选项卡：图表 →「图表设计」，图片 →「图片格式」（对齐 Excel）
    const focusChart = (focusId ?? ids[ids.length - 1] ?? '').startsWith('c')
    const wantTab: RibbonTab | null = ids.length ? (focusChart ? 'chart' : 'picture') : null
    if (wantTab) { if (ribbonTab !== wantTab) setRibbonTab(wantTab) }
    else if (ribbonTab === 'picture' || ribbonTab === 'chart') setRibbonTab('home')
  }
  const picBeginEdit = () => pushHistory()
  // 补丁式更新选中图片（touch 决定丢弃哪些原始 XML 透传片段；history 用于离散操作）
  const patchSelPics = (patch: Partial<SheetPicture>, touch: 'ln' | 'fx' | 'color' | 'geom' | 'meta' | 'crop' | 'style', history = false) => {
    if (history) pushHistory()
    updatePics(list => list.map(p => selPics.includes(p.id) ? touchPic({ ...p, ...patch }, touch) : p))
  }
  const nextPicName = () => {
    const list = sheetImages[activeId] || []
    const names = new Set(list.map(p => p.name))
    let i = list.length + 1, name = `图片 ${i}`
    while (names.has(name)) { i++; name = `图片 ${i}` }
    return name
  }
  /** 删除浮层对象（图片或图表，id 前缀区分：p=图片 c=图表） */
  const removeObjects = (ids: string[] = selPics) => {
    if (!ids.length) return
    pushHistory()
    updatePics(list => list.filter(p => !ids.includes(p.id)))
    updateCharts(list => list.filter(c => !ids.includes(c.id)))
    selectPics([])
  }
  const removePics = removeObjects

  // ================= round69：工作表窗体控件（按钮/复选框/选项按钮/组合框/列表框/微调项/标签）=================
  const curControls = sheetControls[activeId] || []
  const updateControls = (fn: (list: SheetControl[]) => SheetControl[]) => {
    const curAll = sheetControlsRef.current
    const cur = curAll[activeId] || []
    const out = fn(cur)
    if (out === cur) return
    const nextAll = { ...curAll, [activeId]: out }
    sheetControlsRef.current = nextAll
    setSheetControls(m => ({ ...m, [activeId]: out }))
  }
  const geomForSheet = (sheetId: number): PicGeometry => {
    const cw = colWidthsRef.current[sheetId] || {}
    const rh = rowHeightsRef.current[sheetId] || {}
    return {
      colLeft: (c: number) => { let x = 0; for (let i = 0; i < c; i++) x += cw[i] || 80; return x },
      rowTop: (r: number) => { let y = 0; for (let i = 0; i < r; i++) y += rh[i] || 28; return y },
      colW: (c: number) => cw[c] || 80,
      rowH: (r: number) => rh[r] || 28,
    }
  }
  const findSheetByName = (name?: string) => {
    if (!name) return macroSheetsRef.current.find(s => s.id === activeId) || macroSheetsRef.current.find(s => s.active)
    return macroSheetsRef.current.find(s => s.name.toLowerCase() === String(name).toLowerCase())
  }
  const readSheetCell = (sh: { id: number } | undefined, r: number, c: number): string => {
    if (!sh) return ''
    const key = `${r}-${c}`
    if (sh.id === activeId) return macroDataRef.current[key]?.value ?? ''
    return macroSheetDataRef.current[sh.id]?.[key]?.value ?? ''
  }
  const controlLinkedRaw = (ctl: SheetControl, sheetId?: number): string | null => {
    const act = sheetId !== undefined ? macroSheetsRef.current.find(s => s.id === sheetId) : findSheetByName()
    const ref = parseRefCell(ctl.linkedCell || '', act?.name)
    if (!ref) return null
    const sh = ref.sheet ? findSheetByName(ref.sheet) : act
    if (!sh) return null
    return readSheetCell(sh, ref.r, ref.c)
  }
  const controlItemsFor = (ctl: SheetControl, sheetId?: number): string[] => {
    const act = sheetId !== undefined ? macroSheetsRef.current.find(s => s.id === sheetId) : findSheetByName()
    if (ctl.listFillRange && ctl.listFillRange.trim()) {
      const rg = parseRefRange(ctl.listFillRange.trim(), act?.name)
      if (rg) {
        const sh = rg.sheet ? findSheetByName(rg.sheet) : act
        if (sh) {
          const out: string[] = []
          for (let r = rg.r1; r <= rg.r2 && out.length < 500; r++) {
            for (let c = rg.c1; c <= rg.c2 && out.length < 500; c++) {
              const v = String(readSheetCell(sh, r, c)).trim()
              if (v !== '') out.push(v)
            }
          }
          if (out.length) return out
        }
      }
    }
    return ctl.listItems || []
  }
  const optionGroupOf = (ctl: SheetControl, all: SheetControl[]): SheetControl[] => {
    const g = (ctl.groupName || '').trim().toLowerCase()
    return all.filter(x => x.type === 'optionbutton' && (x.groupName || '').trim().toLowerCase() === g)
  }
  const controlStateFor = (ctl: SheetControl, all: SheetControl[], sheetId?: number): ControlView => {
    const items = controlItemsFor(ctl, sheetId)
    const linked = controlLinkedRaw(ctl, sheetId)
    const hasLinked = linked !== null && linked !== ''
    if (ctl.type === 'checkbox' || ctl.type === 'togglebutton') {
      const checked = hasLinked ? cellValueTruthy(linked!) : !!ctl.value
      return { checked, selected: false, listIndex: -1, num: 0, text: '' }
    }
    if (ctl.type === 'optionbutton') {
      let selected = !!ctl.value
      if (hasLinked) {
        const lv = linked!.trim()
        if (/^-?\d+(\.\d+)?$/.test(lv)) {
          const group = optionGroupOf(ctl, all)
          const idx = group.findIndex(x => x.id === ctl.id) + 1
          selected = idx > 0 && Number(lv) === idx
        } else {
          selected = cellValueTruthy(lv)
        }
      }
      return { checked: selected, selected, listIndex: -1, num: 0, text: '' }
    }
    if (ctl.type === 'combobox' || ctl.type === 'listbox') {
      let idx = -1
      if (hasLinked) idx = items.findIndex(it => it === linked)
      if (idx < 0 && typeof ctl.value === 'number' && ctl.value >= 0 && ctl.value < items.length) idx = ctl.value
      const text = idx >= 0 ? items[idx] : (hasLinked ? linked! : '')
      return { checked: false, selected: false, listIndex: idx, num: 0, text }
    }
    if (ctl.type === 'spinbutton') {
      let num = typeof ctl.value === 'number' ? ctl.value : 0
      if (hasLinked && linked !== null && linked.trim() !== '' && !isNaN(Number(linked))) num = Number(linked)
      const min = typeof ctl.min === 'number' ? ctl.min : 0
      const max = typeof ctl.max === 'number' ? ctl.max : 100
      if (num < min) num = min
      if (num > max) num = max
      return { checked: false, selected: false, listIndex: -1, num, text: '' }
    }
    return { checked: false, selected: false, listIndex: -1, num: 0, text: '' }
  }
  const writeCellNoHistory = (sheetName: string, r: number, c: number, patch: Partial<Cell>) => {
    const sh = macroSheetsRef.current.find(x => x.name.toLowerCase() === String(sheetName).toLowerCase())
    if (!sh) return
    const key = `${r}-${c}`
    if (sh.id === activeId) {
      const next = { ...macroDataRef.current, [key]: { ...(macroDataRef.current[key] || { value: '' }), ...patch } }
      macroDataRef.current = next
      setData(next)
    } else {
      const cur = macroSheetDataRef.current[sh.id] || {}
      const next = { ...cur, [key]: { ...(cur[key] || { value: '' }), ...patch } }
      macroSheetDataRef.current = { ...macroSheetDataRef.current, [sh.id]: next }
      setSheetData(sd => ({ ...sd, [sh.id]: next }))
    }
  }
  const writeControlLinked = (ctl: SheetControl, value: string, sheetId?: number) => {
    const act = sheetId !== undefined ? macroSheetsRef.current.find(s => s.id === sheetId) : findSheetByName()
    const ref = parseRefCell(ctl.linkedCell || '', act?.name)
    if (!ref) return
    const sh = ref.sheet ? findSheetByName(ref.sheet) : act
    if (!sh) return
    writeCellNoHistory(sh.name, ref.r, ref.c, { formula: '', value })
  }
  const patchControls = (patchById: Record<string, Partial<SheetControl>>) => {
    updateControls(list => list.map(x => patchById[x.id] ? { ...x, ...patchById[x.id] } : x))
  }
  const runControlMacro = async (ctl: SheetControl) => {
    const cleanName = String(ctl.name || '').replace(/\s+/g, '')
    const candidates: string[] = []
    if (ctl.onAction) {
      let a = String(ctl.onAction).trim().replace(/^'|'$/g, '')
      const bang = a.lastIndexOf('!')
      if (bang >= 0) a = a.slice(bang + 1).replace(/^'|'$/g, '')
      if (a) candidates.push(a)
    }
    candidates.push(`${ctl.name}_Click`, `${cleanName}_Click`)
    for (const cand of candidates) {
      if (!cand) continue
      for (const m of (wbMacros || [])) {
        if ((m.lang || 'js') !== 'vba') continue
        const code = String(m.code || '')
        const esc = cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const rx = new RegExp(`(^|\\n)\\s*(?:Public\\s+|Private\\s+)?(?:Sub|Function)\\s+${esc}\\b`, 'i')
        if (rx.test(code)) {
          const res = await runMacro('spreadsheet', code, { lang: 'vba', entry: cand })
          if (!res.ok && res.logs.length) onToast?.(res.logs.join('\n'))
          return
        }
      }
    }
    if (ctl.onAction) onToast?.(`找不到宏：${ctl.onAction}`)
  }
  const handleControlAction = (ctl: SheetControl, req: ControlActionReq) => {
    if (req.kind === 'button') { void runControlMacro(ctl); return }
    const list = sheetControlsRef.current[activeId] || []
    const st = controlStateFor(ctl, list)
    pushHistory()
    if (req.kind === 'toggle') {
      const nextChecked = !st.checked
      patchControls({ [ctl.id]: { value: nextChecked } })
      writeControlLinked(ctl, nextChecked ? 'TRUE' : 'FALSE')
      void runControlMacro(ctl)
      return
    }
    if (req.kind === 'option') {
      const group = optionGroupOf(ctl, list)
      const updates: Record<string, Partial<SheetControl>> = {}
      for (const g of group) updates[g.id] = { value: g.id === ctl.id }
      patchControls(updates)
      if (ctl.linkedCell) {
        const idx = group.findIndex(x => x.id === ctl.id) + 1
        writeControlLinked(ctl, String(idx))
      }
      void runControlMacro(ctl)
      return
    }
    if (req.kind === 'list' && typeof req.index === 'number') {
      const items = controlItemsFor(ctl)
      const idx = req.index
      if (idx < 0 || idx >= items.length) return
      patchControls({ [ctl.id]: { value: idx } })
      writeControlLinked(ctl, items[idx])
      void runControlMacro(ctl)
      return
    }
    if (req.kind === 'spin') {
      const step = Math.max(1, typeof ctl.step === 'number' ? ctl.step : 1)
      const min = typeof ctl.min === 'number' ? ctl.min : 0
      const max = typeof ctl.max === 'number' ? ctl.max : 100
      let num = st.num + (req.dir || 0) * step
      if (num < min) num = min
      if (num > max) num = max
      patchControls({ [ctl.id]: { value: num } })
      writeControlLinked(ctl, String(num))
      void runControlMacro(ctl)
      return
    }
  }
  const addControl = (type: ControlType) => {
    const list = sheetControlsRef.current[activeId] || []
    const ctl = makeControl(type, list, picGeom, active.c, active.r)
    pushHistory()
    updateControls(l => [...l, ctl])
    setSelPics([])
    setSelCtl(ctl.id)
    ensureGrid(active.r + Math.ceil(ctl.h / 28) + 1, active.c + Math.ceil(ctl.w / 80) + 1, true)
    focusGrid()
  }
  const removeControl = (id: string) => {
    if (!id) return
    pushHistory()
    updateControls(l => l.filter(x => x.id !== id))
    setSelCtl(prev => (prev === id ? null : prev))
    setCtlDialog(prev => (prev === id ? null : prev))
  }
  const setControlRectById = (id: string, rect: { x: number; y: number; w: number; h: number }) => {
    updateControls(list => list.map(c => (c.id === id ? setControlRect(c, picGeom, rect) : c)))
  }
  const nudgeControl = (dx: number, dy: number) => {
    if (!selCtl) return
    pushHistory()
    updateControls(list => list.map(c => {
      if (c.id !== selCtl) return c
      const r = controlRect(c, picGeom)
      return setControlRect(c, picGeom, { ...r, x: r.x + dx, y: r.y + dy })
    }))
  }
  const patchControlProps = (id: string, patch: Partial<ControlJSON>) => {
    pushHistory()
    updateControls(list => list.map(c => {
      if (c.id !== id) return c
      const merged: any = { ...ctlToJSON(c), ...patch, id: c.id }
      if (patch.name !== undefined) merged.name = String(patch.name).trim() || c.name
      return ctlFromJSON(merged as ControlJSON)
    }))
  }
  const openControlMenu = (x: number, y: number, id: string) => {
    setMenu({ x, y, r: 0, c: 0, kind: 'control', picId: id })
  }
  const vbaControlDict = (sh: { id: number; name: string }, ctl: SheetControl, all: SheetControl[], g: PicGeometry) => {
    const r = controlRect(ctl, g)
    const st = controlStateFor(ctl, all, sh.id)
    const items = controlItemsFor(ctl, sh.id)
    return {
      name: ctl.name, type: ctl.type, caption: ctl.caption || '', onAction: ctl.onAction || '',
      linkedCell: ctl.linkedCell || '', listItems: items, listFillRange: ctl.listFillRange || '',
      groupName: ctl.groupName || '', min: ctl.min ?? 0, max: ctl.max ?? 100, step: ctl.step ?? 1,
      visible: ctl.visible !== false, x: r.x, y: r.y, w: r.w, h: r.h,
      checked: st.checked, selected: st.selected, listIndex: st.listIndex, value: st.num, text: st.text,
      itemCount: items.length, fontSize: ctl.fontSize || 12, bold: !!ctl.bold,
    }
  }
  const vbaGetControlsList = (sheetName: string) => {
    const sh = macroSheetsRef.current.find(x => x.name.toLowerCase() === String(sheetName).toLowerCase())
    if (!sh) return []
    const list = sheetControlsRef.current[sh.id] || []
    const g = geomForSheet(sh.id)
    return list.map(c => vbaControlDict(sh, c, list, g))
  }
  const addPicFromDataURL = (src: string, base64: string, ext: string, natW: number, natH: number, svgSrc?: string) => {
    const b64 = base64 || src.split(',')[1] || ''
    if (!b64) return
    const p = defaultPicture(src, b64, ext, Math.max(1, natW), Math.max(1, natH))
    p.name = nextPicName()
    if (svgSrc) { p.svgSrc = svgSrc; p.svgB64 = svgSrc.split(',')[1] || '' }
    // 显示尺寸 = 原始尺寸，最长边限 420px（大图自动缩小，对齐 Excel 插入体验）
    const s = Math.min(1, 420 / Math.max(p.natW, p.natH, 1))
    const w = Math.max(8, Math.round(p.natW * s)), h = Math.max(8, Math.round(p.natH * s))
    const x = picGeom.colLeft(active.c), y = picGeom.rowTop(active.r)
    const q = setPicRect(p, picGeom, { x, y, w, h })
    pushHistory()
    updatePics(list => [...list, q])
    selectPics([q.id], q.id)
    ensureGrid(active.r + Math.ceil(h / 28) + 2, active.c + Math.ceil(w / 80) + 2, true)
  }
  // 插入 SVG：保留矢量源（svgB64 → Excel svgBlip）+ 高分辨率 PNG 兜底
  const insertSvgSource = (svgText: string, recolor?: string) => {
    let text = svgText
    if (recolor) text = text.replace(/currentColor/gi, recolor)
    const b64 = utf8ToBase64(text)
    const url = `data:image/svg+xml;base64,${b64}`
    const img = new Image()
    img.onload = () => {
      const nw = Math.max(16, img.naturalWidth || 128), nh = Math.max(16, img.naturalHeight || 128)
      const scale = Math.min(4, 512 / Math.max(nw, nh))
      const cv = document.createElement('canvas')
      cv.width = Math.round(nw * scale); cv.height = Math.round(nh * scale)
      const ctx = cv.getContext('2d')
      if (ctx) ctx.drawImage(img, 0, 0, cv.width, cv.height)
      const png = cv.toDataURL('image/png')
      addPicFromDataURL(png, png.split(',')[1] || '', 'png', nw, nh, url)
    }
    img.onerror = () => addPicFromDataURL(url, b64, 'svg', 128, 128, url)
    img.src = url
  }
  const insertPicFile = (file: File) => {
    if (file.type === 'image/svg+xml' || /\.svg$/i.test(file.name)) {
      const r = new FileReader()
      r.onload = () => insertSvgSource(String(r.result))
      r.readAsText(file)
      return
    }
    const r = new FileReader()
    r.onload = () => {
      const src = String(r.result)
      const img = new Image()
      img.onload = () => {
        // 统一转 PNG：webp/bmp/avif 等浏览器能显示但 Excel 不认的格式
        try {
          const cv = document.createElement('canvas')
          cv.width = img.naturalWidth; cv.height = img.naturalHeight
          cv.getContext('2d')!.drawImage(img, 0, 0)
          addPicFromDataURL(cv.toDataURL('image/png'), '', 'png', img.naturalWidth, img.naturalHeight)
        } catch {
          addPicFromDataURL(src, '', 'png', img.naturalWidth, img.naturalHeight)
        }
      }
      img.onerror = () => {
        // EMF/WMF 等浏览器无法解码：按字节插入占位框，保存时原样写回 xlsx
        const rb = new FileReader()
        rb.onload = () => {
          const b64 = arrayBufferToBase64(rb.result as ArrayBuffer)
          const ext = (file.name.split('.').pop() || 'png').toLowerCase()
          addPicFromDataURL('', b64, ext, 120, 90)
        }
        rb.readAsArrayBuffer(file)
      }
      img.src = src
    }
    r.readAsDataURL(file)
  }
  // 文件选择（挂到 DOM 再 click —— round59 教训：游离 input 在 WebView2 不弹选择框）
  const pickPicFile = (onFile: (f: File) => void, multiple = false) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*,.svg,.emf,.wmf'
    input.multiple = multiple
    input.style.display = 'none'
    input.onchange = () => {
      input.remove()
      const files = Array.from(input.files || [])
      files.forEach(onFile)
    }
    document.body.appendChild(input)
    input.click()
    setTimeout(() => input.isConnected && input.remove(), 60_000)
  }
  // 系统剪贴板图像粘贴（Ctrl+V 且内部图片剪贴板为空时）
  const pasteSystemImage = async (): Promise<boolean> => {
    try {
      const nav = navigator as Navigator & { clipboard?: Clipboard & { read?: () => Promise<ClipboardItem[]> } }
      const items = await nav.clipboard?.read?.()
      for (const it of items || []) {
        const type = it.types.find(t => t.startsWith('image/'))
        if (!type) continue
        const blob = await it.getType(type)
        const src = await blobToDataURL(blob)
        const img = new Image()
        await new Promise<void>(res => { img.onload = () => res(); img.onerror = () => res(); img.src = src })
        if (!img.naturalWidth) return false
        const cv = document.createElement('canvas')
        cv.width = img.naturalWidth; cv.height = img.naturalHeight
        cv.getContext('2d')?.drawImage(img, 0, 0)
        addPicFromDataURL(cv.toDataURL('image/png'), '', 'png', img.naturalWidth, img.naturalHeight)
        return true
      }
    } catch { /* 无权限/无图像 */ }
    return false
  }
  const copyPics = (cut: boolean) => {
    const sel = [...curPics.filter(p => selPics.includes(p.id)), ...curCharts.filter(c => selPics.includes(c.id))]
    if (!sel.length) return
    // 相对位移（跨表粘贴时按活动单元格重定位）
    let minX = Infinity, minY = Infinity
    const rects = sel.map(o => (o as SheetPicture).id ? picRect(o as SheetPicture, picGeom) : chartRect(o as ChartSpec, picGeom))
    rects.forEach(r => { minX = Math.min(minX, r.x); minY = Math.min(minY, r.y) })
    picClipRef.current = {
      pics: curPics.filter(p => selPics.includes(p.id)).map(p => ({ ...p })),
      charts: curCharts.filter(c => selPics.includes(c.id)).map(c => ({ ...c })),
      rel: rects.map(r => ({ dx: r.x - minX, dy: r.y - minY, w: r.w, h: r.h })),
      baseX: minX, baseY: minY,
      isCut: cut, fromSheet: activeId,
    }
    // 同步 PNG 到系统剪贴板（能贴到其他应用；失败静默）——仅图片对象
    try {
      const p0 = sel.find(o => o.id.startsWith('p')) as SheetPicture | undefined
      const src = p0?.svgSrc || p0?.src || ''
      if (src.startsWith('data:image/')) {
        const img = new Image()
        img.onload = () => {
          try {
            const cv = document.createElement('canvas')
            cv.width = img.naturalWidth || 300; cv.height = img.naturalHeight || 200
            cv.getContext('2d')?.drawImage(img, 0, 0)
            cv.toBlob(b => {
              if (b) navigator.clipboard?.write?.([new ClipboardItem({ 'image/png': b })]).catch(() => {})
            }, 'image/png')
          } catch { /* ClipboardItem 不可用 */ }
        }
        img.src = src
      }
    } catch { /* 忽略 */ }
  }
  const pastePics = async () => {
    const clip = picClipRef.current
    if (!clip?.pics?.length && !clip?.charts?.length) { await pasteSystemImage(); return }
    pushHistory()
    const sameSheet = clip.fromSheet === activeId
    const baseX = sameSheet ? clip.baseX + 24 : picGeom.colLeft(active.c)
    const baseY = sameSheet ? clip.baseY + 24 : picGeom.rowTop(active.r)
    if (clip.isCut && sameSheet) {
      // 剪切后粘回同一表 = 移动原对象（保留对象身份与名称）
      updatePics(list => list.map(p => {
        const i = clip.pics.findIndex(q => q.id === p.id)
        if (i < 0) return p
        return setPicRect(touchPic(p, 'pos'), picGeom, { x: baseX + clip.rel[i].dx, y: baseY + clip.rel[i].dy, w: clip.rel[i].w, h: clip.rel[i].h })
      }))
      updateCharts(list => list.map(c => {
        const i = clip.charts.findIndex(q => q.id === c.id)
        if (i < 0) return c
        return setChartRect(c, picGeom, { x: baseX + clip.rel[i].dx, y: baseY + clip.rel[i].dy, w: clip.rel[i].w, h: clip.rel[i].h })
      }))
      picClipRef.current = null
      return
    }
    const picCopies = clip.pics.map((p, i) =>
      setPicRect({ ...p, id: newPicId(), raw: '', name: nextPicName() }, picGeom, { x: baseX + clip.rel[i].dx, y: baseY + clip.rel[i].dy, w: clip.rel[i].w, h: clip.rel[i].h }))
    const chartCopies = clip.charts.map((c, i) =>
      setChartRect({ ...c, id: newChartId(), name: nextChartName() }, picGeom, { x: baseX + clip.rel[clip.pics.length + i].dx, y: baseY + clip.rel[clip.pics.length + i].dy, w: clip.rel[clip.pics.length + i].w, h: clip.rel[clip.pics.length + i].h }))
    if (clip.isCut) {
      // 跨表剪切：原表删除
      setSheetImages(m => ({ ...m, [clip.fromSheet]: (m[clip.fromSheet] || []).filter(p => !clip.pics.some(q => q.id === p.id)) }))
      setSheetCharts(m => ({ ...m, [clip.fromSheet]: (m[clip.fromSheet] || []).filter(c => !clip.charts.some(q => q.id === c.id)) }))
      picClipRef.current = null
    }
    if (picCopies.length) updatePics(list => [...list, ...picCopies])
    if (chartCopies.length) updateCharts(list => [...list, ...chartCopies])
    selectPics([...picCopies.map(c => c.id), ...chartCopies.map(c => c.id)])
    const maxR = [...picCopies, ...chartCopies].reduce((a, c) => Math.max(a, c.to.row), 0)
    const maxC = [...picCopies, ...chartCopies].reduce((a, c) => Math.max(a, c.to.col), 0)
    ensureGrid(maxR + 2, maxC + 2, true)
  }
  const duplicatePics = () => {
    const selPics0 = curPics.filter(p => selPics.includes(p.id))
    const selCharts0 = curCharts.filter(c => selPics.includes(c.id))
    if (!selPics0.length && !selCharts0.length) return
    pushHistory()
    const picCopies = selPics0.map(p => {
      const r = picRect(p, picGeom)
      return setPicRect({ ...p, id: newPicId(), raw: '', name: nextPicName() }, picGeom, { x: r.x + 24, y: r.y + 24, w: r.w, h: r.h })
    })
    const chartCopies = selCharts0.map(c => {
      const r = chartRect(c, picGeom)
      return setChartRect({ ...c, id: newChartId(), name: nextChartName() }, picGeom, { x: r.x + 24, y: r.y + 24, w: r.w, h: r.h })
    })
    if (picCopies.length) updatePics(list => [...list, ...picCopies])
    if (chartCopies.length) updateCharts(list => [...list, ...chartCopies])
    selectPics([...picCopies.map(c => c.id), ...chartCopies.map(c => c.id)])
  }
  // 大小（锁定纵横比时联动）
  const picSetSize = (w: number | null, h: number | null) => {
    updatePics(list => list.map(p => {
      if (!selPics.includes(p.id)) return p
      const r = picRect(p, picGeom)
      let nw = w ?? r.w, nh = h ?? r.h
      if (p.lockAspect && r.w > 0 && r.h > 0) {
        if (w != null) nh = (w / r.w) * r.h
        else nw = (h! / r.h) * r.w
      }
      return setPicRect(touchPic(p, 'pos'), picGeom, { x: r.x, y: r.y, w: Math.max(4, nw), h: Math.max(4, nh) })
    }))
  }
  const picSetRot = (deg: number) => patchSelPics({ rot: ((deg % 360) + 360) % 360 }, 'meta')
  // 行列增删后平移/收缩图片锚点（moveSize/move/fixed 全部按像素映射后重锚）
  const shiftPicAnchors = (axis: 'row' | 'col', at: number, count: number) => {
    if (!count) return
    const line = axis === 'row' ? picGeom.rowTop : picGeom.colLeft
    const size = axis === 'row' ? picGeom.rowH : picGeom.colW
    let spanPx = 0
    for (let i = 0; i < Math.abs(count); i++) spanPx += size(at + i)
    const base = line(at)
    const map = (v: number) => {
      if (count > 0) return v >= base - 0.01 ? v + spanPx : v
      if (v >= base + spanPx - 0.01) return v - spanPx
      if (v >= base - 0.01) return base
      return v
    }
    const mapped = (r: { x: number; y: number; w: number; h: number }) => ({
      x1: axis === 'col' ? map(r.x) : r.x,
      x2: axis === 'col' ? map(r.x + r.w) : r.x + r.w,
      y1: axis === 'row' ? map(r.y) : r.y,
      y2: axis === 'row' ? map(r.y + r.h) : r.y + r.h,
    })
    updatePics(list => {
      const out: SheetPicture[] = []
      for (const p of list) {
        const m = mapped(picRect(p, picGeom))
        const w = m.x2 - m.x1, h = m.y2 - m.y1
        if (count < 0 && ((axis === 'row' && h < 1) || (axis === 'col' && w < 1))) continue // 完全落在删除区
        out.push(setPicRect(touchPic(p, 'pos'), picGeom, { x: m.x1, y: m.y1, w: Math.max(4, w), h: Math.max(4, h) }))
      }
      return out
    })
    updateCharts(list => {
      const out: ChartSpec[] = []
      for (const c of list) {
        const m = mapped(chartRect(c, picGeom))
        const w = m.x2 - m.x1, h = m.y2 - m.y1
        if (count < 0 && ((axis === 'row' && h < 1) || (axis === 'col' && w < 1))) continue
        out.push(setChartRect(c, picGeom, { x: m.x1, y: m.y1, w: Math.max(20, w), h: Math.max(20, h) }))
      }
      return out
    })
  }
  // 「图片格式」选项卡 / 窗格命令分发
  const picCommand = (cmd: PicCommand) => {
    const sel = curPics.filter(p => selPics.includes(p.id))
    const p0 = sel[0]
    if (cmd === 'pane:open') { setPicPaneOpen(v => !v); return }
    if (cmd === 'pane:props') { setPicPaneOpen(true); return }
    if (!p0) return
    if (cmd === 'replace') {
      pickPicFile(file => {
        const r = new FileReader()
        r.onload = () => {
          const src = String(r.result)
          const img = new Image()
          img.onload = () => {
            pushHistory()
            updatePics(list => list.map(p => selPics.includes(p.id)
              ? { ...p, src, base64: src.split(',')[1] || p.base64, ext: 'png', natW: img.naturalWidth, natH: img.naturalHeight, svgSrc: undefined, svgB64: '', raw: '', rawBlipFill: '', srcRel: '' }
              : p))
          }
          img.onerror = () => { /* 保持原样 */ }
          img.src = src
        }
        r.readAsDataURL(file)
      })
      return
    }
    if (cmd === 'resetPic') {
      pushHistory()
      updatePics(list => list.map(p => selPics.includes(p.id)
        ? { ...touchPic(touchPic(touchPic(p, 'color'), 'fx'), 'crop'), color: null, shadow: null, glow: null, softEdge: 0, reflection: 0, bevel: null, cam: '', camLat: 0, camLon: 0, camRev: 0, crop: { l: 0, t: 0, r: 0, b: 0 }, stylePreset: '' }
        : p))
      return
    }
    if (cmd === 'resetSize') {
      pushHistory()
      updatePics(list => list.map(p => {
        if (!selPics.includes(p.id)) return p
        const r = picRect(p, picGeom)
        const nat = naturalRectSize(p)
        return { ...setPicRect(touchPic(touchPic(p, 'crop'), 'pos'), picGeom, { x: r.x, y: r.y, w: nat.w, h: nat.h }), crop: { l: 0, t: 0, r: 0, b: 0 }, rot: 0 }
      }))
      return
    }
    if (cmd === 'crop:start') { setCropPic(p0.id); selectPics([p0.id], p0.id); return }
    if (cmd === 'crop:reset') { patchSelPics({ crop: { l: 0, t: 0, r: 0, b: 0 } }, 'crop', true); return }
    if (cmd === 'crop:fill') {
      pushHistory()
      updatePics(list => list.map(p => selPics.includes(p.id) ? { ...touchPic(cropFill(p), 'crop') } : p))
      return
    }
    if (cmd === 'crop:fit') {
      pushHistory()
      updatePics(list => list.map(p => {
        if (!selPics.includes(p.id)) return p
        const r = picRect(p, picGeom)
        const q = cropFit(p)
        return setPicRect(touchPic(q, 'crop'), picGeom, { x: r.x, y: r.y, w: q.size.w, h: q.size.h })
      }))
      return
    }
    if (cmd.startsWith('crop:shape:')) {
      patchSelPics({ geom: cmd.slice('crop:shape:'.length), stylePreset: '' }, 'geom', true)
      return
    }
    if (cmd.startsWith('crop:ratio:')) {
      pushHistory()
      const [a, b] = cmd.slice('crop:ratio:'.length).split(':').map(Number)
      if (!a || !b) return
      updatePics(list => list.map(p => {
        if (!selPics.includes(p.id)) return p
        const r = picRect(p, picGeom)
        const ratio = a / b
        let w = r.w, h = r.h
        if (w / h > ratio) w = h * ratio
        else h = w / ratio
        const cx = r.x + r.w / 2, cy = r.y + r.h / 2
        const q = setPicRect(touchPic(cropFill(p), 'crop'), picGeom, { x: cx - w / 2, y: cy - h / 2, w, h })
        return cropFill(q)
      }))
      return
    }
    if (cmd.startsWith('arrange:')) {
      const op = cmd.slice('arrange:'.length)
      pushHistory()
      updatePics(list => {
        const selIds = sel.map(p => p.id)
        const kept = list.filter(p => !selIds.includes(p.id))
        if (op === 'front') return [...kept, ...sel]
        if (op === 'back') return [...sel, ...kept]
        const out = [...list]
        if (op === 'forward') {
          for (let i = out.length - 2; i >= 0; i--) {
            if (selIds.includes(out[i].id) && !selIds.includes(out[i + 1].id)) { const t = out[i]; out[i] = out[i + 1]; out[i + 1] = t }
          }
        } else if (op === 'backward') {
          for (let i = 1; i < out.length; i++) {
            if (selIds.includes(out[i].id) && !selIds.includes(out[i - 1].id)) { const t = out[i]; out[i] = out[i - 1]; out[i - 1] = t }
          }
        }
        return out
      })
      return
    }
    if (cmd.startsWith('align:')) {
      if (sel.length < 2) return
      pushHistory()
      const rects = sel.map(p => picRect(p, picGeom))
      const minX = Math.min(...rects.map(r => r.x)), maxX = Math.max(...rects.map(r => r.x + r.w))
      const minY = Math.min(...rects.map(r => r.y)), maxY = Math.max(...rects.map(r => r.y + r.h))
      const midX = (minX + maxX) / 2, midY = (minY + maxY) / 2
      const kind = cmd.slice('align:'.length)
      updatePics(list => list.map(p => {
        const i = sel.findIndex(q => q.id === p.id)
        if (i < 0) return p
        const r = rects[i]
        let x = r.x, y = r.y
        if (kind === 'left') x = minX
        if (kind === 'right') x = maxX - r.w
        if (kind === 'center') x = midX - r.w / 2
        if (kind === 'top') y = minY
        if (kind === 'bottom') y = maxY - r.h
        if (kind === 'middle') y = midY - r.h / 2
        return setPicRect(touchPic(p, 'pos'), picGeom, { x, y, w: r.w, h: r.h })
      }))
      return
    }
    if (cmd === 'rotate:right') { patchSelPics({ rot: (p0.rot + 90) % 360 }, 'meta', true); return }
    if (cmd === 'rotate:left') { patchSelPics({ rot: (p0.rot + 270) % 360 }, 'meta', true); return }
    if (cmd === 'rotate:flipH') { patchSelPics({ flipH: !p0.flipH }, 'meta', true); return }
    if (cmd === 'rotate:flipV') { patchSelPics({ flipV: !p0.flipV }, 'meta', true); return }
  }
  // 键盘：方向键微移（1px，Shift=10px，Ctrl=吸附到下一格边线）
  const nudgePics = (dx: number, dy: number, snap = false) => {
    const move = (r: { x: number; y: number; w: number; h: number }) => {
      let x = r.x + dx, y = r.y + dy
      if (snap) {
        if (dx > 0) x = picGeom.colLeft(Math.floor(x / 80) + 1)
        if (dx < 0) x = picGeom.colLeft(Math.max(0, Math.ceil(x / 80) - 1))
        if (dy > 0) y = picGeom.rowTop(Math.floor(y / 28) + 1)
        if (dy < 0) y = picGeom.rowTop(Math.max(0, Math.ceil(y / 28) - 1))
      }
      return { x, y, w: r.w, h: r.h }
    }
    updatePics(list => list.map(p => {
      if (!selPics.includes(p.id)) return p
      return setPicRect(touchPic(p, 'pos'), picGeom, move(picRect(p, picGeom)))
    }))
    updateCharts(list => list.map(c => {
      if (!selPics.includes(c.id)) return c
      return setChartRect(c, picGeom, move(chartRect(c, picGeom)))
    }))
  }
  // round61：单元格数据变化 → 本表带 rangeRef 的图表实时重算系列（Excel 联动体验）
  useEffect(() => {
    setSheetCharts(m => {
      const list = m[activeId] || []
      if (!list.some(c => c.rangeRef)) return m
      const out = list.map(c => c.rangeRef ? refreshChartSeries(c, chartAcc) : c)
      if (out.every((c, i) => c === list[i])) return m
      return { ...m, [activeId]: out }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, activeId])

  const onPicNativeSize = (id: string, w: number, h: number) => {
    updatePics(list => list.map(p => p.id === id && (p.natW !== w || p.natH !== h) ? { ...p, natW: w, natH: h } : p))
  }
  const onPicMenu = (x: number, y: number, picId: string) => {
    setMenu({ x, y, r: active.r, c: active.c, kind: picId.startsWith('c') ? 'chart' : 'pic', picId })
  }
  // 拖拽列/行标头边界时，若被拖动的列（行）落在多选的整列（整行）选区里，
  // 对齐 MS Excel：同一尺寸应用到所有选中列（行）
  const resizeTargetCols = (c: number): number[] => {
    const areas = allAreas().filter(a => a.mode === 'col' && c >= Math.min(a.c1, a.c2) && c <= Math.max(a.c1, a.c2))
    if (!areas.length) return [c]
    const set = new Set<number>()
    for (const a of areas) for (let x = Math.min(a.c1, a.c2); x <= Math.max(a.c1, a.c2); x++) set.add(x)
    return [...set]
  }
  const resizeTargetRows = (r: number): number[] => {
    const areas = allAreas().filter(a => a.mode === 'row' && r >= Math.min(a.r1, a.r2) && r <= Math.max(a.r1, a.r2))
    if (!areas.length) return [r]
    const set = new Set<number>()
    for (const a of areas) for (let y = Math.min(a.r1, a.r2); y <= Math.max(a.r1, a.r2); y++) set.add(y)
    return [...set]
  }
  // 表头右缘拖拽调整列宽（mousemove 实时更新，40~600px）
  const colResizeRef = useRef<{ c: number; startX: number; startW: number; targets: number[] } | null>(null)
  const startColResize = (e: React.MouseEvent, c: number) => {
    e.preventDefault()
    e.stopPropagation()
    colResizeRef.current = { c, startX: e.clientX, startW: curColWidths[c] || 80, targets: resizeTargetCols(c) }
    const onMove = (ev: MouseEvent) => {
      const st = colResizeRef.current
      if (!st) return
      const w = Math.max(40, Math.min(600, st.startW + ev.clientX - st.startX))
      setColWidths(m => {
        const sheet = { ...(m[activeId] || {}) }
        for (const t of st.targets) sheet[t] = w
        return { ...m, [activeId]: sheet }
      })
    }
    const onUp = () => {
      colResizeRef.current = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  // 行标头下缘拖拽调整行高（mousemove 实时更新，20~600px）
  const rowResizeRef = useRef<{ r: number; startY: number; startH: number; targets: number[] } | null>(null)
  const startRowResize = (e: React.MouseEvent, r: number) => {
    e.preventDefault()
    e.stopPropagation()
    rowResizeRef.current = { r, startY: e.clientY, startH: rowH(r), targets: resizeTargetRows(r) }
    const onMove = (ev: MouseEvent) => {
      const st = rowResizeRef.current
      if (!st) return
      const h = Math.max(20, Math.min(600, st.startH + ev.clientY - st.startY))
      setRowHeights(m => {
        const sheet = { ...(m[activeId] || {}) }
        for (const t of st.targets) sheet[t] = h
        return { ...m, [activeId]: sheet }
      })
    }
    const onUp = () => {
      rowResizeRef.current = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  // 创建表（Ctrl+L）：为选区添加表头加粗 + 细边框 + 隔行底色
  const createTable = () => {
    pushHistory()
    setData(d => {
      const nd = { ...d }
      const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
      const c1 = Math.min(selection.c1, selection.c2), c2 = Math.max(selection.c1, selection.c2)
      for (let r = r1; r <= r2; r++)
        for (let c = c1; c <= c2; c++) {
          const k = `${r}-${c}`
          const existing = nd[k] || { value: '' }
          const isHeader = r === r1
          const zebra = !isHeader && (r - r1) % 2 === 0
          nd[k] = {
            ...existing,
            bold: isHeader ? true : existing.bold,
            border: 'thin',
            borderColor: '#9ca3af',
            bg: zebra ? '#eef2ff' : (existing.bg || 'var(--color-surface)'),
          }
        }
      return nd
    })
  }

  // === 合并单元格 ===
  // 合并从 (r1,c1) 到 (r2,c2) 的区域
  const mergeCells = (r1: number, c1: number, r2: number, c2: number) => {
    const rowSpan = Math.abs(r2 - r1) + 1
    const colSpan = Math.abs(c2 - c1) + 1
    const topR = Math.min(r1, r2), topC = Math.min(c1, c2)
    if (rowSpan === 1 && colSpan === 1) return  // 单个单元格无需合并
    pushHistory()
    setData(d => {
      const newData = { ...d }
      // 设置左上角单元格的 mergeRange
      const topLeft = newData[`${topR}-${topC}`] || { value: '' }
      newData[`${topR}-${topC}`] = { ...topLeft, mergeRange: { rowSpan, colSpan } }
      // 标记被覆盖的单元格
      for (let r = topR; r < topR + rowSpan; r++) {
        for (let c = topC; c < topC + colSpan; c++) {
          if (r === topR && c === topC) continue
          const cell = newData[`${r}-${c}`] || { value: '' }
          newData[`${r}-${c}`] = { ...cell, hiddenBy: `${topR}-${topC}` }
        }
      }
      return newData
    })
  }
  // 拆分当前合并单元格
  const splitCell = (r: number, c: number) => {
    pushHistory()
    setData(d => {
      const newData = { ...d }
      const cell = newData[`${r}-${c}`]
      if (!cell || !cell.mergeRange) return d
      const { rowSpan, colSpan } = cell.mergeRange
      // 清除左上角的 mergeRange
      newData[`${r}-${c}`] = { ...cell, mergeRange: undefined }
      // 清除被覆盖单元格的 hiddenBy
      for (let rr = r; rr < r + rowSpan; rr++) {
        for (let cc = c; cc < c + colSpan; cc++) {
          if (rr === r && cc === c) continue
          const hiddenCell = newData[`${rr}-${cc}`]
          if (hiddenCell) newData[`${rr}-${cc}`] = { ...hiddenCell, hiddenBy: undefined }
        }
      }
      return newData
    })
  }
  // 检查当前单元格是否在合并区域内
  const isMerged = (r: number, c: number): boolean => {
    const cell = getCell(r, c)
    return !!cell.mergeRange
  }
  const isHidden = (r: number, c: number): boolean => {
    const cell = getCell(r, c)
    return !!cell.hiddenBy
  }

  // === 复制 / 剪切 / 粘贴 ===
  const selRect = () => {
    if (selection.mode === 'row') return { r1: Math.min(selection.r1, selection.r2), c1: 0, r2: Math.max(selection.r1, selection.r2), c2: cols - 1 }
    if (selection.mode === 'col') return { r1: 0, c1: Math.min(selection.c1, selection.c2), r2: rows - 1, c2: Math.max(selection.c1, selection.c2) }
    return {
      r1: Math.min(selection.r1, selection.r2),
      c1: Math.min(selection.c1, selection.c2),
      r2: Math.max(selection.r1, selection.r2),
      c2: Math.max(selection.c1, selection.c2),
    }
  }
  const copyCells = (cut: boolean) => {
    picClipRef.current = null
    const { r1, c1, r2, c2 } = selRect()
    const cells: Record<string, Cell> = {}
    let txt = ''
    for (let r = r1; r <= r2; r++) {
      let rowTxt = ''
      for (let c = c1; c <= c2; c++) {
        const cc = getCell(r, c)
        rowTxt += (cc.value ?? '') + (c === c2 ? '' : '\t')
        if (cc.value || cc.bold || cc.color || cc.bg || cc.border) cells[`${r - r1}-${c - c1}`] = cc
      }
      txt += rowTxt + (r === r2 ? '' : '\n')
    }
    lastCopyTextRef.current = txt
    writeSystemClipboard(txt)
    setClipboard({ r1, c1, r2, c2, cells, isCut: cut })
  }
  const pasteCells = () => {
    if (!clipboard) return
    pushHistory()
    const baseR = active.r, baseC = active.c
    const { r1, c1, r2, c2, cells, isCut } = clipboard
    const h = r2 - r1 + 1, w = c2 - c1 + 1
    const srcRect = isCut ? { r1, c1, r2, c2 } : null
    // 目标区域超出当前行列时自动扩表（不再被裁切/不可见）
    ensureGrid(baseR + h, baseC + w, true)
    const dst = { r1: baseR, c1: baseC, r2: baseR + h - 1, c2: baseC + w - 1 }
    setData(d => {
      const nd = { ...d }
      // 写入目标：整块矩形替换（源空单元格同样覆盖目标，对齐 Excel 粘贴语义）
      for (let r = 0; r < h; r++)
        for (let c = 0; c < w; c++) {
          const key = `${r}-${c}`
          const dstKey = `${baseR + r}-${baseC + c}`
          if (cells[key]) nd[dstKey] = { ...cells[key] }
          else delete nd[dstKey]
        }
      // 剪切：清除源区域——但跳过与目标区域重叠的部分。
      // 修复：剪切后粘贴到与源区域有重叠的位置时，重叠处刚写入的粘贴值
      // 会被源区域清除逻辑误删，导致整块数据被清空（MS Excel 行为：重叠处保留粘贴值）。
      if (isCut && srcRect) {
        for (let r = srcRect.r1; r <= srcRect.r2; r++)
          for (let c = srcRect.c1; c <= srcRect.c2; c++) {
            if (r >= dst.r1 && r <= dst.r2 && c >= dst.c1 && c <= dst.c2) continue
            delete nd[`${r}-${c}`]
          }
      }
      return nd
    })
    if (isCut) setClipboard(null)
    // 对齐 Excel：粘贴后选区覆盖目标矩形，并把目标区域滚进可视区
    commitSelection({ r1: baseR, c1: baseC, r2: dst.r2, c2: dst.c2, mode: 'cell' })
    ensureVisible(dst.r2, dst.c2)
  }
  // 把外部 TSV 文本按活动格为起点粘贴（支持从 Excel/记事本/微信等复制的内容），返回是否成功
  const pasteText = (txt: string): boolean => {
    if (!txt) return false
    pushHistory()
    const baseR = active.r, baseC = active.c
    const lines = txt.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')
    // 自动扩表：粘贴内容超出当前行列数时按需扩充，不再裁切丢失数据
    let lineCols = 0
    for (const line of lines) { const n = line.split('\t').length; if (n > lineCols) lineCols = n }
    ensureGrid(baseR + lines.length, baseC + lineCols, true)
    const endR = baseR + lines.length - 1, endC = baseC + lineCols - 1
    setData(d => {
      const nd = { ...d }
      lines.forEach((line, ri) => {
        line.split('\t').forEach((val, ci) => {
          const r = baseR + ri, c = baseC + ci
          const existing = d[`${r}-${c}`] || { value: '' }
          if (val.startsWith('=')) nd[`${r}-${c}`] = { ...existing, formula: val, value: '' }
          else nd[`${r}-${c}`] = { ...existing, formula: '', value: val }
        })
      })
      return nd
    })
    // 对齐 Excel：粘贴后选区覆盖粘贴区域，并滚动到区域末尾可见
    commitSelection({ r1: baseR, c1: baseC, r2: endR, c2: endC, mode: 'cell' })
    ensureVisible(endR, endC)
    return true
  }

  // 读取系统剪贴板文本（带超时）：某些浏览器/WebView 在未授权时会弹出权限提示并
  // 挂起 Promise，若直接 await 会让粘贴动作好像「卡住」。限时 1.2s，失败返回空串。
  const writeSystemClipboard = (text: string) => {
    const rt = (window as any).runtime
    try {
      if (rt?.ClipboardSetText) { void rt.ClipboardSetText(text); return }
    } catch {}
    navigator.clipboard?.writeText(text).catch(() => {})
  }

  const readSystemClipboard = async (): Promise<string> => {
    // macOS 的 WKWebView 里 navigator.clipboard.readText 不可用（无权限/无实现），
    // 优先走 Wails 原生剪贴板，保证从 Excel / 记事本 / 浏览器复制后能粘贴进来。
    try {
      const rt = (window as any).runtime
      if (rt?.ClipboardGetText) {
        const t = await rt.ClipboardGetText()
        if (typeof t === 'string' && t.length) return t
      }
    } catch {}
    try {
      const wailsApp = (window as any).go?.main?.App
      if (wailsApp?.ClipboardGetText) {
        const t = await wailsApp.ClipboardGetText()
        if (typeof t === 'string' && t.length) return t
      }
    } catch {}
    const nav = navigator as Navigator & { clipboard?: { readText?: () => Promise<string> } }
    if (!nav.clipboard?.readText) return ''
    try {
      return (await Promise.race([
        nav.clipboard.readText(),
        new Promise<string>(res => setTimeout(() => res(''), 1200)),
      ])) || ''
    } catch { return '' }
  }

  // 粘贴（智能）：优先粘贴本编辑器内复制的单元格块；本地没有内部剪贴板时
  // 读取系统剪贴板文本，支持从 Excel / 记事本 / 网页 / 聊天窗口复制的内容。
  // 右键菜单与功能区的粘贴都走这里 —— 旧实现只用内部 clipboard 且不可用时直接禁用，
  // 导致从外部复制后「粘贴」灰掉或点了没反应。
  const pasteSmart = async () => {
    // Excel 模型：正在编辑单元格时粘贴，应先提交当前编辑缓冲，否则编辑输入框显示
    // 的旧 buf 会一直遮盖写入的结果，且后续 Enter/点击另一格会把旧 buf 写回，
    // 让粘贴看起来「没生效」。（仅当编辑目标与粘贴锚点一致的常见情况也能覆盖。）
    if (editCellRef.current) {
      const { r, c } = editCellRef.current
      commitEdit()
      // commitEdit 会把 sel 移往 commit 后的下一格；把锚点拉回粘贴基准格
      setActive({ r, c })
    }
    const txt = await readSystemClipboard()
    const last = lastCopyTextRef.current
    if (txt && txt !== last) { if (pasteText(txt)) return }
    if (clipboard) { pasteCells(); return }
    if (txt) { pasteText(txt) }
  }

  // === 插入 / 删除 行列（重排所有单元格坐标） ===
  // 行列增删后迁移合并信息：按旧 key → 新 key 映射重建 mergeRange 与 hiddenBy。
  // 左上角或右下角被删除的合并区域整体拆分，避免错位损坏。
  const migrateMerges = (oldD: Record<string, Cell>, nd: Record<string, Cell>, keyMap: Record<string, string>) => {
    // 1) 收集旧合并区域（左上角 key + 跨度）
    const merges: { tl: string; rowSpan: number; colSpan: number }[] = []
    for (const key in oldD) {
      const mr = oldD[key].mergeRange
      if (mr) merges.push({ tl: key, rowSpan: mr.rowSpan, colSpan: mr.colSpan })
    }
    if (!merges.length) return
    // 2) 清掉新数据里残留的旧标记（对象沿用旧引用，需重建这些单元格）
    for (const key in nd) {
      const cell = nd[key]
      if (cell.mergeRange || cell.hiddenBy) nd[key] = { ...cell, mergeRange: undefined, hiddenBy: undefined }
    }
    // 3) 重建：两端都能映射到新 key 才保留，跨度按新端点重算
    for (const mg of merges) {
      const parts = mg.tl.split('-').map(Number)
      const endKey = `${parts[0] + mg.rowSpan - 1}-${parts[1] + mg.colSpan - 1}`
      const ntl = keyMap[mg.tl]
      const nend = keyMap[endKey]
      if (!ntl || !nend) continue
      const [nr1, nc1] = ntl.split('-').map(Number)
      const [nr2, nc2] = nend.split('-').map(Number)
      if (nr2 < nr1 || nc2 < nc1) continue
      nd[ntl] = { ...(nd[ntl] || { value: '' }), mergeRange: { rowSpan: nr2 - nr1 + 1, colSpan: nc2 - nc1 + 1 } }
      for (let r = nr1; r <= nr2; r++)
        for (let c = nc1; c <= nc2; c++) {
          if (r === nr1 && c === nc1) continue
          const k = `${r}-${c}`
          nd[k] = { ...(nd[k] || { value: '' }), hiddenBy: ntl }
        }
    }
  }
  const rebuildRows = (d: Record<string, Cell>, fromRow: number, count: number): Record<string, Cell> => {
    // count>0 插入；count<0 删除，删除以 fromRow 起始的 |count| 行
    const nd: Record<string, Cell> = {}
    const keyMap: Record<string, string> = {}
    const removeCount = count < 0 ? -count : 0
    for (const key in d) {
      const [r, c] = key.split('-').map(Number)
      let nr = r
      if (count > 0) { if (r >= fromRow) nr = r + count }
      else { if (r >= fromRow + removeCount) nr = r - removeCount; else if (r >= fromRow) continue }
      const nk = `${nr}-${c}`
      keyMap[key] = nk
      nd[nk] = d[key]
    }
    // 迁移合并区域与 hiddenBy 引用（按位移映射 key），避免合并信息错位
    migrateMerges(d, nd, keyMap)
    return nd
  }
  const rebuildCols = (d: Record<string, Cell>, fromCol: number, count: number): Record<string, Cell> => {
    const nd: Record<string, Cell> = {}
    const keyMap: Record<string, string> = {}
    const removeCount = count < 0 ? -count : 0
    for (const key in d) {
      const [r, c] = key.split('-').map(Number)
      let nc = c
      if (count > 0) { if (c >= fromCol) nc = c + count }
      else { if (c >= fromCol + removeCount) nc = c - removeCount; else if (c >= fromCol) continue }
      const nk = `${r}-${nc}`
      keyMap[key] = nk
      nd[nk] = d[key]
    }
    migrateMerges(d, nd, keyMap)
    return nd
  }
  // 行/列增删后按位移调整尺寸表（列宽或行高）
  const shiftSizes = (m: Record<number, number>, from: number, count: number): Record<number, number> => {
    if (!count) return m
    const out: Record<number, number> = {}
    const rc = count < 0 ? -count : 0
    for (const k in m) {
      const i = Number(k)
      let ni = i
      if (count > 0) { if (i >= from) ni = i + count }
      else { if (i >= from + rc) ni = i - rc; else if (i >= from) continue }
      out[ni] = m[k]
    }
    return out
  }
  const insertRows = (at: number, count: number) => {
    pushHistory()
    setData(d => rebuildRows(d, at, count))
    setRows(r => r + count)
    setRowHeights(m => ({ ...m, [activeId]: shiftSizes(m[activeId] || {}, at, count) }))
    shiftPicAnchors('row', at, count)
    commitSelection({ r1: at, c1: selection.c1, r2: at, c2: selection.c1, mode: 'cell' })
    setActive({ r: at, c: active.c })
  }
  const deleteRows = (at: number, count: number) => {
    pushHistory()
    // 删除后活动格/选区不能落在表外，否则方向键与后续操作会指向不存在的行（表现为「删了但不对」）
    const maxRow = Math.max(0, Math.max(1, rows - count) - 1)
    const keepRow = Math.min(at, maxRow)
    setData(d => rebuildRows(d, at, -count))
    setRows(r => Math.max(1, r - count))
    setRowHeights(m => ({ ...m, [activeId]: shiftSizes(m[activeId] || {}, at, -count) }))
    shiftPicAnchors('row', at, -count)
    commitSelection({ r1: keepRow, c1: selection.c1, r2: keepRow, c2: selection.c1, mode: 'cell' })
    setActive({ r: keepRow, c: active.c })
  }
  const insertCols = (at: number, count: number) => {
    pushHistory()
    setData(d => rebuildCols(d, at, count))
    setCols(c => c + count)
    setColWidths(m => ({ ...m, [activeId]: shiftSizes(m[activeId] || {}, at, count) }))
    shiftPicAnchors('col', at, count)
    commitSelection({ r1: selection.r1, c1: at, r2: selection.r1, c2: at, mode: 'cell' })
    setActive({ r: active.r, c: at })
  }
  const deleteCols = (at: number, count: number) => {
    pushHistory()
    const maxCol = Math.max(0, Math.max(1, cols - count) - 1)
    const keepCol = Math.min(at, maxCol)
    setData(d => rebuildCols(d, at, -count))
    setCols(c => Math.max(1, c - count))
    setColWidths(m => ({ ...m, [activeId]: shiftSizes(m[activeId] || {}, at, -count) }))
    shiftPicAnchors('col', at, -count)
    commitSelection({ r1: selection.r1, c1: keepCol, r2: selection.r1, c2: keepCol, mode: 'cell' })
    setActive({ r: active.r, c: keepCol })
  }

  // === round61：浮动图表（完整模型：锚点/类型/系列/标题/图例/数据标签，随 xlsx 读写） ===
  const curCharts = sheetCharts[activeId] || []
  const isChartId = (id: string) => id.startsWith('c')
  const updateCharts = (fn: (list: ChartSpec[]) => ChartSpec[]) => {
    setSheetCharts(m => {
      const cur = m[activeId] || []
      const out = fn(cur)
      if (out === cur) return m
      return { ...m, [activeId]: out }
    })
  }
  /** 图表取数：从单元格区域读值 / 生成绝对引用 */
  const chartAcc: ChartDataAccess = {
    rangeValues: (ref: string) => {
      const rg = parseRange(ref)
      if (!rg) return []
      const grid: string[][] = []
      for (let r = rg.r1; r <= rg.r2; r++) {
        const row: string[] = []
        for (let c = rg.c1; c <= rg.c2; c++) row.push(getCell(r, c).value ?? '')
        grid.push(row)
      }
      return grid
    },
    absRangeValues: (ref: string) => {
      // 绝对引用（读取文件来的系列）：只解析本表数据，跨表保留缓存值
      const i = ref.lastIndexOf('!')
      if (i < 0) return null
      const sn = ref.slice(0, i).replace(/^'|'$/g, '')
      const cur = sheets.find(x => x.active)
      if (!cur || sn !== cur.name) return null
      const rg = parseRange(ref.slice(i + 1).replace(/\$/g, ''))
      if (!rg) return null
      const grid: string[][] = []
      for (let r = rg.r1; r <= rg.r2; r++) {
        const row: string[] = []
        for (let c = rg.c1; c <= rg.c2; c++) row.push(getCell(r, c).value ?? '')
        grid.push(row)
      }
      return grid
    },
    makeAbsRef: (ref: string) => {
      const rg = parseRange(ref)
      const cur = sheets.find(x => x.active)
      const sn = (cur?.name || 'Sheet1').replace(/'/g, "''")
      const q = /[^A-Za-z0-9_\u4e00-\u9fff]/.test(sn) ? `'${sn}'` : sn
      if (!rg) return `${q}!${ref}`
      // 完全绝对引用：$A$2:$D$4（与 Excel 写出一致）
      return `${q}!$${colName(rg.c1)}$${rg.r1 + 1}:$${colName(rg.c2)}$${rg.r2 + 1}`
    },
    makeAbsCellRef: (ref: string) => {
      const cur = sheets.find(x => x.active)
      const sn = (cur?.name || 'Sheet1').replace(/'/g, "''")
      const q = /[^A-Za-z0-9_\u4e00-\u9fff]/.test(sn) ? `'${sn}'` : sn
      // 单元格引用 → 完全绝对：$A$2
      const m = ref.replace(/\$/g, '').match(/^([A-Za-z]+)(\d+)$/)
      return m ? `${q}!$${m[1]}$${m[2]}` : `${q}!${ref.replace(/\$/g, '')}`
    },
  }
  const nextChartName = () => {
    const list = sheetCharts[activeId] || []
    const names = new Set(list.map(c => c.name))
    let i = list.length + 1, name = `图表 ${i}`
    while (names.has(name)) { i++; name = `图表 ${i}` }
    return name
  }
  const addChart = (type: string) => {
    // 数据源（对齐 Excel）：优先当前选区；单格时扫描活动列的连续数值段
    const { r1, c1, r2, c2 } = selRect()
    let rangeRef = ''
    if (r2 > r1 || c2 > c1) {
      rangeRef = `${colName(c1)}${r1 + 1}:${colName(c2)}${r2 + 1}`
    } else {
      let top = active.r
      while (top > 0 && !isNaN(parseFloat(getCell(top - 1, active.c).value))) top--
      let bottom = active.r
      while (bottom < rows - 1 && !isNaN(parseFloat(getCell(bottom + 1, active.c).value))) bottom++
      if (!isNaN(parseFloat(getCell(active.r, active.c).value))) rangeRef = `${colName(active.c)}${top + 1}:${colName(active.c)}${bottom + 1}`
    }
    const series = rangeRef ? seriesFromRange(rangeRef, false, chartAcc) : []
    if (!series.length) { alert(tf('sheet.noData', '当前选区没有数值数据，请先框选数据区域')); return }
    const c = defaultChart()
    c.type = type as ChartType
    c.name = nextChartName()
    c.title = tf('sheet.chartPlaceholder', '图表标题')
    c.series = series
    c.rangeRef = rangeRef
    // 锚点：活动格右下方向，默认 8 列 × 15 行（对齐 Excel 插入尺寸）
    const fromCol = active.c + 1
    c.from = { col: fromCol, row: active.r, dx: 0, dy: 0 }
    c.to = { col: fromCol + 8, row: active.r + 15, dx: 0, dy: 0 }
    ensureGrid(c.to.row + 2, c.to.col + 2, true)
    pushHistory()
    updateCharts(list => [...list, c])
    selectPics([c.id], c.id)
    setShowChartPanel(false)
  }
  /** 图表命令（「图表设计」选项卡 / 右键菜单） */
  const patchSelCharts = (patch: Partial<ChartSpec>, history = false) => {
    if (history) pushHistory()
    updateCharts(list => list.map(c => selPics.includes(c.id) ? { ...c, ...patch, edited: true } : c))
  }
  const chartCommand = async (cmd: ChartCommand) => {
    const sel = curCharts.filter(c => selPics.includes(c.id))
    const c0 = sel[0]
    if (!c0 && !cmd.startsWith('arrange') && !cmd.startsWith('align')) return
    if (cmd.startsWith('type:')) { patchSelCharts({ type: cmd.slice(5) as ChartType }, true); return }
    if (cmd === 'data:switchRowCol') {
      if (!c0?.rangeRef) return
      pushHistory()
      updateCharts(list => list.map(c => {
        if (c.id !== c0.id) return c
        const byRows = !c.byRows
        const series = seriesFromRange(c.rangeRef, byRows, chartAcc)
        return { ...c, byRows, series, edited: true }
      }))
      return
    }
    if (cmd === 'data:select') {
      if (!c0) return
      const input = await askText(tf('sheet.chartRangePrompt', '数据区域（含表头，如 B1:D4）：'), c0.rangeRef || '')
      if (!input) return
      const rg = parseRange(input.trim().toUpperCase())
      if (!rg) { alert(tf('sheet.chartRangeBad', '区域格式应为 B1:D4 这样的形式')); return }
      const rangeRef = `${colName(rg.c1)}${rg.r1 + 1}:${colName(rg.c2)}${rg.r2 + 1}`
      const series = seriesFromRange(rangeRef, c0.byRows, chartAcc)
      if (!series.length) { alert(tf('sheet.noData', '该区域没有数值数据')); return }
      pushHistory()
      updateCharts(list => list.map(c => c.id === c0.id ? { ...c, rangeRef, series, edited: true } : c))
      return
    }
    if (cmd.startsWith('axis:')) {
      // round62：轴属性编辑 —— "axis:<cat|val>:<field>:<value>"
      const [, which, field, value] = cmd.split(':') as [string, 'cat' | 'val', string, string]
      if (which !== 'cat' && which !== 'val') return
      const apply = (a: AxisConfig): AxisConfig => {
        const num = (v: string) => (v === 'null' || v === '' ? null : (isFinite(parseFloat(v)) ? parseFloat(v) : null))
        switch (field) {
          case 'title': return { ...a, title: value }
          case 'min': return { ...a, min: num(value) }
          case 'max': return { ...a, max: num(value) }
          case 'majorUnit': return { ...a, majorUnit: num(value) }
          case 'minorUnit': return { ...a, minorUnit: num(value) }
          case 'majorTick': return { ...a, majorTick: value as AxisConfig['majorTick'] }
          case 'minorTick': return { ...a, minorTick: value as AxisConfig['minorTick'] }
          case 'tickLabelPos': return { ...a, tickLabelPos: value as AxisConfig['tickLabelPos'] }
          case 'numFmt': return { ...a, numFmt: value }
          case 'reverse': return { ...a, reverse: value === '1' }
          case 'logBase': {
            const b = num(value)
            return { ...a, logBase: b != null && b > 1 && b <= 1000 ? b : null }
          }
          case 'lineColor': return { ...a, lineColor: value }
          case 'lineWidth': {
            const w = num(value)
            return { ...a, lineWidth: w != null && w > 0 && w <= 20 ? Math.round(w) : 0 }
          }
          case 'majorGridlines': return { ...a, majorGridlines: value === '1' }
          default: return a
        }
      }
      // 轴编辑同时把 Gridlines 总开关同步（数值轴网格线开/关与面板一致）
      pushHistory()
      updateCharts(list => list.map(c => {
        if (!selPics.includes(c.id)) return c
        const next = which === 'cat' ? { ...c, catAxis: apply(c.catAxis) } : { ...c, valAxis: apply(c.valAxis) }
        next.edited = true
        // 数值轴网格线样式与总开关联动（用户开 val 轴网格线时保持 spec.gridlines 同步）
        if (which === 'val' && (field === 'majorGridlines')) next.gridlines = value === '1'
        return next
      }))
      return
    }
    if (cmd === 'title:toggle') { patchSelCharts({ titleOn: !c0.titleOn }); return }
    // round65：标题样式/位置编辑 —— "title:<field>:<value>"（field=text/size/color/bold/italic/pos）
    if (cmd.startsWith('title:')) {
      const rest = cmd.slice('title:'.length)
      if (rest === 'toggle' || rest === 'edit') return
      const sep = rest.indexOf(':')
      if (sep < 0) return
      const field = rest.slice(0, sep)
      const value = rest.slice(sep + 1)
      pushHistory()
      updateCharts(list => list.map(c => {
        if (!selPics.includes(c.id)) return c
        const ts = { ...(c.titleStyle || { fontSize: 0, color: '', bold: true, italic: false, pos: 'top' as const }) }
        if (field === 'text') { c = { ...c, title: value } }
        else if (field === 'size') { const n = parseFloat(value); ts.fontSize = isFinite(n) && n >= 6 && n <= 72 ? Math.round(n) : 0 }
        else if (field === 'color') { ts.color = value }
        else if (field === 'bold') { ts.bold = value === '1' }
        else if (field === 'italic') { ts.italic = value === '1' }
        else if (field === 'pos') { ts.pos = value as typeof ts.pos }
        else return c
        return { ...c, titleStyle: ts, titleOn: field === 'text' ? true : c.titleOn, edited: true }
      }))
      return
    }
    // round65：系列编辑 —— "series:<idx>:<field>:<value>"（field=name/color/up/down）
    if (cmd.startsWith('series:')) {
      const parts = cmd.slice('series:'.length).split(':')
      const idx = parseInt(parts[0], 10)
      const field = parts[1] || ''
      const value = parts.slice(2).join(':')
      if (!c0 || isNaN(idx) || idx < 0 || idx >= c0.series.length) return
      pushHistory()
      updateCharts(list => list.map(c => {
        if (!selPics.includes(c.id) || idx >= c.series.length) return c
        const series = c.series.map(s => ({ ...s }))
        if (field === 'name') {
          series[idx].name = value
          series[idx].nameRef = '' // 手改名后脱离单元格引用（对齐 Excel 编辑系列名）
        } else if (field === 'color') {
          series[idx].color = value // 空 = 恢复默认色
        } else if (field === 'up' && idx > 0) {
          const t = series[idx]; series[idx] = series[idx - 1]; series[idx - 1] = t
        } else if (field === 'down' && idx < series.length - 1) {
          const t = series[idx]; series[idx] = series[idx + 1]; series[idx + 1] = t
        } else return c
        return { ...c, series, edited: true }
      }))
      return
    }
    if (cmd.startsWith('labels:')) { patchSelCharts({ dataLabels: cmd.slice(7) as ChartSpec['dataLabels'] }); return }
    if (cmd.startsWith('legend:')) { patchSelCharts({ legend: cmd.slice(7) as ChartSpec['legend'] }); return }
    if (cmd === 'gridlines:toggle') { patchSelCharts({ gridlines: !c0.gridlines }); return }
    if (cmd.startsWith('arrange:')) {
      const op = cmd.slice('arrange:'.length)
      pushHistory()
      updateCharts(list => {
        const selIds = sel.map(c => c.id)
        const kept = list.filter(c => !selIds.includes(c.id))
        if (op === 'front') return [...kept, ...sel]
        if (op === 'back') return [...sel, ...kept]
        const out = [...list]
        if (op === 'forward') {
          for (let i = out.length - 2; i >= 0; i--) {
            if (selIds.includes(out[i].id) && !selIds.includes(out[i + 1].id)) { const t = out[i]; out[i] = out[i + 1]; out[i + 1] = t }
          }
        } else if (op === 'backward') {
          for (let i = 1; i < out.length; i++) {
            if (selIds.includes(out[i].id) && !selIds.includes(out[i - 1].id)) { const t = out[i]; out[i] = out[i - 1]; out[i - 1] = t }
          }
        }
        return out
      })
      return
    }
    if (cmd.startsWith('align:') && sel.length >= 2) {
      pushHistory()
      const rects = sel.map(c => chartRect(c, picGeom))
      const minX = Math.min(...rects.map(r => r.x)), maxX = Math.max(...rects.map(r => r.x + r.w))
      const minY = Math.min(...rects.map(r => r.y)), maxY = Math.max(...rects.map(r => r.y + r.h))
      const midX = (minX + maxX) / 2, midY = (minY + maxY) / 2
      const kind = cmd.slice('align:'.length)
      updateCharts(list => list.map(c => {
        const i = sel.findIndex(q => q.id === c.id)
        if (i < 0) return c
        const r = rects[i]
        let x = r.x, y = r.y
        if (kind === 'left') x = minX
        if (kind === 'right') x = maxX - r.w
        if (kind === 'center') x = midX - r.w / 2
        if (kind === 'top') y = minY
        if (kind === 'bottom') y = maxY - r.h
        if (kind === 'middle') y = midY - r.h / 2
        return setChartRect(c, picGeom, { x, y, w: r.w, h: r.h })
      }))
      return
    }
    if (cmd === 'delete') { removeObjects(sel.map(c => c.id)); return }
  }
  const addSheet = () => { const id = Math.max(...sheets.map(s => s.id)) + 1; setSheetData(sd => ({ ...sd, [activeId]: data, [id]: {} })); setData({}); setSheets(s => [...s.map(x => ({ ...x, active: false })), { id, name: `Sheet${id}`, active: true }]) }

  // === 数据验证：选中区域应用下拉列表；带验证的单元格渲染下拉框，保存时写回 xlsx ===
  const applyValidation = () => {
    const list = validList.trim()
    if (!list) { alert(tf('sheet.validationNeed', '请输入逗号分隔的选项')); return }
    pushHistory()
    setData(d => {
      const nd = { ...d }
      const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
      const c1 = Math.min(selection.c1, selection.c2), c2 = Math.max(selection.c1, selection.c2)
      for (let r = r1; r <= r2; r++)
        for (let c = c1; c <= c2; c++) {
          const k = `${r}-${c}`
          nd[k] = { ...(nd[k] || { value: '' }), valid: list }
        }
      return nd
    })
    setShowValidPanel(false)
  }
  const clearValidation = () => {
    pushHistory()
    setData(d => {
      const nd = { ...d }
      const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
      const c1 = Math.min(selection.c1, selection.c2), c2 = Math.max(selection.c1, selection.c2)
      for (let r = r1; r <= r2; r++)
        for (let c = c1; c <= c2; c++) {
          const k = `${r}-${c}`
          if (nd[k]?.valid) nd[k] = { ...nd[k], valid: undefined }
        }
      return nd
    })
    setShowValidPanel(false)
  }
  // 选择数据验证下拉选项：写入单元格并关闭下拉（对齐 Excel 选择即提交）
  const chooseValidValue = (r: number, c: number, val: string) => {
    setEditCell(null)
    setCellFmt(r, c, { formula: '', value: val })
    setValidDrop(null)
    setTimeout(() => focusGrid(), 0)
  }

  // === 行分组：把选中的行折叠/展开（左侧行号带 -/+ 切换） ===
  const groupRows = () => {
    const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
    if (r1 === r2) { alert(tf('sheet.groupNeedRange', '请先选中多行')); return }
    setRowGroups(g => [...g.filter(gr => gr.end < r1 || gr.start > r2), { start: r1, end: r2, collapsed: false }])
  }
  const ungroupRows = () => {
    const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
    setRowGroups(g => g.filter(gr => gr.end < r1 || gr.start > r2))
  }
  const collapsedRows = new Set<number>()
  for (const gr of rowGroups) if (gr.collapsed) for (let r = gr.start + 1; r <= gr.end; r++) collapsedRows.add(r)
  const groupStartOf = (r: number) => rowGroups.find(gr => gr.start === r)

  // === 预测：对活动列做线性回归（最小二乘），向后续写 5 行趋势值 ===
  const forecastTrend = () => {
    const pts: { x: number; y: number }[] = []
    for (let r = 0; r < rows; r++) {
      const v = parseFloat(getCell(r, active.c).value)
      if (!isNaN(v) && isFinite(v)) pts.push({ x: r, y: v })
    }
    if (pts.length < 2) { alert(tf('sheet.forecastNeed', '该列至少需要两个数值')); return }
    const n = pts.length
    let sx = 0, sy = 0, sxy = 0, sxx = 0
    pts.forEach(p => { sx += p.x; sy += p.y; sxy += p.x * p.y; sxx += p.x * p.x })
    const denom = n * sxx - sx * sx
    if (denom === 0) { alert(tf('sheet.forecastNeed', '该列至少需要两个数值')); return }
    const slope = (n * sxy - sx * sy) / denom
    const intercept = (sy - slope * sx) / n
    pushHistory()
    const nd = { ...data }
    const lastX = Math.max(...pts.map(p => p.x))
    let added = 0
    for (let r = lastX + 1; r < rows && added < 5; r++, added++) {
      const k = `${r}-${active.c}`
      const cell = nd[k] || { value: '' }
      nd[k] = { ...cell, value: String(Math.round((intercept + slope * r) * 100) / 100) }
    }
    if (added === 0) {
      // 表格到底了：扩充行数后再写
      const extra = 5
      for (let i = 1; i <= extra; i++) {
        const r = lastX + i
        const k = `${r}-${active.c}`
        nd[k] = { value: String(Math.round((intercept + slope * r) * 100) / 100) }
      }
      setRows(rows + extra)
    }
    setData(nd)
  }
  const switchSheet = (id: number) => {
    setSheetData(sd => ({ ...sd, [activeId]: data }))
    // 保存当前 sheet 冻结锚点并恢复目标 sheet 的
    setSheetFreeze(m => ({ ...m, [activeId]: freezeAt ? `${colName(freezeAt.c)}${freezeAt.r + 1}` : '' }))
    setData(sheetData[id] || {})
    setSheets(s => s.map(x => ({ ...x, active: x.id === id })))
    setPast([]); setFuture([])
    picPastRef.current = []; picFutureRef.current = []
    setFreezeAt(parseFreeze(sheetFreeze[id]))
    setSelPics([]); setFocusPic(null); setCropPic(null)
    // 筛选/排序对话框/多区域是工作表级状态，切换时重置
    setAutoFilter(null); setFilterMenuCol(null); setSortDialog(null); setExtraAreas([])
  }
  const renameSheet = (id: number, name: string) => setSheets(s => s.map(x => x.id === id ? { ...x, name } : x))
  // 删除工作表（至少保留 1 个；删除当前表时活动标签回退到相邻表）
  const deleteSheet = (id: number) => {
    if (sheets.length <= 1) { alert(tf('sheet.lastSheetWarn', '至少需要保留一个工作表')); return }
    const target = sheets.find(s => s.id === id)
    if (!target) return
    if (!window.confirm(tf('sheet.deleteSheetConfirm', `确定删除工作表「${target.name}」吗？`, { name: target.name }))) return
    const remaining = sheets.filter(s => s.id !== id)
    setSheets(remaining)
    setSheetData(m => { const nm = { ...m }; delete nm[id]; return nm })
    setColWidths(m => { const nm = { ...m }; delete nm[id]; return nm })
    setRowHeights(m => { const nm = { ...m }; delete nm[id]; return nm })
    setSheetImages(m => { const nm = { ...m }; delete nm[id]; return nm })
    setSheetControls(m => { const nm = { ...m }; delete nm[id]; return nm })
    setSheetFreeze(m => { const nm = { ...m }; delete nm[id]; return nm })
    if (id === activeId) {
      const next = remaining[0]
      setData(sheetData[next.id] || {})
      setFreezeAt(parseFreeze(sheetFreeze[next.id]))
    }
    setSelPics([]); setFocusPic(null); setCropPic(null); setSelCtl(null); setCtlDialog(null)
    setPast([]); setFuture([]); picPastRef.current = []; picFutureRef.current = []
  }
  const activeSheet = sheets.find(s => s.active) || sheets[0]

  // === 排序 / 筛选（对齐 MS Excel）===
  // 从活动单元格向上找“当前连续数据区”的首行（作为表头行候选）
  const detectHeaderRow = () => {
    const rowHasData = (rr: number) => { for (let c = 0; c < cols; c++) { const cell = data[`${rr}-${c}`]; if (cell && (cell.value || cell.formula)) return true } return false }
    if (active.r < 0) return 0
    let r = active.r
    // 活动行无数据（如停在数据区下方的空行）：向上找最近的数据行再找区域顶部
    if (!rowHasData(r)) {
      let rr = r
      while (rr > 0 && !rowHasData(rr)) rr--
      if (!rowHasData(rr)) return 0
      r = rr
    }
    while (r > 0 && rowHasData(r - 1)) r--
    return r
  }
  // 值比较：数值感知（供筛选列表排序）
  const compareValues = (va: string, vb: string, numeric: boolean): number => {
    if (numeric) {
      const na = parseFloat(va), nb = parseFloat(vb)
      if (!isNaN(na) && !isNaN(nb)) return na - nb
    }
    return va.localeCompare(vb, 'zh-Hans-CN')
  }
  // 多级排序：levels 依次比较；整行搬运（样式/公式跟随），区域内合并先拆分
  const applySortLevels = (levels: SortLevel[], startRow: number, endRow: number) => {
    if (!levels.length || endRow < startRow) return
    // 写入列头排序三角指示（新排序替换旧指示）
    setSortMarks(Object.fromEntries(levels.map(l => [l.col, l.asc])))
    let hasMerge = false
    for (const key in data) {
      if (data[key].mergeRange || data[key].hiddenBy) {
        const r = Number(key.split('-')[0])
        if (r >= startRow && r <= endRow) { hasMerge = true; break }
      }
    }
    if (hasMerge && !window.confirm(tf('sheet.sortMergeWarn', '排序区域内含合并单元格，将先拆分合并再排序，是否继续？'))) return
    pushHistory()
    setData(d => {
      const stripped: Record<string, Cell> = { ...d }
      for (const key in stripped) {
        const cell = stripped[key]
        if ((cell.mergeRange || cell.hiddenBy) && Number(key.split('-')[0]) >= startRow && Number(key.split('-')[0]) <= endRow)
          stripped[key] = { ...cell, mergeRange: undefined, hiddenBy: undefined }
      }
      const idx: number[] = []
      for (let r = startRow; r <= endRow; r++) idx.push(r)
      // 数值感知：某列全为数字/空才按数值比较
      const numericOf = (col: number) => idx.every(r => { const v = (stripped[`${r}-${col}`]?.value ?? '').trim(); return v === '' || !isNaN(Number(v)) })
      // MS Excel 规则：空白始终沉底（不随升降序翻转）；多级依次比较，同级稳定
      idx.sort((a, b) => {
        for (let i = 0; i < levels.length; i++) {
          const lv = levels[i]
          const va = (stripped[`${a}-${lv.col}`]?.value ?? '').trim()
          const vb = (stripped[`${b}-${lv.col}`]?.value ?? '').trim()
          if (va === '' && vb === '') continue
          if (va === '') return 1
          if (vb === '') return -1
          const numeric = numericOf(lv.col)
          let cmp: number
          if (numeric) { const na = parseFloat(va), nb = parseFloat(vb); cmp = isNaN(na) || isNaN(nb) ? va.localeCompare(vb, 'zh-Hans-CN') : na - nb }
          else cmp = va.localeCompare(vb, 'zh-Hans-CN')
          if (cmp !== 0) return lv.asc ? cmp : -cmp
        }
        return a - b // 稳定排序：保持原相对顺序
      })
      const nd: Record<string, Cell> = { ...stripped }
      idx.forEach((srcRow, i) => {
        const dstRow = startRow + i
        if (srcRow === dstRow) return
        for (let c = 0; c < cols; c++) {
          const k = `${srcRow}-${c}`
          if (stripped[k]) nd[`${dstRow}-${c}`] = stripped[k]
          else delete nd[`${dstRow}-${c}`]
        }
      })
      return nd
    })
  }
  // 快速排序（A→Z / Z→A / 筛选下拉内排序）：
  // 选区跨多行时只排序选区行；否则排序当前数据区（表头行之下）
  const quickSort = (asc: boolean, colArg?: number) => {
    const col = colArg !== undefined ? colArg : (selection.mode === 'col' ? Math.min(selection.c1, selection.c2) : active.c)
    const multiRowSel = selection.mode === 'cell' && selection.r1 !== selection.r2
    if (multiRowSel) {
      const top = Math.min(selection.r1, selection.r2), bot = Math.max(selection.r1, selection.r2)
      const hr = detectHeaderRow()
      const start = top === hr && bot > top ? top + 1 : top
      applySortLevels([{ col, asc }], start, bot)
    } else {
      applySortLevels([{ col, asc }], detectHeaderRow() + 1, rows - 1)
    }
  }
  // 兼容旧调用（升序，跳过表头）
  const sortByCol = (asc: boolean) => quickSort(asc)

  // === 自动筛选（对齐 MS Excel 列头下拉）===
  const toggleAutoFilter = () => {
    if (autoFilter) { setAutoFilter(null); setFilterMenuCol(null); return }
    setAutoFilter({ headerRow: detectHeaderRow(), filters: {} })
  }
  const clearAllFilters = () => setAutoFilter(af => (af ? { ...af, filters: {} } : af))
  const anyFilterActive = !!autoFilter && Object.keys(autoFilter.filters).length > 0
  // 某列的候选值（含空白占位），数值感知排序（数字→文本→空白）
  const filterValues = (col: number): string[] => {
    const hr = autoFilter?.headerRow ?? 0
    const set = new Set<string>()
    for (let r = hr + 1; r < rows; r++) {
      const v = (data[`${r}-${col}`]?.value ?? '').trim()
      set.add(v === '' ? BLANK_KEY : v)
    }
    const allNumeric = [...set].every(v => v === BLANK_KEY || !isNaN(Number(v)))
    return [...set].sort((a, b) => {
      if (a === BLANK_KEY) return 1
      if (b === BLANK_KEY) return -1
      if (allNumeric) { const na = parseFloat(a), nb = parseFloat(b); if (!isNaN(na) && !isNaN(nb)) return na - nb }
      return a.localeCompare(b, 'zh-Hans-CN')
    })
  }
  // 应用某列筛选：全选=清除该列筛选
  const applyColumnFilter = (col: number, checked: string[]) => {
    setAutoFilter(af => {
      if (!af) return af
      const filters = { ...af.filters }
      if (checked.length >= filterValues(col).length) delete filters[col]
      else filters[col] = checked
      return { ...af, filters }
    })
    setFilterMenuCol(null)
  }
  // 被筛选隐藏的行（任一被筛列的值不在允许集合内即隐藏；表头行始终显示）
  const filterHiddenRows = (() => {
    const s = new Set<number>()
    if (!autoFilter) return s
    const fcols = Object.keys(autoFilter.filters).map(Number)
    if (!fcols.length) return s
    for (let r = autoFilter.headerRow + 1; r < rows; r++) {
      for (const c of fcols) {
        const v = (data[`${r}-${c}`]?.value ?? '').trim()
        const key = v === '' ? BLANK_KEY : v
        if (!autoFilter.filters[c].includes(key)) { s.add(r); break }
      }
    }
    return s
  })()

  // === 条件格式：对活动列应用，一次历史记录；记录最近一次操作供“重新应用” ===
  const applyCond = (kind: 'aboveAvg' | 'belowAvg' | 'top10' | 'dataBar' | 'colorScale') => {
    const vals: { r: number; v: number }[] = []
    for (let r = 0; r < rows; r++) {
      const v = parseFloat(getCell(r, active.c).value)
      if (!isNaN(v) && isFinite(v)) vals.push({ r, v })
    }
    if (!vals.length) { alert(tf('sheet.noData', '该列没有数值')); return }
    lastCondRef.current = () => applyCond(kind)
    pushHistory()
    setData(d => {
      const nd = { ...d }
      const mark = (r: number, bg: string) => { const k = `${r}-${active.c}`; nd[k] = { ...(nd[k] || { value: '' }), bg } }
      if (kind === 'aboveAvg' || kind === 'belowAvg') {
        const avg = vals.reduce((a, b) => a + b.v, 0) / vals.length
        vals.forEach(({ r, v }) => { if (kind === 'aboveAvg' ? v > avg : v < avg) mark(r, kind === 'aboveAvg' ? '#dcfce7' : '#fef3c7') })
      } else if (kind === 'top10') {
        [...vals].sort((a, b) => b.v - a.v).slice(0, 10).forEach(({ r }) => mark(r, '#dbeafe'))
      } else {
        const max = Math.max(...vals.map(x => x.v)), min = Math.min(...vals.map(x => x.v))
        vals.forEach(({ r, v }) => {
          const pct = max > min ? (v - min) / (max - min) : 0.5
          mark(r, kind === 'dataBar' ? `rgba(59,130,246,${pct * 0.6 + 0.1})` : (pct < 0.5 ? `rgba(239,68,68,${1 - pct * 2})` : `rgba(34,197,94,${pct * 2 - 1})`))
        })
      }
      return nd
    })
    setShowCondPanel(false)
  }

  const ribbonTabs: { id: RibbonTab; label: string }[] = [
    { id: 'home', label: t('sheet.ribbon.home') }, { id: 'insert', label: t('sheet.ribbon.insert') }, { id: 'data', label: t('sheet.ribbon.data') }, { id: 'view', label: t('sheet.ribbon.view') },
    // round60/61：语境选项卡 —— 选中图片 →「图片格式」；选中图表 →「图表设计」
    ...(selPics.some(id => id.startsWith('c'))
      ? [{ id: 'chart' as RibbonTab, label: tf('sheet.ribbon.chart', '图表设计') }]
      : selPics.length ? [{ id: 'picture' as RibbonTab, label: tf('sheet.ribbon.picture', '图片格式') }] : []),
  ]

  // 查找匹配集合（查找条打开且有关键词时高亮所有匹配单元格）
  const findKeys = (() => {
    const s = new Set<string>()
    if (!findBar || !findBar.find) return s
    const q = findBar.find.toLowerCase()
    for (const key in data) {
      const cell = data[key]
      if ((cell.value || '').toLowerCase().includes(q) || (cell.formula || '').toLowerCase().includes(q)) s.add(key)
    }
    return s
  })()

  // 状态栏统计（对齐 MS Excel）：全部选中区域的 非空计数/数值计数/求和/平均值（被筛选隐藏的行不计入）
  const selStats = (() => {
    let count = 0, numCount = 0, sum = 0
    for (const key in data) {
      const cell = data[key]
      const v = (cell.value ?? '').trim()
      if (v === '') continue
      const [r, c] = key.split('-').map(Number)
      if (!inSelection(r, c) || filterHiddenRows.has(r) || collapsedRows.has(r)) continue
      count++
      const n = Number(v)
      if (!isNaN(n) && isFinite(n)) { numCount++; sum += n }
    }
    const fmtNum = (x: number) => { const r = Math.round(x * 100) / 100; return String(r) }
    return { count, numCount, sum: fmtNum(sum), avg: numCount ? fmtNum(sum / numCount) : '' }
  })()

  return (
    <div className="flex flex-col h-full" style={{ background: 'var(--color-bg-alt)', position: 'relative' }}>
      {/* Ribbon Tab 栏 — 可横向滚动，右侧信息固定 */}
      <div className="flex items-center px-2 flex-shrink-0 border-b" style={{ background: 'var(--color-surface)', borderColor: 'var(--color-border)', position: 'relative', zIndex: 45 }}>
        <div className="ribbon-tab-scroll">
          {ribbonTabs.map(t => (
            <button key={t.id} onClick={() => { closeAllPanels(); setRibbonTab(t.id) }} data-testid={`ribbon-tab-${t.id}`} className="ribbon-tab-btn px-2 sm:px-4 py-2 text-sm font-medium transition-colors"
              style={{ color: ribbonTab === t.id ? 'var(--color-primary)' : 'var(--color-text-secondary)', borderBottom: ribbonTab === t.id ? '2px solid var(--color-primary)' : '2px solid transparent', background: ribbonTab === t.id ? 'var(--color-primary-50)' : 'transparent' }}>{t.label}</button>
          ))}
        </div>
        {/* 快速访问栏：保存（对齐 MS Office 标题栏上的保存按钮） */}
        <button onClick={() => onSave?.()} data-testid="sheet-save-btn" className="toolbar-btn flex-shrink-0" title={t('app.save') + ' (Ctrl+S)'} type="button">💾</button>
        {remoteShareEnabled && (
          <button onClick={docShare.openShare} data-testid="doc-share-btn" className="toolbar-btn flex-shrink-0" title={t('doc.share')} aria-label={t('doc.share')} type="button">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
              <path d="M8.6 10.7l6.8-4.4M8.6 13.3l6.8 4.4" />
            </svg>
          </button>
        )}
        <span className="text-xs flex-shrink-0 px-2" style={{ color: 'var(--color-text-muted)' }}>{rows} {t('sheet.rows')} × {cols} {t('sheet.cols')}</span>
        {/* Ribbon 整体折叠/展开（对齐 MS Office） */}
        <button onClick={() => setRibbonCollapsedPersist(!ribbonCollapsed)} data-testid="ribbon-collapse" type="button"
          className="toolbar-btn flex-shrink-0"
          title={ribbonCollapsed ? (t('ribbon.expand') || '展开功能区') : (t('ribbon.collapse') || '折叠功能区')}>{ribbonCollapsed ? '⌄' : '⌃'}</button>
      </div>

      {/* 点击外部关闭弹出面板的透明遮罩 — absolute 限制在编辑器根容器内，
          避免覆盖 header 的 tab 切换栏和 Files 菜单 */}
      {anyPanelOpen && (
        <div className="absolute inset-0" style={{ zIndex: 40 }} onClick={() => closeAllPanels()} />
      )}

      {/* Ribbon 内容区（整体折叠时不渲染，仅保留选项卡栏） */}
      {!ribbonCollapsed && (
      <div className="flex items-stretch px-1 py-1 flex-shrink-0 border-b w-full ribbon-scroll" style={{ background: 'var(--color-surface)', borderColor: 'var(--color-border)', minHeight: '64px', position: 'relative', zIndex: 45 }}>
        {ribbonTab === 'home' && (<>
          <RibbonGroup label={t('sheet.cell')}>
            <RibbonButton icon="⧉" label={t('sheet.copy')} onClick={() => copyCells(false)} onMouseDown={(e: any) => e.preventDefault()} />
            <RibbonButton icon="📋" label={t('sheet.paste')} onClick={() => { void pasteSmart() }} onMouseDown={(e: any) => e.preventDefault()} />
          </RibbonGroup>
          {/* 撤销 / 重做（对接既有历史栈） */}
          <RibbonGroup label={tf('sheet.history', '历史')}>
            <RibbonButton icon="↩" label={tf('sheet.undo', '撤销')} onClick={() => undo()} disabled={!past.length} data-testid="excel-undo-btn" title={tf('sheet.undoTitle', '撤销上一步 (Ctrl+Z)')} />
            <RibbonButton icon="↪" label={tf('sheet.redo', '重做')} onClick={() => redo()} disabled={!future.length} data-testid="excel-redo-btn" title={tf('sheet.redoTitle', '重做 (Ctrl+Y)')} />
          </RibbonGroup>
          <RibbonGroup label={t('sheet.font')}>
            <RibbonButton icon="B" label={t('sheet.bold')} onClick={() => setCellFmtRange({ bold: !getCell(active.r, active.c).bold })} active={getCell(active.r, active.c).bold} />
            <RibbonButton icon="I" label={t('sheet.italic')} onClick={() => setCellFmtRange({ italic: !getCell(active.r, active.c).italic })} active={getCell(active.r, active.c).italic} />
            <RibbonButton icon="U" label={t('sheet.underline')} onClick={() => setCellFmtRange({ under: !getCell(active.r, active.c).under })} active={getCell(active.r, active.c).under} />
            <div className="relative">
              <RibbonButton icon="🎨" label={t('doc.color')} onClick={() => openPanel('color')} />
              {showColorPopup && (
                <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', padding: '0.5rem', zIndex: 50, width: '180px' }}>
                  <div className="flex gap-1 mb-2">
                    <button onClick={() => setColorMode('font')} className="flex-1 text-xs py-1 rounded" style={{ background: colorMode === 'font' ? 'var(--color-primary)' : 'var(--color-bg-alt)', color: colorMode === 'font' ? '#fff' : 'var(--color-text)' }}>{tf('sheet.fontColor', '字体色')}</button>
                    <button onClick={() => setColorMode('fill')} className="flex-1 text-xs py-1 rounded" style={{ background: colorMode === 'fill' ? 'var(--color-primary)' : 'var(--color-bg-alt)', color: colorMode === 'fill' ? '#fff' : 'var(--color-text)' }}>{tf('sheet.fillColor', '填充色')}</button>
                    <button onClick={() => setColorMode('border')} className="flex-1 text-xs py-1 rounded" style={{ background: colorMode === 'border' ? 'var(--color-primary)' : 'var(--color-bg-alt)', color: colorMode === 'border' ? '#fff' : 'var(--color-text)' }}>{tf('sheet.borderColor', '边框色')}</button>
                  </div>
                  <div className="grid grid-cols-4 gap-1">
                    {['#000000','#ef4444','#f59e0b','#10b981','#3b82f6','#6366f1','#8b5cf6','#ec4899','#ffffff','#fde68a','#bbf7d0','#bfdbfe','#ddd6fe','#fbcfe8','#fca5a5','#9ca3af'].map(c => (
                      <button key={c} onClick={() => {
                        if (colorMode === 'font') setCellFmtRange({ color: c })
                        else if (colorMode === 'fill') setCellFmtRange({ bg: c })
                        else setCellFmtRange({ border: 'thin', borderColor: c })
                        closeAllPanels()
                      }} className="w-6 h-6 rounded border transition-transform hover:scale-110" style={{ background: c, borderColor: c === '#ffffff' ? 'var(--color-border)' : c }} title={c} />
                    ))}
                  </div>
                </div>
              )}
            </div>
            {/* 字体族 / 字号下拉（写 cell.fontFamily / cell.fontSize，作用于选区） */}
            <select value={getCell(active.r, active.c).fontFamily || ''} onChange={e => setCellFmtRange({ fontFamily: e.target.value || undefined })}
              className="text-xs px-1 py-1 rounded border max-w-[92px]" title={tf('sheet.fontFamily', '字体')}
              style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }}>
              <option value="">{tf('sheet.fontDefault', '默认字体')}</option>
              {['微软雅黑', '宋体', '黑体', '楷体', 'Arial', 'Times New Roman', 'Consolas'].map(f => <option key={f} value={f}>{f}</option>)}
            </select>
            {/* 字号下拉：中文语言显示 MS Excel 中文字号（初号～八号，值为 px），英文显示数值 */}
            <select value={getCell(active.r, active.c).fontSize ? String(getCell(active.r, active.c).fontSize) : ''} onChange={e => setCellFmtRange({ fontSize: e.target.value ? Number(e.target.value) : undefined })}
              className="text-xs px-1 py-1 rounded border w-[74px]" title={tf('sheet.fontSize', '字号')}
              style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }}>
              <option value="">{tf('sheet.sizeDefault', '字号')}</option>
              {(lang === 'zh'
                ? CN_FONT_SIZES.map(s => ({ v: s.px, label: `${s.name} ${s.px}` }))
                : [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48].map(s => ({ v: s, label: String(s) }))
              ).map(o => <option key={o.v} value={o.v}>{o.label}</option>)}
              {/* 当前字号不在预置列表时补一项，保证回显 */}
              {(() => { const cur = getCell(active.r, active.c).fontSize; if (!cur) return null; const inList = lang === 'zh' ? CN_FONT_SIZES.some(s => s.px === cur) : [8,9,10,11,12,14,16,18,20,24,28,36,48].includes(cur); return inList ? null : <option value={cur}>{cur}</option> })()}
            </select>
            <RibbonButton icon="🧹" label={tf('sheet.clearFormat', '清除格式')} onClick={() => clearSelectionFormat()} title={tf('sheet.clearFormatTitle', '清除选区格式（保留内容）')} />
          </RibbonGroup>
          <RibbonGroup label={tf('sheet.border', '边框')}>
            <RibbonButton icon="▫" label={tf('sheet.borderThin', '细线')} onClick={() => setCellFmtRange({ border: 'thin', borderColor: '#000000' })} title={tf('sheet.borderThin', '细线边框')} />
            <RibbonButton icon="▣" label={tf('sheet.borderMedium', '中线')} onClick={() => setCellFmtRange({ border: 'medium', borderColor: '#000000' })} title={tf('sheet.borderMedium', '中线边框')} />
            <RibbonButton icon="▪" label={tf('sheet.borderThick', '粗线')} onClick={() => setCellFmtRange({ border: 'thick', borderColor: '#000000' })} title={tf('sheet.borderThick', '粗线边框')} />
            <RibbonButton icon="✕" label={tf('sheet.borderNone', '无')} onClick={() => setCellFmtRange({ border: 'none' })} title={tf('sheet.borderNone', '清除边框')} />
            <div className="relative">
              <RibbonButton icon="🖌" label={tf('sheet.borderColor', '边框色')} onClick={() => { closeAllPanels(); setColorMode('border'); setShowColorPopup(true) }} />
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('sheet.alignment')}>
            {/* 对齐作用于整个选区（修复只对单个活动单元格生效的问题） */}
            <RibbonButton icon="⬅" label={t('sheet.alignLeft')} onClick={() => setCellFmtRange({ align: 'left' })} active={getCell(active.r, active.c).align === 'left'} />
            <RibbonButton icon="⬌" label={t('sheet.alignCenter')} onClick={() => setCellFmtRange({ align: 'center' })} active={getCell(active.r, active.c).align === 'center'} />
            <RibbonButton icon="➡" label={t('sheet.alignRight')} onClick={() => setCellFmtRange({ align: 'right' })} active={getCell(active.r, active.c).align === 'right'} />
            {/* 垂直对齐（顶/中/底）与自动换行（写 cell.valign / cell.wrap） */}
            <RibbonButton icon="⤒" label={tf('sheet.valignTop', '顶对齐')} onClick={() => setCellFmtRange({ valign: 'top' })} active={getCell(active.r, active.c).valign === 'top'} />
            <RibbonButton icon="⇕" label={tf('sheet.valignMiddle', '垂直居中')} onClick={() => setCellFmtRange({ valign: 'middle' })} active={getCell(active.r, active.c).valign === 'middle'} />
            <RibbonButton icon="⤓" label={tf('sheet.valignBottom', '底对齐')} onClick={() => setCellFmtRange({ valign: 'bottom' })} active={getCell(active.r, active.c).valign === 'bottom'} />
            <RibbonButton icon="⏎" label={tf('sheet.wrapText', '换行')} onClick={() => setCellFmtRange({ wrap: !getCell(active.r, active.c).wrap })} active={!!getCell(active.r, active.c).wrap} title={tf('sheet.wrapTextTitle', '自动换行')} />
          </RibbonGroup>
          <RibbonGroup label={tf('sheet.merge', '合并')}>
            <RibbonButton icon="⊟" label={tf('sheet.mergeCenter', '合并居中')} onClick={async () => {
              const range = await askText(tf('sheet.mergePrompt', '输入合并范围 (如 A1:B2):'), `${colName(active.c)}${active.r + 1}:${colName(active.c + 1)}${active.r + 2}`)
              if (!range) return
              const m = range.match(/([A-Z]+)(\d+):([A-Z]+)(\d+)/)
              if (m) {
                const c1 = m[1].length === 1 ? m[1].charCodeAt(0) - 65 : (m[1].charCodeAt(0) - 65) * 26 + (m[1].charCodeAt(1) - 65) - 26
                const r1 = parseInt(m[2]) - 1
                const c2 = m[3].length === 1 ? m[3].charCodeAt(0) - 65 : (m[3].charCodeAt(0) - 65) * 26 + (m[3].charCodeAt(1) - 65) - 26
                const r2 = parseInt(m[4]) - 1
                mergeCells(r1, c1, r2, c2)
              }
            }} title={tf('sheet.mergeTitle', '合并单元格')} />
            <RibbonButton icon="⊞" label={tf('sheet.split', '拆分')} onClick={() => splitCell(active.r, active.c)} active={isMerged(active.r, active.c)} title={tf('sheet.splitTitle', '拆分单元格')} />
          </RibbonGroup>
          <RibbonGroup label={t('sheet.number')}>
            {/* 数字格式下拉：只改格式不改值；token 与后端 io.go fmtToken/numFmtFromToken 对应 */}
            <select value={getCell(active.r, active.c).fmt || ''} onChange={e => setCellFmtRange({ fmt: e.target.value || undefined })}
              className="text-xs px-1 py-1 rounded border w-[98px]" title={tf('sheet.numFmt', '数字格式')}
              style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }}>
              <option value="">{tf('sheet.fmtGeneral', '常规')}</option>
              <option value="int">{tf('sheet.fmtInt', '整数')}</option>
              <option value="thousands">{tf('sheet.fmtThousands', '千分位')}</option>
              <option value="thousands2">{tf('sheet.fmtThousands2', '千分位2')}</option>
              <option value="0.00">0.00</option>
              <option value="percent">{t('sheet.percent')}</option>
              <option value="percent2">{tf('sheet.fmtPercent2', '百分比2')}</option>
              <option value="currency">{tf('sheet.fmtCurrency', '货币')}</option>
              <option value="date">{tf('sheet.fmtDate', '日期')}</option>
            </select>
            {/* 设置单元格格式对话框入口（对齐 MS Excel 数字组右下角启动器） */}
            <RibbonButton icon="⌸" label={tf('sheet.formatCells', '设置单元格格式')} onClick={() => {
              const cell = getCell(active.r, active.c)
              setFmtDialog({ token: cell.fmt, sample: cell.value ?? '', wrap: !!cell.wrap })
            }} title={tf('sheet.formatCellsTitle', '设置单元格数字格式（数值/货币/百分比/日期，含小数位与千位分隔符）')} />
            {/* 自动求和 Σ：对选区或活动列上方连续数字区域写真公式 =SUM(...) */}
            <RibbonButton icon="Σ" label={tf('sheet.autoSum', '求和')} onClick={() => insertAutoSum()} title={tf('sheet.autoSumTitle', '对上方连续数字区域或选区写入 =SUM 公式')} />
          </RibbonGroup>
          <RibbonGroup label={t('sheet.cellOps')}>
            <RibbonButton icon="↧+" label={t('sheet.addRow')} onClick={() => setRows(r => r + 1)} />
            <RibbonButton icon="↦+" label={t('sheet.addColumn')} onClick={() => setCols(c => c + 1)} />
            {/* 在活动位置插入/删除行列（复用既有 insert/delete 逻辑，含合并/样式迁移） */}
            <RibbonButton icon="⤵" label={tf('sheet.insertRow', '插入行')} onClick={() => insertRows(active.r, 1)} title={tf('sheet.insertRowAt', '在当前行上方插入')} />
            <RibbonButton icon="⤴" label={tf('sheet.deleteRow', '删除行')} onClick={() => deleteRows(active.r, 1)} title={tf('sheet.deleteRowAt', '删除当前行')} />
            <RibbonButton icon="⇥" label={tf('sheet.insertCol', '插入列')} onClick={() => insertCols(active.c, 1)} title={tf('sheet.insertColAt', '在当前列左侧插入')} />
            <RibbonButton icon="⇤" label={tf('sheet.deleteCol', '删除列')} onClick={() => deleteCols(active.c, 1)} title={tf('sheet.deleteColAt', '删除当前列')} />
          </RibbonGroup>
        </>)}
        {ribbonTab === 'insert' && (<>
          <RibbonGroup label={t('sheet.chart')}>
            <div className="relative">
              <RibbonButton icon="📊" label={t('sheet.chart')} data-testid="sheet-btn-chart" onClick={() => openPanel('chart')} />
              {showChartPanel && (
                <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', zIndex: 50, maxHeight: '60vh', overflowY: 'auto' }}>
                  {/* round61：12 种图表类型（对齐 Excel 插入图表库；数据取当前选区） */}
                  {CHART_TYPES.map(g => (
                    <div key={g.group} className="mb-1">
                      <div className="px-2 pt-1.5 pb-0.5 text-[10px] opacity-50">{g.group}</div>
                      <div className="grid grid-cols-3 gap-1 px-1 pb-1">
                        {g.items.map(it => (
                          <button key={it.type} onClick={() => { addChart(it.type); setShowChartPanel(false) }}
                            data-testid={`insert-chart-${it.type}`}
                            className="flex flex-col items-center gap-1 p-2 rounded-md transition-colors hover:bg-slate-100" style={{ minWidth: 76 }}>
                            <span style={{ fontSize: '18px' }}>{it.icon}</span>
                            <span style={{ fontSize: '10px', color: 'var(--color-text-secondary)' }}>{it.name}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                  <div className="px-3 py-1.5 text-[10px] opacity-50 border-t" style={{ borderColor: 'var(--color-border)' }}>{tf('sheet.chartFromSelection', '数据取自当前选区（或活动列的连续数值）')}</div>
                </div>
              )}
            </div>
          </RibbonGroup>
          <RibbonGroup label={tf('sheet.formControls', '窗体控件')}>
            {([
              ['button', '⬜', '按钮', '插入按钮（可指定宏）'],
              ['checkbox', '☑', '复选框', '插入复选框（可链接单元格）'],
              ['optionbutton', '◉', '选项按钮', '插入选项按钮（同组互斥）'],
              ['combobox', '▾', '组合框', '插入下拉组合框'],
              ['listbox', '▤', '列表框', '插入列表框'],
              ['spinbutton', '⇅', '微调项', '插入数值微调按钮'],
              ['togglebutton', '⏺', '切换按钮', '插入切换按钮'],
              ['label', 'A', '标签', '插入文本标签'],
            ] as [ControlType, string, string, string][]).map(([tp, ic, lb, ti]) => (
              <RibbonButton key={tp} icon={ic} label={tf('sheet.ctl_' + tp, lb)} title={tf('sheet.ctl_' + tp + 'Title', ti)} onClick={() => addControl(tp)} data-testid={`insert-control-${tp}`} />
            ))}
          </RibbonGroup>
          <RibbonGroup label={t('sheet.shapes')}>
            <div className="relative">
              <RibbonButton icon="▭" label={t('sheet.shapes')} onClick={() => openPanel('shape')} />
              {showShapePanel && (
                <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', zIndex: 50 }}>
                  <div className="grid grid-cols-4 gap-2">
                    {[{i:'▭',n:t('doc.shape.rect')},{i:'▢',n:t('doc.shape.rounded')},{i:'⬭',n:t('doc.shape.ellipse')},{i:'△',n:t('doc.shape.triangle')},
                     {i:'◇',n:t('doc.shape.diamond')},{i:'→',n:t('doc.shape.arrow')},{i:'★',n:t('doc.shape.star')},{i:'♥',n:t('doc.shape.heart')}].map(s => (
                      <button key={s.n} onClick={() => { const cur = getCell(active.r, active.c).value; if (cur) { alert(tf('sheet.cellNotEmpty', '当前单元格已有数据，请先选中空单元格')); return } setCell(active.r, active.c, s.i); setShowShapePanel(false) }} className="flex flex-col items-center gap-1 p-2 rounded-md transition-colors hover:bg-slate-100" style={{ minWidth: 56 }}>
                        <span style={{ fontSize: '20px' }}>{s.i}</span>
                        <span style={{ fontSize: '10px', color: 'var(--color-text-secondary)' }}>{s.n}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('sheet.illustration')}>
            {/* round60：插入图片下拉 —— 此设备… / 图标库 / 剪贴板（对齐 Excel 插入→插图） */}
            <div className="relative">
              <RibbonButton icon="🖼" label={t('sheet.image')} data-testid="sheet-btn-image" onClick={() => setShowPicInsertPanel(v => !v)} title={tf('sheet.imageTitle', '插入浮动图片（锚定当前单元格）')} />
              {showPicInsertPanel && (
                <div className="absolute top-full ribbon-popup ribbon-popup_compact" style={{ left: 0, right: 'auto', zIndex: 50 }}>
                  <button onClick={() => { setShowPicInsertPanel(false); pickPicFile(insertPicFile, true) }} data-testid="pic-insert-device"
                    className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>💻 {tf('sheet.picInsertDevice', '此设备…')}</button>
                  <button onClick={() => { setShowPicInsertPanel(false); setIconLibOpen(true) }} data-testid="pic-insert-icons"
                    className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>🧩 {tf('sheet.picInsertIcons', '图标库')}</button>
                  <button onClick={() => { setShowPicInsertPanel(false); pasteSystemImage() }} data-testid="pic-insert-clipboard"
                    className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>📋 {tf('sheet.picInsertClipboard', '来自剪贴板')}</button>
                </div>
              )}
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('sheet.function')}>
            <div className="relative">
              <RibbonButton icon="ƒx" label={t('sheet.function')} onClick={() => openPanel('func')} />
              {showFuncPanel && (
                <div className="absolute top-full right-0 ribbon-popup ribbon-popup_compact" style={{ minWidth: 160, zIndex: 50 }}>
                  {/* 写真公式（=SUM/…），由公式引擎求值，不再写静态值 */}
                  <button onClick={() => applySheetFunc('SUM')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.sum')}</button>
                  <button onClick={() => applySheetFunc('AVERAGE')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.average')}</button>
                  <button onClick={() => applySheetFunc('COUNT')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.count')}</button>
                  <button onClick={() => applySheetFunc('MAX')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.max')}</button>
                  <button onClick={() => applySheetFunc('MIN')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.min')}</button>
                </div>
              )}
            </div>
          </RibbonGroup>
        </>)}
        {ribbonTab === 'picture' && (
          <PictureRibbon
            pics={curPics.filter(p => selPics.includes(p.id))}
            allCount={curPics.length}
            geom={picGeom}
            onCommand={picCommand}
            onPatch={patchSelPics}
            onSize={picSetSize}
            onRot={picSetRot}
          />
        )}
        {ribbonTab === 'chart' && (
          <ChartRibbon
            charts={curCharts.filter(c => selPics.includes(c.id))}
            onCommand={chartCommand}
          />
        )}
        {ribbonTab === 'data' && (<>
          <RibbonGroup label={t('sheet.sortFilter')}>
            <RibbonButton icon="↑" label={t('sheet.sortAsc')} onClick={() => quickSort(true)} title={tf('sheet.sortAscTitle', '按当前列升序（保留样式）')} />
            <RibbonButton icon="↓" label={t('sheet.sortDesc')} onClick={() => quickSort(false)} title={tf('sheet.sortDescTitle', '按当前列降序（保留样式）')} />
            {/* 自动筛选：开启后列头出现筛选下拉（值列表多选，对齐 MS Excel） */}
            <RibbonButton icon="🔍" label={t('sheet.filter')} onClick={() => toggleAutoFilter()} active={!!autoFilter} title={tf('sheet.filterToggleTitle', '切换自动筛选（列头出现下拉箭头）')} />
            {/* MS Office 风格多级排序对话框 */}
            <RibbonButton icon="⇅" label={t('sheet.customSort')} onClick={() => {
              setSortDialog({ levels: [{ col: active.c, asc: true }], hasHeader: true })
            }} title={t('sheet.customSortTitle')} />
            <RibbonButton icon="🖽" label={t('sheet.clearFilter')} onClick={() => { clearAllFilters(); setFilterMenuCol(null) }} disabled={!anyFilterActive} title={t('sheet.clearFilterTitle')} />
            <RibbonButton icon="🔂" label={t('sheet.reapply')} onClick={() => { if (lastCondRef.current) lastCondRef.current(); else alert(tf('sheet.reapplyNone', '还没有可重放的条件格式')) }} title={t('sheet.reapplyTitle')} />
          </RibbonGroup>
          {/* MS Office 风格数据工具 */}
          <RibbonGroup label={t('sheet.dataTools')}>
            <div className="relative">
              <RibbonButton icon="✓" label={t('sheet.dataValidation')} onClick={() => openPanel('valid')} />
              {showValidPanel && (
                <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', zIndex: 50 }}>
                  <div className="text-[10px] font-bold mb-2" style={{ color: 'var(--color-text-muted)' }}>{t('sheet.dropdownOptions')}</div>
                  <input type="text" placeholder={t('sheet.dropdownPlaceholder')} value={validList} onChange={e => setValidList(e.target.value)} className="text-xs mb-2" style={{ width: 200 }} />
                  <button onClick={applyValidation} className="btn btn-primary btn-sm w-full">{t('sheet.apply')}</button>
                  <button onClick={clearValidation} className="btn btn-sm w-full mt-1" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }}>{tf('sheet.validClear', '清除选区验证')}</button>
                </div>
              )}
            </div>
            <RibbonButton icon="🔢" label={t('sheet.textToColumns')} onClick={() => { const v = getCell(active.r, active.c).value; if (v) { pushHistory(); const parts = v.split(/[\s,;\t]+/); const nd = { ...data }; parts.forEach((p, i) => { const k = `${active.r}-${active.c + i}`; nd[k] = { ...(nd[k] || { value: '' }), value: p } }); setData(nd) } }} title={t('sheet.textToColumnsTitle')} />
            <RibbonButton icon="🔗" label={t('sheet.removeDup')} onClick={() => { pushHistory(); const seen = new Set<string>(); const newData: Record<string, Cell> = {}; for (let r = 0; r < rows; r++) { const v = getCell(r, active.c).value; if (v) { if (seen.has(v)) continue; seen.add(v) } for (let c = 0; c < cols; c++) { const cell = getCell(r, c); if (cell.value) newData[`${r}-${c}`] = cell } } setData(newData) }} title={t('sheet.removeDupTitle')} />
            <RibbonButton icon="📉" label={t('sheet.whatIf')} onClick={async () => { const v = await askText(tf('sheet.whatIfPrompt', '输入公式（如 =SUM(A1:A5)*2）：'), '='); if (v && v.startsWith('=')) { setCell(active.r, active.c, String(evalFormula(v, data))) } }} title={t('sheet.whatIfTitle')} />
            <RibbonButton icon="🔮" label={t('sheet.forecast')} onClick={forecastTrend} title={tf('sheet.forecastTitle2', '按活动列线性趋势续写 5 行')} />
            <RibbonButton icon="📊" label={t('sheet.group')} onClick={groupRows} active={rowGroups.length > 0} title={tf('sheet.groupTitle2', '将选中行创建为可折叠分组')} />
            <RibbonButton icon="⊟" label={t("sheet.ungroup")} onClick={ungroupRows} disabled={!rowGroups.length} title={t('sheet.ungroupTitle')} />
          </RibbonGroup>
          {/* MS Office 风格获取和转换数据 */}
          <RibbonGroup label={t('sheet.getTransform')}>
            <RibbonButton icon="📥" label={t('sheet.fromWeb')} onClick={async () => { const url = await askText('URL:'); if (url) { fetch(url).then(r => r.text()).then(text => { text.split('\n').slice(0, rows).forEach((line, r) => { line.split(/\t|,/).slice(0, cols).forEach((v, c) => setCell(r, c, v.trim())) }) }).catch(e => alert(e.message)) } }} title={t('sheet.fromWebTitle')} />
            <RibbonButton icon="📄" label={t('sheet.fromText')} onClick={() => { const input = document.createElement('input'); input.type='file'; input.accept='.txt'; input.onchange = async () => { const f = input.files?.[0]; if (!f) return; const text = await f.text(); text.split('\n').slice(0, rows).forEach((line, r) => { line.split(/\t|,|\s+/).slice(0, cols).forEach((v, c) => setCell(r, c, v.trim())) }) }; input.click() }} title={t('sheet.fromTextTitle')} />
            <RibbonButton icon="🗂" label={t('sheet.fromCsv')} onClick={() => {
              const input = document.createElement('input')
              input.type = 'file'
              input.accept = '.csv'
              input.onchange = async () => {
                const file = input.files?.[0]
                if (!file) return
                const text = await file.text()
                const lines = text.split('\n').filter(Boolean)
                lines.forEach((line, r) => {
                  const cells = line.split(',')
                  cells.forEach((val, c) => setCell(r, c, val.trim()))
                })
              }
              input.click()
            }} title={t('sheet.fromCsvTitle')} />
            <RibbonButton icon="🔄" label={t('sheet.refresh')} onClick={() => recalcAll()} title={tf('sheet.refreshRecalc', '重新计算全部公式')} />
          </RibbonGroup>
          <RibbonGroup label={t('sheet.conditionalFormat')}>
            <div className="relative">
              <RibbonButton icon="🎨" label={t('sheet.conditionalFormat')} onClick={() => openPanel('cond')} />
              {showCondPanel && (
                <div className="absolute top-full right-0 ribbon-popup ribbon-popup_compact" style={{ minWidth: 160, zIndex: 50 }}>
                  <button onClick={() => applyCond('aboveAvg')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.aboveAvg')}</button>
                  <button onClick={() => applyCond('belowAvg')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.belowAvg')}</button>
                  <button onClick={() => applyCond('top10')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.top10')}</button>
                  <button onClick={() => applyCond('dataBar')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.dataBar')}</button>
                  <button onClick={() => applyCond('colorScale')} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>{t('sheet.colorScale')}</button>
                </div>
              )}
            </div>
          </RibbonGroup>
        </>)}
        {ribbonTab === 'view' && (<>
          <RibbonGroup label={t('sheet.zoom')}>
            <RibbonButton icon="−" label={t('sheet.zoomOut')} onClick={() => setZoom(Math.max(50, zoom - 25))} />
            <div className="flex flex-col items-center px-2"><span style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text)' }}>{zoom}%</span></div>
            <RibbonButton icon="+" label={t('sheet.zoomIn')} onClick={() => setZoom(Math.min(150, zoom + 25))} />
            <RibbonButton icon="▮" label="100%" onClick={() => setZoom(100)} />
          </RibbonGroup>
          {/* MS Office 风格窗口 */}
          <RibbonGroup label={t('sheet.window')}>
            {/* round54：冻结窗格下拉菜单（对齐 MS Excel 视图→冻结窗格）——
                此前只有「冻结到活动格」一个隐晦入口，用户反馈"缺少锁定标题"。
                现提供 冻结首行/冻结首列/冻结到当前格/取消冻结 四个明确选项；
                冻结渲染为真实 sticky（行/列/角格），保存 xlsx 持久化为 freeze 锚点。 */}
            <div className="relative">
              <RibbonButton icon="📌" label={frozen ? t('sheet.unfreeze') : t('sheet.freezePanes')} onClick={() => openPanel('freeze')} active={frozen || showFreezePanel} title={tf('sheet.freezeTitle2', '冻结标题行/列（锁定窗格）')} />
              {showFreezePanel && (
                <div className="absolute top-full right-0 ribbon-popup ribbon-popup_compact" style={{ minWidth: 150, zIndex: 50 }}>
                  <button onClick={() => { closeAllPanels(); const next = { r: 1, c: 0 }; setFreezeAt(next); setSheetFreeze(m => ({ ...m, [activeId]: `${colName(next.c)}${next.r + 1}` })) }} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>🔒 {tf('sheet.freezeTopRow', '冻结首行')}</button>
                  <button onClick={() => { closeAllPanels(); const next = { r: 0, c: 1 }; setFreezeAt(next); setSheetFreeze(m => ({ ...m, [activeId]: `${colName(next.c)}${next.r + 1}` })) }} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>🔒 {tf('sheet.freezeFirstCol', '冻结首列')}</button>
                  <button onClick={() => { closeAllPanels(); const next = { r: active.r, c: active.c }; setFreezeAt(next); setSheetFreeze(m => ({ ...m, [activeId]: `${colName(next.c)}${next.r + 1}` })) }} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>📌 {tf('sheet.freezeAtActive', `冻结到当前格（${colName(active.c)}${active.r + 1} 上方/左侧）`)}</button>
                  <button onClick={() => { closeAllPanels(); setFreezeAt(null); setSheetFreeze(m => ({ ...m, [activeId]: '' })) }} className="flex w-full text-left px-3 py-1.5 text-xs gap-2 transition-colors hover:bg-slate-100" style={{ color: 'var(--color-text)' }}>🔓 {t('sheet.unfreeze')}</button>
                </div>
              )}
            </div>
            <RibbonButton icon="🪟" label={t('sheet.newWindow')} onClick={() => { const go = (window as any).go?.main?.App; if (go?.NewWindow) go.NewWindow(); else if ((window as any).runtime?.WindowNew) (window as any).runtime.WindowNew() }} title={t('sheet.newWindowTitle')} />
          </RibbonGroup>
          {/* MS Office 风格显示 */}
          <RibbonGroup label={t('sheet.show')}>
            <RibbonButton icon="📐" label={t('sheet.gridlines')} onClick={() => setShowGrid(!showGrid)} active={showGrid} title={t('sheet.gridlinesTitle')} />
            <RibbonButton icon="🔤" label={t('sheet.headings')} onClick={() => setShowHeadings(!showHeadings)} active={showHeadings} title={t('sheet.headingsTitle')} />
            <RibbonButton icon="📊" label={t('sheet.formulaBar')} onClick={() => setShowFormulaBar(!showFormulaBar)} active={showFormulaBar} title={t('sheet.formulaBarTitle')} />
          </RibbonGroup>
          <RibbonGroup label={tf('sheet.macroGroup', '宏')}>
            <RibbonButton icon="⚙️" label={tf('sheet.macro', '宏')} onClick={() => setMacroOpen(true)} title={tf('sheet.macroTitle', '编辑并运行 JS 宏（自动化重复操作）')} />
          </RibbonGroup>
          {/* MS Office 风格工作簿视图 */}
          <RibbonGroup label={t('sheet.workbookViews')}>
            <RibbonButton icon="📄" label={t('sheet.normal')} onClick={() => { setViewMode('normal'); setZoom(100) }} active={viewMode === 'normal'} title={t('sheet.normalTitle')} />
            <RibbonButton icon="🖨" label={t('sheet.pageBreakPreview')} onClick={() => setViewMode(viewMode === 'pageBreak' ? 'normal' : 'pageBreak')} active={viewMode === 'pageBreak'} title={tf('sheet.pageBreakTitle2', '显示分页参考线（虚线为打印分页位置）')} />
            <RibbonButton icon="📐" label={t('sheet.pageLayout')} onClick={() => setViewMode(viewMode === 'pageLayout' ? 'normal' : 'pageLayout')} active={viewMode === 'pageLayout'} title={tf('sheet.pageLayoutTitle2', '页面布局视图（页边距参考线）')} />
            <RibbonButton icon="⚙️" label={t("sheet.customViews")} onClick={async () => {
              // 自定义视图：把当前视图状态存为命名视图，可随时恢复
              const name = await askText(tf('sheet.viewSavePrompt', '输入视图名称保存当前视图（已有：' + (customViewNames.join(', ') || '无') + '）：'))
              if (!name) return
              const views = JSON.parse(localStorage.getItem('sam-xlsx-views') || '{}')
              views[name] = { zoom, showGrid, showHeadings, showFormulaBar, freezeAt, viewMode }
              localStorage.setItem('sam-xlsx-views', JSON.stringify(views))
              const names = Object.keys(views)
              setCustomViewNames(names)
              const load = await askText(tf('sheet.viewLoadPrompt', '输入要恢复的视图名称（留空取消）：'), name)
              if (load && views[load]) {
                const v = views[load]
                setZoom(v.zoom); setShowGrid(v.showGrid); setShowHeadings(v.showHeadings); setShowFormulaBar(v.showFormulaBar)
                setFreezeAt(v.freezeAt || null); setViewMode(v.viewMode || 'normal')
              }
            }} active={customViewNames.length > 0} title={t('sheet.customViewsTitle')} />
          </RibbonGroup>
          {/* MS Office 风格打印 */}
          <RibbonGroup label={t('print.title')}>
            <RibbonButton icon="🖨" label={t('doc.printPreview')} onClick={() => {
              // round56：选区打印快照 —— 单格不算选区（MS Excel 同款判定）
              const r1 = Math.min(selection.r1, selection.r2), r2 = Math.max(selection.r1, selection.r2)
              const c1 = Math.min(selection.c1, selection.c2), c2 = Math.max(selection.c1, selection.c2)
              let html: string | null = null
              if (selection.mode !== 'cell' || r1 !== r2 || c1 !== c2) {
                const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                let tb = '<table style="border-collapse:collapse;font-size:11px;color:#000">'
                for (let r = r1; r <= r2; r++) {
                  tb += '<tr>'
                  for (let c = c1; c <= c2; c++) {
                    const cell = getCell(r, c)
                    if (cell.hiddenBy) continue
                    const mr = cell.mergeRange
                    const span = mr ? ` rowspan="${mr.rowSpan}" colspan="${mr.colSpan}"` : ''
                    const st = [
                      cell.bg ? `background:${cell.bg}` : '',
                      cell.color ? `color:${cell.color}` : '',
                      cell.bold ? 'font-weight:700' : '',
                      cell.italic ? 'font-style:italic' : '',
                      cell.under ? 'text-decoration:underline' : '',
                      `text-align:${cell.align || (mr ? 'center' : 'left')}`,
                      'padding:2px 6px',
                      'border:1px solid #000',
                      'white-space:nowrap',
                    ].filter(Boolean).join(';')
                    tb += `<td${span} style="${st}">${esc(String(fmtDisplay(cell) ?? ''))}</td>`
                  }
                  tb += '</tr>'
                }
                tb += '</table>'
                html = tb
              }
              setPrintSelectionHTML(html)
              setPrintDialogOpen(true)
            }} data-testid="excel-print-btn" title={t('print.title')} />
          <RibbonButton icon="📄" label={t('view.pageBreakPreview')} onClick={() => setPbViewMode('pages')} data-testid="excel-pages-btn" title={t('view.pageBreakPreview')} /></RibbonGroup>
        </>)}
      </div>
      )}

      {/* 打印对话框 */}
      <PrintDialog
        open={printDialogOpen}
        onClose={() => setPrintDialogOpen(false)}
        editorType="excel"
        selectionPrintHTML={printSelectionHTML}
        printSelector="table"
        excelTitleRows={sheetPrintTitles[activeId] || 0}
        renderPrint={(settings) => settings.perPage > 1 ? buildExcelPrintView(settings) : null}
        renderPreview={(settings) => buildExcelPrintView(settings)}
      />

      {/* round57：分页预览视图 —— 覆盖层（常驻 display 切换） */}
      <div
        key="sheet-pages-view"
        style={{
          display: pbViewMode === 'pages' ? 'flex' : 'none',
          position: 'fixed', inset: 0, zIndex: 60, background: 'var(--color-bg)',
          flexDirection: 'column',
        }}
        data-testid="excel-pages-view"
      >
        <div className="flex items-center justify-between px-4 py-2 border-b" style={{ borderColor: 'var(--color-border)', background: 'var(--color-surface)' }}>
          <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>📄 {t('view.pageBreakPreview')}</span>
          <button
            data-testid="excel-pages-back"
            onClick={() => setPbViewMode('edit')}
            className="px-3 py-1.5 text-xs rounded-md font-medium"
            style={{ background: 'var(--color-primary)', color: 'white' }}
          >← {t('view.backToEdit')}</button>
        </div>
        <div className="flex-1 overflow-y-auto p-6 flex justify-center" data-testid="excel-pages-wrap">
          {buildExcelPrintView({ paperSize: 'A4', orientation: 'portrait', margins: { top: 20, bottom: 20, left: 18, right: 18 }, printTitle: true, printTitleRows: sheetPrintTitles[activeId] || 1, printGridlines: false, pageRange: 'all', perPage: 1, copies: 1, scale: 100, scaleFit: 'actual' } as any)}
        </div>
      </div>
      {/* 公式栏 */}
      {showFormulaBar && (
      <div className="px-3 py-1.5 flex items-center gap-2 flex-shrink-0 text-xs" style={{ background: 'var(--color-surface)', borderBottom: '1px solid var(--color-border)' }}>
        <div className="font-mono font-semibold px-2 py-0.5 rounded" style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)', minWidth: '50px', textAlign: 'center' }}>{selToRef(selection)}{extraAreas.length ? ` +${extraAreas.length}` : ''}</div>
        <span style={{ color: 'var(--color-text-muted)' }}>fx</span>
        {(() => {
          const ac = active ? getCell(active.r, active.c) : ({ value: '' } as Cell)
          const editingHere = !!(editCell && active && editCell.r === active.r && editCell.c === active.c)
          const display = editingHere ? editCell!.buf : (ac.formula || ac.value)
          return (
            <input
              ref={fbInputRef}
              data-testid="formula-bar-input"
              value={display}
              onFocus={() => { setFormulaBarFocused(true); if (editCell) editViaRef.current = 'bar' }}
              onBlur={() => setFormulaBarFocused(false)}
              onChange={e => {
                const v = e.target.value
                if (!active) return
                if (editingHere && editCell) { setEditCell({ ...editCell, buf: v }); return }
                // 输入形如 "=函数名(" 且括号内为空时，自动用当前/上一次选区填充引用范围
                const m = v.match(/^=\s*[A-Za-z]+\(\s*$/)
                if (m) {
                  const singleActive = selection.mode === 'cell' && selection.r1 === selection.r2 && selection.c1 === selection.c2 && selection.r1 === active.r && selection.c1 === active.c
                  const src = singleActive ? lastSelection : selection
                  const ref = selToRef(src)
                  if (ref) {
                    setCellFmt(active.r, active.c, { formula: v + ref + ')', value: '' })
                    return
                  }
                }
                if (v.startsWith('=')) {
                  setCellFmt(active.r, active.c, { formula: v, value: '' })
                } else {
                  setCellFmt(active.r, active.c, { formula: '', value: v })
                }
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (editingHere) { commitEdit({ dr: 1, dc: 0 }); return }
                  const v = (e.target as HTMLInputElement).value
                  if (!active) return
                  if (v.startsWith('=')) {
                    setCellFmt(active.r, active.c, { formula: v, value: '' })
                  } else {
                    setCellFmt(active.r, active.c, { formula: '', value: v })
                  }
                  ;(e.target as HTMLInputElement).blur()
                  focusGrid()
                } else if (e.key === 'Escape' && editingHere) {
                  e.preventDefault(); cancelEdit()
                }
              }}
              className="flex-1 border-transparent focus:border-indigo-500 px-2 py-1 rounded font-mono text-xs"
              style={{ background: 'transparent', color: ac.color || 'var(--color-text)', fontWeight: ac.bold ? 700 : 400 }}
              placeholder={t('sheet.formulaPlaceholder')}
            />
          )
        })()}
      </div>
      )}

      {/* 查找替换条（Ctrl+F 呼出；高亮匹配单元格 + 全部替换） */}
      {findBar && (
        <div className="px-3 py-1.5 flex items-center gap-2 flex-shrink-0 text-xs flex-wrap" style={{ background: 'var(--color-surface)', borderBottom: '1px solid var(--color-border)' }}>
          <span style={{ color: 'var(--color-text-muted)' }}>🔍</span>
          <input autoFocus value={findBar.find} onChange={e => setFindBar({ ...findBar, find: e.target.value })}
            placeholder={tf('sheet.findPlaceholder', '查找内容')} className="border rounded px-2 py-1"
            style={{ width: 150, background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }} />
          <span style={{ color: 'var(--color-text-muted)' }}>{findKeys.size} {tf('sheet.findMatches', '个匹配')}</span>
          <input value={findBar.replace} onChange={e => setFindBar({ ...findBar, replace: e.target.value })}
            placeholder={tf('sheet.replacePlaceholder', '替换为')} className="border rounded px-2 py-1"
            style={{ width: 150, background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }} />
          <button onClick={replaceAllMatches} className="btn btn-primary btn-sm">{tf('sheet.replaceAll', '全部替换')}</button>
          <button onClick={() => setFindBar(null)} className="btn btn-sm" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }}>{tf('sheet.findClose', '关闭')}</button>
        </div>
      )}

      {/* 表格主体（工作簿视图：分页参考线 / 页边距参考线叠加显示） */}
      {/* round54：去掉容器 padding —— sticky 阈值以 scrollport 为基准，容器 padding
          会让冻结格的 left/top 阈值与自然位置相差 pad 像素，冻结列/行整条错位 12px
          （用户报告"第一列/第一行边框错乱"的组成部分）。表格改为贴边铺放。 */}
      <div className="flex flex-1 min-h-0" data-testid="sheet-body">
      <div className="flex-1 min-w-0 overflow-auto relative" ref={scrollRef} onDragOver={e => { e.preventDefault() }} onDrop={e => {
        e.preventDefault()
        const files = Array.from(e.dataTransfer?.files || []).filter(f => f.type.startsWith('image/') || /\.(png|jpe?g|gif|bmp|webp|svg|emf|wmf)$/i.test(f.name))
        if (files.length) files.forEach(insertPicFile)
      }} style={{ background: 'var(--color-bg-alt)', zoom: `${zoom}%`,
        ...(viewMode === 'pageBreak' ? {
          backgroundImage: 'repeating-linear-gradient(to right, transparent 0, transparent calc(7 * 80px - 1px), #f59e0b calc(7 * 80px - 1px), #f59e0b calc(7 * 80px), transparent calc(7 * 80px)), repeating-linear-gradient(to bottom, transparent 0, transparent calc(46 * 28px - 1px), #f59e0b calc(46 * 28px - 1px), #f59e0b calc(46 * 28px), transparent calc(46 * 28px))',
          backgroundRepeat: 'no-repeat',
        } : viewMode === 'pageLayout' ? {
          backgroundImage: 'linear-gradient(to right, transparent 48px, rgba(99,102,241,0.25) 48px, rgba(99,102,241,0.25) calc(100% - 48px), transparent calc(100% - 48px))',
        } : {}) }}>
        {viewMode !== 'normal' && (
          <div className="sticky top-0 left-0 z-40 inline-block px-2 py-0.5 text-[10px] rounded" style={{ background: 'rgba(245,158,11,0.9)', color: '#fff' }}>
            {viewMode === 'pageBreak' ? t('sheet.pageBreakPreview') : t('sheet.pageLayout')}
          </div>
        )}
        {/* 网格容器持有键盘焦点（Excel 模型）：方向键/回车/输入即编辑等由 onGridKeyDown 统一处理 */}
        <div className="relative" ref={gridRef} tabIndex={0} onKeyDown={onGridKeyDown} style={{ outline: 'none' }}>
          {/* round56：IME 宿主 —— 焦点落此（focusGrid），中文 insertText/输入法组合文本
              经 onChange 开启单元格编辑；ASCII keydown 已被容器处理器 preventDefault，
              不会重复入格。不可见不可点（1px、透明、tab 顺序之外）。 */}
          <input
            ref={imeHostRef}
            aria-hidden="true"
            tabIndex={-1}
            data-ime-host="1"
            onChange={e => {
              const ne = e.nativeEvent as any
              if (ne && ne.isComposing) return // 组合期间不提交，等 compositionend 后的 input
              const v = e.target.value
              e.target.value = ''
              if (!v) return
              if (editCell) return // 已在编辑：宿主不应再收文本（编辑输入框自持焦点）
              startEdit(active.r, active.c, v)
            }}
            style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, border: 'none', padding: 0, pointerEvents: 'none' }}
          />
        {/* round51（问题2）：外层去掉 borderRadius+overflow:hidden —— border-collapse 表格配
            overflow:hidden 会把表格四周 1px 边框裁掉（尤其左上角行列标头交汇处），
            用户看起来就像"行列标头没有边框"。圆角效果由外层 boxShadow 自然勾勒。 */}
        {/* round69（用户报告"第一列无法调整宽度"）：必须用 table-layout:fixed ——
            默认 auto 布局下，单元格内 nowrap 文本（overflow:hidden 不改变固有最小宽度）
            会撑大列的最小内容宽度，声明的列宽（width/minWidth）被无视：长文本列实际
            渲染宽度远大于 colWidths，拖拽列宽只在已声明值上加减，只要没超过内容固有
            最小宽度，视觉上就纹丝不动。fixed 布局按表头声明的列宽为准（与 Excel 一致，
            超长文本由 span 的 overflow:hidden + ellipsis 裁切），宽度值即最终渲染宽度。
            width 用 fit-content：表格总宽 = 各列宽之和（改列宽/增删列时自动重算），
            列宽之和超过容器时父级 overflow-auto 照常横向滚动，不会被拉伸或挤压。 */}
        <table className="border-collapse text-sm select-none" style={{ background: '#ffffff', boxShadow: 'var(--shadow-sm)', tableLayout: 'fixed', width: 'fit-content' }}>
          {/* round69：列宽同时用 colgroup 固化 —— fixed 布局默认按首行单元格推断列宽，
              隐藏行列标头时首行可能是跨列合并的标题格，会按跨列把列宽均分导致错乱；
              colgroup 始终按真实列宽逐列声明，与表头宽度一致。 */}
          <colgroup>
            {showHeadings && <col className="w-10 sm:w-12" />}
            {Array.from({ length: cols }).map((_, c) => (
              <col key={c} style={{ width: `${curColWidths[c] || 80}px` }} />
            ))}
          </colgroup>
          {showHeadings && (
          <thead>
            <tr>
              {/* round51（问题2）：左上角行列标头交汇格。边框原用 --color-border(#e2e8f0)，
                  浅色背景(#f1f5f9)上几乎不可见，用户报告"看不到边框"。改用专门的表头边框色
                  --color-heading-border（更深一档），与 Excel 行列标头一致的有感边框。
                  round54：列冻结时角格还需 sticky left:0（水平滚动时与行标头列一起钉住），
                  并用 inset 阴影画边（sticky+border-collapse 的合并边框不跟随 sticky 位移）。 */}
              <th className="w-10 sm:w-12 h-8 text-xs font-medium sticky top-0 z-20" style={{ background: 'var(--color-bg-alt)', border: '1px solid var(--color-heading-border)', color: 'var(--color-text-muted)', left: frozen && freezeAt!.c > 0 ? 0 : undefined, ...(frozen && freezeAt!.c > 0 ? { boxShadow: 'inset 0 0 0 1px var(--color-heading-border)', borderColor: 'transparent' } : {}) }}></th>
              {Array.from({ length: cols }).map((_, c) => {
                const w = curColWidths[c] || 80
                const colSel = colInAnyArea(c)
                const hasColFilter = !!autoFilter && autoFilter.filters[c] !== undefined
                return (
                <th key={c}
                  className={`w-20 sm:w-24 h-8 text-xs font-medium sticky top-0 transition-colors cursor-pointer select-none`}
                  style={{ zIndex: filterMenuCol === c ? 45 : 10, background: colSel ? 'rgba(59,130,246,0.30)' : (active.c === c ? 'rgba(59,130,246,0.14)' : 'var(--color-bg-alt)'), border: '1px solid var(--color-heading-border)', color: 'var(--color-text-secondary)', width: `${w}px`, minWidth: `${w}px`,
                    // round54：列冻结时冻结列的表头随数据格一起 sticky left（否则水平滚动
                    // 时列头滑走、冻结数据列无头）。inset 阴影画边对抗 sticky+collapse 边框错位。
                    left: frozen && c < freezeAt!.c ? colLeft(c) : undefined,
                    ...(frozen && c < freezeAt!.c ? { boxShadow: 'inset 0 0 0 1px var(--color-heading-border)', borderColor: 'transparent' } : {}) }}
                  onMouseDown={e => {
                    // 右键/中键不改变列选区（Excel 行为，防止右键撤销已选列）
                    if (e.button !== 0) return
                    // 对齐 MS Excel：Ctrl+点击 追加/取消列选区（可拖拽扩展）；Shift+点击 从锚点扩展
                    if (e.ctrlKey || e.metaKey) {
                      e.preventDefault()
                      const exIdx = extraAreas.findIndex(a => a.mode === 'col' && Math.min(a.c1, a.c2) === Math.max(a.c1, a.c2) && a.c1 === c)
                      if (exIdx >= 0) setExtraAreas(arr => arr.filter((_, i) => i !== exIdx))
                      else setExtraAreas(arr => [...arr, { r1: 0, r2: rows - 1, c1: c, c2: c, mode: 'col' }])
                      colDragRef.current = { anchor: c, additive: true }
                      return
                    }
                    if (e.shiftKey) { e.preventDefault(); selectColSpan(Math.min(colAnchorRef.current, c), Math.max(colAnchorRef.current, c)); return }
                    e.preventDefault()
                    colAnchorRef.current = c
                    selectColSpan(c, c)
                    colDragRef.current = { anchor: c, additive: false }
                  }}
                  onMouseEnter={() => {
                    const d = colDragRef.current
                    if (!d) return
                    if (d.additive) updateLastExtraArea({ r1: 0, r2: rows - 1, c1: Math.min(d.anchor, c), c2: Math.max(d.anchor, c), mode: 'col' })
                    else selectColSpan(Math.min(d.anchor, c), Math.max(d.anchor, c))
                  }}
                  onContextMenu={e => {
                    // round53（问题1）：右键列标头 —— 对齐 MS Excel：该列不在选区内时
                    // 先选中整列（在选区内保留原多选），再弹列头菜单（插入/删除列等）
                    e.preventDefault()
                    if (!colInAnyArea(c)) { colAnchorRef.current = c; selectCol(c) }
                    setMenu({ x: e.clientX, y: e.clientY, r: 0, c, kind: 'col' })
                  }}
                  title={tf('sheet.selectCol', '选择整列')}>
                  {colName(c)}
                  {/* 排序方向三角（对齐 MS Excel：排序后列头显示 ▲/▼，点击可反向重排） */}
                  {sortMarks[c] !== undefined && (
                    <span className="absolute left-1 top-1/2 -translate-y-1/2 text-[10px] leading-none"
                      style={{ color: 'var(--color-primary)', fontWeight: 700, cursor: 'pointer' }}
                      title={sortMarks[c] ? tf('sheet.sortedAsc', '已升序排序，点击改为降序') : tf('sheet.sortedDesc', '已降序排序，点击改为升序')}
                      onMouseDown={e => e.stopPropagation()}
                      onClick={e => { e.stopPropagation(); quickSort(!sortMarks[c], c) }}
                    >{sortMarks[c] ? '▲' : '▼'}</span>
                  )}
                  {/* 右缘拖拽调整列宽 */}
                  <span className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize" title={tf('sheet.resizeCol', '拖拽调整列宽')}
                    onMouseDown={e => startColResize(e, c)} />
                  {/* 自动筛选下拉按钮（对齐 MS Excel 列头漏斗/箭头） */}
                  {autoFilter && (
                    <span
                      className="absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 flex items-center justify-center rounded-sm text-[9px] leading-none"
                      style={{ background: hasColFilter ? 'var(--color-primary)' : 'var(--color-surface)', color: hasColFilter ? '#fff' : 'var(--color-text-muted)', border: '1px solid var(--color-border)' }}
                      title={tf('sheet.filterMenuTitle', '筛选')}
                      onMouseDown={e => { e.stopPropagation(); e.preventDefault() }}
                      onClick={e => { e.stopPropagation(); setFilterMenuCol(filterMenuCol === c ? null : c) }}
                    >▼</span>
                  )}
                  {filterMenuCol === c && (
                    <FilterDropdown
                      values={filterValues(c)}
                      initial={hasColFilter ? autoFilter!.filters[c] : filterValues(c)}
                      labels={{
                        asc: t('sheet.sortAsc'), desc: t('sheet.sortDesc'),
                        blank: tf('sheet.filterBlank', '(空白)'), all: tf('sheet.filterSelectAll', '全选'),
                        search: tf('sheet.filterSearch', '搜索'), ok: tf('sheet.filterOk', '确定'), cancel: tf('sheet.filterCancel', '取消'),
                      }}
                      onSort={asc => { setFilterMenuCol(null); quickSort(asc, c) }}
                      onApply={keys => applyColumnFilter(c, keys)}
                      onCancel={() => setFilterMenuCol(null)}
                    />
                  )}
                </th>
                )
              })}
            </tr>
          </thead>
          )}
          <tbody>
            {Array.from({ length: rows }).map((_, r) => {
              // 分组折叠的行 / 筛选掉的行不渲染（非破坏性）
              if (collapsedRows.has(r)) return null
              if (filterHiddenRows.has(r)) return null
              const gr = groupStartOf(r)
              const isFrozenRow = frozen && r < freezeAt!.r
              const frozenTop = 32 + rowTop(r) // 表头 h-8(32px) + 上方各行实际高度
              const rowHpx = rowH(r)
              return (
              <tr key={r} style={rowHpx !== 28 ? { height: rowHpx } : undefined}>
                {showHeadings && (
                <td className={`w-10 sm:w-12 h-7 text-center text-xs transition-colors cursor-pointer select-none relative ${isFrozenRow || (frozen && freezeAt!.c > 0) ? 'sticky z-30' : ''}`}
                  style={{ background: rowInAnyArea(r) ? 'rgba(59,130,246,0.30)' : (active.r === r ? 'rgba(59,130,246,0.14)' : 'var(--color-bg-alt)'), border: '1px solid var(--color-heading-border)', color: 'var(--color-text-muted)', top: isFrozenRow ? frozenTop : undefined, left: frozen && freezeAt!.c > 0 ? 0 : undefined, height: rowHpx, ...(isFrozenRow || (frozen && freezeAt!.c > 0) ? { boxShadow: 'inset 0 0 0 1px var(--color-heading-border)', borderColor: 'transparent' } : {}) }}
                  onMouseDown={e => {
                    // 右键/中键不改变行选区（Excel 行为，防止右键撤销已选行）
                    if (e.button !== 0) return
                    // 对齐 MS Excel：Ctrl+点击 追加/取消行选区；Shift+点击 从锚点扩展；按下拖动连续多选
                    if (e.ctrlKey || e.metaKey) {
                      e.preventDefault()
                      const exIdx = extraAreas.findIndex(a => a.mode === 'row' && Math.min(a.r1, a.r2) === Math.max(a.r1, a.r2) && a.r1 === r)
                      if (exIdx >= 0) setExtraAreas(arr => arr.filter((_, i) => i !== exIdx))
                      else setExtraAreas(arr => [...arr, { r1: r, c1: 0, r2: r, c2: cols - 1, mode: 'row' }])
                      rowDragRef.current = { anchor: r, additive: true }
                      return
                    }
                    if (e.shiftKey) { e.preventDefault(); selectRowSpan(Math.min(rowAnchorRef.current, r), Math.max(rowAnchorRef.current, r)); return }
                    e.preventDefault()
                    rowAnchorRef.current = r
                    selectRowSpan(r, r)
                    rowDragRef.current = { anchor: r, additive: false }
                  }}
                  onMouseEnter={() => {
                    const d = rowDragRef.current
                    if (!d) return
                    if (d.additive) updateLastExtraArea({ r1: Math.min(d.anchor, r), c1: 0, r2: Math.max(d.anchor, r), c2: cols - 1, mode: 'row' })
                    else selectRowSpan(Math.min(d.anchor, r), Math.max(d.anchor, r))
                  }}
                  onContextMenu={e => {
                    // round53（问题1）：右键行标头 —— 对齐 MS Excel：该行不在选区内时
                    // 先选中整行（在选区内保留原多选），再弹行头菜单（插入/删除行等）
                    e.preventDefault()
                    if (!rowInAnyArea(r)) { rowAnchorRef.current = r; selectRow(r) }
                    setMenu({ x: e.clientX, y: e.clientY, r, c: 0, kind: 'row' })
                  }}
                  title={tf('sheet.selectRow', '选择整行')}>
                  {gr && (
                    <button onClick={e => { e.stopPropagation(); setRowGroups(g => g.map(x => x === gr ? { ...x, collapsed: !x.collapsed } : x)) }}
                      className="w-4 h-4 mr-0.5 rounded-sm text-[9px] leading-none inline-flex items-center justify-center"
                      style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)' }}
                      title={gr.collapsed ? tf('sheet.expandGroup', '展开分组') : tf('sheet.collapseGroup', '折叠分组')}>{gr.collapsed ? '+' : '−'}</button>
                  )}
                  {r + 1}{gr && <span className="ml-0.5 text-[8px] opacity-60">▎</span>}
                  {/* 行高拖拽调整手柄（对齐列宽右缘手柄） */}
                  <span className="absolute bottom-0 left-0 h-1.5 w-full cursor-row-resize" title={tf('sheet.resizeRow', '拖拽调整行高')}
                    onMouseDown={e => startRowResize(e, r)} />
                </td>
                )}
                {Array.from({ length: cols }).map((_, c) => {
                  const cell = getCell(r, c)
                  // 跳过被合并覆盖的单元格
                  if (cell.hiddenBy) return null
                  const isActive = active.r === r && active.c === c
                  const isEditing = editCell?.r === r && editCell?.c === c
                  const mergeRange = cell.mergeRange
                  const sel = inSelection(r, c)
                  const bw = cell.border === 'thick' ? '3px' : cell.border === 'medium' ? '2px' : cell.border === 'thin' ? '1px' : undefined
                  // round54（用户报告：缺少锁定标题/冻结后首行首列边框错乱）：
                  // 行冻结此前只对【行标头】生效 —— 数据格没有 sticky top，
                  // 冻结首行后向下滚动标题行照样滚走（用户观感=功能缺失）。
                  // 现在行/列/角格统一 sticky；跨出冻结带的合并格不冻结
                  // （sticky 会把整块合并区拽进冻结带，错乱）。
                  const isFrozenColCell = frozen && (c < freezeAt!.c) && (c + (mergeRange?.colSpan || 1) - 1 < freezeAt!.c)
                  const isFrozenRowCell = frozen && (r < freezeAt!.r) && (r + (mergeRange?.rowSpan || 1) - 1 < freezeAt!.r)
                  const isFrozenCell = isFrozenColCell || isFrozenRowCell
                  const gridOff = !showGrid
                  const cw = curColWidths[c] || 80
                  // 查找高亮：无填充色时用琥珀色底标记匹配（关闭查找条即消失）
                  const findHit = findKeys.has(`${r}-${c}`)
                  const valignMap: Record<string, string> = { top: 'top', middle: 'middle', bottom: 'bottom' }
                  // === Excel 式选区渲染（支持多区域）===
                  // 每个选中区域独立外框（2px 主色 inset shadow 拼边）；区域内浅蓝叠加；
                  // 活动格保持原底色（白/自身填充色）+ 1px 细框。
                  // 对齐 MS Excel 的两个关键修复：
                  // 1) 选区底色用「半透明蓝叠加在原填充色之上」（linear-gradient 双层背景），
                  //    不再整体替换原填充色 —— 否则带填充色的格子被选中后像被灰蓝"糊住"，
                  //    用户看起来就像"周围格子被覆盖了样式"。
                  // 2) 合并单元格的边缘判断用合并区的真实边界（锚点 + rowSpan/colSpan-1），
                  //    否则跨行/列合并格的选区外框会出现缺口（如合并格底部无边框线）。
                  const singleSel = selection.mode === 'cell' && selection.r1 === selection.r2 && selection.c1 === selection.c2 && extraAreas.length === 0
                  const mr = mergeRange
                  const mergedH = mr ? Array.from({ length: mr.rowSpan }, (_, i) => rowH(r + i)).reduce((a, b) => a + b, 0) : rowH(r)
                  const effR1 = r
                  const effR2 = r + (mr?.rowSpan || 1) - 1
                  const effC1 = c
                  const effC2 = c + (mr?.colSpan || 1) - 1
                  const shadowParts: string[] = []
                  for (const a of allAreas()) {
                    const n = normArea(a)
                    let hit = false
                    let eT = false, eB = false, eL = false, eR = false
                    if (a.mode === 'row') {
                      if (r < n.r1 || r > n.r2) continue
                      hit = true; eT = effR1 === n.r1; eB = effR2 === n.r2; eL = c === 0; eR = c === cols - 1
                    } else if (a.mode === 'col') {
                      if (c < n.c1 || c > n.c2) continue
                      hit = true; eT = r === 0; eB = effR2 === rows - 1; eL = effC1 === n.c1; eR = effC2 === n.c2
                    } else {
                      if (r < n.r1 || r > n.r2 || c < n.c1 || c > n.c2) continue
                      hit = true; eT = effR1 === n.r1; eB = effR2 === n.r2; eL = effC1 === n.c1; eR = effC2 === n.c2
                    }
                    if (!hit) continue
                    if (eT) shadowParts.push('inset 0 2px 0 0 var(--color-primary)')
                    if (eB) shadowParts.push('inset 0 -2px 0 0 var(--color-primary)')
                    if (eL) shadowParts.push('inset 2px 0 0 0 var(--color-primary)')
                    if (eR) shadowParts.push('inset -2px 0 0 0 var(--color-primary)')
                  }
                  if (isActive && sel && !singleSel) shadowParts.push('inset 0 0 0 1px var(--color-primary)')
                  // round23: 填充预览虚线框
                  if (fillPreview && r >= fillPreview.r1 && r <= fillPreview.r2 && c >= fillPreview.c1 && c <= fillPreview.c2) {
                    if (r === fillPreview.r1) shadowParts.push('inset 0 2px 0 0 #3b82f6')
                    if (r === fillPreview.r2) shadowParts.push('inset 0 -2px 0 0 #3b82f6')
                    if (c === fillPreview.c1) shadowParts.push('inset 2px 0 0 0 #3b82f6')
                    if (c === fillPreview.c2) shadowParts.push('inset -2px 0 0 0 #3b82f6')
                  }
                  // 选区叠加层：半透明蓝叠在原填充色上（MS Excel 行为——填充色仍隐约可见）
                  const selOverlay = `linear-gradient(rgba(59,130,246,0.22), rgba(59,130,246,0.22)), ${cell.bg || '#ffffff'}`
                  // round54（用户报告：第一列/第一行看不到边框）：冻结格是 sticky 定位，
                  // border-collapse 的合并边框不会跟随 sticky 位移绘制（Chromium 已知渲染
                  // 缺陷：边框画在未冻结时的旧表格位置，内容画在冻结位置 —— 错位/消失）。
                  // 冻结格改用【透明边框 + inset box-shadow 画边】：阴影跟随元素盒模型，
                  // 停在冻结位置永远正确。只画朝向非冻结邻居的边（外缘/冻结分界线），
                  // 冻结带内部相邻格共边不重复画（否则内部线 2px 变粗）。
                  // round66（用户报告：调边框色后首行首列【最外围】边框消失）：
                  // 同一渲染缺陷的非冻结形态 —— border-collapse 下表格首行上边/首列
                  // 左边是与表头/表格边缘合并的边，部分 Chromium 版本（WebView2）会
                  // 把它判给相邻元素（thead 或容器）而数据格自身丢失。首行/首列的
                  // 外围边（r===0 上边、c===0 左边）用 inset box-shadow 兜底重画 ——
                  // 阴影跟随元素盒模型，不受合并规则影响；内部边保持 border-collapse
                  // 合并（不双画）。仅在格子带自定义边框时兜底（网格线本身浅色无感）。
                  if (cell.border && cell.border !== 'none' && !isFrozenCell && (r === 0 || c === 0)) {
                    const bc2 = cell.borderColor || '#000'
                    if (r === 0) shadowParts.push(`inset 0 ${bw} 0 0 ${bc2}`)
                    if (c === 0) shadowParts.push(`inset ${bw} 0 0 0 ${bc2}`)
                  }
                  if (isFrozenCell) {
                    const isFz = (rr: number, cc: number) => frozen && (rr < freezeAt!.r || cc < freezeAt!.c)
                    const hasCellBorder = !!cell.border && cell.border !== 'none'
                    const edgeW = bw || (!gridOff ? '1px' : '')
                    const edgeC = hasCellBorder ? (cell.borderColor || (gridOff ? 'transparent' : '#000')) : (gridOff ? 'transparent' : 'var(--color-border)')
                    if (edgeW && edgeC !== 'transparent') {
                      if (r === 0 || !isFz(r - 1, c)) shadowParts.push(`inset 0 ${edgeW} 0 0 ${edgeC}`)
                      if (r === rows - 1 || !isFz(r + 1, c)) shadowParts.push(`inset 0 -${edgeW} 0 0 ${edgeC}`)
                      if (c === 0 || !isFz(r, c - 1)) shadowParts.push(`inset ${edgeW} 0 0 0 ${edgeC}`)
                      if (c === cols - 1 || !isFz(r, c + 1)) shadowParts.push(`inset -${edgeW} 0 0 0 ${edgeC}`)
                    }
                  }
                  return (
                    <td key={c} data-cell={`${r}-${c}`} className={`border p-0 relative ${isFrozenCell ? 'sticky' : ''}`} rowSpan={mergeRange?.rowSpan} colSpan={mergeRange?.colSpan} style={{
                      // 电子表格是“白纸”：无填充单元格固定白底、深色字，与应用主题无关
                      // （否则暗色主题下会渲染成大片黑背景，且与 Excel 显示不一致）
                      background: sel ? (isActive ? (cell.bg || '#ffffff') : selOverlay) : (findHit && !cell.bg ? 'rgba(253,230,138,0.55)' : (cell.bg || '#ffffff')),
                      borderColor: isFrozenCell ? 'transparent' : (cell.border && cell.border !== 'none' ? (cell.borderColor || (gridOff ? 'transparent' : '#000')) : (gridOff ? 'transparent' : 'var(--color-border)')),
                      borderWidth: bw,
                      width: `${cw}px`,
                      minWidth: `${cw}px`,
                      height: mr ? `${mergedH}px` : undefined,
                      minHeight: mr ? mergedH : undefined,
                      verticalAlign: cell.valign ? valignMap[cell.valign] : undefined,
                      left: isFrozenColCell ? colLeft(c) : undefined,
                      top: isFrozenRowCell ? (32 + rowTop(r)) : undefined,
                      // 冻结格层级：高于普通格（滚动时盖住滑过的内容），低于行列标头
                      //（thead th z-10 / 行标头 td z-30），角格再高一级。
                      zIndex: isFrozenCell ? ((isFrozenColCell && isFrozenRowCell) ? 9 : 8) : undefined,
                      boxShadow: shadowParts.length ? shadowParts.join(', ') : undefined,
                    }}
                      onMouseDown={e => {
                        // 对齐 MS Excel：右键/中键不改变选区——右键落在选区内保留整个选区（含多区域），
                        // 落在选区外由 onContextMenu 把选区移到该格。左键以下逻辑照常。
                        if (e.button !== 0) return
                        // 公式引用点选：编辑以 = 开头的内容时，点击单元格插入其引用（Excel 行为）
                        if (refModeActive) {
                          // round68 修复（用户主诉"再编辑公式所在格子会无法编辑，
                          // 且不断把 b4 塞进公式"）：点【公式所在格自身】= 提交编辑、
                          // 退出引用点选，而不是把自己的地址插进公式。旧版对自身
                          // 格照常 insertCellRef —— 每点一次塞一个 "B4"；且网格
                          // mousedown 全部 preventDefault，公式栏永不 blur、
                          // formulaBarFocused 永真，引用模式鼠标路径完全退不出。
                          const ownCell = editCell
                            ? (editCell.r === r && editCell.c === c)
                            : !!(formulaBarFocused && active && active.r === r && active.c === c)
                          if (ownCell) {
                            e.preventDefault()
                            if (editCell) commitEdit()
                            else { try { fbInputRef.current?.blur() } catch { /* ignore */ } }
                            focusGrid()
                            return
                          }
                          e.preventDefault(); insertCellRef(r, c, e.shiftKey || !!refDragRef.current); return
                        }
                        // ★ round22 修复（用户报告：编辑一格后点下一格，上一格内容丢失）：
                        // 编辑态中单击另一格 —— Excel 行为是【先提交当前编辑】再切换选区。
                        // 旧版直接换选区，editCell 悬空未提交，输入的缓冲随下一次
                        // startEdit 被覆盖 —— 内容静默丢失。
                        if (editCell && (editCell.r !== r || editCell.c !== c)) {
                          // 先提交旧格（buf 无变化时 setCellFmt 写回同值，无副作用），
                          // 不 return —— 让本次点击的选区切换照常发生（Excel：点 B → A 提交 + 选中 B）
                          commitEdit()
                        }
                        // 对齐 MS Excel：Ctrl+点击 追加/取消选区，Ctrl+拖拽 框选新区域
                        if (e.ctrlKey || e.metaKey) {
                          e.preventDefault()
                          const exIdx = extraAreas.findIndex(a => a.mode === 'cell' && a.r1 === a.r2 && a.c1 === a.c2 && a.r1 === r && a.c1 === c)
                          const isPrimarySingle = selection.mode === 'cell' && selection.r1 === selection.r2 && selection.c1 === selection.c2 && selection.r1 === r && selection.c1 === c
                          if (exIdx >= 0) setExtraAreas(arr => arr.filter((_, i) => i !== exIdx))
                          else if (!isPrimarySingle || extraAreas.length) setExtraAreas(arr => [...arr, { r1: r, c1: c, r2: r, c2: c, mode: 'cell' }])
                          ctrlDragRef.current = { r, c }
                          setDragging(true)
                          focusGrid()
                          return
                        }
                        if (e.shiftKey) { e.preventDefault(); extendTo(r, c); focusGrid(); return }
                        // 阻止浏览器原生文本选择（MS Excel 框选时不会选中文字）；焦点显式回到网格
                        e.preventDefault()
                        selectCell(r, c); if (selPics.length) selectPics([]); if (selCtl) setSelCtl(null); setDragging(true); focusGrid()
                        clickEditRef.current = { r, c } // 纯单击（无拖拽）时 mouseup 进入编辑
                      }}
                      onMouseEnter={() => {
                        if (refModeActive && refDragRef.current) { insertCellRef(r, c, true); return }
                        // Ctrl+拖拽：更新最后一个附加区域（新框选区域）
                        if (dragging && ctrlDragRef.current) {
                          const a = ctrlDragRef.current
                          updateLastExtraArea({ r1: Math.min(a.r, r), c1: Math.min(a.c, c), r2: Math.max(a.r, r), c2: Math.max(a.c, c), mode: 'cell' })
                          return
                        }
                        if (dragging) {
                          if (clickEditRef.current && (clickEditRef.current.r !== r || clickEditRef.current.c !== c)) clickEditRef.current = null // 拖拽跨格 → 不是单击
                          selectRange(Math.min(active.r, r), Math.min(active.c, c), Math.max(active.r, r), Math.max(active.c, c))
                        }
                      }}
                      onMouseUp={() => {
                        setDragging(false); refDragRef.current = null
                        // 纯单击（未跨格拖拽）→ 直接进入编辑（用户要求单击可编辑；
                        // 双击路径保留，效果相同）
                        const ce = clickEditRef.current
                        clickEditRef.current = null
                        if (ce && !refModeActive) startEdit(ce.r, ce.c, undefined, true)
                      }}
                      onDoubleClick={e => { if (refModeActive) return; e.preventDefault(); startEdit(r, c) }}
                      onContextMenu={e => {
                        e.preventDefault()
                        if (!inSelection(r, c)) selectCell(r, c)
                        setMenu({ x: e.clientX, y: e.clientY, r, c })
                      }}>
                      {(() => {
                        const v = cell.value
                        const decoration = [cell.under ? 'underline' : '', cell.strike ? 'line-through' : ''].filter(Boolean).join(' ')
                        const common = { color: cell.color || '#1f2937', fontWeight: cell.bold ? 700 : 400, fontStyle: cell.italic ? 'italic' as const : undefined, textAlign: cell.align || (mergeRange ? 'center' : 'left'), textDecoration: decoration || undefined, fontSize: cell.fontSize ? `${cell.fontSize}px` : undefined, fontFamily: cell.fontFamily || undefined }
                        const validOpts = cell.valid ? cell.valid.split(',').map(x => x.trim()).filter(Boolean) : []
                        const dropOpen = !!validDrop && validDrop.r === r && validDrop.c === c && !!cell.valid
                        const dropPopup = dropOpen ? (
                          <div data-testid="valid-dropdown" onMouseDown={e => e.stopPropagation()}
                            style={{ position: 'absolute', top: '100%', left: -1, minWidth: 'max(100%, 96px)', maxHeight: 200, overflowY: 'auto', background: '#fff', border: '1px solid #7a7a7a', boxShadow: '0 4px 12px rgba(0,0,0,.25)', zIndex: 80 }}>
                            {validOpts.map(o => {
                              const curVal = (editCell && editCell.r === r && editCell.c === c ? editCell.buf : String(cell.value ?? '')).trim()
                              const isCur = curVal === o
                              return (
                                <div key={o} data-valid-option={o}
                                  onMouseDown={e => { e.preventDefault(); e.stopPropagation(); chooseValidValue(r, c, o) }}
                                  style={{ padding: '3px 8px', fontSize: 12, lineHeight: '18px', whiteSpace: 'nowrap', cursor: 'pointer', background: isCur ? '#0078d7' : 'transparent', color: isCur ? '#fff' : '#111' }}>{o}</div>
                              )
                            })}
                            {!validOpts.length && <div style={{ padding: '4px 8px', fontSize: 11, color: '#888' }}>（无选项）</div>}
                          </div>
                        ) : null
                        // === 编辑态：仅正在编辑的单元格渲染输入控件（Excel 模型）===
                        if (isEditing && editCell) {
                          if (cell.wrap) {
                            return <><textarea ref={editInputRef as any} value={editCell.buf} onChange={e => setEditCell({ ...editCell, buf: e.target.value })} onKeyDown={e => onEditKeyDown(e, true)} rows={1} className="w-full px-2 outline-none bg-transparent resize-none select-text" style={{ ...common as any, height: mergedH, minHeight: mergedH, lineHeight: `${rowH(r)}px`, whiteSpace: 'pre-wrap', overflow: 'hidden' }} />{dropPopup}</>
                          }
                          if (cell.valid) {
                            return (
                              <div className="relative w-full" style={{ height: mergedH }}>
                                <input ref={editInputRef as any} type="text" value={editCell.buf} onChange={e => setEditCell({ ...editCell, buf: e.target.value })} onKeyDown={e => onEditKeyDown(e, false)} className="w-full h-full pl-2 pr-5 outline-none bg-transparent select-text" style={{ ...(common as any), lineHeight: `${mergedH}px` }} />
                                <button type="button" data-testid="valid-edit-arrow" title={tf('sheet.validOpen', '显示选项')}
                                  onMouseDown={e => { e.preventDefault(); e.stopPropagation(); setValidDrop(prev => prev && prev.r === r && prev.c === c ? null : { r, c }) }}
                                  className="absolute right-0 top-0 h-full w-4 flex items-center justify-center text-[9px] cursor-pointer"
                                  style={{ color: 'var(--color-text-muted)', background: 'transparent', border: 'none' }}>▾</button>
                                {dropPopup}
                              </div>
                            )
                          }
                          return <><input ref={editInputRef as any} type="text" value={editCell.buf} onChange={e => setEditCell({ ...editCell, buf: e.target.value })} onKeyDown={e => onEditKeyDown(e, false)} className="w-full px-2 outline-none bg-transparent select-text" style={{ ...common as any, height: mergedH, minHeight: mergedH, lineHeight: `${mergedH}px` }} />{dropPopup}</>
                        }
                        // === 显示态：纯 span 展示（不抢占键盘焦点，方向键/回车/输入由网格统一处理）===
                        const display = fmtDisplay(cell)
                        return (
                          <>
                            {/* 选区浅蓝透层叠加在原填充色之上（不遮盖单元格底色/边框）；活动格不加透层 */}
                            {sel && !isActive && <div aria-hidden className="absolute inset-0 pointer-events-none" style={{ background: 'rgba(59,130,246,0.12)' }} />}
                            <span className="block w-full px-2 outline-none bg-transparent" style={{ ...common as any, lineHeight: `${rowH(r)}px`, minHeight: mergedH, whiteSpace: cell.wrap ? 'pre-wrap' : 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{display}</span>
                            {isActive && cell.valid && (
                              <button type="button" data-testid="valid-arrow" title={tf('sheet.validOpen', '显示选项')}
                                onMouseDown={e => { e.preventDefault(); e.stopPropagation(); setValidDrop(prev => prev && prev.r === r && prev.c === c ? null : { r, c }) }}
                                className="absolute right-0 top-0 h-full w-4 flex items-center justify-center text-[9px] cursor-pointer"
                                style={{ color: 'var(--color-text-muted)', background: 'transparent', border: 'none' }}>▾</button>
                            )}
                            {/* round23: 填充柄（MS Excel 右下角方块）。
                                ★ round59：柄挂【选区右下角】而不是活动格 —— MS Excel 里
                                无论从哪个方向框选，柄始终在选区右下角；旧版要求
                                active === 右下角，从左上往右下拖选时活动格停在起点，
                                柄不出现 —— 用户报告"框选两个格子没有填充柄可拉"。
                                行/列选区不显示柄（与 Excel 单元格选区语义一致）。 */}
                            {selection.mode === 'cell' && r === Math.max(selection.r1, selection.r2) && c === Math.max(selection.c1, selection.c2) && !editCell && (
                              <span
                                data-fill-handle
                                title="拖拽填充（数字自动累加，Ctrl 纯复制）"
                                onMouseDown={e => {
                                  if (e.button !== 0) return
                                  e.preventDefault(); e.stopPropagation()
                                  fillCopyMode.current = e.ctrlKey || e.metaKey
                                  setFillDrag({ r, c })
                                }}
                                className="absolute -right-[3px] -bottom-[3px] w-[7px] h-[7px] cursor-crosshair z-20"
                                style={{ background: 'var(--color-primary)', border: '1px solid #fff', borderRadius: 1 }}
                              />
                            )}
                            {dropPopup}
                          </>
                        )
                      })()}
                    </td>
                  )
                })}
              </tr>
              )
            })}
          </tbody>
        </table>
        {/* round60：浮动图片层 —— 完整模型渲染与交互。
            坐标系 = 工作表坐标（A1 原点，不含行/列标头），这里整体平移标头宽高；
            round59 的 32px 表头偏移教训由统一坐标系解决。 */}
        <div style={{ position: 'absolute', left: showHeadings ? 48 : 0, top: showHeadings ? 32 : 0, width: 0, height: 0, zIndex: 35 }}>
          <PictureLayer
            pics={curPics}
            sel={selPics}
            cropId={cropPic}
            geom={picGeom}
            zoom={zoom}
            charts={curCharts}
            onChangeCharts={updateCharts}
            onChange={updatePics}
            onSelect={selectPics}
            onActivate={focusGrid}
            onMenu={onPicMenu}
            onNativeSize={onPicNativeSize}
            onBeginEdit={picBeginEdit}
            onEndCrop={() => setCropPic(null)}
            onChartDblTitle={(c) => {
              // round65：双击标题 → 选图表 + 切到「图表设计」选项卡（标题/系列编辑面板在那里）
              selectPics([c.id], c.id)
              setRibbonTab('chart')
            }}
          />
          <ControlLayer
            controls={curControls}
            sel={selCtl}
            geom={picGeom}
            zoom={zoom}
            itemsOf={(c) => controlItemsFor(c)}
            stateOf={(c, all) => controlStateFor(c, all)}
            onSelect={(id) => { setSelCtl(id); focusGrid() }}
            onActivate={focusGrid}
            onBeginEdit={picBeginEdit}
            onRect={setControlRectById}
            onAction={handleControlAction}
            onMenu={openControlMenu}
            onOpenFormat={(id) => setCtlDialog(id)}
          />
        </div>
        </div>
      </div>
      {/* round60：设置图片格式窗格（选中图片时可用；Excel 的 Format Picture 侧栏） */}
      {picPaneOpen && (
        <PicturePane
          pics={curPics.filter(p => selPics.includes(p.id))}
          geom={picGeom}
          onClose={() => setPicPaneOpen(false)}
          onPatch={patchSelPics}
          onCommand={picCommand}
          onSize={picSetSize}
          onRot={picSetRot}
        />
      )}
      </div>

      {/* round60：图标库（插入 → 图标库） */}
      {iconLibOpen && (
        <IconLibrary
          onPick={(svgText, color) => insertSvgSource(svgText, color)}
          onClose={() => setIconLibOpen(false)}
        />
      )}

      {macroOpen && <MacroDialog kind="spreadsheet" fileMacros={wbMacros} onFileMacrosChange={(l) => { setWbMacros(l); onMacrosChange?.(l) }} onClose={() => setMacroOpen(false)} />}
      {ctlDialog && (() => {
        const ctl = curControls.find(c => c.id === ctlDialog)
        if (!ctl) return null
        const macroNames: string[] = []
        for (const m of wbMacros || []) {
          if ((m.lang || 'js') !== 'vba') continue
          const rx = /\b(?:Sub|Function)\s+([A-Za-z_][A-Za-z0-9_]*)/gi
          let mm: RegExpExecArray | null
          while ((mm = rx.exec(String(m.code || '')))) macroNames.push(mm[1])
        }
        return (
          <ControlDialog control={ctl} macroNames={macroNames} onClose={() => setCtlDialog(null)}
            onApply={(patch) => patchControlProps(ctl.id, patch)} />
        )
      })()}

      {/* 多级排序对话框（MS Excel 风格） */}
      {sortDialog && (
        <SortDialog
          cols={cols}
          colName={colName}
          headerText={c => (autoFilter ? (data[`${autoFilter.headerRow}-${c}`]?.value ?? '') : (data[`${detectHeaderRow()}-${c}`]?.value ?? ''))}
          initLevels={sortDialog.levels}
          initHasHeader={sortDialog.hasHeader}
          labels={{
            title: tf('sheet.sortDialogTitle', '排序'),
            major: tf('sheet.sortMajor', '主要关键字'),
            add: tf('sheet.sortAddLevel', '添加条件'),
            del: tf('sheet.sortDelLevel', '删除条件'),
            header: tf('sheet.sortHasHeader', '数据包含标题'),
            ok: tf('sheet.sortOk', '确定'), cancel: tf('sheet.sortCancel', '取消'),
            asc: t('sheet.sortAsc'), desc: t('sheet.sortDesc'),
          }}
          onClose={() => setSortDialog(null)}
          onApply={(levels, hasHeader) => {
            const hr = detectHeaderRow()
            const multiRowSel = selection.mode === 'cell' && selection.r1 !== selection.r2
            let start = hasHeader ? hr + 1 : hr
            let end = rows - 1
            if (multiRowSel) {
              const top = Math.min(selection.r1, selection.r2), bot = Math.max(selection.r1, selection.r2)
              start = hasHeader && top === hr ? top + 1 : top
              end = bot
            }
            applySortLevels(levels, start, end)
            setSortDialog(null)
          }}
        />
      )}

      {/* 设置单元格格式对话框（对齐 MS Excel：分类/小数位/千位分隔/货币符号/日期类型，作用于整个选区） */}
      {fmtDialog && (
        <FormatCellsDialog
          sample={fmtDialog.sample}
          initToken={fmtDialog.token}
          initWrap={fmtDialog.wrap}
          labels={{
            title: tf('sheet.fmtDialogTitle', '设置单元格格式'),
            general: tf('sheet.fmtGeneral', '常规'), number: tf('sheet.fmtNumber', '数值'),
            currency: tf('sheet.fmtCurrency', '货币'), percent: t('sheet.percent'),
            date: tf('sheet.fmtDate', '日期'), text: tf('sheet.fmtText', '文本'),
            decimals: tf('sheet.fmtDecimals', '小数位数'), thousands: tf('sheet.fmtUseThou', '使用千位分隔符'),
            symbol: tf('sheet.fmtSymbol', '货币符号'), type: tf('sheet.fmtType', '类型'),
            sample: tf('sheet.fmtSample', '示例'), notNum: tf('sheet.fmtNotNum', '（不是数值）'),
            textHint: tf('sheet.fmtTextHint', '文本格式：输入什么就显示什么（不改数值计算）'),
            alignment: tf('sheet.fmtAlignment', '对齐'), wrapText: tf('sheet.fmtWrapText', '自动换行'),
            ok: tf('sheet.sortOk', '确定'), cancel: tf('sheet.sortCancel', '取消'),
          }}
          onClose={() => setFmtDialog(null)}
          onApply={(token, wrap) => { setCellFmtRange({ fmt: token, wrap }); setFmtDialog(null) }}
        />
      )}

      {/* 右键上下文菜单 */}
      {menu && (() => {
        const sr = selRect()
        const selIsMerged = selection.mode === 'cell' && (getCell(Math.min(selection.r1, selection.r2), Math.min(selection.c1, selection.c2)).mergeRange || false)
        const kind = menu.kind || 'cell'
        const ctxItem = (label: string, icon: string, fn: () => void, disabled = false) => (
          <button key={label} onClick={() => { fn(); setMenu(null) }}
            disabled={disabled}
            className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs rounded whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[var(--color-primary-light)]"
            style={{ color: 'var(--color-text)' }}>
            <span style={{ width: '16px', textAlign: 'center' }}>{icon}</span>{label}
          </button>
        )
        const sep = <div key={'sep' + Math.random()} className="my-1 h-px" style={{ background: 'var(--color-border)' }} />
        // round53（问题1）：列标头 / 行标头右键菜单（对齐 MS Excel 标头菜单：
        // 剪切/复制 + 插入/删除 + 清除内容 + 列宽/行高；选区即右键时选中的整列/整行）
        // round69：窗体控件右键菜单（对齐 Excel 控件右键：设置控件格式 / 删除）
        if (kind === 'control') {
          const ctl = curControls.find(c => c.id === menu.picId)
          if (!ctl) return null
          return (
            <div className="fixed z-[100] py-1 rounded-lg shadow-xl border" style={{ left: menu.x, top: menu.y, background: 'var(--color-surface)', borderColor: 'var(--color-border)' }} onContextMenu={e => e.preventDefault()} onMouseDown={e => e.stopPropagation()}>
              {ctxItem(tf('sheet.ctlFormat', '设置控件格式…'), '⚙', () => { setCtlDialog(ctl.id) })}
              {ctxItem(tf('sheet.ctlDelete', '删除控件'), '🗑', () => { removeControl(ctl.id) })}
              {sep}
              <div className="px-3 py-1 text-[10px]" style={{ color: 'var(--color-text-muted)' }}>
                {ctl.name} · {controlTypeName(ctl.type)}{ctl.onAction ? ` · 宏 ${ctl.onAction}` : ''}
              </div>
            </div>
          )
        }
        // round61：图表右键菜单（对齐 Excel 图表右键）
        if (kind === 'chart') {
          const chartId = menu.picId || ''
          const target = curCharts.find(c => c.id === chartId)
          const multiSel = selPics.length > 1
          return (
            <div className="fixed z-[100] py-1 rounded-lg shadow-xl border" style={{ left: menu.x, top: menu.y, background: 'var(--color-surface)', borderColor: 'var(--color-border)' }} onContextMenu={e => e.preventDefault()} onMouseDown={e => e.stopPropagation()}>
              {ctxItem(tf('sheet.cut', '剪切'), '✂', () => { copyPics(true) })}
              {ctxItem(tf('sheet.copy', '复制'), '⧉', () => { copyPics(false) })}
              {ctxItem(tf('sheet.paste', '粘贴'), '📋', () => { pastePics() })}
              {sep}
              {ctxItem(tf('sheet.picMenuDelete', '删除'), '🗑', () => { removeObjects() })}
              {sep}
              {ctxItem(tf('sheet.chartSelectData', '选择数据…'), '🔤', () => { chartCommand('data:select') })}
              {ctxItem(tf('sheet.chartSwitchRC', '切换行/列'), '⇄', () => { chartCommand('data:switchRowCol') })}
              {sep}
              {ctxItem(tf('sheet.picFront', '置于顶层'), '⬆', () => { chartCommand('arrange:front') })}
              {ctxItem(tf('chartMenuItemOrder', '上移一层'), '↥', () => { chartCommand('arrange:forward') })}
              {ctxItem(tf('chartMenuItemOrder2', '下移一层'), '↧', () => { chartCommand('arrange:backward') })}
              {ctxItem(tf('sheet.picBack', '置于底层'), '⬇', () => { chartCommand('arrange:back') })}
              {sep}
              {target && ctxItem(tf('sheet.chartTitleToggle', '图表标题 开/关'), '🅣', () => { chartCommand('title:toggle') })}
              {/* round65：标题/系列编辑直达入口（用户反馈"标题无法编辑"） */}
              {target && ctxItem(tf('sheet.chartTitleEdit', '编辑标题') + tf('sheet.chartTitleParen', '（内容/样式/位置）…'), '✏️', () => { setRibbonTab('chart') })}
              {target && ctxItem(tf('sheet.chartSeries', '编辑系列') + tf('sheet.chartSeriesParen', '（名称/颜色/顺序）…'), '🏷', () => { setRibbonTab('chart') })}
              {target && ctxItem(tf('sheet.chartLegend', '图例位置…'), '📋', () => { chartCommand('legend:r') })}
              <div className="px-3 py-1 text-[10px]" style={{ color: 'var(--color-text-muted)' }}>
                {target ? `${target.name || '图表'} · ${tf('sheet.chartRange', '数据')} ${target.rangeRef || '-'}${multiSel ? ` · ${tf('sheet.picMultiN', '已选')} ${selPics.length}` : ''}` : ''}
              </div>
            </div>
          )
        }
        // round60：浮动图片右键菜单（对齐 Excel 图片右键）
        if (kind === 'pic') {
          const picId = menu.picId || ''
          const picList = curPics
          const target = picList.find(q => q.id === picId)
          const multiSel = selPics.length > 1
          return (
            <div className="fixed z-[100] py-1 rounded-lg shadow-xl border" style={{ left: menu.x, top: menu.y, background: 'var(--color-surface)', borderColor: 'var(--color-border)' }} onContextMenu={e => e.preventDefault()} onMouseDown={e => e.stopPropagation()}>
              {ctxItem(tf('sheet.cut', '剪切'), '✂', () => { copyPics(true) })}
              {ctxItem(tf('sheet.copy', '复制'), '⧉', () => { copyPics(false) })}
              {ctxItem(tf('sheet.paste', '粘贴'), '📋', () => { pastePics() })}
              {sep}
              {ctxItem(tf('sheet.picMenuDelete', '删除'), '🗑', () => { removePics() })}
              {sep}
              {ctxItem(tf('sheet.picMenuSizeProp', '大小和属性…'), '📐', () => { setPicPaneOpen(true); setRibbonTab('picture') })}
              {ctxItem(tf('sheet.picPaneTitle', '设置图片格式…'), '🎨', () => { setPicPaneOpen(true); setRibbonTab('picture') })}
              {sep}
              {ctxItem(tf('sheet.picFront', '置于顶层'), '⬆', () => { picCommand('arrange:front') })}
              {ctxItem(tf('sheet.picForward', '上移一层'), '↥', () => { picCommand('arrange:forward') })}
              {ctxItem(tf('sheet.picBackward', '下移一层'), '↧', () => { picCommand('arrange:backward') })}
              {ctxItem(tf('sheet.picBack', '置于底层'), '⬇', () => { picCommand('arrange:back') })}
              {sep}
              {ctxItem(tf('sheet.cropStart', '裁剪'), '✂️', () => { picCommand('crop:start') }, multiSel)}
              {ctxItem(tf('sheet.picMenuChange', '更改图片…'), '🔄', () => { picCommand('replace') })}
              {ctxItem(tf('sheet.picResetPic', '重置图片'), '↩️', () => { picCommand('resetPic') })}
              {sep}
              {target && ctxItem(target.hidden ? tf('sheet.picMenuShow', '显示图片') : tf('sheet.picMenuHide', '隐藏图片'), '👁', () => {
                pushHistory()
                updatePics(list => list.map(q => q.id === picId ? { ...q, hidden: !q.hidden } : q))
              })}
              {target && !multiSel && ctxItem(tf('sheet.picMenuAnchor', '对象定位…'), '📌', () => { setPicPaneOpen(true); setRibbonTab('picture') })}
              <div className="px-3 py-1 text-[10px]" style={{ color: 'var(--color-text-muted)' }}>
                {target ? `${target.name || '图片'} · ${Math.round(picRect(target, picGeom).w)}×${Math.round(picRect(target, picGeom).h)}px${multiSel ? ` · ${tf('sheet.picMultiN', '已选')} ${selPics.length}` : ''}` : ''}
              </div>
            </div>
          )
        }
        if (kind === 'col' || kind === 'row') {
          const isCol = kind === 'col'
          return (
            <div className="fixed z-[100] py-1 rounded-lg shadow-xl border" style={{ left: menu.x, top: menu.y, background: 'var(--color-surface)', borderColor: 'var(--color-border)' }} onContextMenu={e => e.preventDefault()} onMouseDown={e => e.stopPropagation()}>
              {ctxItem(tf('sheet.cut', '剪切'), '✂', () => copyCells(true))}
              {ctxItem(tf('sheet.copy', '复制'), '⧉', () => copyCells(false))}
              {sep}
              {isCol && ctxItem(tf('sheet.insertColLeft', '在左侧插入列'), '↤', () => insertCols(sr.c1, 1))}
              {isCol && ctxItem(tf('sheet.insertColRight', '在右侧插入列'), '↦', () => insertCols(sr.c2 + 1, 1))}
              {isCol && ctxItem(tf('sheet.deleteCols', '删除列'), '🗑', () => deleteCols(sr.c1, sr.c2 - sr.c1 + 1))}
              {!isCol && ctxItem(tf('sheet.insertRowAbove', '在上方插入行'), '↥', () => insertRows(sr.r1, 1))}
              {!isCol && ctxItem(tf('sheet.insertRowBelow', '在下方插入行'), '↧', () => insertRows(sr.r2 + 1, 1))}
              {!isCol && ctxItem(tf('sheet.deleteRows', '删除行'), '🗑', () => deleteRows(sr.r1, sr.r2 - sr.r1 + 1))}
              {sep}
              {ctxItem(tf('sheet.clearContent', '清除内容'), '⌫', () => clearCellsContent())}
              {isCol && ctxItem(tf('sheet.colWidth', '列宽'), '↔', async () => {
                const v = await askText(tf('sheet.colWidthPrompt', '输入列宽(px，80 为默认)：'), String(curColWidths[menu.c] || 80))
                if (v === null) return
                const w = Math.max(40, Math.min(600, Number(v) || 80))
                setColWidths(m => ({ ...m, [activeId]: { ...(m[activeId] || {}), [menu.c]: w } }))
              })}
              {!isCol && ctxItem(tf('sheet.rowHeight', '行高'), '↕', async () => {
                const v = await askText(tf('sheet.rowHeightPrompt', '输入行高(px，28 为默认)：'), String(rowH(menu.r)))
                if (v === null) return
                const h = Math.max(20, Math.min(400, Number(v) || 28))
                setRowHeights(m => ({ ...m, [activeId]: { ...(m[activeId] || {}), [menu.r]: h } }))
              })}
            </div>
          )
        }
        return (
          <div className="fixed z-[100] py-1 rounded-lg shadow-xl border" style={{ left: menu.x, top: menu.y, background: 'var(--color-surface)', borderColor: 'var(--color-border)' }} onContextMenu={e => e.preventDefault()} onMouseDown={e => e.stopPropagation()}>
            {ctxItem(tf('sheet.cut', '剪切'), '✂', () => copyCells(true))}
            {ctxItem(tf('sheet.copy', '复制'), '⧉', () => copyCells(false))}
            {ctxItem(tf('sheet.paste', '粘贴'), '📋', () => { void pasteSmart() })}
            {sep}
            {ctxItem(tf('sheet.clearContent', '清除内容'), '⌫', () => clearCellsContent())}
            {ctxItem(tf('sheet.insertRowAbove', '在上方插入行'), '↥', () => insertRows(sr.r1, 1))}
            {ctxItem(tf('sheet.insertRowBelow', '在下方插入行'), '↧', () => insertRows(sr.r2 + 1, 1))}
            {ctxItem(tf('sheet.insertColLeft', '在左侧插入列'), '↤', () => insertCols(sr.c1, 1))}
            {ctxItem(tf('sheet.insertColRight', '在右侧插入列'), '↦', () => insertCols(sr.c2 + 1, 1))}
            {sep}
            {ctxItem(tf('sheet.deleteRows', '删除行'), '🗑', () => deleteRows(sr.r1, sr.r2 - sr.r1 + 1))}
            {ctxItem(tf('sheet.deleteCols', '删除列'), '🗑', () => deleteCols(sr.c1, sr.c2 - sr.c1 + 1))}
            {sep}
            {/* 行高 / 列宽（prompt 输入 px；行高仅当前会话生效，列宽保存时写回 xlsx） */}
            {ctxItem(tf('sheet.rowHeight', '行高'), '↕', async () => {
              const v = await askText(tf('sheet.rowHeightPrompt', '输入行高(px，28 为默认)：'), String(rowH(menu.r)))
              if (v === null) return
              const h = Math.max(20, Math.min(400, Number(v) || 28))
              setRowHeights(m => ({ ...m, [activeId]: { ...(m[activeId] || {}), [menu.r]: h } }))
            })}
            {ctxItem(tf('sheet.colWidth', '列宽'), '↔', async () => {
              const v = await askText(tf('sheet.colWidthPrompt', '输入列宽(px，80 为默认)：'), String(curColWidths[menu.c] || 80))
              if (v === null) return
              const w = Math.max(40, Math.min(600, Number(v) || 80))
              setColWidths(m => ({ ...m, [activeId]: { ...(m[activeId] || {}), [menu.c]: w } }))
            })}
            {sep}
            {!selIsMerged && ctxItem(tf('sheet.merge', '合并单元格'), '▦', () => mergeCells(sr.r1, sr.c1, sr.r2, sr.c2))}
            {selIsMerged && ctxItem(tf('sheet.unmerge', '拆分单元格'), '▫', () => splitCell(Math.min(selection.r1, selection.r2), Math.min(selection.c1, selection.c2)))}
          </div>
        )
      })()}

      {/* Sheet 标签栏（双击重命名；右侧 + 新建 / 🗑 删除当前表） */}
      <div className="px-2 py-1 flex items-center gap-1 overflow-x-auto flex-shrink-0" style={{ background: 'var(--color-surface)', borderTop: '1px solid var(--color-border)' }}>
        {sheets.map(s => (
          <button key={s.id} onClick={() => switchSheet(s.id)}
            onDoubleClick={async () => { const name = await askText(tf('sheet.renamePrompt', '重命名工作表：'), s.name); if (name && name.trim()) renameSheet(s.id, name.trim()) }}
            title={tf('sheet.renameHint', '双击重命名')}
            className={`px-3 py-1 text-xs rounded-t-md transition-all whitespace-nowrap ${s.active ? 'font-semibold' : 'opacity-60 hover:opacity-100'}`}
            style={{ background: s.active ? 'var(--color-primary-light)' : 'transparent', color: s.active ? 'var(--color-primary)' : 'var(--color-text-secondary)', borderBottom: s.active ? '2px solid var(--color-primary)' : '2px solid transparent' }}>{s.name}</button>
        ))}
        <button onClick={addSheet} className="px-2 py-1 text-xs rounded transition-colors hover:opacity-70" style={{ color: 'var(--color-text-muted)' }} title={t('sheet.newSheet')}>+</button>
        <button onClick={() => deleteSheet(activeId)} className="px-2 py-1 text-xs rounded transition-colors hover:opacity-70" style={{ color: 'var(--color-text-muted)' }} title={tf('sheet.deleteSheet', '删除当前工作表')}>🗑</button>
      </div>

      {/* 底部状态栏 */}
      <div className="px-3 py-1.5 text-xs flex items-center gap-3 flex-shrink-0" style={{ background: 'var(--color-surface)', borderTop: '1px solid var(--color-border)', color: 'var(--color-text-muted)' }}>
        <span className="flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full bg-green-500"></span>{t('sheet.ready')}</span>
        {selStats.count > 0 && (
          <span className="flex items-center gap-3">
            <span>{tf('sheet.statusCount', '计数')}: {selStats.count}</span>
            {selStats.numCount > 0 && (
              <>
                <span>{tf('sheet.statusNumCount', '数值计数')}: {selStats.numCount}</span>
                <span>{tf('sheet.statusSum', '求和')}: {selStats.sum}</span>
                <span>{tf('sheet.statusAvg', '平均值')}: {selStats.avg}</span>
              </>
            )}
          </span>
        )}
        <div className="flex-1" />
        <span className="font-mono">{colName(active.c)}{active.r + 1}</span>
        <span style={{ color: 'var(--color-border-strong)' }}>|</span>
        <span className="truncate max-w-[120px]">{getCell(active.r, active.c).value || t('sheet.empty')}</span>
      </div>

      <ShareDialog
        open={docShare.shareOpen}
        info={docShare.shareInfo}
        error={docShare.shareError}
        busy={docShare.shareBusy}
        onClose={docShare.closeShare}
        onRegenerate={docShare.regenerate}
        onCopy={copyText}
        onToast={(m) => onToast?.(m)}
      />
    </div>
  )
}
