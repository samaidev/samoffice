import { Schema } from 'prosemirror-model'

/**
 * Word numFmt → num-list 的计数器风格 class（round47）。
 * num-tmpl 模板序号（"decimal|第%1条" 等）的数字形态由此映射；
 * 未识别的 numFmt 走十进制。计数器名统一为 numitem。
 */
const NUM_FMT_CLASS: Record<string, string> = {
  decimal: 'num-fmt-decimal',
  lowerRoman: 'num-fmt-lower-roman',
  upperRoman: 'num-fmt-upper-roman',
  lowerLetter: 'num-fmt-lower-alpha',
  upperLetter: 'num-fmt-upper-alpha',
  lowerGreek: 'num-fmt-lower-greek',
  chineseCounting: 'num-fmt-cjk',
  chineseCountingThousand: 'num-fmt-cjk',
  chineseLegalSimplified: 'num-fmt-cjk',
  ideographDigital: 'num-fmt-cjk',
  chosung: 'num-fmt-cjk',
  decimalZero: 'num-fmt-decimal',
  japaneseCounting: 'num-fmt-cjk',
}

// 圈号类 numFmt：CSS 计数器无圈号形态，模板族改走 data-glyph 查表（同 circle-num）
const ENCLOSING_FMTS = new Set(['decimalEnclosedCircle', 'decimalEnclosedCircleChinese', 'circle-num'])

/** 把 CSS line-height 还原成 Word 的行距种类/数值。
 * toDOM 只能写出 CSS，分享页回写/HTML 导入时需要反推，否则行距种类会退化成默认值。 */
export function lineSpacingFromCss(lh: string): { lineSpacingKind: string; lineSpacingValue: number } {
  const v = (lh || '').trim().toLowerCase()
  if (!v) return { lineSpacingKind: '', lineSpacingValue: 0 }
  if (v === '1') return { lineSpacingKind: 'single', lineSpacingValue: 0 }
  if (v === '1.5') return { lineSpacingKind: '1.5', lineSpacingValue: 0 }
  if (v === '2') return { lineSpacingKind: 'double', lineSpacingValue: 0 }
  const n = parseFloat(v)
  if (!Number.isFinite(n)) return { lineSpacingKind: '', lineSpacingValue: 0 }
  if (v.endsWith('pt')) return { lineSpacingKind: 'exact', lineSpacingValue: n }
  return { lineSpacingKind: 'multiple', lineSpacingValue: n }
}

/** round48：解析 UDM 样式串 → { numFmt, 前缀, 后缀, 是否圈号 }。
 * 支持 "numFmt|lvlText" 透传形式（如 chineseCounting|第%1章）；lvlText 中
 * 无 %1 时整体视为前缀（对齐 Go 端 numFmtOfStyle 的拆分规则）。 */
export function parseNumStyle(style: string): { fmt: string; pre: string; post: string; circle: boolean } {
  const s = style || ''
  if (s.includes('|')) {
    const [fmt, tmpl = ''] = s.split('|', 2)
    const i = tmpl.indexOf('%1')
    const pre = i >= 0 ? tmpl.slice(0, i) : tmpl
    const post = i >= 0 ? tmpl.slice(i + 2) : ''
    return { fmt, pre, post, circle: ENCLOSING_FMTS.has(fmt) }
  }
  return { fmt: 'decimal', pre: '', post: '.', circle: false }
}

/** round48：{numFmt, 前缀, 后缀} → UDM 样式串（"numFmt|前缀%1后缀"）。
 * 前后缀中的 "|" 用全角替代，避免破坏透传分隔符。 */
export function buildNumStyle(fmt: string, pre: string, post: string): string {
  const p = (pre || '').replace(/\|/g, '｜')
  const q = (post || '').replace(/\|/g, '｜')
  return `${fmt}|${p}%1${q}`
}

/** CSS 字符串字面量转义（内容进 style 属性的 --pre/--post 变量值） */
function cssStr(s: string): string {
  return '"' + String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

/**
 * 单元格节点的内联样式（与 table_cell.toDOM 完全同源的唯一真相源）。
 * 分页引擎（pagination.ts）为跨页表格生成逐格边框装饰时也用它重建基础样式：
 * 装饰样式绝不能读 DOM（DOM 已含上一轮装饰 → 旧值被永久烘焙、无法撤销），
 * 必须从节点属性重建 —— 这里就是那个“从节点属性重建”的入口。
 * 支持四边独立边框编码 borders（上/右/下/左，'1'=有线 '0'=无线）与 borderColor。
 */
function decodeCellSides(enc: string): boolean[] {
  return enc && enc.length === 4 ? enc.split('').map(ch => ch === '1') : [true, true, true, true]
}

// 边框色兼容两种来源格式：前端颜色选择器存 "#rrggbb"，docx 解析器存 "rrggbb"（无 #，
// core.TableCell 约定）。无 # 的裸十六进制是非法 CSS（"0.5pt solid 000000" 整条声明
// 会被浏览器丢弃 → 边框消失），此处统一归一化补 #。
function cellBorderColor(node: any): string {
  const rawColor: string = (node.attrs.borderColor || '').trim()
  return /^#?[0-9a-fA-F]{3,8}$/.test(rawColor)
    ? (rawColor.startsWith('#') ? rawColor : '#' + rawColor)
    : '#cbd5e1'
}

function cellBorderWidth(node: any): string {
  const bw = node.attrs.borderW
  return bw && bw > 0 ? bw + 'pt' : '1px'
}

// 单元格某一侧的 CSS 边框线（与 cellDomStyle 同源）；该侧无线时返回 ''。
export function cellSideLine(node: any, side: number): string {
  const sides = decodeCellSides(node.attrs.borders || '')
  if (!sides[side]) return ''
  return `${cellBorderWidth(node)} solid ${cellBorderColor(node)}`
}

// 表格外框顶边/左边的 CSS 线：仅当首行（顶边）/最左列（左边）所有单元格同侧均有线且线型一致时
// 返回该线型。表格根元素自带同款 border-top/border-left（border-collapse 下与单元格边框
// 折叠为同一条线，不会加粗），用于兜底部分 Chromium/WebView2 在折叠边框模式下丢失
// 首行上边/首列左边的问题（与 round66 Excel 首行首列外围边框同源缺陷）。
export function tableOuterTopLine(tableNode: any): string {
  if (!tableNode || tableNode.childCount === 0) return ''
  const row0 = tableNode.child(0)
  if (row0.childCount === 0) return ''
  let line = ''
  for (let i = 0; i < row0.childCount; i++) {
    const l = cellSideLine(row0.child(i), 0)
    if (!l) return ''
    if (!line) line = l
    else if (line !== l) return ''
  }
  return line
}

export function tableOuterLeftLine(tableNode: any): string {
  if (!tableNode || tableNode.childCount === 0) return ''
  const occ: boolean[][] = []
  let line = ''
  for (let r = 0; r < tableNode.childCount; r++) {
    const row = tableNode.child(r)
    if (!occ[r]) occ[r] = []
    let c = 0
    for (let i = 0; i < row.childCount; i++) {
      const cell = row.child(i)
      while (occ[r][c]) c++
      const cs = cell.attrs.colspan || 1
      const rs = cell.attrs.rowspan || 1
      if (c === 0) {
        const l = cellSideLine(cell, 3)
        if (!l) return ''
        if (!line) line = l
        else if (line !== l) return ''
      }
      for (let ri = r; ri < r + rs; ri++) {
        if (!occ[ri]) occ[ri] = []
        for (let ci = c; ci < c + cs; ci++) occ[ri][ci] = true
      }
      c += cs
    }
  }
  return line
}

export function cellDomStyle(node: any): string {
  const sides = decodeCellSides(node.attrs.borders || '')
  const s: string[] = [
    sides[0] ? `border-top: ${cellSideLine(node, 0)}` : 'border-top: none',
    sides[1] ? `border-right: ${cellSideLine(node, 1)}` : 'border-right: none',
    sides[2] ? `border-bottom: ${cellSideLine(node, 2)}` : 'border-bottom: none',
    sides[3] ? `border-left: ${cellSideLine(node, 3)}` : 'border-left: none',
    'padding: 6px 10px',
    `vertical-align: ${node.attrs.vAlign || 'top'}`,
  ]
  if (node.attrs.align) s.push(`text-align: ${node.attrs.align}`)
  // round72：首行上边兜底条纹的 CSS 变量（见 index.css —— 折叠边框丢失时由背景条纹绘制）
  s.push(`--sam-bt-w: ${sides[0] ? cellBorderWidth(node) : '0px'}`)
  s.push(`--sam-bt-c: ${sides[0] ? cellBorderColor(node) : 'transparent'}`)
  // 列宽（对齐 MS Word 固定列宽模型）：colwidth 为 px 数值（数组形式仅存在于
  // prosemirror-tables 习惯中，本项目统一用单数值 = 该单元格宽度）。
  // 存在任一 colwidth 时表格由 table.toDOM 切换 table-layout:fixed，
  // td width 即为硬约束（拖拽边框/自动调整写入）。
  const cw = Number(node.attrs.colwidth) || 0
  if (cw > 0) s.push(`width: ${Math.round(cw)}px`)
  return s.join('; ')
}

// ProseMirror schema - 完整排版支持，对标 MS Word 核心功能
export const schema = new Schema({
  nodes: {
    doc: {
      content: 'block+',
      attrs: {
        pageNumber: { default: null }, // 页脚页码配置（来自 UDM doc.pageNumber）
      },
    },

    // === 段落 ===
    paragraph: {
      content: 'inline*',
      group: 'block',
      attrs: {
        align: { default: '' },
        lineHeight: { default: '' },
        indent: { default: 0 },          // 工具栏缩进档位（*2em），与 indentLeft 并存
        // P2: 精确缩进（px）
        indentLeft: { default: 0 },
        indentRight: { default: 0 },
        firstLine: { default: 0 },       // 首行缩进 px
        hanging: { default: 0 },         // 悬挂缩进 px
        spaceBefore: { default: 0 },     // pt
        spaceAfter: { default: 0 },      // pt
        // P2: 行距种类
        lineSpacingKind: { default: '' },   // '' | single | 1.5 | double | multiple | exact | atLeast
        lineSpacingValue: { default: 0 },   // multiple 系数 或 exact/atLeast 的 pt 值
        // 换行与分页
        keepLines: { default: false },      // 段中不分页
        keepWithNext: { default: false },   // 与下段同页
        pageBreakBefore: { default: false },// 段前分页
        outlineLevel: { default: 0 },       // 0=正文, 1-9=提纲级别
        // P1: 段落边框/底纹
        border: { default: '' },        // "all" / "left" / "none"
        shading: { default: '' },        // hex color
        // P1: 分栏
        columnSpan: { default: 0 },      // 0=跟随, 1=单栏, 2=双栏
        // P1: 首字下沉
        dropCap: { default: false },
        // P2: 字间距
        letterSpacing: { default: '' },  // "0.5px" / "1px"
        // P2: 文字方向
        rtl: { default: false },
        // 命名样式（如 "Heading 1" / "Normal"），用于样式库“当前样式”高亮
        style: { default: '' },
        // 目录跳转用的稳定 id（段落型标题也用，与 heading 一致）
        id: { default: '' },
      },
      toDOM: (node) => {
        const a = node.attrs
        const s: string[] = []
        if (a.align) s.push(`text-align: ${a.align}`)
        // 首字下沉：data-dropcap 交给 CSS ::first-letter 渲染（此前属性存在但无任何视觉效果）
        // 行距：优先用对话框的 lineSpacingKind/Value（贴近 MS Word 语义），
        // 其次用工具栏直接设置的 lineHeight（如 '1.5' / '28pt'）。
        if (a.lineSpacingKind) {
          const k = a.lineSpacingKind
          if (k === 'single') s.push('line-height: 1')
          else if (k === '1.5') s.push('line-height: 1.5')
          else if (k === 'double') s.push('line-height: 2')
          else if (k === 'multiple') s.push(`line-height: ${a.lineSpacingValue || 1}`)
          else if (k === 'exact' || k === 'atLeast') s.push(`line-height: ${a.lineSpacingValue}pt`)
        } else if (a.lineHeight) {
          // 兼容倍数（'1.5'）与固定值（'28pt'）两种写法
          s.push(`line-height: ${a.lineHeight}`)
        }
        // 缩进：以「字符」为单位（em），与 MS Word 一致。
        // indentLeft/right 以 em 存储（Word 的“左侧/右侧”用字符），
        // indent 档位 * 2em；firstLine/hanging 用 em（首行/悬挂缩进按字符计）。
        // 负缩进会把段落盒撑出正文区（Word 允许负右缩进延伸进页边距）——
        // 纸张四角是硬边界，渲染时钳到 0；原始负值仍留在 attrs 里，保存时
        // 照常回写 docx，不影响往返保真。
        const indL = Math.max(0, a.indentLeft || (a.indent > 0 ? a.indent * 2 : 0))
        const indR = Math.max(0, a.indentRight || 0)
        if (indL) s.push(`margin-left: ${indL}em`)
        if (indR) s.push(`margin-right: ${indR}em`)
        if (a.firstLine) s.push(`text-indent: ${a.firstLine}em`)
        if (a.hanging) s.push(`text-indent: -${a.hanging}em; margin-left: ${a.hanging}em`)
        if (a.spaceBefore > 0) s.push(`margin-top: ${a.spaceBefore}pt`)
        if (a.spaceAfter > 0) s.push(`margin-bottom: ${a.spaceAfter}pt`)
        if (a.shading) s.push(`background-color: ${a.shading}`)
        // 段落边框：支持四方向组合，border 为空格分隔的方向集合（'all'/'left'/'top'/'right'/'bottom' 或组合）
        if (a.border) {
          if (a.border === 'redBottom') {
            s.push('border-bottom: 2px solid #d40000; padding-bottom: 2px')
          } else {
            const sides = a.border.split(/\s+/).filter(Boolean)
            const all = sides.includes('all')
            const has = (side: string) => all || sides.includes(side)
            let pad = false
            if (has('top')) { s.push('border-top: 1px solid #ccc'); pad = true }
            if (has('right')) { s.push('border-right: 1px solid #ccc'); pad = true }
            if (has('bottom')) { s.push('border-bottom: 1px solid #ccc'); pad = true }
            if (has('left')) { s.push('border-left: 3px solid #4f46e5'); pad = true }
            if (pad) s.push('padding: 4px')
          }
        }
        if (a.letterSpacing) s.push(`letter-spacing: ${a.letterSpacing}`)
        if (a.rtl) s.push('direction: rtl')
        if (a.keepWithNext) s.push('break-after: avoid')
        if (a.keepLines) s.push('break-inside: avoid')
        if (a.pageBreakBefore) s.push('break-before: page')
        const domAttrs: any = { style: s.join('; ') }
        // 命名样式透出到 data-style：目录条目（TOC Entry）等依赖 CSS 选择器定制渲染
        // （点线引导符 + 右对齐页码），此前无此属性导致目录条目无法特殊排版。
        if (a.style) domAttrs['data-style'] = a.style
        if (a.id) domAttrs['data-block-id'] = a.id
        if (a.pageBreakBefore) domAttrs.class = 'pm-break-before'
        if (a.outlineLevel) domAttrs['data-outline'] = a.outlineLevel
        if (a.dropCap) { domAttrs['data-dropcap'] = '1'; domAttrs.class = ((domAttrs.class || '') + ' pm-dropcap').trim() }
        return ['p', domAttrs, 0]
      },
      parseDOM: [{
        tag: 'p',
        getAttrs: (dom: HTMLElement) => ({
          align: dom.style.textAlign || '',
          lineHeight: dom.style.lineHeight || '',
          indent: parseInt(dom.style.marginLeft) > 0 && dom.style.marginLeft.endsWith('em') ? Math.max(1, Math.round(parseFloat(dom.style.marginLeft) / 2)) : 0,
          indentLeft: dom.style.marginLeft.endsWith('em') ? parseFloat(dom.style.marginLeft) : (dom.style.marginLeft.endsWith('px') ? Math.round(parseInt(dom.style.marginLeft) / 32) : 0),
          indentRight: dom.style.marginRight.endsWith('em') ? parseFloat(dom.style.marginRight) : (dom.style.marginRight.endsWith('px') ? Math.round(parseInt(dom.style.marginRight) / 32) : 0),
          firstLine: dom.style.textIndent.endsWith('em') && !dom.style.textIndent.startsWith('-') ? parseFloat(dom.style.textIndent) : (dom.style.textIndent.endsWith('px') && !dom.style.textIndent.startsWith('-') ? Math.round(parseInt(dom.style.textIndent) / 32) : 0),
          hanging: dom.style.textIndent.startsWith('-') ? (dom.style.textIndent.endsWith('em') ? parseFloat(dom.style.textIndent.replace('-', '')) : Math.round(parseInt(dom.style.textIndent.replace('-', '')) / 32)) : 0,
          spaceBefore: parseInt(dom.style.marginTop) || 0,
          spaceAfter: parseInt(dom.style.marginBottom) || 0,
          shading: dom.style.backgroundColor || '',
          border: (() => {
            if (dom.style.borderBottom && (dom.style.borderBottom as string).includes('d40000') && (dom.style.borderBottom as string).includes('2px')) return 'redBottom'
            const sides: string[] = []
            if (dom.style.borderTop) sides.push('top')
            if (dom.style.borderRight) sides.push('right')
            if (dom.style.borderBottom) sides.push('bottom')
            if (dom.style.borderLeft) sides.push('left')
            return sides.length ? sides.join(' ') : ''
          })(),
          letterSpacing: dom.style.letterSpacing || '',
          rtl: dom.style.direction === 'rtl',
          outlineLevel: parseInt(dom.getAttribute('data-outline') || '') || 0,
          // Word 专有格式在 toDOM 里写成 CSS / data-*，这里按同样规则读回，
          // 分享页回写与 HTML 导入才不会把行距种类、段落分页、命名样式、TOC 锚点洗掉。
          ...lineSpacingFromCss(dom.style.lineHeight),
          keepLines: dom.style.breakInside === 'avoid',
          keepWithNext: dom.style.breakAfter === 'avoid',
          pageBreakBefore: dom.style.breakBefore === 'page',
          dropCap: dom.getAttribute('data-dropcap') === '1',
          style: dom.getAttribute('data-style') || '',
          id: dom.getAttribute('data-block-id') || '',
          columnSpan: 0,
        })
      }]
    },

    // === 标题 ===
    heading: {
      attrs: {
        level: { default: 1, validate: 'number' },
        id: { default: '' },
        align: { default: '' },
        indentLeft: { default: 0 },
        indentRight: { default: 0 },
        firstLine: { default: 0 },
        hanging: { default: 0 },
        spaceBefore: { default: 0 },
        spaceAfter: { default: 0 },
        lineSpacingKind: { default: '' },
        lineSpacingValue: { default: 0 },
        keepLines: { default: false },
        keepWithNext: { default: false },
        pageBreakBefore: { default: false },
        outlineLevel: { default: 0 },
        border: { default: '' },
        shading: { default: '' },
        letterSpacing: { default: '' },
        rtl: { default: false },
        // 命名样式（如 "Heading 1" / "Normal"），用于样式库“当前样式”高亮
        style: { default: '' },
      },
      content: 'inline*',
      group: 'block',
      toDOM: (node) => {
        const a = node.attrs
        const s: string[] = []
        if (a.align) s.push(`text-align: ${a.align}`)
        // 首字下沉：data-dropcap 交给 CSS ::first-letter 渲染（此前属性存在但无任何视觉效果）
        if (a.lineSpacingKind) {
          const k = a.lineSpacingKind
          if (k === 'single') s.push('line-height: 1')
          else if (k === '1.5') s.push('line-height: 1.5')
          else if (k === 'double') s.push('line-height: 2')
          else if (k === 'multiple') s.push(`line-height: ${a.lineSpacingValue || 1}`)
          else if (k === 'exact' || k === 'atLeast') s.push(`line-height: ${a.lineSpacingValue}pt`)
        }
        const indLh = Math.max(0, a.indentLeft || 0)
        const indRh = Math.max(0, a.indentRight || 0)
        if (indLh) s.push(`margin-left: ${indLh}px`)
        if (indRh) s.push(`margin-right: ${indRh}px`)
        if (a.firstLine) s.push(`text-indent: ${a.firstLine}px`)
        if (a.hanging) s.push(`text-indent: -${a.hanging}px; margin-left: ${a.hanging}px`)
        if (a.spaceBefore > 0) s.push(`margin-top: ${a.spaceBefore}pt`)
        if (a.spaceAfter > 0) s.push(`margin-bottom: ${a.spaceAfter}pt`)
        if (a.shading) s.push(`background-color: ${a.shading}`)
        if (a.letterSpacing) s.push(`letter-spacing: ${a.letterSpacing}`)
        if (a.rtl) s.push('direction: rtl')
        if (a.keepWithNext) s.push('break-after: avoid')
        if (a.keepLines) s.push('break-inside: avoid')
        if (a.pageBreakBefore) s.push('break-before: page')
        const domAttrs: any = { style: s.join('; ') }
        if (a.pageBreakBefore) domAttrs.class = 'pm-break-before'
        if (a.outlineLevel) domAttrs['data-outline'] = a.outlineLevel
        if (a.style) domAttrs['data-style'] = a.style
        if (a.id) domAttrs['data-block-id'] = a.id
        return ['h' + node.attrs.level, domAttrs, 0]
      },
      // 标题此前只解析 level，HTML 往返（分享页回写/导入）会丢掉全部段落级格式，
      // 这里与 toDOM 对齐解析 inline style 与 data-*（标题缩进用 px，段落用 em）。
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
        tag: `h${level}`,
        getAttrs: (dom: HTMLElement) => ({
          level,
          id: dom.getAttribute('data-block-id') || '',
          style: dom.getAttribute('data-style') || '',
          align: dom.style.textAlign || '',
          ...lineSpacingFromCss(dom.style.lineHeight),
          indentLeft: dom.style.marginLeft.endsWith('px') ? Math.round(parseFloat(dom.style.marginLeft)) : 0,
          indentRight: dom.style.marginRight.endsWith('px') ? Math.round(parseFloat(dom.style.marginRight)) : 0,
          firstLine: dom.style.textIndent.endsWith('px') && !dom.style.textIndent.startsWith('-') ? Math.round(parseFloat(dom.style.textIndent)) : 0,
          hanging: dom.style.textIndent.startsWith('-') ? Math.round(parseFloat(dom.style.textIndent.replace('-', ''))) : 0,
          spaceBefore: parseInt(dom.style.marginTop) || 0,
          spaceAfter: parseInt(dom.style.marginBottom) || 0,
          shading: dom.style.backgroundColor || '',
          letterSpacing: dom.style.letterSpacing || '',
          rtl: dom.style.direction === 'rtl',
          keepLines: dom.style.breakInside === 'avoid',
          keepWithNext: dom.style.breakAfter === 'avoid',
          pageBreakBefore: dom.style.breakBefore === 'page',
          outlineLevel: parseInt(dom.getAttribute('data-outline') || '') || 0,
        })
      }))
    },

    // === 表格（P0 核心） ===
    table: {
      content: 'table_row+',
      group: 'block',
      tableRole: 'table',
      attrs: {
        align: { default: '' },  // '' | 'left' | 'center' | 'right'
      },
      toDOM: (node) => {
        const align = node.attrs.align
        let style = 'border-collapse: collapse; margin: 8px 0'
        let className = 'pm-table'
        if (align === 'center') { style += '; margin-left: auto; margin-right: auto' }
        else if (align === 'right') { style += '; margin-left: auto' }
        else if (align === 'left') { style += '; margin-right: auto' }
        // 固定列宽模式（对齐 MS Word）：首行所有单元格均带 colwidth 时切换
        // table-layout:fixed + 显式表格宽度 —— 拖拽边框/自动调整后的列宽成为硬约束，
        // 不再随内容伸缩。未定义列宽的表格保持 auto 布局（内容自适应）。
        if (node.childCount > 0) {
          const firstRow = node.child(0)
          let sum = 0
          let allW = firstRow.childCount > 0
          firstRow.forEach((cell: any) => {
            const w = Number(cell.attrs.colwidth) || 0
            if (w <= 0) allW = false
            sum += w * (cell.attrs.colspan || 1)
          })
          if (allW && sum > 0) {
            style += '; table-layout: fixed; width: ' + Math.round(sum) + 'px'
          }
        }
        // 外框顶边/左边兜底（见 tableOuterTopLine 注释）
        const outerTop = tableOuterTopLine(node)
        if (outerTop) style += '; border-top: ' + outerTop
        const outerLeft = tableOuterLeftLine(node)
        if (outerLeft) style += '; border-left: ' + outerLeft
        return ['table', { class: className, style, 'data-align': align || 'left' }, 0]
      },
      parseDOM: [{
        tag: 'table',
        getAttrs: (dom: HTMLElement) => ({
          align: dom.getAttribute('data-align') || (dom.style.marginLeft === 'auto' && dom.style.marginRight === 'auto' ? 'center' : ''),
        })
      }]
    },
    table_row: {
      // round52（问题3）：table_cell+ → table_cell*。
      // 合并单元格可整行覆盖（如 2x2 表全选合并后第二行没有自己的物理格），
      // prosemirror-tables 上游的 row content 也是 (table_cell | table_header)*
      // 允许空行；旧 + 规则下 gridToRows 只能丢弃整行 → 后续行 rowspan 语义
      // 错乱（e2e 实锤：级联合并产出 cs=8 / [9,8] 畸形结构）。
      content: 'table_cell*',
      tableRole: 'row',
      attrs: {
        // 行高（px，对齐 MS Word 拖拽水平边框调行高）。0 = 自适应内容。
        // tr 的 height 在 HTML 表格模型里语义为“最小高度”：内容更高时行随之变高，
        // 拖大无上限、拖小不低于内容自然高度 —— 与 Word“至少”行高行为一致。
        height: { default: 0 },
      },
      toDOM: (node) => {
        const h = Number(node.attrs.height) || 0
        // 第三位 0 = 内容洞（单元格渲染位）。缺失会把 tr 当叶子节点 → 表格被渲染成空行。
        return h > 0 ? ['tr', { style: `height: ${Math.round(h)}px` }, 0] : ['tr', 0]
      },
      parseDOM: [{
        tag: 'tr',
        getAttrs: (dom: HTMLElement) => ({
          height: Math.round(parseFloat(dom.style.height) || 0),
        })
      }]
    },
    table_cell: {
      content: 'block+',
      tableRole: 'cell',
      attrs: {
        colspan: { default: 1 },
        rowspan: { default: 1 },
        // 列宽（px，0/null = 自动）。拖拽竖直边框 / AutoFit 写入；
        // 全列均有值时 table.toDOM 切换 table-layout:fixed。
        colwidth: { default: null },
        align: { default: '' },
        vAlign: { default: '' },  // 单元格垂直对齐：'' = 顶对齐 | middle | bottom（对齐 MS Word 表格工具）
        isHeader: { default: false },
        borderW: { default: 0 },
        // 边框四边开关编码（上/右/下/左，'1'=有线 '0'=无线）。'' = 未自定义（四边默认线）。
        // 由表格工具栏"边框"预设（所有框线/外侧框线/无框线…）写入，保存到 UDM 往返。
        borders: { default: '' },
        borderColor: { default: '' },
      },
      toDOM: (node) => {
        const tag = node.attrs.isHeader ? 'th' : 'td'
        const attrs: any = { style: cellDomStyle(node) }
        if (node.attrs.colspan > 1) attrs.colspan = node.attrs.colspan
        if (node.attrs.rowspan > 1) attrs.rowspan = node.attrs.rowspan
        return [tag, attrs, 0]
      },
      parseDOM: [{
        tag: 'td, th',
        getAttrs: (dom: HTMLElement) => {
          const st = dom.style
          const on = (v: string) => !!v && !/none|hidden/.test(v)
          const touched = st.borderTop || st.borderRight || st.borderBottom || st.borderLeft
          const enc = touched ? [on(st.borderTop), on(st.borderRight), on(st.borderBottom), on(st.borderLeft)].map(b => (b ? '1' : '0')).join('') : ''
          const wm = (st.borderTopWidth || '').match(/^([\d.]+)pt$/)
          return {
            colspan: parseInt(dom.getAttribute('colspan') || '1'),
            rowspan: parseInt(dom.getAttribute('rowspan') || '1'),
            colwidth: Math.round(parseFloat(st.width) || 0) || null,
            align: st.textAlign || '',
            vAlign: st.verticalAlign && st.verticalAlign !== 'baseline' ? st.verticalAlign : '',
            isHeader: dom.tagName === 'TH',
            borderW: wm ? parseFloat(wm[1]) : 0,
            borders: enc,
            borderColor: '',
          }
        }
      }]
    },

    // === 列表 ===
    bullet_list: {
      content: 'list_item+',
      group: 'block',
      toDOM: () => ['ul', 0],
      parseDOM: [{ tag: 'ul' }]
    },
    ordered_list: {
      content: 'list_item+',
      group: 'block',
      attrs: { style: { default: '' }, start: { default: 1 } },
      toDOM: (node) => {
        // 参考文献列表渲染为 [1] [2] ... 的序号样式
        if (node.attrs.style === 'references') return ['ol', { class: 'ref-list' }, 0]
        // 中文序号（一、二、三）使用自定义计数器，补上 Word 标准的“、”
        if (node.attrs.style === 'cjk-ideographic') {
          const s = Number(node.attrs.start) || 1
          return ['ol', { class: 'cn-list', style: 'counter-reset: cn ' + (s - 1) }, 0]
        }
        // round47：MS Word 序号样式族 —— [n]/(n)/n)/n-/circle-num/circle-alpha。
        // 全部走 num-list 计数器 + data-num-style，CSS ::before 按 data 属性
        // 选择模板（括号包 counter / 圈号字符由 JS 查表补 data-glyph）。
        const NUM_STYLES = ['[n]', '(n)', 'n)', 'n-', 'circle-num', 'circle-alpha']
        if (NUM_STYLES.includes(node.attrs.style)) {
          const s = Number(node.attrs.start) || 1
          return ['ol', { class: 'num-list', 'data-num-style': node.attrs.style, style: 'counter-reset: numitem ' + (s - 1) }, 0]
        }
        // 透传形式 "numFmt|lvlText"（如 decimal|第%1条）：lvlText 拆为前后缀
        // 存 CSS 变量（--pre/--post）到 ol 上，li::before 用
        // content: var(--pre) counter(numitem) var(--post) 拼接（CSS content
        // 支持 var() 与 counter() 混排；attr() 反而不行 —— attr 只能读伪元素
        // 所属元素自身的属性）。数字形态由 fmt class 决定。
        if (node.attrs.style && node.attrs.style.includes('|')) {
          const [fmt, tmpl] = node.attrs.style.split('|', 2)
          const i = tmpl.indexOf('%1')
          const pre = i >= 0 ? tmpl.slice(0, i) : tmpl
          const post = i >= 0 ? tmpl.slice(i + 2) : ''
          // round48：圈号数字（decimalEnclosedCircle 等）CSS 计数器无圈号形态 ——
          // 与 circle-num 一样走 data-num-style 圈号 + JS data-glyph 查表；
          // 其余 numFmt 走 --pre/--post 模板 class。
          if (ENCLOSING_FMTS.has(fmt)) {
            const s = Number(node.attrs.start) || 1
            return ['ol', { class: 'num-list', 'data-num-style': 'circle-num', style: 'counter-reset: numitem ' + (s - 1) }, 0]
          }
          const fmtClass = NUM_FMT_CLASS[fmt] || 'num-fmt-decimal'
          return ['ol', { class: 'num-list num-tmpl ' + fmtClass, style: `counter-reset: numitem ${(Number(node.attrs.start) || 1) - 1}; --pre: ${cssStr(pre)}; --post: ${cssStr(post)}` }, 0]
        }
        const attrs: any = {}
        if (node.attrs.start && node.attrs.start !== 1) attrs.start = String(node.attrs.start)
        if (node.attrs.style) attrs.style = 'list-style-type: ' + node.attrs.style
        return ['ol', attrs, 0]
      },
      parseDOM: [{ tag: 'ol' }]
    },
    list_item: {
      content: 'paragraph block*',
      toDOM: () => ['li', 0],
      parseDOM: [{ tag: 'li' }]
    },

    // === 引用 ===
    blockquote: {
      content: 'block+',
      group: 'block',
      toDOM: () => ['blockquote', 0],
      parseDOM: [{ tag: 'blockquote' }]
    },

    // === 代码块 ===
    code_block: {
      content: 'text*',
      marks: '',
      group: 'block',
      code: true,
      toDOM: () => ['pre', ['code', 0]],
      parseDOM: [{ tag: 'pre', preserveWhitespace: 'full' }]
    },

    // === 水平线 ===
    horizontal_rule: {
      group: 'block',
      parseDOM: [{ tag: 'hr' }],
      toDOM: () => ['hr', { style: 'border: none; border-top: 2px solid #e2e8f0; margin: 16px 0' }],
    },

    // === 分页符 ===
    page_break: {
      group: 'block',
      atom: true,
      attrs: {
        restart: { default: false },     // 从此处分节并重启页码编号
        startNumber: { default: 1 },     // 重启后的起始页码
      },
      toDOM: (node) => {
        const restart = node.attrs.restart ? 'true' : 'false'
        const start = String(node.attrs.startNumber || 1)
        // 标签仅在“显示编辑标记”时可见；默认只保留一条细虚线作为分页位置提示
        return ['div', { class: 'page-break', 'data-page-break': 'true', 'data-restart': restart, 'data-start': start },
          ['span', { class: 'page-break-label' }, node.attrs.restart ? `— 分页并重启页码 (从 ${start}) —` : '— 分页 —']]
      },
      parseDOM: [{
        tag: 'div[data-page-break]',
        getAttrs: (dom: any) => ({
          restart: dom.getAttribute('data-restart') === 'true',
          startNumber: parseInt(dom.getAttribute('data-start') || '1', 10) || 1,
        }),
      }],
    },

    // === 数学公式（块级，独立成行） ===
    math: {
      // 注意：PM 判定 inline/block 只认 NodeSpec 的 inline 标志（isBlock =
      // !(spec.inline || name=='text')），组名只是标签。同一个节点既当块又当
      // 行内会污染所有 'inline*' 内容表达式（round46 E2E 实证）——行内公式
      // 用独立的 math_inline 节点。
      group: 'block',
      atom: true,
      isolating: true,
      attrs: {
        latex: { default: '' },
        // 旧版遗留：块级公式的显示模式（KaTeX displayMode），新行内公式走 math_inline
        inline: { default: false },
        // 公式字号（px 数值字符串，'' 跟随正文默认）：公式是 atom 节点，
        // 字符级 fontSize mark 无法作用 —— 单独 attr + NodeView 应用 font-size。
        fontSize: { default: '' },
        // OMML 原文（docx 解析捕获）：未编辑的公式导出时直写原文（保真）；
        // 用户编辑公式（latex 变更）后清空，导出走 LaTeX→OMML 转换。
        omml: { default: '' },
      },
      toDOM: (node) => {
        const latex = node.attrs.latex || ''
        const wrap = node.attrs.inline ? 'span' : 'div'
        const style = node.attrs.fontSize ? `font-size:${node.attrs.fontSize}px` : ''
        return [wrap, { class: 'sam-math', 'data-latex': latex, 'data-font-size': node.attrs.fontSize || '', 'data-omml': node.attrs.omml || '', ...(style ? { style } : {}) }, `⟨formula:${latex}⟩`]
      },
      parseDOM: [{
        tag: 'div.sam-math',
        getAttrs: (dom: any) => ({
          latex: dom.getAttribute('data-latex') || (dom.textContent || '').replace(/^⟨formula:/, '').replace(/⟩$/, ''),
          inline: false,
          fontSize: dom.getAttribute('data-font-size') || '',
          omml: dom.getAttribute('data-omml') || '',
        }),
      }, {
        tag: 'p',
        getAttrs: (dom: any) => {
          const text = dom.textContent || ''
          if (!text.startsWith('⟨formula:')) return false
          return { latex: text.replace(/^⟨formula:/, '').replace(/⟩$/, '') }
        },
      }],
    },

    // === 数学公式（行内，段落文本流中，round46）===
    math_inline: {
      // inline: true 必须显式声明 —— PM 以此判定 isInline（见 math 节点注释）
      inline: true,
      group: 'inline',
      atom: true,
      isolating: true,
      attrs: {
        latex: { default: '' },
        fontSize: { default: '' },
        omml: { default: '' },
      },
      toDOM: (node) => {
        const latex = node.attrs.latex || ''
        const style = node.attrs.fontSize ? `font-size:${node.attrs.fontSize}px` : ''
        return ['span', { class: 'sam-math sam-math-inline', 'data-latex': latex, 'data-font-size': node.attrs.fontSize || '', 'data-omml': node.attrs.omml || '', ...(style ? { style } : {}) }, `⟨formula:${latex}⟩`]
      },
      parseDOM: [{
        tag: 'span.sam-math',
        getAttrs: (dom: any) => ({
          latex: dom.getAttribute('data-latex') || (dom.textContent || '').replace(/^⟨formula:/, '').replace(/⟩$/, ''),
          fontSize: dom.getAttribute('data-font-size') || '',
          omml: dom.getAttribute('data-omml') || '',
        }),
      }],
    },

    // === 图片 ===
    image: {
      attrs: {
        src: { validate: 'string' },
        alt: { default: '' },
        title: { default: '' },
        width: { default: 0 },
        height: { default: 0 },
        float: { default: '' },        // '' | 'left' | 'right' | 'center'
        wrap: { default: true },       // text wrap around image
        // 文字环绕方式（对齐 MS Word 图片环绕）：
        // 'inline' 嵌入型 | 'left'/'right' 四周型 | 'topBottom' 上下型
        // | 'behind' 衬于文字下方 | 'front' 浮于文字上方
        wrapMode: { default: '' },
      },
      group: 'block',
      toDOM: (node) => {
        const attrs: any = { src: node.attrs.src, alt: node.attrs.alt, title: node.attrs.title }
        const styles: string[] = []
        styles.push('display: block', 'margin: 0 auto') // 默认居中（学术文档图片通常居中）
        if (node.attrs.width) styles.push(`width: ${node.attrs.width}px`, 'max-width: 100%')
        if (node.attrs.height) styles.push(`height: ${node.attrs.height}px`)
        if (node.attrs.float === 'left') { styles.length = 0; styles.push('float: left', 'margin: 0 16px 8px 0') }
        else if (node.attrs.float === 'right') { styles.length = 0; styles.push('float: right', 'margin: 0 0 8px 16px') }
        attrs.style = styles.join('; ')
        attrs['data-float'] = node.attrs.float || 'none'
        attrs['data-wrap'] = node.attrs.wrap ? 'true' : 'false'
        return ['img', attrs]
      },
      parseDOM: [{
        tag: 'img[src]',
        getAttrs: (dom: HTMLElement) => ({
          src: dom.getAttribute('src') || '',
          alt: dom.getAttribute('alt') || '',
          title: dom.getAttribute('title') || '',
          width: parseInt(dom.style.width) || 0,
          height: parseInt(dom.style.height) || 0,
          float: dom.getAttribute('data-float') === 'none' ? '' : (dom.getAttribute('data-float') || (dom.style.float as string) || ''),
          wrap: dom.getAttribute('data-wrap') !== 'false',
        })
      }]
    },

    // === 行内图片（OLE .doc 提取的 PICF 内联图片） ===
    // 与 block 的 image 不同：这是 inline 原子节点，可放入段落/标题等
    // inline 上下文，避免把 block 节点塞进段落导致 ProseMirror 校验崩溃。
    inlineImage: {
      group: 'inline',
      inline: true,
      atom: true,
      attrs: {
        src: { default: '' },
        width: { default: 0 },
        height: { default: 0 },
      },
      toDOM: (node) => {
        const attrs: any = { src: node.attrs.src, class: 'sam-inline-image' }
        const styles: string[] = ['display: block', 'margin: 0 auto', 'max-width: 100%']
        if (node.attrs.width) styles.push(`width: ${node.attrs.width}px`)
        if (node.attrs.height) styles.push(`height: ${node.attrs.height}px`)
        attrs.style = styles.join('; ')
        return ['img', attrs]
      },
      parseDOM: [{
        tag: 'img.sam-inline-image',
        getAttrs: (dom: HTMLElement) => ({
          src: dom.getAttribute('src') || '',
          width: parseInt(dom.style.width) || 0,
          height: parseInt(dom.style.height) || 0,
        }),
      }],
    },

    // === 文本框 / 形状（P2） ===
    text_box: {
      content: 'block+',
      group: 'block',
      atom: false,
      attrs: {
        bgColor: { default: '#fef3c7' },
        borderColor: { default: '#f59e0b' },
        shape: { default: 'rect' },     // rect | roundRect | ellipse | triangle | diamond | rightArrow | star5 | heart
        width: { default: 0 },          // 0 = auto
        float: { default: '' },         // '' | 'left' | 'right'
        borderW: { default: 1 },        // 边框线宽 pt
        lineStyle: { default: 'solid' },// solid | dash | dot | dashDot
        vAlign: { default: '' },        // 内容垂直对齐：'' = 顶 | middle | bottom（对齐 MS Word 文本框）
        textDirection: { default: '' }, // 文字方向：'' = 横排 | vertical = 竖排（writing-mode）
      },
      toDOM: (node) => {
        const shape = node.attrs.shape || 'rect'
        const bw = node.attrs.borderW || 0
        const ls = node.attrs.lineStyle || 'solid'
        // 线型映射：dash->dashed, dot->dotted, dashDot 无原生值，用 dashed 近似
        const cssLS = ls === 'dot' ? 'dotted' : ls === 'dash' || ls === 'dashDot' ? 'dashed' : 'solid'
        const borderStyle = `${bw}px ${cssLS} ${node.attrs.borderColor}`
        const baseStyle = `background: ${node.attrs.bgColor}; border: ${borderStyle}; padding: 12px 16px; margin: 8px 0; min-width: 120px; min-height: 80px;`
        const shapeStyles: Record<string, string> = {
          rect: 'border-radius: 0;',
          roundRect: 'border-radius: 12px;',
          ellipse: 'border-radius: 50%;',
          triangle: 'border-radius: 0; clip-path: polygon(50% 0, 100% 100%, 0 100%);',
          diamond: 'border-radius: 0; clip-path: polygon(50% 0, 100% 50%, 50% 100%, 0 50%);',
          rightArrow: 'border-radius: 0; clip-path: polygon(0 40%, 60% 40%, 60% 15%, 100% 50%, 60% 85%, 60% 60%, 0 60%);',
          star5: 'border-radius: 0; clip-path: polygon(50% 0, 61% 35%, 98% 35%, 68% 57%, 79% 91%, 50% 70%, 21% 91%, 32% 57%, 2% 35%, 39% 35%);',
          heart: 'border-radius: 0; clip-path: path("M50,90 C35,70 0,50 0,25 C0,10 10,0 25,0 C35,0 45,5 50,15 C55,5 65,0 75,0 C90,0 100,10 100,25 C100,50 65,70 50,90 Z");',
        }
        const widthStyle = node.attrs.width > 0 ? ` width: ${node.attrs.width}px;` : ''
        const floatStyle = node.attrs.float === 'left' ? ' float: left; margin-right: 16px;' :
                           node.attrs.float === 'right' ? ' float: right; margin-left: 16px;' : ''
        // 内容垂直对齐：flex 列布局 + justify-content（ProseMirror 内容仍可正常编辑）
        const va = node.attrs.vAlign || ''
        const vAlignStyle = va === 'middle' ? ' display: flex; flex-direction: column; justify-content: center;'
                          : va === 'bottom' ? ' display: flex; flex-direction: column; justify-content: flex-end;'
                          : va === 'top' ? ' display: flex; flex-direction: column; justify-content: flex-start;'
                          : ''
        const dirStyle = node.attrs.textDirection === 'vertical' ? ' writing-mode: vertical-rl; text-orientation: mixed;'
                       : node.attrs.textDirection === 'verticalLeft' ? ' writing-mode: vertical-lr; text-orientation: mixed; rotate: 180deg;'
                       : ''
        return ['div', {
          class: 'text-box',
          'data-shape': shape,
          style: baseStyle + ' ' + (shapeStyles[shape] || '') + widthStyle + floatStyle + vAlignStyle + dirStyle,
        }, 0]
      },
      parseDOM: [{
        tag: 'div.text-box',
        getAttrs: (dom: HTMLElement) => {
          const border = dom.style.border || ''
          const bwMatch = border.match(/^(\d+(?:\.\d+)?)px/)
          const borderW = bwMatch ? parseFloat(bwMatch[1]) : 1
          const bs = dom.style.borderStyle
          const lineStyle = bs === 'dotted' ? 'dot' : (bs === 'dashed' || !bs) ? 'dash' : 'solid'
          return {
            bgColor: dom.style.backgroundColor || '#fef3c7',
            borderColor: dom.style.borderColor || '#f59e0b',
            shape: dom.getAttribute('data-shape') || 'rect',
            width: parseInt(dom.style.width) || 0,
            float: dom.style.float === 'left' ? 'left' : dom.style.float === 'right' ? 'right' : '',
            borderW,
            lineStyle,
          }
        },
      }],
    },

    // === 脚注引用（P1） ===
    footnote: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: { content: { default: '' }, num: { default: 1 } },
      // 对齐 MS Word：正文脚注引用为【纯上标数字】（无方括号），随正文字号缩放。
      // 旧版 [n] 方括号视觉上不像 Word；line-height:0 防止上标撑高行距。
      toDOM: (node) => ['sup', { class: 'footnote-ref', title: node.attrs.content, 'data-footnote-num': node.attrs.num, style: 'color: #4f46e5; cursor: pointer; font-size: 0.75em; line-height: 0; vertical-align: super' }, String(node.attrs.num)],
      parseDOM: [{ tag: 'sup.footnote-ref', getAttrs: (dom: HTMLElement) => ({ content: dom.getAttribute('title') || '', num: parseInt(dom.getAttribute('data-footnote-num') || '1') }) }],
    },

    // === 脚注区域（文档底部） ===
    footnote_section: {
      content: 'footnote_item+',
      group: 'block',
      defining: true,
      toDOM: () => ['div', { class: 'footnote-section', style: 'border-top: 1px solid #ccc; margin-top: 32px; padding-top: 8px; font-size: 0.8em; color: #666' }, 0],
      parseDOM: [{ tag: 'div.footnote-section' }],
    },
    footnote_item: {
      content: 'inline*',
      atom: false,
      // round55：脚注条目级样式 attrs（粗/斜/下划线/字号/颜色）—— 弹窗编辑，
      // 页底脚注区渲染 + docx 往返（footnotes.xml w:rPr）保真。
      toDOM: (node) => {
        const st = node.attrs || {}
        const bodyStyle = [
          st.bold ? 'font-weight: 700' : '',
          st.italic ? 'font-style: italic' : '',
          st.underline ? 'text-decoration: underline' : '',
          st.fontSize ? `font-size: ${st.fontSize}pt` : '',
          st.color ? `color: #${String(st.color).replace('#', '')}` : '',
        ].filter(Boolean).join('; ')
        return ['div', { class: 'footnote-item', style: 'margin: 2px 0' },
          ['sup', { class: 'footnote-num', style: 'color: #4f46e5; margin-right: 4px', contenteditable: 'false' }, `${node.attrs.num}.`],
          ['span', { class: 'footnote-body', style: bodyStyle || undefined }, 0]]
      },
      parseDOM: [{ tag: 'div.footnote-item' }],
      attrs: {
        num: { default: 1 },
        bold: { default: false },
        italic: { default: false },
        underline: { default: false },
        fontSize: { default: 0 },
        color: { default: '' },
      },
    },

    // === 目录条目（可点击跳转 + 点线引导符 + 页码，对齐 MS Word 目录外观） ===
    // page 属性由分页引擎回报后回填（updateTocPageNumbers），与 Word 的“更新域”等价。
    tocLink: {
      inline: true, group: 'inline', atom: true,
      attrs: { target: { default: '' }, label: { default: '' }, page: { default: '' }, level: { default: 1 } },
      toDOM: (node) => {
        const wrap = document.createElement('span')
        wrap.className = 'sam-toc-link'
        wrap.setAttribute('data-target', node.attrs.target || '')
        const txt = document.createElement('span')
        txt.className = 'sam-toc-text'
        txt.textContent = node.attrs.label || ''
        const leader = document.createElement('span')
        leader.className = 'sam-toc-leader'
        const pg = document.createElement('span')
        pg.className = 'sam-toc-page'
        pg.textContent = node.attrs.page || ''
        wrap.append(txt, leader, pg)
        return wrap
      },
      parseDOM: [{ tag: 'span.sam-toc-link', getAttrs: (dom: any) => ({
        target: dom.getAttribute('data-target') || '',
        label: dom.querySelector('.sam-toc-text')?.textContent || dom.textContent || '',
        page: dom.querySelector('.sam-toc-page')?.textContent || '',
        level: parseInt(dom.getAttribute('data-level') || '1') || 1,
      }) }],
    },

    // === 书签（P1） ===
    bookmark: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: { name: { default: '' } },
      toDOM: (node) => ['a', { name: node.attrs.name, class: 'bookmark', style: 'color: #94a3b8' }, '⚓'],
      parseDOM: [{ tag: 'a.bookmark' }],
    },

    // === 批注标记（P1） ===
    comment_mark: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: { id: { default: '' }, author: { default: '' }, text: { default: '' } },
      // round31（用户报告"文档有批注但没显示"）：批注正文/面板都在，但
      // atom 节点无内容 → span 宽度为 0，正文中完全不可见。渲染一个
      // 可见的黄色圆点标记（对齐 MS Word 批注锚点视觉），hover 提示
      // 批注内容，点击定位到右侧批注卡片。
      toDOM: (node) => ['span', { class: 'comment-mark', 'data-comment-id': node.attrs.id, 'data-author': node.attrs.author, 'data-text': node.attrs.text, title: (node.attrs.author ? node.attrs.author + ': ' : '') + (node.attrs.text || '').slice(0, 60), style: 'background: #fef3c7; border-bottom: 1px dashed #f59e0b; cursor: pointer; display: inline-block; width: 0.72em; height: 0.72em; border-radius: 50%; margin: 0 2px; vertical-align: super; font-size: 0.7em' }, 0],
      parseDOM: [{ tag: 'span.comment-mark' }],
    },

    hard_break: {
      inline: true, group: 'inline', selectable: false,
      toDOM: () => ['br'],
      parseDOM: [{ tag: 'br' }]
    },

    text: { group: 'inline' }
  },

  marks: {
    // === 基础 ===
    bold: { toDOM: () => ['strong', 0], parseDOM: [{ tag: 'strong' }, { tag: 'b' }] },
    italic: { toDOM: () => ['em', 0], parseDOM: [{ tag: 'em' }, { tag: 'i' }] },
    underline: { toDOM: () => ['u', 0], parseDOM: [{ tag: 'u' }] },
    strikethrough: { toDOM: () => ['s', 0], parseDOM: [{ tag: 's' }, { tag: 'strike' }, { style: 'text-decoration: line-through' }] },
    code: { toDOM: () => ['code', 0], parseDOM: [{ tag: 'code' }] },

    // === 上标/下标（P0） ===
    superscript: { toDOM: () => ['sup', 0], parseDOM: [{ tag: 'sup' }, { style: 'vertical-align: super' }] },
    subscript: { toDOM: () => ['sub', 0], parseDOM: [{ tag: 'sub' }, { style: 'vertical-align: sub' }] },

    // === 字体排版 ===
    fontSize: {
      attrs: { size: { validate: 'string' } },
      // line-height: 1.15 keeps caret height close to the font size (Word-like).
      toDOM: (mark) => ['span', { style: `font-size: ${mark.attrs.size}; line-height: 1.15` }, 0],
      parseDOM: [{ tag: 'span[style]', getAttrs: (d: HTMLElement) => d.style.fontSize ? { size: d.style.fontSize } : false }]
    },
    // 字符间距（字间距）：与字号一样是字符级标记，作用于选区/后续输入
    charSpacing: {
      attrs: { value: { validate: 'string' } }, // 如 "1px" / "0.5pt" / "2px"
      toDOM: (mark) => ['span', { style: `letter-spacing: ${mark.attrs.value}` }, 0],
      parseDOM: [{ tag: 'span[style]', getAttrs: (d: HTMLElement) => d.style.letterSpacing ? { value: d.style.letterSpacing } : false }]
    },
    fontFamily: {
      attrs: { font: { validate: 'string' } },
      // 渲染时追加系统兜底字体链：商业字体（如方正系列）在大多数机器上
      // 未安装，WebView2 会直接 fallback 到默认西文字体导致中文显示异常。
      // 追加 SimSun / Microsoft YaHei / sans-serif 保证中文始终正确渲染。
      toDOM: (mark) => ['span', { style: `font-family: "${mark.attrs.font}", SimSun, "Microsoft YaHei", sans-serif` }, 0],
      parseDOM: [{ tag: 'span[style]', getAttrs: (d: HTMLElement) => d.style.fontFamily ? { font: d.style.fontFamily.split(',')[0].replace(/["']/g, '').trim() } : false }]
    },
    textColor: {
      attrs: { color: { validate: 'string' } },
      toDOM: (mark) => ['span', { style: `color: ${mark.attrs.color}` }, 0],
      parseDOM: [{ tag: 'span[style]', getAttrs: (d: HTMLElement) => d.style.color ? { color: d.style.color } : false }]
    },
    highlight: {
      attrs: { color: { default: 'yellow' } },
      toDOM: (mark) => ['span', { style: `background-color: ${mark.attrs.color}` }, 0],
      parseDOM: [{ tag: 'span[style]', getAttrs: (d: HTMLElement) => d.style.backgroundColor ? { color: d.style.backgroundColor } : false }]
    },

    // === 链接 ===
    link: {
      attrs: { href: { validate: 'string' } },
      inclusive: false,
      toDOM: (mark) => ['a', { href: mark.attrs.href, target: '_blank', rel: 'noopener' }, 0],
      parseDOM: [{ tag: 'a[href]', getAttrs: (d: HTMLElement) => ({ href: d.getAttribute('href') || '' }) }]
    },

    // === 艺术字效果（P2） ===
    wordArt: {
      attrs: { style: { default: 'shadow' } }, // shadow | gradient | glow | outline | 3d
      toDOM: (mark) => {
        const s = mark.attrs.style
        const styles: Record<string, string> = {
          shadow: 'text-shadow: 2px 2px 4px rgba(0,0,0,0.4)',
          gradient: 'background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text',
          glow: 'text-shadow: 0 0 10px rgba(79,70,229,0.6), 0 0 20px rgba(79,70,229,0.4)',
          outline: '-webkit-text-stroke: 2px #4f46e5; -webkit-text-fill-color: transparent',
          '3d': 'text-shadow: 1px 1px 0 #ccc, 2px 2px 0 #bbb, 3px 3px 0 #aaa, 4px 4px 6px rgba(0,0,0,0.3)',
        }
        return ['span', { class: 'word-art', style: styles[s] || styles.shadow }, 0]
      },
      parseDOM: [{ tag: 'span.word-art', getAttrs: (d: HTMLElement) => ({ style: d.className.split(' ').find(c => c.startsWith('art-'))?.replace('art-','') || 'shadow' }) }]
    },

    // === 修订追踪（P1） ===
    insert_track: {
      attrs: { author: { default: '' } },
      toDOM: (mark) => ['span', { class: 'track-insert', style: 'color: #10b981; text-decoration: underline' }, 0],
      parseDOM: [{ tag: 'span.track-insert' }],
    },
    delete_track: {
      attrs: { author: { default: '' } },
      toDOM: (mark) => ['span', { class: 'track-delete', style: 'color: #ef4444; text-decoration: line-through' }, 0],
      parseDOM: [{ tag: 'span.track-delete' }],
    },
  }
})
