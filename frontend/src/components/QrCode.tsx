import { useMemo } from 'react'
import { qrMatrix } from '../lib/qrcode'

type Props = {
  /** 要编码的文本（分享地址） */
  value: string
  /** 渲染像素尺寸（正方形） */
  size?: number
  className?: string
  title?: string
}

/**
 * 纯 SVG 二维码：零依赖、随主题不变形。
 * 静区固定 4 模块，前景/背景固定深色/白色 —— 保证任何主题下都能被手机扫到。
 */
export default function QrCode({ value, size = 168, className, title }: Props) {
  const modules = useMemo(() => {
    if (!value) return null
    try {
      return qrMatrix(value)
    } catch {
      return null
    }
  }, [value])

  if (!modules) {
    return (
      <div
        className={className}
        style={{ width: size, height: size, background: 'var(--color-bg-alt)', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--color-text-muted)' }}
      >无法生成二维码</div>
    )
  }

  const quiet = 4
  const dim = modules.length + quiet * 2
  const rects: JSX.Element[] = []
  for (let r = 0; r < modules.length; r++) {
    for (let c = 0; c < modules.length; c++) {
      if (!modules[r][c]) continue
      rects.push(<rect key={`${r}-${c}`} x={c + quiet} y={r + quiet} width={1} height={1} />)
    }
  }

  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox={`0 0 ${dim} ${dim}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={title || value}
      style={{ background: '#fff', borderRadius: 8, display: 'block' }}
    >
      <rect x={0} y={0} width={dim} height={dim} fill="#fff" />
      <g fill="#0f172a">{rects}</g>
    </svg>
  )
}
