/**
 * controls.ts —— 工作表窗体控件数据模型（对齐 MS Excel「开发工具 → 插入 → 窗体控件」）。
 *
 * 控件浮在单元格之上：按钮 / 切换按钮 / 复选框 / 选项按钮 / 组合框 / 列表框 /
 * 微调项 / 标签。锚点为「锚点单元格 + 单元格内偏移(px)」+ 显示尺寸(px)，
 * 坐标与图片一致（工作表坐标，原点 = A1 左上角，不含行/列标头）。
 * 与后端 internal/parser/xlsx/controls.go 的 controlJSON 字段一一对应。
 */
import { PicPoint, PicRect, PicGeometry, PicHandle } from './pictures'

export type ControlType =
  | 'button' | 'togglebutton' | 'checkbox' | 'optionbutton'
  | 'combobox' | 'listbox' | 'spinbutton' | 'label'

export interface ControlJSON {
  id: string
  name: string
  type: ControlType
  from: PicPoint
  w: number
  h: number
  caption?: string
  onAction?: string
  linkedCell?: string
  listItems?: string[]
  listFillRange?: string
  value?: boolean | number | string
  groupName?: string
  min?: number
  max?: number
  step?: number
  visible?: boolean
  print?: boolean
  fontSize?: number
  bold?: boolean
  color?: string
  bg?: string
}

export interface SheetControl extends ControlJSON {
  id: string
  name: string
  type: ControlType
  from: PicPoint
  w: number
  h: number
  visible: boolean
}

export interface ControlView {
  checked: boolean
  selected: boolean
  listIndex: number
  num: number
  text: string
}

export function newControlId(): string {
  return 'k_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7)
}

export function ctlFromJSON(j: ControlJSON): SheetControl {
  const from = j.from && typeof j.from === 'object'
    ? { col: Number(j.from.col) || 0, row: Number(j.from.row) || 0, dx: Number(j.from.dx) || 0, dy: Number(j.from.dy) || 0 }
    : { col: 0, row: 0, dx: 0, dy: 0 }
  return {
    ...j,
    id: j.id || newControlId(),
    name: j.name || 'Control',
    from,
    w: Math.max(8, Number(j.w) || 90),
    h: Math.max(8, Number(j.h) || 24),
    visible: j.visible !== false,
  }
}

export function ctlToJSON(c: SheetControl): ControlJSON {
  return { ...c }
}

/** 工作表坐标下的控件矩形（px） */
export function controlRect(c: SheetControl, g: PicGeometry): PicRect {
  return { x: g.colLeft(c.from.col) + c.from.dx, y: g.rowTop(c.from.row) + c.from.dy, w: c.w, h: c.h }
}

/** 工作表坐标 (x,y) → 锚点单元格 + 偏移 */
export function pointFromXY(g: PicGeometry, x: number, y: number): PicPoint {
  let col = 0
  while (col > 0 && x < g.colLeft(col)) col--
  while (col < 702 && x >= g.colLeft(col) + g.colW(col)) col++
  let row = 0
  while (row > 0 && y < g.rowTop(row)) row--
  while (row < 5000 && y >= g.rowTop(row) + g.rowH(row)) row++
  return { col, row, dx: x - g.colLeft(col), dy: y - g.rowTop(row) }
}

/** 用工作表坐标矩形更新控件锚点与尺寸 */
export function setControlRect(c: SheetControl, g: PicGeometry, r: PicRect): SheetControl {
  return { ...c, from: pointFromXY(g, r.x, r.y), w: Math.max(8, r.w), h: Math.max(8, r.h) }
}

/** 拖动尺寸柄得到新矩形（最小 8×8） */
export function resizeControlRect(r0: PicRect, handle: PicHandle, dx: number, dy: number): PicRect {
  let { x, y, w, h } = r0
  if (handle.includes('e')) w = Math.max(8, w + dx)
  if (handle.includes('s')) h = Math.max(8, h + dy)
  if (handle.includes('w')) { const nw = Math.max(8, w - dx); x = r0.x + (r0.w - nw); w = nw }
  if (handle.includes('n')) { const nh = Math.max(8, h - dy); y = r0.y + (r0.h - nh); h = nh }
  return { x, y, w, h }
}

const TYPE_PREFIX: Record<ControlType, string> = {
  button: 'Button',
  togglebutton: 'Toggle Button',
  checkbox: 'Check Box',
  optionbutton: 'Option Button',
  combobox: 'Combo Box',
  listbox: 'List Box',
  spinbutton: 'Spin Button',
  label: 'Label',
}

const TYPE_CAPTION: Record<ControlType, string> = {
  button: '按钮',
  togglebutton: '切换按钮',
  checkbox: '复选框',
  optionbutton: '选项按钮',
  combobox: '',
  listbox: '',
  spinbutton: '',
  label: '标签',
}

const TYPE_SIZE: Record<ControlType, { w: number; h: number }> = {
  button: { w: 90, h: 28 },
  togglebutton: { w: 90, h: 28 },
  checkbox: { w: 110, h: 20 },
  optionbutton: { w: 110, h: 20 },
  combobox: { w: 130, h: 24 },
  listbox: { w: 130, h: 80 },
  spinbutton: { w: 18, h: 44 },
  label: { w: 80, h: 20 },
}

/** 新建控件（默认名称递增、默认标题/尺寸；位置在 anchor 单元格左上角 + 2px） */
export function makeControl(type: ControlType, existing: SheetControl[], g: PicGeometry, anchorCol: number, anchorRow: number): SheetControl {
  const prefix = TYPE_PREFIX[type]
  const used = new Set(existing.map(c => c.name.toLowerCase()))
  let n = 1
  while (used.has(`${prefix} ${n}`.toLowerCase())) n++
  const name = `${prefix} ${n}`
  const sz = TYPE_SIZE[type]
  const capBase = TYPE_CAPTION[type]
  const caption = capBase ? `${capBase} ${n}` : ''
  return {
    id: newControlId(),
    name,
    type,
    from: { col: anchorCol, row: anchorRow, dx: 2, dy: 2 },
    w: sz.w,
    h: sz.h,
    caption,
    listItems: type === 'combobox' || type === 'listbox' ? [] : undefined,
    min: type === 'spinbutton' ? 0 : undefined,
    max: type === 'spinbutton' ? 100 : undefined,
    step: type === 'spinbutton' ? 1 : undefined,
    value: type === 'spinbutton' ? 0 : (type === 'checkbox' || type === 'togglebutton' || type === 'optionbutton') ? false : undefined,
    visible: true,
  }
}

// ---- 单元格引用解析（链接单元格 / 列表数据源）----

export function colNameOf(c: number): string {
  let n = c + 1, s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/** 解析单元格引用：支持 "A1"、"'My Sheet'!$B$2"、"Sheet2!B2"（返回 0 基行列与表名） */
export function parseRefCell(ref: string, defaultSheet?: string): { sheet?: string; r: number; c: number } | null {
  let s = String(ref || '').trim()
  if (!s) return null
  let sheet: string | undefined
  const bang = s.lastIndexOf('!')
  if (bang >= 0) {
    sheet = s.slice(0, bang).trim().replace(/^'|'$/g, '').replace(/''/g, "'")
    s = s.slice(bang + 1).trim()
  } else {
    sheet = defaultSheet
  }
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(s)
  if (!m) return null
  let c = 0
  for (const ch of m[1].toUpperCase()) c = c * 26 + (ch.charCodeAt(0) - 64)
  const r = parseInt(m[2], 10)
  if (r < 1) return null
  return { sheet, r: r - 1, c: c - 1 }
}

/** 解析区域引用：支持 "A1:A5"、"'My Sheet'!$A$1:$B$3"（返回 0 基行列与表名） */
export function parseRefRange(ref: string, defaultSheet?: string): { sheet?: string; r1: number; c1: number; r2: number; c2: number } | null {
  let s = String(ref || '').trim()
  if (!s) return null
  let sheet: string | undefined
  const bang = s.lastIndexOf('!')
  if (bang >= 0) {
    sheet = s.slice(0, bang).trim().replace(/^'|'$/g, '').replace(/''/g, "'")
    s = s.slice(bang + 1).trim()
  } else {
    sheet = defaultSheet
  }
  const parts = s.split(':')
  const a = parseRefCell(parts[0], sheet)
  if (!a) return null
  const b = parts[1] ? parseRefCell(parts[1], sheet) : a
  if (!b) return null
  return {
    sheet,
    r1: Math.min(a.r, b.r), r2: Math.max(a.r, b.r),
    c1: Math.min(a.c, b.c), c2: Math.max(a.c, b.c),
  }
}

/** 单元格文本 → 复选/切换按钮勾选态（TRUE/1/-1/YES/是） */
export function cellValueTruthy(v: string): boolean {
  const s = String(v ?? '').trim().toLowerCase()
  return s === 'true' || s === '1' || s === '-1' || s === 'yes' || s === '是' || s === '√' || s === '✓'
}

/** 控件类型的显示名称（用于对话框/提示） */
export function controlTypeName(t: ControlType): string {
  switch (t) {
    case 'button': return '按钮'
    case 'togglebutton': return '切换按钮'
    case 'checkbox': return '复选框'
    case 'optionbutton': return '选项按钮'
    case 'combobox': return '组合框'
    case 'listbox': return '列表框'
    case 'spinbutton': return '微调项'
    case 'label': return '标签'
  }
}
