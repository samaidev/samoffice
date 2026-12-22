import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, Fragment } from 'react'
import { askText } from '../../lib/askText'
import { EditorState, NodeSelection, TextSelection, Plugin, PluginKey } from 'prosemirror-state'
import { DOMSerializer, DOMParser as PMDOMParser } from 'prosemirror-model'
import { EditorView, Decoration, DecorationSet } from 'prosemirror-view'
import { schema, parseNumStyle, buildNumStyle } from './schema'
import { createPaginationPlugin } from './pagination'
import { keymap } from 'prosemirror-keymap'
import { baseKeymap, toggleMark, setBlockType, wrapIn, splitBlockAs } from 'prosemirror-commands'
import { history, undo, redo, undoDepth, redoDepth } from 'prosemirror-history'
import { inputRules, wrappingInputRule, textblockTypeInputRule } from 'prosemirror-inputrules'
import { udmToProseMirror, proseMirrorToUDM } from './convert'
import { BUILTIN_STYLES, BUILTIN_STYLE_MAP, AppStyle, StyleFormat, styleDefToFormat, outlineLevelFromName } from './styles'
import { spellCheckPlugin, setSpellErrors } from './spellPlugin'
import { searchPlugin, doSearch, doReplace, doReplaceAll, nextMatch, prevMatch, getSearchState } from './searchPlugin'
import { mergeCells, splitCell, addRowAfter, addColumnAfter, deleteRow, deleteColumn, setCellAlign, setCellVAlign, setCellBorders } from './tableCommands'
import { tableEditing, CellSelection, cellAround } from 'prosemirror-tables'
import { DocTableView, createTableDragResizePlugin, autoFitTable, startRowDragSession } from './tablePlugins'
import { createTableClickBridge } from './tableClickBridge'
import { useI18n } from '../../i18n'
import { MacroDialog } from '../../components/MacroDialog'
import { registerMacroHost } from '../../lib/macroEngine'
import ShareDialog from '../../components/ShareDialog'
import type { ShareInfo } from '../../components/ShareDialog'
import { CN_FONT_SIZES, resolveFontSizeInput } from '../../lib/cnFontSizes'
import { PrintDialog, PAPER_SIZES } from '../../components/PrintDialog'
import PageFlow from '../../components/PageFlow'
import { Dropdown } from '../../components/Dropdown'
import { Ruler, VerticalRuler } from '../../components/Ruler'
import { MathEditorModal } from './MathEditorModal'
import { TextBoxStylePanel } from './TextBoxStylePanel'
import {
  IconAlignLeft, IconAlignCenter, IconAlignRight, IconAlignJustify,
  IconBulletList, IconNumberList, IconIndentInc, IconIndentDec,
  IconLineSpacing, IconSpaceBefore, IconSpaceAfter,
  IconSuperscript, IconSubscript,
  IconFontColor, IconHighlight, IconShading,
  IconVAlignTop, IconVAlignMiddle, IconVAlignBottom, IconTextDirection,
} from './ribbonIcons'
import type { Document, SpellError, PageNumberConfig, HeaderFooterContent, Backend } from '../../types/udm'

// round90：超宽公式适配回调集。分页重算（插入/移除行内断点）可能改变公式
// 所在行的水平位置，重算结束后统一安排一次重新适配。
const mathFitSetters = new Set<() => void>()
if (typeof window !== 'undefined') {
  ;(window as any).__mathRefit = () => { mathFitSetters.forEach((f) => { try { f() } catch { /* ignore */ } }) }
}

interface Props {
  document: Document
  spellErrors?: SpellError[]
  onChange?: (doc: Document) => void
  // round24 拼写检查改造：拼写检查只由审阅页按钮手动触发（不再自动检查）
  onManualSpellCheck?: (text: string) => void
  spellChecking?: boolean
  zoom?: number
  onZoomChange?: (z: number) => void
  backend?: Backend
  onToast?: (msg: string) => void
  // 会话内已解锁的保护哈希（App 层按文件路径记忆，切标签回来直接可用）
  initialUnlockHash?: string
  // 解锁/加锁成功时回传哈希，App 记入窗口快照（空串 = 已取消保护）
  onUnlockChange?: (hash: string) => void
  // 功能区「保存」按钮：由 App 注入（与 Files > 保存 / Ctrl+S 走同一条路径）
  onSave?: () => void
  // === 公网分享（aitun.cc） ===
  /** 公网共享模式已开启时，文档右上角显示分享按钮 */
  remoteShareEnabled?: boolean
  /** 分享标识（一般用文件路径；未保存文档用窗口 id） */
  shareId?: string
  shareTitle?: string
  shareHtmlToLoad?: string
  shareSaveUrl?: string
  shareReadOnly?: boolean
}

type RibbonTab = 'home' | 'insert' | 'layout' | 'review' | 'view'

const LINE_HEIGHTS = [{ name: '1.0', value: '1.0' }, { name: '1.5', value: '1.5' }, { name: '1.75', value: '1.75' }, { name: '2.0', value: '2.0' }, { name: '固定28pt (公文)', value: '28pt' }, { name: '固定30pt', value: '30pt' }]
// 文字颜色：去重（旧数组有两个 #6B7280）并扩充为 18 色三行，对齐 MS Word 常用色盘
const COLORS = ['#000000','#7F7F7F','#8C4510','#1F3864','#2E75B6','#217046',
                '#404040','#595959','#C45911','#FFC000','#548235','#7030A0',
                '#808080','#BFBFBF','#F2F2F2','#D6DCE4','#DEEBF7','#E2EFD9']
const HL_COLORS = ['#fef08a','#fed7aa','#fca5a5','#bbf7d0','#bfdbfe','#fbcfe8','#e9d5ff','#d4d4d8']

function readBool(key: string): boolean {
  try { return localStorage.getItem(key) === '1' } catch { return false }
}

// === round47：Word 序号样式（编号格式库，对齐 MS Word"定义新编号格式"） ===
// value 直接写入 ordered_list.attrs.style / UDM BulletList.Style，
// Go 端 numFmtOfStyle 据此生成 numbering.xml 的 numFmt/lvlText。
// round48：末尾 "custom" 项打开自定义对话框；常用中文样式（一、二、/壹、贰、）
// 直接内置，免去打开对话框的往返。
export const NUMBERING_STYLES: Array<{ value: string; label: string; sample: string }> = [
  { value: '', label: '1. 2. 3.', sample: '1.' },
  { value: '[n]', label: '[1] [2] [3]', sample: '[1]' },
  { value: '(n)', label: '(1) (2) (3)', sample: '(1)' },
  { value: 'n)', label: '1) 2) 3)', sample: '1)' },
  { value: 'n-', label: '1－ 2－ 3－', sample: '1－' },
  { value: 'circle-num', label: '① ② ③', sample: '①' },
  { value: 'circle-alpha', label: 'ⓐ ⓑ ⓒ', sample: 'ⓐ' },
  { value: 'cjk-ideographic', label: '一、二、三、', sample: '一、' },
  { value: 'chineseCountingThousand|第%1部分', label: '第一部分…', sample: '第一部分' },
  { value: 'chineseLegalSimplified|%1、', label: '壹、贰、叁、', sample: '壹、' },
  { value: 'references', label: '[1] 参考文献', sample: '[文]' },
  { value: 'lower-roman', label: 'i. ii. iii.', sample: 'i.' },
  { value: 'upper-roman', label: 'I. II. III.', sample: 'I.' },
  { value: 'lower-alpha', label: 'a. b. c.', sample: 'a.' },
  { value: 'upper-alpha', label: 'A. B. C.', sample: 'A.' },
]

// round48：自定义编号格式的数字样式表（numFmt → 显示名 + 预览字符）。
// numFmt 直接采用 Word ST_NumberFormat 值，保存往返零转换。
export const NUM_FMT_CHOICES: Array<{ value: string; label: string; render: (n: number) => string }> = [
  { value: 'decimal', label: '1, 2, 3, …', render: n => String(n) },
  { value: 'chineseCounting', label: '一, 二, 三, …', render: n => cjkNum(n) },
  { value: 'chineseLegalSimplified', label: '壹, 贰, 叁, …', render: n => cjkUpperNum(n) },
  { value: 'lowerLetter', label: 'a, b, c, …', render: n => String.fromCharCode(96 + ((n - 1) % 26 + 1)) },
  { value: 'upperLetter', label: 'A, B, C, …', render: n => String.fromCharCode(64 + ((n - 1) % 26 + 1)) },
  { value: 'lowerRoman', label: 'i, ii, iii, …', render: n => romanNum(n).toLowerCase() },
  { value: 'upperRoman', label: 'I, II, III, …', render: n => romanNum(n) },
  { value: 'decimalEnclosedCircle', label: '①, ②, ③, …', render: n => (n >= 1 && n <= 20 ? '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'[n - 1] : String(n)) },
  { value: 'lowerGreek', label: 'α, β, γ, …', render: n => 'αβγδεζηθικλμνξοπρστυφχψω'[(n - 1) % 24] },
]

// 中文小写数字（chineseCounting）：支持到 9999，够列表序号用
function cjkNum(n: number): string {
  const D = '〇一二三四五六七八九'
  if (n < 0) return String(n)
  if (n < 10) return D[n]
  if (n < 20) return '十' + (n % 10 ? D[n % 10] : '')
  if (n < 100) return D[Math.floor(n / 10)] + '十' + (n % 10 ? D[n % 10] : '')
  const parts: string[] = []
  const q = Math.floor(n / 1000), h = Math.floor((n % 1000) / 100), t = Math.floor((n % 100) / 10), o = n % 10
  if (q) parts.push(D[q] + '千')
  if (h) parts.push(D[h] + '百'); else if (q && (t || o)) parts.push('零')
  if (t) parts.push(D[t] + '十'); else if ((q || h) && o) parts.push('零')
  if (o) parts.push(D[o])
  return parts.join('')
}

// 中文大写数字（chineseLegalSimplified）：壹贰叁…
function cjkUpperNum(n: number): string {
  if (n < 1 || n > 99) return cjkNum(n)
  const D = '零壹贰叁肆伍陆柒捌玖'
  if (n < 10) return D[n]
  if (n < 20) return '拾' + (n % 10 ? D[n % 10] : '')
  return D[Math.floor(n / 10)] + '拾' + (n % 10 ? D[n % 10] : '')
}

// 罗马数字（1..3999）
function romanNum(n: number): string {
  if (n < 1 || n > 3999) return String(n)
  const T: Array<[number, string]> = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]
  let out = ''
  for (const [v, s] of T) while (n >= v) { out += s; n -= v }
  return out
}

const listGlyphKey = new PluginKey('listCircleGlyph')

// 圈号数字字符表（U+2460..，与 Word decimalEnclosedCircle 一致，仅到 20）
const CIRCLE_GLYPHS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'
// 圈号字母（Word 无此 numFmt，用带圈字符实现"圈a"）：a-z
const CIRCLE_ALPHA_GLYPHS = 'ⓐⓑⓒⓓⓔⓕⓖⓗⓘⓙⓚⓛⓜⓝⓞⓟⓠⓡⓢⓣⓤⓥⓦⓧⓨⓩ'

/** round47：圈号列表的 li 位置 → 圈号字符 映射（circle-num ①… / circle-alpha ⓐ…）。
 * 用 attribute Decoration 写 data-glyph（绝不能直接改 PM 管理的 DOM ——
 * DOMObserver 会把未知属性变更当作外部干扰回滚，E2E 实证 setAttribute 后
 * 立即被清掉）。CSS ::before content: attr(data-glyph) 渲染。 */
function circleGlyphDecos(doc: any): Array<{ from: number; to: number; glyph: string }> {
  const out: Array<{ from: number; to: number; glyph: string }> = []
  const walk = (node: any, pos: number) => {
    if (node.type.name === 'ordered_list') {
      const style = node.attrs.style || ''
      const glyphs = style === 'circle-num' ? CIRCLE_GLYPHS : style === 'circle-alpha' ? CIRCLE_ALPHA_GLYPHS : ''
      if (glyphs) {
        let i = 0
        node.forEach((child: any, off: number) => {
          if (i < glyphs.length) out.push({ from: pos + 1 + off, to: pos + 1 + off + child.nodeSize, glyph: glyphs[i] })
          i++
        })
      }
    }
    return true
  }
  doc.descendants(walk)
  return out
}

/** 把选区所在有序列表（可多选）的序号样式改为 style。
 * 逻辑：选区覆盖的 ordered_list 节点 setNodeMarkup 改 attrs.style；
 * 光标在列表内时改光标所在列表（对齐 Word：光标在列表中即作用于整个列表）。 */
function setListNumberingStyle(v: any, style: string, start?: number) {
  const { state } = v
  const tr = state.tr
  let touched = 0
  const { from, to } = state.selection
  const attrsOf = (n: any) => start !== undefined ? { ...n.attrs, style, start } : { ...n.attrs, style }
  state.doc.nodesBetween(from, to, (node: any, pos: number) => {
    if (node.type.name === 'ordered_list') {
      tr.setNodeMarkup(pos, undefined, attrsOf(node))
      touched++
    }
    return true
  })
  if (!touched) {
    // 空选区：向上找光标所在的 ordered_list
    const $pos = state.doc.resolve(from)
    for (let d = $pos.depth; d > 0; d--) {
      const n = $pos.node(d)
      if (n.type.name === 'ordered_list') {
        tr.setNodeMarkup($pos.before(d), undefined, attrsOf(n))
        touched++
        break
      }
    }
  }
  if (touched) v.dispatch(tr)
  return touched
}

// === round48：列表 toggle（对齐 MS Word / prosemirror-schema-list 的 liftListItem）===
// 二次点击"有序列表/无序列表"按钮应取消列表：把选区覆盖的 list_item 的内容
// 提升为父级同级块。不引 prosemirror-schema-list（其 liftListItem 依赖
// isValidParent 判断，列表项内是 paragraph+ 的本 schema 同样适用，但为了
// 零新依赖，这里手写等价逻辑：
//   list_item(pos) 的内容 = [pos+1, pos+1+content.size)，切片后 replaceWith
//   到 $pos.before(depth) —— 单 item 时整列表消失，多 item 时只抽出该项。
/** 选区内是否有指定类型的列表（listType: 'ordered_list' | 'bullet_list'） */
function selectionInList(state: any, listType: string): boolean {
  const { from, to } = state.selection
  const $pos = state.doc.resolve(from)
  // 空选区：光标向上找
  if (from === to) {
    for (let d = $pos.depth; d > 0; d--) {
      if ($pos.node(d).type.name === listType) return true
    }
    return false
  }
  let found = false
  state.doc.nodesBetween(from, to, (node: any) => {
    if (node.type.name === listType) { found = true; return false }
    return true
  })
  if (!found) {
    // 选区可能整体在某个列表项内部（未覆盖 ol 边界）
    for (let d = $pos.depth; d > 0; d--) {
      if ($pos.node(d).type.name === listType) return true
    }
  }
  return found
}

/** 取消列表：把列表项内容提升为普通块（返回是否发生变更）。
 * - 选区覆盖多项：只提升覆盖的 list_item（Word 同款局部取消）
 * - 空选区：光标所在列表整体取消（Word 的编号按钮作用于整个连续列表，
 *   只取消一项会让序号断开续号，用户预期是"整个列表去掉"）
 * 从文档后往前处理，避免前面的替换使后面的位置失效。 */
function liftListItems(v: any, listTypes: string[]): boolean {
  const { state } = v
  const { from, to } = state.selection
  const items: Array<{ pos: number; node: any }> = []
  if (from === to) {
    // 空选区：找光标所在的整个列表（限定 listTypes），提升其全部 item
    const $pos = state.doc.resolve(from)
    for (let d = $pos.depth; d > 0; d--) {
      const n = $pos.node(d)
      if (listTypes.includes(n.type.name)) {
        n.forEach((child: any, off: number) => {
          if (child.type.name === 'list_item') items.push({ pos: $pos.before(d) + 1 + off, node: child })
        })
        break
      }
    }
  } else {
    state.doc.nodesBetween(from, to, (node: any, pos: number) => {
      if (node.type.name === 'list_item') items.push({ pos, node })
      return true
    })
    if (!items.length) {
      // 选区可能整体在某个列表项内部（未覆盖 ol 边界）：提升光标所在项
      const $pos = state.doc.resolve(from)
      for (let d = $pos.depth; d > 0; d--) {
        if ($pos.node(d).type.name === 'list_item') {
          items.push({ pos: $pos.before(d), node: $pos.node(d) })
          break
        }
      }
    }
  }
  // 只处理目标列表类型下的 item（父节点是 ordered_list/bullet_list 之一）
  const targets = items.filter(({ pos, node }) => {
    const $p = state.doc.resolve(pos + 1)
    const parent = $p.node($p.depth - 1)
    return parent && listTypes.includes(parent.type.name)
  })
  if (!targets.length) return false
  const tr = state.tr
  // 位置从小到大处理会互相干扰；倒序处理（后面的先提升），每次提升用
  // 当前三态重新 resolve，避免硬编码偏移。
  for (let i = targets.length - 1; i >= 0; i--) {
    const item = targets[i]
    const $item = tr.doc.resolve(item.pos)
    const li = $item.nodeAfter
    if (!li || li.type.name !== 'list_item') continue
    const itemStart = item.pos
    const contentStart = itemStart + 1
    const contentEnd = itemStart + li.nodeSize - 1
    const slice = tr.doc.slice(contentStart, contentEnd)
    tr.replaceRangeWith(itemStart, itemStart + li.nodeSize, slice.content)
  }
  if (tr.docChanged) { v.dispatch(tr.scrollIntoView()); return true }
  return false
}

// round48：Word 式列表包装 —— 选区覆盖的每个顶层块各占一个 list_item。
// PM 自带 wrapIn 把整个选区包成单个 list_item（ol>li>[p1,p2,p3]），三项内容
// 只出一个序号；Word 语义是逐段各自编号（1. 2. 3.）。空选区/选区在容器
// （列表/引用）内部时回退 wrapIn 保持旧行为。返回是否成功。
function wrapInListWord(v: any, listType: string): boolean {
  const { state } = v
  const { from, to, empty } = state.selection
  const nodeType = schema.nodes[listType]
  if (!nodeType) return false
  const liType = schema.nodes.list_item
  // 空选区：光标所在块包成一个 item（与 wrapIn 等价，直接走 wrapIn）
  if (empty) return !!wrapIn(nodeType)(v.state, v.dispatch)
  // 收集选区覆盖的 doc 顶层块（列表容器本身不算——其内部段落随容器走）
  const blocks: Array<{ pos: number; node: any }> = []
  state.doc.nodesBetween(from, to, (node: any, pos: number) => {
    const $p = state.doc.resolve(pos)
    if ($p.depth === 0 && node.isBlock && node.type.name !== 'ordered_list' && node.type.name !== 'bullet_list') {
      blocks.push({ pos, node })
      return false // 顶层块内部不再下钻
    }
    return $p.depth === 0
  })
  if (!blocks.length) return !!wrapIn(nodeType)(v.state, v.dispatch)
  // list_item 的 content 是 'paragraph block*'：非块级可容纳内容回退 wrapIn
  const okBlocks = blocks.every(({ node }) => liType.contentMatch.matchType(node.type))
  if (!okBlocks) return !!wrapIn(nodeType)(v.state, v.dispatch)
  const first = blocks[0], last = blocks[blocks.length - 1]
  const olNode = nodeType.create(null, blocks.map(({ node }) => liType.create(null, node)))
  const tr = state.tr.replaceRangeWith(first.pos, last.pos + last.node.nodeSize, olNode)
  v.dispatch(tr.scrollIntoView())
  return true
}

// === round46：表格多选下的字符样式范围 ===
// CellSelection（行/列/框选/整表选中）的 from/to 是锚点与头单元格的【起始位置】，
// 直接 addMark(from,to) 只覆盖到头单元格开始为止 —— 用户报告"多选表格调字号
// 只有一个格子生效"的根因。此助手把选区展开为逐单元格的文本范围
// （普通文本选区原样返回 [from,to)；空选区返回空数组，由调用方走 storedMarks）。
function selectionMarkRanges(state: any): Array<{ from: number; to: number }> {
  const sel = state.selection as any
  if (sel && sel.$anchorCell && sel.$headCell && typeof sel.forEachCell === 'function') {
    // round64（用户报告：全选表格无法整体设置字体大小、颜色样式等）：
    // 旧实现 nodesBetween(min(sel.from,sel.to), to+1) —— CellSelection 的
    // from/to 是锚点格与头格的【起始位置】，整表选择时区间只从首格起点到
    // 末格起点（末格内容不在内），斜向/整表选择时大量格子漏掉 ——
    // 只有部分格子加粗/改字号。改用 prosemirror-tables 的 forEachCell
    // （按 TableMap 矩形精确枚举全部选中格子），任何选区形态全覆盖。
    const ranges: Array<{ from: number; to: number }> = []
    try {
      sel.forEachCell((node: any, pos: number) => {
        ranges.push({ from: pos + 1, to: pos + node.nodeSize - 1 })
      })
    } catch { /* forEachCell 异常兜底走原区间展开 */ }
    if (ranges.length) return ranges
  }
  const { from, to, empty } = state.selection
  if (empty) return []
  return [{ from, to }]
}

// round46：多范围 toggleMark —— 表格多选（CellSelection）逐格生效；
// 普通选区行为与 prosemirror-commands 的 toggleMark 一致（同属性 toggle 掉，
// 带新属性则替换）。attrs 传 undefined 时为纯加粗/斜体式开关。
function toggleMarkRanges(state: any, dispatch: any, mark: any, attrs?: Record<string, any>) {
  const ranges = selectionMarkRanges(state)
  if (!ranges.length) { toggleMark(mark, attrs as any)(state, dispatch); return }
  const tr = state.tr
  for (const r of ranges) {
    const probePos = Math.max(0, Math.min(r.from, state.doc.content.size - 1))
    const existing = mark.isInSet(state.doc.resolve(probePos).marks())
    const same = existing && (!attrs || JSON.stringify(existing.attrs) === JSON.stringify(attrs || {}))
    if (existing) tr.removeMark(r.from, r.to, mark)
    if (!same) tr.addMark(r.from, r.to, mark.create(attrs || {}))
  }
  dispatch(tr)
}

// 格式刷复制的“字符格式”范围（对齐 MS Word 的字符格式集合）。
// 刻意不包含 link / comment_mark / insert_track / delete_track —— 这些是内容语义
// 或审阅标记，不是格式，被格式刷清掉会破坏链接与修订记录。
const PAINTER_MARK_NAMES = [
  'bold', 'italic', 'underline', 'strikethrough', 'subscript', 'superscript',
  'code', 'fontSize', 'fontFamily', 'textColor', 'highlight', 'charSpacing', 'wordArt',
]

// 对齐 MS Word：光标未选中任何文字时设置字号/字体，作用于光标所在的“词”；
// 光标不在词内（行首、空白、空行）返回 null，调用方退回 storedMarks（供后续输入生效）。
function wordRangeAtCaret(state: any): { from: number; to: number } | null {
  const { empty, $from } = state.selection
  if (!empty) return null
  const parent = $from.parent
  if (!parent.isTextblock) return null
  const text: string = parent.textContent || ''
  if (!text) return null
  const pos = $from.parentOffset
  const isWordChar = (ch: string) => /[\p{L}\p{N}_]/u.test(ch)
  let s = pos, e = pos
  while (s > 0 && isWordChar(text[s - 1])) s--
  while (e < text.length && isWordChar(text[e])) e++
  if (s === e) return null
  const start = $from.start()
  return { from: start + s, to: start + e }
}

// ============ 表格行/列选择插件（对齐 MS Word） ============
// MS Word 交互：鼠标悬停在表格行首左侧边缘出现箭头，单击选中整行；
// 悬停在首行顶部边缘出现下箭头，单击选中整列；按下后拖动可扩展多行/多列。
// 之前只依赖 prosemirror-tables 的框选，用户无法快速选中整行/整列。
function createTableRowColSelectPlugin() {
  let dragMode: '' | 'row' | 'col' = ''
  return new Plugin({
    props: {
      handleDOMEvents: {
        mousedown: (view: any, event: Event) => {
          const e = event as MouseEvent
          if (e.button !== 0) return false
          const td = (e.target as HTMLElement)?.closest?.('td,th') as HTMLElement | null
          if (!td) return false
          const rect = td.getBoundingClientRect()
          const inFirstCol = !(td.previousElementSibling as HTMLElement | null)?.matches?.('td,th')
          const inFirstRow = !(td.parentElement as HTMLElement | null)?.previousElementSibling?.matches?.('tr')
          const nearLeft = e.clientX - rect.left < 6
          const nearTop = e.clientY - rect.top < 6
          if (!((nearLeft && inFirstCol) || (nearTop && inFirstRow))) return false
          dragMode = nearTop && inFirstRow ? 'col' : 'row'
          const cellPosOf = (el: HTMLElement): any => {
            try {
              const $pos = view.state.doc.resolve(view.posAtDOM(el, 0))
              // posAtDOM 给的是单元格内部位置，必须用 cellAround 归一化到单元格起点
              return cellAround($pos)
            } catch { return null }
          }
          const $anchorCell = cellPosOf(td)
          if (!$anchorCell) return false
          const applySelection = (headEl: HTMLElement | null) => {
            if (!headEl) return
            const $headCell = cellPosOf(headEl)
            if (!$headCell) return
            try {
              // rowSelection / colSelection 以锚点行/列展开为整行/整列矩形选区
              const final = dragMode === 'row'
                ? CellSelection.rowSelection($anchorCell, $headCell)
                : CellSelection.colSelection($anchorCell, $headCell)
              view.dispatch(view.state.tr.setSelection(final).scrollIntoView())
            } catch { /* 跨表格或位置无效时忽略 */ }
          }
          applySelection(td)
          const move = (ev: MouseEvent) => {
            if (!dragMode) return
            const el = (ev.target as HTMLElement)?.closest?.('td,th') as HTMLElement | null
            if (el) applySelection(el)
          }
          const up = () => {
            dragMode = ''
            window.removeEventListener('mousemove', move)
            window.removeEventListener('mouseup', up)
          }
          window.addEventListener('mousemove', move)
          window.addEventListener('mouseup', up)
          e.preventDefault()
          return true
        },
      },
    },
  })
}

// ============ 尾随空段落插件（对齐 MS Word） ============
// Word 文档在表格之后永远保留一个段落标记，否则表格后无法点击定位光标输入
// 新文本（用户报告：插入表格后点击表格下方空白处无法输入新内容）。
// 此插件保证文档最后一个块不是表格/列表：若是则自动在末尾补一个空段落。
function createTrailingParagraphPlugin() {
  return new Plugin({
    appendTransaction: (_trs: any, _old: any, newState: any) => {
      const doc = newState.doc
      const last = doc.lastChild
      if (!last) return null
      if (last.type.name === 'paragraph') return null
      if (last.type.name === 'text_box' || last.type.name === 'footnote_section') return null
      const pos = doc.content.size
      return newState.tr.insert(pos, newState.schema.nodes.paragraph.create()).setMeta('addToHistory', false)
    },
  })
}

// 撤销/重做按键兜底（对齐 MS Word）：ProseMirror 的 history 为空时（刚打开文档、
// 切换标签回来、撤销到底之后），Mod-z 在编辑器 keymap 里返回 false，按键会落到
// WebView 自带的可编辑区域 undo 管理器 —— 它回放的是浏览器自己缓存的旧 DOM 快照
// （可能来自另一个文档），DOMObserver 再把整块 DOM 当成一次替换提交，正文就会变成
// 用户说的「很奇怪的状态」。这里排在 keymap 之前：能撤销/重做照常交给 history，
// 不能时直接吞掉按键，原生 undo 永远改写不到正文。
function nativeUndoGuard() {
  return new Plugin({
    props: {
      handleKeyDown(view, event) {
        if (!(event.ctrlKey || event.metaKey) || event.altKey) return false
        const k = event.key.toLowerCase()
        if (k !== 'z' && k !== 'y') return false
        const wantRedo = k === 'y' || event.shiftKey
        const can = wantRedo ? redoDepth(view.state) > 0 : undoDepth(view.state) > 0
        if (can) return false
        event.preventDefault()
        return true
      },
    },
  })
}

function RibbonButton({ icon, label, onClick, active, disabled, title, ...rest }: any) {
  return (
    <button onClick={onClick} disabled={disabled} title={title || label} {...rest}
      // 对齐 MS Office：点击功能区按钮不夺走编辑器焦点（防止原生选区被浏览器折叠、
      // ProseMirror DOMObserver 把 CellSelection 压塌成光标 —— 表格全选后点功能区丢选区的根因）
      onMouseDown={(e: any) => { if (!disabled) e.preventDefault() }}
      className="flex flex-col items-center justify-center gap-0.5 px-1.5 py-1 rounded-md transition-colors min-w-[44px] disabled:opacity-40"
      style={{ background: active ? 'var(--color-primary-light)' : 'transparent', color: active ? 'var(--color-primary)' : 'var(--color-text-secondary)' }}
      onMouseEnter={e => { if (!disabled && !active) e.currentTarget.style.background = 'var(--color-bg-alt)' }}
      onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'transparent' }}>
      <span style={{ fontSize: '15px', lineHeight: 1 }}>{icon}</span>
      <span style={{ fontSize: '10px', fontWeight: 500, whiteSpace: 'nowrap' }}>{label}</span>
    </button>
  )
}

// round52（问题1）：插入表格网格选择器 —— MS Word「插入 > 表格」同款交互。
// 悬停网格实时预览行列数（高亮 NxM），底部文字同步「N x M 表格」，
// 点击即插入；悬空移出则回到 0x0（禁用态）。最多 10x8（Word 默认网格规模）。
function TableInsertGridPopup({ maxRows = 10, maxCols = 8, labels, onPick, onClose }: {
  maxRows?: number; maxCols?: number
  labels: { caption: (r: number, c: number) => string; insert: string; custom?: string }
  onPick: (rows: number, cols: number) => void
  onClose: () => void
}) {
  const [hover, setHover] = useState({ rows: 0, cols: 0 })
  const cellSize = 20
  const gap = 2
  return (
    <>
      {/* 点击外部关闭（mousedown 关闭 —— 不抢编辑器焦点语义） */}
      <div className="fixed inset-0" style={{ zIndex: 90 }} onMouseDown={onClose} />
      <div className="absolute top-full left-0 mt-1 p-2.5 rounded-lg shadow-xl animate-fade-in"
        style={{ zIndex: 95, background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
        onMouseLeave={() => setHover({ rows: 0, cols: 0 })}>
        {/* 动态网格 */}
        <div className="grid" style={{ gridTemplateColumns: `repeat(${maxCols}, ${cellSize}px)`, gap, marginBottom: 6 }}>
          {Array.from({ length: maxRows * maxCols }).map((_, i) => {
            const r = Math.floor(i / maxCols) + 1
            const c = (i % maxCols) + 1
            const on = r <= hover.rows && c <= hover.cols
            return (
              <div key={i}
                onMouseEnter={() => setHover({ rows: r, cols: c })}
                onClick={() => { if (r >= 1 && c >= 1) onPick(r, c) }}
                style={{
                  width: cellSize, height: cellSize,
                  background: on ? 'var(--color-primary)' : 'var(--color-bg-alt)',
                  border: `1px solid ${on ? 'var(--color-primary)' : 'var(--color-border)'}`,
                  borderRadius: 2, cursor: 'pointer',
                  transition: 'background 0.06s',
                }} />
            )
          })}
        </div>
        {/* 底部状态文字：NxM 表格 / 插入表格 */}
        <div className="text-xs text-center pt-1 pb-0.5" style={{ color: hover.rows > 0 ? 'var(--color-text)' : 'var(--color-text-muted)', minWidth: maxCols * cellSize + (maxCols - 1) * gap }}>
          {hover.rows > 0 && hover.cols > 0 ? labels.caption(hover.rows, hover.cols) : (labels.custom || labels.insert)}
        </div>
      </div>
    </>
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

// === 颜色选择面板（共用）：色块网格 + 自动/无色 + 自定义色 ===
// 此前颜色按钮只是"透明按钮+底边框色条"，看起来像空的残缺色块（用户反馈"颜色块按钮显示不全"），
// 弹出面板也只有几个色块。统一为：图标按钮（A+色条）+ 面板带"自动/其他颜色"。
function ColorGrid({ colors, onPick, onClear, clearLabel, customLabel }: { colors: string[]; onPick: (c: string) => void; onClear?: () => void; clearLabel?: string; customLabel?: string }) {
  const [custom, setCustom] = useState('#ff0000')
  return (
    <div style={{ minWidth: 216 }}>
      <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(9, 20px)' }}>
        {colors.map(c => (
          <button key={c} type="button" title={c} onClick={() => onPick(c)}
            className="rounded transition-transform hover:scale-110"
            style={{ width: 20, height: 20, background: c, border: '1px solid rgba(0,0,0,0.18)' }} />
        ))}
      </div>
      <div className="flex items-center gap-2 mt-2 pt-2" style={{ borderTop: '1px solid var(--color-border)' }}>
        {onClear && (
          <button type="button" className="text-xs px-2 py-1 rounded" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }}
            onClick={onClear}>{clearLabel || '自动'}</button>
        )}
        <label className="flex items-center gap-1.5 text-xs cursor-pointer" style={{ color: 'var(--color-text-secondary)' }}>
          {customLabel || '其他颜色'}
          <input type="color" value={custom} onChange={e => { setCustom(e.target.value); onPick(e.target.value) }}
            className="w-7 h-6 rounded cursor-pointer border-0 p-0" />
        </label>
      </div>
    </div>
  )
}

// === 悬浮格式工具栏（对齐 MS Word 选中文本时弹出的 mini toolbar） ===
// 修复点：1) 用 ref 实测宽度做边界收敛，旧版硬编码 300px 在扩充按钮后估不准；
// 2) 颜色面板默认向下弹出，空间不足时自动翻转到上方（旧版固定向上，贴近顶部时被裁剪）；
// 3) 补齐 MS Word mini 栏应有的高频按钮：字号、字色、高亮、对齐、标题。
// SelectionMiniToolbar 已于 round17 移除：悬浮格式工具栏与选区位置冲突、遮挡正文，干扰编辑。
// 加粗/字号/颜色等格式功能保留在 Ribbon「开始」选项卡与右键菜单。

function StyleEditor({ name, initial, onCancel, onSave }: { name: string; initial: StyleFormat; onCancel: () => void; onSave: (f: StyleFormat) => void }) {
  const { t } = useI18n()
  const [fontSize, setFontSize] = useState(initial.fontSize || '')
  const [bold, setBold] = useState(!!initial.bold)
  const [italic, setItalic] = useState(!!initial.italic)
  const [color, setColor] = useState(initial.color || '#000000')
  const [align, setAlign] = useState(initial.align || 'left')
  const save = () => {
    const f: StyleFormat = { bold, italic, color, align }
    if (fontSize) f.fontSize = fontSize
    onSave(f)
  }
  return (
    <div className="style-editor">
      <div className="style-editor-title">{name}</div>
      <label className="style-field"><span>{t('doc.fontSize')}</span><input value={fontSize} onChange={(e) => setFontSize(e.target.value)} placeholder="15px" /></label>
      <label className="style-field"><span>{t('doc.bold')}</span><input type="checkbox" checked={bold} onChange={(e) => setBold(e.target.checked)} /></label>
      <label className="style-field"><span>{t('doc.italic')}</span><input type="checkbox" checked={italic} onChange={(e) => setItalic(e.target.checked)} /></label>
      <label className="style-field"><span>{t('doc.color')}</span><input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>
      <label className="style-field"><span>{t('doc.align')}</span>
        <Dropdown
          className="ribbon-input"
          style={{ width: 140, height: 26 }}
          value={align}
          onChange={v => setAlign(v)}
          options={[
            { label: t('doc.alignLeft'), value: 'left' },
            { label: t('doc.alignCenter'), value: 'center' },
            { label: t('doc.alignRight'), value: 'right' },
            { label: t('doc.alignJustify'), value: 'justify' },
          ]}
        />
      </label>
      <div className="style-editor-actions">
        <button className="btn btn-ghost btn-sm" onClick={onCancel}>{t('doc.cancel')}</button>
        <button className="btn btn-primary btn-sm" onClick={save}>{t('doc.save')}</button>
      </div>
    </div>
  )
}

const PAGE_NUM_FORMATS = [
  { label: '第 {n} 页', value: '第 {n} 页' },
  { label: '第 {n} / 共 {total} 页', value: '第 {n} / 共 {total} 页' },
  { label: '{n}', value: '{n}' },
  { label: 'Page {n} of {total}', value: 'Page {n} of {total}' },
  { label: '— {n} —', value: '— {n} —' },
]

// 页眉/页脚编辑对话框（对齐 MS Word：文字 + 对齐/字号/加粗/斜体/颜色）
function HeaderFooterDialog({ target, initial, labels, onClose, onSave }: {
  target: 'header' | 'footer'
  initial: HeaderFooterContent
  labels: { title: string; text: string; align: string; fontSize: string; ok: string; cancel: string; clear: string }
  onClose: () => void
  onSave: (content: HeaderFooterContent) => void
}) {
  const [text, setText] = useState(initial.text || '')
  const [align, setAlign] = useState<string>(initial.align || 'center')
  const [fontSize, setFontSize] = useState<string>(initial.fontSize ? String(initial.fontSize) : '9')
  const [bold, setBold] = useState(!!initial.bold)
  const [italic, setItalic] = useState(!!initial.italic)
  const [color, setColor] = useState(initial.color ? `#${initial.color}` : '#595959')
  const save = () => {
    const sizeN = parseFloat(fontSize)
    onSave({
      text: text.trim(),
      align,
      fontSize: !isNaN(sizeN) && sizeN > 0 ? sizeN : undefined,
      bold, italic,
      color: color.replace('#', ''),
      fontFamily: initial.fontFamily,
    })
  }
  const selStyle = { background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' } as const
  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()} style={{ width: 430 }}>
        <div className="modal-title">{labels.title}</div>
        <label className="pn-field" style={{ alignItems: 'flex-start' }}>
          <span style={{ marginTop: 4 }}>{labels.text}</span>
          <textarea value={text} onChange={e => setText(e.target.value)} rows={2}
            className="text-xs px-2 py-1 rounded border flex-1" style={selStyle} />
        </label>
        <label className="pn-field"><span>{labels.align}</span>
          <select value={align} onChange={e => setAlign(e.target.value)} className="text-xs px-1 py-1 rounded border" style={{ ...selStyle, width: 140 }}>
            <option value="left">⬅ {labels.align === 'Align' ? 'Left' : '左对齐'}</option>
            <option value="center">↔ {labels.align === 'Align' ? 'Center' : '居中'}</option>
            <option value="right">➡ {labels.align === 'Align' ? 'Right' : '右对齐'}</option>
          </select>
        </label>
        <label className="pn-field"><span>{labels.fontSize}</span>
          <input type="number" min={6} max={48} step={0.5} value={fontSize} onChange={e => setFontSize(e.target.value)}
            className="text-xs px-1 py-1 rounded border" style={{ ...selStyle, width: 80 }} />
        </label>
        <label className="pn-field"><span>&nbsp;</span>
          <span className="flex items-center gap-3 text-xs" style={{ color: 'var(--color-text)' }}>
            <label className="flex items-center gap-1 cursor-pointer"><input type="checkbox" checked={bold} onChange={e => setBold(e.target.checked)} /><b>B</b></label>
            <label className="flex items-center gap-1 cursor-pointer"><input type="checkbox" checked={italic} onChange={e => setItalic(e.target.checked)} /><i>I</i></label>
            <input type="color" value={color} onChange={e => setColor(e.target.value)} className="w-7 h-6 cursor-pointer rounded border" style={{ borderColor: 'var(--color-border)' }} title="Color" />
          </span>
        </label>
        <div className="flex justify-end gap-2 mt-2">
          <button className="btn btn-sm" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }}
            onClick={() => { onSave({ text: '' }); }}>{labels.clear}</button>
          <button className="btn btn-sm" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }} onClick={onClose}>{labels.cancel}</button>
          <button className="btn btn-primary btn-sm" onClick={save} disabled={!text.trim()}>{labels.ok}</button>
        </div>
      </div>
    </div>
  )
}

function PageNumberDialog({ value, onClose, onSave }: {
  value: PageNumberConfig | null
  onClose: () => void
  onSave: (pn: PageNumberConfig) => void
}) {
  const { t } = useI18n()
  const [format, setFormat] = useState(value?.format || '第 {n} 页')
  const [align, setAlign] = useState<('left' | 'center' | 'right')>((value?.align as any) || 'center')
  const [fontSize, setFontSize] = useState(value?.fontSize ? String(value.fontSize / 2) : '9')
  const [color, setColor] = useState(value?.fontColor || '#000000')
  const [bold, setBold] = useState(!!value?.bold)
  const [italic, setItalic] = useState(!!value?.italic)
  const [firstDiff, setFirstDiff] = useState(!!value?.firstPageDifferent)
  const [enabled, setEnabled] = useState(!!value?.enabled)
  const save = () => {
    onSave({
      enabled, format, align,
      fontSize: Math.round(parseFloat(fontSize) * 2) || 18,
      fontColor: color, bold, italic, firstPageDifferent: firstDiff,
    })
  }
  const preview = (format || '第 {n} 页').replace('{n}', '1').replace('{total}', '3')
  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()} style={{ width: 420 }}>
        <div className="modal-title">{t('doc.pageNumSettings')}</div>
        <div className="pn-form">
          <label className="pn-field"><span>{t('doc.enabled')}</span><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /></label>
          <label className="pn-field"><span>{t('doc.pnFormat')}</span>
            <Dropdown
              className="ribbon-input"
              style={{ width: 180, height: 26 }}
              value={format}
              onChange={v => setFormat(v)}
              options={PAGE_NUM_FORMATS.map(f => ({ label: f.label, value: f.value }))}
            />
          </label>
          <label className="pn-field"><span>{t('doc.align')}</span>
            <Dropdown
              className="ribbon-input"
              style={{ width: 140, height: 26 }}
              value={align}
              onChange={v => setAlign(v as any)}
              options={[
                { label: t('doc.alignLeft'), value: 'left' },
                { label: t('doc.alignCenter'), value: 'center' },
                { label: t('doc.alignRight'), value: 'right' },
              ]}
            />
          </label>
          <label className="pn-field"><span>{t('doc.fontSize')}</span><input value={fontSize} onChange={(e) => setFontSize(e.target.value)} placeholder="9" /></label>
          <label className="pn-field"><span>{t('doc.color')}</span><input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>
          <label className="pn-field"><span>{t('doc.bold')}</span><input type="checkbox" checked={bold} onChange={(e) => setBold(e.target.checked)} /></label>
          <label className="pn-field"><span>{t('doc.italic')}</span><input type="checkbox" checked={italic} onChange={(e) => setItalic(e.target.checked)} /></label>
          <label className="pn-field"><span>{t('doc.firstPageDifferent')}</span><input type="checkbox" checked={firstDiff} onChange={(e) => setFirstDiff(e.target.checked)} /></label>
          <div className="pn-preview" style={{
            textAlign: align, fontWeight: bold ? 700 : 400, fontStyle: italic ? 'italic' : 'normal',
            fontSize: `${fontSize}px`, color,
          }}>{preview}</div>
        </div>
        <div className="modal-actions">
          <button className="btn btn-ghost btn-sm" onClick={onClose}>{t('doc.cancel')}</button>
          <button className="btn btn-primary btn-sm" onClick={save}>{t('doc.save')}</button>
        </div>
      </div>
    </div>
  )
}

function ParagraphDialog({ value, onClose, onSave }: {
  value: any
  onClose: () => void
  onSave: (d: any) => void
}) {
  const { t } = useI18n()
  const [d, setD] = useState<any>(value || {})
  const set = (k: string, v: any) => setD((prev: any) => ({ ...prev, [k]: v }))
  const lineNeedsValue = d.lineKind === 'multiple' || d.lineKind === 'exact' || d.lineKind === 'atLeast'
  const outlineOpts = [{ v: 0, l: t('doc.paraBody') }]
  for (let i = 1; i <= 9; i++) outlineOpts.push({ v: i, l: `${t('doc.outlineLevel')} ${i}` })
  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()} style={{ width: 460 }}>
        <div className="modal-title">{t('doc.paraDialog')}</div>
        <div className="pn-form">
          <fieldset className="para-fieldset">
            <legend>{t('doc.paraIndent')}</legend>
            <label className="pn-field"><span>{t('doc.paraLeft')}</span><input type="number" value={d.indentLeft || 0} onChange={e => set('indentLeft', e.target.value)} style={{ width: 70 }} /><span className="pn-unit">{t('doc.paraPx')}</span></label>
            <label className="pn-field"><span>{t('doc.paraRight')}</span><input type="number" value={d.indentRight || 0} onChange={e => set('indentRight', e.target.value)} style={{ width: 70 }} /><span className="pn-unit">{t('doc.paraPx')}</span></label>
            <label className="pn-field"><span>{t('doc.paraSpecial')}</span>
              <Dropdown
                className="ribbon-input"
                style={{ width: 140, height: 26 }}
                value={d.special || 'none'}
                onChange={v => set('special', v)}
                options={[
                  { label: t('doc.paraNone'), value: 'none' },
                  { label: t('doc.paraFirstLine'), value: 'firstLine' },
                  { label: t('doc.paraHanging'), value: 'hanging' },
                ]}
              />
            </label>
            {d.special && d.special !== 'none' && (
              <label className="pn-field"><span>{t('doc.paraBy')}</span><input type="number" value={d.specialBy || 0} onChange={e => set('specialBy', e.target.value)} style={{ width: 70 }} /><span className="pn-unit">{t('doc.paraPx')}</span></label>
            )}
          </fieldset>
          <fieldset className="para-fieldset">
            <legend>{t('doc.paraSpacing')}</legend>
            <label className="pn-field"><span>{t('doc.paraBefore')}</span><input type="number" value={d.spaceBefore || 0} onChange={e => set('spaceBefore', e.target.value)} style={{ width: 70 }} /><span className="pn-unit">{t('doc.paraPt')}</span></label>
            <label className="pn-field"><span>{t('doc.paraAfter')}</span><input type="number" value={d.spaceAfter || 0} onChange={e => set('spaceAfter', e.target.value)} style={{ width: 70 }} /><span className="pn-unit">{t('doc.paraPt')}</span></label>
            <label className="pn-field"><span>{t('doc.paraLine')}</span>
              <Dropdown
                className="ribbon-input"
                style={{ width: 140, height: 26 }}
                value={d.lineKind || 'single'}
                onChange={v => set('lineKind', v)}
                options={[
                  { label: t('doc.paraLineSingle'), value: 'single' },
                  { label: t('doc.paraLine15'), value: '1.5' },
                  { label: t('doc.paraLineDouble'), value: 'double' },
                  { label: t('doc.paraLineMultiple'), value: 'multiple' },
                  { label: t('doc.paraLineExact'), value: 'exact' },
                  { label: t('doc.paraLineAtLeast'), value: 'atLeast' },
                ]}
              />
            </label>
            {lineNeedsValue && (
              <label className="pn-field"><span>{t('doc.paraLineValue')}</span><input type="number" step="0.5" value={d.lineValue || 1} onChange={e => set('lineValue', e.target.value)} style={{ width: 70 }} /><span className="pn-unit">{d.lineKind === 'multiple' ? '' : t('doc.paraPt')}</span></label>
            )}
          </fieldset>
          <fieldset className="para-fieldset">
            <legend>{t('doc.paraBreak')}</legend>
            <label className="pn-field"><span>{t('doc.paraKeepLines')}</span><input type="checkbox" checked={!!d.keepLines} onChange={e => set('keepLines', e.target.checked)} /></label>
            <label className="pn-field"><span>{t('doc.paraKeepWithNext')}</span><input type="checkbox" checked={!!d.keepWithNext} onChange={e => set('keepWithNext', e.target.checked)} /></label>
            <label className="pn-field"><span>{t('doc.paraPageBreakBefore')}</span><input type="checkbox" checked={!!d.pageBreakBefore} onChange={e => set('pageBreakBefore', e.target.checked)} /></label>
            <label className="pn-field"><span>{t('doc.paraOutline')}</span>
              <Dropdown
                className="ribbon-input"
                style={{ width: 160, height: 26 }}
                value={String(d.outlineLevel || 0)}
                onChange={v => set('outlineLevel', Number(v))}
                options={outlineOpts.map(o => ({ label: o.l, value: String(o.v) }))}
              />
            </label>
          </fieldset>
        </div>
        <div className="modal-actions">
          <button className="btn btn-ghost btn-sm" onClick={onClose}>{t('doc.paraCancel')}</button>
          <button className="btn btn-primary btn-sm" onClick={() => onSave(d)}>{t('doc.paraOk')}</button>
        </div>
      </div>
    </div>
  )
}

// round48：自定义编号格式对话框 —— 对齐 MS Word"开始→编号→定义新编号格式"。
// 数字样式（含中文 一/壹/罗马/圈号）+ 前缀 + 后缀 + 起始编号，实时预览；
// 确定后组装 "numFmt|前缀%1后缀" 样式串（Go 端 numFmtOfStyle 透传到
// numbering.xml 的 w:numFmt/w:lvlText，保存往返保真）。
function NumberFormatDialog({ initial, onClose, onSave }: {
  initial: { fmt: string; pre: string; post: string; start: number }
  onClose: () => void
  onSave: (v: { style: string; start: number }) => void
}) {
  const { t } = useI18n()
  const [fmt, setFmt] = useState(initial.fmt || 'decimal')
  const [pre, setPre] = useState(initial.pre || '')
  const [post, setPost] = useState(initial.post || '.')
  const [start, setStart] = useState(initial.start || 1)
  const fmtDef = NUM_FMT_CHOICES.find(f => f.value === fmt) || NUM_FMT_CHOICES[0]
  const startN = Math.max(1, Math.floor(Number(start) || 1))
  const preview = (n: number) => pre + fmtDef.render(n) + post
  const inputStyle = { background: 'var(--color-bg)', color: 'var(--color-text)', border: '1px solid var(--color-border)' } as const
  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()} style={{ width: 430 }}>
        <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 12 }}>{t('doc.numDefine')}</div>
        <label className="pn-field"><span>{t('doc.numFmtLabel')}</span>
          <Dropdown
            className="ribbon-input"
            style={{ width: 190, height: 26 }}
            value={fmt}
            onChange={v => setFmt(v)}
            options={NUM_FMT_CHOICES.map(f => ({ label: f.label, value: f.value }))}
          />
        </label>
        <label className="pn-field"><span>{t('doc.numPrefix')}</span>
          <input type="text" value={pre} placeholder={t('doc.numPrefixPh') || ''} onChange={e => setPre(e.target.value)} style={{ ...inputStyle, flex: 1, maxWidth: 190, padding: '4px 8px', borderRadius: 6 }} />
        </label>
        <label className="pn-field"><span>{t('doc.numSuffix')}</span>
          <input type="text" value={post} placeholder="." onChange={e => setPost(e.target.value)} style={{ ...inputStyle, flex: 1, maxWidth: 190, padding: '4px 8px', borderRadius: 6 }} />
        </label>
        <label className="pn-field"><span>{t('doc.numStart')}</span>
          <input type="number" min={1} value={start} onChange={e => setStart(Number(e.target.value))} style={{ ...inputStyle, width: 90, padding: '4px 8px', borderRadius: 6 }} />
        </label>
        <div style={{ margin: '12px 0', padding: '10px 12px', border: '1px solid var(--color-border)', borderRadius: 8 }}>
          <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginBottom: 6 }}>{t('doc.numPreview')}</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {[0, 1, 2].map(i => (
              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                <span style={{ display: 'inline-block', minWidth: 64, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'pre' }}>{preview(startN + i)}</span>
                <span style={{ color: 'var(--color-text-muted)' }}>{t('doc.numPreviewItem')}</span>
              </div>
            ))}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
          <button className="btn btn-outline btn-sm" onClick={onClose}>{t('doc.cancel')}</button>
          <button className="btn btn-primary btn-sm" onClick={() => onSave({ style: buildNumStyle(fmt, pre, post), start: startN })}>{t('doc.ok')}</button>
        </div>
      </div>
    </div>
  )
}

// 从 PM 文档中提取批注数据（对齐 MS Word 右侧批注栏：批注锚点在正文，批注卡片显示在右侧对应位置）
function extractComments(doc: any): { id: string; author: string; text: string; pos: number }[] {
  const out: { id: string; author: string; text: string; pos: number }[] = []
  doc.descendants((node: any, pos: number) => {
    if (node.type.name === 'comment_mark' && node.attrs && node.attrs.text) {
      out.push({ id: node.attrs.id, author: node.attrs.author || 'User', text: node.attrs.text, pos })
    }
  })
  return out
}

// 从 PM 文档中提取脚注数据（脚注区在编辑器内隐藏渲染，这里仅取数据用于页底脚注区展示/编辑）。
// sectionPos：隐藏脚注区中 footnote_item 的位置（用于编辑/删除）；
// refPos：正文中 footnote 引用标记的位置（用于判断脚注应显示在哪一页）。
type FootnoteData = { num: number; text: string; sectionPos: number; refPos: number; bold?: boolean; italic?: boolean; underline?: boolean; fontSize?: number; color?: string }
function extractFootnotes(doc: any): FootnoteData[] {
  const refs: Record<number, number> = {}
  doc.descendants((node: any, pos: number) => {
    if (node.type.name === 'footnote') {
      const num = Number(node.attrs.num) || 0
      if (num > 0) refs[num] = pos
    }
  })
  const out: FootnoteData[] = []
  doc.descendants((node: any, pos: number) => {
    if (node.type.name === 'footnote_section') {
      node.forEach((child: any, offset: number) => {
        if (child.type.name === 'footnote_item') {
          const num = Number(child.attrs.num) || 1
          // round55：携带条目样式 attrs（页底脚注区渲染粗/斜/下划线/字号/颜色）
          out.push({
            num, text: child.textContent || '', sectionPos: pos + 1 + offset, refPos: refs[num] ?? -1,
            bold: !!child.attrs.bold, italic: !!child.attrs.italic, underline: !!child.attrs.underline,
            fontSize: Number(child.attrs.fontSize) || 0, color: String(child.attrs.color || ''),
          })
        }
      })
    }
  })
  return out
}

export function DocumentEditor({ document, spellErrors = [], onChange, onManualSpellCheck, spellChecking, zoom: zoomProp, onZoomChange, backend, onToast, initialUnlockHash, onUnlockChange, onSave, remoteShareEnabled, shareId, shareTitle, shareHtmlToLoad, shareSaveUrl, shareReadOnly }: Props) {
  const { t, tf, lang } = useI18n()
  const [macroOpen, setMacroOpen] = useState(false)

  // 系统字体库 — 通过 queryLocalFonts() 补充系统已安装字体。
  // 注意：queryLocalFonts 在 WebView2 下返回的 family 多为英文/音译名（如 SimSun），
  // 不会包含「宋体」这类中文显示名；所以不能整体覆盖，要与内置中文字体合并且去重。
  const BUILTIN_FONTS = [
    '宋体', '黑体', '楷体', '仿宋', '微软雅黑', '等线',
    'SimSun', 'SimHei', 'KaiTi', 'FangSong', 'Microsoft YaHei', 'Microsoft JhengHei',
    'Arial', 'Times New Roman', 'Calibri', 'Cambria', 'Georgia', 'Verdana',
    'Tahoma', 'Trebuchet MS', 'Courier New', 'Consolas', 'Lucida Console',
  ]
  const [systemFonts, setSystemFonts] = useState<string[]>([])
  useEffect(() => {
    const w = window as any
    if (w.queryLocalFonts) {
      w.queryLocalFonts().then((fonts: any[]) => {
        if (fonts && fonts.length) {
          const names = Array.from(new Set(fonts.map((f: any) => f.family)))
          setSystemFonts(names)
        }
      }).catch(() => {})
    }
  }, [])

  // 字体下拉列表：内置中文字体优先（保证「宋体/黑体」等一定出现且不被截断），
  // 系统枚举字体作为补充放在后面并限制数量。下拉菜单本身可滚动 (maxHeight 280)。
  // 注意：真实环境 queryLocalFonts 可能返回大量大小写变体（如 "arial"/"Arial"、"cambria"/"Cambria"），
  // 必须与内置字体一起按大小写不敏感去重，否则 FONTS 会出现重复 value → React 渲染菜单时 key 冲突 → removeChild 崩溃。
  const FONT_CAP = 400
  const allFontNames = [...BUILTIN_FONTS, ...systemFonts]
  const seenFont = new Set<string>()
  const dedupedFonts: string[] = []
  for (const f of allFontNames) {
    const key = String(f).toLowerCase()
    if (seenFont.has(key)) continue
    seenFont.add(key)
    dedupedFonts.push(f)
  }
  const FONTS = [
    { name: t('doc.font.default'), value: '' },
    ...dedupedFonts.sort().slice(0, FONT_CAP).map(f => ({ name: f, value: f, fontFamily: f })),
  ]
  // 字号下拉：中文语言显示 MS Word 中文字号（初号～八号），英文显示数值；
  // 值仍是 px 字符串（与内部 fontSize mark 一致）
  const FONT_SIZES = lang === 'zh'
    ? CN_FONT_SIZES.map(s => ({ name: s.name, value: `${s.px}px`, title: `${s.name}（${s.pt}pt / ${s.px}px）` }))
    : [
        { name: '12', value: '12px' }, { name: '15', value: '15px' },
        { name: '18', value: '18px' }, { name: '24', value: '24px' }, { name: '32', value: '32px' },
      ]

  const editorRef = useRef<HTMLDivElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const sheetsLayerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  // ---- JS 宏 API：通过宏对话框的脚本操作当前文档 ----
  const macroApiRef = useRef<any>(null)
  macroApiRef.current = {
    getText: () => {
      const v = viewRef.current; if (!v) return ''
      return v.state.doc.textBetween(0, v.state.doc.content.size, '\n', '\n')
    },
    getParagraphCount: () => {
      const v = viewRef.current; if (!v) return 0
      let n = 0
      v.state.doc.descendants(node => { if (node.type.name === 'paragraph' || node.type.name === 'heading') n++ })
      return n
    },
    getSelectionText: () => {
      const v = viewRef.current; if (!v) return ''
      const { from, to } = v.state.selection
      return v.state.doc.textBetween(from, to, '\n')
    },
    insertText: (text: any) => {
      const v = viewRef.current; if (!v) return
      const str = String(text == null ? '' : text)
      const { from, to } = v.state.selection
      v.dispatch(v.state.tr.insertText(str, from, to))
    },
    appendParagraph: (text: any) => {
      const v = viewRef.current; if (!v) return
      const { schema } = v.state
      if (!schema.nodes.paragraph) return
      const lines = String(text == null ? '' : text).split('\n')
      const tr = v.state.tr
      for (const line of lines) {
        const node = schema.nodes.paragraph.create(null, line ? schema.text(line) : null)
        tr.insert(tr.doc.content.size, node)
      }
      v.dispatch(tr)
    },
    replaceAll: (find: any, replace: any) => {
      const v = viewRef.current; if (!v) return 0
      const f = String(find == null ? '' : find)
      const rpl = String(replace == null ? '' : replace)
      if (!f) return 0
      const { schema } = v.state
      const hits: Array<{ pos: number; node: any }> = []
      v.state.doc.descendants((node, pos) => {
        if (node.isText && node.text && node.text.includes(f)) hits.push({ pos, node })
        return true
      })
      const tr = v.state.tr
      let count = 0
      for (let i = hits.length - 1; i >= 0; i--) {
        const { pos, node } = hits[i]
        const parts = node.text.split(f)
        count += parts.length - 1
        const nt = parts.join(rpl)
        if (!nt) tr.delete(pos, pos + node.nodeSize)
        else if (nt !== node.text) tr.replaceWith(pos, pos + node.nodeSize, schema.text(nt, node.marks))
      }
      if (tr.docChanged) v.dispatch(tr)
      return count
    },
    insertPageBreak: () => {
      const v = viewRef.current; if (!v) return
      const pb = v.state.schema.nodes.page_break
      if (!pb) return
      v.dispatch(v.state.tr.replaceSelectionWith(pb.create()))
    },
  }
  useEffect(() => {
    registerMacroHost('document', () => macroApiRef.current)
    return () => registerMacroHost('document', null)
  }, [])
  const [shareSaving, setShareSaving] = useState(false)
  const shareSavingRef = useRef(false)
  const doShareSave = async () => {
    if (!shareSaveUrl || shareSavingRef.current) return
    shareSavingRef.current = true
    setShareSaving(true)
    const html = viewRef.current?.dom?.innerHTML || ''
    try {
      const r = await fetch(shareSaveUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html }) })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      onToast?.('已保存')
    } catch (e: any) {
      onToast?.('保存失败：' + String(e?.message || e))
    } finally {
      shareSavingRef.current = false
      setShareSaving(false)
    }
  }
  // 标记当前是否处于 PM DOMObserver.flush 调用栈内（用于识别 Chromium 回卷选区后的伪同步事务）
  const inDomObserverFlushRef = useRef(false)
  // 当前选区是否包含可选中文本（用于右键菜单复制/剪切的可用态）
  const hasSelection = () => {
    const v = viewRef.current
    if (!v) return false
    // 只要选区非空就算有选区。旧实现排除了 NodeSelection（图片/文本框/公式等原子节点），
    // 选中图片时右键菜单的「复制/剪切」直接置灰不可点 —— 用户当成“复制按钮是坏的”。
    return !v.state.selection.empty
  }
  // 读取选区/光标处生效的字符格式标记（供格式刷暂存）
  const getActiveMarks = (): Record<string, any> => {
    const v = viewRef.current; if (!v) return {}
    const { state } = v
    const { from, to, empty } = state.selection
    const marks: Record<string, any> = {}
    if (!empty) {
      // 遍历选区内所有文本节点，收集其字符格式标记
      state.doc.nodesBetween(from, to, (node: any) => {
        if (node.isText && node.marks) {
          node.marks.forEach((m: any) => { marks[m.type.name] = m.attrs })
        }
      })
    } else {
      // 仅光标（未选词/段落）：读取光标处生效的字符 marks（兼容“光标置于格式文本上即暂存”）
      const $pos = state.doc.resolve(from)
      $pos.marks().forEach((m: any) => { marks[m.type.name] = m.attrs })
    }
    return marks
  }
  // 格式刷：暂存源格式标记，等待应用到下一次选区。
  // lock=false → 单击模式（应用一次后自动解除，等同 MS Office 单击格式刷）
  // lock=true  → 双击锁定模式（可连续多次应用，等同 MS Office 双击格式刷）
  // 用 ref 持有最新值，避免 ProseMirror Plugin 闭包捕获到过期的 state。
  const [formatPainter, setFormatPainter] = useState<{ marks: Record<string, any>; lock: boolean } | null>(null)
  const formatPainterRef = useRef<{ marks: Record<string, any>; lock: boolean } | null>(null)
  const setPainter = (v: { marks: Record<string, any>; lock: boolean } | null) => {
    formatPainterRef.current = v
    setFormatPainter(v)
  }
  // 格式刷单击/双击的区分：浏览器双击会先触发两次 click 再触发 dblclick，
  // 若不处理会导致两次单击把 lock 态改乱、双击无法关闭。用短延时合并——单击延迟执行，
  // 若期间发生双击则取消单击，由 onDoubleClick 统一处理（进入/退出锁定）。
  // round74（用户主诉①：格式刷有时不行）：源 marks 必须在【点击瞬间】捕获 ——
  // 旧版在 220ms 定时器回调里才调 getActiveMarks()，此时用户往往已点进正文，
  // 读到的是目标位置的空格式/目标自身格式，刷了等于没刷。
  const painterClickTimer = useRef<number | null>(null)
  const handlePainterClick = () => {
    if (painterClickTimer.current) return
    const captured = getActiveMarks()
    painterClickTimer.current = window.setTimeout(() => {
      painterClickTimer.current = null
      // 单击：未激活则开启（非锁定），已激活则关闭
      if (formatPainterRef.current) setPainter(null)
      else setPainter({ marks: captured, lock: false })
    }, 220)
  }
  const handlePainterDouble = () => {
    if (painterClickTimer.current) { clearTimeout(painterClickTimer.current); painterClickTimer.current = null }
    // 双击：已在锁定模式则关闭，否则进入锁定模式（dblclick 即时捕获，无延时竞争）
    if (formatPainterRef.current?.lock) setPainter(null)
    else setPainter({ marks: getActiveMarks(), lock: true })
  }
  // 单击模式：套用后延迟清除格式刷。用防抖而非立即清除，
  // 否则拖选过程中 appendTransaction 每次 mousemove 都会触发并立即清空，导致只刷中前一小段。
  const painterClearTimer = useRef<number | null>(null)
  const schedulePainterClear = () => {
    if (painterClearTimer.current) clearTimeout(painterClearTimer.current)
    painterClearTimer.current = window.setTimeout(() => {
      painterClearTimer.current = null
      setPainter(null)
    }, 350)
  }
  // 拖选标记：mousedown 到 mouseup 之间为 true。此期间 PM 会先派发
  // “折叠光标”事务，格式刷若在此时套用会刷到起点段落并把单击模式提前解除
  // （用户报告“格式刷有时候不行”的根因）。拖选期间跳过，mouseup 后补一次。
  const painterDraggingRef = useRef(false)
  // Esc 退出格式刷锁定模式
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && formatPainterRef.current?.lock) setPainter(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  // 把 DOM 选区重新对齐到 PM 选区 —— execCommand('copy') 复制的是【DOM 选区】，
  // 而右键菜单按钮的 mousedown 会把编辑器焦点夺走、浏览器随即把 DOM 选区折叠成光标
  // （旧实现就是在折叠后的空选区上执行 copy，用户看到的就是「右键复制是坏的」）。
  const restoreDomSelection = (v: any, from: number, to: number): boolean => {
    try {
      const a = v.domAtPos(from)
      const b = v.domAtPos(to)
      const s = (window as any).getSelection()
      if (!s || typeof s.setBaseAndExtent !== 'function') return false
      s.setBaseAndExtent(a.node, a.offset, b.node, b.offset)
      return true
    } catch { return false }
  }
  // 将当前选区序列化为 HTML 并写入系统剪贴板（HTML + 纯文本双格式）；cut=true 时同时删除选区
  const serializeSelectionToClipboard = (v: any, cut: boolean) => {
    const sel = v.state.selection
    if (sel.empty) return
    // 以 ProseMirror 选区为准序列化（不依赖 DOM Selection：失焦后 DOM 选区不可靠）。
    // 个别节点 toDOM 抛异常时再退回 DOM 克隆。
    let html = ''
    let plain = ''
    try {
      const frag = DOMSerializer.fromSchema(schema).serializeFragment(sel.content())
      const div = (window as any).document.createElement('div')
      div.appendChild(frag)
      html = div.innerHTML
    } catch { /* 退回 DOM 克隆 */ }
    try { plain = v.state.doc.textBetween(sel.from, sel.to, '\n\n') } catch { plain = '' }
    if (!html) {
      try {
        const domSel = (window as any).getSelection()
        if (domSel && domSel.rangeCount > 0) {
          const range = domSel.getRangeAt(0)
          if (!range.collapsed) {
            const clone = range.cloneContents()
            const div = (window as any).document.createElement('div')
            div.appendChild(clone)
            html = div.innerHTML
            if (!plain) plain = range.toString()
          }
        }
      } catch { /* ignore */ }
    }
    // 富文本剪贴板：Windows 由主进程写 CF_HTML（WebView2 里 execCommand 不可靠）；
    // macOS(WKWebView)/Linux(WebKitGTK) 的原生 execCommand('copy') 会把 HTML 与纯文本
    // 同时写进系统剪贴板，走 runtime 只能写纯文本 —— 这也是 mac 上右键复制后再粘回
    // 编辑器会丢格式的原因。
    let copied = false
    if (!/Windows/i.test(navigator.userAgent)) {
      try {
        let domSel = (window as any).getSelection()
        // 选区丢失/被折叠时按 PM 选区重建，再执行 copy
        if (!domSel || domSel.rangeCount === 0 || domSel.isCollapsed) restoreDomSelection(v, sel.from, sel.to)
        copied = (document as any).execCommand('copy') !== false
      } catch { copied = false }
    }
    if (!copied) {
      try {
        (window as any).runtime.SetClipboardHtml(html, plain)
        copied = true
      } catch { copied = false }
      if (!copied) {
        try { void (navigator as any).clipboard?.writeText?.(plain) } catch { /* ignore */ }
      }
    }
    if (cut) { v.dispatch(v.state.tr.delete(sel.from, sel.to).scrollIntoView()) }
  }
  // 实测编辑器内容高度，用于让“页面”随内容自动增高，避免多页文档被裁切
  const [pageContentH, setPageContentH] = useState(0)
  // 页底脚注区数据（从 PM 文档提取，避免在正文中渲染脚注）
  const [footnotes, setFootnotes] = useState<FootnoteData[]>([])
  // 每个顶级块所在的页码（由分页引擎回报），用于把脚注显示在引用所在页底部
  const [blockPages, setBlockPages] = useState<number[]>([])
  const blockPagesRef = useRef<number[]>([])  // 供 generateTOC/updateTocPageNumbers 同步读取最新页码
  // 目录页码自动回填：分页引擎每次回报页码即刷新 TOC 条目（等价 MS Word“更新域”）。
  // updateTocPageNumbers 无变化时不派发事务，因此不会形成 dispatch→重算 死循环。
  // round45 震荡防护：回填改变正文 → 触发重分页 → 回报新页码 → 再回填……
  // 分页临界摆动时该反馈环永不收敛。5 秒窗口内最多回填 3 次，正常场景
  // （页码一次就稳）不受影响，摆动时反馈环被有界截断。
  const tocBackfillTsRef = useRef<number[]>([])
  useEffect(() => {
    if (blockPages.length === 0) return
    const timer = setTimeout(() => {
      const now = Date.now()
      const recent = tocBackfillTsRef.current.filter(ts => now - ts < 5000)
      if (recent.length >= 3) return
      tocBackfillTsRef.current = [...recent, now]
      updateTocPageNumbers()
    }, 60)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockPages])
  // 将脚注按“引用所在页”分组，使脚注显示在对应页底部而非文档末尾
  const footnotesByPage = useMemo(() => {
    const map: Record<number, FootnoteData[]> = {}
    const view = viewRef.current
    if (!view || blockPages.length === 0) return map
    const froms: number[] = []
    view.state.doc.forEach((_n: any, from: number) => froms.push(from))
    for (const f of footnotes) {
      if (f.refPos < 0) continue
      let k = 0
      for (let i = 0; i < froms.length; i++) {
        if (froms[i] <= f.refPos) k = i
        else break
      }
      const pg = blockPages[k] ?? 0
      ;(map[pg] ||= []).push(f)
    }
    return map
  }, [footnotes, blockPages])
  // 右侧批注栏数据（对齐 MS Word：批注锚点在正文，卡片显示在右侧对应位置）
  const [comments, setComments] = useState<{ id: string; author: string; text: string; pos: number }[]>([])
  const [activeComment, setActiveComment] = useState<string | null>(null)

  const editFootnote = (f: FootnoteData) => {
    // 打开应用内编辑弹窗（不依赖 window.prompt —— 桌面 WebView 里不可靠）
    // round55：带上节点样式 attrs（粗/斜/下划线/字号/颜色）
    const n = viewRef.current?.state.doc.nodeAt(f.sectionPos)
    const a: any = (n && n.type.name === 'footnote_item' && n.attrs) || {}
    setFootnoteEdit({ num: f.num, text: f.text || '', sectionPos: f.sectionPos, bold: !!a.bold, italic: !!a.italic, underline: !!a.underline, fontSize: Number(a.fontSize) || 0, color: String(a.color || '') })
  }
  // 弹窗确认：写回 footnote_item 节点（round55：含样式 attrs）
  const saveFootnoteEdit = () => {
    const v = viewRef.current
    const fe = footnoteEdit
    if (!v || !fe) return
    const node = v.state.doc.nodeAt(fe.sectionPos)
    if (!node || node.type.name !== 'footnote_item') { setFootnoteEdit(null); return }
    const attrs = {
      num: fe.num, bold: !!fe.bold, italic: !!fe.italic, underline: !!fe.underline,
      fontSize: Number(fe.fontSize) || 0, color: String(fe.color || '').replace('#', ''),
    }
    const item = schema.nodes.footnote_item.create(attrs, fe.text.trim() ? schema.text(fe.text) : null)
    let tr = v.state.tr.replaceWith(fe.sectionPos, fe.sectionPos + node.nodeSize, item)
    // round55 关键：同步更新正文中同编号的脚注引用的 content ——
    // docx 保存（footnotes.xml）以脚注区条目为权威，但引用 attrs.content
    // 也随事务外流（UDM），不同步会在旧链路（.doc 解析回填等）读到旧文。
    v.state.doc.descendants((n2: any, p2: number) => {
      if (n2.type.name === 'footnote' && Number(n2.attrs.num) === fe.num) {
        tr = tr.setNodeMarkup(p2, undefined, { ...n2.attrs, content: fe.text })
        return false
      }
      return true
    })
    v.dispatch(tr)
    setFootnoteEdit(null)
  }
  const deleteFootnote = (f: FootnoteData) => {
    const v = viewRef.current
    if (!v) return
    const node = v.state.doc.nodeAt(f.sectionPos)
    if (!node || node.type.name !== 'footnote_item') return
    // round54：删除最后一个脚注项时连 footnote_section 一起删 ——
    // schema 规定 footnote_section content 是 'footnote_item+'（至少一项），
    // 只删 item 会留下空 section（非法文档，重开/保存都会出问题）。
    const $pos = v.state.doc.resolve(f.sectionPos)
    for (let d = $pos.depth; d > 0; d--) {
      const anc = $pos.node(d)
      if (anc.type.name === 'footnote_section') {
        if (anc.childCount <= 1) {
          const start = $pos.before(d)
          v.dispatch(v.state.tr.delete(start, start + anc.nodeSize))
          return
        }
        break
      }
    }
    v.dispatch(v.state.tr.delete(f.sectionPos, f.sectionPos + node.nodeSize))
  }
  // 复制脚注内容到剪贴板（优先 Clipboard API，回退 execCommand）
  const copyFootnote = (f: FootnoteData) => {
    const text = `${f.num}. ${f.text || ''}`
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(() => fallbackCopy(text))
      } else {
        fallbackCopy(text)
      }
    } catch {
      fallbackCopy(text)
    }
  }
  const fallbackCopy = (text: string) => {
    const docAny = document as any
    const ta = docAny.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    docAny.body.appendChild(ta)
    ta.select()
    try { docAny.execCommand('copy') } catch { /* ignore */ }
    docAny.body.removeChild(ta)
  }
  // 批注卡片编辑态：正在编辑的批注 id（null 表示只读查看）
  const [editingComment, setEditingComment] = useState<string | null>(null)
  // round35（用户反馈"右侧备注缺少连接线"）：两阶段布局。
  // 阶段1 measure：渲染后测量每张卡片自然高度（先全部 top:-9999 离屏渲染，不闪跳）；
  // 阶段2 layout：按文档顺序取锚点 y（.comment-mark 实时 rect），卡片 top 对齐锚点、
  // 与前一张卡冲突时下移（Word 式防重叠），最后回填面板内容高度 + 计算连线端点。
  // 触发：comments/active/编辑态/缩放/分页几何/滚动（rAF 节流）。
  const commentsLayoutTick = useRef(0)
  const runCommentsLayout = () => {
    const scroll = leftScrollRef.current
    const pane = scroll?.querySelector('.comments-pane') as HTMLElement | null
    if (!scroll || !pane) { setCommentCardsLayout({}); setCommentLinks([]); return }
    const sr = scroll.getBoundingClientRect()
    const pr = pane.getBoundingClientRect()
    // 面板顶相对滚动容器顶（面板 sticky，通常 = 0；分栏/对比布局下可能非零）
    const paneOffset = pr.top - sr.top
    // 滚动容器可视高（卡片 clamp 用）——面板 maxHeight 100%，可视高即容器高
    const nextLayout: Record<string, { top: number; height: number }> = {}
    const anchors: { id: string; ay: number; height: number }[] = []
    // round39（用户反馈"批注内容也要自动跟随正文滚动，不能出现连线跨页"）：
    // 卡片/连线都必须限制在「锚点所在纸页的垂直范围」内 —— 与 Word 审阅一致，
    // 一张纸只显示属于本页的批注。锚点页 = 锚点 rect 落在哪张 .pg-paper 上。
    // 页范围换算到面板 sticky 坐标系：pageTop - pr.top（与锚点同法）。
    const pageBands: { top: number; bottom: number }[] = []
    for (const paper of scroll.querySelectorAll('.pg-paper')) {
      const rr = (paper as HTMLElement).getBoundingClientRect()
      if (rr.height > 40) pageBands.push({ top: rr.top - pr.top, bottom: rr.bottom - pr.top })
    }
    pageBands.sort((a, b) => a.top - b.top)
    const bandOf = (markTopInPane: number): { top: number; bottom: number } | null => {
      for (const b of pageBands) if (markTopInPane >= b.top - 1 && markTopInPane <= b.bottom + 1) return b
      return null
    }
    // 阶段1：测量自然高度
    const heights: Record<string, number> = {}
    for (const c of comments) {
      const card = pane.querySelector(`#comment-card-${CSS.escape(c.id)}`) as HTMLElement | null
      if (card) heights[c.id] = card.offsetHeight
    }
    // 阶段2：锚点 y（相对面板顶）→ 卡片 top 防重叠堆叠
    let prevBottom = -Infinity
    for (const c of comments) {
      const h = heights[c.id] ?? 64
      const mark = scroll.querySelector(`.comment-mark[data-comment-id="${CSS.escape(c.id)}"]`) as HTMLElement | null
      // 锚点相对面板顶：rect.top - sr.top 为相对容器内容顶（含滚动量），
      // 面板是 sticky 的 —— 面板内容不随滚动平移，锚点随滚动平移。
      // 两者须在同一坐标系：把锚点换算到「面板 sticky 视口」= rect.top - pr.top + 当前堆叠游标基线。
      let top: number
      let hidden = false
      let markBand: { top: number; bottom: number } | null = null
      if (mark) {
        const mr = mark.getBoundingClientRect()
        const markTopInPane = mr.top - pr.top
        top = markTopInPane + mr.height / 2 - h / 2
        markBand = bandOf(markTopInPane)
      } else {
        top = prevBottom === -Infinity ? 30 : prevBottom + 10
      }
      // 首卡不小于面板顶（标题下方），其后只做防重叠 —— 不做底部钳制：
      // round38 根因：maxTop=viewH-h-4 曾把卡片强行压回可视窗口，长文档
      // 多批注时锚点已滚远而卡片被钉在窗口底（用户反馈"批注不跟正文走"）。
      // Word 式行为：卡片 top 始终对齐锚点（相对 sticky 面板顶），
      // 锚点滚出视口的卡片自然落在面板可视区外，由面板 overflow 剪切。
      // round40 修正：clamp 30 仅在锚点本身在面板顶以下时生效 ——
      // 锚点已滚出视口上方（markTopInPane < 0）时卡片必须跟随锚点离开
      // （否则卡片被钉在面板顶而锚点在 -600px，连线/对齐全部断裂；
      // round38 E2E Enter30 用例实测复现）。跟随出视口由 overflow 剪切。
      const markTopForClamp = mark ? (mark.getBoundingClientRect().top - pr.top) : top
      if (markTopForClamp >= 0) top = Math.max(top, 30)
      if (top < prevBottom) top = prevBottom + 8
      // round39 同页约束：卡片必须完整落在锚点所在纸页的页带内。
      // 页带放不下（页尾锚点 + 长卡片）或锚点不在任何纸页上 → 隐藏卡片
      //（Word 同样不跨页显示批注）。防重叠下移也以页带底为界 ——
      // 本页放不下时宁可隐藏，绝不溢出到下一页（用户反馈"连线跨页"）。
      if (markBand) {
        if (markBand.bottom - markBand.top < h + 8) {
          hidden = true
        } else {
          top = Math.max(top, markBand.top + 4)
          if (top + h > markBand.bottom - 4) {
            // 优先向上收（贴页带底），仍放不下则隐藏
            top = markBand.bottom - 4 - h
            if (top < markBand.top + 4 || top < prevBottom) hidden = true
          }
          if (!hidden && top < prevBottom) top = prevBottom + 8
          if (!hidden && top + h > markBand.bottom - 4) hidden = true
        }
      } else if (mark) {
        // 有锚点但锚点不在任何纸页（极端：纸页层未渲染/折叠异常）→ 保持显示不隐藏
      }
      nextLayout[c.id] = { top: hidden ? -9999 : top, height: h }
      anchors.push({ id: c.id, ay: (hidden ? -9999 : top) + h / 2, height: h })
      if (!hidden) prevBottom = top + h
    }
    setCommentCardsLayout(nextLayout)
    // 阶段3：连线端点（锚点右缘 → 面板左缘，卡片中心 y）
    // round39：连线 y 端点同样钳进锚点页带 —— 锚点本身贴近页边界时
    // 连线不得伸出纸页外（视觉上"跨页"）。卡片隐藏的批注不画连线。
    const links: { id: string; x1: number; y1: number; x2: number; y2: number; cx: number }[] = []
    for (const c of comments) {
      const mark = scroll.querySelector(`.comment-mark[data-comment-id="${CSS.escape(c.id)}"]`) as HTMLElement | null
      const lay = nextLayout[c.id]
      if (!mark || !lay || lay.top <= -9999) continue
      const mr = mark.getBoundingClientRect()
      const markTopInPane = mr.top - pr.top
      const band = bandOf(markTopInPane)
      let y1 = mr.top + mr.height / 2 - sr.top
      let y2 = paneOffset + lay.top + lay.height / 2
      if (band) {
        // band 坐标系 = 面板顶基（top/bottom 均相对 pr.top）；
        // y1/y2 为「相对滚动容器内容顶」坐标（sr.top 基）。
        // 同基换算：band 顶/底加 paneOffset 即得 sr 基坐标，两端口都钳进页带。
        const bTopSr = band.top + paneOffset
        const bBotSr = band.bottom + paneOffset
        y1 = Math.min(Math.max(y1, bTopSr + 2), bBotSr - 2)
        y2 = Math.min(Math.max(y2, bTopSr + 2), bBotSr - 2)
      }
      links.push({
        id: c.id,
        x1: mr.right - sr.left,
        y1,
        x2: pr.left - sr.left - 5,
        y2,
        cx: pr.left - sr.left,
      })
    }
    setCommentLinks(links)
  }
  const editComment = async (id: string) => {
    const v = viewRef.current; if (!v) return
    const idx = comments.findIndex(c => c.id === id); if (idx < 0) return
    const cur = comments[idx]
    const newText = await askText(t('doc.prompt.comment') || '编辑批注：', cur.text)
    if (newText === null) return
    const node = v.state.doc.nodeAt(cur.pos)
    if (!node || node.type.name !== 'comment_mark') return
    const item = schema.nodes.comment_mark.create({ id: cur.id, author: cur.author, text: newText })
    const tr = v.state.tr.replaceWith(cur.pos, cur.pos + node.nodeSize, item)
    v.dispatch(tr); focusNoJump()
    try { setComments(extractComments(v.state.doc)) } catch (e) { /* ignore */ }
  }
  const deleteComment = (id: string) => {
    const v = viewRef.current; if (!v) return
    const cur = comments.find(c => c.id === id); if (!cur) return
    const node = v.state.doc.nodeAt(cur.pos)
    if (!node || node.type.name !== 'comment_mark') return
    v.dispatch(v.state.tr.delete(cur.pos, cur.pos + node.nodeSize))
    setActiveComment(null)
    try { setComments(extractComments(v.state.doc)) } catch (e) { /* ignore */ }
  }
  const goToComment = (id: string) => {
    const v = viewRef.current; if (!v) return
    const cur = comments.find(c => c.id === id); if (!cur) return
    const node = v.state.doc.nodeAt(cur.pos)
    if (!node || node.type.name !== 'comment_mark') return
    setActiveComment(id)
    const from = cur.pos
    const to = cur.pos + node.nodeSize
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, from, to)))
    focusNoJump()
  }
  const onChangeRef = useRef(onChange)
  const onManualSpellCheckRef = useRef(onManualSpellCheck)
  // 用 ref 持有最新 document，供 ProseMirror 闭包（dispatchTransaction）读取，避免捕获到过期的 props。
  const documentRef = useRef<any>(document)
  documentRef.current = document
  const trackChangesRef = useRef(false)
  // 记录本组件最近一次通过 onChange 向外发出的 UDM 引用，
  // 用于区分「外部加载了新文档」与「自身编辑回流」，避免把用户编辑覆盖回旧内容。
  const lastEmittedRef = useRef<any>(null)
  const [pageNumber, setPageNumber] = useState<PageNumberConfig | null>(() => {
    const pn = (document as any)?.pageNumber
    return pn ? { ...pn } : null
  })
  const pageNumberRef = useRef<PageNumberConfig | null>(pageNumber)
  pageNumberRef.current = pageNumber
  onChangeRef.current = onChange
  onManualSpellCheckRef.current = onManualSpellCheck

  const [styles, setStyles] = useState<Record<string, StyleFormat>>(() => {
    const init: Record<string, StyleFormat> = {}
    // 共享会话/智能体写入的 styles 可能是 {} 或非法值（不是数组），
    // 直接 for...of 会抛 TypeError 导致整页崩溃 —— 只接受数组且逐项校验
    const defs = Array.isArray(document.styles) ? document.styles : []
    for (const s of defs) {
      if (s && typeof s === 'object' && typeof s.name === 'string' && s.name) {
        init[s.name] = styleDefToFormat(s.props)
      }
    }
    return init
  })
  const [showStyles, setShowStyles] = useState(false)
  const [styleSearch, setStyleSearch] = useState('')
  const [editingStyle, setEditingStyle] = useState<string | null>(null)
  const stylesRef = useRef(styles); stylesRef.current = styles


  const [activeMarks, setActiveMarks] = useState<Set<string>>(new Set())
  const [activeAttrs, setActiveAttrs] = useState<any>({})
  const [cellVAlign, setCellVAlignState] = useState('')  // 当前单元格垂直对齐（表格工具栏高亮用）
  // round47：光标所在有序列表的序号样式（编号格式下拉高亮用）
  const [activeNumStyle, setActiveNumStyle] = useState('')
  // round48：列表 toggle 按钮激活态 + 当前列表起始号（自定义编号对话框初值）
  const [inOrderedList, setInOrderedList] = useState(false)
  const [inBulletList, setInBulletList] = useState(false)
  const [activeNumStart, setActiveNumStart] = useState(1)
  const [showNumDialog, setShowNumDialog] = useState(false)
  const [activeFont, setActiveFont] = useState('')
  const [activeFontSize, setActiveFontSize] = useState('')
  const [activeColor, setActiveColor] = useState('')
  const [activeCharSpacing, setActiveCharSpacing] = useState('')
  const [activeIsImage, setActiveIsImage] = useState(false)
  const [activeIsShape, setActiveIsShape] = useState(false)
  // 当前选中的 text_box 节点（用于浮动属性面板）
  const [activeTextBox, setActiveTextBox] = useState<{ node: any; pos: number } | null>(null)
  const [, setTick] = useState(0)
  // round71 性能：上次 updateActiveState 的状态签名（没变化就不 setState，避免整组件重渲染）
  const activeSigRef = useRef('')
  const [focused, setFocused] = useState(false)
  const [ribbonTab, setRibbonTab] = useState<RibbonTab>('home')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [replaceQuery, setReplaceQuery] = useState('')
  const [matchCount, setMatchCount] = useState(0)
  const [activeMatch, setActiveMatch] = useState(-1)
  const [zoomInternal, setZoomInternal] = useState<number>(() => {
    try { const z = parseInt(localStorage.getItem('samoffice_zoom') || '100', 10); return isNaN(z) ? 100 : Math.max(20, Math.min(300, z)) } catch { return 100 }
  })
  // r44：外部 zoomProp 异常值（<20 或 >300，如历史快照的 1）兜底 100，避免 scale(0.01)=1% 视图
  // 下限放到 20%：窄屏（手机）需要缩到 ~45% 才能让整页正文落在屏幕内
  const zoomRaw = zoomProp ?? zoomInternal
  const zoom = Number.isFinite(zoomRaw) && zoomRaw >= 20 && zoomRaw <= 300 ? zoomRaw : 100
  const [viewMode, setViewMode] = useState<'edit' | 'pages'>('edit')
  const editZoom = zoom
  // 多页预览流的外层占位尺寸（内层用 transform: scale 缩放，只改合成不改布局）
  const flowInnerRef = useRef<HTMLDivElement | null>(null)
  const [flowSize, setFlowSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    if (viewMode !== 'pages') return
    const el = flowInnerRef.current
    if (!el) return
    const upd = () => {
      const w = el.offsetWidth, h = el.offsetHeight
      setFlowSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    upd()
    const ro = new ResizeObserver(upd)
    ro.observe(el)
    return () => ro.disconnect()
  }, [viewMode])
  const setZoom = (z: number) => {
    const v = Math.max(20, Math.min(300, z))
    setZoomInternal(v)
    try { localStorage.setItem('samoffice_zoom', String(v)) } catch { /* ignore */ }
    if (onZoomChange) onZoomChange(v)
  }
  const [trackChanges, setTrackChanges] = useState(false)
  trackChangesRef.current = trackChanges
  const [printPreview, setPrintPreview] = useState(false)
  const [printDialogOpen, setPrintDialogOpen] = useState(false)
  // round56：打印选定区域 —— 打开对话框时对当前选区做快照（HTML 片段）
  const [printSelectionHTML, setPrintSelectionHTML] = useState<string | null>(null)

  // ── round57：多页预览视图 + 打印克隆共享构建 ──
  // 视图模式：'edit' 编辑 | 'pages' 多页预览（覆盖层常驻 display 切换，
  // 避免 pm-host 兄弟条件渲染触发 React/ProseMirror removeChild 冲突）
  const [pagesViewCount, setPagesViewCount] = useState(1)
  // 多页视图（对齐 MS Word「多页/一屏 N 页」）：每行页数由显示比例与页面宽度自动决定
  const [viewportW, setViewportW] = useState(0)
  const pagesWrapRef = useRef<HTMLDivElement | null>(null)
  // 每次进入多页预览都换一个内容缓存键 → PageFlow 只克隆一次文档 DOM，
  // 之后在这个浮层里缩放/滚动都复用同一份内容（大文档不再每次缩放重克隆）
  const [pagesEpoch, setPagesEpoch] = useState(0)
  const openPages = () => { setPagesEpoch(e => e + 1); setViewMode('pages') }


  const [inTable, setInTable] = useState(false)
  // 表格边框工具（对齐 MS Word 表格工具“边框”预设）：预设下拉 + 线色 + 线宽
  const [showTableBorderMenu, setShowTableBorderMenu] = useState(false)
  const [tableBorderColor, setTableBorderColor] = useState('#000000')
  // round70（问题3）：线宽改为可输入数字的文本态（pt，支持小数如 2.25）
  const [tableBorderWidthText, setTableBorderWidthText] = useState('1')
  // round70（问题2）：自绘色板弹层开关（原生 input[type=color] 在 Wails WebView2
  // 点击不弹系统取色器 → 用户"线色按钮点击无效"）
  const [showTableBorderColorPicker, setShowTableBorderColorPicker] = useState(false)
  // round70（问题3）：线色/线宽【立即应用】—— 有表格选区时直接把样式打到
  // 当前选区边框（preset 'all' 参与边全 true = 保持现有线，只带新 color/width）。
  // 旧版必须"改色/宽后再点一次预设"才生效，用户感知"选了没变化"。
  // round70（压塌恢复）：菜单开着期间 Chromium 可能因选区内节点变动
  //（分页/装饰重渲染）自行回卷 DOM 选区，PM 同步后把 CellSelection 压塌成
  // 光标（实测第 3 次点预设时发生，边框只作用单格）。打开菜单时快照选区，
  // 应用预设/样式前若已塌则先恢复 —— 只在边框菜单场景生效，零误伤。
  const savedBorderSelRef = useRef<any>(null)
  const ensureBorderSelection = (): any => {
    const v = viewRef.current; if (!v) return null
    const sel = v.state.selection as any
    if (sel instanceof CellSelection) { savedBorderSelRef.current = sel; return v }
    const saved = savedBorderSelRef.current
    if (saved) {
      try {
        v.dispatch(v.state.tr.setSelection(saved))
        savedBorderSelRef.current = saved.map ? saved.map(v.state.doc, v.state.tr.mapping) : saved
        return v
      } catch { savedBorderSelRef.current = null }
    }
    return v
  }
  const applyBorderStyleNow = (kind: 'color' | 'width', val: string | number) => {
    const v = ensureBorderSelection(); if (!v) return
    const opts = kind === 'color' ? { color: String(val) } : { width: Number(val) }
    setCellBorders(v.state, v.dispatch, 'all', opts)
  }
  // round52（问题1）：插入表格的 MS Word 式动态行列网格选择器
  const [showTableGridPopup, setShowTableGridPopup] = useState(false)
  const [tableGridHover, setTableGridHover] = useState({ rows: 0, cols: 0 })
  const [watermark, setWatermark] = useState('')
  // 自动调整下拉（对齐 MS Word 表格工具「自动调整」：根据内容/根据窗口/固定列宽）
  const [showAutoFitMenu, setShowAutoFitMenu] = useState(false)
  const [showContextMenu, setShowContextMenu] = useState(false)
  const [contextMenuPos, setContextMenuPos] = useState({ x: 0, y: 0 })
  // 右键菜单触发时，光标/点击是否落在 text_box（文本框/形状）上
  const [contextMenuOnTextBox, setContextMenuOnTextBox] = useState(false)
  const contextMenuBoxRef = useRef<HTMLElement | null>(null)
  const [showShapePanel, setShowShapePanel] = useState(false)
  const [showArtPanel, setShowArtPanel] = useState(false)
  // 艺术字样式面板的入口来源：开始▸字体 与 插入▸艺术字 共用同一个面板，
  // 只渲染触发它的那个入口，避免两处同时弹出。
  const [artAnchor, setArtAnchor] = useState<'home' | 'insert'>('insert')
  // 独立公式编辑器弹窗（全屏模态）
  const [showMathModal, setShowMathModal] = useState(false)
  const [mathEdit, setMathEdit] = useState<{ latex: string; inline: boolean; pos: number | null; fontSize: string; omml: string }>({ latex: '', inline: false, pos: null, fontSize: '', omml: '' })
  // 独立的“插入符号”小面板（与公式弹窗分开，不复用）
  const [showSymbolPanel, setShowSymbolPanel] = useState(false)
  const [symbolCategory, setSymbolCategory] = useState<'greek' | 'latin' | 'circled' | 'roman' | 'math' | 'arrows'>('greek')
  // 二级颜色/底纹/背景弹出菜单 — 统一改为 click 触发，避免 hover 残留导致重叠
  const [showColorPopup, setShowColorPopup] = useState(false)
  const [showHighlightPopup, setShowHighlightPopup] = useState(false)
  const [showShadingPopup, setShowShadingPopup] = useState(false)
  const [showBgColorPopup, setShowBgColorPopup] = useState(false)
  // 迷你工具栏颜色弹出菜单 (统一改为 click 触发，与主 ribbon 保持一致)
  const [showMiniColorPopup, setShowMiniColorPopup] = useState(false)
  // 艺术字样式面板：开始▸字体 与 插入▸艺术字 两个入口共用同一份 UI。
  const renderArtStyles = (anchor: 'home' | 'insert') => {
    if (!showArtPanel || artAnchor !== anchor) return null
    const arts = [
      { name: t('art.shadow') || '阴影', style: 'shadow', color: '#4f46e5' },
      { name: t('art.gradient') || '渐变', style: 'gradient', color: '#667eea' },
      { name: t('art.glow') || '发光', style: 'glow', color: '#10b981' },
      { name: t('art.outline') || '描边', style: 'outline', color: '#3b82f6' },
      { name: t('art.3d') || '3D', style: '3d', color: '#f59e0b' },
      { name: t('art.red') || '红字', style: 'shadow', color: '#ef4444' },
    ]
    const insertArt = async (p: { name: string; style: string; color: string }) => {
      const text = await askText(t('doc.prompt.wordArt')); if (!text) return
      const v = viewRef.current; if (!v) return
      const marks: any[] = [schema.marks.bold.create(), schema.marks.fontSize.create({ size: '36px' }), schema.marks.wordArt.create({ style: p.style })]
      if (p.style !== 'gradient' && p.style !== 'outline') marks.push(schema.marks.textColor.create({ color: p.color }))
      v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.paragraph.create({ align: 'center' }, schema.text(text, marks))))
      focusNoJump(); setShowArtPanel(false)
    }
    return (
      <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', zIndex: 50 }}>
        <div className="grid grid-cols-3 gap-2">
          {arts.map(p => (
            <button key={p.name} onClick={() => insertArt(p)} className="flex flex-col items-center gap-1 p-2 rounded-md transition-colors hover:bg-slate-100" style={{ minWidth: 72 }}>
              <span style={{ fontSize: '18px', fontWeight: 700, color: p.color, textShadow: p.style === 'shadow' ? '2px 2px 4px rgba(0,0,0,0.4)' : p.style === 'glow' ? '0 0 10px ' + p.color : p.style === '3d' ? '1px 1px 0 #ccc, 2px 2px 0 #bbb, 3px 3px 6px rgba(0,0,0,0.3)' : 'none' }}>{p.name.charAt(0)}a</span>
              <span style={{ fontSize: '10px', color: 'var(--color-text-secondary)' }}>{p.name}</span>
            </button>
          ))}
        </div>
      </div>
    )
  }

  // 弹出面板互斥：打开任一面板时关闭其他面板，避免多个弹出菜单重叠
  type PanelName = 'shape' | 'art' | 'color' | 'highlight' | 'shading' | 'bgColor'
  const openPanel = (which: PanelName) => {
    setShowShapePanel(which === 'shape' ? !showShapePanel : false)
    setShowArtPanel(which === 'art' ? !showArtPanel : false)
    setShowColorPopup(which === 'color' ? !showColorPopup : false)
    setShowHighlightPopup(which === 'highlight' ? !showHighlightPopup : false)
    setShowShadingPopup(which === 'shading' ? !showShadingPopup : false)
    setShowBgColorPopup(which === 'bgColor' ? !showBgColorPopup : false)
  }
  const closeAllPanels = () => {
    setShowShapePanel(false); setShowArtPanel(false)
    setShowColorPopup(false); setShowHighlightPopup(false)
    setShowShadingPopup(false); setShowBgColorPopup(false)
    setShowMathModal(false); setShowSymbolPanel(false)
  }
  // 公式弹窗与符号面板的互斥切换（与 ribbon 其他弹出面板独立）
  const openPanel2 = (which: 'formula' | 'symbol') => {
    setShowMathModal(which === 'formula' ? !showMathModal : false)
    setShowSymbolPanel(which === 'symbol' ? !showSymbolPanel : false)
    setShowShapePanel(false); setShowArtPanel(false)
    setShowColorPopup(false); setShowHighlightPopup(false)
    setShowShadingPopup(false); setShowBgColorPopup(false)
  }
  const anyPanelOpen = showShapePanel || showArtPanel || showColorPopup || showHighlightPopup || showShadingPopup || showBgColorPopup || showMathModal || showSymbolPanel
  // 护眼/背景色: white / #c7edcc (护眼绿) / #f5f5dc (豆沙) / #faf3e0 (米黄)
  // 夜间模式：纸张保持接近白色（#f2f3f5，比纯白稍暗一点），与 Word「纸张颜色」及最终打印效果一致；
  // 纸是浅色，所以暗色主题下正文文字固定用深色（见 index.css 的 [data-theme="dark"] .ProseMirror）。
  const DARK_PAPER = '#f2f3f5'
  const [isDarkTheme, setIsDarkTheme] = useState<boolean>(() => typeof window !== 'undefined' && window.document.documentElement.getAttribute('data-theme') === 'dark')
  useEffect(() => {
    const el = window.document.documentElement
    const sync = () => setIsDarkTheme(el.getAttribute('data-theme') === 'dark')
    const obs = new MutationObserver(sync)
    obs.observe(el, { attributes: true, attributeFilter: ['data-theme'] })
    sync()
    return () => obs.disconnect()
  }, [])
  const [bgColorPref, setBgColorPref] = useState<string | null>(() => {
    try { return localStorage.getItem('samoffice_bg_color') } catch { return null }
  })
  // 白纸在暗色主题下等同于「未选择」—— 避免历史遗留的 #ffffff 把夜间模式又变回白纸
  const bgColor = bgColorPref && !(isDarkTheme && bgColorPref.toLowerCase() === '#ffffff')
    ? bgColorPref
    : (isDarkTheme ? DARK_PAPER : '#ffffff')
  const setBgColorPersist = (c: string) => { try { localStorage.setItem('samoffice_bg_color', c) } catch { /* ignore */ }; setBgColorPref(c) }

  // === 公网分享（只读 / 可编辑两个带 token 的地址） ===
  const [shareOpen, setShareOpen] = useState(false)
  const [shareInfo, setShareInfo] = useState<ShareInfo | null>(null)
  const [shareError, setShareError] = useState('')
  const [shareBusy, setShareBusy] = useState(false)
  const shareVersionRef = useRef(0)
  const lastPushedRef = useRef('')
  const shareIdRef = useRef('doc')
  shareIdRef.current = shareId || 'untitled'
  const shareTitleRef = useRef('')
  shareTitleRef.current = shareTitle || t('doc.shareUntitled')

  const openShare = async () => {
    setShareOpen(true)
    setShareError('')
    const api = (window as any).go?.main?.App
    if (!api?.ShareDocument) {
      setShareError(t('doc.shareNeedDesktop'))
      return
    }
    const html = viewRef.current?.dom.innerHTML || ''
    try {
      const info = await api.ShareDocument(shareIdRef.current, shareTitleRef.current, html)
      setShareInfo(info as ShareInfo)
      shareVersionRef.current = Number((info as ShareInfo)?.version) || 0
      lastPushedRef.current = html
    } catch (e: any) {
      setShareError(String(e?.message || e))
    }
  }

  const regenerateShare = async () => {
    const api = (window as any).go?.main?.App
    if (!api?.ShareRegenerate) return
    setShareBusy(true)
    try {
      const info = await api.ShareRegenerate(shareIdRef.current)
      setShareInfo(info as ShareInfo)
      shareVersionRef.current = Number((info as ShareInfo)?.version) || 0
      onToast?.(t('doc.shareRegenDone'))
    } catch (e: any) {
      onToast?.(String(e?.message || e))
    } finally {
      setShareBusy(false)
    }
  }

  // 远端 HTML 往返时浏览器会把颜色序列化成 rgb()，统一还原成 #rrggbb（与 UDM/docx 一致）
  const normalizeColorHex = (c: string): string => {
    const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c || '')
    if (!m) return c
    return '#' + [m[1], m[2], m[3]].map(v => Number(v).toString(16).padStart(2, '0')).join('')
  }
  const normalizeShareNode = (node: any): any => {
    const kids: any[] = []
    node.forEach((ch: any) => kids.push(normalizeShareNode(ch)))
    if (node.isText) {
      const marks = node.marks.map((mk: any) => {
        const attrs: any = { ...mk.attrs }
        let changed = false
        for (const key of ['color', 'background', 'bgColor', 'fill']) {
          const val = attrs[key]
          if (typeof val === 'string' && /^rgb/i.test(val)) {
            attrs[key] = normalizeColorHex(val)
            changed = true
          }
        }
        return changed ? mk.type.create(attrs) : mk
      })
      return schema.text(node.text || '', marks)
    }
    return node.type.create(node.attrs, kids, node.marks)
  }

  // 把分享页上编辑的内容回写到编辑器（ProseMirror 按 html 重新解析）
  const applyRemoteShareHTML = (html: string) => {
    const v = viewRef.current
    if (!v) return
    try {
      const wrap = window.document.createElement('div')
      wrap.innerHTML = html
      const schemaNow = v.state.schema
      let parsed = normalizeShareNode(PMDOMParser.fromSchema(schemaNow).parse(wrap))

      // 表格“格式类”属性（边框/垂直对齐/列宽/表对齐/表头）在 HTML 里没有可回读的等价表达，
      // 这里按文档顺序从本地表格继承，避免远端回写一次就把表格样式洗成默认值。
      const localTables: any[] = []
      const localCells: any[] = []
      v.state.doc.descendants((n: any) => {
        if (n.type.name === 'table') localTables.push({ align: n.attrs.align || '' })
        else if (n.type.name === 'table_cell') localCells.push(n.attrs)
        return true
      })
      let tableIdx = 0
      let cellIdx = 0
      const mergeTableFormat = (node: any): any => {
        const kids: any[] = []
        node.forEach((ch: any) => kids.push(mergeTableFormat(ch)))
        if (node.type.name === 'table') {
          const loc = localTables[tableIdx++] || {}
          return node.type.create({ ...node.attrs, align: node.attrs.align || loc.align || '' }, kids, node.marks)
        }
        if (node.type.name === 'table_cell' || node.type.name === 'table_header') {
          const loc = localCells[cellIdx++] || {}
          const attrs: any = { ...node.attrs }
          for (const key of ['vAlign', 'borders', 'borderColor', 'colwidth', 'align', 'borderW', 'isHeader', 'rowspan']) {
            const cur = attrs[key]
            const empty = cur === '' || cur === null || cur === undefined || cur === 0 || cur === false
            if (empty && loc[key] !== undefined && loc[key] !== '' && loc[key] !== null && loc[key] !== 0 && loc[key] !== false) {
              attrs[key] = loc[key]
            }
          }
          return node.type.create(attrs, kids, node.marks)
        }
        if (kids.length === 0 && node.isLeaf) return node
        return node.type.create(node.attrs, kids, node.marks)
      }
      parsed = mergeTableFormat(parsed)

      v.dispatch(v.state.tr.replaceWith(0, v.state.doc.content.size, parsed.content))
      onToast?.(t('doc.shareApplied'))
    } catch {
      onToast?.(t('doc.shareApplyFailed'))
    }
  }

  // 分享弹窗打开期间双向同步：先拉远程修改，本地有变化则推送新快照
  // 重启后也自动恢复分享状态并持续轮询（保证桌面及时反映手机端修改）
  useEffect(() => {
    const api = (window as any).go?.main?.App
    if (!api?.ShareStatus) return
    let cancelled = false
    const detect = async () => {
      try {
        const res = await api.ShareStatus(shareIdRef.current)
        if (cancelled) return
        if (res && res.readURL) {
          setShareInfo(res as ShareInfo)
          // 重启/重新打开后强制拉取一次远端最新内容（避免桌面停留在旧版）
          shareVersionRef.current = 0
          lastPushedRef.current = ''
        }
      } catch { /* 未分享或服务不可用 */ }
    }
    void detect()
    return () => { cancelled = true }
  }, [shareId])

  useEffect(() => {
    if (!shareInfo) return
    const api = (window as any).go?.main?.App
    if (!api?.ShareUpdates) return
    let cancelled = false
    const tick = async () => {
      if (cancelled) return
      try {
        const up = await api.ShareUpdates(shareIdRef.current, shareVersionRef.current)
        if (!cancelled && up && up.version > shareVersionRef.current && up.html) {
          shareVersionRef.current = up.version
          applyRemoteShareHTML(up.html)
          lastPushedRef.current = viewRef.current?.dom.innerHTML || ''
          return
        }
        const v = viewRef.current
        if (!v || !api.ShareDocument) return
        const html = v.dom.innerHTML
        if (html && html !== lastPushedRef.current) {
          const info = await api.ShareDocument(shareIdRef.current, shareTitleRef.current, html)
          lastPushedRef.current = html
          if (info?.readURL) {
            setShareInfo(info as ShareInfo)
            shareVersionRef.current = Math.max(shareVersionRef.current, Number(info.version) || 0)
          }
        }
      } catch { /* 下一轮重试 */ }
    }
    const id = setInterval(tick, 3000)
    return () => { cancelled = true; clearInterval(id) }
  }, [shareInfo])
  // View 标签页: 标尺 / 网格线 / 导航窗口 / 拆分窗口 / 护眼模式（均持久化到 localStorage）
  // 标尺默认开启；只有用户手动关闭过（localStorage 存了 '0'）才保持关闭
  const [showRuler, setShowRuler] = useState<boolean>(() => {
    try { return localStorage.getItem('samoffice_show_ruler') !== '0' } catch { return true }
  })
  const [showGridlines, setShowGridlines] = useState<boolean>(() => readBool('samoffice_show_gridlines'))
  const [showNavPane, setShowNavPane] = useState<boolean>(() => readBool('samoffice_show_nav'))
  // 供 dispatchTransaction 闭包读取最新值（导航窗格直接渲染 viewRef 里的文档）
  const showNavPaneRef = useRef(showNavPane)
  showNavPaneRef.current = showNavPane
  const [splitWindow, setSplitWindow] = useState<boolean>(() => readBool('samoffice_split_win'))
  const persistBool = (key: string, v: boolean) => { try { localStorage.setItem(key, v ? '1' : '0') } catch { /* ignore */ } }
  const setShowRulerPersist = (v: boolean) => { persistBool('samoffice_show_ruler', v); setShowRuler(v) }
  const setShowGridlinesPersist = (v: boolean) => { persistBool('samoffice_show_gridlines', v); setShowGridlines(v) }
  const setShowNavPanePersist = (v: boolean) => { persistBool('samoffice_show_nav', v); setShowNavPane(v) }
  const setSplitWindowPersist = (v: boolean) => { persistBool('samoffice_split_win', v); setSplitWindow(v) }
  const [eyeCareMode, setEyeCareMode] = useState<boolean>(() => {
    try { return localStorage.getItem('samoffice_eye_care') === '1' } catch { return false }
  })
  const setEyeCarePersist = (ec: boolean) => { try { localStorage.setItem('samoffice_eye_care', ec ? '1' : '0') } catch { /* ignore */ }; setEyeCareMode(ec) }
  const [showPageNumDialog, setShowPageNumDialog] = useState(false)
  const [showParaDialog, setShowParaDialog] = useState(false)
  const [paraDraft, setParaDraft] = useState<any>({})
  // 并排对比：右侧只读文档视图（含目标文档与名称）
  const [compareTarget, setCompareTarget] = useState<{ name: string; doc: Document } | null>(null)
  const compareRef = useRef<HTMLDivElement>(null)
  const compareViewRef = useRef<EditorView | null>(null)
  const leftScrollRef = useRef<HTMLDivElement>(null)
  const syncLockRef = useRef(false)
  // 差异高亮集合（按段落文本匹配）：右侧新增段落、左侧被删段落
  const diffAddRef = useRef<Set<string>>(new Set())
  const diffDelRef = useRef<Set<string>>(new Set())
  const [protectedMode, setProtectedMode] = useState(false)
  // 已解锁的文档保护哈希（空表示当前未处于受保护态，或已解锁）。
  // 打开带保护的文档时该值为空，需输入正确密码后填入对应哈希才能编辑。
  // round26：初始值来自 App 会话级缓存（initialUnlockHash）——同一文件切走再切回不再要密码。
  const unlockHashRef = useRef<string>(initialUnlockHash ?? '')
  const onUnlockChangeRef = useRef(onUnlockChange)
  onUnlockChangeRef.current = onUnlockChange
  // 解锁密码输入弹窗
  const [showUnlock, setShowUnlock] = useState(false)
  const [unlockInput, setUnlockInput] = useState('')
  const [unlockError, setUnlockError] = useState(false)
  // 简单稳定的字符串哈希（用于密码校验，盘上仅存哈希不存明文）
  const hashPwd = (s: string): string => {
    let h = 0x811c9dc5
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return (h >>> 0).toString(16)
  }
  // 显示编辑标记 (段落标记 ¶ / 分页符等)
  const [showMarks, setShowMarks] = useState<boolean>(() => readBool('samoffice_show_marks'))
  const setShowMarksPersist = (v: boolean) => { persistBool('samoffice_show_marks', v); setShowMarks(v) }
  // Ribbon 折叠（对齐 MS Office：仅保留选项卡栏，再次点击展开；三编辑器共享同一持久化键）
  const [ribbonCollapsed, setRibbonCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('sam-ribbon-collapsed') === '1' } catch { return false }
  })
  const setRibbonCollapsedPersist = (v: boolean) => { try { localStorage.setItem('sam-ribbon-collapsed', v ? '1' : '0') } catch { /* ignore */ }; setRibbonCollapsed(v) }
  // 文档级设置 (页眉/页脚/页边距/分栏/行号)
  const [docHeader, setDocHeader] = useState('')
  // 页眉/页脚样式与页脚富文本（对齐 MS Word：解析自 docx，可编辑，保存写回）
  const [docHeaderFmt, setDocHeaderFmt] = useState<HeaderFooterContent>({})
  const [docFooterHF, setDocFooterHF] = useState<HeaderFooterContent>({ text: '' })
  // 页眉页脚编辑对话框：target 指定当前编辑的是页眉还是页脚
  const [showHFDialog, setShowHFDialog] = useState<null | { target: 'header' | 'footer' }>(null)
  // 脚注编辑弹窗：WebView(桌面端)对 window.prompt 支持不可靠（无弹窗/无返回值），
  // 用户报告"无法编辑角注文本内容"。改用应用内 modal 输入框。
  // round55：脚注编辑弹窗状态 —— 增加样式字段（bold/italic/underline/fontSize/color）
  const [footnoteEdit, setFootnoteEdit] = useState<null | { num: number; text: string; sectionPos: number; bold?: boolean; italic?: boolean; underline?: boolean; fontSize?: number; color?: string }>(null)
  // 打开文档时从 UDM 初始化页眉/页脚（含样式），无则保持空
  useEffect(() => {
    const h = (document as any)?.header as HeaderFooterContent | undefined
    const f = (document as any)?.footer as HeaderFooterContent | undefined
    if (h && h.text) { setDocHeader(h.text); setDocHeaderFmt({ align: h.align, fontSize: h.fontSize, bold: h.bold, italic: h.italic, color: h.color, fontFamily: h.fontFamily }) }
    else { setDocHeader(''); setDocHeaderFmt({}) }
    setDocFooterHF(f && f.text ? { text: f.text, align: f.align, fontSize: f.fontSize, bold: f.bold, italic: f.italic, color: f.color, fontFamily: f.fontFamily } : { text: '' })
  }, [document])
  // 应用页眉/页脚编辑：更新本地状态并写回 UDM（随保存写盘 docx header1.xml/footer1.xml）
  const applyHF = (target: 'header' | 'footer', content: HeaderFooterContent) => {
    const v = viewRef.current
    const base: any = documentRef.current ?? document
    let updated: any
    if (target === 'header') {
      setDocHeader(content.text || '')
      setDocHeaderFmt(content)
      updated = { ...base, header: content.text ? content : undefined }
    } else {
      setDocFooterHF(content)
      updated = { ...base, footer: content.text ? content : undefined }
    }
    documentRef.current = updated
    lastEmittedRef.current = updated
    onChange?.(updated)
    if (v) focusNoJump()
  }
  // 默认页边距采用 Word「普通」预设：上下 2.54cm、左右 3.18cm（96dpi 下分别为 96px / 120px）
  const [docMargins, setDocMargins] = useState({ top: 96, bottom: 96, left: 120, right: 120 })
  const [pageSize, setPageSize] = useState<'A4'|'A3'|'A5'|'B5'|'Letter'|'Legal'>('A4')
  const [orientation, setOrientation] = useState<'portrait'|'landscape'>('portrait')
  // 文档自身页面设置 → 打印坐标（预览 px = mm×1.5；编辑器 docMargins 是 px，换算 mm）
  const docPrintMargins = { top: docMargins.top * 25.4 / 96, bottom: docMargins.bottom * 25.4 / 96, left: docMargins.left * 25.4 / 96, right: docMargins.right * 25.4 / 96 }
  const printPaperW = (st: any) => { const pp = PAPER_SIZES[st.paperSize] || PAPER_SIZES.A4; return (st.orientation === 'landscape' ? pp.h : pp.w) * 1.5 }
  const printPaperH = (st: any) => { const pp = PAPER_SIZES[st.paperSize] || PAPER_SIZES.A4; return (st.orientation === 'landscape' ? pp.w : pp.h) * 1.5 }
  const printContentH = (st: any) => Math.max(60, printPaperH(st) - (st.margins.top + st.margins.bottom) * 1.5)
  const printPad = (st: any) => ({ top: st.margins.top * 1.5, right: st.margins.right * 1.5, bottom: st.margins.bottom * 1.5, left: st.margins.left * 1.5 })

  // 克隆 .ProseMirror DOM → 带清理的预览内容节点（打印预览/拼版打印/多页预览共用）。
  // round57 从 renderPreview 抽出：逻辑不变（清理编辑态装饰/分页位移/补 ProseMirror 类）。
  const buildPrintClone = (st: any, textColor: string = '#000'): React.ReactNode => {
          // round56：打印选定区域 —— 页码范围选「选定区域」时只渲染选区快照，
          // 实际打印也只打印该片段（PrintDialog 选区打印容器）
          // 真实文档预览：克隆 .ProseMirror DOM（保留字号/加粗/表格/图片/公式/脚注等
          // 全部真实格式）。旧版手工拼前 6 段纯文本，与真实文档毫无关系 ——
          // 用户报告"打印预览格式完全是错的"。
          // 克隆时机：renderPreview 在对话框打开时渲染一次，此时读取编辑器实时 DOM。
          const src = editorRef.current?.querySelector('.ProseMirror') as HTMLElement | null
          if (!src) return <div className="h-full flex items-center justify-center text-gray-400 text-sm">{t('print.previewEmpty') || '无预览内容'}</div>
          const clone = src.cloneNode(true) as HTMLElement
          // 清理编辑态装饰：分页占位/手柄/选中高亮等不进预览
          clone.querySelectorAll('.pm-table-handle, .selectedCell, .spell-error, .pg-linebreak, .ProseMirror-selectednode').forEach(n => {
            n.classList.remove('pm-shown', 'selectedCell', 'spell-error', 'ProseMirror-selectednode')
            if (n.classList.contains('pm-table-handle') || n.classList.contains('pg-linebreak')) n.remove()
          })
          // round23 修复（用户报告：打印预览表格样式错乱）：
          // 克隆会把分页装饰的位移样式一起带进预览 ——
          // .pg-brk 的 margin-top: 312px（块级断页下推）、.pg-brk-row 的
          // transform:translateY（跨页表格行位移）、.pg-brk-table 的
          // margin-bottom 补高、.pg-brk-cell 的边框透明化 —— 这些只在编辑器
          // 的“页间留白”模型里有意义；预览容器是连续纸面，带入后表格被推到
          // 预览页之外/边框错乱。预览应展示自然布局流。
          clone.querySelectorAll('.pg-brk, .pg-brk-row, .pg-brk-table, .pg-brk-cell').forEach(n => {
            const st = (n.getAttribute('style') || '')
              .replace(/(^|;)\s*margin-top\s*:[^;]*/gi, '')
              .replace(/(^|;)\s*margin-bottom\s*:[^;]*/gi, '')
              .replace(/(^|;)\s*transform\s*:[^;]*/gi, '')
              .replace(/(^|;)\s*position\s*:\s*relative\s*(;|$)/gi, '$1')
              .replace(/(^|;)\s*top\s*:[^;]*/gi, '')
              .replace(/(^|;)\s*border-(top|right|bottom|left)-color\s*:\s*transparent\s*(;|$)/gi, '$1')
              .replace(/^\s*;\s*|\s*;\s*$/g, '')
            if (st.trim()) n.setAttribute('style', st)
            else n.removeAttribute('style')
            n.classList.remove('pg-brk', 'pg-brk-row', 'pg-brk-table', 'pg-brk-cell')
          })
          // 表格 wrapper 的位置样式（分页用 relative top）同步清理
          clone.querySelectorAll('.tableWrapper').forEach(n => {
            const st = (n.getAttribute('style') || '')
              .replace(/(^|;)\s*margin-bottom\s*:[^;]*/gi, '')
              .replace(/(^|;)\s*transform\s*:[^;]*/gi, '')
            if (st.trim()) n.setAttribute('style', st)
            else n.removeAttribute('style')
          })
          clone.removeAttribute('contenteditable')
          clone.style.padding = '0'
          clone.style.background = 'transparent'
          // round28：预览容器没有 .ProseMirror 祖先，表格/列表/脚注等
          // 编辑器作用域样式（.ProseMirror table { width:100% } 等）全部
          // 失效 —— 表格退化为 auto 布局（410px≠554px、边框丢失、
          // 居中 margin:auto 失效，用户报告"打印预览表格没按实际样式
          // 居中"）。给克隆根补 ProseMirror 类让作用域样式生效；
          // 编辑态副作用（caret/outline/hover 手柄）由下方 pm-nocaret
          // 与既有清理（selectedCell/handle 移除）抑制。
          clone.classList.add('ProseMirror', 'pm-nocaret')
          // 内容区宽 = 纸宽 - 左右边距（预览容器已按 1.5 倍缩放纸尺寸，内容同坐标系）；
          // 文档实际以 pageWidthPx 渲染，横向等比压缩到预览内容宽。
          // round55：横版取宽边（paper.h 是 mm 宽边）—— 之前横竖切换后内容宽
          // 仍按竖版短边算，纸张变横、内容不变，用户观感「横竖切换无效」。
          const paper = PAPER_SIZES[st.paperSize] || PAPER_SIZES.A4
          const paperWmm = st.orientation === 'landscape' ? paper.h : paper.w
          const contentW = Math.max(50, paperWmm - st.margins.left - st.margins.right)
          // round64 修复（逐页对比 Word：Word 166 页，多页预览只有 110 页）：
          // 克隆内容框原为【整张纸宽】pageWidthPx（padding 0），但编辑器正文列
          // 只有 pageWidthPx - 左右边距（A4: 794-240=554px）。按整纸宽排版，
          // 每行多塞约 1.4 倍字，页数就少 1/3。改为按【正文列宽】排版，再等比
          // 缩放到预览正文宽（contentW*1.5）。
          const textW = Math.max(50, pageWidthPx - (st.margins.left + st.margins.right) * 96 / 25.4)
          const zoomW = Math.min(1, (contentW * 1.5) / textW)
          // round63 修复（用户报告：打印预览显示 3 页、实际只有一页）：
          // 旧结构 transform:scale 只缩视觉，布局尺寸仍是原 pageWidthPx 宽
          // （高度同比例未缩）—— PageFlow 测量层量 scrollHeight 得到【未缩放】
          // 全高（如 773px），除以【缩放后口径】的 contentH（371px）→ 页数虚高
          // 约 1/zoom 倍（0.3 缩放的一页文档报 3 页）。
          // 修法：transform:scale → CSS zoom —— zoom 同步缩放布局尺寸，
          // scrollHeight/getBoundingClientRect 直接落在缩放后坐标系，
          // 测量口径与切片口径一致。Chrome/Edge(WebView2)/Safari/Firefox(126+)
          // 均已标准支持 zoom。
          return (
            <div style={{ width: '100%', height: '100%', overflow: 'hidden', color: textColor }}>
              {/* 类必须放在【消费 innerHTML 的容器】上（clone 根类不会随
               * innerHTML 输出）—— ProseMirror 作用域样式（表格宽度/边框/
               * 居中）靠它生效（round28）。 */}
              <div
                className={'ProseMirror pm-nocaret ' + (clone.className || '')}
                style={{ zoom: `${zoomW}`, width: textW + 'px', margin: 0, padding: 0 }}
                dangerouslySetInnerHTML={{ __html: clone.innerHTML }}
              />
            </div>
          )
  }

  const [docColumns, setDocColumns] = useState(1)
  // 纸张物理尺寸（mm）→ 屏幕像素（96dpi: 1mm ≈ 3.7795px）
  const PAGE_SIZES_MM: Record<string, [number, number]> = {
    A4: [210, 297], A3: [297, 420], A5: [148, 210], B5: [176, 250],
    Letter: [215.9, 279.4], Legal: [215.9, 355.6],
  }
  const mmToPx = (mm: number) => Math.round(mm * 96 / 25.4)
  const [pwMm, phMm] = PAGE_SIZES_MM[pageSize] || PAGE_SIZES_MM.A4
  const pageWidthPx = mmToPx(orientation === 'landscape' ? phMm : pwMm)
  const pageHeightPx = mmToPx(orientation === 'landscape' ? pwMm : phMm)

  // 窄屏（手机）自适应：把缩放降到整页宽度装进可视区，避免正文溢出左右边界。
  // 只在窗口 ≤768px 时生效；回到宽屏时恢复进入窄屏前的缩放值。
  const autoZoomRef = useRef<number | null>(null)
  const autoFitZoom = useCallback(() => {
    const el = leftScrollRef.current
    if (!el) return
    if (window.innerWidth > 768) {
      if (autoZoomRef.current != null) {
        const prev = autoZoomRef.current
        autoZoomRef.current = null
        setZoom(prev)
      }
      return
    }
    if (autoZoomRef.current == null) autoZoomRef.current = zoom
    const avail = Math.max(160, el.clientWidth - 16)
    const next = Math.max(20, Math.min(100, Math.floor((avail / pageWidthPx) * 100)))
    if (next !== zoom) {
      setZoomInternal(next)
      if (onZoomChange) onZoomChange(next)
    }
  }, [pageWidthPx, zoom, onZoomChange])
  useEffect(() => {
    autoFitZoom()
    window.addEventListener('resize', autoFitZoom)
    return () => window.removeEventListener('resize', autoFitZoom)
  }, [autoFitZoom])
  // 一屏显示多少页：由显示比例（每页的屏幕宽度）与窗口可视宽度决定，
  // 例如 A4 纸 794px @100%，窗口 1400px → 缩小到 50% 时一屏并排 3 页。
  const PAGE_GAP = 18
  const pagesPerRow = Math.max(1, Math.min(8, Math.floor((Math.max(200, viewportW - 40) + PAGE_GAP) / (pageWidthPx * zoom / 100 + PAGE_GAP))))
  // 多页视图（PageFlow）的纸张卡是 mm×1.5 的预览坐标系，换算成与编辑视图相同的显示比例
  const pagesZoom = Math.max(10, Math.min(500, Math.round(zoom * pageWidthPx / printPaperW({ paperSize: pageSize, orientation } as any))))
  // 「页宽」「整页」：直接算出对应的缩放百分比（统一走 setZoom，右下角百分比同步）
  const fitPages = (mode: 'width' | 'page') => {
    const el = pagesWrapRef.current || leftScrollRef.current
    if (!el) return
    const availW = Math.max(120, el.clientWidth - 40)
    const availH = Math.max(120, el.clientHeight - 40)
    const zW = availW / pageWidthPx
    const zH = (availH - 34) / pageHeightPx
    const z = mode === 'width' ? zW : Math.min(zW, zH)
    setZoom(Math.max(20, Math.min(300, Math.round(z * 100))))
  }
  // 测量编辑区可视宽度（缩放/窗口/侧栏变化时重算每行页数）
  useEffect(() => {
    const el = leftScrollRef.current
    if (!el) return
    const upd = () => setViewportW(el.clientWidth)
    upd()
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(upd); ro.observe(el) }
    window.addEventListener('resize', upd)
    return () => { ro?.disconnect(); window.removeEventListener('resize', upd) }
  }, [])
  // 右下角百分比/加减号缩放：缩小后一屏能并排放下多页时，编辑区直接以多页网格排布
  // （始终保持编辑模式，不切到预览浮层；见下方 mpCols 多页编辑视图）
  // 页面设置持久化：UDM.pageSetup（twips），保存/加载随文档走（此前纸张/页边距/分栏刷新即丢）
  const pageSetupRef = useRef<any>(null)
  pageSetupRef.current = {
    widthTwips: Math.round((orientation === 'landscape' ? phMm : pwMm) * 1440 / 25.4),
    heightTwips: Math.round((orientation === 'landscape' ? pwMm : phMm) * 1440 / 25.4),
    orientation,
    marginTop: Math.round(docMargins.top * 15),
    marginRight: Math.round(docMargins.right * 15),
    marginBottom: Math.round(docMargins.bottom * 15),
    marginLeft: Math.round(docMargins.left * 15),
    cols: docColumns,
  }
  // 打开文档时应用已保存的页面设置
  useEffect(() => {
    const ps = (document as any)?.pageSetup
    if (!ps || typeof ps !== 'object') return
    try {
      if (ps.orientation === 'landscape' || ps.orientation === 'portrait') setOrientation(ps.orientation)
      const wTw = Number(ps.widthTwips) || 0, hTw = Number(ps.heightTwips) || 0
      if (wTw > 0 && hTw > 0) {
        const mmW = (ps.orientation === 'landscape' ? hTw : wTw) * 25.4 / 1440
        const mmH = (ps.orientation === 'landscape' ? wTw : hTw) * 25.4 / 1440
        const names = Object.keys(PAGE_SIZES_MM) as (keyof typeof PAGE_SIZES_MM)[]
        const hit = names.find(n => Math.abs(PAGE_SIZES_MM[n][0] - mmW) < 3 && Math.abs(PAGE_SIZES_MM[n][1] - mmH) < 3)
        if (hit) setPageSize(hit as any)
      }
      const m = (px: any) => (Number(px) > 0 ? Math.round(Number(px) / 15) : undefined)
      const mt = m(ps.marginTop), mr = m(ps.marginRight), mb = m(ps.marginBottom), ml = m(ps.marginLeft)
      if (mt || mr || mb || ml) setDocMargins({ top: mt ?? 96, bottom: mb ?? 96, left: ml ?? 120, right: mr ?? 120 })
      if (Number(ps.cols) > 0) setDocColumns(Number(ps.cols))
    } catch { /* 忽略损坏的 pageSetup */ }
  }, [document])
  const [docLineNumbers, setDocLineNumbers] = useState(false)
  const [pmBlockCount, setPmBlockCount] = useState(1)

  // ===== 页面视图（Word 式独立纸页 + 页间留白 + 内容自动顺次流到下一页）=====
  const [pageCount, setPageCount] = useState(1)
  const [bodyTop, setBodyTop] = useState(0)
  // 收起页间空白（对齐 MS Word 双击页间空白）：true 时页面拼接，页界仅余一条细分隔线，
  // 双击分隔线恢复。视图级状态，不随文档保存。
  const [whiteSpaceHidden, setWhiteSpaceHidden] = useState(false)
  // 由分页引擎回报的每张纸页矩形（编辑器相对坐标），用于绘制背景纸页层，保证与内容严格对齐
  const [pageRects, setPageRects] = useState<{ top: number; height: number }[]>([])
  // 分页引擎回报的真实内容底部（内容盒坐标系）：纸张层据此裁掉尾部无内容纸，
  // 根除“文末大量空白页”（.doc 导入的尾部空段落 / 瞬态测量虚增不再产生幽灵纸）。
  const [contentMaxY, setContentMaxY] = useState(0)
  // round35（用户反馈"右侧备注缺少连接线"）：批注锚点 → 卡片连线几何。
  // 每条批注一条：从正文 comment-mark 圆点右侧出发，水平走到卡片左缘，
  // y 不同时以斜线/折线衔接（MS Word 审阅样式）。坐标为 leftScrollRef 容器
  // 内容坐标系（随滚动平移由层本身承担 —— SVG 层放在容器内 sticky 对齐卡片面板）。
  const [commentLinks, setCommentLinks] = useState<{
    id: string; x1: number; y1: number; x2: number; y2: number; cx: number
  }[]>([])
  // 卡片在批注面板内的绝对定位（top, height 由测量回填，防重叠堆叠由布局阶段计算）
  const [commentCardsLayout, setCommentCardsLayout] = useState<Record<string, { top: number; height: number }>>({})
  // 批注面板内容高度（至少盖住最后一张卡：绝对定位卡片超出面板盒则滚动不可达）
  const pageContentPerPage = Math.max(50, pageHeightPx - docMargins.top - docMargins.bottom)
  const pageGap = Math.max(16, Math.round(pageHeightPx * 0.03))
  const pageContentWidth = Math.max(120, pageWidthPx - docMargins.left - docMargins.right)
  const metricsRef = useRef({ pageContentPerPage, gap: pageGap, marginTop: docMargins.top, marginBottom: docMargins.bottom, pageHeightPx, zoom: zoom / 100, collapse: whiteSpaceHidden, pageContentWidth })
  metricsRef.current = { pageContentPerPage, gap: pageGap, marginTop: docMargins.top, marginBottom: docMargins.bottom, pageHeightPx, zoom: zoom / 100, collapse: whiteSpaceHidden, pageContentWidth }
  // 可见纸页：contentMaxY（>0 时）之后的纸页没有任何内容 —— 不渲染，
  // 避免文档尾部空段落/瞬态虚增撑出的整页空白（“文本后面大量空白页”）。
  // 过滤只裁尾部（前缀保留），脚注按页索引 footnotesByPage[i] 不受影响。
  // collapse 模式下纸页 top 含 marginTop 偏移（页 i>0 的 top = marginTop + i*per），需先扣除。
  const visibleRects = contentMaxY > 0
    ? pageRects.filter((r) => r.top - (whiteSpaceHidden ? docMargins.top : 0) < contentMaxY + 1)
    : pageRects

  // 容器高度随纸页与留白自动增高，避免多页文档被裁切
  const pageRefMinH = visibleRects.length
    ? Math.max(...visibleRects.map((r) => bodyTop + r.top + r.height)) + 24
    : pageHeightPx

  // ── 多页编辑视图（保持编辑态） ──
  // 缩放后一屏能并排放下多页时，编辑区按网格排布纸张卡：光标所在页由真实
  // ProseMirror 编辑器呈现（可继续输入/选择/格式），其余页显示同版式内容快照；
  // 点击快照页即把编辑窗口切到该页并把光标放到点击位置。全程留在编辑模式。
  const mpCols = (pagesPerRow >= 2 && !compareTarget && !splitWindow && !whiteSpaceHidden && (typeof window === 'undefined' || window.innerWidth > 900)) ? pagesPerRow : 1
  const mpColStep = pageWidthPx + PAGE_GAP
  const mpRowStep = pageHeightPx + PAGE_GAP
  const mpRows = Math.max(1, Math.ceil(Math.max(1, visibleRects.length) / mpCols))
  const mpGridW = mpCols > 1 ? mpCols * pageWidthPx + (mpCols - 1) * PAGE_GAP : pageWidthPx
  const mpGridH = mpCols > 1 ? mpRows * pageHeightPx + (mpRows - 1) * PAGE_GAP : pageHeightPx
  const [mpActive, setMpActive] = useState(0)
  const [mpRev, setMpRev] = useState(0)
  const [mpMounted, setMpMounted] = useState<number[]>([])
  const [mpSlices, setMpSlices] = useState<Record<number, string>>({})
  const mpSlicesRef = useRef<Record<number, string>>({})
  mpSlicesRef.current = mpSlices
  const mpActiveRef = useRef(0)
  mpActiveRef.current = mpActive
  const mpPendingClickRef = useRef<{ x: number; y: number; i: number } | null>(null)
  const mpWindowRef = useRef<HTMLDivElement | null>(null)
  const mpSyncRafRef = useRef(0)
  const mpColsRef = useRef(mpCols); mpColsRef.current = mpCols
  const zoomRef = useRef(zoom); zoomRef.current = zoom
  const visibleRectsRef = useRef(visibleRects); visibleRectsRef.current = visibleRects
  const mpBlocksRef = useRef<{ el: HTMLElement; t: number; b: number; l: number; w: number }[]>([])
  const mpSliceSigRef = useRef('')
  const mpSyncActiveRef = useRef<() => void>(() => {})
  const mpSyncActive = () => {
    if (mpColsRef.current < 2) return
    const v = viewRef.current, host = editorRef.current
    if (!v || !host) return
    try {
      const sel = v.state.selection as any
      let c: { top: number } | null = null
      try { c = v.coordsAtPos(sel.head != null ? sel.head : sel.from) } catch { c = null }
      if (!c) return
      const hr = host.getBoundingClientRect()
      const y = (c.top - hr.top) / (zoomRef.current / 100)
      const rects = visibleRectsRef.current
      if (!rects.length) return
      let idx = 0
      for (let i = 0; i < rects.length; i++) {
        if (y >= rects[i].top - 2) idx = i
        if (y >= rects[i].top - 2 && y < rects[i].top + rects[i].height + 2) { idx = i; break }
      }
      setMpActive(prev => (prev === idx ? prev : idx))
    } catch { /* ignore */ }
  }
  mpSyncActiveRef.current = mpSyncActive
  const prevMpColsRef = useRef(mpCols)
  useEffect(() => {
    if (mpCols >= 2 && prevMpColsRef.current < 2) {
      if (viewRef.current) { try { mpSyncActiveRef.current() } catch { /* ignore */ } }
    }
    prevMpColsRef.current = mpCols
  }, [mpCols])
  useEffect(() => {
    if (mpCols < 2) return
    if (mpActive >= visibleRects.length) setMpActive(Math.max(0, visibleRects.length - 1))
  }, [mpCols, visibleRects.length, mpActive])
  useEffect(() => {
    if (mpCols >= 2) { try { mpSyncActiveRef.current() } catch { /* ignore */ } }
  }, [pageRects, mpCols])
  const onMpCloneMouseDown = (e: any, i: number) => {
    if (e.button !== 0 || i === mpActive) return
    e.preventDefault()
    mpPendingClickRef.current = { x: e.clientX, y: e.clientY, i }
    setMpActive(i)
  }
  // 当前编辑页窗口若滚出视口则滚回可见；点击快照页切换后把光标放到点击位置
  useLayoutEffect(() => {
    if (mpCols < 2) return
    const w = mpWindowRef.current, sc = leftScrollRef.current
    if (w && sc) {
      const wr = w.getBoundingClientRect(), sr = sc.getBoundingClientRect()
      if (wr.top < sr.top + 4) sc.scrollTop += wr.top - sr.top - 12
      else if (wr.bottom > sr.bottom - 4) sc.scrollTop += wr.bottom - sr.bottom + 12
    }
    const pc = mpPendingClickRef.current
    if (pc && pc.i === mpActive) {
      mpPendingClickRef.current = null
      requestAnimationFrame(() => {
        const v = viewRef.current; if (!v) return
        try {
          const at = v.posAtCoords({ left: pc.x, top: pc.y })
          if (at && at.pos != null) {
            const $pos = v.state.doc.resolve(Math.max(0, Math.min(at.pos, v.state.doc.content.size)))
            v.dispatch(v.state.tr.setSelection(TextSelection.near($pos)).setMeta('pointer', true).setMeta('app', true))
          }
        } catch { /* ignore */ }
        v.focus()
      })
    }
  }, [mpActive, mpCols])
  // 多页编辑：只渲染视口附近页的快照（按滚动位置计算，大文档不逐页克隆）
  useEffect(() => {
    if (mpCols < 2) { setMpMounted(prev => (prev.length ? [] : prev)); return }
    const sc = leftScrollRef.current
    if (!sc) return
    let raf = 0
    const upd = () => {
      raf = 0
      const pr = pageRef.current; if (!pr) return
      const sr = sc.getBoundingClientRect(), prr = pr.getBoundingClientRect()
      const scale = zoomRef.current / 100
      const prTop = prr.top - sr.top
      const pad = pageHeightPx * scale * 0.5
      const next: number[] = []
      for (let i = 0; i < visibleRectsRef.current.length; i++) {
        const r = Math.floor(i / mpCols)
        const top = prTop + r * mpRowStep * scale
        const bottom = top + pageHeightPx * scale
        if (bottom > -pad && top < sr.height + pad) next.push(i)
      }
      setMpMounted(prev => (prev.length === next.length && prev.every((v, k) => v === next[k]) ? prev : next))
    }
    upd()
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(upd) }
    sc.addEventListener('scroll', onScroll, { passive: true })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onScroll) : null
    if (ro) ro.observe(sc)
    return () => { sc.removeEventListener('scroll', onScroll); if (raf) cancelAnimationFrame(raf); ro?.disconnect() }
  }, [mpCols, editZoom, visibleRects, mpRowStep, pageHeightPx])
  // 多页编辑：从实时 .ProseMirror 顶层块按实际版面坐标生成各页快照（分页位移原样保留）
  useEffect(() => {
    if (mpCols < 2) { if (Object.keys(mpSlicesRef.current).length) setMpSlices({}); return }
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled) return
      const host = editorRef.current
      const src = host?.querySelector('.ProseMirror') as HTMLElement | null
      if (!host || !src) return
      const scale = zoomRef.current / 100
      const sig = [mpRev, pageRects.length, pageRects[0]?.top ?? 0, contentMaxY, docMargins.top, docMargins.right, docMargins.bottom, docMargins.left, pageWidthPx, pageHeightPx, pageSize, orientation].join('|')
      if (mpSliceSigRef.current !== sig) {
        const hr = host.getBoundingClientRect()
        const blocks: { el: HTMLElement; t: number; b: number; l: number; w: number }[] = []
        for (const c of Array.from(src.children) as HTMLElement[]) {
          if (!c || c.classList.contains('pg-linebreak') || c.classList.contains('ProseMirror-widget')) continue
          const r = c.getBoundingClientRect()
          const w = r.width / scale
          if (r.height <= 0 && w <= 0) continue
          blocks.push({ el: c, t: (r.top - hr.top) / scale, b: (r.bottom - hr.top) / scale, l: (r.left - hr.left) / scale, w })
        }
        mpBlocksRef.current = blocks
        mpSliceSigRef.current = sig
        mpSlicesRef.current = {}
        setMpSlices({})
      }
      const rects = visibleRectsRef.current
      const prev = mpSlicesRef.current
      const map: Record<number, string> = {}
      for (const i of mpMounted) {
        if (i === mpActive) continue
        const p = rects[i]; if (!p) continue
        if (prev[i] !== undefined) { map[i] = prev[i]; continue }
        let html = ''
        for (const b of mpBlocksRef.current) {
          if (b.b <= p.top + 0.5 || b.t >= p.top + p.height - 0.5) continue
          const el = b.el.cloneNode(true) as HTMLElement
          el.style.setProperty('position', 'absolute', 'important')
          el.style.setProperty('left', b.l + 'px', 'important')
          el.style.setProperty('top', (b.t - p.top) + 'px', 'important')
          el.style.setProperty('width', b.w + 'px', 'important')
          el.style.setProperty('margin', '0', 'important')
          html += el.outerHTML
        }
        map[i] = html
      }
      mpSlicesRef.current = map
      setMpSlices(prevMap => {
        const keys = Object.keys(map)
        if (keys.length === Object.keys(prevMap).length && keys.every(k => prevMap[Number(k)] === map[Number(k)])) return prevMap
        return map
      })
    }, mpRev ? 220 : 0)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [mpCols, mpActive, mpMounted, mpRev, pageRects, contentMaxY, docMargins, pageWidthPx, pageHeightPx, pageSize, orientation])

  // round35：批注布局触发（数据/交互/几何变化跑一帧；滚动 rAF 节流）。
  // 定义在全部依赖变量声明之后（zoom/pageRects/whiteSpaceHidden/docMargins 等）。
  useEffect(() => {
    // 多页预览浮层盖住编辑区时不做批注/分页重算（隐藏编辑区不可见，重算大文档会卡顿）
    if (viewMode === 'pages') return
    const id = requestAnimationFrame(runCommentsLayout)
    // round36 补丁：末锚点稳态兜底 —— 文档底部分页引擎的最终重排发生在
    // 批注布局之后（pageRects 引用不变 → 本 effect 不重跑），末条批注
    // 连线偏 ±18px（r36 八连测稳定复现）。布局后 300ms/1200ms 各补跑一次，
    // 拿分页终态坐标。setCommentLinks 内部同值短路（无 geometry 变化时
    // React state 引用不变，不触发重渲染循环）。
    const t1 = window.setTimeout(() => requestAnimationFrame(runCommentsLayout), 300)
    const t2 = window.setTimeout(() => requestAnimationFrame(runCommentsLayout), 1200)
    // round40：Enter 连击等高频事务下，最后一次布局可能跑在分页装饰
    // 最终应用之前（旧闭包竞态，r36 时代靠 pagination 无限 schedule 链的
    // 级联事件兜底；update 钩子改为 doc-change-only 后链条变短）。
    // 2500ms 尾部稳态补跑一次，拿终态坐标（同值短路，无重渲染循环）。
    const t3 = window.setTimeout(() => requestAnimationFrame(runCommentsLayout), 2500)
    return () => { cancelAnimationFrame(id); window.clearTimeout(t1); window.clearTimeout(t2); window.clearTimeout(t3) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comments, activeComment, editingComment, zoom, pageRects, whiteSpaceHidden, docMargins, comments.length > 0, viewMode])
  useEffect(() => {
    const scroll = leftScrollRef.current
    if (!scroll || comments.length === 0) return
    let raf = 0
    const onScroll = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        runCommentsLayout()
        // 滚动中 rAF 回调读取的是"本帧已滚动但滚动未完"的中间态，
        // 锚点 rect 会再变（实测偏差 ~18px）。补第二帧拿稳态坐标。
        requestAnimationFrame(() => runCommentsLayout())
      })
    }
    scroll.addEventListener('scroll', onScroll, { passive: true })
    // 字体加载完成 / 窗口尺寸变化都会移动锚点（分页重排），ResizeObserver 兜底
    const ro = new ResizeObserver(() => onScroll())
    ro.observe(scroll)
    const pm = scroll.querySelector('.ProseMirror')
    if (pm) ro.observe(pm)
    return () => { scroll.removeEventListener('scroll', onScroll); if (raf) cancelAnimationFrame(raf); ro.disconnect() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comments.length > 0])

  // 测量编辑器内容实际高度，使“页面”容器随内容增高（多页文档不再被裁切）。
  // 同时监听缩放变化后重新测量。
  useEffect(() => {
    const el = editorRef.current
    if (!el) return
    const measure = () => {
      // scrollHeight 为内容布局高度（不受 CSS zoom 影响，浏览器以未缩放像素返回）
      const h = el.scrollHeight
      setPageContentH((prev) => (Math.abs(prev - h) > 1 ? h : prev))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [document, zoom, pageSize, orientation, pageContentH > 0])

  // 测量编辑器正文区域相对“页面”容器的顶部偏移，用于对齐背景纸页层
  useEffect(() => {
    const pr = pageRef.current
    const er = editorRef.current
    if (!pr || !er) return
    if (mpCols > 1) return
    const measureTop = () => {
      const a = pr.getBoundingClientRect()
      const b = er.getBoundingClientRect()
      // getBoundingClientRect 返回缩放后像素，而 pageRects 的 top 是布局像素（offset 体系，
      // 不受 CSS scale 影响）。纸页层与内容层同处 scale 包裹层内，bodyTop 必须归一为布局像素，
      // 否则 zoom≠100% 时纸页背景与正文错位（文字落入页间空白）。
      const t = (b.top - a.top) / (zoom / 100)
      setBodyTop((prev) => (Math.abs(prev - t) > 0.5 ? t : prev))
      ;(window as any).__bodyTop = { bodyTop: Math.round(t), zoom, pageContentPerPage: Math.round(pageContentPerPage), editorPaddingTop: docMargins.top, editorRectHeight: Math.round(er.offsetHeight), editorPaddingBottom: docMargins.bottom }
    }
    const id = requestAnimationFrame(measureTop)
    return () => cancelAnimationFrame(id)
  }, [document, zoom, pageSize, orientation, pageWidthPx, pageHeightPx, docMargins, showRuler, docHeader, docColumns, mpCols])

  // 边距 / 缩放 / 分栏等影响分页的布局变化后，强制重新计算分页
  // whiteSpaceHidden（页间空白收起/展开）改变页步长，同样需要重分页
  // round31（用户报告"文字落在两页之间的空白处"）：旧实现 dispatch 一个
  // 仅带 meta 的空事务 —— 但该事务不改变文档/选区/装饰，ProseMirror
  // 判定 state 未变 → view.update 不触发 → 分页 recompute 从未执行；
  // 纸页层（React）已按新几何重绘而内容断页 margin 还是旧值 →
  // 内容与纸页错位、文字落进页间空白（r31_zoomui 实测 zoom+1 bad=2、
  // +2 bad=9）。改用 pagination plugin 暴露的 __pgRecompute 钩子
  // 直接 schedule（rAF 内重算并按需 dispatch 新装饰），双保险保留
  // 原空事务（触发其他监听 forcePaginate 的逻辑）。
  const pgRecompTimerRef = useRef(0)
  const pgRecompRafRef = useRef(0)
  const pgMetricsSigRef = useRef('')
  const lastPgZoomRef = useRef('')
  useEffect(() => {
    // 多页预览浮层下编辑区被遮住：跳过重分页（缩小/放大只改浮层缩放，
    // 大文档每次重分页要数秒）；返回编辑视图时 viewMode 变化会补一次重算
    if (viewMode === 'pages') return
    const v = viewRef.current
    if (!v) return
    // 性能：打开文档时纸张/页边距/缩放多个状态会先后落定，旧实现每次 effect
    // 触发两帧 rAF 重算（大文档重复全量分页 + 校验 + DOM 更新多次，首屏卡数秒）。
    // 改为按「有效度量签名」去重 + 定时器合并：同一组度量只重算一次；
    // 仅 zoom 真正变化时保留第二帧补算（亚像素竞态）。
    const sig = [zoom, pageSize, orientation, docMargins.top, docMargins.bottom, docMargins.left, docMargins.right, pageWidthPx, pageHeightPx, docColumns, whiteSpaceHidden].join('|')
    if (sig === pgMetricsSigRef.current) return
    ;(window as any).__pgMetricsSig = sig
    window.clearTimeout(pgRecompTimerRef.current)
    cancelAnimationFrame(pgRecompRafRef.current)
    pgRecompTimerRef.current = window.setTimeout(() => {
      const vv = viewRef.current
      if (!vv) return
      pgMetricsSigRef.current = sig
      // 分页引擎已用同一组度量排好版：不重复全量重算
      const doneSig = (window as any).__pgDoneSig
      if (doneSig && doneSig === sig) return
      vv.dispatch(vv.state.tr.setMeta('forcePaginate', true).setMeta('addToHistory', false))
      ;(window as any).__pgRecompute?.()
      const zNow = String(zoom)
      if (lastPgZoomRef.current && lastPgZoomRef.current !== zNow) {
        pgRecompRafRef.current = requestAnimationFrame(() => {
          ;(window as any).__pgRecompute?.()
        })
      }
      lastPgZoomRef.current = zNow
    }, 0)
    return () => { window.clearTimeout(pgRecompTimerRef.current); cancelAnimationFrame(pgRecompRafRef.current) }
  }, [zoom, pageSize, orientation, docMargins, pageWidthPx, pageHeightPx, docColumns, whiteSpaceHidden, viewMode])

  // 供 tablePlugins（AutoFit/拖拽）读取缩放比例：getBoundingClientRect 返回视觉像素，
  // 布局坐标 = 视觉坐标 / (zoom/100)
  useEffect(() => {
    ;(window as any).__docZoom = zoom / 100
  }, [zoom])


  useEffect(() => {
    if (!editorRef.current) return
    const doc = udmToProseMirror(document, schema)
    const state = EditorState.create({
      doc,
      plugins: [
        nativeUndoGuard(),
        keymap({ 'Mod-z': undo, 'Mod-y': redo, 'Mod-Shift-z': redo, 'Mod-b': toggleMark(schema.marks.bold), 'Mod-i': toggleMark(schema.marks.italic), 'Mod-u': toggleMark(schema.marks.underline), 'Mod-f': () => { setSearchOpen(true); return true },
          // 对齐 MS Word：光标在表格内时按 Esc 把光标移到表格之后（退出表格编辑）
          'Escape': (state, dispatch) => {
            const $pos = state.selection.$from
            for (let d = $pos.depth; d > 0; d--) {
              if ($pos.node(d).type.name === 'table') {
                if (dispatch) {
                  const after = $pos.after(d)
                  dispatch(state.tr.setSelection(TextSelection.create(state.doc, Math.min(after, state.doc.content.size))).scrollIntoView())
                }
                return true
              }
            }
            return false
          },
          // 对齐 MS Word：回车新建段落继承当前段落的全部格式属性（对齐/缩进/
          // 行距/样式名/边框底纹等）。baseKeymap 的 splitBlock 在段末回车时用
          // {type: defaultBlockAt(...)} 创建新段 —— 只带类型不带 attrs，全部
          // 属性回到 schema 默认值（E2E round21 复现：居中段落回车后新段 align=""）。
          // splitBlockAs 传入回调用原段 attrs 创建新段，实现 Word 的格式跟随。
          // 特例（Word 同款）：空段落上回车 = 连续两次空行，第二次回车退回正文
          // 样式 —— 通过 attrs.style 为空时仍继承（Word 实际清样式），先保持简单继承。
          'Enter': splitBlockAs((node: any) => {
            // node = 正被拆分的光标所在块。非段落（列表项/引用等）返回 null 走默认逻辑。
            if (!node || node.type.name !== 'paragraph') return null
            return { type: node.type, attrs: { ...node.attrs } }
          }) }),
        keymap(baseKeymap), history(),
        inputRules({ rules: [
          textblockTypeInputRule(/^#\s$/, schema.nodes.heading, () => ({ level: 1 })),
          textblockTypeInputRule(/^##\s$/, schema.nodes.heading, () => ({ level: 2 })),
          textblockTypeInputRule(/^###\s$/, schema.nodes.heading, () => ({ level: 3 })),
          wrappingInputRule(/^\s*-\s$/, schema.nodes.bullet_list),
          wrappingInputRule(/^\s*\d+\.\s$/, schema.nodes.ordered_list),
          wrappingInputRule(/^\s*>\s$/, schema.nodes.blockquote),
          textblockTypeInputRule(/^```\s$/, schema.nodes.code_block),
        ]}),
        tableEditing(), spellCheckPlugin(), searchPlugin(),
        // 表格边框拖拽（对齐 MS Word）：竖直边框调列宽、水平边框调行高，
        // 悬停边框显示 col-resize / row-resize 光标，拖拽实时跟随、松开提交事务。
        // （columnResizing 已移除：其 TableView 由 DocTableView 接替，且它仅在首行提供
        //   拖拽把手，与 Word「任意行边框皆可拖」的行为不一致。）
        // zoom 经 window.__docZoom 读取（插件创建后 props 不会随 React 重渲染更新，
        // 直接闭包捕获 zoom 会在缩放后读到旧值）。
        createTableDragResizePlugin(() => (window as any).__docZoom || 1),
        createTableRowColSelectPlugin(), createTrailingParagraphPlugin(),
        createPaginationPlugin(() => metricsRef.current, (n: number) => {
          setPageCount(n)
        }, (rects: { top: number; height: number }[], maxY: number) => { setPageRects(rects); setContentMaxY(maxY) }, (pages: number[]) => { blockPagesRef.current = pages; setBlockPages(pages) }),
        // round47：圈号字符插件 —— 补 circle-num/circle-alpha 的 data-glyph
        // （CSS 计数器无圈号样式，必须 JS 查表写 attr）。
        // view() 在 EditorView 构造时调用 = 初始挂载（文档已在 state）；
        // update 只认 docChanged（glyph 按值缓写幂等，选区事务不重跑）。
        // round47：圈号序号（circle-num ① / circle-alpha ⓐ）—— attribute
        // Decoration 写 data-glyph，随 state 变化自动重算（不改 DOM、无回滚问题）
        new Plugin({
          key: listGlyphKey,
          state: {
            init: () => DecorationSet.empty,
            apply: (tr: any) => {
              const decos = circleGlyphDecos(tr.doc).map((g: any) =>
                Decoration.node(g.from, g.to, { 'data-glyph': g.glyph }, {})
              )
              return DecorationSet.create(tr.doc, decos)
            },
          },
          props: {
            decorations: (state: any) => listGlyphKey.getState(state),
          },
        }),
        // 差异对比高亮（左侧：被删除段落标红），仅在并排对比时生效
        diffDecorationPlugin(diffDelRef),
        // 格式刷：暂存源格式后，下一次在目标选区上直接套用源 marks。
        // 单击模式（lock=false）套用一次即解除；锁定模式（lock=true）可连续套用。
        new Plugin({
          appendTransaction: (_transactions: any, _oldState: any, newState: any) => {
            const fp = formatPainterRef.current
            if (!fp) return null
            if (painterDraggingRef.current) return null // 拖选中：等 mouseup 落定选区后再套用
            const names = Object.keys(fp.marks)
            const sel = newState.selection
            if (sel instanceof NodeSelection) return null
            // 目标范围：拖选则取选区；仅光标（单击）则套用到光标所在文本块（段落），符合 Office 单击格式刷行为。
            // round46：表格多选（CellSelection）展开为逐格范围 —— 否则只刷到一个格子。
            let ranges: Array<{ from: number; to: number }>
            if (sel.empty) {
              const pos = Math.min(sel.from, newState.doc.content.size)
              const $pos = newState.doc.resolve(pos)
              ranges = [{ from: $pos.start(), to: $pos.end() }]
            } else {
              ranges = selectionMarkRanges(newState)
            }
            if (!ranges.length) return null
            let tr: any = newState.tr
            // 对齐 Word：格式刷复制的是“字符格式”——源格式里没有的字符格式必须从
            // 目标移除（源格式为空 = 刷“纯文本”）。旧实现只加不缺，从纯文本刷到
            // 加粗/有色文字上毫无变化，也就是用户说的“格式刷有时候不行”。
            // round74 的版本遍历 schema.marks 全清（只跳过 link），会把批注标记与
            // 修订标记（insert_track / delete_track）一起抹掉 —— 那是内容语义而非
            // 格式，这里只清 PAINTER_MARK_NAMES 里列出的字符格式。
            for (const name of PAINTER_MARK_NAMES) {
              if (names.indexOf(name) >= 0) continue
              const m = (schema.marks as any)[name]; if (!m) continue
              for (const r of ranges) tr = tr.removeMark(r.from, r.to, m)
            }
            for (const name of names) {
              const attrs = (fp.marks as any)[name]
              const m = (schema.marks as any)[name]; if (!m) continue
              for (const r of ranges) tr = tr.addMark(r.from, r.to, m.create(attrs || {}))
            }
            // 注意：appendTransaction 运行在 ProseMirror 应用 transaction 的同步流程中（DOM 处于中间态）。
            // 此处绝不能同步调用 React setState（setPainter），否则 React 重渲染会与 ProseMirror 竞争同一 DOM 子树，
            // 导致 "Failed to execute 'removeChild'" 崩溃。必须用 queueMicrotask 推迟到 DOM 更新完成之后。
            if (tr.steps.length === 0) return null
            if (!fp.lock) schedulePainterClear()
            return tr
          },
        }),
      ]
    })
    const view = new EditorView(editorRef.current, {
      state,
      // round50（问题1）：查找栏 ↑/↓ 导航的 scrollIntoView 默认把匹配滚到
      // 滚动容器"刚好可见"的位置（贴底/贴顶边缘）。scrollMargin 60px 让
      // 匹配落在离边缘至少 60px 处，定位观感对齐 Word。
      scrollMargin: 60,
      scrollThreshold: 60,
      nodeViews: {
        image: (node: any, view: any, getPos: any) => {
          const dom = window.document.createElement('div')
          // 应用环绕（float/wrapMode）与嵌入型样式，使文字环绕生效。
          // wrapMode 对齐 MS Word 六种环绕：inline 嵌入型 | left/right 四周型 |
          // topBottom 上下型 | behind 衬于文字下方 | front 浮于文字上方。
          // 旧文档兼容：float:left/right → 四周型；float:center 或无 float → 嵌入型。
          const applyFloat = (n: any) => {
            let mode: string = n.attrs.wrapMode || ''
            if (!mode) {
              const fl = n.attrs.float || ''
              if (fl === 'left' || fl === 'right') mode = fl
              else mode = 'inline'
            }
            const w = n.attrs.width || 300
            // 先重置，再按模式设置
            dom.style.cssText = 'position: relative; max-width: 100%;'
            if (mode === 'left' || mode === 'right') {
              dom.style.display = 'block'
              dom.style.float = mode
              dom.style.margin = mode === 'left' ? '4px 12px 4px 0' : '4px 0 4px 12px'
            } else if (mode === 'topBottom') {
              // 上下型：块级居中，不占满宽 → 用 inline-block + clear 双侧实现上下留白
              dom.style.display = 'block'
              dom.style.clear = 'both'
              dom.style.textAlign = 'center'
              dom.style.margin = '6px auto'
              dom.style.width = w + 'px'
            } else if (mode === 'behind' || mode === 'front') {
              // 衬于文字下方 / 浮于文字上方：0 高锚点 + 绝对定位，正文文字从下方/上方流过
              dom.style.display = 'block'
              dom.style.height = '0'
              dom.style.width = w + 'px'
              dom.style.margin = mode === 'front' ? '0 auto' : '0 auto'
              const inner = dom.querySelector('img') as HTMLElement | null
              if (inner) {
                inner.style.position = 'absolute'
                inner.style.top = '0'
                inner.style.left = '50%'
                inner.style.transform = 'translateX(-50%)'
                inner.style.zIndex = mode === 'front' ? '10' : '0'
                if (mode === 'behind') inner.style.opacity = '0.85'
              }
              return
            } else {
              // 嵌入型：独占一行居中
              dom.style.display = 'block'
              dom.style.float = 'none'
              dom.style.margin = '4px auto'
              dom.style.textAlign = 'center'
            }
            // 恢复非绝对定位的图片样式（behind/front 之外的分支）
            const inner = dom.querySelector('img') as HTMLElement | null
            if (inner) {
              inner.style.position = 'relative'
              inner.style.top = ''
              inner.style.left = ''
              inner.style.transform = ''
              inner.style.zIndex = ''
              inner.style.opacity = ''
            }
          }
          applyFloat(node)
          dom.style.position = 'relative'
          dom.style.maxWidth = '100%'
          const img = window.document.createElement('img')
          img.src = node.attrs.src
          img.alt = node.attrs.alt || ''
          // 禁止 <img> 原生拖拽：否则浏览器会把图片作为内存 blob File 塞进
          // dataTransfer，配合 Wails EnableFileDrop 触发 window 级 OnFileDrop →
          // ResolveFilePaths，报 "File object is not a file on the disk"。
          // 节点拖拽改由 ProseMirror 自身（自定义 dataTransfer 类型，不含 Files）处理。
          img.draggable = false
          img.addEventListener('dragstart', (e: DragEvent) => e.preventDefault())
          img.style.maxWidth = '100%'
          img.style.display = 'block'
          img.style.cursor = 'pointer'
          let w = node.attrs.width || 300
          let h = node.attrs.height || 0
          img.style.width = w + 'px'
          // 若节点带有确定高度（插入时已按自然比例算出），从首帧就固定高度，
          // 无需等图片 load，分页引擎首帧即可测得稳定高度，避免加载后重分页抖动。
          if (h && h > 0) {
            img.style.height = h + 'px'
          }
          dom.appendChild(img)
          // Resize handle
          const handle = window.document.createElement('div')
          handle.style.position = 'absolute'
          handle.style.bottom = '-4px'
          handle.style.right = '-4px'
          handle.style.width = '12px'
          handle.style.height = '12px'
          handle.style.background = '#4f46e5'
          handle.style.border = '2px solid white'
          handle.style.borderRadius = '2px'
          handle.style.cursor = 'nwse-resize'
          handle.style.zIndex = '100'
          handle.style.display = 'none'
          dom.appendChild(handle)
          // Show handle when selected
          const checkSelected = () => {
            const sel = view.state.selection
            if (sel instanceof NodeSelection && sel.from === getPos()) {
              handle.style.display = 'block'
              dom.style.outline = '2px solid #4f46e5'
              dom.style.outlineOffset = '2px'
            } else {
              handle.style.display = 'none'
              dom.style.outline = 'none'
            }
          }
          // Drag to resize
          let resizing = false, startX = 0, startW = 0
          handle.addEventListener('mousedown', (e: MouseEvent) => {
            e.preventDefault()
            e.stopPropagation()
            resizing = true
            startX = e.clientX
            startW = w
          })
          window.document.addEventListener('mousemove', (e: MouseEvent) => {
            if (!resizing) return
            const diff = e.clientX - startX
            const newW = Math.max(50, startW + diff)
            img.style.width = newW + 'px'
            w = newW
          })
          window.document.addEventListener('mouseup', () => {
            if (!resizing) return
            resizing = false
            // Commit the new width to the document
            const pos = getPos()
            if (pos != null) {
              const tr = view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, width: w })
              view.dispatch(tr)
              scheduleCheck()
            }
          })
          // Click to select
          dom.addEventListener('click', (e: MouseEvent) => {
            const pos = getPos()
            if (pos != null) {
              view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)))
              view.focus()
              scheduleCheck()
            }
          })
          // 仅在图片“首帧高度为 0（节点未带确定高度）”时，load 后才需要重分页。
          // 插入时已写入 width/height 的节点，load 不会改变渲染高度，无需重分页，
          // 避免 load → forcePaginate → 布局变化 → 再次 load 触发的死循环/闪烁。
          let repaginateTimer: any = null
          const repaginate = () => {
            if (h && h > 0) return // 已有确定高度，跳过
            if (repaginateTimer) clearTimeout(repaginateTimer)
            repaginateTimer = setTimeout(() => {
              try {
                const p = getPos()
                if (p != null) {
                  view.dispatch(view.state.tr.setMeta('forcePaginate', true).setMeta('addToHistory', false))
                }
              } catch { /* ignore */ }
            }, 120)
          }
          img.addEventListener('load', repaginate)
          img.addEventListener('error', repaginate)
          // 选择高亮：仅做只读检查，绝不重写 view.dispatch（原实现覆盖 view.dispatch
          // 会造成多图时层层包裹、并污染分页插件的 dispatch，属于反模式）。
          const scheduleCheck = () => setTimeout(checkSelected, 0)
          return {
            dom,
            // nodeView 更新（如切换环绕、改宽度、选中态变化）时同步样式与高亮。
            // 必须重设 float/wrap 样式，否则 attrs 变化后 DOM 不刷新，环绕失效。
            update: (n2: any, _view: any) => {
              applyFloat(n2)
              const w2 = n2.attrs.width || 300
              const h2 = n2.attrs.height || 0
              if (w2 !== w) {
                w = w2
                img.style.width = w + 'px'
              }
              if (h2 !== h) {
                h = h2
                img.style.height = h > 0 ? h + 'px' : ''
              }
              scheduleCheck()
              return true
            },
          }
        },
        math: (node: any, _view: any, getPos: any) => createMathNodeView(node, _view, getPos),
        math_inline: (node: any, _view: any, getPos: any) => createMathNodeView(node, _view, getPos),
        footnote_section: () => {
          // 脚注区在编辑器正文内隐藏渲染，实际显示在页面底部的脚注区
          const dom = window.document.createElement('div')
          dom.style.display = 'none'
          return { dom, contentDOM: dom }
        },
        // 表格 NodeView（对齐 MS Word）：div.tableWrapper > table > colgroup + tbody，
        // 支持固定列宽（拖拽边框/AutoFit 后切 table-layout:fixed），
        // 并承载左上角全选手柄（悬停显示、点击全选表格）。
        table: (node: any, view: any, getPos: any) => new DocTableView(node, view, getPos),
      },
      dispatchTransaction(tr) {
        const prevSel = view.state.selection
        // === 修复“全选表格后选择状态莫名丢失”：拦截 DOMObserver 源的 CellSelection 压塌 ===
        // Chromium 在选区内有节点变动（分页装饰 / 拼写装饰重渲染）时会自行回卷 DOM 选区，
        // PM 的 DOMObserver.flush 忠实同步这个回卷结果 —— 把活的 CellSelection 压塌成光标
        // （特征：docChanged=false、selectionSet、meta 为空、来自 flush 调用栈）。
        // 仅对从 flush 栈内派发的这类事务恢复原选区；用户主动操作（Esc/点空白/点其它单元格）
        // 不经过 flush 栈，不受影响。
        // round70：另一条漏网路径 —— 焦点离开编辑器（点工具栏按钮打开边框菜单）后，
        // 浏览器回卷 DOM 选区并经 dispatchTransaction 传入 selection-only 事务，
        // 该事务带 PM 自动附加的 scrollIntoView meta（非空）→ 旧“meta 必须为空”
        // 条件漏拦 → 第 3 次点预设时 CellSelection 已塌成光标（边框只作用单格，
        // 实测事务特征：docChanged=false、selectionSet=true、meta 仅 scrollIntoView、
        // 新选区是 3..5 这类非空小文本范围）。
        // 判别用户意图的可靠依据是【编辑器焦点】：压塌事务发生时焦点在菜单按钮上
        // （view.hasFocus()=false）；用户主动点击编辑器内单元格换选区时编辑器
        // 必有焦点 —— 焦点不在编辑器时的 selection-only 塌陷都是 DOM 回卷的
        // 忠实同步，不代表用户意图，一律恢复。
        if (tr.selectionSet && !tr.docChanged &&
            (tr as any).getMeta('pointer') === undefined && (tr as any).getMeta('app') === undefined &&
            Object.keys((tr as any).meta || {}).every(k => k === 'scrollIntoView') &&
            prevSel instanceof CellSelection && !(tr.selection instanceof CellSelection) &&
            !view.hasFocus()) {
          tr = tr.setSelection(prevSel)
        }
        const ns = view.state.apply(tr); view.updateState(ns)
        // 多页编辑：文档变化刷新快照页；选区变化同步「当前编辑页」
        if (tr.docChanged) setMpRev(r => r + 1)
        if (mpColsRef.current >= 2 && !mpSyncRafRef.current) {
          mpSyncRafRef.current = requestAnimationFrame(() => { mpSyncRafRef.current = 0; mpSyncActiveRef.current() })
        }
        // 只有真正改动了文档内容才向外 emit。
        // 拼写检查装饰、选区变化等事务 docChanged=false，若也走 emit，
        // 会用 proseMirrorToUDM 的裸输出（只含 meta/blocks）覆盖 App 的 doc，
        // 把 protect / pageNumber 等文档级配置冲掉——这正是"设了密码保存后重开却没保护"的根因。
        if (onChangeRef.current && tr.docChanged) scheduleEmit(ns)
        // round24 拼写检查改造：不再随文档变化自动检查（旧自动检查在公式文档上
        // 产生大量误报，且 spell 装饰事务曾与 onSpellCheck 形成 518ms 死循环拖垮
        // 表格交互）。拼写检查只由审阅页按钮手动触发。
        updateActiveState(ns)
        if (ns.doc.childCount !== pmBlockCount) setPmBlockCount(ns.doc.childCount)
        // 脚注/批注只能随文档内容变化，纯选区/光标事务（占事务量大头）跳过两次全文档遍历
        // round54（用户报告：Word 脚注无法双击编辑）：按值稳定 —— 每个事务都产生
        // 新数组引用（内容没变），下游 footnotesByPage useMemo 依赖 footnotes 全部
        // 重算，页底脚注行随每次 selection 事务重渲染；双击的两击之间行节点被
        // React 替换（key=sectionPos 变化），第二击落点漂移到包装 div —— dblclick
        // 永远到不了行上。改为内容不变时保留旧引用（setComments 同理）。
        if (tr.docChanged) try {
          const fn = extractFootnotes(ns.doc)
          // round55：比较含样式字段（否则改样式后被判"相同"，页底行不刷新）
          setFootnotes(prev => (prev.length === fn.length && prev.every((p, i) => p.num === fn[i].num && p.text === fn[i].text && p.sectionPos === fn[i].sectionPos && p.refPos === fn[i].refPos && !!p.bold === !!fn[i].bold && !!p.italic === !!fn[i].italic && !!p.underline === !!fn[i].underline && (p.fontSize || 0) === (fn[i].fontSize || 0) && (p.color || '') === (fn[i].color || ''))) ? prev : fn)
        } catch (e) { /* ignore */ }
        if (tr.docChanged) try {
          const cm = extractComments(ns.doc)
          setComments(prev => (prev.length === cm.length && prev.every((p, i) => p.pos === cm[i].pos && p.text === cm[i].text && p.id === cm[i].id)) ? prev : cm)
        } catch (e) { /* ignore */ }
        const ss = getSearchState(view); if (ss) { setMatchCount(ss.matches.length); setActiveMatch(ss.activeIndex) }
      },
      // round54：点击正文中的脚注引用标记（上标数字）直接打开该脚注的编辑弹窗
      //（此前引用标记渲染成 cursor:pointer 却无任何处理 —— 用户点它毫无反应，
      // 配合页底脚注行的双击编辑，脚注现在有两条编辑入口）。
      handleClickOn: (view: any, _pos: number, node: any, _nodePos: number, _event: any, _direct: boolean) => {
        if (!node || node.type.name !== 'footnote') return false
        const num = Number(node.attrs.num) || 0
        if (num <= 0) return false
        // 在脚注区（footnote_section）里找同一编号的 footnote_item，取其文本与位置
        let found: { text: string; sectionPos: number; node: any } | null = null
        view.state.doc.descendants((n2: any, p2: number) => {
          if (found) return false
          if (n2.type.name === 'footnote_item' && (Number(n2.attrs.num) || 1) === num) {
            found = { text: n2.textContent || '', sectionPos: p2, node: n2 }
            return false
          }
          return true
        })
        if (!found) return false
        const itemNode = (found as any).node
        const ia: any = (itemNode && itemNode.attrs) || {}
        setFootnoteEdit({ num, text: (found as any).text, sectionPos: (found as any).sectionPos, bold: !!ia.bold, italic: !!ia.italic, underline: !!ia.underline, fontSize: Number(ia.fontSize) || 0, color: String(ia.color || '') })
        return true // 已处理，阻止默认 caret 放置
      },
      handleDOMEvents: {
        focus: () => { setFocused(true); return false },
        blur: () => { setFocused(false); return false },
        mousedown: (view: any, e: any) => {
          // 左键按下即进入“拖选可能”状态；只有格式刷激活时才需要跟踪
          if (e.button === 0 && formatPainterRef.current) painterDraggingRef.current = true
          return false
        },
        mouseup: (view: any, e: any) => {
          // round17：Mini 浮动工具栏已移除（干扰编辑），不再在选区时弹出
          if (e.button === 0) {
            const wasDragging = painterDraggingRef.current
            painterDraggingRef.current = false
            // 拖选期间被跳过的格式刷，在选区落定后补应用一次
            if (wasDragging && formatPainterRef.current) {
              window.setTimeout(() => {
                const v2 = viewRef.current
                if (!v2 || !formatPainterRef.current) return
                // 仅改选区（内容不变）也会触发 appendTransaction，由插件统一套用格式
                v2.dispatch(v2.state.tr.setSelection(v2.state.selection))
              }, 0)
            }
          }
          return false
        },
        contextmenu: (view: any, e: any) => {
          e.preventDefault()
          // 对齐 MS Word：在选区之外右键时先把插入点移到右键位置，否则“粘贴”
          // 会写回上一次光标处，用户会以为右键菜单没生效。
          try {
            const cur = view.state.selection
            const at = view.posAtCoords({ left: e.clientX, top: e.clientY })
            if (at && at.pos != null && (cur.empty || at.pos < cur.from || at.pos > cur.to)) {
              view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at.pos)))
            }
          } catch { /* 位置落在节点边界等极端情形，忽略 */ }
          const target = e.target as HTMLElement | null
          const box = (target && target.closest && target.closest('.text-box')) as HTMLElement | null
          contextMenuBoxRef.current = box
          setContextMenuOnTextBox(!!box)
          setShowContextMenu(true)
          setContextMenuPos({ x: e.clientX, y: e.clientY })
          return false
        },

        click: (_view: any, event: any) => {
          const el = event.target as HTMLElement
          // round54：点击脚注引用标记（上标数字）→ 打开该脚注编辑弹窗。
          // 上标 line-height:0 的盒子极小，PM posAtCoords 可能解析到邻字，
          // 这里按 DOM 命中（closest('.footnote-ref')）最稳。
          const fnRef = el?.closest?.('.footnote-ref') as HTMLElement | null
          if (fnRef) {
            const fnum = parseInt(fnRef.getAttribute('data-footnote-num') || '0')
            if (fnum > 0) {
              let hit: { text: string; sectionPos: number; node: any } | null = null
              _view.state.doc.descendants((n2: any, p2: number) => {
                if (hit) return false
                if (n2.type.name === 'footnote_item' && (Number(n2.attrs.num) || 1) === fnum) {
                  hit = { text: n2.textContent || '', sectionPos: p2, node: n2 }
                  return false
                }
                return true
              })
              if (hit) {
                const hn = (hit as any).node
                const ha: any = (hn && hn.attrs) || {}
                setFootnoteEdit({ num: fnum, text: (hit as any).text, sectionPos: (hit as any).sectionPos, bold: !!ha.bold, italic: !!ha.italic, underline: !!ha.underline, fontSize: Number(ha.fontSize) || 0, color: String(ha.color || '') })
                return true
              }
            }
          }
          const link = el?.closest?.('.sam-toc-link') as HTMLElement | null
          if (link) {
            const tid = link.getAttribute('data-target') || ''
            const label = link.querySelector('.sam-toc-text')?.textContent || ''
            jumpToHeading(tid, label)
            return true
          }
          const cm = el?.closest?.('.comment-mark') as HTMLElement | null
          if (cm) {
            const cid = cm.getAttribute('data-comment-id')
            if (cid) {
              setActiveComment(cid)
              const card = window.document.getElementById(`comment-card-${cid}`)
              if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
            }
          }
          return false
        },
      },
      // === 修订追踪：输入时标记插入、删除时保留为删除线 ===
      handleTextInput(view, from, to, text) {
        if (!trackChangesRef.current) return false
        const { schema, tr } = view.state
        const insertMark = schema.marks.insert_track
        if (from !== to) {
          // 替换选区：原选区标记为删除，新文本标记为插入
          const hasDelete = view.state.doc.rangeHasMark(from, to, schema.marks.delete_track)
          if (!hasDelete) tr.addMark(from, to, schema.marks.delete_track.create({ author: 'User' }))
        }
        const insFrom = from !== to ? from : from
        tr.insertText(text, from, to)
        tr.addMark(insFrom, insFrom + text.length, insertMark.create({ author: 'User' }))
        tr.setSelection(TextSelection.create(tr.doc, insFrom + text.length))
        view.dispatch(tr)
        return true
      },
      handleKeyDown(view, event) {
        if (!trackChangesRef.current) return false
        if (event.key !== 'Backspace' && event.key !== 'Delete') return false
        const { state } = view
        const { schema } = state
        const delMark = schema.marks.delete_track
        const { from, to, empty } = state.selection
        let start = from, end = to
        if (empty) {
          if (event.key === 'Backspace') {
            if (from === 0) return false
            // 跳过块边界
            const $from = state.doc.resolve(from)
            if ($from.parentOffset === 0) return false
            start = from - 1; end = from
          } else {
            const $from = state.doc.resolve(from)
            if ($from.parentOffset === $from.parent.content.size) return false
            start = from; end = from + 1
          }
        }
        // 若该范围已是删除线，则真正删除（第二次退格生效）
        const already = state.doc.rangeHasMark(start, end, delMark)
        if (already) {
          const tr = state.tr.delete(start, end)
          tr.setSelection(TextSelection.create(tr.doc, event.key === 'Backspace' ? start : start))
          view.dispatch(tr)
          return true
        }
        const tr = state.tr.addMark(start, end, delMark.create({ author: 'User' }))
        const cursor = event.key === 'Backspace' ? start : end
        tr.setSelection(TextSelection.create(tr.doc, cursor))
        view.dispatch(tr)
        return true
      },
    })
    viewRef.current = view; ;(window as any).__pmView = view
    // 测试钩子：模拟分享页回写（与弹窗内轮询同一条路径），用于校验 HTML 往返保真度
    ;(window as any).__applyShareHTML = (html: string) => applyRemoteShareHTML(html)
    // 分享模式：从远端快照 HTML 加载到完整编辑器
    if (shareHtmlToLoad && shareHtmlToLoad.trim()) {
      try { applyRemoteShareHTML(shareHtmlToLoad) } catch { /* ignore */ }
    }
    if (shareReadOnly) {
      try { view.setProps({ editable: () => false }) } catch { /* ignore */ }
    }
    // 拼写面板点击定位（App 层调用）：在文档中找 word 首次出现 → 选中 + 滚动 + 闪烁。
    // 返回 false 表示未找到（App 层提示）。挂在 window 上与 __pmView 同生命周期。
    // 注意：绝不能闭包捕获 view —— React StrictMode 双挂载时 cleanup 顺序不定，
    // 最终留在 window 上的可能是【旧实例（已 destroy）】的函数，其 view.state.doc
    // 是过期空文档 → 永远 no-hit。每次调用时从 viewRef.current 取当前活跃 view。
    ;(window as any).__docJumpToWord = (word: string): boolean => {
      try {
        const v = viewRef.current
        if (!word || !v) return false
        const w = word.toLowerCase()
        let hit: { from: number; to: number } | null = null
        // 注意：descendants 回调 return false = 不深入该节点子树。
        // 非文本节点（段落/表格等容器）必须 return true 才能继续深入找文本，
        // 只有已命中时才 return false 提前剪枝。
        v.state.doc.descendants((node: any, pos: number) => {
          if (hit) return false
          if (!node.isText || !node.text) return true
          const idx = node.text.toLowerCase().indexOf(w)
          if (idx >= 0) hit = { from: pos + idx, to: pos + idx + word.length }
          return !hit
        })
        if (!hit) return false
        const h = hit as { from: number; to: number }
        v.dispatch(v.state.tr
          .setSelection(TextSelection.create(v.state.doc, h.from, h.to))
          .scrollIntoView())
        focusNoJump()
        // 闪烁高亮：给包含该词的拼写错误装饰 DOM 加动画类（样式见 index.css）
        try {
          v.dom.querySelectorAll('.spell-error').forEach((el) => {
            if (el.textContent && el.textContent.toLowerCase().includes(w)) {
              el.classList.add('spell-jump-flash')
              setTimeout(() => el.classList.remove('spell-jump-flash'), 1600)
            }
          })
        } catch { /* 忽略 */ }
        return true
      } catch { return false }
    }
    // 包装 DOMObserver.flush：标记"伪同步事务"的调用来源（配合 dispatchTransaction 恢复被压塌的 CellSelection）
    try {
      const dv = view as any
      if (dv?.domObserver?.flush) {
        const origFlush = dv.domObserver.flush.bind(dv.domObserver)
        dv.domObserver.flush = (...args: any[]) => {
          inDomObserverFlushRef.current = true
          try { return origFlush(...args) } finally { inDomObserverFlushRef.current = false }
        }
      }
    } catch { /* 旧版本 PM 无 domObserver 时跳过 */ }
    try { setFootnotes(extractFootnotes(doc)) } catch (e) { /* ignore */ }
    try { setComments(extractComments(doc)) } catch (e) { /* ignore */ }
    lastEmittedRef.current = document
    return () => {
      // 卸载时取消除尚未执行的合并 emit，避免向已卸载的父组件回调
      if (emitTimerRef.current != null) { clearTimeout(emitTimerRef.current); emitTimerRef.current = null }
      pendingEmitStateRef.current = null
      view.destroy(); viewRef.current = null; (window as any).__docJumpToWord = undefined
    }
  }, [])

  // 当外部（打开文件 / 新建文档）替换了 document prop 时，同步到编辑器视图。
  // 若该 document 正是本组件刚通过 onChange 发出的引用，则说明是自身编辑回流，跳过以避免光标重置与内容抖动。
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (document === lastEmittedRef.current) return
    lastEmittedRef.current = document
    const pn = (document as any)?.pageNumber
    setPageNumber(pn ? { ...pn } : null)
    const newDoc = udmToProseMirror(document, schema)
    const newState = EditorState.create({ doc: newDoc, plugins: view.state.plugins })
    view.updateState(newState)
    // 新文档加载后同步右侧批注栏（udm.comments 中的批注经 convert 已变回 comment_mark）
    try { setComments(extractComments(newDoc)) } catch (e) { /* ignore */ }
  }, [document])

  // 并排对比：当对比目标变化时，挂载/重建右侧只读视图，并计算差异高亮集合
  useEffect(() => {
    if (!compareTarget || !compareRef.current) {
      // 退出对比：清空差异集合并刷新左侧装饰
      diffAddRef.current = new Set()
      diffDelRef.current = new Set()
      refreshDiffDecorations()
      return
    }
    const leftTexts = collectParagraphTexts(viewRef.current)
    const pmDoc = udmToProseMirror(compareTarget.doc, schema)
    const state = EditorState.create({
      doc: pmDoc,
      plugins: [
        // 右侧只读视图：差异高亮（新增段落标绿）
        diffDecorationPlugin(diffAddRef),
      ],
    })
    const view = new EditorView(compareRef.current, {
      state,
      editable: () => false,
      // 只读视图不需要丰富的编辑插件；保持轻量
    })
    compareViewRef.current = view
    // 计算差异：右侧新增、左侧被删
    const rightTexts = collectParagraphTexts(view)
    const { add, del } = computeDiffSets(leftTexts, rightTexts)
    diffAddRef.current = add
    diffDelRef.current = del
    refreshDiffDecorations()
    return () => { view.destroy(); compareViewRef.current = null }
  }, [compareTarget])

  const updateActiveState = (state: EditorState) => {
    const marks = new Set<string>()
    const { from, $from, to, empty } = state.selection
    const attrs: any = {}
    if ($from.parent.type.name === 'paragraph' || $from.parent.type.name === 'heading') { Object.assign(attrs, { align: $from.parent.attrs.align, lineHeight: $from.parent.attrs.lineHeight, indent: $from.parent.attrs.indent, indentLeft: $from.parent.attrs.indentLeft, firstLine: $from.parent.attrs.firstLine, spaceBefore: $from.parent.attrs.spaceBefore, spaceAfter: $from.parent.attrs.spaceAfter, border: $from.parent.attrs.border, shading: $from.parent.attrs.shading, rtl: $from.parent.attrs.rtl, letterSpacing: $from.parent.attrs.letterSpacing, dropCap: $from.parent.attrs.dropCap }) }
    let f = '', sz = '', c = '', cs = ''
    const collect = (m: any) => { marks.add(m.type.name); if (m.type.name === 'fontFamily') f = m.attrs.font; if (m.type.name === 'fontSize') sz = m.attrs.size; if (m.type.name === 'textColor') c = m.attrs.color; if (m.type.name === 'charSpacing') cs = m.attrs.value }
    if (empty) { state.storedMarks?.forEach(collect); $from.marks().forEach(collect) } else { state.doc.nodesBetween(from, to, (n) => n.marks.forEach(collect)) }
    if ($from.parent.type.name === 'heading') marks.add(`heading-${$from.parent.attrs.level}`)
    let isInTable = false
    let cellVa = ''
    let numStyle = ''
    let numStart = 1
    let inOl = false, inUl = false
    // round48：选区覆盖（Ctrl+A 等 from 在 doc 边界、深度为 0）时 $from 祖先
    // 找不到列表 —— 补 nodesBetween 扫描，保证按钮激活态正确
    const markLists = (node: any) => {
      if (node.type.name === 'ordered_list') inOl = true
      if (node.type.name === 'bullet_list') inUl = true
      if (node.type.name === 'table') isInTable = true
      return true
    }
    if (!empty) state.doc.nodesBetween(from, to, markLists)
    for (let d = $from.depth; d > 0; d--) {
      const n = $from.node(d)
      if (n.type.name === 'table_cell' && !cellVa) cellVa = n.attrs.vAlign || ''
      if (n.type.name === 'ordered_list' && !numStyle) { numStyle = n.attrs.style || ''; numStart = Number(n.attrs.start) || 1 }
      if (n.type.name === 'ordered_list') inOl = true
      if (n.type.name === 'bullet_list') inUl = true
      if (n.type.name === 'table') { isInTable = true; break }
    }
    // Track if cursor is on an image or shape node (for float/wrap buttons)
    const sel = state.selection
    const selNode = sel instanceof NodeSelection ? sel.node : null
    // round71 性能：这一函数每个事务都跑，旧版无条件 setState 十多次 + setTick，
    // 也就是每个按键都把 5800 行的编辑器整颗重渲染一遍（即使只是普通文字输入、
    // 功能区状态完全没变）。改为先算状态签名，没变化就跳过。
    // 导航窗格例外：它直接渲染 viewRef.current 里的文档标题文本，需要每次刷新。
    const sig = [
      Array.from(marks).sort().join(','), JSON.stringify(attrs), f, sz, c, cs,
      cellVa, numStyle, numStart, inOl, inUl, isInTable,
      selNode ? selNode.type.name + ':' + sel.from : '',
    ].join('\u0001')
    if (sig === activeSigRef.current && !showNavPaneRef.current) return
    activeSigRef.current = sig
    setInTable(isInTable); setActiveMarks(marks); setActiveAttrs(attrs); setActiveFont(f); setActiveFontSize(sz); setActiveColor(c); setActiveCharSpacing(cs)
    setCellVAlignState(cellVa)
    setActiveNumStyle(numStyle)
    setInOrderedList(inOl); setInBulletList(inUl)
    setActiveNumStart(numStart)
    setActiveIsImage(!!selNode && selNode.type.name === 'image')
    setActiveIsShape(!!selNode && selNode.type.name === 'text_box')
    setActiveTextBox(selNode && selNode.type.name === 'text_box' ? { node: selNode, pos: sel.from } : null)
    setTick(t => t + 1)
  }

  // 表格工具栏状态兜底同步：点击表格外的空白区/页边距时 DOM 选区变化不产生 PM 事务，
  // inTable 会卡在 true —— 用户看到的“表格编辑模式无法退出”。监听 selectionchange 刷新。
  // 注意：组件内 document 被 props.document（UDM 文档）遮蔽，必须用 window.document。
  // 加固：编辑器失焦（如点击功能区/工具栏）时浏览器可能折叠 DOM 选区，但 PM 状态里的
  // 表格选区（CellSelection）依然有效 —— 此时保持工具栏，对齐 Word“全选表格后点功能区
  // 仍保持全选”。仅当 PM 选区也不再指向表格时才清 inTable。
  useEffect(() => {
    const onSelChange = () => {
      const v = viewRef.current
      const pmDom = v?.dom as HTMLElement | undefined
      if (!pmDom) return
      const anchor = window.getSelection()?.anchorNode
      if (!anchor || !pmDom.contains(anchor)) {
        const sel = v!.state.selection as any
        let stillTable = false
        try {
          if (sel && sel.$anchorCell && sel.$headCell) stillTable = true
          else if (sel && sel.$from) {
            for (let d = sel.$from.depth; d > 0; d--) {
              if (sel.$from.node(d).type.name === 'table') { stillTable = true; break }
            }
          }
        } catch { /* ignore */ }
        if (!stillTable) setInTable(false)
        return
      }
      const el = anchor.nodeType === 1 ? (anchor as HTMLElement) : anchor.parentElement
      // round69：手柄全选（CellSelection）时 mousedown 被 preventDefault，浏览器把 DOM 选区
      // 折到 ProseMirror 根 —— anchor 在 pmDom 内但不在 table DOM 里，旧代码直接
      // setInTable(false)，把 dispatchTransaction 刚设置的 inTable=true 误清（用户看到：
      // 点左上角手柄全选后表格工具栏不出现）。PM 状态里的 CellSelection 依然是权威选区，
      // 先查 PM selection：是 CellSelection 或 $from 祖先含 table → 保持 inTable。
      const psel = v!.state.selection as any
      try {
        if (psel && psel.$anchorCell && psel.$headCell) return // CellSelection 有效，不清
        let pmInTable = false
        if (psel && psel.$from) {
          for (let d = psel.$from.depth; d > 0; d--) {
            if (psel.$from.node(d).type.name === 'table') { pmInTable = true; break }
          }
        }
        if (pmInTable) return // PM 光标在表格内，DOM anchor 滞后于 PM 状态，保持
      } catch { /* ignore */ }
      setInTable(!!el?.closest?.('table'))
    }
    window.document.addEventListener('selectionchange', onSelChange)
    return () => window.document.removeEventListener('selectionchange', onSelChange)
  }, [])

  // ============ 样式系统 ============
  const resolveStyle = (name: string): StyleFormat => {
    if (styles[name]) return styles[name]
    const b = BUILTIN_STYLE_MAP[name]
    return b ? b.format : {}
  }

  const allStyles: AppStyle[] = useMemo(() => {
    const list: AppStyle[] = BUILTIN_STYLES.map((s) => ({ ...s, format: styles[s.name] ?? s.format }))
    const customNames = Object.keys(styles).filter((n) => !BUILTIN_STYLE_MAP[n])
    for (const n of customNames) list.push({ name: n, type: 'paragraph', builtin: false, format: styles[n] })
    return list
  }, [styles])

  const applyStyleMarks = (tr: any, from: number, to: number, fmt: StyleFormat) => {
    if (from >= to) return
    const m = schema.marks
    if (fmt.bold !== undefined) { if (fmt.bold) tr.addMark(from, to, m.bold.create()); else tr.removeMark(from, to, m.bold) }
    if (fmt.italic !== undefined) { if (fmt.italic) tr.addMark(from, to, m.italic.create()); else tr.removeMark(from, to, m.italic) }
    if (fmt.fontSize) { tr.removeMark(from, to, m.fontSize); tr.addMark(from, to, m.fontSize.create({ size: fmt.fontSize })) }
    if (fmt.color) { tr.removeMark(from, to, m.textColor); tr.addMark(from, to, m.textColor.create({ color: fmt.color })) }
    if (fmt.fontFamily) { tr.removeMark(from, to, m.fontFamily); tr.addMark(from, to, m.fontFamily.create({ font: fmt.fontFamily })) }
  }

  const applyStyle = (name: string, explicit?: StyleFormat) => {
    const v = viewRef.current
    if (!v) return
    const fmt = explicit ?? resolveStyle(name)
    const { state, dispatch } = v
    const tr = state.tr
    const { from, to } = state.selection
    const targets: { pos: number; node: any }[] = []
    state.doc.nodesBetween(from, to, (node: any, pos: number) => {
      if ((node.type.name === 'paragraph' || node.type.name === 'heading') && state.doc.resolve(pos).parent.type.name === 'doc') { targets.push({ pos, node }); return false }
      return true
    })
    for (const { pos, node } of targets) {
      const start = pos
      const end = pos + node.nodeSize
      if (fmt.outlineLevel && fmt.outlineLevel > 0) {
        tr.setBlockType(start, end, schema.nodes.heading, { level: fmt.outlineLevel, id: node.attrs.id || '', style: name, align: fmt.align ?? node.attrs.align })
      } else {
        tr.setBlockType(start, end, schema.nodes.paragraph, { style: name, align: fmt.align ?? node.attrs.align })
      }
      applyStyleMarks(tr, start + 1, end - 1, fmt)
    }
    if (targets.length) { dispatch(tr); focusNoJump() }
    setShowStyles(false)
  }

  const updateStyleEverywhere = (name: string, fmt: StyleFormat) => {
    const v = viewRef.current
    if (!v) return
    const { state, dispatch } = v
    const tr = state.tr
    const positions: number[] = []
    state.doc.descendants((node: any, pos: number) => {
      if ((node.type.name === 'paragraph' || node.type.name === 'heading') && node.attrs.style === name) positions.push(pos)
    })
    for (const pos of positions) {
      const node = tr.doc.nodeAt(pos)!
      const start = pos
      const end = pos + node.nodeSize
      const newAttrs: any = { ...node.attrs, align: fmt.align ?? node.attrs.align, style: name }
      tr.setNodeMarkup(pos, null, newAttrs)
      applyStyleMarks(tr, start + 1, end - 1, fmt)
    }
    if (positions.length) { dispatch(tr); focusNoJump() }
    setStyles((prev) => ({ ...prev, [name]: fmt }))
  }

  const createStyleFromSelection = async () => {
    const v = viewRef.current
    if (!v) return
    const name = await askText(t('doc.newStyleName') || '样式名称')
    if (!name) return
    const { state } = v
    const { $from } = state.selection
    const block = $from.parent
    const text = block.firstChild
    const marks = text ? text.marks : []
    const bold = marks.find((m: any) => m.type.name === 'bold')
    const italic = marks.find((m: any) => m.type.name === 'italic')
    const size = marks.find((m: any) => m.type.name === 'fontSize')
    const color = marks.find((m: any) => m.type.name === 'textColor')
    const font = marks.find((m: any) => m.type.name === 'fontFamily')
    const fmt: StyleFormat = {}
    if (bold) fmt.bold = true
    if (italic) fmt.italic = true
    if (size) fmt.fontSize = size.attrs.size
    if (color) fmt.color = color.attrs.color
    if (font) fmt.fontFamily = font.attrs.font
    if (block.attrs.align) fmt.align = block.attrs.align
    const lvl = outlineLevelFromName(name)
    if (lvl) fmt.outlineLevel = lvl
    setStyles((prev) => ({ ...prev, [name]: fmt }))
    applyStyle(name, fmt)
  }

  const jumpToHeading = (tid: string, label?: string) => {
    const v = viewRef.current
    if (!v) return
    const { state } = v
    const isHead = (n: any) => n.type.name === 'heading' || n.type.name === 'paragraph'
    let found = -1
    if (tid) {
      state.doc.descendants((node: any, pos: number) => {
        if (found < 0 && node.attrs.id === tid && isHead(node)) { found = pos; return false }
      })
    }
    // 兜底：导入的目录条目偶尔指向不存在的书签（Word 里删除过标题），
    // 用目录文字匹配标题，避免“点了没反应”。
    if (found < 0 && label) {
      const norm = (x: string) => x.replace(/[\s\u3000]+/g, '').replace(/^[0-9０-９.．、]+/, '')
      const want = norm(label)
      if (want) {
        state.doc.descendants((node: any, pos: number) => {
          if (found >= 0 || !isHead(node)) return
          const text = norm(node.textContent || '')
          if (text && (text === want || text.includes(want) || want.includes(text))) { found = pos; return false }
        })
      }
    }
    if (found < 0) return
    try {
      const sel = TextSelection.near(state.doc.resolve(Math.min(found + 1, state.doc.content.size)))
      v.dispatch(state.tr.setSelection(sel))
    } catch { /* 空节点/原子节点无法放置光标时只滚动 */ }
    focusNoJump()
    let dom: HTMLElement | null = null
    try { dom = v.nodeDOM(found) as HTMLElement | null } catch { dom = null }
    if (!dom && tid) dom = v.dom.querySelector(`[data-block-id="${tid.replace(/"/g, '\\"')}"]`) as HTMLElement | null
    dom?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // 判定目录相关段落：标题段（style='Table of Contents'）或条目段（style='TOC Entry'/含 tocLink）
  const isTocRelatedPara = (node: any): boolean => {
    if (node.type.name !== 'paragraph') return false
    if (node.attrs.style === 'Table of Contents' || node.attrs.style === 'TOC Entry') return true
    let hasLink = false
    node.content.forEach((c: any) => { if (c.type.name === 'tocLink') hasLink = true })
    return hasLink
  }

  // 收集全部标题（heading 或段落型标题），附顶层块序号（对应分页引擎 blockPages 下标）
  const collectHeadings = (doc: any) => {
    const heads: { level: number; text: string; id: string; blockIndex: number }[] = []
    let idx = -1
    doc.forEach((node: any) => {
      idx++
      const lvl = node.type.name === 'heading' ? Math.max(1, node.attrs.level || 1)
        : node.type.name === 'paragraph' ? (node.attrs.outlineLevel || outlineLevelFromName(node.attrs.style || '') || 0) : 0
      if (lvl > 0) heads.push({ level: lvl, text: node.textContent || `标题 ${lvl}`, id: node.attrs.id || '', blockIndex: idx })
    })
    return heads
  }

  // 依据分页引擎回报的每块页码，把页码回填到 tocLink.page（等价 MS Word“更新域”）。
  // 无变化时不派发事务，因此不会形成 dispatch→重算→dispatch 死循环。
  const updateTocPageNumbers = () => {
    const v = viewRef.current; if (!v) return
    const pages = blockPagesRef.current
    if (!pages || pages.length === 0) return
    const { state, dispatch } = v
    const idPage = new Map<string, string>()
    let idx = -1
    state.doc.forEach((node: any) => {
      idx++
      const lvl = node.type.name === 'heading' ? Math.max(1, node.attrs.level || 1)
        : node.type.name === 'paragraph' ? (node.attrs.outlineLevel || outlineLevelFromName(node.attrs.style || '') || 0) : 0
      if (lvl > 0 && node.attrs.id) idPage.set(node.attrs.id, String((pages[idx] != null ? pages[idx] : idx) + 1))
    })
    const tr = state.tr
    let changed = false
    state.doc.descendants((node: any, pos: number) => {
      if (node.type.name !== 'tocLink') return true
      const target = node.attrs.target
      if (!target) return false
      const pg = idPage.get(target)
      if (pg != null && pg !== String(node.attrs.page || '')) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, page: pg })
        changed = true
      }
      return false
    })
    // 目录页码只改 tocLink.page 显示文字，不影响版面：标记跳过重分页
    // （旧实现每次回填都触发一轮全量分页+校验，大文档打开后连续卡顿数秒）
    if (changed) dispatch(tr.setMeta('skipPagination', true))
  }

  const generateTOC = () => {
    const v = viewRef.current
    if (!v) return
    const { state, dispatch } = v
    // 标题判定：heading 节点，或带 outlineLevel 的段落，或样式名匹配 Heading 模式。
    // WYSIWYG 里用「标题样式」写的文字是 paragraph + style，不是 heading 节点。
    // 1) 为缺少 id 的标题（含段落型标题）分配稳定 id
    const tr0 = state.tr
    state.doc.descendants((node: any, pos: number) => {
      const lvl = node.type.name === 'heading' ? Math.max(1, node.attrs.level || 1)
        : node.type.name === 'paragraph' ? (node.attrs.outlineLevel || outlineLevelFromName(node.attrs.style || '') || 0) : 0
      if (lvl > 0 && !node.attrs.id) {
        tr0.setNodeMarkup(pos, null, { ...node.attrs, id: 'h-' + Math.random().toString(36).slice(2, 9) })
      }
    })
    if (tr0.docChanged) dispatch(tr0)
    // 2) 收集标题（提纲级别），生成多级编号
    const headings = collectHeadings(v.state.doc)
    if (headings.length === 0) { alert(t('doc.noHeadingsForToc')); return }
    const counters: number[] = []
    const numbered = headings.map((h) => {
      const lvl = Math.max(1, h.level)
      counters[lvl] = (counters[lvl] || 0) + 1
      for (let i = lvl + 1; i < counters.length; i++) counters[i] = 0
      const num = counters.slice(1, lvl + 1).filter((x) => x).join('.')
      return { ...h, num }
    })
    // 3) 组装目录节点：标题 + 条目（点线引导符/页码由 tocLink toDOM + CSS 渲染，对齐 MS Word 目录外观）
    const pageOf = (blockIndex: number) => {
      const pg = blockPagesRef.current[blockIndex]
      return pg != null ? String(pg + 1) : ''
    }
    const title = schema.nodes.paragraph.create(
      { style: 'Table of Contents' },
      schema.text(t('doc.tocTitle'), [schema.marks.bold.create(), schema.marks.fontSize.create({ size: '18px' })])
    )
    const nodes: any[] = [title]
    numbered.forEach((h) => {
      const indent = '\u3000'.repeat(Math.max(0, h.level - 1))
      const label = `${h.num}  ${h.text}`
      const link = schema.nodes.tocLink.create({ target: h.id, label: indent + label, page: pageOf(h.blockIndex), level: h.level })
      nodes.push(schema.nodes.paragraph.create({ style: 'TOC Entry' }, link))
    })
    // 4) 计算插入位置：
    //    a) 文档已有目录 → 原地替换（“更新目录”不搬家，对齐 MS Word 更新域行为）
    //    b) 无目录 → 插到光标处（光标在空段落则替换该段；否则插到当前顶层块之后）
    let replaceFrom = -1, replaceTo = -1
    const blocks: { node: any; from: number; to: number }[] = []
    v.state.doc.forEach((node: any, _offset: number, pos: number) => {
      blocks.push({ node, from: pos, to: pos + node.nodeSize })
    })
    for (const b of blocks) {
      if (isTocRelatedPara(b.node)) { replaceFrom = b.from; replaceTo = b.to; break }
    }
    const tr = v.state.tr
    if (replaceFrom >= 0) {
      // 扩展到连续目录段末尾（旧目录可能夹空行）
      for (const b of blocks) {
        if (b.from >= replaceTo && isTocRelatedPara(b.node)) replaceTo = b.to
      }
      tr.replaceWith(replaceFrom, replaceTo, nodes)
    } else {
      let insertAt = 0
      try {
        const { $from } = v.state.selection
        if ($from.depth >= 1) {
          const topFrom = $from.before(1), topTo = $from.after(1)
          const topNode = v.state.doc.nodeAt(topFrom)
          if (topNode && topNode.type.name === 'paragraph' && topNode.childCount === 0) {
            // 空段落：替换它
            tr.delete(topFrom, topTo)
            insertAt = topFrom
          } else {
            insertAt = topTo
          }
        }
      } catch { insertAt = 0 }
      let pos = insertAt
      nodes.forEach((n) => { tr.insert(pos, n); pos += n.nodeSize })
    }
    dispatch(tr)
    focusNoJump()
    // 5) 插入改变了分页 → 分页引擎回报新页码后自动回填（useEffect[blockPages] 也会触发）
    requestAnimationFrame(() => updateTocPageNumbers())
    setTimeout(() => updateTocPageNumbers(), 120)
    setTimeout(() => updateTocPageNumbers(), 400)
  }

  const insertManualToc = async () => {
    const v = viewRef.current
    if (!v) return
    const text = await askText(t('doc.prompt.tocEntry'))
    if (!text) return
    const lines = text.split('\n').filter((l) => l.trim())
    const tr = v.state.tr
    const title = schema.nodes.paragraph.create(
      { style: 'Table of Contents' },
      schema.text(t('doc.tocTitle'), [schema.marks.bold.create(), schema.marks.fontSize.create({ size: '18px' })])
    )
    const nodes: any[] = [title]
    lines.forEach((line) => {
      const level = line.startsWith('  ') ? 2 : 1
      const indent = ' '.repeat(level - 1)
      nodes.push(schema.nodes.paragraph.create({ style: 'TOC Entry' }, schema.text(indent + line.trim())))
    })
    let pos = v.state.selection.from
    nodes.forEach((n) => { tr.insert(pos, n); pos += n.nodeSize })
    v.dispatch(tr); focusNoJump()
  }

  const styleDesc = (fmt: StyleFormat) => {
    const parts: string[] = []
    if (fmt.fontSize) parts.push(fmt.fontSize)
    if (fmt.bold) parts.push(t('doc.bold'))
    if (fmt.italic) parts.push(t('doc.italic'))
    if (fmt.color) parts.push(fmt.color)
    if (fmt.align) parts.push(fmt.align)
    return parts.join(' · ')
  }

  // r44：判定 footer.text 是否为页码模板的装饰文本（v0.7.25 误收的「第 页」等）。
// 口径：模板去掉 {n}/{total} 占位符后的字面文本（去空白）== footer.text（去空白）。
const isFooterSameAsPageNumberTemplate = (text: string, fmt?: string) => {
  const f = fmt || '第 {n} 页'
  const literal = f.replace(/\{n\}|\{total\}|\{NUMPAGES\}/gi, '').replace(/\s+/g, '')
  return literal.length > 0 && text.replace(/\s+/g, '') === literal
}

// 将页码模板中的占位符替换为真实页码：{n}/{N}→当前页，{total}/{NUMPAGES}/{TOTAL}→总页数
  const fillPageNumber = (fmt: string | undefined, n: number, total: number) => {
    const f = fmt || '第 {n} 页'
    return f
      .replace(/\{n\}/gi, String(n))
      .replace(/\{total\}/gi, String(total))
      .replace(/\{NUMPAGES\}/gi, String(total))
  }

  // 主动向外 emit 当前文档（携带最新页码配置）。
  // 用于「仅修改页码设置、未编辑正文」时，确保 pageNumber 写回 doc 以免保存丢失。
  const emitDoc = (pn?: PageNumberConfig | null) => {
    const v = viewRef.current
    if (!v || !onChangeRef.current) return
    const cfg = pn === undefined ? pageNumberRef.current : pn
    if (pn !== undefined) pageNumberRef.current = pn
    const out = proseMirrorToUDM(v.state.doc, { pageNumber: cfg ?? undefined })
    // proseMirrorToUDM 只还原正文，样式与保护配置不在 PM 文档里，
    // 必须与 dispatchTransaction 一样显式透传，否则会被这次 emit 抹掉
    // （典型后果：设过密码保护后改一次页码/页面设置，保存出去的文件就没有保护了）。
    const overrides = stylesRef.current
    if (Object.keys(overrides).length) {
      ;(out as any).styles = Object.keys(overrides).map((name) => ({ name, type: 'paragraph', props: overrides[name] }))
    }
    const curProtect = (documentRef.current as any)?.protect
    if (curProtect) (out as any).protect = curProtect
    const curMeta = (documentRef.current as any)?.meta
    if (curMeta) (out as any).meta = curMeta
    // 透传页面设置（纸张/方向/页边距/分栏），否则改页码后保存会丢 sectPr
    ;(out as any).pageSetup = pageSetupRef.current
    lastEmittedRef.current = out // 标记为自身 emit，避免同步 effect 误触发重建
    onChangeRef.current(out)
  }

  // round71 性能：把“每次文档变化 → 序列化 UDM → App setState → 整棵树重渲染”
  // 合并到下一个宏任务。同一帧内的多个事务（IME 组合、粘贴+重分页、格式刷追加的
  // 事务）只序列化/重渲染一次；任何后续用户操作（含 Ctrl+S）都发生在该
  // 任务之后，拿到的一定是最新内容，不存在“保存少了几个字”的风险。
  const pendingEmitStateRef = useRef<any>(null)
  const emitTimerRef = useRef<number | null>(null)
  const emitFromState = (ns: any) => {
    if (!onChangeRef.current) return
    const udm = proseMirrorToUDM(ns.doc, { pageNumber: pageNumberRef.current ?? undefined })
    const overrides = stylesRef.current
    if (Object.keys(overrides).length) {
      ;(udm as any).styles = Object.keys(overrides).map((name) => ({ name, type: 'paragraph', props: overrides[name] }))
    }
    // 透传文档保护信息，避免编辑时丢失密码锁定配置
    const curProtect = (documentRef.current as any)?.protect
    if (curProtect) (udm as any).protect = curProtect
    // proseMirrorToUDM 会把 meta 重置为 { title: 'Untitled' }，透传原 meta
    const curMeta = (documentRef.current as any)?.meta
    if (curMeta) (udm as any).meta = curMeta
    // 透传页面设置（纸张/方向/页边距/分栏），Go 写器据此输出 sectPr
    ;(udm as any).pageSetup = pageSetupRef.current
    lastEmittedRef.current = udm
    onChangeRef.current(udm)
  }
  const scheduleEmit = (ns: any) => {
    pendingEmitStateRef.current = ns
    if (emitTimerRef.current != null) return
    emitTimerRef.current = window.setTimeout(() => {
      emitTimerRef.current = null
      const st = pendingEmitStateRef.current
      pendingEmitStateRef.current = null
      if (st) emitFromState(st)
    }, 0)
  }

  // round46：focus 不产生滚动跳页。选择表格（CellSelection）后点功能区/编辑命令，
  // focusNoJump() 会同步原生选区，浏览器把视口滚到原生选区起点（锚点格所在页）——
  // 跨页选区时视口直接跳到很远的其他页面（用户报告）。
  // 处理：记录滚动容器位置 → focus → 若视口被浏览器改动则还原。
  const focusNoJump = () => {
    const v = viewRef.current; if (!v) return
    const sc = leftScrollRef.current
    const before = sc ? sc.scrollTop : 0
    ;(v as any).focus()
    if (sc && Math.abs(sc.scrollTop - before) > 1) sc.scrollTop = before
  }

  // math / math_inline 共用 NodeView（KaTeX 渲染 + 单击选中 + 双击编辑）。
  // 行内模式判定：节点类型为 math_inline 或旧版块级公式的 inline attr。
  const createMathNodeView = (node: any, _view: any, getPos: any) => {
    const inlineMode = () => node.type.name === 'math_inline' || !!node.attrs.inline
    const dom = window.document.createElement(inlineMode() ? 'span' : 'div')
    dom.className = 'sam-math' + (inlineMode() ? ' sam-math-inline' : '')
    // 公式字号：atom 节点不受 fontSize mark 影响，NodeView 直接应用
    // font-size（KaTeX 内部尺寸按 em 级联，根节点缩放即整体缩放）。
    const applyFontSize = () => {
      const fs = node.attrs.fontSize
      if (fs) { dom.style.fontSize = parseFloat(fs) + 'px' }
      else { dom.style.fontSize = '' }
    }
    applyFontSize()
    // round90（用户报告：第 69–76、128 页等少数超宽公式越出纸张右边界）：
    // KaTeX 公式宽度可超过正文区（行内公式原 overflow:visible 直接溢出；
    // 块级公式在框内被裁切/横向滚动）。渲染后按可用宽度等比缩小公式字号
    // （KaTeX 内部尺寸全按 em 级联，改 .katex 根字号即整体缩放），
    // 让公式完整可见且不越过右边界。
    let fitRaf = 0
    let fitRo: ResizeObserver | null = null
    let baseKFs = 0
    let lastFitKey = ''
    let lastFitFs = ''
    const fitMath = () => {
      if (!dom.isConnected) return
      const k = dom.querySelector('.katex') as HTMLElement | null
      if (!k) return
      const parent = dom.parentElement as HTMLElement | null
      if (!parent) return
      const inline = inlineMode()
      const curFs = k.style.fontSize
      if (!(baseKFs > 0)) {
        if (curFs) k.style.fontSize = ''
        baseKFs = parseFloat(getComputedStyle(k).fontSize) || 0
      }
      if (!(baseKFs > 0)) return
      if (curFs) k.style.fontSize = ''
      const domCs = getComputedStyle(dom)
      const domRect = dom.getBoundingClientRect()
      let avail = 0
      let padB = 0
      if (inline) {
        const pcs = getComputedStyle(parent)
        const pr = parent.getBoundingClientRect()
        const limitRight = pr.left + parent.clientLeft + parent.clientWidth - (parseFloat(pcs.paddingRight) || 0)
        avail = limitRight - domRect.left - (parseFloat(domCs.marginRight) || 0)
      } else {
        padB = (parseFloat(domCs.paddingLeft) || 0) + (parseFloat(domCs.paddingRight) || 0) +
          (parseFloat(domCs.borderLeftWidth) || 0) + (parseFloat(domCs.borderRightWidth) || 0)
        avail = domRect.width - padB
      }
      if (!(avail > 0)) { if (curFs) k.style.fontSize = curFs; return }
      const key = `${inline ? 1 : 0}|${Math.round(avail * 10)}|${inline ? Math.round(domRect.left * 10) : 0}|${baseKFs}`
      if (key === lastFitKey) {
        if (curFs !== lastFitFs) k.style.fontSize = lastFitFs
        return
      }
      lastFitKey = key
      // 自然宽度用 max-content 实测：inline-block 的 scrollWidth 在内容溢出时
      // 会被 max-width 钳到容器宽（实测自然 685 却返回 594），不能作缩放依据。
      const savedMax = dom.style.maxWidth
      const savedW = dom.style.width
      let scale = 1
      // 迭代逼近：KaTeX 字形度量在小字号下并非严格线性（实测 0.88×字号只缩小
      // 约 0.94×宽度），按实测宽度逐轮修正，直到完整落在可用宽度内。
      for (let pass = 0; pass < 6; pass++) {
        k.style.fontSize = scale < 0.999 ? (baseKFs * scale) + 'px' : ''
        dom.style.maxWidth = 'none'
        dom.style.width = 'max-content'
        const natural = dom.getBoundingClientRect().width - padB
        dom.style.maxWidth = savedMax
        dom.style.width = savedW
        if (!(natural > avail + 0.5)) break
        const next = scale * ((avail - 0.5) / natural)
        if (next <= 0.25) { scale = 0.25; break }
        if (next > scale - 0.0005) break
        scale = next
      }
      const finalFs = scale < 0.999 ? (baseKFs * scale) + 'px' : ''
      k.style.fontSize = finalFs
      lastFitFs = finalFs
      if (curFs !== finalFs) {
        try {
          const inv = (window as any).__pgInvalidateLayout
          if (inv) inv(); else (window as any).__pgRecompute?.()
        } catch { /* ignore */ }
      }
      if (!fitRo && typeof ResizeObserver !== 'undefined') {
        fitRo = new ResizeObserver(() => { scheduleFit() })
        fitRo.observe(parent)
      }
    }
    const scheduleFit = (retry = 3) => {
      if (fitRaf) return
      fitRaf = window.requestAnimationFrame(() => {
        fitRaf = 0
        if (!dom.isConnected) { if (retry > 0) scheduleFit(retry - 1); return }
        fitMath()
      })
    }
    mathFitSetters.add(scheduleFit)
    // round23 性能修复：渲染签名缓存（见 update 注释）
    let lastSig = `${node.attrs.latex}|${inlineMode() ? 1 : 0}|${node.attrs.fontSize || ''}`
    const render = () => {
      lastSig = `${node.attrs.latex}|${inlineMode() ? 1 : 0}|${node.attrs.fontSize || ''}`
      const latex = node.attrs.latex || ''
      if ((window as any).katex && latex) {
        try {
          // round86：strict:'ignore' 关闭 KaTeX 对非标准 LaTeX 输入的警告刷屏（实测单文档 126 条 console.warn）
          ;(window as any).katex.render(latex, dom, { displayMode: !inlineMode(), throwOnError: false, strict: 'ignore' })
          dom.classList.remove('sam-math-error')
        } catch {
          dom.textContent = latex
          dom.classList.add('sam-math-error')
        }
      } else {
        // latex 为空但带 OMML 原文 = 空白公式（Word 公式里的空格 run）：
        // 渲染为空格占位，不误导为"空公式"；导出时 OMML 直写不丢失
        dom.textContent = latex ? `⟨formula:${latex}⟩` : (node.attrs.omml ? '\u00A0' : '公式')
      }
      dom.setAttribute('data-latex', latex)
      dom.setAttribute('data-font-size', node.attrs.fontSize || '')
      dom.setAttribute('data-omml', node.attrs.omml || '')
      dom.title = '双击编辑公式'
      dom.style.cursor = 'pointer'
      applyFontSize()
      baseKFs = 0
      lastFitKey = ''
      scheduleFit()
      try { (window as any).document?.fonts?.ready?.then(() => { lastFitKey = ''; scheduleFit() }) } catch { /* ignore */ }
    }
    render()
    dom.addEventListener('mousedown', (ev: Event) => {
      // round24：单击即选中公式（NodeSelection）。实测 PM 对无内容 atom 的
      // 点击会把 pos 解析到相邻段落（公式块有 padding/居中，无文本落点），
      // 不会自动建 NodeSelection —— 显式 dispatch，保证功能区字号/字体
      // 能作用于选中公式（对齐 Word 行为：点击公式即选中）。
      const e = ev as MouseEvent
      if (e.button !== 0) return
      const pos = typeof getPos === 'function' ? getPos() : null
      if (pos == null || !_view) return
      e.preventDefault()
      try {
        _view.dispatch(_view.state.tr.setSelection(NodeSelection.create(_view.state.doc, pos)))
        _view.focus()
      } catch { /* 节点已被并发事务删除等情形下忽略 */ }
    })
    dom.addEventListener('dblclick', (e) => {
      e.preventDefault()
      // 打开富公式编辑模态框，预填当前公式并定位到该节点，确认后替换原节点。
      // 注意：getPos 返回该 math 节点的绝对位置，比按 latex 全文搜索定位更可靠
      // （同文档存在多个相同 latex 的公式时旧逻辑会误改第一个）。
      const pos = typeof getPos === 'function' ? getPos() : null
      setMathEdit({
        latex: node.attrs.latex || '',
        inline: inlineMode(),
        pos: typeof pos === 'number' ? pos : null,
        fontSize: node.attrs.fontSize || '',
        omml: node.attrs.omml || '',
      })
      setShowMathModal(true)
    })
    return {
      dom,
      // round24 字号修复：不再 stopEvent 全部事件 —— 旧版吞掉全部鼠标事件，
      // 点击公式无法产生 NodeSelection，功能区"字号"永远写不进公式 attr。
      // 仅拦 mousedown：选区由上面 dom 的 mousedown 监听显式建（PM 对无内容
      // atom 的点击会把 pos 解析到相邻段落，且其默认处理会覆盖我们的
      // NodeSelection —— 必须 stopEvent 阻断）；dblclick/键盘等仍交给 PM。
      stopEvent: (e: Event) => e?.type === 'mousedown',
      ignoreMutation: () => true,
      selectNode() { dom.classList.add('sam-math-selected') },
      deselectNode() { dom.classList.remove('sam-math-selected') },
      // setFontSize 改 attrs.fontSize 时重渲染并应用新字号
      update(newNode: any) {
        if (newNode.type.name !== 'math' && newNode.type.name !== 'math_inline') return false
        node = newNode
        // ★ round23 性能修复（用户报告：25 公式文档打字 800ms/键）：
        // PM 在【每次文档事务】后对所有 math NodeView 调 update()（节点类型
        // 未变即视为可复用）。旧版无条件 katex.render —— 打 5 个字符实测
        // 触发 168 次 KaTeX 重渲染（每键全量 25 公式 × ~1.3），每次几毫秒到
        // 几十毫秒，直接把打字延迟推到 800ms、滚动打到 3 FPS。
        // 修复：latex/inline/fontSize 签名未变则跳过渲染（公式内容没变，
        // KaTeX DOM 完全无需重建）。
        const sig = `${newNode.attrs.latex}|${inlineMode() ? 1 : 0}|${newNode.attrs.fontSize || ''}`
        if (sig === lastSig) return true
        lastSig = sig
        render()
        return true
      },
      destroy() {
        mathFitSetters.delete(scheduleFit)
        if (fitRaf) cancelAnimationFrame(fitRaf)
        fitRaf = 0
        fitRo?.disconnect()
        fitRo = null
      },
    }
  }

  const exec = async (cmd: string) => {
    const v = viewRef.current; if (!v) return; const sel = v.state.selection
    const selNode = sel instanceof NodeSelection ? sel.node : null
    switch (cmd) {
      case 'bold': toggleMarkRanges(v.state, v.dispatch, schema.marks.bold); break
      case 'italic': toggleMarkRanges(v.state, v.dispatch, schema.marks.italic); break
      case 'underline': toggleMarkRanges(v.state, v.dispatch, schema.marks.underline); break
      case 'strikethrough': toggleMarkRanges(v.state, v.dispatch, schema.marks.strikethrough); break
      case 'superscript': toggleMarkRanges(v.state, v.dispatch, schema.marks.superscript); break
      case 'subscript': toggleMarkRanges(v.state, v.dispatch, schema.marks.subscript); break
      case 'code': toggleMarkRanges(v.state, v.dispatch, schema.marks.code); break
      case 'h1': setBlockType(schema.nodes.heading, { level: 1 })(v.state, v.dispatch); break
      case 'h2': setBlockType(schema.nodes.heading, { level: 2 })(v.state, v.dispatch); break
      case 'h3': setBlockType(schema.nodes.heading, { level: 3 })(v.state, v.dispatch); break
      case 'paragraph': setBlockType(schema.nodes.paragraph)(v.state, v.dispatch); break
      // round48：列表按钮 toggle 语义（对齐 MS Word / 主流编辑器）——
      // 光标/选区已在对应列表中时，再次点击取消列表（提升为普通段落）；
      // 多块选区逐块各自成 list_item（Word 式逐段编号），见 wrapInListWord。
      case 'bulletList': {
        const v = viewRef.current; if (!v) break
        if (selectionInList(v.state, 'bullet_list')) { liftListItems(v, ['bullet_list']); break }
        wrapInListWord(v, 'bullet_list'); break
      }
      case 'orderedList': {
        const v = viewRef.current; if (!v) break
        if (selectionInList(v.state, 'ordered_list')) { liftListItems(v, ['ordered_list']); break }
        wrapInListWord(v, 'ordered_list'); break
      }
      case 'quote': wrapIn(schema.nodes.blockquote)(v.state, v.dispatch); break
      // 段落对齐（供悬浮工具栏/右键菜单复用；主 ribbon 直接调 setParaAttr）
      case 'alignLeft': setParaAttr('align', 'left'); break
      case 'alignCenter': setParaAttr('align', 'center'); break
      case 'alignRight': setParaAttr('align', 'right'); break
      case 'alignJustify': setParaAttr('align', 'justify'); break
      case 'codeBlock': setBlockType(schema.nodes.code_block)(v.state, v.dispatch); break
      case 'undo': undo(v.state, v.dispatch); break
      case 'redo': redo(v.state, v.dispatch); break
      // 注意顺序：先复制再回焦 —— 旧实现先 focusNoJump()（会重建/折叠 DOM 选区），
      // 再读 DOM 选区去序列化，导致右键「复制」拿到空内容（用户报告复制失效）。
      case 'copy': { serializeSelectionToClipboard(v, false); setShowContextMenu(false); focusNoJump(); break }
      case 'cut': { serializeSelectionToClipboard(v, true); setShowContextMenu(false); focusNoJump(); break }
      case 'paste': {
        // round63 修复（用户报告：Word 右键粘贴没用）：
        // 1) 旧 fallback 调用的 runtime.ClipboardGetText 在 Go 后端不存在 →
        //    异常被静默吞掉，粘贴毫无反应（已在 clipboard_windows.go 补齐方法）。
        // 2) web/浏览器模式下 window.runtime 是 wails 桥，GetClipboardHtml 不存在 →
        //    增加浏览器 navigator.clipboard 兜底（readText；富文本 read 权限受限不取）。
        // 3) 全部失败时兜底触发原生 paste 事件（WebView2 里可靠）。
        focusNoJump()
        ;(async () => {
          const rt: any = (window as any).runtime
          try {
            let html = ''
            try { html = await rt.GetClipboardHtml() } catch { html = '' }
            if (html && html.trim()) {
              const nativeDoc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html')
              const slice = PMDOMParser.fromSchema(schema).parseSlice(nativeDoc.body)
              v.dispatch(v.state.tr.replaceSelection(slice).scrollIntoView())
              return
            }
          } catch { /* fallthrough */ }
          let text = ''
          try { text = await rt.ClipboardGetText() } catch { text = '' }
          if (!text && (navigator as any).clipboard?.readText) {
            try { text = await (navigator as any).clipboard.readText() } catch { text = '' }
          }
          if (text) {
            v.dispatch(v.state.tr.insertText(text).scrollIntoView())
            return
          }
          // 最终兜底：派发原生 paste（浏览器/WebView 自身处理剪贴板）
          try {
            const target = v.dom as HTMLElement
            target.focus()
            ;(document as any).execCommand('paste')
          } catch { /* ignore */ }
        })()
        setShowContextMenu(false); break
      }
      case 'formatPainter': {
        // 单击格式刷：未激活则开启（非锁定），已激活则关闭（toggle）
        if (formatPainterRef.current) setPainter(null)
        else setPainter({ marks: getActiveMarks(), lock: false })
        break
      }
      case 'clearFormat': {
        const { state, dispatch } = v
        const tr = state.tr
        // 修复：schema 中的颜色 mark 名是 textColor（此前写成 fontColor，颜色永远清不掉）
        // round46：表格多选（CellSelection）展开为逐格范围，全部格子清除
        const markNames = ['bold', 'italic', 'underline', 'strikethrough', 'subscript', 'superscript', 'code', 'fontSize', 'fontFamily', 'textColor', 'highlight', 'charSpacing', 'link', 'wordArt']
        for (const r of selectionMarkRanges(state)) {
          markNames.forEach((n) => { const m = (state.schema.marks as any)[n]; if (m) tr.removeMark(r.from, r.to, m) })
        }
        dispatch(tr); focusNoJump(); break
      }
      case 'pageBreak': v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.page_break.create({ restart: false, startNumber: 1 }))); break
      case 'pageBreakRestart': v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.page_break.create({ restart: true, startNumber: 1 }))); break
      case 'horizontalRule': v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.horizontal_rule.create())); break
      case 'textBox': { const cell = schema.nodes.paragraph.create(null, schema.text(t('doc.textBoxDefault'))); v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.text_box.create(null, cell))); break }
      case 'shape:rect':
      case 'shape:roundRect':
      case 'shape:ellipse':
      case 'shape:triangle':
      case 'shape:diamond':
      case 'shape:rightArrow':
      case 'shape:star5':
      case 'shape:heart': {
        const shapeType = cmd.split(':')[1]
        const cell = schema.nodes.paragraph.create(null, schema.text(t('doc.textBoxDefault')))
        v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.text_box.create({ shape: shapeType }, cell)))
        break
      }
      case 'imgFloatLeft': { if (selNode && selNode.type.name === 'image') v.dispatch(v.state.tr.setNodeMarkup(sel.from, undefined, { ...selNode.attrs, float: 'left', wrapMode: 'left' })); break }
      case 'imgFloatRight': { if (selNode && selNode.type.name === 'image') v.dispatch(v.state.tr.setNodeMarkup(sel.from, undefined, { ...selNode.attrs, float: 'right', wrapMode: 'right' })); break }
      case 'imgFloatCenter': { if (selNode && selNode.type.name === 'image') v.dispatch(v.state.tr.setNodeMarkup(sel.from, undefined, { ...selNode.attrs, float: 'center', wrapMode: 'inline' })); break }
      case 'imgFloatNone': { if (selNode && selNode.type.name === 'image') v.dispatch(v.state.tr.setNodeMarkup(sel.from, undefined, { ...selNode.attrs, float: '', wrapMode: 'inline' })); break }
      case 'imgToggleWrap': { if (selNode && selNode.type.name === 'image') v.dispatch(v.state.tr.setNodeMarkup(sel.from, undefined, { ...selNode.attrs, wrap: !selNode.attrs.wrap })); break }
      // 对齐 MS Word 六种环绕方式：inline/left/right/topBottom/behind/front
      // 用法 exec('imgWrapMode:behind') 等
      case 'imgWrapMode': { if (selNode && selNode.type.name === 'image') {
        const mode = cmd.split(':')[1] || 'inline'
        const floatMap: Record<string, string> = { inline: '', left: 'left', right: 'right', topBottom: 'center', behind: '', front: '' }
        v.dispatch(v.state.tr.setNodeMarkup(sel.from, undefined, { ...selNode.attrs, float: floatMap[mode] ?? '', wrap: mode !== 'behind' && mode !== 'front', wrapMode: mode }))
      } break }
      case 'shapeFloatLeft': { if (selNode && selNode.type.name === 'text_box') v.dispatch(v.state.tr.setNodeMarkup(sel.from, undefined, { ...selNode.attrs, float: 'left' })); break }
      case 'shapeFloatRight': { if (selNode && selNode.type.name === 'text_box') v.dispatch(v.state.tr.setNodeMarkup(sel.from, undefined, { ...selNode.attrs, float: 'right' })); break }
      case 'tableAlignLeft': { alignTable(v, 'left'); break }
      case 'tableAlignCenter': { alignTable(v, 'center'); break }
      case 'tableAlignRight': { alignTable(v, 'right'); break }
      case 'footnote': {
        const text = await askText(t('doc.prompt.footnote') || '输入脚注内容'); if (!text) break
        const { state, dispatch } = v
        let footnoteCount = 0
        state.doc.descendants(node => { if (node.type.name === 'footnote') footnoteCount++ })
        const num = footnoteCount + 1
        const tr = state.tr
        // 1) 在光标处插入脚注引用
        tr.replaceSelectionWith(schema.nodes.footnote.create({ content: text, num }))
        // 2) 追加到已有脚注区或新建脚注区（同一事务，避免反复 reconcile 卡死）
        const doc = tr.doc
        let target = -1
        doc.descendants((node: any, pos: number) => { if (node.type.name === 'footnote_section') target = pos })
        if (target >= 0) {
          const section = doc.nodeAt(target)!
          tr.insert(target + section.nodeSize - 1, schema.nodes.footnote_item.create({ num }, schema.text(text)))
        } else {
          const item = schema.nodes.footnote_item.create({ num }, schema.text(text))
          const section = schema.nodes.footnote_section.create(null, item)
          tr.insert(doc.content.size, section)
        }
        dispatch(tr)
        focusNoJump()
        break
      }
      case 'bookmark': { const name = await askText(t('doc.prompt.bookmark')); if (name) v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.bookmark.create({ name }))); break }
      case 'comment': {
        const text = await askText(t('doc.prompt.comment'))
        if (text && !sel.empty) {
          const id = Date.now().toString()
          const node = schema.nodes.comment_mark.create({ id, author: 'User', text })
          v.dispatch(v.state.tr.insert(sel.to, node))
          focusNoJump()
          // 新建批注后自动打开对应批注卡片编辑框（对齐 MS Word 审阅窗格）
          try { setComments(extractComments(v.state.doc)) } catch (e) { /* ignore */ }
          setActiveComment(id)
          setEditingComment(id)
        }
        break
      }
      case 'insertTable': { /* round52（问题1）：改为 MS Word 式动态行列网格选择器（showTableGridPopup 状态 + TableInsertGridPopup 组件），不再弹 prompt */ setShowTableGridPopup(v => !v) } break
      case 'dropCap': setParaAttr('dropCap', !activeAttrs.dropCap); break
      case 'toggleRTL': setParaAttr('rtl', !activeAttrs.rtl); break
    }
    focusNoJump(); setShowMiniColorPopup(false); setShowContextMenu(false)
  }

  // === 修订：收集所有 insert_track / delete_track 变更区间 ===
  const findChanges = (doc: any) => {
    const changes: { from: number; to: number; type: 'insert' | 'delete' }[] = []
    let cur: { from: number; to: number; type: 'insert' | 'delete' } | null = null
    doc.descendants((node: any, pos: number) => {
      if (!node.isText) return
      const ins = node.marks.find((m: any) => m.type.name === 'insert_track')
      const del = node.marks.find((m: any) => m.type.name === 'delete_track')
      const type = ins ? 'insert' : del ? 'delete' : null
      if (!type) { cur = null; return }
      const from = pos, to = pos + node.nodeSize
      if (cur && cur.type === type && cur.to === from) { cur.to = to }
      else { if (cur) changes.push(cur); cur = { from, to, type } }
    })
    if (cur) changes.push(cur)
    return changes
  }

  // 接受单条变更：插入→保留（去标记）；删除→真正删除文字
  const acceptChange = (change: { from: number; to: number; type: string }) => {
    const v = viewRef.current; if (!v) return
    const tr = v.state.tr
    if (change.type === 'insert') tr.removeMark(change.from, change.to, v.state.schema.marks.insert_track)
    else { tr.delete(change.from, change.to) }
    v.dispatch(tr); focusNoJump()
  }
  // 拒绝单条变更：插入→删除文字；删除→保留原字（去标记）
  const rejectChange = (change: { from: number; to: number; type: string }) => {
    const v = viewRef.current; if (!v) return
    const tr = v.state.tr
    if (change.type === 'insert') tr.delete(change.from, change.to)
    else tr.removeMark(change.from, change.to, v.state.schema.marks.delete_track)
    v.dispatch(tr); focusNoJump()
  }

  const acceptAll = () => {
    const v = viewRef.current; if (!v) return
    let tr = v.state.tr
    const changes = findChanges(v.state.doc)
    // 从后往前处理，避免位置偏移：删除类先删，插入类去标记
    changes.filter(c => c.type === 'delete').reverse().forEach(c => { tr = tr.delete(c.from, c.to) })
    changes.filter(c => c.type === 'insert').forEach(c => { tr = tr.removeMark(c.from, c.to, v.state.schema.marks.insert_track) })
    v.dispatch(tr); focusNoJump()
  }
  const rejectAll = () => {
    const v = viewRef.current; if (!v) return
    let tr = v.state.tr
    const changes = findChanges(v.state.doc)
    changes.filter(c => c.type === 'insert').reverse().forEach(c => { tr = tr.delete(c.from, c.to) })
    changes.filter(c => c.type === 'delete').forEach(c => { tr = tr.removeMark(c.from, c.to, v.state.schema.marks.delete_track) })
    v.dispatch(tr); focusNoJump()
  }

  // 跳转到上/下一条变更
  const gotoChange = (dir: 1 | -1) => {
    const v = viewRef.current; if (!v) return
    const changes = findChanges(v.state.doc)
    if (!changes.length) return
    const pos = v.state.selection.from
    let target: { from: number; to: number; type: string } | undefined
    if (dir === 1) target = changes.find(c => c.to > pos)
    else { for (let i = changes.length - 1; i >= 0; i--) { if (changes[i].from < pos) { target = changes[i]; break } } }
    if (!target) target = dir === 1 ? changes[0] : changes[changes.length - 1]
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, target.from, target.to)))
    focusNoJump()
  }
  // 对当前光标处的变更进行接受/拒绝
  const acceptCurrent = () => {
    const v = viewRef.current; if (!v) return
    const pos = v.state.selection.from
    const c = findChanges(v.state.doc).find(ch => ch.from <= pos && ch.to >= pos)
    if (c) acceptChange(c)
  }
  const rejectCurrent = () => {
    const v = viewRef.current; if (!v) return
    const pos = v.state.selection.from
    const c = findChanges(v.state.doc).find(ch => ch.from <= pos && ch.to >= pos)
    if (c) rejectChange(c)
  }

  const setParaAttr = (attr: string, value: any, focusAfter = true) => {
    const v = viewRef.current; if (!v) return
    const sel: any = v.state.selection
    // round64（用户报告：全选表格无法整体设置居中/左右对齐）：
    // CellSelection（整表/行/列选中）的 $from/$to 是锚点/头单元格位置，
    // 旧 nodesBetween($from.pos,$to.pos) 只覆盖锚点格到头格的文档区间 ——
    // 斜向/整表选择时中间之外的格子段落不在区间内，只有部分格子生效。
    // 对齐方式是【段落属性】：把 CellSelection 展开为全部覆盖格的
    // cell 内容区间（复用 selectionMarkRanges 思路，但 setNodeMarkup 需要
    // 段落节点的精确 pos —— 直接 nodesBetween 全表区间即可：CellSelection
    // 的 from..to 已覆盖锚点格到头格，配合 rect 遍历更稳）。
    let from: number, to: number
    if (sel && sel.$anchorCell && sel.$headCell) {
      from = Math.min(sel.from, sel.to)
      to = Math.max(sel.from, sel.to)
      // 找到表格节点边界（anchor cell 所在表格）：整表处理
      const $a = sel.$anchorCell
      for (let d = $a.depth; d > 0; d--) {
        if ($a.node(d).type.name === 'table') { from = $a.before(d); to = $a.before(d) + $a.node(d).nodeSize; break }
      }
    } else {
      from = sel.$from.pos; to = sel.$to.pos
    }
    const tr = v.state.tr
    let changed = false
    v.state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.name === 'paragraph' || node.type.name === 'heading') {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, [attr]: value })
        changed = true
      }
    })
    if (changed) { v.dispatch(tr); if (focusAfter) focusNoJump() }
  }
  // 段落边框辅助：border 为空格分隔的方向集合（'all' 为四边别名）
  const borderHas = (b: string, side: string) => {
    const s = (b || '').split(/\s+/).filter(Boolean)
    return s.includes('all') || s.includes(side)
  }
  const toggleBorderSide = (side: string) => {
    const cur = activeAttrs.border || ''
    const sides = cur === 'all' ? ['top', 'right', 'bottom', 'left'] : cur.split(/\s+/).filter(Boolean)
    const idx = sides.indexOf(side)
    if (idx >= 0) sides.splice(idx, 1); else sides.push(side)
    setParaAttr('border', sides.length ? sides.join(' ') : '')
  }
  const toggleBorderAll = () => setParaAttr('border', borderHas(activeAttrs.border, 'all') ? '' : 'all')
  // 缩进增减（按字符单位 em，贴近 Word 的“增加/减少缩进量”）
  // 段前/段后间距快捷调节（pt）
  const changeSpace = (which: 'before' | 'after', delta: number) => {
    const v = viewRef.current; if (!v) return
    const { $from, $to } = v.state.selection
    const key = which === 'before' ? 'spaceBefore' : 'spaceAfter'
    const tr = v.state.tr
    let changed = false
    v.state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (node.type.name === 'paragraph' || node.type.name === 'heading') {
        const cur = Number(node.attrs[key]) || 0
        const next = Math.max(0, Math.min(120, cur + delta))
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, [key]: next })
        changed = true
      }
    })
    if (changed) { v.dispatch(tr); focusNoJump() }
  }
  // 打开"段落"对话框：读取当前段落/标题的格式属性作为初值
  const openParaDialog = () => {
    const v = viewRef.current; if (!v) return
    const { $from } = v.state.selection
    const a = $from.parent.attrs
    setParaDraft({
      indentLeft: Number(a.indentLeft) || 0,
      indentRight: Number(a.indentRight) || 0,
      special: a.firstLine ? 'firstLine' : (a.hanging ? 'hanging' : 'none'),
      specialBy: Number(a.firstLine) || Number(a.hanging) || 0,
      spaceBefore: Number(a.spaceBefore) || 0,
      spaceAfter: Number(a.spaceAfter) || 0,
      lineKind: a.lineSpacingKind || (a.lineHeight ? '' : 'single'),
      lineValue: a.lineSpacingValue || (a.lineHeight ? parseFloat(a.lineHeight) || 1 : 1),
      keepLines: !!a.keepLines, keepWithNext: !!a.keepWithNext, pageBreakBefore: !!a.pageBreakBefore,
      outlineLevel: Number(a.outlineLevel) || 0,
    })
    setShowParaDialog(true)
  }
  // 将对话框中的段落格式应用到选区覆盖的所有段落/标题
  const applyParagraphFormat = (d: any) => {
    const v = viewRef.current; if (!v) return
    const { $from, $to } = v.state.selection
    const tr = v.state.tr
    let changed = false
    v.state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (node.type.name === 'paragraph' || node.type.name === 'heading') {
        const attrs = {
          ...node.attrs,
          indentLeft: Number(d.indentLeft) || 0,
          indentRight: Number(d.indentRight) || 0,
          firstLine: d.special === 'firstLine' ? (Number(d.specialBy) || 0) : 0,
          hanging: d.special === 'hanging' ? (Number(d.specialBy) || 0) : 0,
          spaceBefore: Number(d.spaceBefore) || 0,
          spaceAfter: Number(d.spaceAfter) || 0,
          lineSpacingKind: d.lineKind || '',
          lineSpacingValue: (d.lineKind === 'multiple' || d.lineKind === 'exact' || d.lineKind === 'atLeast') ? (Number(d.lineValue) || 1) : 0,
          keepLines: !!d.keepLines, keepWithNext: !!d.keepWithNext, pageBreakBefore: !!d.pageBreakBefore,
          outlineLevel: Number(d.outlineLevel) || 0,
        }
        tr.setNodeMarkup(pos, undefined, attrs)
        changed = true
      }
    })
    if (changed) { v.dispatch(tr); focusNoJump() }
  }
  // Align the entire table that contains the cursor
  const alignTable = (v: EditorView, align: 'left' | 'center' | 'right') => {
    const { $from } = v.state.selection
    let tablePos = -1, tableNode: any = null
    for (let d = $from.depth; d > 0; d--) {
      const node = $from.node(d)
      if (node.type.name === 'table') { tablePos = $from.before(d); tableNode = node; break }
    }
    if (tableNode) {
      // Wrap table in a paragraph with align, or set margin auto for center
      const tr = v.state.tr
      // Set table alignment via attribute on the table node
      v.dispatch(tr.setNodeMarkup(tablePos, undefined, { ...tableNode.attrs, align }))
      focusNoJump()
    }
  }
  const setFont = (font: string) => {
    const v = viewRef.current; if (!v) return
    const { state, dispatch } = v
    const { from, to, empty } = state.selection
    const m = schema.marks.fontFamily
    if (!font) {
      // 清除字体（round46：表格多选逐格清除）
      if (empty) {
        const stored = state.storedMarks ? state.storedMarks.slice() : state.selection.$from.marks()
        dispatch(state.tr.setStoredMarks(stored.filter(mk => mk.type !== m)))
      } else {
        const tr = state.tr
        for (const r of selectionMarkRanges(state)) tr.removeMark(r.from, r.to, m)
        dispatch(tr)
      }
      focusNoJump(); return
    }
    // 关键：始终设置为目标字体（先移除旧 fontFamily 再添加新），不能用 toggleMark——
    // 否则选区已有任意字体时 toggleMark 会误判为"已存在"而移除，导致第一次点击跳回默认、需点两次。
    const mark = m.create({ font })
    if (empty) {
      // 对齐 Word：未选文字时字体作用于光标所在的词。旧实现只写 storedMarks，
      // 而 storedMarks 会在下一次选区变化（点回正文）时被清掉 —— 用户看到
      // “设置了字体没生效”。词外（行首/空白处）才退回 storedMarks。
      const word = wordRangeAtCaret(state)
      if (word) {
        dispatch(state.tr.removeMark(word.from, word.to, m).addMark(word.from, word.to, mark))
      } else {
        const stored = state.storedMarks ? state.storedMarks.slice() : state.selection.$from.marks()
        dispatch(state.tr.setStoredMarks([...stored.filter(mk => mk.type !== m), mark]))
      }
    } else {
      // round46：表格多选逐格应用字体
      const tr = state.tr
      for (const r of selectionMarkRanges(state)) tr.removeMark(r.from, r.to, m).addMark(r.from, r.to, mark)
      dispatch(tr)
    }
    focusNoJump()
  }
  const setFontSize = (size: string) => {
    const v = viewRef.current; if (!v) return
    const { state, dispatch } = v
    const { from, to, empty } = state.selection
    // 公式是 atom 节点：选区覆盖公式时写字号 attr（NodeView update 应用），
    // 而非 fontSize mark（mark 只作用于文本，对公式无效 —— 用户报告
    // "公式无法设置字体大小"的根因）。
    if (!empty) {
      const tr2 = state.tr
      let touchedMath = 0
      state.doc.nodesBetween(from, to, (n: any, pos: number) => {
        if (n.type.name === 'math' || n.type.name === 'math_inline') {
          const px = parseFloat(size)
          tr2.setNodeMarkup(pos, undefined, { ...n.attrs, fontSize: isNaN(px) ? '' : String(px) })
          touchedMath++
        }
        return true
      })
      if (touchedMath > 0) {
        dispatch(tr2)
        focusNoJump()
        return
      }
    }
    const mark = schema.marks.fontSize.create({ size })
    if (empty) {
      // 对齐 Word：未选文字时字号作用于光标所在的词。旧实现只写 storedMarks，
      // 而 storedMarks 会在下一次选区变化（点回正文）时被清掉 —— 用户看到
      // “字号设置了没生效”。词外（行首/空白处）才退回 storedMarks，供后续输入使用。
      const word = wordRangeAtCaret(state)
      if (word) {
        dispatch(state.tr.removeMark(word.from, word.to, schema.marks.fontSize).addMark(word.from, word.to, mark))
        return
      }
      // 无词可套：存入 storedMarks，待下次输入生效（不在每次按键时抢占焦点）
      const stored = state.storedMarks ? state.storedMarks.slice() : state.selection.$from.marks()
      const filtered = stored.filter(m => m.type !== schema.marks.fontSize)
      dispatch(state.tr.setStoredMarks([...filtered, mark]))
    } else {
      // 有选区：移除旧 fontSize 后再添加，避免使用 toggleMark 误删/不生效。
      // round46：表格多选（CellSelection）展开为逐格范围，全部格子生效。
      const tr = state.tr
      for (const r of selectionMarkRanges(state)) {
        tr.removeMark(r.from, r.to, schema.marks.fontSize).addMark(r.from, r.to, mark)
      }
      dispatch(tr)
    }
    // 注意：输入过程中不调用 focusNoJump()，否则焦点会被抢回编辑器，
    // 导致后续输入的数字被当作正文内容写入（艺术字内容变成输入数值的现象）。
  }
  // 字号加减：直接读取编辑器当前选区/光标处的真实有效字号作为基准（不依赖可能滞后的 activeFontSize 状态）
  const bumpFontSize = (delta: number) => {
    const v = viewRef.current; if (!v) return
    const { state } = v
    const { empty, from, $from } = state.selection
    let cur = NaN
    const readSize = (s: string) => {
      const num = parseFloat(s)
      if (isNaN(num)) return NaN
      // 兼容旧文档可能残留的 pt 单位：pt 需换算成 px 再作基准
      return s.includes('pt') ? num * 96 / 72 : num
    }
    // 公式节点：以选区/光标处的公式 fontSize attr 为基准（mark 不覆盖 atom 节点）
    let mathNode: any = null, mathPos = -1
    state.doc.nodesBetween(Math.max(0, from - 1), Math.min(state.doc.content.size, (state.selection as any).to + 1), (n: any, pos: number) => {
      if (!mathNode && (n.type.name === 'math' || n.type.name === 'math_inline')) { mathNode = n; mathPos = pos }
      return !mathNode
    })
    if (mathNode && mathNode.attrs.fontSize) cur = readSize(mathNode.attrs.fontSize)
    if (empty) {
      const ms = state.storedMarks ? state.storedMarks : $from.marks()
      const fm = ms.find(m => m.type.name === 'fontSize')
      if (fm) cur = readSize(fm.attrs.size)
    } else {
      const fm = state.doc.nodeAt(from)?.marks.find(m => m.type.name === 'fontSize')
      if (fm) cur = readSize(fm.attrs.size)
    }
    const base = isNaN(cur) ? (mathNode ? 16 : 15) : cur
    const next = Math.max(1, Math.round(base + delta))
    // 公式：直接写 attr（不经 mark）
    if (mathNode) {
      v.dispatch(state.tr.setNodeMarkup(mathPos, undefined, { ...mathNode.attrs, fontSize: String(next) }))
      focusNoJump()
      return
    }
    setFontSize(`${next}px`)
    focusNoJump()
  }
  // 字符间距（字间距）：与字号一样是字符级标记，作用于选区/后续输入
  const setCharSpacing = (val: string) => {
    const v = viewRef.current; if (!v) return
    const { state, dispatch } = v
    const { from, to, empty } = state.selection
    const trimmed = (val || '').trim()
    if (!trimmed) { // 清空字间距
      if (!empty) dispatch(state.tr.removeMark(from, to, schema.marks.charSpacing))
      return
    }
    // 仅数字视为 px，否则按原 CSS 值（如 0.5pt / 2px）处理
    const value = /^-?\d+(\.\d+)?$/.test(trimmed) ? `${trimmed}px` : trimmed
    const mark = schema.marks.charSpacing.create({ value })
    if (empty) {
      const stored = state.storedMarks ? state.storedMarks.slice() : state.selection.$from.marks()
      const filtered = stored.filter(m => m.type !== schema.marks.charSpacing)
      dispatch(state.tr.setStoredMarks([...filtered, mark]))
    } else {
      // round46：表格多选逐格应用字间距
      const tr = state.tr
      for (const r of selectionMarkRanges(state)) {
        tr.removeMark(r.from, r.to, schema.marks.charSpacing).addMark(r.from, r.to, mark)
      }
      dispatch(tr)
    }
  }
  const setTextColor = (color: string) => { const v = viewRef.current; if (!v) return; toggleMarkRanges(v.state, v.dispatch, schema.marks.textColor, { color }); focusNoJump() }
  // 「自动」= 移除字体颜色标记（对齐 MS Word 字体颜色面板的自动项）
  const clearTextColor = () => {
    const v = viewRef.current; if (!v) return
    const tr = v.state.tr
    for (const r of selectionMarkRanges(v.state)) tr.removeMark(r.from, r.to, schema.marks.textColor)
    v.dispatch(tr); focusNoJump()
  }
  const setHighlight = (color: string) => {
    const v = viewRef.current; if (!v) return
    if (!color) {
      const tr = v.state.tr
      for (const r of selectionMarkRanges(v.state)) tr.removeMark(r.from, r.to, schema.marks.highlight)
      v.dispatch(tr); focusNoJump(); return
    }
    toggleMarkRanges(v.state, v.dispatch, schema.marks.highlight, { color }); focusNoJump()
  }
  const handleSearch = () => { const v = viewRef.current; if (!v || !searchQuery) return; doSearch(v, searchQuery, false) }
  const handleReplace = () => { const v = viewRef.current; if (!v) return; doReplace(v, searchQuery, replaceQuery, false) }
  const handleReplaceAll = () => {
    const v = viewRef.current
    if (!v) return
    const count = doReplaceAll(v, searchQuery, replaceQuery, false)
    if (count > 0) onToast?.(t('doc.replacedCount', { count }))
  }
  const handlePrint = () => { setPrintPreview(false); setTimeout(() => window.print(), 100) }
  const insertFormula = () => {
    // 打开独立公式编辑器弹窗（若有选中 math 节点则预填用于编辑）
    const v = viewRef.current
    let init = { latex: '', inline: false, pos: null as number | null, fontSize: '', omml: '' }
    if (v) {
      const sel = v.state.selection
      const node = sel instanceof NodeSelection ? sel.node : null
      if (node && (node.type.name === 'math' || node.type.name === 'math_inline')) {
        init = { latex: node.attrs.latex || '', inline: node.type.name === 'math_inline' || !!node.attrs.inline, pos: sel.from, fontSize: node.attrs.fontSize || '', omml: node.attrs.omml || '' }
      }
    }
    setMathEdit(init)
    setShowMathModal(true)
  }
  const insertSymbol = (sym: string) => {
    const v = viewRef.current; if (!v) return
    v.dispatch(v.state.tr.replaceSelectionWith(schema.text(sym)))
    focusNoJump()
  }
  // 更新选中 text_box 节点的样式属性（边框宽度/线型/颜色/填充/圆角/形状）
  const updateTextBox = (attrs: Record<string, any>) => {
    const v = viewRef.current; if (!v) return
    const cur = activeTextBox
    if (!cur) return
    const old = cur.node
    const newNode = schema.nodes.text_box.create({ ...old.attrs, ...attrs }, old.content)
    const tr = v.state.tr.replaceWith(cur.pos, cur.pos + old.nodeSize, newNode)
    v.dispatch(tr)
    focusNoJump()
    // 同步浮动面板状态
    setActiveTextBox({ node: newNode, pos: cur.pos })
  }
  // 右键菜单"编辑样式"：选中被右键的文本框/形状（NodeSelection），使浮动样式面板弹出
  const editTextBoxStyle = () => {
    const v = viewRef.current
    const box = contextMenuBoxRef.current
    setShowContextMenu(false)
    if (!v || !box) return
    // 用文本框中心坐标定位其内部 pos，再向上回溯到 text_box 节点的起始位置
    const rect = box.getBoundingClientRect()
    const at = v.posAtCoords({ left: rect.left + rect.width / 2, top: rect.top + rect.height / 2 })
    if (!at) return
    const $pos = v.state.doc.resolve(at.pos)
    for (let d = $pos.depth; d > 0; d--) {
      if ($pos.node(d).type.name === 'text_box') {
        const pos = $pos.before(d)
        v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, pos)))
        focusNoJump()
        return
      }
    }
  }
  // 公式弹窗插入/更新。fontSize 为弹窗字号选择（'' = 跟随正文默认）；
  // 编辑已有公式时若弹窗未改字号，保留原节点的 fontSize attr。
  // round46 保真：latex 未改动时保留 OMML 原文（导出直写原文零损失）；
  // latex 有改动则丢弃 omml（导出改走 LaTeX→OMML 转换）。
  const handleMathInsert = (latex: string, inline: boolean, fontSize?: string) => {
    const v = viewRef.current; if (!v) { setShowMathModal(false); return }
    let fs = fontSize || ''
    let omml = ''
    if (mathEdit.pos != null && !fontSize) {
      const old = v.state.doc.nodeAt(mathEdit.pos)
      if (old && (old.type.name === 'math' || old.type.name === 'math_inline')) fs = old.attrs.fontSize || ''
    }
    if (mathEdit.pos != null) {
      const old = v.state.doc.nodeAt(mathEdit.pos)
      if (old && (old.type.name === 'math' || old.type.name === 'math_inline') && (old.attrs.latex || '') === latex) {
        // 公式内容未变（只改字号/行内切换等）：保留 OMML 原文
        omml = old.attrs.omml || ''
      }
    }
    // 行内公式用独立的 math_inline 节点（PM 判定 inline 与否只认 NodeSpec 的
    // inline 标志 —— 单节点双组会污染 'inline*' 内容表达式，round46 实证）
    const mathNode = inline
      ? schema.nodes.math_inline.create({ latex, fontSize: fs, omml })
      : schema.nodes.math.create({ latex, inline: false, fontSize: fs, omml })
    const tr = v.state.tr
    if (mathEdit.pos != null) {
      // 编辑已有公式：替换原节点
      const old = v.state.doc.nodeAt(mathEdit.pos)
      if (old) tr.replaceWith(mathEdit.pos, mathEdit.pos + old.nodeSize, mathNode)
    } else {
      tr.replaceSelectionWith(mathNode)
    }
    v.dispatch(tr)
    focusNoJump()
    setShowMathModal(false)
  }

  // 从文件 base64 中提取纯文本（txt/md/json 直接解码；docx 提取 <w:t> 文本）
  const extractFileText = (b64: string, fileName: string): string => {
    try {
      const bin = atob(b64)
      if (/\.docx$/i.test(fileName)) {
        const texts = [...bin.matchAll(/<w:t[^>]*>(.*?)<\/w:t>/g)].map((m) => m[1]).join(' ')
        return texts || bin
      }
      // 尝试 UTF-8 解码（处理多字节）
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) & 0xff
      const dec = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
      return dec || bin
    } catch {
      return atob(b64)
    }
  }

  // 收集文档所有顶级块（段落/标题/列表项等）的纯文本，用于差异对比
  const collectParagraphTexts = (v: EditorView | null): string[] => {
    const out: string[] = []
    if (!v) return out
    v.state.doc.descendants((node) => {
      if (node.isBlock && node.isTextblock) {
        const txt = node.textContent.trim()
        if (txt) out.push(txt)
        return false
      }
      return true
    })
    return out
  }

  // 计算差异集合：rightAdds（右侧有、左侧无）、leftDels（左侧有、右侧无）
  const computeDiffSets = (left: string[], right: string[]) => {
    const add = new Set<string>()
    const del = new Set<string>()
    const lset = new Set(left)
    const rset = new Set(right)
    right.forEach((t) => { if (!lset.has(t)) add.add(t) })
    left.forEach((t) => { if (!rset.has(t)) del.add(t) })
    return { add, del }
  }

  // 差异高亮插件：根据传入的段落文本集合，对匹配的文本块添加背景装饰
  const diffDecorationPlugin = (setRef: React.MutableRefObject<Set<string>>) => {
    return new Plugin({
      props: {
        decorations: (state: any) => {
          const set = setRef.current
          if (set.size === 0) return DecorationSet.empty
          const decos: any[] = []
          state.doc.descendants((node: any, pos: number) => {
            if (node.isBlock && node.isTextblock) {
              const txt = node.textContent.trim()
              if (txt && set.has(txt)) {
                decos.push(Decoration.node(pos, pos + node.nodeSize, { class: set === diffAddRef.current ? 'diff-add' : 'diff-del' }))
              }
              return false
            }
            return true
          })
          return DecorationSet.create(state.doc, decos)
        },
      },
    })
  }

  // 触发两侧视图重新计算差异装饰
  const refreshDiffDecorations = () => {
    const lv = viewRef.current, rv = compareViewRef.current
    if (lv) lv.dispatch(lv.state.tr.setMeta('diffUpdate', true).setMeta('addToHistory', false))
    if (rv) rv.dispatch(rv.state.tr.setMeta('diffUpdate', true).setMeta('addToHistory', false))
  }

  const runCompare = async () => {
    try {
      const path = await backend?.openFileDialog?.()
      if (!path) return
      // 复用后端解析能力，得到完整 UDM 文档（保留富文本结构）
      const result: any = backend?.openFile ? await backend.openFile(path) : null
      const doc: Document | undefined = result?.document
      if (!doc) { alert(t('doc.compareError') + ': ' + (t('doc.compareUnsupported') || 'unsupported file')); return }
      setCompareTarget({ name: path.split(/[\\/]/).pop() || path, doc })
    } catch (e: any) {
      alert(t('doc.compareError') + ': ' + (e?.message || e))
    }
  }

  // 同步滚动：按滚动百分比同步两侧
  const syncScroll = (from: 'left' | 'right') => {
    if (syncLockRef.current) return
    const left = leftScrollRef.current
    const right = compareRef.current
    if (!left || !right) return
    syncLockRef.current = true
    if (from === 'left') {
      const ratio = left.scrollTop / Math.max(1, left.scrollHeight - left.clientHeight)
      right.scrollTop = ratio * Math.max(0, right.scrollHeight - right.clientHeight)
    } else {
      const ratio = right.scrollTop / Math.max(1, right.scrollHeight - right.clientHeight)
      left.scrollTop = ratio * Math.max(0, left.scrollHeight - left.clientHeight)
    }
    requestAnimationFrame(() => { syncLockRef.current = false })
  }

  const toggleProtect = async () => {
    const v = viewRef.current; if (!v) return
    if (!protectedMode) {
      // 设置保护：输入密码，将哈希写入 document.protect 并持久化
      const pwd = await askText(t('doc.protectSetPwd'))
      if (!pwd) return
      const hash = hashPwd(pwd)
      // 用 ref 取最新文档，避免闭包捕获到旧 props 而把刚编辑的正文回退
      const base: any = documentRef.current ?? document
      const updated: any = { ...base, protect: { enabled: true, hash } }
      // 立刻同步 ref：React 重渲染是异步的，期间若有事务 emit，
      // 读到旧 ref 就会把刚设置的保护冲掉。
      documentRef.current = updated
      lastEmittedRef.current = updated
      onChange?.(updated)
      unlockHashRef.current = hash
      onUnlockChangeRef.current?.(hash)
      setProtectedMode(true)
      v.setProps({ editable: () => false })
    } else {
      // 取消保护：需要先验证密码
      const pwd = await askText(t('doc.protectEnterPwd'))
      if (pwd == null) return
      if (hashPwd(pwd) === (document.protect?.hash ?? '')) {
        const base: any = documentRef.current ?? document
        const updated: any = { ...base, protect: { enabled: false, hash: document.protect?.hash ?? '' } }
        documentRef.current = updated
        lastEmittedRef.current = updated
        onChange?.(updated)
        unlockHashRef.current = ''
        onUnlockChangeRef.current?.('')
        setProtectedMode(false)
        setShowUnlock(false)
        v.setProps({ editable: () => true })
      } else {
        alert(t('doc.protectWrongPwd'))
      }
    }
  }

  // 打开受保护文档时，若尚未解锁则进入只读并弹出密码框
  // （round26：切标签回来时 unlockHashRef 已由 initialUnlockHash 预填 —— 不再弹密码框）
  useEffect(() => {
    if (document.protect?.enabled) {
      if (unlockHashRef.current !== document.protect.hash) {
        setProtectedMode(true)
        setShowUnlock(true)
        const v = viewRef.current
        if (v) v.setProps({ editable: () => false })
      } else {
        // 会话内已解锁过：直接恢复可编辑，不弹密码框
        setProtectedMode(false)
        setShowUnlock(false)
        const v = viewRef.current
        if (v) v.setProps({ editable: () => true })
      }
    }
  }, [document])

  // 提交解锁密码
  const submitUnlock = () => {
    const v = viewRef.current; if (!v) return
    if (hashPwd(unlockInput) === (document.protect?.hash ?? '')) {
      unlockHashRef.current = document.protect!.hash
      onUnlockChangeRef.current?.(document.protect!.hash)
      setProtectedMode(false)
      setShowUnlock(false)
      setUnlockInput('')
      setUnlockError(false)
      v.setProps({ editable: () => true })
    } else {
      setUnlockError(true)
    }
  }
  // ===== round34：表格点击透传桥（重写 round26~33 的代理层）=====
  // 死区事实（r34 全链实验）：Chromium 合成器把 .ProseMirror 内的
  // <table> 子树排除出 input targets（点击事件根本不派发，document
  // capture 收不到；同一 DOM 挪到 body 直属即恢复）。段落等普通块
  // 不受影响。样式剥离 / 重绘 / 层扰动 / 嵌套 contenteditable 全部
  // 无效 —— 这是 Chromium bug，无法在 PM 侧根治。
  // → 必须保留 body/host 直属的接收层（该路径 hit-test 正常）。
  // 新架构（tableClickBridge.ts，与旧代理层的区别）：
  // 1. 零劫持：只处理 mousedown；mousemove/mouseup/click/dblclick
  //    不监听不拦截，无 preventDefault 副作用。
  // 2. caret 在 mousedown 同步阶段测量（round33 修复），无 60ms
  //    补刀 / 滚动恢复 —— 那些是错位时代的防御 hack。
  // 3. 原生手势对齐 Word：单击 caret / 按住拖选（setBaseAndExtent）/
  //    双击选词（range.expand('word')）/ 三击选整个单元格。
  // 4. CellSelection 行选中时按下 → 透传行拖拽会话。
  // 5. 行拖拽入口同时注册到 tablePlugins 的原生 mousedown（表格
  //    非死区环境/正常命中路径）与桥（死区兜底）。
  useEffect(() => {
    const cleanup = createTableClickBridge(() => viewRef.current)
    ;(window as any).__samStartRowDrag = (v: any, x: number, y: number) => { try { startRowDragSession(v, x, y) } catch { /* */ } }
    return () => { cleanup(); (window as any).__samStartRowDrag = undefined }
  }, [])

  const insertWordArt = async () => { const text = await askText(t('doc.prompt.wordArt')); if (text) { const v = viewRef.current; if (!v) return; v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.paragraph.create({ align: 'center' }, schema.text(text, [schema.marks.bold.create(), schema.marks.fontSize.create({ size: '36px' }), schema.marks.textColor.create({ color: '#4f46e5' })])))); focusNoJump() } }
  const applyWatermark = async () => { const wm = await askText(t('doc.prompt.watermark'), watermark); if (wm !== null) setWatermark(wm) }
  const insertImage = () => {
    // 注意：组件作用域内 document 是 UDM Document prop，DOM 对象须用 window.document
    const input = window.document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.onchange = () => {
      const f = input.files?.[0]
      if (!f) return
      const r = new FileReader()
      r.onload = () => {
        const v = viewRef.current
        if (!v) return
        const src = r.result as string
        // 先解码以拿到图片自然尺寸，给节点写入确定的 width/height，
        // 这样分页引擎从首帧就能测到稳定高度，避免 load 后重分页抖动/循环。
        const probe = new Image()
        probe.onload = () => {
          const W = probe.naturalWidth || 300
          const H = probe.naturalHeight || 200
          // 默认宽度限制在页面内容区合理范围内（与默认 300 一致，最大不超过内容宽）
          const maxW = Math.min(300, Math.max(80, Math.round(pageContentPerPage - docMargins.left - docMargins.right) - 24))
          const width = Math.min(W, maxW)
          const height = Math.round((width * H) / W)
          if (v.state.doc) {
            v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.image.create({ src, width, height, float: '', wrap: true })))
            focusNoJump()
          }
        }
        probe.onerror = () => {
          // 解码失败也至少给出默认尺寸，避免高度为 0
          if (v.state.doc) {
            v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.image.create({ src, width: 300, height: 200, float: '', wrap: true })))
            focusNoJump()
          }
        }
        probe.src = src
      }
      r.readAsDataURL(f)
    }
    input.click()
  }
  const insertLink = async () => { const url = await askText('URL:'); if (url) { const v = viewRef.current; if (!v) return; const sel = v.state.selection; if (!sel.empty) v.dispatch(v.state.tr.addMark(sel.from, sel.to, schema.marks.link.create({ href: url }))) } }

  // 拼写装饰同步：仅当错误【内容】真正变化时才 dispatch —— 引用相同或内容一致时
  // 直接跳过（v.updateState(v.state) + setTick 会整体重渲染，旧版每次 fetch 回包都执行，
  // 是 spell 事务高频重建装饰/NodeView 的放大器）。
  const lastSpellSigRef = useRef('')
  useEffect(() => {
    if (!viewRef.current) return
    const sig = spellErrors.map(e => e.word).join('\u0001') + '#' + spellErrors.length
    if (sig === lastSpellSigRef.current) return
    lastSpellSigRef.current = sig
    const v = viewRef.current
    v.dispatch(setSpellErrors(v.state.tr, spellErrors))
  }, [spellErrors])

  // 键盘缩放: Ctrl+= 放大, Ctrl+- 缩小, Ctrl+0 重置 (仅当焦点不在输入框时, 或允许组合键)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      if (e.key === '=' || e.key === '+') { e.preventDefault(); setZoom(zoom + 10) }
      else if (e.key === '-') { e.preventDefault(); setZoom(zoom - 10) }
      else if (e.key === '0') { e.preventDefault(); setZoom(100) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoom])

  // 分享模式：Ctrl/Cmd+S 保存到远端
  useEffect(() => {
    if (!shareSaveUrl) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const k = (e.key || '').toLowerCase()
      if (k !== 's') return
      e.preventDefault()
      void doShareSave()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shareSaveUrl, doShareSave])

  // Ctrl+Z / Ctrl+Y / Ctrl+B / Ctrl+I / Ctrl+U 窗口级兜底（对齐 MS Word：
  // 焦点不在正文时（如刚点过 Ribbon 按钮、页眉提示框关闭后）也能撤销/重做/加粗）。
  // 焦点在 ProseMirror 内时由编辑器 keymap 处理（此处 hasFocus 直接放行，避免重复执行）；
  // 焦点在输入框/文本域时交给原生控件，不拦截。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const k = (e.key || '').toLowerCase()
      if (k !== 'z' && k !== 'y' && k !== 'b' && k !== 'i' && k !== 'u') return
      const v = viewRef.current
      if (!v) return
      if (v.hasFocus()) return // 编辑器自己会处理
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      e.preventDefault()
      if (k === 'z' && !e.shiftKey) { undo(v.state, v.dispatch); focusNoJump() }
      else if (k === 'y' || (k === 'z' && e.shiftKey)) { redo(v.state, v.dispatch); focusNoJump() }
      else if (k === 'b') { toggleMark(schema.marks.bold)(v.state, v.dispatch, v) }
      else if (k === 'i') { toggleMark(schema.marks.italic)(v.state, v.dispatch, v) }
      else if (k === 'u') { toggleMark(schema.marks.underline)(v.state, v.dispatch, v) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Escape 关闭所有弹出层（右键菜单、mini工具栏、形状/艺术字/颜色/底纹/背景面板）
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (showContextMenu) { setShowContextMenu(false); e.preventDefault() }
      else if (showMiniColorPopup) { setShowMiniColorPopup(false); e.preventDefault() }
      else if (anyPanelOpen) { closeAllPanels(); e.preventDefault() }
      else if (searchOpen) { setSearchOpen(false); e.preventDefault() }
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [showContextMenu, showMiniColorPopup, anyPanelOpen, searchOpen])

  const ribbonTabs: { id: RibbonTab; label: string }[] = [
    { id: 'home', label: t('doc.ribbon.home') }, { id: 'insert', label: t('doc.ribbon.insert') }, { id: 'layout', label: t('doc.ribbon.layout') }, { id: 'review', label: t('doc.ribbon.review') }, { id: 'view', label: t('doc.ribbon.view') },
  ]

  return (
    <div className="flex flex-col h-full" style={{ position: 'relative' }}>
      {searchOpen && (
        <div className="px-3 py-2 flex items-center gap-2 flex-wrap animate-fade-in" style={{ background: 'var(--color-bg-alt)', borderBottom: '1px solid var(--color-border)' }}>
          <input type="text" placeholder={t('doc.findPlaceholder')} value={searchQuery} onChange={e => setSearchQuery(e.target.value)} onKeyDown={e => e.key === 'Enter' && handleSearch()} className="text-sm" style={{ width: 160 }} />
          <button onClick={handleSearch} className="btn btn-outline btn-sm">{t('doc.find')}</button>
          {/* round49：↑/↓ 上一处/下一处 —— prevMatch/nextMatch 的参数是 editor view，
              之前直接 onClick={prevMatch} 把 MouseEvent 当 view 传进去，view.state
              为 undefined → searchKey.getState 抛 "reading 'search$'"（用户 v0.7.29
              实测报错）。改为显式取 viewRef 调用。 */}
          <button onClick={() => { const v = viewRef.current; if (v) prevMatch(v) }} className="btn btn-ghost btn-sm" disabled={matchCount === 0}>↑</button>
          <button onClick={() => { const v = viewRef.current; if (v) nextMatch(v) }} className="btn btn-ghost btn-sm" disabled={matchCount === 0}>↓</button>
          <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{matchCount > 0 ? `${activeMatch + 1}/${matchCount}` : t('doc.noMatch')}</span>
          <div className="toolbar-divider" />
          <input type="text" placeholder={t('doc.replacePlaceholder')} value={replaceQuery} onChange={e => setReplaceQuery(e.target.value)} className="text-sm" style={{ width: 160 }} />
          <button onClick={handleReplace} className="btn btn-outline btn-sm" disabled={matchCount === 0}>{t('doc.replace')}</button>
          <button onClick={handleReplaceAll} className="btn btn-primary btn-sm" disabled={matchCount === 0}>{t('doc.replaceAll')}</button>
          <div className="flex-1" />
          <button onClick={() => { setSearchOpen(false); setSearchQuery(''); const v = viewRef.current; if (v) doSearch(v, '', false) }} className="btn btn-ghost btn-sm">✕</button>
        </div>
      )}

      {macroOpen && <MacroDialog kind="document" onClose={() => setMacroOpen(false)} />}

      {/* Ribbon Tab 栏 — 可横向滚动，右侧操作按钮固定 */}
      <div className="flex items-center px-1 sm:px-2 flex-shrink-0 border-b" style={{ background: 'var(--color-surface)', borderColor: 'var(--color-border)', position: 'relative', zIndex: 45, '--wails-draggable': 'drag' as any } as any}>
        <div className="ribbon-tab-scroll">
          {ribbonTabs.map(tab => (
            <button key={tab.id} onClick={() => { closeAllPanels(); setRibbonTab(tab.id) }} data-testid={`ribbon-tab-${tab.id}`} className="ribbon-tab-btn px-2 sm:px-4 py-2 text-sm font-medium transition-colors"
              style={{ color: ribbonTab === tab.id ? 'var(--color-primary)' : 'var(--color-text-secondary)', borderBottom: ribbonTab === tab.id ? '2px solid var(--color-primary)' : '2px solid transparent', background: ribbonTab === tab.id ? 'var(--color-primary-50)' : 'transparent', whiteSpace: 'nowrap' }}>{tab.label}</button>
          ))}
        </div>
        <div className="flex items-center gap-0 sm:gap-0.5 flex-shrink-0 ml-1">
          {/* 快速访问栏：保存（对齐 MS Office 标题栏上的保存按钮） */}
          {!shareReadOnly && (
            <button onClick={() => {
                if (shareSaveUrl) { void doShareSave(); return }
                onSave?.()
              }} data-testid="doc-save-btn" className="toolbar-btn flex-shrink-0" title={shareSaving ? '保存中…' : (t('app.save') + ' (Ctrl+S)')} type="button" disabled={shareSaving} style={shareSaving ? { opacity: 0.6, cursor: 'wait', minWidth: 32, padding: '4px 6px' } : { minWidth: 32, padding: '4px 6px' }}>{shareSaving ? '⏳' : '💾'}</button>
          )}
          <button onClick={() => setSearchOpen(!searchOpen)} data-testid="doc-search-toggle" className="toolbar-btn flex-shrink-0" title={t('doc.find') + ' (Ctrl+F)'} type="button" style={{ minWidth: 32, padding: '4px 6px' }}>🔍</button>
          <button onClick={() => setTrackChanges(!trackChanges)} className={`toolbar-btn flex-shrink-0 ${trackChanges ? 'active' : ''}`} title={t('doc.trackChanges')} type="button" style={{ minWidth: 32, padding: '4px 6px' }}>✏️</button>
          {/* Ribbon 整体折叠/展开（对齐 MS Office） */}
          <button onClick={() => setRibbonCollapsedPersist(!ribbonCollapsed)} data-testid="ribbon-collapse" type="button"
            className="toolbar-btn flex-shrink-0"
            style={{ minWidth: 32, padding: '4px 6px' }}
            title={ribbonCollapsed ? (t('ribbon.expand') || '展开功能区') : (t('ribbon.collapse') || '折叠功能区')}>{ribbonCollapsed ? '⌄' : '⌃'}</button>
        </div>
      </div>

      {/* 点击外部关闭弹出面板的透明遮罩 — absolute 限制在编辑器根容器内，
          避免覆盖 header 的 tab 切换栏和 Files 菜单（fixed inset-0 会拦截 header 点击） */}
      {anyPanelOpen && (
        <div className="absolute inset-0" style={{ zIndex: 40 }} onClick={() => closeAllPanels()} />
      )}

      {/* Ribbon 内容区（整体折叠时不渲染，仅保留选项卡栏） */}
      {!ribbonCollapsed && (
      <div
        className="flex items-stretch px-1 py-1 flex-shrink-0 border-b w-full ribbon-scroll"
        style={{ background: 'var(--color-surface)', borderColor: 'var(--color-border)', minHeight: '72px', position: 'relative', zIndex: 45, '--wails-draggable': 'drag' as any } as any}
        // 点击功能区按钮时不要抢走编辑器的焦点，否则选中的文本选区会被清空，
        // 导致无法对同一段选中文本连续执行多次操作（加粗后再改字号/颜色等）。
        onMouseDown={(e) => { const el = e.target as HTMLElement; if (el.closest('button')) e.preventDefault() }}
      >
        {ribbonTab === 'home' && (<>
          <RibbonGroup label={t('doc.clipboard')}>
            <RibbonButton icon="↶" label={t('doc.undo')} onClick={() => exec('undo')} title="Ctrl+Z" />
            <RibbonButton icon="↷" label={t('doc.redo')} onClick={() => exec('redo')} title="Ctrl+Y" />
            <RibbonButton icon="🖌" label={t('doc.formatPainter')} onClick={handlePainterClick} onDoubleClick={handlePainterDouble} active={!!formatPainter} title={t('doc.formatPainter') + (formatPainter?.lock ? '（锁定：连续刷，再次双击或 Esc 退出）' : '（单击开启/关闭，双击锁定连续刷）')} />
            <RibbonButton icon="⌫" label={t('doc.clearFormat')} onClick={() => exec('clearFormat')} title={t('doc.clearFormat')} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.font')}>
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-1">
                <Dropdown
                className="text-xs rounded-md px-2 ribbon-input"
                style={{ width: 110, background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', height: 26 }}
                value={activeFont}
                onChange={v => setFont(v)}
                options={(() => {
                  const opts = FONTS.map(f => ({ label: f.name, value: f.value, fontFamily: (f as any).fontFamily }))
                  // 文档里实际使用的字体（可能不在预置列表，如解析进来的中文/旧格式值）也要能选中显示
                  if (activeFont && !opts.some(o => o.value === activeFont)) {
                    opts.push({ label: activeFont, value: activeFont, fontFamily: activeFont })
                  }
                  return opts
                })()}
              />
                <button onClick={() => bumpFontSize(-1)} className="toolbar-btn" title={t('doc.fontSize') + ' -'} type="button" style={{ width: 24, height: 26, fontSize: '15px', fontWeight: 700, lineHeight: 1 }}>-</button>
                <button onClick={() => bumpFontSize(1)} className="toolbar-btn" title={t('doc.fontSize') + ' +'} type="button" style={{ width: 24, height: 26, fontSize: '15px', fontWeight: 700, lineHeight: 1 }}>+</button>
                <Dropdown
                  className="text-xs rounded-md px-2 ribbon-input"
                  style={{ width: 76, background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', height: 26 }}
                  editable
                  inputMode="numeric"
                  inputValue={activeFontSize.replace(/px$/, '')}
                  placeholder={t('doc.size.body').replace('px', '')}
                  onInputChange={(raw) => {
                    const v = raw.trim()
                    if (v === '') { setFontSize(''); return }
                    // 支持中文字号名（初号/小四…）或纯数字（视为 px）
                    const resolved = resolveFontSizeInput(v)
                    if (resolved) { setFontSize(resolved); return }
                  }}
                  onInputBlur={() => { const v = viewRef.current; if (v) focusNoJump() }}
                  value={activeFontSize}
                  onChange={(v) => setFontSize(v)}
                  options={FONT_SIZES.map(s => ({ label: s.name, value: s.value }))}
                  title={t('doc.fontSize')}
                />
                {/* 字间距：与字号一样支持输入数字（数值视为 px），作用于选区/后续输入 */}
                <Dropdown
                  className="text-xs rounded-md px-2 ribbon-input"
                  style={{ width: 60, background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', height: 26 }}
                  editable
                  inputMode="numeric"
                  inputValue={activeCharSpacing.replace(/px$/, '')}
                  placeholder="0"
                  onInputChange={(raw) => {
                    const v = raw.trim()
                    if (v === '') { setCharSpacing(''); return }
                    const num = parseFloat(v)
                    if (!isNaN(num)) setCharSpacing(`${num}px`)
                  }}
                  onInputBlur={() => { const v = viewRef.current; if (v) focusNoJump() }}
                  value={activeCharSpacing}
                  onChange={(v) => setCharSpacing(v)}
                  options={['0px', '0.5px', '1px', '1.5px', '2px', '3px', '-1px', '-0.5px'].map(s => ({ label: s, value: s }))}
                  title={t('doc.charSpacing')}
                  testId="charSpacing"
                />
              </div>
              <div className="flex items-center gap-0.5">
                <button onClick={() => exec('bold')} className={`toolbar-btn ${activeMarks.has('bold') ? 'active' : ''}`} title={t('doc.bold') + ' Ctrl+B'} type="button" style={{ width: 28, height: 26 }}><b>B</b></button>
                <button onClick={() => exec('italic')} className={`toolbar-btn ${activeMarks.has('italic') ? 'active' : ''}`} title={t('doc.italic') + ' Ctrl+I'} type="button" style={{ width: 28, height: 26 }}><i>I</i></button>
                <button onClick={() => exec('underline')} className={`toolbar-btn ${activeMarks.has('underline') ? 'active' : ''}`} title={t('doc.underline') + ' Ctrl+U'} type="button" style={{ width: 28, height: 26 }}><u>U</u></button>
                <button onClick={() => exec('strikethrough')} className={`toolbar-btn ${activeMarks.has('strikethrough') ? 'active' : ''}`} title={t('doc.strikethrough')} type="button" style={{ width: 28, height: 26 }}><s>S</s></button>
                <button onClick={() => exec('superscript')} className={`toolbar-btn ${activeMarks.has('superscript') ? 'active' : ''}`} title={t('doc.superscript')} type="button" style={{ width: 28, height: 26 }}><IconSuperscript /></button>
                <button onClick={() => exec('subscript')} className={`toolbar-btn ${activeMarks.has('subscript') ? 'active' : ''}`} title={t('doc.subscript')} type="button" style={{ width: 28, height: 26 }}><IconSubscript /></button>
                {/* 字体颜色：A 图标 + 当前色色条，面板含自动/其他颜色（对齐 MS Word） */}
                <div className="relative">
                  <button className="toolbar-btn" title={t('doc.textColor')} type="button" style={{ width: 28, height: 26 }} onClick={() => openPanel('color')}>
                    <IconFontColor color={activeColor || '#111111'} />
                  </button>
                  {showColorPopup && (
                    <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', zIndex: 50 }}>
                      <ColorGrid colors={COLORS} onPick={c => { setTextColor(c); closeAllPanels() }} onClear={clearTextColor} clearLabel={t('doc.autoColor')} customLabel={t('doc.customColor')} />
                    </div>
                  )}
                </div>
                {/* 突出显示（高亮）：荧光笔图标 + 色条 */}
                <div className="relative">
                  <button className="toolbar-btn" title={t('doc.highlight')} type="button" style={{ width: 28, height: 26 }} onClick={() => openPanel('highlight')}>
                    <IconHighlight />
                  </button>
                  {showHighlightPopup && (
                    <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', zIndex: 50 }}>
                      <ColorGrid colors={HL_COLORS} onPick={c => { setHighlight(c); closeAllPanels() }} onClear={() => { setHighlight(''); closeAllPanels() }} clearLabel={t('doc.noColor')} />
                    </div>
                  )}
                </div>
              </div>
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('doc.paragraph')}>
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-0.5">
                <RibbonButton icon="¶" label={t('doc.body')} onClick={() => exec('paragraph')} active={activeMarks.size === 0 || (activeMarks.size === 1 && !Array.from(activeMarks).some(m => m.startsWith('heading')))} />
                <RibbonButton icon="H1" label={t('doc.heading1')} onClick={() => exec('h1')} active={activeMarks.has('heading-1')} />
                <RibbonButton icon="H2" label={t('doc.heading2')} onClick={() => exec('h2')} active={activeMarks.has('heading-2')} />
                <RibbonButton icon="H3" label={t('doc.heading3')} onClick={() => exec('h3')} active={activeMarks.has('heading-3')} />
              </div>
              <div className="flex items-center gap-0.5">
                <button onClick={() => setParaAttr('align', 'left')} className={`toolbar-btn ${activeAttrs.align === 'left' ? 'active' : ''}`} title={t('doc.alignLeft')} type="button" style={{ width: 28, height: 26 }}><IconAlignLeft /></button>
                <button onClick={() => setParaAttr('align', 'center')} className={`toolbar-btn ${activeAttrs.align === 'center' ? 'active' : ''}`} title={t('doc.alignCenter')} type="button" style={{ width: 28, height: 26 }}><IconAlignCenter /></button>
                <button onClick={() => setParaAttr('align', 'right')} className={`toolbar-btn ${activeAttrs.align === 'right' ? 'active' : ''}`} title={t('doc.alignRight')} type="button" style={{ width: 28, height: 26 }}><IconAlignRight /></button>
                <button onClick={() => setParaAttr('align', 'justify')} className={`toolbar-btn ${activeAttrs.align === 'justify' ? 'active' : ''}`} title={t('doc.alignJustify')} type="button" style={{ width: 28, height: 26 }}><IconAlignJustify /></button>
                <div className="toolbar-divider" />
                <button onClick={() => exec('bulletList')} className={`toolbar-btn ${inBulletList ? 'active' : ''}`} title={t('doc.bulletList')} type="button" style={{ width: 28, height: 26 }}><IconBulletList /></button>
                <button onClick={() => exec('orderedList')} className={`toolbar-btn ${inOrderedList ? 'active' : ''}`} title={t('doc.orderedList')} type="button" style={{ width: 28, height: 26 }}><IconNumberList /></button>
                {/* round47：序号样式（编号格式）—— 对齐 MS Word"开始→编号库"。
                    作用于光标所在/选区覆盖的有序列表：[1]、(1)、①、一、罗马数字等。
                    round48：追加"自定义…"打开定义新编号格式对话框（数字样式/前缀/
                    后缀/起始编号）；当前样式是自定义模板时下拉直接显示该模板。 */}
                <Dropdown
                  className="text-xs rounded-md px-2 py-1 ribbon-input"
                  style={{ width: 96, background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', height: 26 }}
                  value={NUMBERING_STYLES.some(s => s.value === activeNumStyle) ? activeNumStyle : (activeNumStyle ? '__custom__' : '')}
                  onChange={(val) => {
                    if (val === '__custom__') { setShowNumDialog(true); return }
                    const v = viewRef.current; if (!v) return
                    if (setListNumberingStyle(v, val)) focusNoJump()
                  }}
                  options={[
                    ...NUMBERING_STYLES.map(s => ({ label: s.label, value: s.value })),
                    { label: '⚙ ' + (t('doc.numDefine') || ''), value: '__custom__' },
                  ]}
                  title={t('doc.numberingStyle')}
                  testId="numbering-style"
                />
                <button onClick={() => setParaAttr('indent', Math.min(8, (activeAttrs.indent || 0) + 1))} className="toolbar-btn" title={t('doc.indentMore')} type="button" style={{ width: 28, height: 26 }}><IconIndentInc /></button>
                <button onClick={() => setParaAttr('indent', Math.max(0, (activeAttrs.indent || 0) - 1))} className="toolbar-btn" title={t('doc.indentLess')} type="button" style={{ width: 28, height: 26 }}><IconIndentDec /></button>
              </div>
              <div className="flex items-center gap-1">
                <RibbonButton icon="⚙" label={t('doc.paraDialog')} onClick={openParaDialog} title={t('doc.paraDialog')} active={showParaDialog} />
                <Dropdown
                  className="text-xs rounded-md px-2 py-1 ribbon-input"
                  style={{ width: 92, background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', height: 26 }}
                  editable
                  inputValue={activeAttrs.lineHeight || ''}
                  title={t('doc.lineSpacing')}
                  placeholder="1.5"
                  inputMode="text"
                  onInputChange={(raw) => {
                    const v = raw.trim()
                    if (v === '') { setParaAttr('lineHeight', ''); return }
                    // 带单位（pt/px）：固定值行距，如 28pt
                    if (/^\d+(?:\.\d+)?\s*(pt|px)$/i.test(v)) {
                      setParaAttr('lineHeight', v.replace(/\s+/g, '').toLowerCase())
                      return
                    }
                    // 纯数字：倍数行距，如 1.5、2
                    const num = parseFloat(v)
                    if (!isNaN(num) && num > 0) setParaAttr('lineHeight', String(num))
                  }}
                  onInputBlur={() => { const v = viewRef.current; if (v) focusNoJump() }}
                  value={activeAttrs.lineHeight || ''}
                  onChange={v => setParaAttr('lineHeight', v)}
                  options={[{ label: t('doc.lineSpacing'), value: '' }, ...LINE_HEIGHTS.map(l => ({ label: l.name, value: l.value }))]}
                />
                <Dropdown
                  className="text-xs rounded-md px-2 py-1 ribbon-input"
                  style={{ width: 92, background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', height: 26 }}
                  editable
                  testId="paraLetterSpacing"
                  inputMode="numeric"
                  inputValue={activeAttrs.letterSpacing ? activeAttrs.letterSpacing.replace(/px$/, '') : ''}
                  onInputChange={(raw) => {
                    const v = raw.trim()
                    if (v === '') { setParaAttr('letterSpacing', '', false); return }
                    const num = parseFloat(v)
                    if (!isNaN(num)) setParaAttr('letterSpacing', `${num}px`, false)
                  }}
                  onInputBlur={() => { const v = viewRef.current; if (v) focusNoJump() }}
                  value={activeAttrs.letterSpacing || ''}
                  onChange={v => setParaAttr('letterSpacing', v)}
                  options={[
                    { label: t('doc.charSpacing'), value: '' },
                    { label: t('doc.spacing.loose'), value: '0.5px' },
                    { label: t('doc.spacing.looser'), value: '1px' },
                    { label: t('doc.spacing.tight'), value: '-0.5px' },
                  ]}
                />
                <button onClick={() => changeSpace('before', 6)} className="toolbar-btn" title={t('doc.spaceBefore')} type="button" style={{ width: 28, height: 26 }}><IconSpaceBefore /></button>
                <button onClick={() => changeSpace('after', 6)} className="toolbar-btn" title={t('doc.spaceAfter')} type="button" style={{ width: 28, height: 26 }}><IconSpaceAfter /></button>
              </div>
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('doc.styles')}>
            <RibbonButton icon="🎨" label={t('doc.styleGallery')} onClick={() => setShowStyles(true)} title={t('doc.styleGallery')} />
          </RibbonGroup>
        </>)}

        {ribbonTab === 'insert' && (<>
          {/* round52（问题1）：插入表格 —— MS Word 式动态行列网格选择器（悬停预览 NxM，点击插入） */}
          <RibbonGroup label={t('doc.table')}>
            <div className="relative">
              <RibbonButton icon="📊" label={t('doc.table')} onClick={() => { setShowTableGridPopup(v => !v); setTableGridHover({ rows: 0, cols: 0 }) }} title={t('doc.insertTable')} active={showTableGridPopup} />
              {showTableGridPopup && (
                <TableInsertGridPopup
                  labels={{ caption: (r, c) => `${r} × ${c} ${t('doc.table')}`, insert: t('doc.insertTable') }}
                  onPick={(rows, cols) => {
                    setShowTableGridPopup(false)
                    const v = viewRef.current
                    if (!v || rows < 1 || cols < 1) return
                    const tr = []
                    for (let r = 0; r < rows; r++) {
                      const cells = []
                      for (let c = 0; c < cols; c++) {
                        const headerText = r === 0 ? `列${c + 1}` : ''
                        const content = headerText ? schema.text(headerText) : null
                        cells.push(schema.nodes.table_cell.create({ isHeader: r === 0 }, schema.nodes.paragraph.create(null, content)))
                      }
                      tr.push(schema.nodes.table_row.create(null, cells))
                    }
                    v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.table.create(null, tr)))
                    focusNoJump()
                  }}
                  onClose={() => setShowTableGridPopup(false)} />
              )}
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('doc.image')}>
            <RibbonButton icon="🖼" label={t('doc.image')} onClick={insertImage} />
            {/* 文字环绕（对齐 MS Word 六种：嵌入型/四周型左右/上下型/衬于文字下方/浮于文字上方） */}
            <Dropdown
              className="ribbon-input"
              style={{ width: 128, height: 26 }}
              value={(() => {
                // 当前选中图片的环绕方式（未选中图片时显示默认嵌入型）
                const sel = viewRef.current?.state.selection
                const n = sel instanceof NodeSelection ? sel.node : null
                if (!n || n.type.name !== 'image') return 'inline'
                return n.attrs.wrapMode || (n.attrs.float === 'left' ? 'left' : n.attrs.float === 'right' ? 'right' : 'inline')
              })()}
              onChange={(v2: string) => exec('imgWrapMode:' + v2)}
              options={[
                { label: t('doc.wrapInline') || '嵌入型', value: 'inline' },
                { label: t('doc.wrapSquareLeft') || '四周型-左环绕', value: 'left' },
                { label: t('doc.wrapSquareRight') || '四周型-右环绕', value: 'right' },
                { label: t('doc.wrapTopBottom') || '上下型环绕', value: 'topBottom' },
                { label: t('doc.wrapBehind') || '衬于文字下方', value: 'behind' },
                { label: t('doc.wrapFront') || '浮于文字上方', value: 'front' },
              ]}
            />
            <RibbonButton icon="—" label={t('doc.horizontalRule')} onClick={() => exec('horizontalRule')} />
            <RibbonButton icon="⏎" label={t('doc.pageBreak')} onClick={() => exec('pageBreak')} />
            <RibbonButton icon="🔄" label={t('doc.pageBreakRestart')} onClick={() => exec('pageBreakRestart')} title={t('doc.pageBreakRestartTitle')} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.shapes')}>
            <div className="relative">
              <RibbonButton icon="▭" label={t('doc.shapes')} onClick={() => openPanel('shape')} />
              {showShapePanel && (
                <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', zIndex: 50 }}>
                  <div className="grid grid-cols-4 gap-2">
                    {[{t:'rect',i:'▭',n:t('doc.shape.rect')},{t:'roundRect',i:'▢',n:t('doc.shape.rounded')},{t:'ellipse',i:'⬭',n:t('doc.shape.ellipse')},{t:'triangle',i:'△',n:t('doc.shape.triangle')},
                     {t:'diamond',i:'◇',n:t('doc.shape.diamond')},{t:'rightArrow',i:'→',n:t('doc.shape.arrow')},{t:'star5',i:'★',n:t('doc.shape.star')},{t:'heart',i:'♥',n:t('doc.shape.heart')}].map(s => (
                      <button key={s.t} onClick={() => { exec('shape:' + s.t); setShowShapePanel(false) }} className="flex flex-col items-center gap-1 p-2 rounded-md transition-colors hover:bg-slate-100" style={{ minWidth: 56 }}>
                        <span style={{ fontSize: '20px' }}>{s.i}</span>
                        <span style={{ fontSize: '10px', color: 'var(--color-text-secondary)' }}>{s.n}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('doc.wordArt')}>
            <div className="relative">
              <RibbonButton icon="🎨" label={t('doc.wordArt')} onClick={() => { openPanel('art'); setArtAnchor('insert') }} />
              {renderArtStyles('insert')}
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('doc.flowchart')}>
            <RibbonButton icon="🔀" label={t('doc.flowchart')} onClick={() => {
              const v = viewRef.current; if (!v) return
              const rows = [
                [t('flow.step'), t('flow.content')],
                [t('flow.start'), t('flow.userInput')],
                [t('flow.process'), t('flow.aiAnalysis')],
                [t('flow.decision'), t('flow.complete')],
                [t('flow.end'), t('flow.output')],
              ]
              const tableRows = rows.map((row, r) => schema.nodes.table_row.create(null,
                row.map(cell => schema.nodes.table_cell.create({ isHeader: r === 0 }, schema.nodes.paragraph.create(null, schema.text(cell))))
              ))
              v.dispatch(v.state.tr.replaceSelectionWith(schema.nodes.table.create(null, tableRows)))
              focusNoJump()
            }} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.text')}>
            <RibbonButton icon="📦" label={t('doc.textBox')} onClick={() => exec('textBox')} />
            <RibbonButton icon="Σ" label={t('doc.formula')} onClick={insertFormula} data-testid="insert-formula" />
            <div className="relative inline-block">
            <RibbonButton icon="Ω" label={t('doc.symbols')} onClick={() => openPanel2('symbol')} data-testid="insert-symbol" />
            {showSymbolPanel && (
              <div className="absolute left-0 top-full" style={{ zIndex: 50, padding: '12px', minWidth: 360, marginTop: 4, background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 8, boxShadow: '0 8px 24px rgba(0,0,0,0.18)' }}>
                <div className="flex gap-1 mb-2 flex-wrap">
                  {[
                    { k: 'greek', l: t('sym.greek') || '希腊' },
                    { k: 'latin', l: t('sym.latin') || '拉丁' },
                    { k: 'circled', l: t('sym.circled') || '圈号' },
                    { k: 'roman', l: t('sym.roman') || '罗马' },
                    { k: 'math', l: t('sym.math') || '数学' },
                    { k: 'arrows', l: t('sym.arrows') || '箭头' },
                  ].map(c => (
                    <button key={c.k} onClick={() => setSymbolCategory(c.k as any)} className="text-xs px-2 py-1 rounded" style={{ background: symbolCategory === c.k ? 'var(--color-primary)' : 'var(--color-bg-alt)', color: symbolCategory === c.k ? 'white' : 'var(--color-text)' }}>{c.l}</button>
                  ))}
                </div>
                <div className="grid grid-cols-8 gap-1" style={{ maxHeight: 200, overflowY: 'auto' }}>
                  {symbolCategory === 'greek' && 'αβγδεζηθικλμνξοπρστυφχψωΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ'.split('').map((s, i) => (
                    <button key={i} onClick={() => insertSymbol(s)} className="p-1.5 rounded hover:bg-slate-100 text-sm" style={{ minWidth: 32 }}>{s}</button>
                  ))}
                  {symbolCategory === 'latin' && 'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿ'.split('').map((s, i) => (
                    <button key={i} onClick={() => insertSymbol(s)} className="p-1.5 rounded hover:bg-slate-100 text-sm" style={{ minWidth: 32 }}>{s}</button>
                  ))}
                  {symbolCategory === 'circled' && '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳⓪ⓐⓑⓒⓓⓔⓕⓖⓗⓘⓙ'.split('').map((s, i) => (
                    <button key={i} onClick={() => insertSymbol(s)} className="p-1.5 rounded hover:bg-slate-100 text-sm" style={{ minWidth: 32 }}>{s}</button>
                  ))}
                  {symbolCategory === 'roman' && 'ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫⅰⅱⅲⅳⅴⅵⅶⅷⅸⅹⅺⅻ'.split('').map((s, i) => (
                    <button key={i} onClick={() => insertSymbol(s)} className="p-1.5 rounded hover:bg-slate-100 text-sm" style={{ minWidth: 32 }}>{s}</button>
                  ))}
                  {symbolCategory === 'math' && '±×÷·∗∘∝∞∠∡∇∂√∫∮∑∏⊕⊗⊥∥≡≅≈≠≤≥≪≫∈∉∩∪⊂⊃⊆⊇∅∀∃¬∧∨⇒⇔'.split('').map((s, i) => (
                    <button key={i} onClick={() => insertSymbol(s)} className="p-1.5 rounded hover:bg-slate-100 text-sm" style={{ minWidth: 32 }}>{s}</button>
                  ))}
                  {symbolCategory === 'arrows' && '←↑→↓↔↕↖↗↘↙⇄⇅⇒⇐⇔⇑⇓⇕⟶⟵⟷'.split('').map((s, i) => (
                    <button key={i} onClick={() => insertSymbol(s)} className="p-1.5 rounded hover:bg-slate-100 text-sm" style={{ minWidth: 32 }}>{s}</button>
                  ))}
                </div>
              </div>
            )}
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('doc.link')}>
            <RibbonButton icon="⚓" label={t('doc.bookmark')} onClick={() => exec('bookmark')} />
            <RibbonButton icon="🔗" label={t('doc.hyperlink')} onClick={insertLink} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.toc') || '目录'}>
            <RibbonButton icon="📑" label={t('doc.autoToc')} onClick={() => generateTOC()} title={t('doc.autoTocTitle')} />
            <RibbonButton icon="🔄" label={t('doc.updateToc')} onClick={() => generateTOC()} title={t('doc.updateTocTitle')} />
            <RibbonButton icon="📋" label={t('doc.manualToc')} onClick={() => insertManualToc()} title={t('doc.manualTocTitle')} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.annotation')}>
            <RibbonButton icon="📝" label={t('doc.footnote')} onClick={() => exec('footnote')} />
            <RibbonButton icon="💬" label={t('doc.annotation')} onClick={() => exec('comment')} />
          </RibbonGroup>
        </>)}

        {ribbonTab === 'layout' && (<>
          <RibbonGroup label={t('doc.border')}>
            <RibbonButton icon="▢" label={t('doc.tblBorderAll')} onClick={toggleBorderAll} active={borderHas(activeAttrs.border, 'all')} />
            <RibbonButton icon="▔" label={t('doc.tblBorderTop')} onClick={() => toggleBorderSide('top')} active={borderHas(activeAttrs.border, 'top')} />
            <RibbonButton icon="▕" label={t('doc.tblBorderRight')} onClick={() => toggleBorderSide('right')} active={borderHas(activeAttrs.border, 'right')} />
            <RibbonButton icon="▁" label={t('doc.tblBorderBottom')} onClick={() => toggleBorderSide('bottom')} active={borderHas(activeAttrs.border, 'bottom')} />
            <RibbonButton icon="▏" label={t('doc.tblBorderLeft')} onClick={() => toggleBorderSide('left')} active={borderHas(activeAttrs.border, 'left')} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.shading')}>
            <div className="relative">
              <button className="toolbar-btn" title={t('doc.shading')} type="button" style={{ width: 32, height: 28 }} onClick={() => openPanel('shading')}>
                <IconShading color={activeAttrs.shading || 'var(--color-text-muted)'} />
              </button>
              {showShadingPopup && (
                <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', padding: '0.625rem', zIndex: 50 }}>
                  <div className="grid grid-cols-6 gap-1.5">
                    {['','#f1f5f9','#fef3c7','#dbeafe','#dcfce7','#fce7f3'].map(c => <button key={c} onClick={() => { setParaAttr('shading', c); closeAllPanels() }} className="w-6 h-6 rounded-md transition-transform hover:scale-110" style={{ background: c || 'white', border: '1px solid var(--color-border)' }} type="button" />)}
                  </div>
                </div>
              )}
            </div>
          </RibbonGroup>
          <RibbonGroup label={t('doc.layout')}>
            <RibbonButton icon="🅰" label={t('doc.dropCap')} onClick={() => exec('dropCap')} active={activeAttrs.dropCap} />
            <RibbonButton icon="⇄" label="RTL" onClick={() => exec('toggleRTL')} active={activeAttrs.rtl} />
            <RibbonButton icon="💧" label={t('doc.watermark')} onClick={applyWatermark} />
          </RibbonGroup>
          {/* MS Office 风格页面设置 */}
          <RibbonGroup label={t('doc.pageSetup')}>
            <div className="flex flex-col gap-1">
              <Dropdown
                className="text-xs rounded-md px-2 py-1 ribbon-input"
                style={{ width: 90, background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', height: 26 }}
                value={pageSize}
                onChange={v => setPageSize(v as any)}
                options={[
                  { label: 'A4', value: 'A4' },
                  { label: 'A3', value: 'A3' },
                  { label: 'A5', value: 'A5' },
                  { label: 'B5', value: 'B5' },
                  { label: 'Letter', value: 'Letter' },
                  { label: 'Legal', value: 'Legal' },
                ]}
              />
              <Dropdown
                className="text-xs rounded-md px-2 py-1 ribbon-input"
                style={{ width: 90, background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)', height: 26 }}
                value={orientation}
                onChange={v => setOrientation(v as any)}
                options={[
                  { label: t('doc.portrait'), value: 'portrait' },
                  { label: t('doc.landscape'), value: 'landscape' },
                ]}
              />
            </div>
            <RibbonButton icon="📄" label={t('doc.margins')} onClick={async () => {
              const preset = await askText(t('doc.marginsPrompt') + ' (top,bottom,left,right cm)', '2.54,2.54,2.54,2.54')
              if (preset) {
                const parts = preset.split(',').map(s => parseFloat(s.trim()))
                if (parts.length === 4 && parts.every(v => !isNaN(v) && v > 0)) {
                  // cm → px (1cm ≈ 37.8px)
                  setDocMargins({ top: Math.round(parts[0] * 37.8), bottom: Math.round(parts[1] * 37.8), left: Math.round(parts[2] * 37.8), right: Math.round(parts[3] * 37.8) })
                }
              }
            }} title={t('doc.marginsTitle')} />
            <RibbonButton icon="ǁ" label={t('doc.columns')} onClick={async () => {
              const n = parseInt(await askText(t('doc.columnsPrompt'), '2') || '1')
              if (n > 0 && n <= 4) setDocColumns(n)
            }} title={t('doc.columnsTitle')} />
            <RibbonButton icon="🔢" label={t('doc.lineNumber')} onClick={() => setDocLineNumbers(!docLineNumbers)} active={docLineNumbers} title={t('doc.lineNumberTitle')} />
            <RibbonButton icon="📑" label={t('doc.pageBreakInsert')} onClick={() => exec('pageBreak')} title={t('doc.pageBreakInsertTitle')} />
          </RibbonGroup>
          {/* 页眉页脚 / 页码 */}
          <RibbonGroup label={t('doc.headerFooter')}>
            <RibbonButton icon="📄" label={t('doc.header')} active={!!docHeader} onClick={() => setShowHFDialog({ target: 'header' })} title={t('doc.headerTitle')} />
            <RibbonButton icon="📎" label={t('doc.footer')} active={!!docFooterHF.text} onClick={() => setShowHFDialog({ target: 'footer' })} title={t('doc.footerTitle')} />
            <RibbonButton icon="🔢" label={t('doc.pageNum')} onClick={() => setShowPageNumDialog(true)} active={!!pageNumber?.enabled} title={t('doc.pageNumTitle')} />
          </RibbonGroup>
          <RibbonGroup label="公文 GB/T 9704">
            <RibbonButton icon="📜" label="公文模板" onClick={() => {
              // 应用政府公文标准排版: 3号仿宋 + 固定28磅 + 首行缩进2字符
              setParaAttr('lineHeight', '28pt')
              setParaAttr('firstLine', 2)
              setParaAttr('align', 'justify')
            }} title="应用 GB/T 9704-2012 政府公文标准排版" />
            <RibbonButton icon="🇨" label="红头线" onClick={() => setParaAttr('border', activeAttrs.border === 'redBottom' ? '' : 'redBottom')} active={activeAttrs.border === 'redBottom'} title="红色分隔线" />
          </RibbonGroup>
        </>)}
        {ribbonTab === 'review' && (<>
          <RibbonGroup label={t('doc.proofing')}>
            <RibbonButton icon="🔍" label={t('doc.findReplace')} onClick={() => setSearchOpen(!searchOpen)} />
            {/* 形态3（wasm）：免字库设计 —— 拼写按钮隐藏（词典为 sqlite，wasm 构建不加载） */}
            {backend?.mode !== 'wasm' && (<RibbonButton icon={spellChecking ? '⏳' : spellErrors.length > 0 ? '❗' : '✓'} label={spellChecking ? (t('doc.spellChecking') || 'Checking…') : spellErrors.length > 0 ? `${t('doc.spell')}(${spellErrors.length})` : t('doc.spell')} onClick={() => {
              if (spellChecking) return
              if (spellErrors.length > 0) {
                // 跳到下一个拼写错误：优先用文档中带 spell-error 装饰的词，
                // 依次向后找第一个不在当前选区之前的（旧实现误用 searchPlugin 的
                // matches —— 拼写词不在查找匹配里，几乎永远弹“无错误”）。
                const v = viewRef.current; if (!v) return
                const words = spellErrors.map(e => e.word).filter(Boolean)
                let jumped = false
                const selTo = v.state.selection.to
                // 从当前光标之后找第一个仍存在于文档中的错误词
                for (const w of words) {
                  const lw = w.toLowerCase()
                  let hit: { from: number; to: number } | null = null
                  // descendants 回调 return false = 不深入子树；容器节点须 return true（见 __docJumpToWord 注释）
                  v.state.doc.descendants((node: any, pos: number) => {
                    if (hit) return false
                    if (!node.isText || !node.text) return true
                    const idx = node.text.toLowerCase().indexOf(lw)
                    if (idx >= 0 && pos + idx >= selTo) hit = { from: pos + idx, to: pos + idx + w.length }
                    return !hit
                  })
                  if (!hit) { // 光标后没有：允许从头找（wrap around）
                    v.state.doc.descendants((node: any, pos: number) => {
                      if (hit) return false
                      if (!node.isText || !node.text) return true
                      const idx = node.text.toLowerCase().indexOf(lw)
                      if (idx >= 0) hit = { from: pos + idx, to: pos + idx + w.length }
                      return !hit
                    })
                  }
                  if (hit) {
                    const h = hit as { from: number; to: number }
                    v.dispatch(v.state.tr
                      .setSelection(TextSelection.create(v.state.doc, h.from, h.to))
                      .scrollIntoView())
                    focusNoJump()
                    jumped = true
                    break
                  }
                }
                if (!jumped) alert(t('doc.spellNoErrors') || 'No spelling errors')
              } else {
                // round24：手动拼写检查 —— 点击后由 App 同步加载词典（首次数秒）并检查
                const v = viewRef.current; if (!v) return
                if (onManualSpellCheckRef.current) onManualSpellCheckRef.current(v.state.doc.textContent)
              }
            }} title={spellChecking ? (t('doc.spellChecking') || 'Checking…') : spellErrors.length > 0 ? (t('doc.spellJumpTitle') || 'Jump to next spelling error') : (t('doc.spellRunTitle') || 'Run spell check')} />
            )}
            <RibbonButton icon="🌐" label={t('doc.translate')} onClick={() => {
              const text = viewRef.current?.state.doc.textContent || ''
              if (text) window.open(`https://translate.google.com/?text=${encodeURIComponent(text.slice(0, 500))}`, '_blank')
            }} title={t('doc.translateTitle')} />
            <RibbonButton icon="🔊" label={t('doc.readAloud')} onClick={() => {
              const text = viewRef.current?.state.doc.textContent || ''
              if (text && 'speechSynthesis' in window) {
                const u = new SpeechSynthesisUtterance(text.slice(0, 1000))
                u.lang = 'zh-CN'
                speechSynthesis.speak(u)
              }
            }} title={t('doc.readAloudTitle')} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.revision')}>
            <RibbonButton icon="✏️" label={t('doc.revisionMode')} onClick={() => setTrackChanges(!trackChanges)} active={trackChanges} />
            <RibbonButton icon="💬" label={t('doc.annotation')} onClick={() => exec('comment')} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.changesNav')}>
            <RibbonButton icon="◀" label={t('doc.prevChange')} onClick={() => gotoChange(-1)} title={t('doc.prevChangeTitle')} />
            <RibbonButton icon="▶" label={t('doc.nextChange')} onClick={() => gotoChange(1)} title={t('doc.nextChangeTitle')} />
            <RibbonButton icon="✓" label={t('doc.accept')} onClick={acceptCurrent} title={t('doc.acceptTitle')} />
            <RibbonButton icon="✗" label={t('doc.reject')} onClick={rejectCurrent} title={t('doc.rejectTitle')} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.changesAll')}>
            <RibbonButton icon="📥" label={t('doc.acceptAll')} onClick={acceptAll} title={t('doc.acceptAllTitle')} />
            <RibbonButton icon="📤" label={t('doc.rejectAll')} onClick={rejectAll} title={t('doc.rejectAllTitle')} />
          </RibbonGroup>
          {/* MS Office 风格字数统计 (详细) */}
          <RibbonGroup label={t('doc.wordCount')}>
            <div className="flex flex-col items-center justify-center px-3 py-1 text-xs rounded-md" style={{ color: 'var(--color-text-muted)', background: 'var(--color-bg-alt)' }}>
              <div className="flex gap-3 items-baseline">
                <div className="text-center">
                  <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--color-primary)' }}>{viewRef.current?.state.doc.textContent.length || 0}</div>
                  <div style={{ fontSize: '9px' }}>{t('doc.chars')}</div>
                </div>
                <div className="text-center">
                  <div style={{ fontSize: '16px', fontWeight: 600, color: 'var(--color-text)' }}>{(viewRef.current?.state.doc.textContent || '').split(/\s+/).filter(Boolean).length}</div>
                  <div style={{ fontSize: '9px' }}>{t('doc.words')}</div>
                </div>
                <div className="text-center">
                  <div style={{ fontSize: '16px', fontWeight: 600, color: 'var(--color-text)' }}>{(viewRef.current?.state.doc.textContent || '').split(/[。！？.!?]+/).filter(Boolean).length}</div>
                  <div style={{ fontSize: '9px' }}>{t('doc.sentences')}</div>
                </div>
                <div className="text-center">
                  <div style={{ fontSize: '16px', fontWeight: 600, color: 'var(--color-text)' }}>{(viewRef.current?.state.doc.textContent || '').split(/\n+/).filter(Boolean).length}</div>
                  <div style={{ fontSize: '9px' }}>{t('doc.paragraphs')}</div>
                </div>
              </div>
            </div>
          </RibbonGroup>
          {/* 比较与保护 */}
          <RibbonGroup label={t('doc.compareProtect')}>
            <RibbonButton icon="⚖️" label={t('doc.compare')} onClick={runCompare} active={!!compareTarget} title={t('doc.compareTitle')} />
            <RibbonButton icon="🔒" label={t('doc.protect')} onClick={toggleProtect} active={protectedMode} title={protectedMode ? t('doc.protectOn') : t('doc.protectTitle')} />
          </RibbonGroup>
        </>)}

        {ribbonTab === 'view' && (<>
          <RibbonGroup label={t('doc.zoom')}>
            <RibbonButton icon="−" label={t('doc.zoomOut')} onClick={() => setZoom(Math.max(20, zoom - 10))} />
            <div className="flex flex-col items-center px-1">
              <input
                type="number"
                value={zoom}
                min={20}
                max={300}
                onChange={e => {
                  const v = parseInt(e.target.value) || 100
                  setZoom(Math.max(20, Math.min(300, v)))
                }}
                className="text-center text-xs rounded w-12 px-1 py-0.5"
                style={{ background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}
                title={t('doc.zoom')}
              />
              <span style={{ fontSize: '9px', color: 'var(--color-text-muted)' }}>%</span>
            </div>
            <RibbonButton icon="+" label={t('doc.zoomIn')} onClick={() => setZoom(Math.min(300, zoom + 10))} />
            <RibbonButton icon="▮" label="100%" onClick={() => setZoom(100)} />
          </RibbonGroup>
          <RibbonGroup label={tf('doc.macroGroup', '宏')}>
            <RibbonButton icon="⚙️" label={tf('doc.macro', '宏')} onClick={() => setMacroOpen(true)} title={tf('doc.macroTitle', '编辑并运行 JS 宏（自动化重复操作）')} />
          </RibbonGroup>
          {/* 背景色 / 护眼模式 */}
          <RibbonGroup label={t('doc.pageBg')}>
            <div className="relative">
              <button className="toolbar-btn" title={t('doc.pageBg')} type="button" style={{ width: 40, height: 32, background: bgColor }} onClick={() => openPanel('bgColor')} />
              {showBgColorPopup && (
                <div className="absolute top-full ribbon-popup" style={{ left: 0, right: 'auto', padding: '0.625rem', zIndex: 50 }}>
                  <div className="grid grid-cols-3 gap-1.5">
                    {[['#ffffff', t('doc.bgWhite')], ['#c7edcc', t('doc.bgEyeGreen')], ['#f5f5dc', t('doc.bgBeige')], ['#faf3e0', t('doc.bgCream')], ['#e8e8e8', t('doc.bgGray')], ['#fff5e6', t('doc.bgWarm')]].map(([c, n]) => (
                      <button key={c} onClick={() => { setBgColorPersist(c as string); setEyeCarePersist(c === '#c7edcc'); closeAllPanels() }} className="flex flex-col items-center gap-0.5 p-1 rounded transition-colors hover:bg-slate-100" title={n as string}>
                        <span className="w-7 h-7 rounded border" style={{ background: c, border: '1px solid var(--color-border)' }} />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <RibbonButton icon="👁" label={t('doc.eyeCare')} onClick={() => { const ec = !eyeCareMode; setEyeCarePersist(ec); setBgColorPersist(ec ? '#c7edcc' : '#ffffff') }} active={eyeCareMode} title={t('doc.eyeCareTitle')} />
          </RibbonGroup>
          {/* 显示编辑标记 (¶ 段落标记 / 分页符) */}
          <RibbonGroup label={t('doc.show')}>
            <RibbonButton icon="¶" label={t('doc.showMarks')} onClick={() => setShowMarksPersist(!showMarks)} active={showMarks} title={t('doc.showMarksTitle')} />
            <RibbonButton icon="📏" label={t('doc.ruler')} onClick={() => setShowRulerPersist(!showRuler)} active={showRuler} title={t('doc.rulerTitle')} />
            <RibbonButton icon="📐" label={t('doc.gridlines')} onClick={() => setShowGridlinesPersist(!showGridlines)} active={showGridlines} title={t('doc.gridlinesTitle')} />
            <RibbonButton icon="🗂" label={t('doc.navPane')} onClick={() => setShowNavPanePersist(!showNavPane)} active={showNavPane} title={t('doc.navPaneTitle')} />
          </RibbonGroup>
          {/* 窗口 */}
          <RibbonGroup label={t('doc.window')}>
            <RibbonButton icon="🪟" label={t('doc.newWindow')} onClick={() => { const go = (window as any).go?.main?.App; if (go?.NewWindow) go.NewWindow(); else if ((window as any).runtime?.WindowNew) (window as any).runtime.WindowNew() }} title={t('doc.newWindowTitle')} />
          </RibbonGroup>
          <RibbonGroup label={t('doc.preview')}><RibbonButton icon="🖨" label={t('doc.printPreview')} onClick={() => {
            // round56：打印选定区域 —— 打开前快照当前选区。用 ProseMirror 自身的
            // selection state（不随 DOM 焦点丢失；点按钮时 window.getSelection
            // 可能已折叠），slice 内容经 DOMSerializer 还原带格式 HTML 片段。
            let html: string | null = null
            try {
              const v = viewRef.current
              if (v) {
                const { from, to, empty } = v.state.selection
                if (!empty && to > from) {
                  const slice = v.state.doc.slice(from, to)
                  const frag = DOMSerializer.fromSchema(v.state.schema).serializeFragment(slice.content)
                  const wrap = window.document.createElement('div')
                  wrap.className = 'ProseMirror'
                  wrap.appendChild(frag)
                  html = wrap.innerHTML
                }
              }
            } catch { /* 选区快照失败不阻塞打印 */ }
            setPrintSelectionHTML(html)
            setPrintDialogOpen(true)
          }} data-testid="word-print-btn" /><RibbonButton icon="📄" label={t('view.multiPagePreview')} onClick={() => openPages()} data-testid="word-pages-btn" title={t('view.multiPagePreview')} /></RibbonGroup>
        </>)}
      </div>
      )}


      {/* Mini 浮动工具栏 — round17 移除：与选区/光标位置冲突，遮挡正文且干扰编辑
        *（用户主诉"太影响编辑了"）。加粗/斜体/字号/颜色等全部功能在 Ribbon 开始
        * 选项卡与右键菜单中均有入口，不受影响。 */}

      {/* 右键菜单 — 边界检测防止越界 */}
      {showContextMenu && (() => {
        const MENU_W = 180, MENU_H = 270
        const vw = window.innerWidth, vh = window.innerHeight
        let cx = contextMenuPos.x, cy = contextMenuPos.y
        if (cx + MENU_W > vw - 8) cx = Math.max(8, vw - MENU_W - 8)
        if (cy + MENU_H > vh - 8) cy = Math.max(8, vh - MENU_H - 8)
        return (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setShowContextMenu(false)} />
          <div className="fixed z-50 py-1.5 rounded-lg shadow-xl animate-fade-in" style={{ left: cx, top: cy, background: 'var(--color-surface)', border: '1px solid var(--color-border)', minWidth: 180 }}
          // 右键菜单项同样不夺走编辑器焦点：保持选区高亮与 CellSelection（对齐 MS Office）
          onMouseDown={(e: any) => { if (!(e.target as HTMLElement).closest?.('input, select, textarea')) e.preventDefault() }}>
            <button onClick={() => exec('undo')} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>↶ {t('doc.undo')}</button>
            <button onClick={() => exec('redo')} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>↷ {t('doc.redo')}</button>
            <div className="my-1 mx-3 h-px" style={{ background: 'var(--color-border)' }} />
            <button onClick={() => exec('cut')} disabled={!hasSelection()} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors disabled:opacity-40 disabled:cursor-not-allowed" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>✂ {t('doc.cut')}</button>
            <button onClick={() => exec('copy')} disabled={!hasSelection()} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors disabled:opacity-40 disabled:cursor-not-allowed" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>⧉ {t('doc.copy')}</button>
            <button onClick={() => exec('paste')} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>📋 {t('doc.paste')}</button>
            <div className="my-1 mx-3 h-px" style={{ background: 'var(--color-border)' }} />
            <button onClick={() => exec('bold')} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}><b>B</b> {t('doc.bold')}</button>
            <button onClick={() => exec('italic')} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}><i>I</i> {t('doc.italic')}</button>
            <button onClick={() => exec('underline')} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}><u>U</u> {t('doc.underline')}</button>
            <div className="my-1 mx-3 h-px" style={{ background: 'var(--color-border)' }} />
            <button onClick={() => { setSearchOpen(true); setShowContextMenu(false) }} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>🔍 {t('doc.findReplace')}</button>
            <button onClick={() => exec('comment')} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>💬 {t('doc.addComment')}</button>
            <button onClick={() => { setRibbonTab('insert'); setShowContextMenu(false) }} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>📊 {t('doc.insertTable')}</button>
            {contextMenuOnTextBox && (
              <>
                <div className="my-1 mx-3 h-px" style={{ background: 'var(--color-border)' }} />
                <button onClick={editTextBoxStyle} className="flex w-full items-center px-3 py-1.5 text-xs gap-3 transition-colors" style={{ color: 'var(--color-text)' }} onMouseEnter={e => e.currentTarget.style.background = 'var(--color-bg-alt)'} onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>🎨 {t('doc.editStyle')}</button>
              </>
            )}
          </div>
        </>
        )
      })()}

      {watermark && (<div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%) rotate(-30deg)', fontSize: '72px', color: 'rgba(0,0,0,0.08)', pointerEvents: 'none', zIndex: 5, whiteSpace: 'nowrap' }}>{watermark}</div>)}

      {/* 导航窗口 (Navigation Pane) */}
      {showNavPane && (
        <div className="flex-shrink-0 overflow-auto animate-fade-in" style={{ width: 200, background: 'var(--color-surface)', borderRight: '1px solid var(--color-border)', padding: '8px 12px' }}>
          <div className="text-xs font-medium mb-2" style={{ color: 'var(--color-text-muted)' }}>{t('doc.navPane') || '导航'}</div>
          {viewRef.current?.state.doc.content.firstChild ? (() => {
            const headings: { level: number; text: string; pos: number }[] = []
            viewRef.current.state.doc.descendants((node, pos) => {
              if (node.type.name === 'heading') {
                headings.push({ level: node.attrs.level, text: node.textContent, pos })
              }
            })
            if (headings.length === 0) return <div className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{t('doc.noHeadings') || '无标题'}</div>
            return headings.map((h, i) => (
              <div key={i} className="text-xs cursor-pointer hover:bg-slate-100 rounded px-1 py-0.5" style={{ marginLeft: (h.level - 1) * 12, color: 'var(--color-text-secondary)' }}
                onClick={() => {
                  const v = viewRef.current
                  if (!v) return
                  try {
                    v.dispatch(v.state.tr.setSelection(TextSelection.near(v.state.doc.resolve(h.pos))))
                  } catch { /* 空标题节点：仅滚动 */ }
                  focusNoJump()
                  let dom: HTMLElement | null = null
                  try { dom = v.nodeDOM(h.pos) as HTMLElement | null } catch { dom = null }
                  const bid = v.state.doc.nodeAt(h.pos)?.attrs?.id
                  if (!dom && bid) dom = v.dom.querySelector(`[data-block-id="${bid}"]`) as HTMLElement | null
                  dom?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                }}>
                {h.text || `(H${h.level})`}
              </div>
            ))
          })() : null}
        </div>
      )}

      <div style={{ flex: '1 1 auto', display: 'flex', minHeight: 0, flexDirection: compareTarget ? 'row' : 'column', position: 'relative' }}>
      {inTable && (
        <div className="px-3 py-1 flex items-center gap-1 animate-fade-in" style={{ position: 'absolute', left: 0, right: 0, top: 0, zIndex: 30, background: 'var(--color-primary-light)', borderBottom: '1px solid var(--color-border)' }}
          onMouseDown={(e: any) => { const t = e.target as HTMLElement; if (!t.closest?.('input, select, textarea')) e.preventDefault() }}>
          {/* 对齐 MS Office：点击表格工具栏不夺走编辑器焦点，保持 CellSelection */}
          <span className="text-xs font-medium px-2" style={{ color: 'var(--color-primary)' }}>{t('doc.tableTools')}</span>
          <button onClick={() => mergeCells(viewRef.current!.state, viewRef.current!.dispatch)} className="toolbar-btn" title={t('doc.merge')} type="button">⊟</button>
          <button onClick={() => splitCell(viewRef.current!.state, viewRef.current!.dispatch)} className="toolbar-btn" title={t('doc.split')} type="button">⊞</button>
          <div className="toolbar-divider" />
          <button onClick={() => addRowAfter(viewRef.current!.state, viewRef.current!.dispatch)} className="toolbar-btn" title={t('doc.addRow')} type="button">↧+</button>
          <button onClick={() => addColumnAfter(viewRef.current!.state, viewRef.current!.dispatch)} className="toolbar-btn" title={t('doc.addColumn')} type="button">↦+</button>
          <button onClick={() => deleteRow(viewRef.current!.state, viewRef.current!.dispatch)} className="toolbar-btn" title={t('doc.deleteRow')} type="button">↧✕</button>
          <button onClick={() => deleteColumn(viewRef.current!.state, viewRef.current!.dispatch)} className="toolbar-btn" title={t('doc.deleteColumn')} type="button">↦✕</button>
          <div className="toolbar-divider" />
          {/* 边框（对齐 MS Word）：预设菜单 + 线色 + 线宽，作用于选区（单格/多格/整行/整列） */}
          <div className="relative">
            {/* 打开菜单时快照当前 CellSelection（若在表格内）—— 菜单开着期间
                DOM 选区可能被 Chromium 回卷压塌，预设点击前用快照恢复 */}
            <button onMouseDown={(e) => e.preventDefault()} onClick={() => { const vv = viewRef.current; if (vv && vv.state.selection instanceof CellSelection) savedBorderSelRef.current = vv.state.selection; setShowTableBorderMenu(v => !v) }} className={`toolbar-btn ${showTableBorderMenu ? 'active' : ''}`}
              title={t('doc.tblBorders') || '边框'} type="button">▦</button>
            {showTableBorderMenu && (
              <>
                {/* round52（问题2）：遮罩/菜单全部改 mousedown 关闭 + preventDefault ——
                    旧版遮罩 onMouseDown 不阻止默认聚焦行为，菜单按钮走 onClick 但 mousedown
                    阶段浏览器已把焦点移到 body，WebView 环境下 DOM 选区被折叠，
                    DOMObserver 把 CellSelection 压塌成光标 —— 用户"选行后点边框按钮丢焦点"。
                    现统一：菜单内所有元素的 mousedown 均 preventDefault（点击不夺焦），
                    预设/色/宽修改直接作用于保留的 CellSelection。 */}
                <div className="fixed inset-0" style={{ zIndex: 90 }} onMouseDown={(e) => { e.preventDefault(); setShowTableBorderMenu(false) }} />
                <div className="absolute top-full left-0 mt-1 py-1.5 rounded-lg shadow-xl" style={{ zIndex: 95, background: 'var(--color-surface)', border: '1px solid var(--color-border)', width: 190 }}
                  onMouseDown={(e) => { const t = e.target as HTMLElement; if (!t.closest?.('input, select')) e.preventDefault() }}>
                  {([
                    ['all', t('doc.tblBorderAll') || '所有框线'],
                    ['outer', t('doc.tblBorderOuter') || '外侧框线'],
                    ['inner', t('doc.tblBorderInner') || '内部框线'],
                    ['none', t('doc.tblBorderNone') || '无框线'],
                    ['top', t('doc.tblBorderTop') || '上框线'],
                    ['bottom', t('doc.tblBorderBottom') || '下框线'],
                    ['left', t('doc.tblBorderLeft') || '左框线'],
                    ['right', t('doc.tblBorderRight') || '右框线'],
                    ['innerH', t('doc.tblBorderInnerH') || '内部横线'],
                    ['innerV', t('doc.tblBorderInnerV') || '内部竖线'],
                  ] as [string, string][]).map(([preset, label]) => (
                    <button key={preset} type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { const wn = Number(tableBorderWidthText); const v = ensureBorderSelection(); if (v) setCellBorders(v.state, v.dispatch, preset, { color: tableBorderColor, width: isNaN(wn) ? undefined : wn }); setShowTableBorderMenu(false) }}
                      className="flex w-full items-center px-3 py-1.5 text-xs transition-colors"
                      style={{ color: 'var(--color-text)' }}
                      onMouseEnter={e => { e.currentTarget.style.background = 'var(--color-bg-alt)' }}
                      onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}>{label}</button>
                  ))}
                  <div className="my-1 mx-3 h-px" style={{ background: 'var(--color-border)' }} />
                  {/* round70（问题2）：input[type=color] 在 Wails WebView2 点击不弹
                      系统取色器 → "线色按钮点击无效"。改自绘色板：预设色块 + hex 输入，
                      选色立即应用到当前选区。 */}
                  <div className="flex items-center gap-2 px-3 py-1.5">
                    <span className="text-xs flex-shrink-0" style={{ color: 'var(--color-text-muted)' }}>{t('doc.tblBorderLineColor') || '线色'}</span>
                    <div className="relative">
                      <button type="button" onClick={() => setShowTableBorderColorPicker(v => !v)}
                        className="w-7 h-6 rounded border cursor-pointer"
                        title={tableBorderColor}
                        style={{ background: tableBorderColor, borderColor: 'var(--color-border)' }} />
                      {showTableBorderColorPicker && (
                        <>
                          <div className="fixed inset-0" style={{ zIndex: 96 }} onMouseDown={() => setShowTableBorderColorPicker(false)} />
                          <div className="absolute top-full left-0 mt-1 p-2 rounded-lg shadow-xl" style={{ zIndex: 97, background: 'var(--color-surface)', border: '1px solid var(--color-border)', width: 168 }}>
                            <div className="grid grid-cols-6 gap-1.5">
                              {['#000000', '#333333', '#666666', '#999999', '#cbd5e1', '#ffffff',
                                '#dc2626', '#ea580c', '#d97706', '#16a34a', '#2563eb', '#7c3aed',
                                '#db2777', '#0f766e', '#65a30d', '#0284c7', '#9333ea', '#c2410c'].map(c => (
                                <button key={c} type="button" onClick={() => { setTableBorderColor(c); applyBorderStyleNow('color', c); setShowTableBorderColorPicker(false) }}
                                  className="w-6 h-6 rounded-md transition-transform hover:scale-110"
                                  style={{ background: c, border: '1px solid var(--color-border)' }} />
                              ))}
                            </div>
                            <div className="flex items-center gap-1.5 mt-2">
                              <input value={tableBorderColor.startsWith('#') ? tableBorderColor : '#' + tableBorderColor}
                                onChange={e => { const v = e.target.value.startsWith('#') ? e.target.value : '#' + e.target.value; setTableBorderColor(v) }}
                                onKeyDown={e => { if (e.key === 'Enter') { applyBorderStyleNow('color', tableBorderColor); setShowTableBorderColorPicker(false) } }}
                                placeholder="#000000"
                                className="text-xs px-1.5 py-1 rounded border flex-1 ribbon-input"
                                style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)', width: 86 }} />
                              <button type="button" onClick={() => { applyBorderStyleNow('color', tableBorderColor); setShowTableBorderColorPicker(false) }}
                                className="text-xs px-2 py-1 rounded border"
                                style={{ background: 'var(--color-primary)', color: 'white', borderColor: 'transparent' }}>{t('doc.ok') || '应用'}</button>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                  {/* round70（问题3）：线宽改可输入数字文本框（pt 支持小数），
                      回车/档位点击立即应用 —— 旧 select 不能输入、选择后也不立即生效。 */}
                  <div className="flex items-center gap-2 px-3 py-1.5">
                    <span className="text-xs flex-shrink-0" style={{ color: 'var(--color-text-muted)' }}>{t('doc.tblBorderLineWidth') || '线宽'}</span>
                    <div className="relative flex-1">
                      <input value={tableBorderWidthText}
                        onChange={e => setTableBorderWidthText(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') { const n = Number(tableBorderWidthText); if (!isNaN(n) && n >= 0) applyBorderStyleNow('width', n); (e.target as HTMLInputElement).blur() } }}
                        onBlur={() => { const n = Number(tableBorderWidthText); if (!isNaN(n) && n >= 0 && String(n) !== tableBorderWidthText) setTableBorderWidthText(String(n)) }}
                        placeholder="pt"
                        className="text-xs px-2 py-1 rounded border w-full ribbon-input"
                        style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }} />
                      <div className="flex gap-1 mt-1">
                        {['0.5', '1', '1.5', '2', '3'].map(w => (
                          <button key={w} type="button" onClick={() => { setTableBorderWidthText(w); applyBorderStyleNow('width', Number(w)) }}
                            className={`text-[10px] px-1.5 py-0.5 rounded border flex-1 ${tableBorderWidthText === w ? 'active' : ''}`}
                            style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }}>{w}</button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
          <div className="toolbar-divider" />
          <button onClick={() => setCellAlign(viewRef.current!.state, viewRef.current!.dispatch, 'left')} className="toolbar-btn" title={t('doc.alignLeft')} type="button"><IconAlignLeft /></button>
          <button onClick={() => setCellAlign(viewRef.current!.state, viewRef.current!.dispatch, 'center')} className="toolbar-btn" title={t('doc.alignCenter')} type="button"><IconAlignCenter /></button>
          <button onClick={() => setCellAlign(viewRef.current!.state, viewRef.current!.dispatch, 'right')} className="toolbar-btn" title={t('doc.alignRight')} type="button"><IconAlignRight /></button>
          <div className="toolbar-divider" />
          <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{t('doc.vAlign') || '垂直对齐'}:</span>
          <button onClick={() => setCellVAlign(viewRef.current!.state, viewRef.current!.dispatch, 'top')} className={`toolbar-btn ${cellVAlign === 'top' ? 'active' : ''}`} title={t('doc.vAlignTop') || '顶端对齐'} type="button"><IconVAlignTop /></button>
          <button onClick={() => setCellVAlign(viewRef.current!.state, viewRef.current!.dispatch, 'middle')} className={`toolbar-btn ${cellVAlign === 'middle' ? 'active' : ''}`} title={t('doc.vAlignMiddle') || '垂直居中'} type="button"><IconVAlignMiddle /></button>
          <button onClick={() => setCellVAlign(viewRef.current!.state, viewRef.current!.dispatch, 'bottom')} className={`toolbar-btn ${cellVAlign === 'bottom' ? 'active' : ''}`} title={t('doc.vAlignBottom') || '底端对齐'} type="button"><IconVAlignBottom /></button>
          <div className="toolbar-divider" />
          <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{t('doc.tableAlign') || '表格对齐'}:</span>
          <button onClick={() => exec('tableAlignLeft')} className="toolbar-btn" title={t('doc.tableAlignLeft') || '表格左对齐'} type="button">⟸</button>
          <button onClick={() => exec('tableAlignCenter')} className="toolbar-btn" title={t('doc.tableAlignCenter') || '表格居中'} type="button">⟺</button>
          <button onClick={() => exec('tableAlignRight')} className="toolbar-btn" title={t('doc.tableAlignRight') || '表格右对齐'} type="button">⟹</button>
          <div className="toolbar-divider" />
          {/* 自动调整（对齐 MS Word 表格工具「自动调整」）：根据内容/根据窗口/固定列宽 */}
          <div className="relative">
            <button onClick={() => setShowAutoFitMenu(v => !v)} className={`toolbar-btn ${showAutoFitMenu ? 'active' : ''}`}
              title={t('doc.tblAutoFit') || '自动调整'} type="button">⇔</button>
            {showAutoFitMenu && (
              <>
                <div className="fixed inset-0" style={{ zIndex: 90 }} onMouseDown={(e) => { e.preventDefault(); setShowAutoFitMenu(false) }} />
                <div className="absolute top-full left-0 mt-1 py-1.5 rounded-lg shadow-xl" style={{ zIndex: 95, background: 'var(--color-surface)', border: '1px solid var(--color-border)', width: 190 }}>
                  {([
                    ['content', t('doc.tblAutoFitContent') || '根据内容调整表格'],
                    ['window', t('doc.tblAutoFitWindow') || '根据窗口调整表格'],
                    ['fixed', t('doc.tblAutoFitFixed') || '固定列宽'],
                  ] as [string, string][]).map(([mode, label]) => (
                    <button key={mode} type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        const v = viewRef.current
                        if (v) {
                          const contentW = pageWidthPx - docMargins.left - docMargins.right
                          autoFitTable(v, mode as 'content' | 'window' | 'fixed', contentW)
                        }
                        setShowAutoFitMenu(false)
                      }}
                      className="flex w-full items-center px-3 py-1.5 text-xs transition-colors"
                      style={{ color: 'var(--color-text)' }}
                      onMouseEnter={e => { e.currentTarget.style.background = 'var(--color-bg-alt)' }}
                      onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}>{label}</button>
                  ))}
                </div>
              </>
            )}
          </div>

        </div>
      )}
      <div
        ref={leftScrollRef}
        onScroll={() => syncScroll('left')}
        className={`flex-1 overflow-auto ${showMarks ? 'show-edit-marks' : ''} ${(splitWindow || compareTarget) ? 'flex' : ''}`}
        style={{ background: 'var(--color-bg-alt)', position: 'relative', zIndex: 1, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', flex: compareTarget ? '1 1 50%' : '1 1 auto', minWidth: 0, borderRight: compareTarget ? '2px solid var(--color-border)' : 'none', overflowAnchor: 'none' }}
      >
      {/* 公网共享模式下的文档分享入口（右上角） */}
      {remoteShareEnabled && (
        <button
          onClick={openShare}
          data-testid="doc-share-btn"
          title={t('doc.share')}
          aria-label={t('doc.share')}
          className="flex items-center justify-center rounded-full transition-all hover:scale-105"
          style={{ position: 'absolute', top: 10, right: 16, zIndex: 40, width: 32, height: 32, background: 'var(--color-primary)', color: '#fff', boxShadow: '0 2px 10px rgba(15,23,42,0.25)', border: 'none', cursor: 'pointer' }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
            <path d="M8.6 10.7l6.8-4.4M8.6 13.3l6.8 4.4" />
          </svg>
        </button>
      )}
      <div
        ref={pageRef}
        className="mx-auto animate-fade-in"
        onDoubleClick={(e: any) => {
          if (mpCols > 1) return
          // 页间空白双击合并/分隔（对齐 MS Word）：
          // - 常规模式：双击两页之间的空白带（页 i 内容区底 → 页 i+1 内容区顶）收起页间空白；
          // - 收起模式：双击页界分隔线（±4px）恢复。
          // 纸页层被上层 pm-host 覆盖，无法用独立命中区，故在容器层按坐标判定。
          // 仅当点击落在空白带/分隔线上才生效 —— 文本块不会渲染在这些区域内，
          // 因此不会误伤正文双击（选词）行为。
          // round54：页底脚注区覆盖层（.doc-fn-overlay）位于页底边距带内 ——
          // 双击脚注行若落进空白带判定会触发「收起页间空白」，版面翻转、
          // 脚注行移位，双击编辑永远失败 —— 命中前先豁免。
          const t54 = e.target as HTMLElement
          if (t54 && t54.closest && t54.closest('.doc-fn-overlay, .sam-vruler')) return
          const pr = pageRef.current
          if (!pr) return
          const rect = pr.getBoundingClientRect()
          const z = zoom / 100
          // y = pm-host 顶坐标系（纸页层 rects[].top 同坐标系）：屏幕坐标 - pageRef 顶 - bodyTop
          const y = (e.clientY - rect.top) / z - bodyTop
          let hit = false
          if (whiteSpaceHidden) {
            // 收起模式：页 i>0 纸顶即页界分隔线（rects[i].top = marginTop + i*per）
            for (let i = 1; i < visibleRects.length; i++) {
              if (Math.abs(y - visibleRects[i].top) <= 4) { hit = true; break }
            }
            if (hit) { e.preventDefault(); e.stopPropagation(); setWhiteSpaceHidden(false) }
          } else if (visibleRects.length >= 2) {
            // 常规模式：空白带 = 页 i 内容区底（rects[i].top + marginTop + per）
            //          → 页 i+1 内容区顶（rects[i+1].top + marginTop）
            for (let i = 0; i < visibleRects.length - 1; i++) {
              const bandTop = visibleRects[i].top + docMargins.top + pageContentPerPage
              const bandBottom = visibleRects[i + 1].top + docMargins.top
              if (y >= bandTop && y <= bandBottom) { hit = true; break }
            }
            if (hit) { e.preventDefault(); e.stopPropagation(); setWhiteSpaceHidden(true) }
          }
        }}
        onMouseDown={(e: any) => {
          // 点击页面空白区（页边距 / 纸页正文下方空白 / 尾页下方）：把光标放到最近可输入位置，
          // 对齐 MS Word"点击页面任意空白处即可开始输入"（修复表格后无法输入新文本的一部分场景）。
          // ProseMirror 内容区与交互控件（标尺/文本框/按钮/页脚）不拦截。
          // round34：表格点击桥层（.pm-table-clickbridge，死区 workaround ——
          // 挂在 pm-host 的接收层）必须豁免 —— 它是 pageRef 后代，点击语义是
          // "表格内放 caret"，落到这里会被误判为空白区点击并 dispatch
          // setSelection(文档末尾)，把桥刚放好的 caret 打飞（r34_v11 栈追踪
          // 实锤 pos=9615 由此处写入；旧代理层靠 60ms 补刀压过它 ——
          // 「每次点击像刷新」的病根）。
          const v = viewRef.current
          if (!v) return
          const target = e.target as HTMLElement
          if (target.closest && target.closest('.ProseMirror, .text-box, button, input, select, textarea, [contenteditable], .sam-ruler, .sam-vruler, .comment-card, .pm-table-clickbridge, .pm-table-clickproxy, .tableWrapper, .doc-fn-overlay')) return
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
          const zoomRatio = zoom / 100
          const below = e.clientY > rect.top + (docMargins.top * zoomRatio)
          const endPos = v.state.doc.content.size
          try {
            const $pos = v.state.doc.resolve(below ? Math.max(0, endPos) : Math.min(1, endPos))
            const sel = TextSelection.near($pos, below ? -1 : 1)
            v.dispatch(v.state.tr.setSelection(sel).scrollIntoView())
            focusNoJump()
            e.preventDefault()
          } catch { /* 位置无效时忽略 */ }
        }}
        style={{
          position: 'relative',
          marginTop: '24px',
          marginBottom: '24px',
          borderRadius: '8px',
          background: 'transparent',
          width: mpCols > 1 ? mpGridW * (editZoom / 100) : pageWidthPx,
          minHeight: mpCols > 1 ? mpGridH * (editZoom / 100) : pageRefMinH * (editZoom / 100),
          overflow: 'visible',
        }}
      >
        {/* 缩放包裹层：仅对纸页与编辑器内容做视觉缩放，不改变布局尺寸，
            避免 CSS zoom 属性导致 ProseMirror 内容区域异常或 measure 循环。
            round26 关键修复：zoom=100% 时【不输出 transform】。恒等 scale(1)
            仍会创建合成层 + containing block，Chromium 在「滚动容器 + transform
            祖先 + 高内容」组合下合成器鼠标 hit-test 与主线程错位 —— 表格区域
            鼠标点击全部落空（点击无光标/无法编辑；触摸管线正常，故此前难定位）。
            仅在真正需要缩放（zoom≠100）时才挂 transform。 */}
        <div
          data-testid={mpCols > 1 ? 'word-mp-grid' : undefined}
          data-mp-cols={mpCols > 1 ? mpCols : undefined}
          style={{
            width: mpCols > 1 ? mpGridW : pageWidthPx,
            ...(mpCols > 1
              ? { transform: `scale(${editZoom / 100})`, transformOrigin: 'top left', height: mpGridH }
              : editZoom !== 100 ? { transform: `scale(${editZoom / 100})`, transformOrigin: 'top center' } : {}),
          }}
        >
        {/* 纸页背景层：每张纸依据分页引擎算出的实际内容位置绘制，与内容严格对齐 */}
        <div ref={sheetsLayerRef} style={{ position: 'absolute', inset: 0, zIndex: 0, pointerEvents: 'none' }}>
          {mpCols > 1 ? visibleRects.map((p, i) => {
            const row = Math.floor(i / mpCols), col = i % mpCols
            const isActive = i === mpActive
            const slice = isActive ? '' : (mpSlices[i] || '')
            return (
              <div key={`mp-${i}`} data-testid={`word-mp-page-${i}`}
                onMouseDown={(e) => onMpCloneMouseDown(e, i)}
                style={{
                  position: 'absolute', left: col * mpColStep, top: row * mpRowStep,
                  width: pageWidthPx, height: p.height || pageHeightPx, overflow: 'hidden',
                  background: bgColor, borderRadius: 8, boxShadow: '0 0 32px rgba(15, 23, 42, 0.06)',
                  pointerEvents: isActive ? 'none' : 'auto', cursor: isActive ? 'default' : 'text',
                }}>
                {slice ? (
                  <div className="ProseMirror pm-nocaret" style={{ position: 'absolute', left: 0, top: 0, width: pageWidthPx, height: p.height || pageHeightPx, margin: 0, padding: 0, overflow: 'hidden', background: 'transparent' }}
                    dangerouslySetInnerHTML={{ __html: slice }} />
                ) : null}
                {docFooterHF.text && !(pageNumber?.enabled && isFooterSameAsPageNumberTemplate(docFooterHF.text, pageNumber.format)) && (
                  <div style={{ position: 'absolute', bottom: Math.round(docMargins.bottom * 0.2), left: docMargins.left, right: docMargins.right, fontSize: docFooterHF.fontSize ? `${Math.max(9, Math.round(docFooterHF.fontSize * 1.333))}px` : '12px', fontFamily: docFooterHF.fontFamily || undefined, fontWeight: docFooterHF.bold ? 700 : 400, fontStyle: docFooterHF.italic ? 'italic' : undefined, color: docFooterHF.color ? `#${docFooterHF.color}` : 'var(--color-text-muted)', textAlign: (docFooterHF.align as any) || 'center', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', pointerEvents: 'none' }}>
                    {docFooterHF.text}
                  </div>
                )}
                {pageNumber?.enabled && (
                  <div style={{ position: 'absolute', bottom: Math.round(docMargins.bottom * 0.45) - 8, left: 0, width: pageWidthPx, textAlign: (pageNumber.align as any) || 'center', fontSize: `${((pageNumber.fontSize || 18) / 2)}px`, color: pageNumber.fontColor || 'var(--color-text-muted)', fontFamily: pageNumber.fontFamily || undefined, fontWeight: pageNumber.bold ? 700 : 400, fontStyle: pageNumber.italic ? 'italic' : 'normal', pointerEvents: 'none' }}>
                    {fillPageNumber(pageNumber.format, i + 1, visibleRects.length)}
                  </div>
                )}
              </div>
            )
          }) : visibleRects.map((p, i) => (
            <Fragment key={i}>
              <div className={(showGridlines ? 'page-grid ' : '') + 'pg-paper'} style={{ position: 'absolute', top: bodyTop + p.top, left: 0, width: pageWidthPx, height: p.height, backgroundColor: bgColor, boxShadow: '0 0 32px rgba(15, 23, 42, 0.06)', borderRadius: '8px' }}>
                {/* 文本输入区四角直角标记：仅“显示标记”时显示，标记“可输入内容的起始位置空间”——
                    即页边距之内的正文区域（可编辑文本区）的四个角。角标紧贴文本区边界，
                    让用户一眼看清正文从哪里开始、到哪里结束。
                    该纸页背景 div 的尺寸=整张纸（pageWidthPx × p.height），文本区起点在
                    docMargins.top/left 处，终点在右侧 docMargins.right、底部 docMargins.bottom 处，
                    因此角标需以页边距为偏移定位到文本区四角（而非整张纸四角）。 */}
                {showMarks && (() => {
                  const size = 16
                  const cornerColor = '#5b9bd5' // Word 风格蓝灰，与页面边界一致
                  const mt = docMargins.top
                  const mb = docMargins.bottom
                  const ml = docMargins.left
                  const mr = docMargins.right
                  return (
                    <Fragment>
                      <span style={{ position: 'absolute', top: mt, left: ml, width: size, height: size, borderTop: `2px solid ${cornerColor}`, borderLeft: `2px solid ${cornerColor}`, pointerEvents: 'none' }} />
                      <span style={{ position: 'absolute', top: mt, right: mr, width: size, height: size, borderTop: `2px solid ${cornerColor}`, borderRight: `2px solid ${cornerColor}`, pointerEvents: 'none' }} />
                      <span style={{ position: 'absolute', bottom: mb, left: ml, width: size, height: size, borderBottom: `2px solid ${cornerColor}`, borderLeft: `2px solid ${cornerColor}`, pointerEvents: 'none' }} />
                      <span style={{ position: 'absolute', bottom: mb, right: mr, width: size, height: size, borderBottom: `2px solid ${cornerColor}`, borderRight: `2px solid ${cornerColor}`, pointerEvents: 'none' }} />
                    </Fragment>
                  )
                })()}
              </div>
              {/* 收起页间空白：页界分隔线（MS Word 样式细蓝线），双击恢复页间空白
                  （命中判定由 pageRef 的 onDoubleClick 统一处理，此层仅负责绘制） */}
              {whiteSpaceHidden && i > 0 && (
                <div style={{
                  position: 'absolute',
                  top: bodyTop + p.top,
                  left: 0,
                  width: pageWidthPx,
                  height: 1,
                  background: '#93b8dc',
                  pointerEvents: 'none',
                }} />
              )}
              {/* 每页底部页脚（富文本，解析自 docx footerN.xml / 可编辑；点击弹页脚编辑对话框）
                  （收起页间空白时隐藏：页脚位于被折叠的下边距区内） */}
              {/* r44：历史文件防御 —— v0.7.25 保存的文档页码域两侧文本被误收为
                  footer.text（如「第 页」），与 pageNumber 并存导致双行页脚。
                  判定同源（去 {n}/{total} 后与 footer.text 一致）则跳过文字行。 */}
              {docFooterHF.text && !(pageNumber?.enabled && isFooterSameAsPageNumberTemplate(docFooterHF.text, pageNumber.format)) && !whiteSpaceHidden && (
                <div
                  onClick={() => setShowHFDialog({ target: 'footer' })}
                  title={t('doc.footerTitle')}
                  style={{
                    position: 'absolute',
                    top: bodyTop + p.top + p.height - Math.round(docMargins.bottom * 0.8),
                    left: docMargins.left,
                    right: docMargins.right,
                    fontSize: docFooterHF.fontSize ? `${Math.max(9, Math.round(docFooterHF.fontSize * 1.333))}px` : '12px',
                    fontFamily: docFooterHF.fontFamily || undefined,
                    fontWeight: docFooterHF.bold ? 700 : 400,
                    fontStyle: docFooterHF.italic ? 'italic' : undefined,
                    color: docFooterHF.color ? `#${docFooterHF.color}` : 'var(--color-text-muted)',
                    textAlign: (docFooterHF.align as any) || 'center',
                    cursor: 'pointer',
                    pointerEvents: 'auto',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}>
                  {docFooterHF.text}
                </div>
              )}
              {/* 每页底部页码（预览）：按真实页码填充模板（收起页间空白时隐藏） */}
              {pageNumber?.enabled && !whiteSpaceHidden && (
                <div style={{
                  position: 'absolute',
                  top: bodyTop + p.top + p.height - Math.round(docMargins.bottom * 0.55) - 8,
                  left: 0,
                  width: pageWidthPx,
                  textAlign: (pageNumber.align as any) || 'center',
                  fontSize: `${((pageNumber.fontSize || 18) / 2)}px`,
                  color: pageNumber.fontColor || 'var(--color-text-muted)',
                  fontFamily: pageNumber.fontFamily || undefined,
                  fontWeight: pageNumber.bold ? 700 : 400,
                  fontStyle: pageNumber.italic ? 'italic' : 'normal',
                  pointerEvents: 'none',
                }}>
                  {fillPageNumber(pageNumber.format, i + 1, visibleRects.length)}
                </div>
              )}
            </Fragment>
          ))}
        </div>
        {/* round54（用户报告：Word 脚注无法编辑）：页底脚注区独立覆盖层。
            之前脚注区在纸页层（zIndex 0），正文包装层 zIndex 1 —— 跨页大表的
            元素盒（table.pm-table 纵贯页底边距区）盖在脚注行上方，双击/复制/
            删除事件全部落在表格元素上，脚注行永远收不到。现提到 zIndex 2
            （正文之上），容器 pointerEvents:none、脚注盒自身 auto ——
            不挡正文编辑，仅脚注行可交互。.doc-fn-overlay 同时被 pageRef 的
            onMouseDown/onDoubleClick 豁免（否则空白区点击会打飞选区、双击会
            误触发「收起页间空白」翻转版面）。 */}
        <div className="doc-fn-overlay" style={{ position: 'absolute', inset: 0, zIndex: 2, pointerEvents: 'none', display: mpCols > 1 ? 'none' : undefined }}>
          {visibleRects.map((p, i) => (footnotesByPage[i] || []).length > 0 && (
            <div key={`fnpg${i}`} style={{ position: 'absolute', top: bodyTop + p.top, left: 0, width: pageWidthPx, height: p.height, pointerEvents: 'none' }}>
              {/* 每页脚注区：脚注文本显示在引用所在页底部，而非文档末尾。
                  收起页间空白时不再整区隐藏 —— 折叠的是页【间】空白（上下边距区），
                  页底脚注区属于当前页内容，隐藏会让所有脚注凭空消失（用户报告：
                  双击合并跨页后脚注看不见）。改为跟随显示，仅位置贴纸底。 */}
              <div style={{
                position: 'absolute',
                left: docMargins.left,
                right: docMargins.right,
                bottom: whiteSpaceHidden ? 4 : docMargins.bottom,
                borderTop: '1px solid var(--color-border)',
                padding: '4px 0',
                fontSize: '0.82em',
                lineHeight: 1.5,
                color: 'var(--color-text-muted)',
                // 背景透明：护眼色/背景色由纸页层提供，不再被白色遮住（修复护眼模式下页脚区发白）
                background: 'transparent',
                pointerEvents: 'auto',
              }}>
                {(footnotesByPage[i] || []).map((f) => (
                  <div key={f.sectionPos} style={{ display: 'flex', alignItems: 'flex-start', gap: '4px', margin: '2px 0' }}
                       onDoubleClick={(e) => { e.stopPropagation(); editFootnote(f) }} onClick={(e) => e.stopPropagation()}
                       title={t('doc.prompt.footnote') || '双击编辑脚注'}>
                    <span style={{ flex: 1, wordBreak: 'break-word', fontWeight: f.bold ? 700 : undefined, fontStyle: f.italic ? 'italic' : undefined, textDecoration: f.underline ? 'underline' : undefined, fontSize: f.fontSize ? `${f.fontSize}pt` : undefined, color: f.color ? `#${String(f.color).replace('#', '')}` : undefined }}>
                      <span style={{ color: '#4f46e5', marginRight: '4px', fontSize: '0.92em' }}>{f.num}.</span>{f.text || ' '}
                    </span>
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={(e) => { e.stopPropagation(); copyFootnote(f) }}
                            style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--color-text-muted)', fontSize: '12px', lineHeight: 1, padding: '0 4px' }}
                            title="复制脚注">复制</button>
                    <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={(e) => { e.stopPropagation(); deleteFootnote(f) }}
                            style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--color-text-muted)', fontSize: '14px', lineHeight: 1, padding: '0 4px' }}
                            title="删除脚注">×</button>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div style={{ position: mpCols > 1 ? 'absolute' : 'relative', left: mpCols > 1 ? 0 : undefined, top: mpCols > 1 ? 0 : undefined, width: mpCols > 1 ? mpGridW : undefined, height: mpCols > 1 ? mpGridH : undefined, zIndex: 1, pointerEvents: mpCols > 1 ? 'none' : undefined }}>
          {/* 水平标尺（Word 风格：厘米刻度 + 页边距 + 可拖拽缩进滑块）。
              加常量 key 固定身份：本节点同为 ProseMirror 宿主容器的前置兄弟，
              切换标尺时不得让后续兄弟发生跨位置 reconcile。 */}
          {showRuler && mpCols < 2 && (
            <Ruler
              key="doc-ruler"
              width={pageWidthPx}
              marginLeft={docMargins.left}
              marginRight={docMargins.right}
              indents={{
                indentLeft: Number(activeAttrs.indentLeft) || 0,
                indentRight: Number(activeAttrs.indentRight) || 0,
                firstLine: Number(activeAttrs.firstLine) || 0,
                hanging: Number(activeAttrs.hanging) || 0,
              }}
              onChange={(next: Partial<import('../../components/Ruler').RulerIndents>) => {
                if (next.indentLeft !== undefined) setParaAttr('indentLeft', next.indentLeft)
                if (next.indentRight !== undefined) setParaAttr('indentRight', next.indentRight)
                if (next.firstLine !== undefined) setParaAttr('firstLine', next.firstLine)
                if (next.hanging !== undefined) setParaAttr('hanging', next.hanging)
              }}
            />
          )}
          {/* 页眉。
              必须常驻渲染（用 display 控制显隐）而非 `{cond && ...}`：本节点是下方 ProseMirror
              宿主容器的前置兄弟，一旦条件挂载/卸载就会改变宿主容器在 children 中的下标，
              触发 React 跨位置 reconcile，对 ProseMirror 自持的 DOM 调用 removeChild 导致崩溃。
              注意原实现的外层条件里含 docLineNumbers —— 切换「行号」会让本节点整体增删，
              正是 removeChild 崩溃的触发源之一。 */}
          <div
            key="doc-header"
            onClick={() => setShowHFDialog({ target: 'header' })}
            title={t('doc.headerTitle')}
            style={{
              padding: `${Math.round(docMargins.top * 0.3)}px ${docMargins.right}px ${docMargins.top * 0.3}px ${docMargins.left}px`,
              borderBottom: '1px solid var(--color-border)',
              fontSize: docHeaderFmt.fontSize ? `${Math.max(9, Math.round(docHeaderFmt.fontSize * 1.333))}px` : '12px',
              fontFamily: docHeaderFmt.fontFamily || undefined,
              fontWeight: docHeaderFmt.bold ? 700 : 400,
              fontStyle: docHeaderFmt.italic ? 'italic' : undefined,
              color: docHeaderFmt.color ? `#${docHeaderFmt.color}` : 'var(--color-text-muted)',
              textAlign: (docHeaderFmt.align as any) || 'center',
              cursor: 'pointer',
              minHeight: docHeader ? 'auto' : '0',
              display: docHeader && mpCols < 2 ? 'block' : 'none',
            }}>
            {docHeader}
          </div>
          {/* 编辑器主体 — 应用页边距 + 分栏 */}
          <div ref={mpWindowRef} data-testid={mpCols > 1 ? 'word-mp-active' : undefined} data-mp-page={mpCols > 1 ? mpActive : undefined}
            style={mpCols > 1 ? {
              position: 'absolute',
              left: (mpActive % mpCols) * mpColStep,
              top: Math.floor(mpActive / mpCols) * mpRowStep,
              width: pageWidthPx,
              height: visibleRects[mpActive]?.height || pageHeightPx,
              overflow: 'hidden',
              display: 'block',
              pointerEvents: 'auto',
              zIndex: 2,
              background: bgColor,
              borderRadius: 8,
            } : { position: 'relative', display: 'flex', flex: 1 }}>
            {/* 行号层。
                该层是 ProseMirror 宿主容器的兄弟节点，且它是绝对定位的纯装饰层。
                此处必须用「常驻 + key + display 切换」而不是 `{cond && ...}` 条件渲染：
                条件渲染会让宿主容器在父节点 children 数组中的下标发生变化，触发 React 跨位置
                reconcile / commitDeletion，进而对 ProseMirror 已接管的 DOM 调用 removeChild 而崩溃。 */}
            <div
              key="line-numbers"
              style={{
                display: docLineNumbers && mpCols < 2 ? 'block' : 'none',
                position: 'absolute',
                left: 0,
                top: 0,
                bottom: 0,
                width: '40px',
                borderRight: '1px solid var(--color-border)',
                padding: `${docMargins.top}px 4px`,
                fontSize: '11px',
                color: 'var(--color-text-muted)',
                textAlign: 'right',
                lineHeight: '1.8',
                userSelect: 'none',
                zIndex: 2,
              }}>
              {docLineNumbers && Array.from({ length: Math.max(pmBlockCount, 1) }, (_, i) => (
                <div key={i} style={{ minHeight: '1.8em' }}>{i + 1}</div>
              ))}
            </div>
            {/* ProseMirror 宿主容器。
                关键：该 div 内部的 DOM 完全由 ProseMirror 拥有（EditorView 会在其中注入并持续增删
                .ProseMirror 子树）。React 绝不能参与该子树的 reconcile，否则在兄弟节点条件渲染
                （如行号层 docLineNumbers、页底脚注兜底区）挂载/卸载引发的 commitDeletion 递归中，
                React 会按自己过时的 fiber 记录对已被 ProseMirror 替换的节点调用 removeChild，
                抛出 "Failed to execute 'removeChild' on 'Node'"。
                因此：
                1) key 固定为常量 'pm-host'，保证 React 永远把它识别为同一元素、不跨兄弟位置复用；
                2) 始终渲染 children={undefined} 且不放任何 JSX 子节点，React 视其为空宿主，
                   不会尝试卸载 ProseMirror 注入的子树。 */}
            <div
              key="pm-host"
              ref={editorRef as any}
              suppressHydrationWarning
              style={{
                width: '100%',
                margin: '0 auto',
                padding: `${docMargins.top}px ${docMargins.right}px ${docMargins.bottom}px ${docMargins.left}px`,
                columnCount: docColumns > 1 ? docColumns : undefined,
                columnGap: docColumns > 1 ? '32px' : undefined,
                columnRule: docColumns > 1 ? '1px solid var(--color-border)' : undefined,
                background: 'transparent',
                minHeight: mpCols > 1 ? undefined : '100%',
                position: 'relative',
                ...(mpCols > 1 ? { transform: `translateY(${-(visibleRects[mpActive]?.top || 0)}px)` } : {}),
              }}
              className={`${showRuler ? 'show-ruler' : ''} ${showGridlines ? 'show-gridlines' : ''} ${eyeCareMode ? 'eye-care-mode' : ''} ${showMarks ? 'show-marks' : ''}`}
            />
          </div>
          {/* 页底脚注区兜底：分页引擎尚未回报页码时（首帧）仍统一显示在页底，避免闪烁丢失 */}
          {blockPages.length === 0 && footnotes.length > 0 && (
            <div style={{
              borderTop: '1px solid var(--color-border)',
              padding: `${Math.round(docMargins.bottom * 0.3)}px ${docMargins.right}px ${Math.round(docMargins.bottom * 0.3)}px ${docMargins.left}px`,
              fontSize: '0.82em',
              color: 'var(--color-text-muted)',
              background: bgColor,
              display: mpCols > 1 ? 'none' : undefined,
            }}>
              {footnotes.map((f) => (
                <div key={f.sectionPos} style={{ display: 'flex', alignItems: 'flex-start', gap: '4px', margin: '2px 0' }}
                     onDoubleClick={(e) => { e.stopPropagation(); editFootnote(f) }} onClick={(e) => e.stopPropagation()}
                     title={t('doc.prompt.footnote') || '双击编辑脚注'}>
                  <span style={{ flex: 1, wordBreak: 'break-word', lineHeight: 1.5, fontWeight: f.bold ? 700 : undefined, fontStyle: f.italic ? 'italic' : undefined, textDecoration: f.underline ? 'underline' : undefined, fontSize: f.fontSize ? `${f.fontSize}pt` : undefined, color: f.color ? `#${String(f.color).replace('#', '')}` : undefined }}>
                    <span style={{ color: '#4f46e5', marginRight: '4px', fontSize: '0.92em' }}>{f.num}.</span>{f.text || ' '}
                  </span>
                  <button type="button" onClick={(e) => { e.stopPropagation(); copyFootnote(f) }}
                          style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--color-text-muted)', fontSize: '12px', lineHeight: 1, padding: '0 4px' }}
                          title="复制脚注">复制</button>
                  <button type="button" onClick={(e) => { e.stopPropagation(); deleteFootnote(f) }}
                          style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--color-text-muted)', fontSize: '14px', lineHeight: 1, padding: '0 4px' }}
                          title="删除脚注">×</button>
                </div>
              ))}
            </div>
          )}
          {/* 页脚（每页真实页码由纸页层按页码渲染，见上方 sheetsLayerRef 层） */}
        </div>

        {/* 垂直标尺（对齐 MS Word）：每页左侧贴一条，厘米刻度 + 上下页边距灰带，
            拖动边界即改页边距。与水平标尺同一个「标尺」开关控制（Word 也是单开关）。
            绝对定位、不进入文档流，也不碰 ProseMirror 宿主容器的兄弟位置 ——
            避免条件渲染引发的跨位置 reconcile（见 pm-host 注释）。 */}
        {showRuler && mpCols < 2 && visibleRects.map((p, i) => (
          <div
            key={`doc-vruler-${i}`}
            style={{
              position: 'absolute',
              left: -26,
              top: bodyTop + p.top,
              width: 18,
              height: p.height,
              zIndex: 3,
            }}
          >
            <VerticalRuler
              height={p.height}
              marginTop={docMargins.top}
              marginBottom={docMargins.bottom}
              scale={zoom / 100}
              onChange={(next: { top?: number; bottom?: number }) =>
                setDocMargins((m) => ({
                  ...m,
                  ...(next.top !== undefined ? { top: next.top } : null),
                  ...(next.bottom !== undefined ? { bottom: next.bottom } : null),
                }))
              }
            />
          </div>
        ))}
        </div>
        </div>

        {/* round35：批注连线层（sticky 覆盖层，不随滚动平移；锚点/卡片端点均用
            视口 rect 实时换算，滚动/布局变化由 rAF 重算）。横跨正文右缘 → 批注面板左缘，
            pointerEvents:none 不挡正文编辑。zIndex 高于纸页与内容，低于弹出层。 */}
        {comments.length > 0 && (
          <svg
            className="comment-links-layer"
            style={{ position: 'sticky', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 30, alignSelf: 'flex-start', order: -1, marginLeft: '-100%', flexBasis: '100%' } as any}
          >
            {commentLinks.map(l => {
              const isActive = activeComment === l.id
              const color = isActive ? '#4f46e5' : '#94a3b8'
              // 斜线起点（锚点）→ 终点（卡片左缘中点）；激活时加粗
              return (
                <g key={l.id}>
                  <path
                    d={`M ${l.x1} ${l.y1} L ${l.x2} ${l.y2}`}
                    stroke={color}
                    strokeWidth={isActive ? 1.6 : 1}
                    strokeDasharray={isActive ? undefined : '3 3'}
                    fill="none"
                    opacity={isActive ? 0.95 : 0.6}
                  />
                  {/* 卡片端小圆点：连线落点标记 */}
                  <circle cx={l.x2} cy={l.y2} r={isActive ? 3 : 2.2} fill={color} opacity={isActive ? 0.95 : 0.6} />
                </g>
              )
            })}
          </svg>
        )}

        {/* 右侧批注栏（对齐 MS Word 审阅窗格：批注卡片显示在正文右侧，与批注锚点对应）。
            round35：卡片改为面板内绝对定位（top 由布局阶段对齐锚点并防重叠计算），
            并新增连线层把卡片与正文锚点连起来（用户反馈"缺少连接线"）。
            round38：minHeight 撑高已移除 —— 面板高度=可视高（sticky 视口），
            卡片随锚点定位（可能落在面板外被 overflow 剪切），面板自身不再滚动。 */}
        {comments.length > 0 && (
          <div
            className="comments-pane"
            style={{
              width: 240,
              flexShrink: 0,
              borderLeft: '1px solid var(--color-border)',
              background: 'var(--color-surface)',
              overflowY: 'hidden',
              padding: '12px 10px',
              position: 'sticky',
              top: 0,
              alignSelf: 'flex-start',
              height: '100%',
              maxHeight: '100%',
            }}
          >
            <div className="comments-pane-header">{t('doc.comments') || '批注'} ({comments.length})</div>
            {comments.map(c => {
              const layout = commentCardsLayout[c.id]
              const isActive = activeComment === c.id
              const isEditing = editingComment === c.id
              return (
                <div
                  key={c.id}
                  id={`comment-card-${c.id}`}
                  className={`comment-card ${isActive ? 'active' : ''}`}
                  style={{ position: 'absolute', left: 10, right: 10, top: layout ? layout.top : -9999, visibility: layout ? 'visible' : 'hidden', padding: '8px 10px', borderRadius: '6px', border: `1px solid ${isActive ? '#4f46e5' : 'var(--color-border)'}`, background: isActive ? 'var(--color-bg-alt)' : 'var(--color-surface)' }}
                  onClick={() => { setActiveComment(c.id); const v = viewRef.current; if (v) { const node = v.state.doc.nodeAt(c.pos); if (node && node.type.name === 'comment_mark') { const from = c.pos, to = c.pos + node.nodeSize; v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, from, to))); focusNoJump() } } }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                    <span style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-muted)' }}>{c.author}</span>
                    <div style={{ display: 'flex', gap: '4px' }}>
                      <button type="button" className="comment-action" title={t('doc.editComment') || '编辑'} onClick={(e) => { e.stopPropagation(); setEditingComment(c.id) }}>✎</button>
                      <button type="button" className="comment-action" title={t('doc.deleteComment') || '删除'} onClick={(e) => { e.stopPropagation(); deleteComment(c.id) }}>×</button>
                    </div>
                  </div>
                  {isEditing ? (
                    <textarea
                      autoFocus
                      defaultValue={c.text}
                      className="comment-edit-input"
                      style={{ width: '100%', minHeight: '56px', fontSize: '12px', resize: 'vertical', borderRadius: '4px', border: '1px solid var(--color-border)', padding: '4px 6px', background: 'var(--color-bg)', color: 'var(--color-text)' }}
                      onBlur={(e) => { editComment(c.id); setEditingComment(null) }}
                      onKeyDown={(e) => { if (e.key === 'Escape') { setEditingComment(null) } }}
                    />
                  ) : (
                    <div style={{ fontSize: '12px', lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--color-text)' }}>{c.text}</div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 并排对比：右侧只读视图（独立滚动 + 同步滚动 + 差异高亮） */}
      {compareTarget && (
        <div style={{ flex: '1 1 50%', minWidth: 0, display: 'flex', flexDirection: 'column', background: 'var(--color-bg-alt)' }}>
          <div className="flex items-center justify-between px-3 py-1.5 text-xs" style={{ borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-secondary)', background: 'var(--color-surface)' }}>
            <span className="flex items-center gap-2">
              <span style={{ fontWeight: 600 }}>{t('doc.compareWith') || '对比:'}</span>
              <span className="truncate max-w-[200px]">{compareTarget.name}</span>
            </span>
            <span className="flex items-center gap-3">
              <span className="flex items-center gap-1"><span style={{ width: 10, height: 10, background: 'rgba(16,185,129,0.35)', border: '1px solid #10b981', display: 'inline-block', borderRadius: 2 }} /> {t('doc.diffAdd') || '新增'}</span>
              <span className="flex items-center gap-1"><span style={{ width: 10, height: 10, background: 'rgba(239,68,68,0.30)', border: '1px solid #ef4444', display: 'inline-block', borderRadius: 2 }} /> {t('doc.diffDel') || '删除'}</span>
              <button className="px-2 py-0.5 rounded hover:bg-slate-100" onClick={() => setCompareTarget(null)} title={t('doc.close')}>✕</button>
            </span>
          </div>
          <div
            ref={compareRef}
            onScroll={() => syncScroll('right')}
            className={`flex-1 overflow-auto ${showMarks ? 'show-edit-marks' : ''}`}
            style={{ position: 'relative', zIndex: 1, overflowAnchor: 'none' }}
          />
        </div>
      )}
      </div>

      {/* 页码设置对话框 */}
      {showPageNumDialog && (
        <PageNumberDialog
          value={pageNumber}
          onClose={() => setShowPageNumDialog(false)}
          onSave={(pn) => { setPageNumber(pn); setShowPageNumDialog(false); emitDoc(pn) }}
        />
      )}
      {/* 脚注内容编辑弹窗：替代 window.prompt（桌面 WebView 对 JS 原生对话框支持不可靠） */}
      {footnoteEdit && (
        <div className="modal-overlay" onMouseDown={() => setFootnoteEdit(null)}>
          <div className="modal" onMouseDown={(e) => e.stopPropagation()} style={{ width: 460 }}>
            <div className="modal-title">{(t('doc.prompt.footnote') || '编辑脚注内容：').replace(/[:：]\s*$/, '')} #{footnoteEdit.num}</div>
            <textarea
              autoFocus
              value={footnoteEdit.text}
              onChange={(e) => setFootnoteEdit({ ...footnoteEdit, text: e.target.value })}
              rows={4}
              className="text-xs px-2 py-1 rounded border w-full"
              style={{
                background: 'var(--color-bg-alt)',
                color: footnoteEdit.color ? `#${String(footnoteEdit.color).replace('#', '')}` : 'var(--color-text)',
                borderColor: 'var(--color-border)',
                fontWeight: footnoteEdit.bold ? 700 : 400,
                fontStyle: footnoteEdit.italic ? 'italic' : undefined,
                textDecoration: footnoteEdit.underline ? 'underline' : undefined,
                fontSize: footnoteEdit.fontSize ? `${footnoteEdit.fontSize}pt` : undefined,
              }}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) saveFootnoteEdit() }}
            />
            {/* round55：脚注样式编辑 —— 粗/斜/下划线 + 字号 + 颜色，随文本实时预览。
                样式随 footnote_item attrs 持久化，docx 往返（footnotes.xml w:rPr）保真。 */}
            <div className="flex items-center gap-1.5 mt-2 flex-wrap" data-testid="fn-style-bar">
              <button type="button" onClick={() => setFootnoteEdit({ ...footnoteEdit, bold: !footnoteEdit.bold })}
                className="btn btn-sm px-2.5 py-1 font-bold" style={{ background: footnoteEdit.bold ? 'var(--color-primary)' : 'var(--color-bg-alt)', color: footnoteEdit.bold ? '#fff' : 'var(--color-text)' }}
                title={t('doc.bold') || '加粗'}>B</button>
              <button type="button" onClick={() => setFootnoteEdit({ ...footnoteEdit, italic: !footnoteEdit.italic })}
                className="btn btn-sm px-2.5 py-1 italic" style={{ background: footnoteEdit.italic ? 'var(--color-primary)' : 'var(--color-bg-alt)', color: footnoteEdit.italic ? '#fff' : 'var(--color-text)' }}
                title={t('doc.italic') || '斜体'}>I</button>
              <button type="button" onClick={() => setFootnoteEdit({ ...footnoteEdit, underline: !footnoteEdit.underline })}
                className="btn btn-sm px-2.5 py-1 underline" style={{ background: footnoteEdit.underline ? 'var(--color-primary)' : 'var(--color-bg-alt)', color: footnoteEdit.underline ? '#fff' : 'var(--color-text)' }}
                title={t('doc.underline') || '下划线'}>U</button>
              <span style={{ width: 8 }} />
              <label className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{t('doc.fontSizeLabel') || '字号'}</label>
              <input type="number" min={6} max={72} value={footnoteEdit.fontSize || ''} placeholder="9"
                onChange={(e) => setFootnoteEdit({ ...footnoteEdit, fontSize: Math.max(6, Math.min(72, parseInt(e.target.value) || 0)) })}
                className="w-14 text-xs text-center rounded border px-1 py-1"
                style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)', borderColor: 'var(--color-border)' }} />
              <span style={{ width: 8 }} />
              <label className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{t('doc.colorLabel') || '颜色'}</label>
              <input type="color" value={`#${String(footnoteEdit.color || '1f2937').replace('#', '')}`}
                onChange={(e) => setFootnoteEdit({ ...footnoteEdit, color: e.target.value.replace('#', '') })}
                className="w-8 h-7 rounded border p-0"
                style={{ borderColor: 'var(--color-border)' }} />
              <button type="button" onClick={() => setFootnoteEdit({ ...footnoteEdit, bold: false, italic: false, underline: false, fontSize: 0, color: '' })}
                className="btn btn-sm px-2 py-1 text-xs" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text-secondary)' }}
                title={t('doc.clearStyle') || '清除样式'}>✕ {t('doc.clearStyle') || '清除样式'}</button>
            </div>
            <div className="flex justify-end gap-2 mt-2">
              <button className="btn btn-sm" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }} onClick={() => setFootnoteEdit(null)}>{t('doc.cancel') || '取消'}</button>
              <button className="btn btn-primary btn-sm" onClick={saveFootnoteEdit} disabled={!footnoteEdit.text.trim()} data-testid="fn-save">{t('doc.ok') || '确定'}</button>
            </div>
          </div>
        </div>
      )}
      {/* 页眉/页脚编辑对话框（对齐 MS Word：文字 + 对齐/字号/加粗/斜体/颜色，保存写回 docx） */}
      {showHFDialog && (
        <HeaderFooterDialog
          target={showHFDialog.target}
          initial={showHFDialog.target === 'header'
            ? { text: docHeader, ...docHeaderFmt }
            : { ...docFooterHF }}
          labels={{
            title: showHFDialog.target === 'header' ? t('doc.header') : (t('doc.footer') || '页脚'),
            text: t('doc.headerPrompt') || '页眉内容',
            align: t('doc.align') || '对齐',
            fontSize: t('doc.fontSize') || '字号',
            ok: t('doc.paraOk') || '确定', cancel: t('doc.paraCancel') || '取消',
            clear: t('sheet.clearFilter') || '清除',
          }}
          onClose={() => setShowHFDialog(null)}
          onSave={(content) => { applyHF(showHFDialog.target, content); setShowHFDialog(null) }}
        />
      )}
      {showParaDialog && (
        <ParagraphDialog
          value={paraDraft}
          onClose={() => setShowParaDialog(false)}
          onSave={(d) => { applyParagraphFormat(d); setShowParaDialog(false) }}
        />
      )}

      {/* round48：定义新编号格式 —— 初值取当前列表样式（模板串拆回 numFmt/前后缀），
          光标不在列表中时用缺省 decimal + "."，确认后作用于光标所在列表 */}
      {showNumDialog && (
        <NumberFormatDialog
          initial={((): { fmt: string; pre: string; post: string; start: number } => {
            const st = activeNumStyle
            if (st && st.includes('|')) {
              const p = parseNumStyle(st)
              return { fmt: p.fmt, pre: p.pre, post: p.post, start: activeNumStart }
            }
            if (st === 'cjk-ideographic') return { fmt: 'chineseCounting', pre: '', post: '、', start: activeNumStart }
            if (st === 'circle-num') return { fmt: 'decimalEnclosedCircle', pre: '', post: '', start: activeNumStart }
            if (st === '[n]') return { fmt: 'decimal', pre: '[', post: ']', start: activeNumStart }
            if (st === '(n)') return { fmt: 'decimal', pre: '(', post: ')', start: activeNumStart }
            if (st === 'n)') return { fmt: 'decimal', pre: '', post: ')', start: activeNumStart }
            if (st === 'references') return { fmt: 'decimal', pre: '[', post: ']', start: activeNumStart }
            return { fmt: 'decimal', pre: '', post: '.', start: activeNumStart }
          })()}
          onClose={() => setShowNumDialog(false)}
          onSave={({ style, start }) => {
            const v = viewRef.current
            if (v) {
              if (setListNumberingStyle(v, style, start)) {
                setShowNumDialog(false)
                focusNoJump()
                return
              }
              // 光标不在列表中：先应用有序列表再设置样式（对齐 Word —— 从编号
              // 库选样式直接创建列表）
              wrapIn(schema.nodes.ordered_list)(v.state, (tr: any) => {
                // wrapIn 的 dispatch 只包一层；包完后再找 ordered_list 设置样式
                v.dispatch(tr)
                setListNumberingStyle(v, style, start)
              })
            }
            setShowNumDialog(false)
            focusNoJump()
          }}
        />
      )}

      {/* 样式库面板 */}
      {showStyles && (
        <div className="modal-overlay" onMouseDown={() => { setShowStyles(false); setEditingStyle(null) }}>
          <div className="modal styles-panel" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <span>{t('doc.styles')}</span>
              <button className="modal-close" onClick={() => { setShowStyles(false); setEditingStyle(null) }}>×</button>
            </div>
            <div className="styles-toolbar">
              <input className="styles-search" placeholder={t('doc.search') || ''} value={styleSearch} onChange={(e) => setStyleSearch(e.target.value)} />
              <button className="btn btn-outline btn-sm" onClick={createStyleFromSelection}>{t('doc.newStyle')}</button>
            </div>
            <div className="styles-list">
              {allStyles.filter(s => s.name.toLowerCase().includes(styleSearch.toLowerCase())).map((s) => (
                <div key={s.name} className="style-row" onClick={() => applyStyle(s.name)} title={t('doc.applyStyle')}>
                  <div className="style-preview" style={{ fontSize: s.format.fontSize, fontWeight: s.format.bold ? 700 : 400, fontStyle: s.format.italic ? 'italic' : 'normal', color: s.format.color || 'inherit', textAlign: (s.format.align as any) || 'left' }}>
                    {s.name}
                  </div>
                  <div className="style-meta">
                    <div className="style-name">{s.name}{!s.builtin ? ' *' : ''}</div>
                    <div className="style-desc">{styleDesc(s.format)}</div>
                  </div>
                  <button className="style-edit" title={t('doc.editStyle')} onClick={(e) => { e.stopPropagation(); setEditingStyle(s.name) }}>✎</button>
                </div>
              ))}
            </div>
            {editingStyle && (
              <StyleEditor
                name={editingStyle}
                initial={resolveStyle(editingStyle)}
                onCancel={() => setEditingStyle(null)}
                onSave={(fmt) => { updateStyleEverywhere(editingStyle, fmt); setEditingStyle(null) }}
              />
            )}
          </div>
        </div>
      )}

      {/* MS Office 风格打印对话框 */}
      <PrintDialog
        open={printDialogOpen}
        onClose={() => setPrintDialogOpen(false)}
        editorType="word"
        selectionPrintHTML={printSelectionHTML}
        printSelector=".ProseMirror"
        renderPrint={(settings) => settings.perPage > 1 ? (
          // round57：拼版打印（每版 2/4/6/8 页）—— PageFlow 全量挂载纸张卡流，
          // PrintDialog 注入打印容器（zoom 校准 + 分卡分页）
          <PageFlow
            mountAll
            renderContent={() => buildPrintClone(settings)}
            contentH={printContentH(settings)}
            paperW={printPaperW(settings)}
            paperH={printPaperH(settings)}
            pad={printPad(settings)}
            perPage={settings.perPage}
          />
        ) : null}
        renderPreview={(settings) => {
          // round56：打印选定区域 —— 页码范围选「选定区域」时只渲染选区快照，
          // 实际打印也只打印该片段（PrintDialog 选区打印容器）
          if (settings.pageRange === 'selection' && printSelectionHTML) {
            return (
              <div className="ProseMirror" style={{ padding: '8px 12px', color: '#000', minHeight: 60 }} dangerouslySetInnerHTML={{ __html: printSelectionHTML }} />
            )
          }
          // round57：克隆构建抽为 buildPrintClone（打印预览/拼版打印/多页视图共用）
          return buildPrintClone(settings)
        }}
      />
      {/* round57：多页预览视图 —— 全屏覆盖层。常驻 + display 切换（不条件渲染，
          避免 pm-host 兄弟结构变化触发 React/Prose removeChild 冲突）。 */}
      <div
        key="doc-pages-view"
        style={{
          display: viewMode === 'pages' ? 'flex' : 'none',
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 'var(--app-footer-h, 32px)', zIndex: 60, background: 'var(--color-bg)',
          flexDirection: 'column',
        }}
        data-testid="word-pages-view"
      >
        <div className="flex items-center justify-between px-4 py-2 border-b flex-wrap gap-2" style={{ borderColor: 'var(--color-border)', background: 'var(--color-surface)' }}>
          <div className="flex items-center gap-3">
            <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>📄 {t('view.multiPagePreview')}</span>
            <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>{tf('view.pagesTotal', `共 ${pagesViewCount} 页`, { n: pagesViewCount })}</span>
          </div>
          {/* 对齐 MS Word 多页视图：显示比例决定一屏并排几页（按页面宽度自动计算） */}
          <div className="flex items-center gap-1">
            <span data-testid="word-pages-cols-auto" className="text-xs mr-1" style={{ color: 'var(--color-text-muted)' }}>每行 {pagesPerRow} 页</span>
            <div className="toolbar-divider" />
            <button onClick={() => setZoom(Math.max(20, Math.round(zoom) - 10))} className="toolbar-btn" title={t('doc.zoomOut')} type="button">−</button>
            <span data-testid="word-pages-zoom" className="text-xs" style={{ width: 44, textAlign: 'center', color: 'var(--color-text)' }}>{Math.round(zoom)}%</span>
            <button onClick={() => setZoom(Math.min(300, Math.round(zoom) + 10))} className="toolbar-btn" title={t('doc.zoomIn')} type="button">+</button>
            <button onClick={() => fitPages('width')} data-testid="word-pages-fit-width" type="button"
              className="px-2 py-1 text-xs rounded-md" style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>{tf('view.fitWidth', '页宽', {})}</button>
            <button onClick={() => fitPages('page')} data-testid="word-pages-fit-page" type="button"
              className="px-2 py-1 text-xs rounded-md" style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>{tf('view.fitPage', '整页', {})}</button>
            <button onClick={() => setZoom(100)} data-testid="word-pages-zoom-100" type="button"
              className="px-2 py-1 text-xs rounded-md" style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>100%</button>
          </div>
          <button
            data-testid="word-pages-back"
            onClick={() => setViewMode('edit')}
            className="px-3 py-1.5 text-xs rounded-md font-medium"
            style={{ background: 'var(--color-primary)', color: 'white' }}
          >← {t('view.backToEdit')}</button>
        </div>
        <div className="flex-1 overflow-auto" data-testid="word-pages-wrap" ref={pagesWrapRef}>
          {/* 缩放整叠纸页：用 transform: scale + 外层占位尺寸（只改合成不改布局）。
              CSS zoom 会让内部克隆的整棵文档 DOM 每次缩放都重新布局（大文档数秒卡顿）。 */}
          <div style={{ width: flowSize.w * pagesZoom / 100, height: flowSize.h * pagesZoom / 100, margin: '0 auto' }}>
          <div ref={flowInnerRef} style={{ width: 'fit-content', padding: 16, transform: `scale(${pagesZoom / 100})`, transformOrigin: 'top left' }}>
          {/* round86 性能修复：PageFlow 仅在多页预览模式挂载 —— 旧版常驻导致编辑态打开
              文档时也克隆整棵 .ProseMirror DOM（1210 块文档 ≈ 11 万节点）并反复重克隆。
              外层 div 仍常驻，不改变兄弟结构。 */}
          {viewMode === 'pages' && (
            <PageFlow
              testId="word-pages-flow"
              contentKey={pagesEpoch}
              columns={pagesPerRow}
              measureScale={pagesZoom / 100}
              paperBg={bgColor}
              renderContent={() => buildPrintClone({ paperSize: pageSize, orientation, margins: docPrintMargins } as any, '#1f2937')}
              contentH={printContentH({ paperSize: pageSize, orientation, margins: docPrintMargins } as any)}
              paperW={printPaperW({ paperSize: pageSize, orientation, margins: docPrintMargins } as any)}
              paperH={printPaperH({ paperSize: pageSize, orientation, margins: docPrintMargins } as any)}
              pad={printPad({ paperSize: pageSize, orientation, margins: docPrintMargins } as any)}
              onCount={setPagesViewCount}
            />
          )}
          </div>
          </div>
        </div>
      </div>
      {showMathModal && (
        <MathEditorModal
          initialLatex={mathEdit.latex}
          initialInline={mathEdit.inline}
          initialFontSize={mathEdit.fontSize}
          initialTab={mathEdit.pos != null ? 'formula' : 'formula'}
          onClose={() => setShowMathModal(false)}
          onInsert={handleMathInsert}
        />
      )}
      {/* 文档分享：只读 / 可编辑公网地址 + 复制 + 二维码 + 重新生成 token */}
      <ShareDialog
        open={shareOpen}
        info={shareInfo}
        error={shareError}
        busy={shareBusy}
        onClose={() => setShareOpen(false)}
        onRegenerate={regenerateShare}
        onCopy={async (text: string) => {
          try {
            if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true }
          } catch { /* fallthrough */ }
          try {
            const ta = window.document.createElement('textarea')
            ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'
            window.document.body.appendChild(ta); ta.focus(); ta.select()
            const ok = window.document.execCommand('copy')
            window.document.body.removeChild(ta)
            return ok
          } catch { return false }
        }}
        onToast={(m) => onToast?.(m)}
      />

      {activeTextBox && (
        <TextBoxStylePanel
          node={activeTextBox.node}
          onChange={updateTextBox}
          onClose={() => setActiveTextBox(null)}
        />
      )}

      {/* 文档保护：打开受保护文档时，强制要求输入密码才能编辑 */}
      {showUnlock && (
        <div
          className="modal-overlay"
          style={{ background: 'rgba(15,23,42,0.45)', zIndex: 200 }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div
            className="modal"
            style={{ maxWidth: 360 }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <span>🔒 {t('doc.protectUnlockTitle') || '文档受保护'}</span>
            </div>
            <div style={{ padding: '16px' }}>
              <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', margin: '0 0 12px' }}>
                {t('doc.protectUnlockHint') || '该文档已设置密码保护，请输入密码以解除保护进行编辑。'}
              </p>
              <input
                type="password"
                autoFocus
                value={unlockInput}
                onChange={(e) => { setUnlockInput(e.target.value); setUnlockError(false) }}
                onKeyDown={(e) => { if (e.key === 'Enter') submitUnlock() }}
                placeholder={t('doc.protectEnterPwd') || '输入密码'}
                className="comment-edit-input"
                style={{ width: '100%', fontSize: '13px', borderRadius: '4px', border: `1px solid ${unlockError ? '#ef4444' : 'var(--color-border)'}`, padding: '6px 8px', background: 'var(--color-bg)', color: 'var(--color-text)' }}
              />
              {unlockError && (
                <div style={{ color: '#ef4444', fontSize: '12px', marginTop: '6px' }}>{t('doc.protectWrongPwd') || '密码错误'}</div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
                <button className="btn btn-primary btn-sm" onClick={submitUnlock}>{t('doc.protectUnlock') || '解除保护'}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
