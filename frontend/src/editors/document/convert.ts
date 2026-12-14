import { Schema, Mark, Node } from 'prosemirror-model'
import type { Document, Block, Inline, PageNumberConfig, Comment } from '../../types/udm'

// 段落/标题的格式化属性键（统一存于 UDM 的 props 中，确保 Go 往返与 docx 导出保留）
const PARA_PROP_KEYS = [
  'indent', 'indentLeft', 'indentRight', 'firstLine', 'hanging',
  'lineHeight', 'spaceBefore', 'spaceAfter',
  'lineSpacingKind', 'lineSpacingValue',
  'keepLines', 'keepWithNext', 'pageBreakBefore', 'outlineLevel',
  'border', 'shading', 'columnSpan', 'dropCap', 'letterSpacing', 'rtl',
]

function extractParaProps(attrs: any): any {
  const props: any = {}
  for (const k of PARA_PROP_KEYS) {
    if (attrs[k] !== undefined && attrs[k] !== '' && attrs[k] !== 0 && attrs[k] !== false) props[k] = attrs[k]
  }
  return props
}

function applyParaAttrsFromProps(b: any, base: any): any {
  const props = b.props || {}
  const a = { ...base }
  for (const k of PARA_PROP_KEYS) {
    if (props[k] !== undefined) a[k] = props[k]
    else if (b[k] !== undefined) a[k] = b[k] // 兼容旧版顶层字段
  }
  return a
}

// UDM → ProseMirror 转换
export function udmToProseMirror(udm: Document, schema: Schema): Node {
  const blocks: Node[] = (udm.blocks || []).map((b) => blockToPM(b, schema, udm.comments))
  const attrs: any = {}
  if (udm.pageNumber) {
    attrs.pageNumber = udm.pageNumber
  }
  return schema.node('doc', attrs, blocks)
}

function blockToPM(b: Block, schema: Schema, comments?: Comment[]): Node {
  const t = blockType(b)
  switch (t) {
    case 'heading': {
      const h = b as any
      return schema.node('heading', applyParaAttrsFromProps(h, { level: h.level, id: h.id || '', style: h.style || '', align: h.align || '' }), inlineToPM(h.inline, schema, comments))
    }
    case 'paragraph': {
      const p = b as any
      const pr = p.props || {}
      // 导入的 Word 自动目录条目：一个可点击跳转的 tocLink（点线引导符 + 右对齐页码）
      if (Number(pr.tocLevel) > 0) {
        const link = schema.nodes.tocLink.create({
          target: pr.tocTarget || '',
          label: pr.tocLabel || p.inline?.[0]?.content || '',
          page: pr.tocPage != null ? String(pr.tocPage) : '',
          level: Number(pr.tocLevel) || 1,
        })
        return schema.node('paragraph', applyParaAttrsFromProps(p, { style: 'TOC Entry', align: '', id: '' }), [link])
      }
      return schema.node('paragraph', applyParaAttrsFromProps(p, { style: p.style || '', align: p.align || '', id: p.id || '' }), inlineToPM(p.inline, schema, comments))
    }
    case 'codeBlock': {
      const c = b as any
      return schema.node('code_block', {}, c.code ? schema.text(c.code) : [])
    }
    case 'bulletList': {
      const l = b as any
      const items = (l.items || []).map((item: any) =>
        schema.node(
          'list_item',
          {},
          (Array.isArray(item) ? item : [item]).map((ib: any) => blockToPM(ib, schema, comments)),
        )
      )
      return schema.node(
        l.ordered ? 'ordered_list' : 'bullet_list',
        l.ordered ? { style: l.style || '', start: Number(l.start) || 1 } : {},
        items,
      )
    }
    case 'image': {
      const im = b as any
      return schema.node('image', { src: im.src, alt: im.alt || '', width: im.width || 0, height: im.height || 0, float: im.float || '', align: im.align || '' })
    }
    case 'math': {
      const m = b as any
      return schema.node('math', { latex: m.formula || m.latex || '', inline: !!m.inline, omml: m.omml || '' })
    }
    case 'textbox': {
      const tb = b as any
      // 内部块递归转为 PM 节点
      const inner = (Array.isArray(tb.inline) ? tb.inline : []).map((ib: Block) => blockToPM(ib, schema, comments))
      return schema.node('text_box', {
        bgColor: tb.bgColor || '#fef3c7',
        borderColor: tb.borderColor || '#f59e0b',
        shape: tb.shape || 'rect',
        width: Number(tb.width) || 0,
        float: tb.float || '',
        borderW: Number(tb.borderW) || 1,
        lineStyle: tb.lineStyle || 'solid',
        vAlign: tb.vAlign || '',
        textDirection: tb.textDirection || '',
      }, inner)
    }
    case 'formula' in (b as any) && (b as any).formula: {
      const m = b as any
      return schema.node('math', { latex: m.formula || '', inline: !!m.inline, omml: m.omml || '' })
    }
    case 'pageBreak': {
      const pb = b as any
      return schema.node('page_break', { restart: !!pb.restart, startNumber: Number(pb.startNumber) || 1 })
    }
    case 'footnote_section': {
      const fs = b as any
      // round55：条目样式（items[].style）→ footnote_item attrs
      const items = (fs.items || []).map((item: any) =>
        schema.node(
          'footnote_item',
          {
            num: Number(item.num) || 1,
            bold: !!(item.style && item.style.bold),
            italic: !!(item.style && item.style.italic),
            underline: !!(item.style && item.style.underline),
            fontSize: Number(item.style && item.style.fontSize) || 0,
            color: (item.style && item.style.color) || '',
          },
          inlineToPM(Array.isArray(item.inline) ? item.inline : (item.inline ? [item.inline] : []), schema, comments),
        ),
      )
      return schema.node('footnote_section', {}, items)
    }
    case 'table': {
      const tb = b as any
      // UDM width[]（列宽权重，px）→ colwidth：归一化到 NOMINAL_CONTENT_W px 后
      // 写入首行对应网格列的单元格（跨列单元格取跨越列之和）。行高同理映射 rowHeights[]。
      const widths: number[] = Array.isArray(tb.width) ? tb.width.map((w: any) => Number(w) || 0) : []
      const rowHeights: number[] = Array.isArray(tb.rowHeights) ? tb.rowHeights.map((h: any) => Number(h) || 0) : []
      const wSum = widths.reduce((a, w) => a + w, 0)
      const NOMINAL_CONTENT_W = 650 // A4 内容区近似宽（px），仅当 UDM 带权重列宽时用于归一化
      const cellToPM = (cell: any, rowIdx: number, colStart: number) => {
        let content: Node[]
        if (cell.blocks && cell.blocks.length) {
          content = cell.blocks.map((ib: Block) => blockToPM(ib, schema, comments))
        } else if (cell.inline && cell.inline.length) {
          content = [schema.node('paragraph', {}, inlineToPM(cell.inline, schema, comments))]
        } else {
          content = [schema.node('paragraph', {})]
        }
        const cs = cell.colSpan || 1
        let colwidth: number | null = null
        if (wSum > 0) {
          let w = 0
          for (let k = 0; k < cs; k++) w += (widths[colStart + k] || 0)
          if (w > 0) colwidth = Math.max(1, Math.round((w / wSum) * NOMINAL_CONTENT_W))
        }
        return schema.node(
          'table_cell',
          {
            colspan: cs,
            rowspan: cell.rowSpan || 1,
            colwidth,
            align: cell.align || '',
            vAlign: (cell as any).vAlign || '',
            isHeader: !!cell.isHeader,
            borderW: (cell as any).borderW ?? ((tb as any).border || 0),
            borders: (cell as any).borders || '',
            borderColor: (cell as any).borderColor || '',
          },
          content,
        )
      }
      const rows = (tb.rows || [])
        .filter((row: any[]) => row && row.length > 0)
        .map((row: any[], rowIdx: number) => {
          // 跟踪每行起始网格列（考虑 rowspan 占位）：简化处理 —— 用列累加器
          // （本实现假设无跨行的复杂场景；rowspan 场景下 colwidth 仅作用于首行）
          let colStart = 0
          const cells = row.map((cell: any) => {
            const n = cellToPM(cell, rowIdx, colStart)
            colStart += (cell.colSpan || 1)
            return n
          })
          const h = Math.round(rowHeights[rowIdx] || 0)
          return schema.node('table_row', { height: h > 0 ? h : 0 }, cells)
        })
      return schema.node('table', { align: tb.align || '' }, rows)
    }
    default:
      return schema.node('paragraph', {}, schema.text('[unsupported block]'))
  }
}

function blockType(b: Block): string {
  // 显式 type 字段优先（脚注区等），且不影响无 type 的既有块
  if ((b as any).type) return (b as any).type
  if ('level' in b) return 'heading'
  if ('code' in b) return 'codeBlock'
  if ('items' in b) return 'bulletList'
  if ('formula' in b) return 'math'
  if ('src' in b && 'caption' in b) return 'image'
  if ('rows' in b) return 'table'
  // 分页符：core.PageBreak 序列化后为空对象 {}，或带 restart/startNumber 字段，
  // 没有其它块级字段，必须在此显式识别，否则会被 blockToPM 当成普通段落吞掉。
  if ('restart' in b || 'startNumber' in b) return 'pageBreak'
  if (Object.keys(b).length === 0) return 'pageBreak'
  return 'paragraph'
}

function inlineToPM(inlines: Inline[] | undefined, schema: Schema, comments?: Comment[]): Node[] {
  if (!inlines || inlines.length === 0) return []
  const result: Node[] = []
  for (const inline of inlines) {
    if ((inline as any).type === 'footnote') {
      const fn = inline as any
      result.push(schema.node('footnote', { num: Number(fn.num) || 1, content: fn.content || '' }))
    } else if ('formula' in inline || (inline as any).omml) {
      // 行内公式（round46）：InlineMath {formula, omml} → math_inline 原子节点
      // （PM 行内节点必须显式 inline:true —— 单独的节点类型，见 schema 注释）。
      // OMML 原文存 attr 供保存回写。
      const m = inline as any
      result.push(schema.node('math_inline', { latex: m.formula || '', omml: m.omml || '' }))
    } else if ('src' in inline) {
      // 内联图片（如 OLE .doc 提取的 PICF 图片，base64 data URI）。
      // 必须用 inline 原子节点 inlineImage（schema.image 是 block 节点，
      // 塞进段落会触发 ProseMirror 内容校验崩溃）。块级图片仍由 blockToPM 处理。
      const im = inline as any
      const attrs: any = { src: im.src }
      if (im.width) attrs.width = im.width
      if (im.height) attrs.height = im.height
      result.push(schema.node('inlineImage', attrs))
    } else if ('url' in inline) {
      const h = inline as any
      const mark = schema.marks.link.create({ href: h.url })
      const inner = inlineToPM(Array.isArray(h.text) ? h.text : (h.text ? [h.text] : []), schema, comments)
      inner.forEach((n) => {
        if (n.isText) result.push(schema.text(n.text!, [mark]))
        else result.push(n)
      })
    } else if ('content' in inline) {
      const t = inline as any
      const marks: Mark[] = []
      // 修订追踪：type==='track' 时还原 insert/delete 标记
      if (t.type === 'track' && (t.track === 'insert' || t.track === 'delete')) {
        const mk = t.track === 'insert' ? 'insert_track' : 'delete_track'
        marks.push((schema.marks as any)[mk].create({ author: t.author || '' }))
      }
      if (t.bold) marks.push(schema.marks.bold.create())
      if (t.italic) marks.push(schema.marks.italic.create())
      if (t.under) marks.push(schema.marks.underline.create())
      if (t.strike) marks.push(schema.marks.strikethrough.create())
      if (t.style === 'code') marks.push(schema.marks.code.create())
      if (t.superscript) marks.push(schema.marks.superscript.create())
      if (t.subscript) marks.push(schema.marks.subscript.create())
      if (t.font) marks.push(schema.marks.fontFamily.create({ font: t.font }))
      // 字号：优先后端 fontSize（单位：磅），统一转换为 px 存入 mark，避免与工具栏(pt/px 混用)不一致。
      // 1pt = 96/72 px。导出时再转回磅值写回后端。
      const fs = (t as any).fontSize
      if (fs != null) {
        const pt = typeof fs === 'number' ? fs : parseFloat(fs)
        if (!isNaN(pt)) {
          const px = Math.max(1, Math.round(pt * 96 / 72))
          marks.push(schema.marks.fontSize.create({ size: `${px}px` }))
        }
      } else if (t.size) marks.push(schema.marks.fontSize.create({ size: t.size }))
      if (t.color) marks.push(schema.marks.textColor.create({ color: t.color }))
      if (t.highlight) marks.push(schema.marks.highlight.create({ color: t.highlight }))
      if (t.content) result.push(schema.text(t.content, marks))
      // 批注锚点：在该文本后插入 comment_mark 原子节点；
      // 批注作者/正文从 udm.comments 按 id 查找（docx 解析时正文存于 comments）
      if (t.commentId) {
        const c = comments?.find((cm) => cm.id === t.commentId)
        result.push(schema.nodes.comment_mark.create({
          id: t.commentId,
          author: c?.author || 'User',
          text: c?.content || '',
        }))
      }
    }
  }
  return result
}

// ProseMirror → UDM 转换
// 顶层块序列化缓存：ProseMirror 节点不可变，未改动的块在新 doc 里是同一个对象引用。
// 每次按键都全量重算所有块（实测 500 段文档 6.5ms/次）是编辑卡顿的主因；
// 命中缓存后只需重算真正改动的那几块。WeakMap 随节点一起回收，不长期占内存。
const blockUdmCache = new WeakMap<Node, Block | null>()
// 块的批注缓存：批注收集原本是整篇 descendants 遍历（10 万字符文档实测 ~2.7ms），
// 跟块序列化一样可以按顶层块缓存，没改动的块直接复用。
const blockCommentCache = new WeakMap<Node, Comment[]>()

export function proseMirrorToUDM(doc: Node, opts?: { pageNumber?: PageNumberConfig }): Document {
  const blocks: Block[] = []
  doc.forEach((node) => {
    let b = blockUdmCache.get(node)
    if (b === undefined) {
      b = pmToBlock(node)
      blockUdmCache.set(node, b)
    }
    if (b) blocks.push(b)
  })
  const out: Document = { meta: { title: 'Untitled' }, blocks }
  // 批注：从 PM 文档收集 comment_mark 同步到 udm.comments（emitDoc/保存共用此路径，
  // docx 导出据此写 word/comments.xml）。按顶层块缓存，只扫描改动过的块。
  const comments: Comment[] = []
  doc.forEach((node) => {
    let list = blockCommentCache.get(node)
    if (list === undefined) {
      list = []
      node.descendants((n: any) => {
        if (n.type.name === 'comment_mark') {
          list!.push({
            id: String(n.attrs.id || ''),
            author: n.attrs.author || 'User',
            content: n.attrs.text || '',
          })
        }
      })
      blockCommentCache.set(node, list)
    }
    if (list.length) comments.push(...list)
  })
  if (comments.length) out.comments = comments
  if (opts && opts.pageNumber) out.pageNumber = opts.pageNumber
  return out
}

function pmToBlock(node: Node): Block | null {
  switch (node.type.name) {
    case 'paragraph':
      return { inline: pmToInline(node), style: node.attrs.style || '', align: node.attrs.align || '', id: node.attrs.id || '', props: extractParaProps(node.attrs) }
    case 'heading':
      return { level: node.attrs.level, inline: pmToInline(node), style: node.attrs.style || '', id: node.attrs.id || '', align: node.attrs.align || '', props: extractParaProps(node.attrs) }
    case 'bullet_list':
    case 'ordered_list': {
      const items: Block[][] = []
      node.forEach((item) => {
        const itemBlocks: Block[] = []
        item.forEach((ib) => {
          const b = pmToBlock(ib)
          if (b) itemBlocks.push(b)
        })
        items.push(itemBlocks)
      })
      // round48：start（起始编号）随样式一起入 UDM，保存到 numbering.xml
      // 的 w:start / lvlOverride，重新打开时还原（自定义"起始编号"往返保真）
      const ordered = node.type.name === 'ordered_list'
      const start = ordered ? (Number(node.attrs.start) || 1) : 1
      return { items, ordered, style: node.attrs.style || '', ...(ordered && start !== 1 ? { start } : {}) }
    }
    case 'code_block':
      return { code: node.textContent, language: '' }
    case 'blockquote': {
      const inner = node.firstChild
      if (inner) return { inline: pmToInline(inner), style: 'quote', align: '' }
      return { inline: [], style: 'quote', align: '' }
    }
    case 'image':
      // 保留尺寸/浮动/对齐（此前硬编码 0，导致保存后重开变成默认 400x300）
      return { src: node.attrs.src, alt: node.attrs.alt || '', width: Number(node.attrs.width) || 0, height: Number(node.attrs.height) || 0, float: node.attrs.float || '', align: node.attrs.align || '' } as any
    case 'horizontal_rule':
      // 水平线：用底边框段落表示（写器 paraBorderXML 渲染为 w:pBdr，加载后样式保留）
      return { inline: [], style: '', align: '', props: { border: 'bottom' } } as any
    case 'page_break':
      return { restart: !!node.attrs.restart, startNumber: Number(node.attrs.startNumber) || 1 }
    case 'math':
      // round46：OMML 原文随公式透传（未编辑时导出直写原文，保真）
      return { formula: node.attrs.latex || '', inline: !!node.attrs.inline, omml: node.attrs.omml || '' }
    case 'text_box': {
      const tb = node as any
      const inner = tb.children.map((ib: Node) => pmToBlock(ib)).filter(Boolean)
      return {
        type: 'textbox',
        inline: inner,
        bgColor: tb.attrs.bgColor || '#fef3c7',
        borderColor: tb.attrs.borderColor || '#f59e0b',
        shape: tb.attrs.shape || 'rect',
        width: Number(tb.attrs.width) || 0,
        float: tb.attrs.float || '',
        borderW: Number(tb.attrs.borderW) || 1,
        lineStyle: tb.attrs.lineStyle || 'solid',
        vAlign: tb.attrs.vAlign || '',
        textDirection: tb.attrs.textDirection || '',
      } as any
    }
    case 'footnote':
      return { type: 'footnote', num: Number(node.attrs.num) || 1, content: node.attrs.content || '' } as any
    case 'footnote_section': {
      // round55：样式 attrs → items[].style（docx 写器输出 footnotes.xml w:rPr）
      const items = node.children.map((item: any) => {
        const a = item.attrs || {}
        const hasStyle = a.bold || a.italic || a.underline || Number(a.fontSize) > 0 || a.color
        return {
          num: Number(a.num) || 1,
          inline: item.childCount > 0 ? pmToInline(item) : [],
          ...(hasStyle ? {
            style: {
              bold: !!a.bold,
              italic: !!a.italic,
              underline: !!a.underline,
              fontSize: Number(a.fontSize) || 0,
              color: String(a.color || '').replace('#', ''),
            },
          } : {}),
        }
      })
      return { type: 'footnote_section', items } as any
    }
    case 'table': {
      // 单元格内容是 block+（段落），必须逐块序列化；此前误用 pmToInline
      // 导致单元格文字全部丢失（inline: []），保存重开后表格变成空表。
      // 列宽/行高：网格列宽取自首行各单元格 colwidth 之和（跨列均摊），
      // 以 px 写入 UDM width[]（docx 写器按相对权重归一化到内容区宽，比例保持）；
      // 仅当全部首行格都有 colwidth 时才输出 width，避免半定义状态。
      const gridRows: { cells: any[]; gridCols: number }[] = node.children.map((row: any) => {
        const cells: any[] = []
        let c = 0
        row.children.forEach((cell: any) => {
          const blocks: Block[] = []
          cell.forEach((cc: Node) => {
            const b = pmToBlock(cc)
            if (b) blocks.push(b)
          })
          const cs = (cell.attrs.colspan as number) || 1
          cells.push({
            blocks: blocks.length ? blocks : [{ inline: [] }],
            colSpan: cs,
            rowSpan: (cell.attrs.rowspan as number) || 1,
            colwidth: Number(cell.attrs.colwidth) || 0,
            align: (cell.attrs.align as string) || '',
            vAlign: (cell.attrs.vAlign as string) || '',
            isHeader: !!cell.attrs.isHeader,
            borders: (cell.attrs.borders as string) || undefined,
            borderColor: (cell.attrs.borderColor as string) || undefined,
            borderW: (cell.attrs.borderW as number) || undefined,
          })
          c += cs
        })
        return { cells, gridCols: c }
      })
      const cols = Math.max(0, ...gridRows.map((r) => r.gridCols))
      const firstRow = gridRows[0]?.cells || []
      const allW = cols > 0 && firstRow.length > 0 && firstRow.every((c: any) => (c.colwidth || 0) > 0)
      const width = allW
        ? firstRow.map((c: any) => Math.round(c.colwidth))
        : undefined
      const rowHeights = node.children
        .map((row: any) => Math.round(Number((row.attrs as any)?.height) || 0))
      const hasHeights = rowHeights.some((h) => h > 0)
      const rows = gridRows.map(({ cells, gridCols: _gc }) =>
        cells.map(({ colwidth: _cw, ...rest }: any) => rest),
      )
      const out: any = { rows }
      if (width) out.width = width
      if (hasHeights) out.rowHeights = rowHeights
      // round31：表格水平对齐往返（docx w:tblPr/w:jc ↔ PM table.align）
      if (node.attrs.align) out.align = node.attrs.align
      return out
    }
    default:
      return null
  }
}

function pmToInline(node: Node): Inline[] {
  const result: Inline[] = []
  node.forEach((child) => {
    if (!child.isText) {
      if (child.type.name === 'tocLink') {
        // 目录条目导出为“标题\t页码”文本：docx 渲染器对 TOC Entry 样式段落
        // 生成右对齐点线制表位，\t 转成 <w:tab/>，Word/WPS 中呈现标准目录外观
        const label = child.attrs.label || ''
        const page = child.attrs.page ? String(child.attrs.page) : ''
        result.push({ content: page ? `${label}\t${page}` : label } as any)
      } else if (child.type.name === 'footnote') {
        // 脚注引用：内联原子节点必须序列化，否则保存后正文中的 [n] 标记消失
        result.push({ type: 'footnote', num: Number(child.attrs.num) || 1, content: child.attrs.content || '' } as any)
      } else if (child.type.name === 'inlineImage') {
        // 内联图片：保留 src 与尺寸
        result.push({ src: child.attrs.src, width: Number(child.attrs.width) || 0, height: Number(child.attrs.height) || 0 } as any)
      } else if (child.type.name === 'math' || child.type.name === 'math_inline') {
        // 行内公式（round46）：按 InlineMath 序列化（Go 端按 formula/omml 字段识别），
        // OMML 原文随行透传 —— 未编辑的公式导出时直写原文
        result.push({ type: 'math', formula: child.attrs.latex || '', omml: child.attrs.omml || '' } as any)
      } else if (child.type.name === 'comment_mark') {
        // 批注标记：输出为带 commentId 的空文本；评论正文由 proseMirrorToUDM
        // 收集进 document.comments（docx 导出写 comments.xml）
        result.push({ content: '', commentId: String(child.attrs.id || '') } as any)
      }
      return
    }
    const marks = child.marks
    const text = child.text || ''
    // 修订追踪：检测 insert/delete track mark，输出为 track 行内以持久化
    const insMark = marks.find((m) => m.type.name === 'insert_track')
    const delMark = marks.find((m) => m.type.name === 'delete_track')
    const trackMark = insMark || delMark
    if (trackMark) {
      const bold = marks.some((m) => m.type.name === 'bold')
      const italic = marks.some((m) => m.type.name === 'italic')
      const under = marks.some((m) => m.type.name === 'underline')
      const strike = marks.some((m) => m.type.name === 'strikethrough')
      const code = marks.some((m) => m.type.name === 'code')
      const sup = marks.some((m) => m.type.name === 'superscript')
      const sub = marks.some((m) => m.type.name === 'subscript')
      const fontMark = marks.find((m) => m.type.name === 'fontFamily')
      const sizeMark = marks.find((m) => m.type.name === 'fontSize')
      const colorMark = marks.find((m) => m.type.name === 'textColor')
      const hlMark = marks.find((m) => m.type.name === 'highlight')
      result.push({
        type: 'track',
        track: insMark ? 'insert' : 'delete',
        author: trackMark.attrs.author || '',
        content: text, bold, italic, under, strike,
        style: code ? 'code' : '',
        superscript: sup || undefined,
        subscript: sub || undefined,
        font: fontMark?.attrs.font,
        fontSize: sizeMark ? Math.max(0.5, Math.round(parseFloat(sizeMark.attrs.size) * 72 / 96 * 2) / 2) : undefined,
        color: colorMark?.attrs.color,
        highlight: hlMark?.attrs.color,
      } as any)
      return
    }
    const bold = marks.some((m) => m.type.name === 'bold')
    const italic = marks.some((m) => m.type.name === 'italic')
    const under = marks.some((m) => m.type.name === 'underline')
    const strike = marks.some((m) => m.type.name === 'strikethrough')
    const code = marks.some((m) => m.type.name === 'code')
    const sup = marks.some((m) => m.type.name === 'superscript')
    const sub = marks.some((m) => m.type.name === 'subscript')
    const fontMark = marks.find((m) => m.type.name === 'fontFamily')
    const sizeMark = marks.find((m) => m.type.name === 'fontSize')
    const colorMark = marks.find((m) => m.type.name === 'textColor')
    const hlMark = marks.find((m) => m.type.name === 'highlight')
    const charSpacingMark = marks.find((m) => m.type.name === 'charSpacing')
    const link = marks.find((m) => m.type.name === 'link')
    if (link) {
      result.push({
        url: link.attrs.href,
        text: [{ content: text, bold, italic, under, strike, style: code ? 'code' : '', letterSpacing: charSpacingMark?.attrs.value }]
      })
    } else {
      result.push({
        content: text, bold, italic, under, strike,
        style: code ? 'code' : '',
        superscript: sup || undefined,
        subscript: sub || undefined,
        font: fontMark?.attrs.font,
        fontSize: sizeMark ? Math.max(0.5, Math.round(parseFloat(sizeMark.attrs.size) * 72 / 96 * 2) / 2) : undefined,
        color: colorMark?.attrs.color,
        highlight: hlMark?.attrs.color,
        letterSpacing: charSpacingMark?.attrs.value,
      } as any)
    }
  })
  return result
}
