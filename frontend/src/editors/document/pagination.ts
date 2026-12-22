import { Plugin, PluginKey } from 'prosemirror-state'
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view'
import { cellDomStyle } from './schema'

export interface PageMetrics {
  /** 每页正文区高度（px）：整页高 - 上下边距 */
  pageContentPerPage: number
  /** 页与页之间的可见空白间隔（px） */
  gap: number
  /** 上边距（px） */
  marginTop: number
  /** 下边距（px） */
  marginBottom: number
  /** 整页高度（px），用于末页至少撑满一张纸 */
  pageHeightPx: number
  /** 缩放比例（1 = 100%），用于把 getBoundingClientRect 的视觉像素归一化为布局像素 */
  zoom: number
  /** 正文内容区宽度（px，= 纸张宽 - 左右边距），用于测量脚注区高度 */
  pageContentWidth?: number
  /** 收起页间空白（对齐 MS Word 双击页间空白）：
   * true = 页步长压到正文区高度 per，内容区逐页紧贴拼接，
   * 纸页只画内容条（页0保留顶部边距区），页间以 1px 分隔线分界；
   * false = 常规纸张模型（pageStep = pageHeightPx + gap）。 */
  collapse?: boolean
}

/** 单张纸页矩形，坐标为“编辑器内容相对坐标”（与子节点 offsetTop 同坐标系） */
export interface PageRect {
  top: number
  height: number
}

const paginationKey = new PluginKey<DecorationSet>('pagination')

/**
 * 真正的“页面视图”分页引擎（唯一真相源）：
 * - 测量每个顶级块的真实渲染高度，逐页累加；
 * - 当累加高度超过单页正文区高度，或遇到显式分页符 / 段前分页时，在该块前“断页”；
 * - 断页节点加 margin-top，使其精确落到下一页顶部，形成干净的白边；
 * - 据实际内容位置算出每张纸页矩形（top/height），回报 React 绘制背景纸页层，
 *   从而保证“白边空白 / 背景纸页边界 / 显式分页符”三者位置完全一致。
 *
 * 关键点：测量时剔除上一次断页 margin 造成的整体下移，还原节点的“自然位置”，
 * 这样反复重算时断页判定稳定、不会因已应用的 margin 而失真。
 */
export function createPaginationPlugin(
  getMetrics: () => PageMetrics,
  onCount: (n: number) => void,
  onPages?: (rects: PageRect[], contentMaxY: number) => void,
  onBlockPages?: (pages: number[]) => void,
) {
  let scheduled = false
  let lastPageSig = ''
  let lastBlockPagesSig = ''
  let lastPgLogSig = ''
  let lastSigLogTs = 0
  let lastSkipSig = ''
  let lastDocSig = ''
  let lastContentMaxY = 0
  // round90：记录上轮分页结束时的布局高度签名（块高之和+滚动高+列宽），
  // heal 阶段若发现布局高度已变（字体/行高度量晚到），清行表缓存并整篇重排。
  let layoutSigAtRecompute = ''
  const layoutSigOf = (d: HTMLElement) => {
    let sum = 0
    const kids = d.children
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i] as HTMLElement
      if (el.classList && el.classList.contains('ProseMirror-widget')) continue
      // 排除含行级断点 widget 的段落：其高度随断点 margin 修正变化（校验轮
      // 每次微调都会改变高度），不应被当作“字体/行高度量变化”触发整篇重排。
      if (el.querySelector && el.querySelector('.pg-linebreak')) continue
      sum += el.offsetHeight
    }
    return d.clientWidth + ':' + sum
  }
  // round70 脚注预留状态（根治“脚注覆盖正文”）：
  // 每页正文可用高度 = per - 该页脚注区高度。脚注属于哪一页依赖分页结果，
  // 分页容量又依赖脚注高度 —— 两阶段收敛：本轮用上一轮的预留表排版，
  // 排完按脚注引用的实际页码重新测量，预留表变化则下一帧再排一次（有界 4 轮）。
  // 预留表 = page -> 脚注区高度（px，含分隔线/内边距/行高）。
  let fnReserve = new Map<number, number>()
  let fnRounds = 0
  let fnDocSize = -1
  // 脚注预留收敛状态：预留表只增不减（按页取最大值），避免回环时丢预留；
  // 同一布局键内限制轮次，防止长文档打开时反复重排
  let fnLayoutKeyPrev = ''
  // 空闲自愈唤醒钩子（由 view() 注册；重算完成/文档变化时重置节拍）
  let healKick: (() => void) | null = null
  // 标记：本事务仅改不影响版式的节点 attrs（如目录页码回填），跳过重分页
  let skipNextDocRecompute = false
  const fnMeasureCache = new Map<string, number>()
  // round45 震荡抑制状态：分页结果在两个布局间永久翻转（A→B→A→…）时，
  // dispatch ↔ 重算闭环永不收敛（用户报告：打开大文档卡死/打不开 + 图片跳动）。
  // 检测到签名回环即冻结输出，保持上一轮稳定布局；文档或页面度量真正变化时解除。
  let oscRecentSigs: string[] = []
  let oscDocSize = -1
  let oscMetricsSig = ''
  let oscLogged = false
  // PAGINATION_DEBUG / PAGINATION_RENDER 调试日志默认关闭（每条 ~20KB，
  // 开启时写 ~/.samoffice/boot.log 会膨胀至数百 MB 并拖慢启动，见 round45）。
  // 需要诊断时在前端控制台执行 localStorage.setItem('samoffice_pgdebug','1') 后刷新。
  let pgDebug = false
  try { pgDebug = typeof localStorage !== 'undefined' && localStorage.getItem('samoffice_pgdebug') === '1' } catch { /* ignore */ }
  // round40（用户反馈"无法跨行/跨段落/中间几个字多选"）：
  // 拖选进行中（mousedown 已按下且未 mouseup）挂起全部重算/校验/heal。
  // 根因：PM 拖选每帧产生 selection 事务 → view.update → schedule →
  // recompute（pg-measuring 布局扰动）+ 装饰 dispatch → PM selectionToDOM
  // 把 DOM selection 重置回 state.selection（collapsed）—— 浏览器原生
  // 拖选永远建立不起来（多页文档必现，单页因装饰签名稳定而不显）。
  // 挂起期间记录 pending，mouseup 后补一轮重算，保证拖拽结束分页收敛。
  let mouseDownActive = false
  let pendingAfterGesture = false
  const armGestureWatch = (view: EditorView) => {
    const dom = view.dom as HTMLElement
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return
      mouseDownActive = true
      pendingAfterGesture = false
    }
    const onUp = () => {
      if (!mouseDownActive) return
      mouseDownActive = false
      if (pendingAfterGesture) {
        pendingAfterGesture = false
        schedule(view)
      }
    }
    window.document.addEventListener('mousedown', onDown, true)
    window.addEventListener('mouseup', onUp, true)
    return () => {
      window.document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('mouseup', onUp, true)
    }
  }

  // 测量可拆块（段落/标题/代码块）内部“行首”位置：
  // 返回 [{offset, top, height}]，offset 为块内字符偏移（用于换算文档 pos），
  // top 为该行首相对块顶的像素（布局像素，未缩放，与 naturalTop 同坐标系）。
  //
  // round46 根因修复（用户报告：仍有整行越出页面下直角 7~25px）：
  // 旧实现按“折行候选字符”（空格 / 连字符 / CJK 之后）逐字采样 rect，
  // 只有这些位置才会被记录成一行。但浏览器实际折行还可能发生在：
  //   - 拉丁长词内部（word-break / overflow-wrap 断词）、
  //   - 紧跟在行内原子（公式 / 图片 / 脚注引用）之后、
  //   - 段内显式换行 (<br>) 之后、
  // 这些行首永远测不到 → 行表少一行 → 断点被插到【下一行】行首，
  // 导致整行越出下直角（实测页 76/92/112 分别越界 18/7/25px，恰为一个行高）。
  // 现改为直接读取浏览器排版出的【全部行盒】：对每个文本节点用
  // Range.getClientRects() 取它的每个行内片段（一次布局查询 / 节点，不是
  // 一次 / 字符，性能优于旧采样法），再按行聚类、用 posAtCoords 把行盒
  // 映射回 PM 位置。行盒即排版真值，不存在采样遗漏
  // （对应 LibreOffice SwTextFrame::GetLine 逐行走行的做法）。
  //
  // 缓存：按 (节点 key, 布局宽) 缓存行表，文档/几何未变时在增量编辑、
  // 校验轮、heal 重算之间复用。key = 块节点引用（PM 节点不可变，内容一变
  // 即新引用，天然失效）；布局宽 = clientWidth（缩放/改边距后失效）。
  const lineTopsCache = new Map<any, { w: number; h: number; rows: { offset: number; top: number; height: number }[] }>()
  // DOM 元素 → 上次缓存行表时的自然高（pg-measuring 下测得）。heal 用它
  // 与当前渲染高的“去断点 margin 估算值”对比，检测字体/行高度量晚到导致的
  // 行表失效（实测自然高 780→540 而缓存行间距仍 26px，少断一行、正文越出下直角）。
  const lineCacheHByEl = new WeakMap<HTMLElement, number>()
  // 子块几何缓存（表格行/列表条目）：key = 块节点引用（内容变更即新引用失效），
  // 值附带测量时的布局宽（clientWidth），宽变（缩放/边距变化）即失效。
  // 打开大文档时 heal/校验轮的重复重算不再对每张表逐行 rect。
  const subTopsCache = new Map<any, { w: number; sep: boolean; tops: { top: number; h: number }[] }>()
  // 行内原子/NodeView 元素：其内部 DOM（如 KaTeX 文本）不属于正文文本，
  // 既不计入字符偏移，也不参与行首测量。
  const isAtomDom = (n: Node): boolean => {
    if (n.nodeType !== Node.ELEMENT_NODE) return false
    const e = n as HTMLElement
    const cl = e.classList
    if (cl && (cl.contains('sam-math') || cl.contains('ProseMirror-widget') || cl.contains('pg-linebreak'))) return true
    if (e.getAttribute('contenteditable') === 'false') return true
    const t = e.tagName
    return t === 'IMG' || t === 'BR' || t === 'SVG'
  }
  const measureLineTops = (el: HTMLElement, blockFrom: number, nodeKey?: any, view?: EditorView): { offset: number; top: number; height: number }[] => {
    const cacheW = el.clientWidth
    const cacheH = el.offsetHeight
    if (nodeKey) {
      const hit = lineTopsCache.get(nodeKey)
      // round90：行高可能因 WebKit 字形回退/字体度量切换而在首次排版后变化，
      // 仅比宽度会命中旧行表（实测自然高从 780→540 而缓存行间距仍 26px），
      // 模型与渲染错位 → 分页推下量少算、正文越出下直角。
      if (hit && hit.w === cacheW && hit.h === cacheH) {
        lineCacheHByEl.set(el, hit.h)
        return hit.rows
      }
    }
    const blockH = cacheH
    const res: { offset: number; top: number; height: number }[] = []
    const cacheAndReturn = (rows: { offset: number; top: number; height: number }[]) => {
      if (nodeKey) {
        if (lineTopsCache.size > 4096) lineTopsCache.clear()
        lineTopsCache.set(nodeKey, { w: cacheW, h: cacheH, rows })
      }
      lineCacheHByEl.set(el, cacheH)
      return rows
    }
    // 无 view（无法把 DOM 行盒映射回文档位置）时退化为“整块一行”：
    // 牺牲行级拆分，但绝不产生落在错误位置的断点。
    if (!view) return cacheAndReturn(blockH > 0 ? [{ offset: 0, top: 0, height: blockH }] : [])

    const elTop = el.getBoundingClientRect().top
    // 块内容区间（PM 绝对 pos）：断点只能落在 (innerFrom, innerTo) 内。
    const blk = (() => { try { return view.state.doc.nodeAt(blockFrom) } catch { return null } })()
    const innerFrom = blockFrom + 1
    const innerSize = blk ? blk.content.size : 0
    const innerTo = innerFrom + innerSize
    const normOffset = (p: number): number | null => {
      if (!blk || innerSize <= 0) return null
      if (p < innerFrom || p > innerTo) return null
      return p - innerFrom
    }
    // 行内文本与行内原子的“行内片段矩形”（客户端像素，行盒真值）。
    type Cand = { offset: number; top: number; bottom: number }
    const cands: Cand[] = []
    const range = document.createRange()
    // 行距（用于行聚类与行首索引二分的容差）
    const cs = getComputedStyle(el)
    let pitch = parseFloat(cs.lineHeight)
    if (!(pitch > 0)) pitch = (parseFloat(cs.fontSize) || 16) * 1.4
    // 行片段 → 文本节点内字符索引：二分查找首个“字符矩形顶 >= 该行顶”的字符。
    // 纯几何映射，不依赖视口：posAtCoords 走 elementFromPoint/caretFromPoint，
    // 对滚动到视口外的段落（长文档绝大多数内容）拿不到或拿错位置；
    // 也不依赖字符分类（长英文词内折行、行内原子后换行都能定位）。
    const lineStartIndex = (tn: Text, lineTopRel: number, lineHRel: number): number => {
      const len = tn.length
      // round89（用户报告“很多页面内容超过四角直角”，如第 23 页）：
      // WebKit 对“折到下一行的行首字符”的单字符 Range 矩形会返回跨两行的
      // 异常矩形（top 落在上一行、height≈2×行高、width≈整行），用 top 做
      // 二分判定会把行首少算几个字符（如把行首 41 算成 42）——行级断点
      // 因此插到行中间，WebKit 会把该行后半截挤到新行（多出一整行），且
      // 断点推下量按错误行顶计算，整段越出页面下直角。
      // 改用单字符矩形 bottom 与“本行片段底边”比较：WebKit 异常矩形的
      // bottom 仍落在本行底边，Chrome 也一致，两种引擎都能定位真正行首。
      const th = lineTopRel + Math.max(1, lineHRel * 0.5)
      let lo = 0
      let hi = len
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        range.setStart(tn, mid)
        range.setEnd(tn, Math.min(mid + 1, len))
        const r = range.getBoundingClientRect()
        // 零宽/零高字符（软连字符、零宽空格等）不参与判定
        if (!(r.height > 0 && r.width > 0)) { lo = mid + 1; continue }
        if (r.bottom - elTop >= th) hi = mid
        else lo = mid + 1
      }
      return Math.min(lo, len)
    }
    const pushTextRect = (tn: Text, rect: DOMRect) => {
      if (!(rect.height > 0 && rect.width > 0)) return
      let pos: number | null = null
      try { pos = view.posAtDOM(tn, lineStartIndex(tn, rect.top - elTop, rect.height)) } catch { pos = null }
      const off = pos === null ? null : normOffset(pos)
      if (off === null) return
      cands.push({ offset: off, top: rect.top - elTop, bottom: rect.bottom - elTop })
    }
    const pushAtomRect = (rect: DOMRect, pos: number | null) => {
      if (!(rect.height > 0 && rect.width > 0)) return
      const off = pos === null ? null : normOffset(pos)
      if (off === null) return
      cands.push({ offset: off, top: rect.top - elTop, bottom: rect.bottom - elTop })
    }
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const tn = node as Text
        if (!(tn.textContent || '').length) return
        // 一个文本节点的 getClientRects() = 它按折行切出的每个片段，
        // 每个片段恰好对应一个行盒 —— 这是排版真值，不用猜折行位置。
        range.selectNodeContents(tn)
        let rects: DOMRect[] = []
        try { rects = Array.from(range.getClientRects()) } catch { rects = [] }
        for (const r of rects) pushTextRect(tn, r)
        return
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return
      const e = node as HTMLElement
      const cl = e.classList
      // 分页 widget 自身不参与测量（零高、且位置由装饰决定）
      if (cl && (cl.contains('pg-linebreak') || cl.contains('ProseMirror-widget'))) return
      if (isAtomDom(node)) {
        // 行内原子（行内公式 / 图片 / 脚注引用）：位于行首时必须被记录，
        // 否则该行测不到、断点插到其后文本上（公式留在上一页）。
        let pos: number | null = null
        if (e.parentNode) {
          const idx = Array.prototype.indexOf.call(e.parentNode.childNodes, e)
          if (idx >= 0) { try { pos = view.posAtDOM(e.parentNode, idx) } catch { pos = null } }
        }
        pushAtomRect(e.getBoundingClientRect(), pos)
        return
      }
      for (const c of Array.from(node.childNodes)) walk(c)
    }
    walk(el)

    // 按“行”聚类：同一行可能有多个文本片段（行内公式/图片把一行切成几段），
    // 它们的矩形垂直方向大幅重叠；相邻行盒则只有行高间距。
    cands.sort((a, b) => (a.top - b.top) || (a.offset - b.offset))
    const sameLine = (a: Cand, b: Cand): boolean => {
      const ov = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      if (ov > 0) {
        const minH = Math.min(a.bottom - a.top, b.bottom - b.top)
        if (ov >= minH * 0.6) return true
      }
      return Math.abs(a.top - b.top) < pitch * 0.55
    }
    const lines: Cand[] = []
    for (const c of cands) {
      const last = lines[lines.length - 1]
      if (last && sameLine(last, c)) {
        // 行首取该行所有片段中最靠前的文档位置
        if (c.offset < last.offset) last.offset = c.offset
        if (c.bottom > last.bottom) last.bottom = c.bottom
        if (c.top < last.top) last.top = c.top
      } else {
        lines.push({ offset: c.offset, top: c.top, bottom: c.bottom })
      }
    }
    // 断点偏移必须严格递增，且必须留出后续内容（offset < innerSize）：
    // 回退/越界都会把 widget 插到上一行或块末尾，造成重复断行或丢行。
    const kept: Cand[] = []
    for (const ln of lines) {
      const min = kept.length ? kept[kept.length - 1].offset + 1 : 0
      const off = Math.max(min, ln.offset)
      if (off > innerSize - 1) continue
      kept.push({ offset: off, top: ln.top, bottom: ln.bottom })
    }
    for (let i = 0; i < kept.length; i++) {
      const next = kept[i + 1]
      const h = (next ? next.top : blockH) - kept[i].top
      res.push({ offset: kept[i].offset, top: kept[i].top, height: Math.max(1, h) })
    }
    // round41（用户报告：EMC 合同文档内容大量超出页面四角直角范围）：
    // 纯图片段 / 空文本段没有任何文本节点，walk 收集不到任何行 ——
    // 行级断页循环零次、renderedBottom 停留在 blockTop（漏掉整块高度），
    // 图片整块压过页底 contentBottom（实测 216px 图片段越界 128px），
    // 且后续块连锁偏移进页底空白带。兜底：无行时把整块当作一行，
    // 行级判定自然生效（放不下当前页就整块推到下一页内容区顶）。
    if (res.length === 0 && blockH > 0) {
      res.push({ offset: 0, top: 0, height: blockH })
    }
    return cacheAndReturn(res)
  }

  const recompute = (view: EditorView) => {
    scheduled = false
    try {
      const m = getMetrics()
      const per = m.pageContentPerPage
      if (!per || per <= 0) return
      // 脚注预留：文档变化时重置收敛轮次（保留上一轮预留表作为种子）
      const fnDocNow = view.state.doc.content.size
      if (fnDocNow !== fnDocSize) { fnDocSize = fnDocNow; fnRounds = 0 }
      // 该页正文可用高度 = 内容区高度 - 该页脚注区高度。
      // 下限 120px：测量异常/超长脚注不允许把整页正文吃空（超长脚注由页内溢出处理）。
      const availOf = (pg: number) => Math.max(120, per - (fnReserve.get(pg) || 0))
      const dom = view.dom as HTMLElement
      const topCount = view.state.doc.childCount
      // 收集顶级块的位置、节点与其 DOM 元素。
      // 关键：用 view.nodeDOM(from) 逐个配对，绝不用 dom.children 下标配对 ——
      // 顶层若出现额外 DOM 元素（如被 ProseMirror 提升到顶层的行级断点 widget），
      // 下标配对会从该处起整体错位，块高/块顶全部张冠李戴，后续所有分页失效。
      const froms: number[] = []
      const nodes: any[] = []
      const children: HTMLElement[] = []
      let domOk = true
      view.state.doc.forEach((node, from) => {
        froms.push(from)
        nodes.push(node)
        const el = view.nodeDOM(from) as HTMLElement | null
        if (!el || el.nodeType !== 1) domOk = false
        else children.push(el)
      })
      if (!domOk || children.length !== topCount) {
        try {
          const skipSig = children.length + '/' + topCount
          if (skipSig !== lastSkipSig) {
            lastSkipSig = skipSig
            const goS = (window as any).go?.main?.App
            if (goS?.LogError) goS.LogError('PAGINATION_SKIP mapped=' + children.length + ' doc=' + topCount)
          }
        } catch { /* ignore */ }
        return
      }

      const K = children.length

      // 关键不变量（业界标准分页模型，纸张高度恒定，绝不随内容变化）：
      //   - 每张纸高度 = pageHeightPx（常量），纸与纸之间间隔 = gap。
      //   - 第 n 张纸（n 从 0 起）正文内容区顶部的“编辑器相对坐标”为
      //       pageTop(n) = n * (pageHeightPx + gap) + marginTop
      //   - 分页只决定“哪里断开”，断点处的元素被推到某张纸内容区顶部，
      //     推下的 margin-top = 目标纸坐标 - 该元素自然连续坐标（一次性正向算出，无自反馈）。
      const pageHeightPx = m.pageHeightPx
      const gap = m.gap
      // 页步长：常规 = 整页高 + 页间留白；收起页间空白（collapse，MS Word 双击页间
      // 空白合并页面的行为）= 正文区高度 per，内容区逐页紧贴 —— 页间的上下边距
      // 与留白全部折叠，仅在页界处留一条细分隔线。
      const collapse = !!m.collapse
      const pageStep = collapse ? per : (pageHeightPx + gap) // 相邻纸顶间距
      // 坐标统一到“正文内容盒坐标系”（offsetTop 体系，已不含 editor 的 marginTop padding）。
      // 因此第 n 页内容区顶 = n*pageStep（不再额外加 marginTop），断点判定直接与此比较。
      const pageTopOf = (n: number) => n * pageStep
      const blockTopY = (() => {
        // 块顶相对编辑器内容的连续坐标（不含任何断页 margin）。
        // 用 getBoundingClientRect 差值而非 offsetParent 链累加 offsetTop：
        // CSS filter / transform / contain 等属性会改变子元素的 offsetParent，
        // 导致 offsetTop 累加链在不同 UI 状态（如护眼模式切换）下整体偏移，
        // 表现为“切换护眼模式/标尺后分页和行距完全不同”。
        // rect 返回的是视觉（缩放后）像素，除以 zoom 归一化为布局像素，
        // 与 pageTopOf/pageStep 的布局坐标系一致。
        // 性能：dom 顶在首次测量时读一次缓存（旧实现每块都再读一次 dom 矩形）。
        const z = m.zoom > 0 ? m.zoom : 1
        let domTop: number | null = null
        return (el: HTMLElement) => {
          if (domTop === null) domTop = dom.getBoundingClientRect().top
          return (el.getBoundingClientRect().top - domTop) / z
        }
      })()
      const blockIndexOf = (pos: number) => {
        for (let k = 0; k < K; k++) {
          if (pos >= froms[k] && pos < froms[k] + nodes[k].nodeSize) return k
        }
        return K - 1
      }

      // 可拆块（普通段落 / 标题 / 代码块）：允许在内部“行边界”跨页断开；
      // 其余块（表格 / 图片 / 列表 / 文本框 / 分页符等）整块跳页，不可拆。
      const splittable = (name: string) =>
        name === 'paragraph' || name === 'heading' || name === 'code_block'
      // 子块级可拆：表格按 table_row、列表按 listItem 跨页断开（Word/LibreOffice 语义）。
      // 旧实现把表格/列表当不可拆整块跳页：块底只要放不下当前页就整体推到下一页，
      // 在前一页留下大片空白（用户观感“表格/文献分页不正常”）；高于一页的表格还会
      // 整块溢出下直角。现在按子块拆：能放下的行/条目留在本页，放不下的推到下一页顶。
      const rowSplittable = (name: string) =>
        name === 'table' || name === 'ordered_list' || name === 'bullet_list'

      // 测量阶段：临时把已注入的行级断点 widget margin 归零，
      // 这样读到的 offsetTop 是“纯自然连续坐标”，与上一次应用的 decoration 无关。
      // 注意：这只是读值，分页决策不依赖上一次的结果，因此不存在自反馈。
      dom.classList.add('pg-measuring')

      // 每个顶级块顶部的“自然连续坐标”（相对编辑器内容，不含断页 margin）。
      // 性能：块高一次量好缓存（旧实现主循环里每块多次 offsetHeight 读取）。
      const cumTop: number[] = children.map((el) => blockTopY(el))
      const blockHeights: number[] = children.map((el) => el.offsetHeight)

      // 子块几何：table → tbody>tr；list → li。相对块顶的像素（布局像素）。
      // 在 pg-measuring（断点 margin/top 已剔除）下测量，得到纯自然坐标。
      const subTops: { top: number; h: number }[][] = children.map(() => [])
      // 子块文档位置：node.forEach 给出 (child, offset) —— 绝对 from = 块 from + 1 + offset
      const subPos: { pos: number; size: number }[][] = children.map(() => [])
      // 表格内单元格（cellNodes[k][si][ci] = {node, pos, size}）：逐格边框归一化用（见 cellBreaks）
      const cellNodes: { node: any; pos: number; size: number }[][][] = children.map(() => [])
      for (let k = 0; k < K; k++) {
        if (!rowSplittable(nodes[k].type.name)) continue
        const nd = nodes[k]
        nd.forEach((child: any, coff: number) => {
          subPos[k].push({ pos: froms[k] + 1 + coff, size: child.nodeSize })
        })
        const el = children[k]
        const elTop = el.getBoundingClientRect().top
        const z = m.zoom > 0 ? m.zoom : 1
        if (nd.type.name === 'table') {
          // 逐行收集单元格节点与位置（用于跨页表格的逐格边框归一化）。
          // 样式从节点属性重建（cellDomStyle），绝不读 DOM —— DOM 已被上一轮
          // 装饰污染（旧透明值被烘焙后永远无法撤销，曾导致段尾行底边框消失）。
          nd.forEach((rowNode: any, rowOff: number) => {
            const cells: { node: any; pos: number; size: number }[] = []
            rowNode.forEach((cellNode: any, cellOff: number) => {
              cells.push({ node: cellNode, pos: froms[k] + 1 + rowOff + 1 + cellOff, size: cellNode.nodeSize })
            })
            cellNodes[k].push(cells)
          })
        }
        // 子块几何缓存命中：跳过逐行 rect（表格需同时匹配 border-collapse 状态）
        const isSep = nd.type.name === 'table' && el.classList.contains('pg-brk-table')
        const cacheHit = subTopsCache.get(nd)
        if (cacheHit && cacheHit.w === el.clientWidth && cacheHit.sep === isSep) {
          subTops[k] = cacheHit.tops
          continue
        }
        const rows = nd.type.name === 'table'
          ? Array.from(el.querySelectorAll('tbody > tr'))
          : Array.from(el.querySelectorAll(':scope > li'))
        for (const row of rows as HTMLElement[]) {
          const r = row.getBoundingClientRect()
          subTops[k].push({ top: (r.top - elTop) / z, h: row.offsetHeight })
        }
        if (subTopsCache.size > 512) subTopsCache.clear()
        subTopsCache.set(nd, { w: el.clientWidth, sep: isSep, tops: subTops[k] })
      }

      // 测量可拆块内部的“行首”位置（相对块顶的像素）。
      // 性能：只为真正跨页的可拆块测量。旧实现打开文档即对全部段落逐字符
      // getBoundingClientRect（大文档 10 万+ 次强制布局），首屏要等数秒。
      // 现在按需测量：块完整落在一页内时完全跳过。
      const lineTops: ({ offset: number; top: number; height: number }[] | null)[] = children.map(() => null)
      const getLineTops = (k: number) => {
        if (!lineTops[k]) lineTops[k] = measureLineTops(children[k], froms[k], nodes[k], view)
        return lineTops[k] as { offset: number; top: number; height: number }[]
      }

      // 用“绝对坐标 → 页码”直接映射（业界标准，参考 LibreOffice SwTextFrameBreak：
      // 内容位置决定所在页，而非累加 curPage）。坐标均为“正文内容盒坐标系”（不含 marginTop）。
      const pageOf = (y: number) => Math.max(0, Math.floor(y / pageStep))
      // 第 n 页“内容区底边”坐标（内容盒坐标系）：超过此线即溢出下直角
      const pageBottomOf = (n: number) => pageTopOf(n) + per

      const blockBreaks = new Set<number>() // 块级断点（from 位置）
      const lineBreaks = new Set<number>()  // 行级断点（文档 pos）
      const breakMargin = new Map<number, number>() // 断点 -> 需注入的 margin-top
      const breakDetails = new Map<number, { mt: number; landY: number; pg: number }>() // 诊断：断点落点
      const blockPage: number[] = new Array(K).fill(0)
      const actualTops: number[] = new Array(K).fill(0)

      // 记录每个块“被断点推下后”的实际底部坐标，用于最终算出真实内容总高度 → 正确页数
      let contentMaxY = 0
      // 子块级断点（表格行 / 列表条目）与表格位移补高
      const rowBreaks: { pos: number; size: number; mt: number; isTable: boolean }[] = []
      const tablePad = new Map<number, number>()
      // 跨页表格逐格边框归一化（消除 separate 模式下相邻单元格边框叠加成 2px）：
      // 非末列单元格把 border-right 颜色置透明、非段尾行单元格把 border-bottom
      // 颜色置透明，使每条内部网格线只剩一侧可见 —— 与 MS Word 折叠边框视觉一致。
      // 关键：只改【颜色】不改【宽度/样式】—— 边框仍占 1px 几何空间，
      // 行高 / 表格高度与无装饰时完全一致 → 分页测量无反馈、无双稳态震荡。
      // （曾试过 border-right/bottom:none：行高各省 1px，断行行号随装饰状态漂移，
      //   分页在两个断点间反复翻转 —— 禁止。）
      const cellBreaks: { pos: number; size: number; style: string }[] = []

      // 纯正向一次性计算：runningShift = 前面所有块累计注入的断页推下量。
      // 测量阶段（pg-measuring）已剔除全部断页 margin（块级 .pg-brk + 行级 .pg-linebreak），
      // cumTop 是纯自然坐标；这里沿文档顺序把每个块放到“自然位置 + 前面累计推下”的
      // 渲染坐标上做判定，任何一轮重算都得到完全相同的结果 —— 无自反馈、不震荡。
      // （SUPervisor FIX 2026-10-07：根治块级断点 margin 自反馈导致的 2-cycle 震荡，
      //  即“同一文档分页结果来回跳/静置时 CPU 持续重算/护眼切换后分页行距漂移”。）
      // round48 根因修复（“内容越过下直角 / 骑在页间空白带”的累积漂移）：
      // 旧实现用 runningShift 逐块累加“注入的断页 margin”推算渲染坐标，
      // 但 margin 折叠 / natGap 补偿 / 亚像素舍入让每一步都有 ~0.5~1px 误差，
      // 长文档沿 100+ 个断点累积成几十~百 px 偏差 → 行/块“放得下”的判定失准，
      // 多出的一行留在页尾（越下直角），或块顶浮进页间空白带。
      // 现改为【页锚点】模型：每页记下“本页内容区顶在自然坐标中的位置”anchorNat，
      // 所有容量判定一律用自然坐标 (natY - anchorNat + h <= per)，与累计漂移无关；
      // 渲染位移由锚点直接推导 shift = pageTop(anchorPage) - anchorNat，不再累加 ——
      // 模型与渲染恒定对齐（等价于 LibreOffice 的 frame 锚定）。
      let anchorNat = 0
      let anchorPage = 0
      let runningShift = 0
      // 把“第 pg 页内容区顶”锚定到自然坐标 natY（断点落点），并重算渲染位移
      const anchorAt = (natY: number, pg: number) => {
        anchorNat = natY
        anchorPage = pg
        runningShift = pageTopOf(pg) - natY
      }
      // 尾部“无文字内容”的连续块豁免断页（Supervisor FIX 2026-10-08）：
      // .doc 导入常在文末产生一串空段落，它们各占一行行高、逐个被断页推挤，
      // 每跨过一页就多出一张空白纸（用户主诉“文本后面大量空白页”）。
      // 这些块不含任何可见文字，豁免它们的断页决策：
      //   - 不产生断点、不进入 runningShift / contentMaxY；
      //   - 紧跟在最后一个有内容块后自然流动，不再撑出空白纸。
      // 遇到显式 page_break 即停止豁免（显式结构是作者意图，必须尊重）。
      const tailTextless = new Set<number>()
      // round87（用户报告"最后一页没有背景纸张和尺标"）：豁免只适用于文档末尾
      // 【少量】 trailing 空段落（.doc 导入常在文末产生 1~2 个空段，豁免它们
      // 防止撑出幽灵纸）。旧实现从尾部扫描时把隐藏渲染的 footnote_section
      // （display:none，零高）也当作尾部块继续向前扫，且不限数量 —— 用户在文末
      // 连续回车产生的几十个空段落全部被豁免：不产生断点、不计入 contentMaxY，
      // 整页新内容落在最后一张纸之外（无纸无标尺）。
      // 现改为：先定位最后一个有文字/显式分页符的顶级块，其后的无文字块才豁免，
      // 且豁免总数上限 8 个（超过即视为用户有意添加的内容，必须正常分页）。
      let lastTextIdx = -1
      for (let k = K - 1; k >= 0; k--) {
        const nm = nodes[k].type.name
        // 隐藏的 footnote_section（display:none）虽含脚注文本，但不是正文可见内容，
        // 不能当作"最后一个有文字块"（否则其前的尾部空段落全部失去豁免）。
        if (nm === 'footnote_section' && blockHeights[k] <= 0) continue
        // 显式分页符是作者意图的页界，等同内容锚点：其后的空段落才是"尾部"。
        if (nm === 'page_break') { lastTextIdx = k; break }
        if ((nodes[k].textContent || '').trim().length > 0) { lastTextIdx = k; break }
      }
      const TAIL_EXEMPT_MAX = 8
      let exemptCount = 0
      for (let k = K - 1; k > lastTextIdx; k--) {
        const nm = nodes[k].type.name
        if (nm === 'page_break') break
        if (rowSplittable(nm) || splittable(nm) || nm === 'paragraph' || nm === 'footnote_section') {
          // 隐藏的 footnote_section 零高不可见，豁免不占名额
          if (nm === 'footnote_section' && blockHeights[k] <= 0) { tailTextless.add(k); continue }
          if (exemptCount >= TAIL_EXEMPT_MAX) break
          tailTextless.add(k)
          exemptCount++
          continue
        }
        break
      }
      for (let k = 0; k < K; k++) {
        const name = nodes[k].type.name
        const forceBreak =
          name === 'page_break' || (nodes[k].attrs && (nodes[k].attrs as any).pageBreakBefore)
        const keepLinesK = !!(nodes[k].attrs && (nodes[k].attrs as any).keepLines)
        let blockTop = cumTop[k] + runningShift
        const blockNat = cumTop[k]
        const blockH = blockHeights[k]
        let blockPageNo = pageOf(blockTop)

        // 该块“被推下后”的实际顶部坐标（含已计算的断点 margin，用于底部累计）
        let actualTop = blockTop

        // keepWithNext（与下段同页，Word “段中不分页/与下段同页”语义之二）：
        // 处理本块 k 之前，若上一块要求与本块同页、且本块首个可见片段将被断页
        // 推离上一块所在页，则把上一块整体推到本块落点页顶部（断点整体后移）。
        // 仅处理“上一块尚未被块级断点推过、且未跨页拆分”的安全情形（否则
        // 块级 margin 与既有行级/子块级断点叠加会双重推下）。
        const prevAttrs: any = k > 0 ? (nodes[k - 1].attrs || {}) : {}
        if (
          k > 0 && prevAttrs.keepWithNext &&
          name !== 'page_break' && !forceBreak &&
          !tailTextless.has(k - 1) && !tailTextless.has(k) &&
          !blockBreaks.has(froms[k - 1]) &&
          blockHeights[k - 1] > 0 &&
          pageOf(actualTops[k - 1]) === blockPage[k - 1]
        ) {
          // 本块首个可见片段高度：段落/标题取首行，表格/列表取首行/首条目，其余取整块
          let firstTop = cumTop[k] + runningShift
          let firstH = blockHeights[k]
          if (splittable(name)) {
            const lt = getLineTops(k)
            if (lt.length) firstH = lt[0].height
          }
          else if (rowSplittable(name) && subTops[k].length) firstH = Math.min(subTops[k][0].h, per)
          firstH = Math.min(firstH, per) // 防测量异常导致的死循环
          let seamPage = pageOf(firstTop)
          // 自然坐标判定（与累计漂移无关）：本块首个片段还在本页内容区内吗
          if (cumTop[k] - anchorNat + firstH > availOf(anchorPage) - 0.5) seamPage = Math.max(seamPage, anchorPage + 1)
          if (seamPage > blockPage[k - 1]) {
            const pos = froms[k - 1]
            const prevTop = actualTops[k - 1]
            const mt = Math.max(0, pageTopOf(seamPage) - prevTop)
            if (mt > 0) {
              // 与块级断点一致：Decoration margin 会替换上一块折叠后的自然上边距，需补 natGap
              const prevNatBottom = k - 1 > 0 ? cumTop[k - 2] + blockHeights[k - 2] : 0
              const natGap = Math.max(0, cumTop[k - 1] - prevNatBottom)
              breakMargin.set(pos, mt + natGap)
              blockBreaks.add(pos)
              breakDetails.set(pos, { mt: mt + natGap, landY: prevTop + mt, pg: seamPage })
              anchorAt(cumTop[k - 1], seamPage)
              actualTops[k - 1] = prevTop + mt
              blockPage[k - 1] = seamPage
              contentMaxY = Math.max(contentMaxY, prevTop + mt + blockHeights[k - 1])
              // 关键（与下段同页推开上一块后）：本块的页顶位移变了，blockTop/
              // blockPageNo 是循环开头用旧 runningShift 算的，必须重算 ——
              // 否则本块的页码/实际顶滞后一个 mt（实测段落少算 284px，
              // 模型页码停在上一页、contentMaxY 随之少算 → 页数偏少、尾部越界）。
              blockTop = cumTop[k] + runningShift
              blockPageNo = pageOf(blockTop)
              actualTop = blockTop
            }
          }
        }

        // 尾部无文字块：豁免断页（见上方 tailTextless 注释）
        if (tailTextless.has(k)) {
          blockPage[k] = blockPageNo
          actualTops[k] = blockTop
          continue
        }

        // 零高不可拆块（如 footnote_section：NodeView 把脚注渲染到别处，本块流内高度为 0）：
        // 完全跳过断页决策。这类块的流内 rect 会随 NodeView 锚点轻微波动，
        // 若对其断页，断点会反复加上/移除，形成 2-cycle 震荡（分页结果来回跳、
        // 静置持续重算、boot.log 以 ~2条/秒 膨胀）。零高块不可见，断页毫无意义。
        // round87：此跳过必须先于 forceBreak 判定，且【不含 page_break】——
        // 分页符标记条实测高度仅 1px 但语义上必须强制断页；隐藏的 footnote_section
        // 若被当作普通不可拆块参与断页，会被一路推到文档末尾之后（实测 page 208），
        // 其块页码把 pageCount 撑大几十页，文末出现大量无内容幽灵纸。
        if (!splittable(name) && !rowSplittable(name) && name !== 'page_break' && blockH <= 0) {
          blockPage[k] = blockPageNo
          actualTops[k] = blockTop
          continue
        }

        if (rowSplittable(name) && !forceBreak) {
          // 表格 / 列表：按子块（table_row / listItem）跨页拆分。
          // - 列表条目是普通块级 li，Decoration.node 注入 margin-top 即可推到下一页顶；
          //   margin 改变流布局，后续条目自动跟随，无需逐条注入；
          // - 表格行是 table-row，CSS 不接受 margin —— 用 position:relative; top:Npx
          //   视觉位移。relative 只移动自身、不改变后续行布局，因此【断点行及其后
          //   每一行】都必须带上"累计位移"，否则断点行下移后与后续行脱节错位；
          //   最后给 table 注入 margin-bottom = 总位移，补足布局高度，
          //   保证表格后的内容正确下移。
          let subShift = 0
          let firstSubShift = 0
          let renderedSubBottom = blockTop
          let lastSubPage = blockPageNo
          const subs = subTops[k]
          const spos = subPos[k]
          const isTable = name === 'table'
          // rowShift[si] = 第 si 个子块需要携带的累计位移
          const rowShift: number[] = new Array(subs.length).fill(0)
          for (let si = 0; si < subs.length; si++) {
            const subNat = cumTop[k] + subs[si].top
            const st = blockTop + subs[si].top + subShift  // 该子块渲染顶（含更早断点位移）
            const sh = Math.min(subs[si].h, per)           // 单行/单条目高钳制，防测量异常连锁
            const sb = st + sh
            // 自然坐标判定（与累计漂移无关）
            let pg = pageOf(st)
            if (subNat - anchorNat + sh > availOf(anchorPage) - 8.0) pg = Math.max(pg, anchorPage + 1)
            lastSubPage = pg
            if (pg > pageOf(st)) {
              // 真正跨页：该子块推到 pg 页内容区顶
              const mt = Math.max(0, pageTopOf(pg) - st)
              const info = spos[si]
              if (info && mt > 0) {
                breakDetails.set(info.pos, { mt, landY: st + mt, pg })
              }
              subShift += mt
              anchorAt(subNat, pg)
              if (firstSubShift === 0) firstSubShift = mt
              renderedSubBottom = pageTopOf(pg) + sh
            } else {
              renderedSubBottom = sb
            }
            rowShift[si] = subShift
          }
          // 注入子块装饰
          for (let si = 0; si < subs.length; si++) {
            const info = spos[si]
            if (!info) continue
            if (isTable) {
              // 表格行：累计位移 > 0 的每一行都要 relative top（跟随断点行）。
              // 样式整体替换即可：table_row 的 toDOM 是裸 <tr>（无原生内联样式），
              // 绝不能拼接 DOM 现有样式 —— 那会把上一轮装饰值烘焙进新装饰，
              // 字符串逐轮增长、永不收敛（每次事务多一次冗余 dispatch）。
              if (rowShift[si] > 0) {
                rowBreaks.push({ pos: info.pos, size: info.size, mt: rowShift[si], isTable: true })
              }
            } else {
              // 列表条目：只给发生跨页的条目注入 margin-top 增量。
              // 与块级断同口径补“自然间距”natGap：Decoration margin-top 会替换
              // 条目自身的上边距并和相邻边距折叠（实测 li 间自然间距 12px），
              // 旧写法只注入增量 inc，实际位移少 natGap，每个断点亏 10~12px，
              // 沿长文档逐页累积 → 后面的页整体上浮、正文探入上一页下边距（越界）。
              const prev = si > 0 ? rowShift[si - 1] : 0
              const inc = rowShift[si] - prev
              if (inc > 0) {
                let gap: number
                if (si > 0) gap = Math.max(0, subs[si].top - (subs[si - 1].top + subs[si - 1].h))
                else {
                  const prevNatBottom = k > 0 ? cumTop[k - 1] + blockHeights[k - 1] : 0
                  gap = Math.max(0, cumTop[k] - prevNatBottom) + subs[0].top
                }
                rowBreaks.push({ pos: info.pos, size: info.size, mt: inc + gap, isTable: false })
              }
            }
          }
          if (subs.length === 0) {
            // 无子块（异常结构）：退化为整块处理，保证内容底计入
            renderedSubBottom = blockTop + blockH
          }
          // 子块断点的推下量已由 anchorAt 写入页锚点，后续块位移由锚点推导
          actualTop = blockTop + firstSubShift
          blockPage[k] = lastSubPage
          contentMaxY = Math.max(contentMaxY, renderedSubBottom)
          if (isTable && subShift > 0) {
            // 与列表/块级断同口径：margin-bottom 会替换表格自然下边距，
            // 须补上表格后的自然间距 natGap，否则每个断页表格亏 natGap px（累积上浮）。
            const nextNatGap = k + 1 < K ? Math.max(0, cumTop[k + 1] - (cumTop[k] + blockHeights[k])) : 0
            tablePad.set(froms[k], subShift + nextNatGap)
            // 逐格边框归一化：仅在表格真正发生跨页时应用（未跨页表格保持 collapse 视觉）。
            // - 非末列单元格：去 border-right（右侧线由右邻格的 border-left 提供）
            // - 非段尾行单元格：去 border-bottom（下方线由下一行格的 border-top 提供）
            // - 段尾行（每页视觉最后一行 + 表格最后一行）：保留 border-bottom，
            //   使页尾断开处有完整底边框（MS Word 行为）
            // 邻格感知（round17 修复）：仅当邻格确实有对应边（border-top/left = '1'）
            // 时才把本格的边透明化。docx 导入的自定义边框表格中，相邻行的边框
            // 组合各异（如 [1010] 行无线、表头仅底线）——旧逻辑无条件透明化，
            // 一旦邻格不提供线，该处网格线就整条消失（"边框漏线"）。
            const cells = cellNodes[k]
            // 解析单元格四边编码：'1'=有 '0'=无；空编码=四边默认有（schema 语义）
            const sideOn = (node: any, idx: number): boolean => {
              const enc: string = node?.attrs?.borders || ''
              if (enc.length !== 4) return true
              return enc[idx] === '1'
            }
            for (let si = 0; si < cells.length; si++) {
              const keepBottom = si === cells.length - 1 || (rowShift[si + 1] || 0) > (rowShift[si] || 0)
              for (let ci = 0; ci < cells[si].length; ci++) {
                const info = cells[si][ci]
                const keepRight = ci === cells[si].length - 1
                if (keepRight && keepBottom) continue // 无需调整的格子不发装饰，保持原生 toDOM 属性
                // 邻格是否提供共享线：右侧线由右邻格 border-left 提供、
                // 底部线由下一行同列格 border-top 提供（跨行/跨列对不齐时视为不提供，保守保留）
                const rightNeighbor = cells[si][ci + 1]
                const bottomNeighbor = si + 1 < cells.length ? cells[si + 1][ci] : undefined
                const dropRight = !keepRight && rightNeighbor && sideOn(rightNeighbor.node, 3)
                const dropBottom = !keepBottom && bottomNeighbor && sideOn(bottomNeighbor.node, 0)
                if (!dropRight && !dropBottom) continue
                let style = cellDomStyle(info.node)
                if (dropRight) style += ';border-right-color: transparent'
                if (dropBottom) style += ';border-bottom-color: transparent'
                cellBreaks.push({ pos: info.pos, size: info.size, style })
              }
            }
          }
        } else if (forceBreak || !splittable(name) || keepLinesK) {
          // 整块跳页：块底超过"当前页内容区底边（下直角）"或强制分页时，
          // 把整块推到能容纳它的下一页顶部，保证内容不越过页面下直角标记。
          // keepLines（段中不分页）也走整块跳页：禁止后续行级拆分，
          // 块放不下当前页时整体后移（与 Word “段中不分页”语义一致）。
          // 关键修复：原实现用 pageOf(blockBottom) > blockPageNo（块底是否跨过整页
          // 步长 pageStep）判定断页 —— 当块底落在 (下直角, 下一页步长) 区间时，
          // 内容已越过下直角却未跨过整页步长，会被误判为"无需断页"，导致最后一段/
          // 列表/表格等内容溢出页面下直角之外，不按直角标记分页。
          // 现与可拆块一致，用"块底是否超过当前页内容区底边"判定（pageBottomOf）。
          const blockBottom = blockTop + blockH
          // round31：安全余量 6px —— zoom≠100% 时 rect/z 的亚像素舍入沿
          // 长文档累积出 ~百 px 级偏差（r31 实测引擎 cumTop 与 DOM 实况差
          // 98px），临界块被漏断后骑在页间空白带（用户报告"文字落在两页
          // 之间的空白处"）。差 6px 内视为"放不下"，提前断到下页 —— 视觉
          // 无感（页底 6px 本就是排版余白），漏断风险大幅下降。
          // 容量判定改用自然坐标（与累计漂移无关）：块底相对本页锚点的偏移是否超过内容区高度。
          if (forceBreak || blockNat - anchorNat + blockH > availOf(anchorPage) - 8.0) {
            // 目标页：默认推到"块顶所在页的下一页"顶部。
            // 若块高不超过一页内容区高度（能整块放下），直接推到块底自然落在的页
            // （pageOf(blockBottom)），使整块恰好放入该页内容区内、不越下直角；
            // 块高超过一页内容区（表格/长图等）时保持推一页，允许其自然溢出。
            let targetPage = Math.max(anchorPage, blockPageNo) + 1
            if (!forceBreak && blockH <= per) {
              targetPage = Math.max(targetPage, pageOf(blockBottom))
              // 该页可能有更大的脚注预留：继续后移，直到整块能落进可用高度
              // （有界循环；块高超过一页时不可能放下，保持自然溢出）。
              let guard = 0
              while (blockH > availOf(targetPage) + 0.5 && guard++ < 32) targetPage++
            }
            const mt = Math.max(0, pageTopOf(targetPage) - blockTop)
            if (mt > 0) {
              // 应用补偿：Decoration 的内联 margin-top 会【替换】块自身的自然上边距
              // （与上一块 margin-bottom 折叠后的 g），而不是叠加。若只注入 mt，
              // 实际落点比模型高 g（实测 page_break 每个少 16px、表格少 12px），
              // 且每个块级断点累计一次 g，多页文档误差持续增长。
              // g = 块自然顶 - 上一块自然底（纯自然坐标，pg-measuring 下测量，无反馈）。
              const prevNatBottom = k > 0 ? cumTop[k - 1] + blockHeights[k - 1] : 0
              const natGap = Math.max(0, cumTop[k] - prevNatBottom)
              breakMargin.set(froms[k], mt + natGap)
              blockBreaks.add(froms[k])
            }
            breakDetails.set(froms[k], { mt, landY: blockTop + mt, pg: targetPage })
            actualTop = blockTop + mt
            // 页锚点：本块自然顶落在 targetPage 内容区顶，后续块的位移由锚点推导
            anchorAt(blockNat, targetPage)
            blockPage[k] = targetPage
          } else {
            blockPage[k] = blockPageNo
          }
          contentMaxY = Math.max(contentMaxY, actualTop + blockH)
        } else {
          // 块整体完整落在一页内 → 无需测行（首行已放得下、块底也没越下直角时，
          // 逐行判定必然无断点）。整篇只有真正跨页的少数段落才付测量成本。
          // 判定与行级断同一套安全余量（+5.5），±亚像素误差由 verifyPass/heal 兜底。
          if (blockNat - anchorNat + blockH <= availOf(anchorPage) - 8.0) {
            blockPage[k] = blockPageNo
            contentMaxY = Math.max(contentMaxY, blockTop + blockH)
          } else {
          // 可拆块：逐行判断（LibreOffice SwTextFrameBreak::IsBreakNow 语义）。
          // 关键：比较“整行底边”（top + height）与“当前页内容区底边”。
          // 仅当整行放不下当前页时才断，断点把该行推到“下一个能容纳它的页”内容区顶，
          // 新页顶端从内容区顶开始，既不超下直角、也不留白。天然支持跨任意多页。
          //
          // 修复（2026-10-07）：旧实现里 curPage 从 blockPageNo 起步、条件用
          // curPage > blockPageNo，导致“首行一旦跨页，后续所有行都被误判为跨页断行”，
          // 整段被堆到一个页顶，块高又按整块计，第二页起内容溢出下直角。
          // 现改为：每行从“上一行所在页”继续，仅当本行底边真正超出当前页底时才
          // 断到下一页；块视觉顶 = 块自然顶 + 首个断点行的推下量；内容底 = 最后一行
          // 渲染底（不是整块高度）。
          let prevLinePage = blockPageNo // 上一行所在页
          let cumShift = 0              // 块内已插入断点的累计推下量：widget margin 生效后，
                                        // 断点行及其后所有行都被推下，后续行的
                                        // “渲染坐标” = 自然坐标 + cumShift。
                                        // （SUPervisor PATCH 2026-10-07：修复多断块残留溢出）
          let firstBreakShift = 0       // 首个断点造成的块整体推下量（视觉顶偏移，诊断用）
          let renderedBottom = blockTop // 最后一行渲染后的底边（含 cumShift）
          const lines = getLineTops(k)
          for (let li = 0; li < lines.length; li++) {
            const ln = lines[li]
            const lineNat = cumTop[k] + ln.top          // 行自然顶（不含任何断点位移）
            const lineTop = blockTop + ln.top + cumShift // 行“渲染顶”（含更早断点推下）
            const lineBottom = lineTop + ln.height       // 行渲染底
            // 本行落在哪一页：自然坐标判定（行底相对本页锚点的偏移是否超过内容区）
            let pg = prevLinePage
            if (lineNat - anchorNat + ln.height > availOf(anchorPage) - 8.0) pg = Math.max(pg, anchorPage + 1)
            if (pg > prevLinePage) {
              // 真正跨页：在该行首插入断点，推到 pg 页内容区顶。
              // margin 只需补“页顶 - 当前渲染顶”的增量差；
              // 若按自然坐标算，块内第二个及以后的断点会把内容
              // 多推 cumShift，整段滑出页底下直角（多断块溢出根因）。
              const mt = Math.max(0, pageTopOf(pg) - lineTop)
              // round42（用户报告：图片悬在页间空白带越过分页线、且每 800ms
              // 跳动）：断点 widget 是零高 span，作为段落【首子元素】时其
              // margin-top 会按 CSS 折叠规则逃逸出段落、与前块的 margin
              // 折叠合并 —— 推下量被吞（图片段实测被吞 24~108px），图片悬在
              // 页间空白带；自愈定时器用同样手段修、同样被吞 → 无限空转重排。
              // 首行断（本块第一行就放不下当前页）在视觉上等价于“整块推到
              // 下一页”，根本不该用段内 widget —— 改发块级断：
              // Decoration.node 的 margin-top 挂在段落盒自身，不经过
              // “首子 margin 逃逸”路径，全额生效；且块级断会替换段落自然
              // 上边距，需按块级断惯例补 natGap（见上方块级断代码注释）。
              if (li === 0) {
                const prevNatBottom = k > 0 ? cumTop[k - 1] + blockHeights[k - 1] : 0
                const natGap = Math.max(0, cumTop[k] - prevNatBottom)
                if (mt > 0) {
                  breakMargin.set(froms[k], mt + natGap)
                  blockBreaks.add(froms[k])
                }
                breakDetails.set(froms[k], { mt: mt + natGap, landY: lineTop + mt, pg })
              } else {
                const pos = froms[k] + 1 + ln.offset
                if (mt > 0) {
                  breakMargin.set(pos, mt)
                  lineBreaks.add(pos)
                }
                breakDetails.set(pos, { mt, landY: lineTop + mt, pg })
              }
              // 页锚点：断点行自然顶 → pg 页内容区顶（块级/行级断点均为该行推下 mt）
              anchorAt(lineNat, pg)
              // 首行断（li===0）是块级位移，整块下移 mt；行内断（li>0）只推该行及以下，
              // 块顶不动 —— 诊断用的实际顶必须区分，否则会被多计一个 mt。
              if (li === 0 && firstBreakShift === 0) firstBreakShift = mt
              cumShift += mt
              renderedBottom = pageTopOf(pg) + ln.height
            } else {
              renderedBottom = lineBottom
            }
            prevLinePage = pg
          }
          // 本块内部注入的推下量已并入页锚点，后续块位移由锚点推导，无需再累加
          actualTop = blockTop + firstBreakShift
          blockPage[k] = prevLinePage
          contentMaxY = Math.max(contentMaxY, renderedBottom)
          }
        }
        actualTops[k] = actualTop
      }

      // 按需测量已结束，恢复常规布局（断点 margin 重新生效）
      dom.classList.remove('pg-measuring')

      // 防瞬态测量异常（Supervisor FIX 2026-10-08）：
      // 字体加载/NodeView 抖动等瞬态会把某轮 contentMaxY 抬高一大截（虚增页数 →
      // 渲染出整页空白的“幽灵纸”）。文档未变时若 contentMaxY 突变超过一页步长，
      // 沿用上一轮的稳定值；文档变化（docSig 变）时总是接受新值。
      // round87：守卫只应拦截"向上虚增"（幽灵纸的成因）；向下变化是内容被删除/
      // 收缩的合法结果，必须立即接受 —— 否则删掉大段内容后纸页层停留在旧页数，
      // 文末出现大片无内容幽灵纸。
      // round31（用户报告"文字落在两页之间的空白处"）：zoom/页边距/纸张变化
      // 是【合法的全局重排】—— contentMaxY 应随内容等比变化（110%→120% 约
      // +9% ≈ 1.65 页步长 > 1.5 阈值），被本守卫误杀 → 页数不增长 →
      // 文档尾部文字落在最后一张纸之外（r31_zfinal 实测 110% bad=2、
      // 120% bad=9，全部集中在末两页）。metrics 签名变化时必须接受新值：
      // 把 zoom/页几何并入 docSig，zoom 一变签名即变，守卫自动放行。
      const metricsSig = [per, pageStep, m.marginTop, m.marginBottom, m.pageHeightPx, m.zoom, collapse ? 1 : 0].join('/')
      // round87（用户报告"最后一页没有背景纸张和尺标"）：docSig 必须包含尾部
      // 无文字豁免数 tailTextless —— 文末连续回车产生的空段落全部落入豁免集，
      // 它们的数量变化不改变任何块的测量高度，旧签名（docSize+K+metrics）完全
      // 相同，contentMaxY 的合法增长（一整页以上）被下方守卫误判为"瞬态虚增"
      // 而回退旧值 → 纸页层停在旧页数，新内容落在最后一张纸之外（无纸无标尺）。
      const docSig = view.state.doc.content.size + ':' + K + ':' + tailTextless.size + ':' + metricsSig
      if (docSig === lastDocSig && lastContentMaxY > 0 &&
          contentMaxY - lastContentMaxY > pageStep * 1.5) {
        contentMaxY = lastContentMaxY
      } else {
        lastContentMaxY = contentMaxY
        lastDocSig = docSig
      }

      // round70（根治“脚注覆盖正文”）：按脚注引用的实际页码汇总各页脚注区高度。
      // 分页容量已用 fnReserve 扣除脚注区；若本轮得到的页码/高度与预留表不一致，
      // 更新预留表并再排一轮（有界 4 轮；签名回环即接受当前值并停止）。
      // 脚注页面归属与 React 层 footnotesByPage 完全一致：取引用所在顶级块的页码。
      {
        const refPage = new Map<number, number>()
        view.state.doc.descendants((node: any, pos: number) => {
          if (node.type.name === 'footnote') {
            const num = Number(node.attrs.num) || 0
            if (num > 0 && !refPage.has(num)) refPage.set(num, blockPage[blockIndexOf(pos)] ?? 0)
          }
          return true
        })
        const byPage = new Map<number, { num: number; text: string }[]>()
        view.state.doc.descendants((node: any) => {
          if (node.type.name === 'footnote_section') {
            node.forEach((child: any) => {
              if (child.type.name !== 'footnote_item') return
              const num = Number(child.attrs.num) || 1
              const pg = refPage.get(num)
              if (pg === undefined) return
              const arr = byPage.get(pg) || []
              arr.push({ num, text: child.textContent || '' })
              byPage.set(pg, arr)
            })
          }
          return true
        })
        // 离屏测量脚注区高度：与 .doc-fn-overlay 的样式保持一致（0.82em / 1.5 行高 /
        // 1px 分隔线 / 4px 上下内边距 / 每条 2px 外边距），右侧预留 64px 给复制/删除按钮。
        const measureFnArea = (items: { num: number; text: string }[]): number => {
          const contentW = m.pageContentWidth && m.pageContentWidth > 0 ? m.pageContentWidth : 600
          const host = view.dom as HTMLElement
          const cs = getComputedStyle(host)
          const baseFont = parseFloat(cs.fontSize) || 16
          const key = contentW + '|' + baseFont + '#' + items.map((i) => i.num + ':' + i.text).join('\n')
          const hit = fnMeasureCache.get(key)
          if (hit !== undefined) return hit
          const box = document.createElement('div')
          box.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;box-sizing:content-box'
          box.style.width = contentW + 'px'
          box.style.fontSize = baseFont * 0.82 + 'px'
          box.style.lineHeight = '1.5'
          box.style.fontFamily = cs.fontFamily
          box.style.borderTop = '1px solid transparent'
          box.style.padding = '4px 0'
          for (const it of items) {
            const row = document.createElement('div')
            row.style.cssText = 'display:flex;align-items:flex-start;gap:4px;margin:2px 0'
            const span = document.createElement('span')
            span.style.cssText = 'display:block;flex:1;word-break:break-word;min-width:0;padding-right:64px'
            span.textContent = it.num + '. ' + it.text
            row.appendChild(span)
            box.appendChild(row)
          }
          document.body.appendChild(box)
          const h = Math.ceil(box.getBoundingClientRect().height) + 4
          box.remove()
          if (fnMeasureCache.size > 512) fnMeasureCache.clear()
          fnMeasureCache.set(key, h)
          return h
        }
        const nextReserve = new Map<number, number>()
        for (const [pg, items] of byPage) nextReserve.set(pg, measureFnArea(items))
        // 同一布局键（文档+页面几何）内收敛：预留表逐页只增不减（单调合并）。
        // 旧实现直接替换预留表，脚注在相邻页摆动时会丢掉原页预留，最终正文压住脚注；
        // 合并后每页预留始终覆盖曾落过的脚注高度，最多多留一点页底空白。
        const fnLayoutKey = fnDocNow + '|' + metricsSig + '|' + K
        if (fnLayoutKeyPrev !== fnLayoutKey) {
          fnLayoutKeyPrev = fnLayoutKey
          fnRounds = 0
        }
        let fnGrown = false
        const fnMerged = new Map(fnReserve)
        for (const [pg, h] of nextReserve) {
          const cur = fnMerged.get(pg) || 0
          if (h > cur + 0.5) { fnMerged.set(pg, h); fnGrown = true }
        }
        if (fnGrown && fnRounds < 8) {
          fnReserve = fnMerged
          fnRounds++
          // 预留表变化：先按新表重排（不派发装饰/不重绘纸页/不跑校验轮），
          // 收敛后再一次性派发（旧实现每轮都完整派发+校验+React 重绘）
          schedule(view)
          return
        }
        if (!fnGrown) fnRounds = 0
      }

      // 总页数：由“真实内容最大坐标”映射，而非仅看块页码 ——
      // 保证即使块页码映射有边界误差，第二页纸也必然出现（修复“第二页纸不显示”）。
      // contentMaxY 与 pageTopOf 同为“内容盒坐标系”（页 n 内容区顶 = n*pageStep），
      // 因此直接除以步长，不再减 marginTop（旧公式双重扣除，临界处少算一页）。
      // round87：尾部无文字豁免块（tailTextless）不计入 contentMaxY（防 .doc
      // 导入的尾部空段落撑出幽灵纸），但它们是【可见的行高块】，自然流动在
      // 最后一个有内容块之后 —— 若把它们的高度补回去会跨过页界，纸张必须
      // 覆盖到那里，否则文末回车/空段落在最后一张纸之外（无纸无标尺）。
      // 只补“豁免块自身的自然高度”，不补断页推下量（豁免块本就不产生断点）。
      let tailExtra = 0
      for (const k of tailTextless) {
        const h = blockHeights[k]
        if (h > 0) tailExtra += h
      }
      const effectiveMaxY = contentMaxY + tailExtra
      const pageCountByContent = Math.max(
        1,
        Math.floor(effectiveMaxY / pageStep) + 1,
      )
      let maxPage = 0
      for (let k = 0; k < K; k++) {
        // round87：零高不可见块（隐藏 footnote_section 等）的块页码不参与总页数 ——
        // 它们的自然位置可能落在很后的页（实测 page 208），但没有任何可见内容，
        // 若计入会把 pageCount 撑大几十页，文末出现大量无内容幽灵纸。
        if (blockHeights[k] <= 0 && !splittable(nodes[k].type.name) && !rowSplittable(nodes[k].type.name)) continue
        if (blockPage[k] > maxPage) maxPage = blockPage[k]
      }
      const pageCount = Math.max(pageCountByContent, maxPage + 1)

      // 注入 decoration：块级断点用 node margin-top，行级断点用 widget margin-top
      const docSize = view.state.doc.content.size
      const decos: Decoration[] = []
      for (const p of blockBreaks) {
        const idx = froms.indexOf(p)
        if (idx < 0) continue
        // 关键修复（2026-10-08）：page_break 节点同样要应用 margin-top！
        // 旧代码在此 skip 掉 page_break，导致其判定出的推下量（如 mt=675）
        // 只进了 runningShift 模型、从不落到 DOM —— 自第一个显式分页符起，
        // 渲染整体比模型上浮 675px，且每个分页符再累计一次（三个分页符即 2090px）。
        // 表现：分页符之后的所有内容整体“浮”到纸张上方，大量文本落在两页之间的
        // 空隙里、压进页边距，且越往后越严重。
        // page_break 节点是普通流内块（h=37 的标记条），margin-top 语义与其它块一致：
        // 把标记条本身推到新页内容区顶，其后内容从新页顶部顺排。
        const from = froms[idx]
        const to = from + nodes[idx].nodeSize
        if (to > docSize) continue
        // 块节点的原生 inline style（table 的 border-collapse/对齐、page_break 的提示线等）
        // 必须保留：Decoration.node 的 attrs.style 是整体替换语义，先读后拼接。
        // 关键（round18 修复“分页处抖动”）：DOM 上读到的 style 已包含上一轮装饰写入的
        // margin-top —— 直接拼接会让 style 字符串逐轮增长（margin-top:675px; margin-top:675px;…），
        // 装饰签名永远不等 → 每帧 dispatch 重算 → 分页处内容反复跳动。
        // 必须先剥掉旧 margin-top 声明再拼新值（表格行/表格装饰已是整体替换，无此问题）。
        const oldStyle = (children[idx].getAttribute('style') || '')
          .replace(/(^|;)\s*margin-top\s*:\s*[^;]*/gi, '')
          .replace(/^\s*;\s*|\s*;\s*$/g, '')
        decos.push(
          Decoration.node(from, to, {
            style: (oldStyle ? oldStyle + ';' : '') + 'margin-top: ' + (breakMargin.get(p) || 0) + 'px',
            class: 'pg-brk',
          }),
        )
      }
      for (const rb of rowBreaks) {
        // 子块级断点：表格行位移（table-row 不接受 margin）。
        // ★ round22 根因修复（用户报告：滚动到跨页表格区后点击正文无光标）：
        //   旧实现 position:relative; top:Npx —— Chromium 合成器的 hit-test
        //   热区【不跟随 relative top 位移】（E2E 实锤：elementFromPoint 命中
        //   正常、DOM 布局自洽，但原生 mousedown 在视觉位置完全不派发，
        //   而手动 view.focus() 后键盘输入正常）。表格跨页断行的行被 top
        //   位移后，其视觉位置与事件热区错位，形成"点击死区"。
        //   改用 transform:translateY —— transform 位移参与合成器 hit-test，
        //   热区与视觉一致；且不改变布局盒（与 relative top 等价的视觉位移）。
        if (rb.pos < 1 || rb.pos + rb.size > docSize) continue
        if (rb.isTable) {
          decos.push(
            Decoration.node(rb.pos, rb.pos + rb.size, {
              style: 'transform: translateY(' + rb.mt + 'px)',
              class: 'pg-brk-row',
            }),
          )
        } else {
          decos.push(
            Decoration.node(rb.pos, rb.pos + rb.size, {
              style: 'margin-top: ' + rb.mt + 'px',
              class: 'pg-brk',
            }),
          )
        }
      }
      for (const cb of cellBreaks) {
        // 跨页表格逐格边框归一化：单元格装饰（去重复的 right/bottom 边框线）。
        // 位置合法性同上，异常时跳过避免整个分页失效。
        if (cb.pos < 1 || cb.pos + cb.size > docSize) continue
        decos.push(
          Decoration.node(cb.pos, cb.pos + cb.size, {
            style: cb.style,
            class: 'pg-brk-cell',
          }),
        )
      }
      for (const [tpos, pad] of tablePad) {
        // 表格行位移不改变布局高度：给 table 注入 margin-bottom 补足，
        // 使表格后的内容从正确的（推下后的）位置继续排布。
        // table 自带 inline style（border-collapse / 对齐 margin），
        // Decoration.node 的 style 会整体替换 —— 必须拼接原 style，不能覆盖。
        //
        // 关键修复（跨页表格“幽灵空行”，用户主诉“表格跨页显示完全是错乱的”）：
        // border-collapse:collapse 模式下，Chrome 的折叠边框解析发生在表格网格几何上，
        // 被 relative top 位移的行会在【原网格位置】被表格重画一遍折叠边框 ——
        // 页面上出现数条带完整边框的“幽灵空行”（页尾 2-3 条 + 下页顶 2 条），
        // 且下页顶部的幽灵行压进页边距，视觉完全错乱。
        // 修复：给带断行的表格挂 pg-brk-table 类，由 index.css 中的
        // .ProseMirror .pg-brk-table > table 切换内层 table 为
        // border-collapse:separate + border-spacing:0 —— 边框归各单元格自绘、
        // 跟随行一起位移，鬼影彻底消失。
        // 注意：table 节点在 DOM 上渲染为 DIV.tableWrapper 包裹 <table>，
        // Decoration 只能落在 wrapper 上，border-collapse 必须经 CSS 后代选择器
        // 作用到内层 table（wrapper 上设 border-collapse 无效，实测验证）。
        // wrapper（prosemirror-tables TableView 生成的 DIV.tableWrapper）无原生内联样式，
        // 直接整体替换即可；拼接 DOM 现有样式会把上一轮 margin-bottom 烘焙进新装饰，
        // 字符串逐轮增长导致每次事务都多一次冗余 dispatch。
        const idx = froms.indexOf(tpos)
        if (idx < 0) continue
        if (tpos < 1 || tpos + nodes[idx].nodeSize > docSize) continue
        decos.push(
          Decoration.node(tpos, tpos + nodes[idx].nodeSize, {
            style: 'margin-bottom: ' + pad + 'px',
            class: 'pg-brk-table',
          }),
        )
      }
      for (const p of lineBreaks) {
        // 行级断点位置必须落在文档内部且合法（否则 Decoration 会崩溃导致整个分页失效）
        if (p < 1 || p > docSize) continue
        // 且必须落在某个文本块内部：落在顶层块边界上的 widget 会被 ProseMirror
        // 提升为 view.dom 的直接子元素，既破坏顶层 DOM 结构又可能让断点不生效。
        // 兜底交由下一块的块级断处理（跳过本条即可）。
        try {
          if (!view.state.doc.resolve(p).parent.isTextblock) continue
        } catch { continue }
        const mt = breakMargin.get(p) || 0
        decos.push(
          Decoration.widget(
            p,
            () => {
              const s = document.createElement('span')
              s.className = 'pg-linebreak'
              s.style.marginTop = mt + 'px'
              // round31：把文档 pos 挂到 DOM —— 渲染校验轮据此把
              // 「实测渲染位置」回写为修正后的 mt（闭环反馈）。
              ;(s as any).__pgPos = p
              return s
            },
            { side: -1, marks: [], mt } as any,
          ),
        )
      }

      // round31 渲染校验轮：正向一次性计算依赖「pg-measuring 剔除旧 margin
      // 后的纯自然坐标」，但 zoom≠100% 时 getBoundingClientRect 的亚像素
      // 舍入沿 15 页文档累积出 ~100px 级偏差（r31 实测 cumTop 与 DOM 实况差
      // 98px）—— 断点行被判定「在页内」而漏断，文字骑在页间空白带上
      // （参考文献段 top 落在页底 gap 中间）。工业排版引擎的标准做法是
      // 闭环反馈：dispatch 后下一帧复测【实际渲染位置】，偏离目标页顶
      // 超过容差的断点直接按 DOM 实况修正 mt 再派发一次（最多 2 轮收敛）。
      const cur = paginationKey.getState(view.state) as DecorationSet | null
      // 签名必须包含 style（margin/top 值）：子块断点的 pos 集合可能稳定而 mt 微调
      // （前面块高度变化），只比 from/to 会漏发 dispatch → 模型与渲染脱节。
      // 关键修复（2026-10-08 监督者）：比较必须【顺序无关】！
      // 关键修复（2026-11-13）：prosemirror-state 1.4.x 的 Decoration 把 attrs/spec 存在
      // d.type.attrs / d.type.spec（d.attrs/d.spec 恒为 undefined）—— 旧签名永远读不到
      // style，导致【同位置不同样式】的装饰（页间空白收起/展开切换 pageStep 后 mt 全变）
      // 被判为等集合而永不重派发，DOM 停留旧位移。兼容新旧两种存储形状。
      const decoSig = (d: any) => {
        const t = d.type || d
        const attrs = (t && t.attrs) || {}
        const spec = (t && t.spec) || d.spec || {}
        return d.from + ':' + d.to + ':' + (attrs.style || '') +
          (spec.widget ? 'w' + (spec.mt !== undefined ? spec.mt : '') : '')
      }
      const normSig = (arr: any[]) => arr.map(decoSig).sort().join('|')
      const curSig = cur ? normSig(cur.find()) : ''
      const newSig = normSig(decos)
      // round45 震荡抑制：闭环校验（verifyPass）与 dispatch 相互触发时，
      // 分页结果会在两个布局间永久翻转 —— 每轮 dispatch 改 DOM → 重算 →
      // 翻回，主线程被打满，页面迟迟不就绪（启动看门狗 30s 强杀，用户
      // 表现为“应用打不开”；正文中表现为图片/断点在分页附近跳动）。
      // 签名回环检测：新签名在最近 6 轮中出现过 → 冻结本轮输出（不派发、
      // 不回报纸页），保持上一轮稳定布局。文档内容或页面度量（zoom/纸高/
      // 收起空白）真正变化时清空回环记录，自动解除冻结。
      const docSizeNow = view.state.doc.content.size
      const mNow = getMetrics()
      const oscMetricsNow = [mNow.zoom, mNow.pageHeightPx, mNow.gap, mNow.pageContentPerPage, (mNow as any).collapse ? 1 : 0].join(':')
      if (docSizeNow !== oscDocSize || oscMetricsNow !== oscMetricsSig) {
        oscDocSize = docSizeNow
        oscMetricsSig = oscMetricsNow
        oscRecentSigs = []
        oscLogged = false
      }
      if (newSig !== curSig && oscRecentSigs.includes(newSig)) {
        if (!oscLogged) {
          oscLogged = true
          try {
            ;(window as any).go?.main?.App?.LogError?.('PAGINATION_OSCILLATION_SUPPRESSED docSize=' + docSizeNow + ' metrics=' + oscMetricsNow)
          } catch { /* ignore */ }
        }
        return
      }
      oscRecentSigs.push(newSig)
      if (oscRecentSigs.length > 6) oscRecentSigs.shift()
      if (newSig !== curSig) {
        try {
          ;(window as any).__pgDispatchCount = ((window as any).__pgDispatchCount || 0) + 1
          view.dispatch(
            view.state.tr
              .setMeta(paginationKey, DecorationSet.create(view.state.doc, decos))
              .setMeta('addToHistory', false),
          )
          // round31：新装饰渲染后校验一次（闭环修正亚像素累积误差）。
          // 只跑单轮（round<1）：链式多轮曾在两次相同测试间产生 0/10 的
          // 不确定结果（字体 hinting 亚像素临界翻转），单轮修正兜住
          // 「块顶落在页间空白带」的漏断即可，收敛确定性优先。
          requestAnimationFrame(() => verifyPass(view, 0))
        } catch (e) {
          // 断点位置异常时降级：不应用 decoration，避免整页崩溃（至少正文可见）
          try {
            ;(window as any).go?.main?.App?.LogError?.('PAGINATION_DECO_FAIL ' + String(e))
          } catch { /* ignore */ }
        }
      }

      try { layoutSigAtRecompute = layoutSigOf(dom) } catch { /* ignore */ }
      // 渲染真值转储：仅在分页签名变化时输出一次（延迟 250ms 等 ProseMirror
      // 完成新 decoration 的渲染），供“模型 vs 渲染”精确对账。
      // 空闲时外部周期性事务会触发重算但签名不变 —— 此时绝不输出，防止日志膨胀。
      // round45：默认关闭，仅 pgDebug 开启时输出（每条 ~5KB，含完整 papers/blocks）。
      try {
        const nowMs = Date.now()
        if (pgDebug && newSig !== lastPgLogSig && nowMs - ((window as any).__lastRenderDumpTs || 0) > 1500) {
          ;(window as any).__lastRenderDumpTs = nowMs
          const dumpRender = () => {
          const z = m.zoom > 0 ? m.zoom : 1
          const dRect = dom.getBoundingClientRect()
          const papers = Array.from(document.querySelectorAll('.pg-paper')).map((n: any) => {
            const r = n.getBoundingClientRect()
            return { top: Math.round(r.top), h: Math.round(r.height), inFlowTop: Math.round((r.top - dRect.top) / z) }
          })
          const container = papers.length ? (document.querySelector('.pg-paper') as HTMLElement)?.parentElement : null
          const widgets = Array.from(dom.querySelectorAll('.pg-linebreak')).slice(0, 50).map((n: any) => {
            const r = n.getBoundingClientRect()
            const cs = getComputedStyle(n)
            return { mt: parseFloat(cs.marginTop) || 0, disp: cs.display, h: Math.round(r.height), inFlowTop: Math.round((r.top - dRect.top) / z) }
          })
          const blocksR = children.slice(0, 80).map((el, k) => {
            const r = el.getBoundingClientRect()
            return { i: k, t: nodes[k].type.name, inFlowTop: Math.round((r.top - dRect.top) / z), h: Math.round(el.offsetHeight) }
          })
          const go2 = (window as any).go?.main?.App
          if (go2?.LogError) go2.LogError('PAGINATION_RENDER ' + JSON.stringify({
            domTop: Math.round(dom.getBoundingClientRect().top), zoom: z,
            containerTop: container ? Math.round(container.getBoundingClientRect().top) : -1,
            bodyTop: (window as any).__bodyTop || null,
            papers, widgets, blocksR,
          }))
          }
          setTimeout(dumpRender, 250)
        }
      } catch { /* ignore */ }

      // 纸张矩形：常规模式高度恒为 pageHeightPx，绝对不会因为内容/跨页而变化；
      // 收起页间空白（collapse）时纸页连续拼接：页 0 保留顶部边距区（marginTop + per），
      // 其余页只画内容条（per），纸与纸首尾相接，页界由 React 层画 1px 分隔线。
      if (onPages) {
        const rects: PageRect[] = []
        for (let i = 0; i < pageCount; i++) {
          if (collapse) {
            // 坐标系：bodyTop = pm-host 顶（比内容坐标 0 高出 marginTop）；
            // 页 0 纸顶 = pm-host 顶（覆盖顶部边距白区），页 i>0 纸顶恰在第 i 页内容区顶。
            rects.push(i === 0
              ? { top: 0, height: m.marginTop + per }
              : { top: m.marginTop + i * per, height: per })
          } else {
            // 纸页顶（含上边距空白）相对编辑器 host 顶 = i*pageStep（content-box 体系下，
            // 第 i 页内容区顶为 i*pageStep，纸页顶比它高 marginTop，但纸页层用 bodyTop+top 定位，
            // bodyTop 已是编辑器 host 顶，故此处直接等于内容区顶偏移，无需再加/减 marginTop）。
            rects.push({ top: pageTopOf(i), height: pageHeightPx })
          }
        }
        // lastPageSig 同时包含 contentMaxY： maxY 微调而纸张数不变时也要回报 React，
        // 否则纸张过滤层停留旧值（可见纸张集合与内容脱节）。
        // round88（用户报告最后一页仍无背景纸张/尺标）：必须回报 effectiveMaxY
        // （含尾部豁免空段高度）。pageCount 已按 effectiveMaxY 多算出一页，
        // 但 React 纸页层按回调传入的 maxY 过滤尾部纸页 —— 若仍传 contentMaxY，
        // 新页（内容全为末尾空段落）会被过滤掉，表现为最后一页没有纸张和标尺。
        const sig = rects.map((r) => Math.round(r.top) + ':' + Math.round(r.height)).join('|') +
          '#y' + Math.round(effectiveMaxY)
        if (sig !== lastPageSig) {
          lastPageSig = sig
          onPages(rects, effectiveMaxY)
        }
        onCount(pageCount)
        ;(window as any).__pgDoneSig = (window as any).__pgMetricsSig
        healKick?.()
        // round90：分页装饰落定后刷新超宽公式适配（行内断点会改变公式所在行位置）
        try { (window as any).__mathRefit?.() } catch { /* ignore */ }
        // 诊断：把真实坐标 dump 到全局变量，供外部脚本只读读取（不触发 wails bridge）
        // round45：默认关闭 —— 该对象含全部块的明细（长文档每轮 ~20KB 字符串），
        // 且 PAGINATION_DEBUG 落盘 ~/.samoffice/boot.log 曾膨胀到 499MB、拖慢启动。
        if (pgDebug) try {
          ;(window as any).__pg = {
            pageCount,
            pageHeightPx: Math.round(pageHeightPx),
            gap,
            pageStep: Math.round(pageStep),
            per: Math.round(per),
            marginTop: m.marginTop,
            marginBottom: m.marginBottom,
            lineBreaks: lineBreaks.size,
            blockBreaks: blockBreaks.size,
            rowBreaks: rowBreaks.length,
            tailTextless: tailTextless.size,
            bodyState: 'see bodyTop elsewhere',
            firstBlockCumTop: Math.round(cumTop[0]),
            firstBlockLineCount: (lineTops[0] || []).length,
            firstBlockH: Math.round(children[0]?.offsetHeight || 0),
            contentMaxY: Math.round(contentMaxY),
            effectiveMaxY: Math.round(effectiveMaxY),
            firstBlockLineTops: (lineTops[0] || []).slice(0, 4).map((l) => ({ top: Math.round(l.top), h: Math.round(l.height) })),
            pageRects: rects.map((r) => ({ top: Math.round(r.top), h: Math.round(r.height) })),
            lastLineOfFirstBlock: (lineTops[0] || []).length
              ? (() => {
                  const a = lineTops[0] || []
                  const ln = a[a.length - 1]
                  return { top: Math.round(ln.top), h: Math.round(ln.height), bottom: Math.round(ln.top + ln.height) }
                })()
              : null,
            bodyTop: (window as any).__bodyTop ? (window as any).__bodyTop.bodyTop : null,
            // 逐块明细：类型/自然顶/自然底/所在页/实际顶/实际底（用于诊断第二页及之后的分页）
            blocks: children.map((el, k) => ({
              type: nodes[k].type.name,
              top: Math.round(cumTop[k]),
              h: Math.round(el.offsetHeight || 0),
              page: blockPage[k],
              actualTop: Math.round(actualTops[k]),
              actualBottom: Math.round(actualTops[k] + el.offsetHeight),
              pv: ((nodes[k].textContent || '').trim().slice(0, 10)),
            })),
            lineBreakPositions: [...lineBreaks].slice(0, 200),
            blockBreakPositions: [...blockBreaks].slice(0, 200),
            breakDetails: [...breakDetails.entries()].slice(0, 120).map(([p, v]) => ({ pos: p, mt: Math.round(v.mt), landY: Math.round(v.landY), pg: v.pg })),
            domProbe: (() => {
              try {
                const host = dom.parentElement
                const paper = document.querySelector('.pg-paper')
                const hostPad = host ? parseFloat(getComputedStyle(host).paddingTop) || 0 : -1
                return {
                  hostPadTop: hostPad,
                  domTop: Math.round(dom.getBoundingClientRect().top),
                  hostTop: host ? Math.round(host.getBoundingClientRect().top) : -1,
                  firstPaperTop: paper ? Math.round(paper.getBoundingClientRect().top) : -1,
                  firstBlockTop: Math.round(children[0].getBoundingClientRect().top),
                }
              } catch { return null }
            })(),
            blockPageArr: blockPage,
            pageBottomRects: Array.from({ length: pageCount }, (_, i) => ({
              top: Math.round(pageTopOf(i)),
              contentBottom: Math.round(pageBottomOf(i)),
            })),
          }
          // 仅在装饰签名变化（分页结果真正变化）时写诊断日志，
          // 避免外部周期性事务触发重算时以 ~2次/秒 持续膨胀 boot.log。
          // （SUPervisor PATCH 2026-10-07）
          try {
            if (newSig !== lastPgLogSig) {
              lastPgLogSig = newSig
              const go = (window as any).go?.main?.App
              if (go?.LogError) go.LogError('PAGINATION_DEBUG ' + JSON.stringify((window as any).__pg))
            }
          } catch { /* ignore */ }
        } catch {
          /* ignore */
        }
        if (onBlockPages) {
          const bpsig = blockPage.join(',')
          if (!lastBlockPagesSig || lastBlockPagesSig !== bpsig) {
            lastBlockPagesSig = bpsig
            onBlockPages(blockPage)
          }
        }
      } else {
        onCount(pageCount)
        ;(window as any).__pgDoneSig = (window as any).__pgMetricsSig
        healKick?.()
        try { (window as any).__mathRefit?.() } catch { /* ignore */ }
      }
    } catch {
      /* 测量失败不影响编辑 */
    }
  }

  const schedule = (view: EditorView) => {
    // round40：拖选手势进行中挂起重算（见 mouseDownActive 声明处注释）
    if (mouseDownActive) { pendingAfterGesture = true; return }
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => recompute(view))
  }
      const verifyPass = (view: EditorView, round: number) => {
    // round40：拖选手势进行中不校验不 dispatch（见 mouseDownActive 声明处注释）
    if (mouseDownActive) { pendingAfterGesture = true; return }
    try {
      const m2 = getMetrics()
      const z2 = m2.zoom > 0 ? m2.zoom : 1
      const per2 = m2.pageContentPerPage
      const step2 = m2.collapse ? per2 : (m2.pageHeightPx + m2.gap)
      // 内容区判定：y ∈ [n*step2, n*step2+per2) 为页 n 正文；
      // 落在 (n*step2+per2, (n+1)*step2) 的空白带（下边距+页间 gap）
      // = 错位块/行（用户报告"文字落在两页之间的空白处"）。
      const inBlank = (y: number) => {
        const r = y % step2
        return r > per2 + 0.5 && r < step2 - 0.5
      }
      const domTop = (view.dom as HTMLElement).getBoundingClientRect().top
      const fixes: { pos: number; mt: number; block?: boolean; add?: boolean }[] = []
      const rowFixes = new Map<number, number>()
      const tablePadFixes = new Map<number, number>()
      // 只纠偏“页首块”的漂移：真正落在页顶的断点偏差通常只有几~几十 px。
      const SNAP_MAX = 120
      // 顶级块 → 文档位置映射（用 nodeDOM 配对，避免 DOM 下标错位）
      const kidNodes: HTMLElement[] = []
      const kidPos: number[] = []
      const kidDocNodes: any[] = []
      view.state.doc.forEach((node, from) => {
        const el = view.nodeDOM(from) as HTMLElement | null
        if (el && el.nodeType === 1) { kidNodes.push(el); kidPos.push(from); kidDocNodes.push(node) }
      })
      const kidIndex = new Map<HTMLElement, number>()
      kidNodes.forEach((el, i) => kidIndex.set(el, i))
      // 按文档顺序累计修正量：前一个断点的修正会整体平移其后所有内容，
      // 后一个断点的偏差必须按“平移后”的位置算，否则会重复修正/过冲。
      const cumShiftAt = new Array<number>(kidNodes.length).fill(0)
      let cumShift = 0
      for (let i = 0; i < kidNodes.length; i++) {
        const el = kidNodes[i]
        const bt = (el.getBoundingClientRect().top - domTop) / z2
        if (el.classList.contains('pg-brk')) {
          const want = Math.round((bt + cumShift) / step2) * step2
          const diff = want - (bt + cumShift)
          if (Math.abs(diff) > 1.0 && Math.abs(diff) < SNAP_MAX) {
            const curMt = parseFloat(el.style.marginTop) || 0
            fixes.push({ pos: kidPos[i], mt: Math.max(0, curMt + diff), block: true })
            cumShift += diff
          }
        } else if (inBlank(bt + cumShift)) {
          // 漏断块（无 pg-brk 装饰，块顶落在页间空白带）：推到下一页内容区顶
          const want = Math.ceil((bt + cumShift) / step2) * step2
          const diff = want - (bt + cumShift)
          if (diff > 0.5 && diff < step2) {
            fixes.push({ pos: kidPos[i], mt: diff, block: true, add: true })
            cumShift += diff
          }
        }
        // 跨页表格行闭环纠偏：border-collapse 切换或亚像素累积导致页首行偏离页顶时，
        // 同步修正该页及后续行 translateY 与表格 margin-bottom。
        if (el.classList.contains('pg-brk-table')) {
          const trs = Array.from(el.querySelectorAll('tbody > tr')) as HTMLElement[]
          const trPositions: number[] = []
          kidDocNodes[i].forEach((rowNode: any, rowOff: number) => {
            trPositions.push(kidPos[i] + 1 + rowOff)
          })
          let rowDelta = 0
          let prevTy = 0
          for (let ri = 0; ri < trs.length && ri < trPositions.length; ri++) {
            const tr = trs[ri]
            const m = /translateY\(([-\d.]+)px\)/.exec(tr.style.transform || '')
            const curTy = m ? parseFloat(m[1]) : 0
            if (curTy > prevTy + 0.5) {
              const rt = (tr.getBoundingClientRect().top - domTop) / z2 + cumShift + rowDelta
              const want = Math.round(rt / step2) * step2
              const diff = want - rt
              if (Math.abs(diff) > 1.0 && Math.abs(diff) < SNAP_MAX) {
                rowDelta += diff
              }
            }
            prevTy = curTy
            if (rowDelta !== 0 && curTy > 0) {
              rowFixes.set(trPositions[ri], Math.max(0, curTy + rowDelta))
            }
          }
          if (rowDelta !== 0) {
            const curPad = parseFloat(el.style.marginBottom) || 0
            tablePadFixes.set(kidPos[i], Math.max(0, curPad + rowDelta))
            cumShift += rowDelta
          }
        }
        // 跨页列表条目闭环纠偏
        if (el.tagName === 'UL' || el.tagName === 'OL') {
          const lis = Array.from(el.querySelectorAll(':scope > li')) as HTMLElement[]
          const liPositions: number[] = []
          kidDocNodes[i].forEach((_liNode: any, liOff: number) => {
            liPositions.push(kidPos[i] + 1 + liOff)
          })
          for (let lii = 0; lii < lis.length && lii < liPositions.length; lii++) {
            const li = lis[lii]
            if (!li.classList.contains('pg-brk')) continue
            const lt = (li.getBoundingClientRect().top - domTop) / z2 + cumShift
            const want = Math.round(lt / step2) * step2
            const diff = want - lt
            if (Math.abs(diff) > 1.0 && Math.abs(diff) < SNAP_MAX) {
              const curMt = parseFloat(li.style.marginTop) || 0
              fixes.push({ pos: liPositions[lii], mt: Math.max(0, curMt + diff), block: true })
              cumShift += diff
            }
          }
        }
        cumShiftAt[i] = cumShift
      }
      // 行级断点 widget：按所在块累计修正后的位置对齐到页顶
      const widgets = Array.from(view.dom.querySelectorAll('.pg-linebreak')) as HTMLElement[]
      for (const w of widgets) {
        const wt = (w.getBoundingClientRect().top - domTop) / z2
        let topEl: HTMLElement | null = w.parentElement
        while (topEl && topEl.parentElement !== view.dom) topEl = topEl.parentElement
        const idx = topEl ? kidIndex.get(topEl) : undefined
        const cs = idx !== undefined ? cumShiftAt[idx] : 0
        const wantTop = Math.round((wt + cs) / step2) * step2
        const diff = wantTop - (wt + cs)
        if (Math.abs(diff) > 1.0 && Math.abs(diff) < SNAP_MAX) {
          const curMt = parseFloat(w.style.marginTop) || 0
          const pos = (w as any).__pgPos
          if (typeof pos === 'number') fixes.push({ pos, mt: Math.max(0, curMt + diff) })
        }
      }
      // 校验轮上限 2：原 4 轮意味着最坏 5 次全量 DOM 扫描 + 4 次 dispatch
      // 叠加在打开首屏上（longtask 实测）。正向计算误差靠第 1 轮修正即可收敛，
      // 第 2 轮只兜临界翻转；超过则停（剩余块靠 heal 下一节拍事实更正）。
      if ((fixes.length || rowFixes.size || tablePadFixes.size) && round < 2) {
        const cur2 = paginationKey.getState(view.state) as DecorationSet | null
        if (cur2) {
          const curDecos = cur2.find()
          const next = curDecos.map((d: any) => {
            const t = d.type || d
            const spec = (t && t.spec) || d.spec || {}
            const attrs: any = (t && t.attrs) || {}
            if (spec.widget) {
              // widget 装饰：找到匹配 pos 的修正值，替换 spec.mt 与 style
              const fix = fixes.find(f => f.pos === d.from && !f.block)
              if (fix) {
                const s = document.createElement('span')
                s.className = 'pg-linebreak'
                s.style.marginTop = fix.mt + 'px'
                ;(s as any).__pgPos = d.from
                return Decoration.widget(d.from, () => s, { side: -1, marks: [], mt: fix.mt } as any)
              }
            } else if (attrs.class === 'pg-brk-row' && rowFixes.has(d.from)) {
              return Decoration.node(d.from, d.to, {
                style: 'transform: translateY(' + rowFixes.get(d.from)! + 'px)',
                class: 'pg-brk-row',
              })
            } else if (attrs.class === 'pg-brk-table' && tablePadFixes.has(d.from)) {
              return Decoration.node(d.from, d.to, {
                style: 'margin-bottom: ' + tablePadFixes.get(d.from)! + 'px',
                class: 'pg-brk-table',
              })
            } else if (fixes.some(f => f.block && f.pos === d.from && !f.add)) {
              // 块级 node 装饰：直接替换为修正后的 margin。
              const fix = fixes.find(f => f.block && f.pos === d.from && !f.add)!
              const oldStyle = String(attrs.style || '')
              let style = oldStyle.replace(/(^|;)\s*margin-top\s*:\s*[^;]*/i, '$1 margin-top: ' + fix.mt + 'px')
              if (!/margin-top/i.test(style)) style = (style ? style.replace(/;?\s*$/, ';') : '') + ' margin-top: ' + fix.mt + 'px'
              return Decoration.node(d.from, d.to, {
                style,
                class: attrs.class || 'pg-brk',
              })
            }
            return d
          })
          // 无既有装饰可叠加的块级修正（漏断块）：新增 node 装饰
          for (const f of fixes) {
            if (!f.block || !f.add) continue
            if (next.some((d: any) => d.from === f.pos)) continue
            try {
              const node = view.state.doc.nodeAt(f.pos)
              if (node) next.push(Decoration.node(f.pos, f.pos + node.nodeSize, { style: 'margin-top: ' + f.mt + 'px', class: 'pg-brk' }))
            } catch { /* 块位置非法时跳过 */ }
          }
          view.dispatch(
            view.state.tr
              .setMeta(paginationKey, DecorationSet.create(view.state.doc, next))
              .setMeta('addToHistory', false),
          )
          ;(window as any).__pgDispatchCount = ((window as any).__pgDispatchCount || 0) + 1
          requestAnimationFrame(() => verifyPass(view, round + 1))
        }
      }
    } catch { /* 校验失败不影响既有分页 */ }
  }


  return new Plugin<DecorationSet>({
    key: paginationKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, old) {
        const meta = tr.getMeta(paginationKey)
        skipNextDocRecompute = !!tr.getMeta('skipPagination') && meta === undefined
        if (meta !== undefined) return meta as DecorationSet
        return old.map(tr.mapping, tr.doc)
      },
    },
    props: {
      decorations(state) {
        return paginationKey.getState(state)
      },
    },
    view(editorView) {
      // 与外部 __pgRecompute 共用 scheduled 去重：打开首屏只跑一轮分页
      const initHandle = requestAnimationFrame(() => schedule(editorView))
      // round31（用户报告"文字落在两页之间的空白处"）：
      // recompute 只在 PM 文档事务（view.update）时触发 —— zoom/页边距/
      // 纸张/护眼等变化走 React state（metricsRef 更新），不产生事务。
      // 旧代码下缩放后：纸页层随 React 重绘到新几何，而内容断页 margin
      // 还是旧 decoration → 内容与纸页错位，文字落进页间空白
      // （r31_zoomui 实测：zoom+1 次 bad=2、+2 次 bad=9）。
      // 修复：暴露全局重算钩子，metrics 变化的 effect 主动调用 ——
      // dispatch 一个仅携带 pagination meta 的空事务（文档未变，
      // recompute 内部按新 metrics 重算全部断点）。
      ;(window as any).__pgRecompute = () => schedule(editorView)
      // round90：公式 NodeView 缩放字号会改变段落行布局（PM 节点/宽度均未变，
      // 行首缓存会命中旧值）——提供清缓存重算钩子。
      ;(window as any).__pgInvalidateLayout = () => {
        lineTopsCache.clear()
        subTopsCache.clear()
        schedule(editorView)
      }
      // round31：空闲自愈 —— 每帧几何可能因字体 hinting/合成器时序在
      // 临界断点间漂移（4 次实测 1 次回程 zoom 残留旧 mt，bad=10）。
      // 定时扫一次「块顶落在页间空白带」的漏断块并按 DOM 实况修正 ——
      // 稳态最终一致；无漏断时零 dispatch（无副作用、不抖动）。
      // heal 退避状态：连续触发（needFix）时节拍翻倍（800→6400 上限），
      // 一次无漏断即复位到 800ms。大文档首屏 heal 若每 800ms 全量扫一遍
      // 1210 块并连带 schedule 整篇重算，是打开后十几秒主线程 saturating 的
      // 元凶之一；退避后稳态探测成本降到原来的 1/8，响应仍在秒级。
      let healDelay = 800
      let healStable = 0
      let healTimer = 0
      const heal = () => {
        healTimer = 0
        // round40：拖选进行中不做自愈检查（会 dispatch 装饰事务重置 DOM 选区）
        if (mouseDownActive) { healTimer = window.setTimeout(heal, healDelay); return }
        try {
          const m2 = getMetrics()
          const z2 = m2.zoom > 0 ? m2.zoom : 1
          const per2 = m2.pageContentPerPage
          const step2 = m2.collapse ? per2 : (m2.pageHeightPx + m2.gap)
          const dom2 = editorView.dom as HTMLElement
          // round90：先检查布局高度是否在分页测量后发生了变化（字体/字形度量
          // 晚到会让段落的行高/行数变化）。有变化则清掉行表缓存并整篇重排，
          // 否则旧断点会按旧高度落位导致正文/公式越出下直角。
          try {
            if (layoutSigAtRecompute && layoutSigOf(dom2) !== layoutSigAtRecompute) {
              lineTopsCache.clear()
              subTopsCache.clear()
              healStable = 0
              schedule(editorView)
              if (healStable < 3) healTimer = window.setTimeout(heal, healDelay)
              return
            }
          } catch { /* ignore */ }
          const domTop2 = dom2.getBoundingClientRect().top
          const kids = (Array.from(dom2.children) as HTMLElement[])
            .filter((el) => !el.classList.contains('ProseMirror-widget'))
          // 行表缓存自然高与当前 DOM 估算自然高不一致 → 行高度量已变且未重算，
          // 清缓存并整篇重排（仅含行级断点的段落需检查，数量少、成本低）。
          let staleLines = false
          for (const el of kids) {
            if (!el.querySelector || !el.querySelector('.pg-linebreak')) continue
            const cachedH = lineCacheHByEl.get(el)
            if (cachedH == null) continue
            let mtSum = 0
            const wl = el.querySelectorAll('.pg-linebreak')
            for (let wi = 0; wi < wl.length; wi++) {
              mtSum += parseFloat(getComputedStyle(wl[wi]).marginTop) || 0
            }
            if (Math.abs(el.offsetHeight - mtSum - cachedH) > 2) { staleLines = true; break }
          }
          if (staleLines) {
            lineTopsCache.clear()
            subTopsCache.clear()
            healStable = 0
            schedule(editorView)
            healTimer = window.setTimeout(heal, healDelay)
            return
          }
          let needFix = false
          for (const el of kids) {
            // round42：跳过带 .pg-brk（块级断）的块 —— 它们已被块级断
            // 正确放置到页顶，但段落块盒的行盒 leading（半行距，实测 ~6px）
            // 会自然探入页间空白带上缘。旧判定把这种正常形态当漏断 →
            // heal 每 800ms 触发重算+校验轮空转（布局反复扰动，用户看到
            // 图片/文字在分页附近"跳动"）。文字首行顶已精确落在页内容区顶。
            if (el.classList.contains('pg-brk')) continue
            const bt = (el.getBoundingClientRect().top - domTop2) / z2
            const r = bt % step2
            if (r > per2 + 0.5 && r < step2 - 0.5) { needFix = true; break }
          }
          if (needFix) {
            healStable = 0
            verifyPass(editorView, 0)
            healDelay = Math.min(6400, healDelay * 2)
          } else {
            healStable++
            healDelay = Math.min(6400, healDelay * 2)
          }
        } catch { /* ignore */ }
        // 连续 3 次无需修复即认定布局稳定，停止轮询（不再空转扫描全部块）；
        // 文档/度量变化时由 recompute 末尾的 healKick 重新唤醒。
        if (healStable < 3) healTimer = window.setTimeout(heal, healDelay)
      }
      healKick = () => {
        healStable = 0
        healDelay = 800
        if (healTimer) window.clearTimeout(healTimer)
        healTimer = window.setTimeout(heal, 120)
      }
      // round40：手势监听（mousedown 挂起 / mouseup 恢复 + 补一轮重算）
      const disarmGestureWatch = armGestureWatch(editorView)
      return {
        update: (v, prevState) => {
          // round40：纯 selection 事务（文档未变）不触发重算 ——
          // 拖选/光标移动每帧产生 selection 事务，旧实现每次都进
          // recompute（pg-measuring 布局扰动），多页文档下装饰 dispatch
          // 会把 DOM selection 重置（用户反馈"无法跨行跨段选择"根因）。
          // 分页只取决于文档与几何参数，与选区无关。
          if (v.state.doc === prevState.doc) return
          if (skipNextDocRecompute) { skipNextDocRecompute = false; return }
          schedule(v)
        },
        destroy: () => {
          cancelAnimationFrame(initHandle)
          window.clearTimeout(healTimer)
          healKick = null
          disarmGestureWatch()
          delete (window as any).__pgRecompute
          delete (window as any).__pgInvalidateLayout
        },
      }
    },
  })
}
