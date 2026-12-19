/**
 * usePopupAutoFlip — 自动检测 .ribbon-popup / .files-dropdown 越界并翻转对齐
 *
 * 问题：所有 ribbon popup 都用 `left: 0` 左对齐，靠右的按钮弹出菜单会越出视口右边界。
 * 方案：用 MutationObserver 监听 popup 可见性变化，弹出时检查 boundingRect，
 *       若右越界则改为 right:0 左展开；若下越界则改为 bottom:100% 上展开。
 *
 * 用法：在 App 顶层调用一次 usePopupAutoFlip() 即可全局生效。
 */
import { useEffect } from 'react'

export function usePopupAutoFlip() {
  useEffect(() => {
    if (typeof window === 'undefined') return

    const POPUP_SELECTOR = '.ribbon-popup, .files-dropdown'
    const VW = () => window.innerWidth
    const VH = () => window.innerHeight
    const MARGIN = 8 // 距离视口边缘的安全间距

    function adjustOne(el: HTMLElement) {
      const cs = getComputedStyle(el)
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) return

      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) return

      // 检查右越界
      if (r.right > VW() - MARGIN) {
        // 改为右对齐（向左展开）
        el.style.left = 'auto'
        el.style.right = '0'
      }
      // 检查左越界（极少见，但兜底）
      else if (r.left < MARGIN) {
        el.style.left = '0'
        el.style.right = 'auto'
      }

      // 检查下越界 → 翻转到上方
      // 仅当 popup 是 top:100% (向下方展开) 时才翻转
      if (r.bottom > VH() - MARGIN && cs.top !== 'auto' && cs.bottom === 'auto') {
        // 计算popup高度，确保翻转到上方后不会越界顶部
        const flipTop = r.top - r.height
        if (flipTop > MARGIN) {
          el.style.top = 'auto'
          el.style.bottom = '100%'
        }
      }
    }

    function adjustAll() {
      document.querySelectorAll<HTMLElement>(POPUP_SELECTOR).forEach(adjustOne)
    }

    // round86 性能修复：只关心与 popup 相关的 DOM 变化，并合并同一帧内多次触发。
    // 旧版 MutationObserver 监听 body 全部 childList/style/class 变化 —— 打开大文档时
    // 编辑器渲染上万个节点，每一批 mutation 都触发全文档 querySelectorAll（实测单次打开
    // docx 累计 1.2s+、pptx 0.3s+），且每个 rAF 里可能重复扫描。
    // 现在只在「popup 自身或其内部节点样式/类名变化」「新挂载的 popup 节点」时才调度一次扫描。
    let rafId = 0
    const scheduleAdjust = () => {
      if (rafId) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        adjustAll()
      })
    }
    // round86：只在「popup 自身/其内部节点/新挂载的 popup 节点」发生变化时才重测。
    // 注意绝不调用 querySelector 扫描子树：大文档渲染会连续插入/修改上万个节点，
    // 逐条扫描子树会退化成 O(N²)（实测曾把打开 docx 拖到 50s+）。
    // 项目内 popup 均为条件挂载 <div className="... ribbon-popup/files-dropdown">，
    // 因此新增节点本身 matches 即可命中；样式/类名变化用 closest 向上检查 popup 容器。
    const isPopupOrInside = (node: Node | null): boolean => {
      if (!node || node.nodeType !== 1) return false
      const el = node as Element
      if (typeof el.matches === 'function' && el.matches(POPUP_SELECTOR)) return true
      return typeof el.closest === 'function' && !!el.closest(POPUP_SELECTOR)
    }
    const isPopupNode = (node: Node | null): boolean => {
      if (!node || node.nodeType !== 1) return false
      const el = node as Element
      return typeof el.matches === 'function' && el.matches(POPUP_SELECTOR)
    }

    // 1. MutationObserver: 监听 DOM 变化（popup 被创建/显示时触发）
    const mo = new MutationObserver(records => {
      for (const m of records) {
        if (m.type === 'attributes') {
          // style/class 变化：目标是 popup 或在 popup 内部才需要重测
          if (isPopupOrInside(m.target)) { scheduleAdjust(); return }
        } else if (m.type === 'childList') {
          // 子节点增删：目标本身在 popup 内（下拉内容延迟挂载）或新增节点就是 popup
          if (isPopupOrInside(m.target)) { scheduleAdjust(); return }
          for (let i = 0; i < m.addedNodes.length; i++) {
            if (isPopupNode(m.addedNodes[i])) { scheduleAdjust(); return }
          }
        }
      }
    })
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class'],
    })

    // 2. 窗口尺寸变化/滚动时重新调整（同样 rAF 合并）
    const onResize = () => scheduleAdjust()
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onResize, true)

    // 3. 初始扫描一次
    scheduleAdjust()

    return () => {
      mo.disconnect()
      if (rafId) cancelAnimationFrame(rafId)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onResize, true)
    }
  }, [])
}
