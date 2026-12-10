import { useEffect, useRef, useState } from 'react'
import type { ShareInfo } from '../components/ShareDialog'

type Options = {
  /** 公网共享模式是否开启（未开启时入口隐藏，但仍可直接调用） */
  enabled?: boolean
  /** 分享标识：一般用文件路径，未保存文档用窗口 id */
  shareId: string
  shareTitle: string
  /** 生成当前文档的分享 HTML 快照 */
  getHTML: () => string
  /** 把分享页回写的 HTML 应用回编辑器 */
  applyHTML: (html: string) => void
  onToast?: (msg: string) => void
  t: (key: any) => string
}

/**
 * 单个文档的公网分享：打开弹窗（获取只读/可编辑地址）、重新生成 token，
 * 弹窗打开期间每 3 秒双向同步（拉远程编辑 / 推送本地快照）。
 */
export function useDocShare({ shareId, shareTitle, getHTML, applyHTML, onToast, t }: Options) {
  const [shareOpen, setShareOpen] = useState(false)
  const [shareInfo, setShareInfo] = useState<ShareInfo | null>(null)

  // 重启后自动恢复分享状态并开始轮询
  useEffect(() => {
    const api = (window as any).go?.main?.App
    if (!api?.ShareStatus) return
    let cancelled = false
    const detect = async () => {
      try {
        const res = await api.ShareStatus(shareId)
        if (cancelled) return
        if (res && res.readURL) {
          setShareInfo(res as ShareInfo)
          versionRef.current = 0
          pushedRef.current = ''
        }
      } catch { /* 未分享 */ }
    }
    void detect()
    return () => { cancelled = true }
  }, [shareId])
  const [shareError, setShareError] = useState('')
  const [shareBusy, setShareBusy] = useState(false)
  const versionRef = useRef(0)
  const pushedRef = useRef('')
  const getHTMLRef = useRef(getHTML)
  getHTMLRef.current = getHTML
  const applyRef = useRef(applyHTML)
  applyRef.current = applyHTML
  const titleRef = useRef(shareTitle)
  titleRef.current = shareTitle

  const openShare = async () => {
    setShareOpen(true)
    setShareError('')
    const api = (window as any).go?.main?.App
    if (!api?.ShareDocument) {
      setShareError(t('doc.shareNeedDesktop'))
      return
    }
    setShareBusy(true)
    try {
      const html = getHTMLRef.current()
      const info = await api.ShareDocument(shareId, titleRef.current, html)
      setShareInfo(info as ShareInfo)
      versionRef.current = Number((info as ShareInfo)?.version) || 0
      pushedRef.current = html
    } catch (e: any) {
      setShareError(String(e?.message || e))
    } finally {
      setShareBusy(false)
    }
  }

  const regenerate = async () => {
    const api = (window as any).go?.main?.App
    if (!api?.ShareRegenerate) return
    setShareBusy(true)
    try {
      const info = await api.ShareRegenerate(shareId)
      setShareInfo(info as ShareInfo)
      versionRef.current = Number((info as ShareInfo)?.version) || 0
      onToast?.(t('doc.shareRegenDone'))
    } catch (e: any) {
      onToast?.(String(e?.message || e))
    } finally {
      setShareBusy(false)
    }
  }

  // 即使关闭分享弹窗，只要文档已分享，就继续轮询远端编辑（保证桌面及时反映手机端修改）
  useEffect(() => {
    if (!shareInfo) return
    const api = (window as any).go?.main?.App
    if (!api?.ShareUpdates) return
    let cancelled = false
    const tick = async () => {
      if (cancelled) return
      try {
        const up = await api.ShareUpdates(shareId, versionRef.current)
        if (!cancelled && up && up.version > versionRef.current && up.html) {
          versionRef.current = up.version
          applyRef.current(up.html)
          pushedRef.current = getHTMLRef.current()
          return
        }
        if (!api.ShareDocument) return
        const html = getHTMLRef.current()
        if (html && html !== pushedRef.current) {
          const info = await api.ShareDocument(shareId, titleRef.current, html)
          pushedRef.current = html
          if (info?.readURL) {
            setShareInfo(info as ShareInfo)
            versionRef.current = Math.max(versionRef.current, Number(info.version) || 0)
          }
        }
      } catch { /* 下一轮重试 */ }
    }
    const id = setInterval(tick, 3000)
    return () => { cancelled = true; clearInterval(id) }
      }, [shareInfo, shareId])

  return {
    shareOpen,
    shareInfo,
    shareError,
    shareBusy,
    openShare,
    closeShare: () => setShareOpen(false),
    regenerate,
  }
}
