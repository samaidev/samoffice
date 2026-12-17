// 打开文件的纯路由逻辑：把 UDM 文档里的表格块转为表格编辑器数据，并按扩展名决定打开到哪个视图。
// 抽成无依赖的纯函数，便于在 Node 中做自动化测试（保证交付前真正验证过）。

export interface SheetData {
  name: string
  cells: Record<string, any>
}

export type OpenTab =
  | 'document'
  | 'spreadsheet'
  | 'slide'
  | 'markdown'
  | 'html'
  | 'pdf'
  | 'about'

export interface SlideRun {
  text?: string
  color?: string
  sizePt?: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  font?: string
  // round73：删除线 + 字符间距（选定文字格式）
  strike?: boolean
  spc?: number
  sub?: boolean
  sup?: boolean
  math?: string // round80：公式 LaTeX（Word 引擎 OMML→LaTeX，前端 KaTeX 渲染）
}

export interface SlidePara {
  align?: string // l|c|r
  marL?: number // 段落左缩进（EMU）
  indent?: number // 首行缩进 EMU（负=悬挂）
  hasIndent?: boolean
  masterMarL?: number
  masterIndent?: number
  hasMasterIndent?: boolean
  lineHeight?: number // 段落行距倍数（spcPct）
  spaceBeforePct?: number
  spaceBeforePt?: number
  hasSpaceBefore?: boolean
  masterSpcBefPct?: number
  masterSpcBefPt?: number
  runs?: SlideRun[]
}

export interface SlideShape {
  kind: string // text | rect | pic
  type?: string // rect/ellipse/triangle/... 几何预设（保存时映射为 PPTX prstGeom）
  x: number; y: number; cx: number; cy: number // EMU
  fill?: string // #RRGGBB 或 url("data:...")
  text?: string
  color?: string
  sizePt?: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  font?: string
  align?: string // l|c|r
  vanchor?: string // t|ctr|b
  img?: string // data URL
  geom?: string // PPTX prstGeom 原始值
  ph?: string // 占位符类型
  lineColor?: string // 形状边框色（a:ln）
  lineWpt?: number // 边框宽（磅）
  gradient?: string // 渐变 "RRGGBB,RRGGBB"
  fillAlpha?: number // 填充不透明度百分比（缺省/100 = 不透明）
  fillNone?: boolean // 显式无填充（a:noFill / a:alpha=0）
  path?: string // 自由曲线 custGeom（SVG d，坐标基于 pathW×pathH）
  pathW?: number
  pathH?: number
  pathStroke?: number // 路径描边宽（与 pathW 同尺度的局部单位）
  padL?: number // 文字左内边距（EMU，来自 a:bodyPr/@lIns）
  gradAlpha?: string // 渐变停止点不透明度 "a1,a2"（百分比）
  lineAlpha?: number // 描边不透明度百分比
  shadow?: boolean // 外阴影
  glow?: boolean // 发光
  glowColor?: string // 发光色
  rotation?: number // 旋转角度（度）
  bullet?: boolean // 项目符号
  numbered?: boolean // 编号列表
  lineHeight?: number // 行距倍数
  indent?: number // 缩进层级
  link?: string // 超链接 URL
  paras?: SlidePara[] // 逐段逐 run 完整样式
  groupId?: string // 所属组合 ID（同组形状连续存储，写回时包为 p:grpSp）
}

export interface SlideData {
  title: string
  content: string
  notes?: string
  bg?: string
  shapes?: SlideShape[]
  transition?: string // 切换效果：fade/push/wipe/cover/cut/zoom/morph
  pageW?: number // 页面宽度 EMU
  pageH?: number // 页面高度 EMU
  masterShapes?: SlideShape[] // 母版形状（随首页携带；母版视图可编辑，对齐 MS PPT 母版）
  bgImg?: string        // round58：背景纹理图（data URL，bgRef → 主题 blipFill）
  bgImgTileW?: number   // 平铺宽（1/100000 %，0 = stretch）
  bgImgTileH?: number
  handoutMaster?: {     // round66：讲义母版（随首页携带；讲义母版视图编辑，打印讲义时应用）
    header: string      // 页眉
    footer: string      // 页脚
    date: string        // 日期
    pageOn: boolean     // 页码开关
    fontSize: number    // 字号 pt
    color: string       // 文字颜色
  }
  // round71：标题/正文直接文字样式（工具栏颜色/字号/字体对聚焦文本生效的落盘字段）
  titleStyle?: { color?: string; fontSize?: number; fontFamily?: string }
  contentStyle?: { color?: string; fontSize?: number; fontFamily?: string }
  // round73：标题/正文选定文字富文本（runs 带 bold/italic/underline/strike/color/sizePt/font/spc）
  titleParas?: SlidePara[]
  contentParas?: SlidePara[]
}

export interface OpenDecision {
  tab: OpenTab
  sheets: SheetData[] | null
  slides: SlideData[] | null
}

// 将 UDM 文档中的表格块（xlsx 每个 sheet 对应一个 Table，序列化后只有 rows/style，无 type）转换为表格编辑器所需的 sheet 数据
export function tablesToSheets(doc: any): SheetData[] | null {
  const blocks: any[] = (doc && doc.blocks) || []
  const tables = blocks.filter(
    (b) => b && (b.type === 'table' || (b.rows && Array.isArray(b.rows))),
  )
  if (!tables.length) return null
    return tables.map((tb: any, i: number) => {
      const cells: Record<string, any> = {}
      ;(tb.rows || []).forEach((row: any[], r: number) => {
        ;(row || []).forEach((cell: any, c: number) => {
          const inline: any[] = (cell && cell.inline) || []
          const text = inline
            .map((inl: any) => (inl ? inl.content ?? inl.text ?? '' : ''))
            .join('')
          // 取第一个带样式的行内文本的颜色/对齐/填充/斜体/字号
          const first: any = inline.find((inl: any) => inl && typeof inl === 'object') || {}
          const style: any = {
            value: text,
            bold: !!(cell && cell.isHeader) || !!first.bold,
          }
  if (first.italic) style.italic = true
  if (first.under) style.under = true
  if (first.strike) style.strike = true
  if (first.color) style.color = first.color
  if (first.align) style.align = first.align
  if (first.bg) style.bg = first.bg
  if (first.fontSize) style.fontSize = first.fontSize
  if (first.fontFamily) style.fontFamily = first.fontFamily
          if (text || (cell && cell.isHeader)) {
            cells[`${r}-${c}`] = style
          }
        })
      })
      return { name: (tb && tb.style) || `Sheet${i + 1}`, cells }
    })
}

// 判断路径是否应走表格（电子表格）视图
export function isSpreadsheetPath(path: string): boolean {
  return /\.(xlsx|xlsm|xls|csv)$/i.test(path || '')
}

// Markdown 文件 → MD 标签页（分屏编辑 + 实时预览）
export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx|txt)$/i.test(path || '')
}

// HTML 文件 → HTML 标签页
export function isHtmlPath(path: string): boolean {
  return /\.(html?|htm)$/i.test(path || '')
}

// PDF 文件 → PDF 标签页（用 blob URL 由 PdfViewer 加载）
export function isPdfPath(path: string): boolean {
  return /\.pdf$/i.test(path || '')
}

// 演示文稿文件 → slide 视图
export function isSlidePath(path: string): boolean {
  return /\.(pptx|ppt|ppsx|pps|potx|pot|pptm|ppsm)$/i.test(path || '')
}

// 从 UDM 文档的 RawBlock(kind==='slide') 中提取幻灯片数据。
// pptx 解析器会把每张幻灯片存为 RawBlock{Data:{title,bullets,notes}}。
export function rawBlocksToSlides(doc: any): SlideData[] | null {
  const blocks: any[] = (doc && doc.blocks) || []
  let firstBgImg: string | undefined
  const slides: SlideData[] = []
  for (const b of blocks) {
    // RawBlock 序列化后只有 kind/data 字段（无 type 字段），故用 b.kind 判断
    if (b && b.kind === 'slide' && b.data) {
      const d = b.data
      const bullets: string[] = Array.isArray(d.bullets) ? d.bullets : []
      const shapes: SlideShape[] = Array.isArray(d.shapes)
        ? d.shapes.map((s: any) => ({
            kind: s.kind,
            x: Number(s.x) || 0,
            y: Number(s.y) || 0,
            cx: Number(s.cx) || 0,
            cy: Number(s.cy) || 0,
            fill: typeof s.fill === 'string' ? s.fill : undefined,
            text: typeof s.text === 'string' ? s.text : undefined,
            color: typeof s.color === 'string' ? s.color : undefined,
            sizePt: typeof s.sizePt === 'number' ? s.sizePt : undefined,
            bold: !!s.bold,
            italic: !!s.italic,
            underline: !!s.underline,
            font: typeof s.font === 'string' ? s.font : undefined,
            align: typeof s.align === 'string' ? s.align : undefined,
            vanchor: typeof s.vanchor === 'string' ? s.vanchor : undefined,
            img: typeof s.img === 'string' ? s.img : undefined,
            geom: typeof s.geom === 'string' ? s.geom : undefined,
            ph: typeof s.ph === 'string' ? s.ph : undefined,
            lineColor: typeof s.lineColor === 'string' ? s.lineColor : undefined,
            lineWpt: typeof s.lineWpt === 'number' ? s.lineWpt : undefined,
            gradient: typeof s.gradient === 'string' ? s.gradient : undefined,
            fillAlpha: typeof s.fillAlpha === 'number' ? s.fillAlpha : undefined,
            fillNone: !!s.fillNone,
            path: typeof s.path === 'string' ? s.path : undefined,
            pathW: typeof s.pathW === 'number' ? s.pathW : undefined,
            pathH: typeof s.pathH === 'number' ? s.pathH : undefined,
            pathStroke: typeof s.pathStroke === 'number' ? s.pathStroke : undefined,
            padL: typeof s.padL === 'number' ? s.padL : undefined,
            gradAlpha: typeof s.gradAlpha === 'string' ? s.gradAlpha : undefined,
            lineAlpha: typeof s.lineAlpha === 'number' ? s.lineAlpha : undefined,
            shadow: !!s.shadow,
            glow: !!s.glow,
            glowColor: typeof s.glowColor === 'string' ? s.glowColor : undefined,
            rotation: typeof s.rotation === 'number' ? s.rotation : undefined,
            bullet: !!s.bullet,
            numbered: !!s.numbered,
            lineHeight: typeof s.lineHeight === 'number' ? s.lineHeight : undefined,
            indent: typeof s.indent === 'number' ? s.indent : undefined,
            link: typeof s.link === 'string' ? s.link : undefined,
            groupId: typeof s.groupId === 'string' ? s.groupId : undefined,
            paras: Array.isArray(s.paras)
              ? s.paras.map((p: any) => ({
                  align: typeof p?.align === 'string' ? p.align : undefined,
                  marL: typeof p?.marL === 'number' ? p.marL : undefined,
                  indent: typeof p?.indent === 'number' ? p.indent : undefined,
                  hasIndent: !!p?.hasIndent,
                  masterMarL: typeof p?.masterMarL === 'number' ? p.masterMarL : undefined,
                  masterIndent: typeof p?.masterIndent === 'number' ? p.masterIndent : undefined,
                  hasMasterIndent: !!p?.hasMasterIndent,
                  lineHeight: typeof p?.lineHeight === 'number' ? p.lineHeight : undefined,
                  spaceBeforePct: typeof p?.spaceBeforePct === 'number' ? p.spaceBeforePct : undefined,
                  spaceBeforePt: typeof p?.spaceBeforePt === 'number' ? p.spaceBeforePt : undefined,
                  hasSpaceBefore: !!p?.hasSpaceBefore,
                  masterSpcBefPct: typeof p?.masterSpcBefPct === 'number' ? p.masterSpcBefPct : undefined,
                  masterSpcBefPt: typeof p?.masterSpcBefPt === 'number' ? p.masterSpcBefPt : undefined,
                  // round58：段落级项目符号（母版样式继承的橙色圆点）
                  bullet: !!p?.bullet,
                  bulletChar: typeof p?.bulletChar === 'string' ? p.bulletChar : undefined,
                  bulletColor: typeof p?.bulletColor === 'string' ? p.bulletColor : undefined,
                  numbered: !!p?.numbered,
                  runs: Array.isArray(p?.runs)
                    ? p.runs.map((r: any) => ({
                        text: typeof r?.text === 'string' ? r.text : undefined,
                        color: typeof r?.color === 'string' ? r.color : undefined,
                        sizePt: typeof r?.sizePt === 'number' ? r.sizePt : undefined,
                        bold: !!r?.bold,
                        italic: !!r?.italic,
                        underline: !!r?.underline,
                        font: typeof r?.font === 'string' ? r.font : undefined,
                        strike: !!r?.strike,
                        spc: typeof r?.spc === 'number' ? r.spc : undefined,
                        sub: !!r?.sub,
                        sup: !!r?.sup,
                        math: typeof r?.math === 'string' && r.math ? r.math : undefined,
                      }))
                    : [],
                }))
              : undefined,
          }))
        : []
      slides.push({
        title: typeof d.title === 'string' ? d.title : '',
        content: bullets.join('\n'),
        notes: typeof d.notes === 'string' ? d.notes : '',
        bg: typeof d.bg === 'string' ? d.bg : undefined,
        shapes,
        transition: typeof d.transition === 'string' ? d.transition : undefined,
        pageW: typeof d.pageW === 'number' ? d.pageW : undefined,
        pageH: typeof d.pageH === 'number' ? d.pageH : undefined,
        // round58：背景纹理图（去重 —— 同一主题图只随首页传输，其余引用共享）
        bgImg: (typeof (d as any).bgImg === 'string' && (d as any).bgImg) ? ((firstBgImg ??= (d as any).bgImg)) : undefined,
        bgImgTileW: typeof (d as any).bgImgTileW === 'number' ? (d as any).bgImgTileW : undefined,
        bgImgTileH: typeof (d as any).bgImgTileH === 'number' ? (d as any).bgImgTileH : undefined,
        masterShapes: Array.isArray((d as any).masterShapes) ? (d as any).masterShapes : undefined,
        // round66：讲义母版（随首页携带 —— 讲义母版视图编辑/恢复）
        handoutMaster: (d as any).handoutMaster && typeof (d as any).handoutMaster === 'object' && slides.length === 0
          ? (d as any).handoutMaster : undefined,
        // round73：标题/正文选定文字富文本（占位符 paras —— runs 含 strike/spc）
        titleParas: Array.isArray((d as any).titleParas) ? (d as any).titleParas : undefined,
        contentParas: Array.isArray((d as any).contentParas) ? (d as any).contentParas : undefined,
      })
    }
  }
  return slides.length ? slides : null
}

// 统一的打开决策：
//  - 表格类文件（xlsx/csv/xls）→ spreadsheet 视图
//  - 演示文稿（pptx/ppt 等）→ slide 视图
//  - Markdown（.md/.markdown/.mdx）→ markdown 视图
//  - HTML（.html/.htm）→ html 视图
//  - PDF → pdf 视图
//  - 其余（docx/doc/rtf 等）→ document 视图
export function decideOpen(path: string, document: any): OpenDecision {
  if (isSpreadsheetPath(path)) {
    const sheets = tablesToSheets(document)
    return { tab: 'spreadsheet', sheets: sheets || [{ name: 'Sheet1', cells: {} }], slides: null }
  }
  if (isSlidePath(path)) {
    const slides = rawBlocksToSlides(document)
    return { tab: 'slide', sheets: null, slides: slides || [] }
  }
  if (isMarkdownPath(path)) return { tab: 'markdown', sheets: null, slides: null }
  if (isHtmlPath(path)) return { tab: 'html', sheets: null, slides: null }
  if (isPdfPath(path)) return { tab: 'pdf', sheets: null, slides: null }
  return { tab: 'document', sheets: null, slides: null }
}
