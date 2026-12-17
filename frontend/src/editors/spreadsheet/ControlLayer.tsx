/**
 * ControlLayer.tsx —— 工作表窗体控件渲染与交互层（对齐 MS Excel 窗体控件）。
 *
 * 外观：按钮/切换按钮为经典浅灰立体按钮；复选框为方框 + 勾；选项按钮为圆圈 + 点；
 * 组合框为白底 + 右侧下拉箭头；列表框为白底列表；微调项为上下箭头；标签为纯文本。
 * 交互：单击执行动作（按钮跑宏、复选框/选项按钮切换并写链接单元格、组合框弹出列表、
 * 微调项加减）；拖动移动；选中后 8 个尺寸柄缩放；右键菜单；Delete 由编辑器处理。
 * 坐标系：工作表坐标（不含行/列标头），由编辑器定位到 A1 原点。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PicGeometry, PicRect, PicHandle } from './pictures'
import { SheetControl, ControlView, controlRect, setControlRect, resizeControlRect, parseRefCell } from './controls'

export interface ControlActionReq {
  kind: 'button' | 'toggle' | 'option' | 'list' | 'spin'
  index?: number
  dir?: number
}

export interface ControlLayerProps {
  controls: SheetControl[]
  sel: string | null
  geom: PicGeometry
  zoom: number
  itemsOf: (c: SheetControl) => string[]
  stateOf: (c: SheetControl, all: SheetControl[]) => ControlView
  onSelect: (id: string | null) => void
  onActivate: () => void
  onBeginEdit: () => void
  onRect: (id: string, rect: PicRect) => void
  onAction: (c: SheetControl, req: ControlActionReq) => void
  onMenu: (x: number, y: number, id: string) => void
  onOpenFormat: (id: string) => void
}

const HANDLE_POS: Record<PicHandle, [number, number]> = {
  nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5],
}
const HANDLES: PicHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
const CURSOR: Record<PicHandle, string> = {
  nw: 'nwse-resize', n: 'ns-resize', ne: 'nesw-resize', e: 'ew-resize',
  se: 'nwse-resize', s: 'ns-resize', sw: 'nesw-resize', w: 'ew-resize',
}

const ControlLayer: React.FC<ControlLayerProps> = ({
  controls, sel, geom, zoom, itemsOf, stateOf, onSelect, onActivate, onBeginEdit, onRect, onAction, onMenu, onOpenFormat,
}) => {
  const layerRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef(controls); controlsRef.current = controls
  const geomRef = useRef(geom); geomRef.current = geom
  const zoomRef = useRef(zoom); zoomRef.current = zoom
  const stateOfRef = useRef(stateOf); stateOfRef.current = stateOf
  const selRef = useRef(sel); selRef.current = sel
  const [openCombo, setOpenCombo] = useState<string | null>(null)
  const [hoverId, setHoverId] = useState<string | null>(null)

  const drag = useRef<{
    id: string
    mode: 'move' | 'resize'
    handle?: PicHandle
    startX: number; startY: number
    startClientX: number; startClientY: number
    rect: PicRect
    moved: boolean
    pressed: boolean
  } | null>(null)
  const [pressedId, setPressedId] = useState<string | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)

  const toSheet = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const el = layerRef.current
    if (!el) return { x: 0, y: 0 }
    const rect = el.getBoundingClientRect()
    const scale = (zoomRef.current || 100) / 100
    const x = (clientX - rect.left) / scale
    const y = (clientY - rect.top) / scale
    return { x: isFinite(x) ? x : 0, y: isFinite(y) ? y : 0 }
  }, [])

  const onDragMoveRef = useRef<(e: PointerEvent) => void>(() => {})
  const onDragUpRef = useRef<(e: PointerEvent) => void>(() => {})
  const listenersRef = useRef<{ mv: (e: PointerEvent) => void; up: (e: PointerEvent) => void } | null>(null)
  const attachDrag = useCallback(() => {
    if (listenersRef.current) return
    const mv = (e: PointerEvent) => onDragMoveRef.current(e)
    const up = (e: PointerEvent) => onDragUpRef.current(e)
    listenersRef.current = { mv, up }
    document.addEventListener('pointermove', mv)
    document.addEventListener('pointerup', up)
  }, [])
  const detachDrag = useCallback(() => {
    const L = listenersRef.current
    if (!L) return
    document.removeEventListener('pointermove', L.mv)
    document.removeEventListener('pointerup', L.up)
    listenersRef.current = null
  }, [])
  useEffect(() => detachDrag, [detachDrag])

  const onDragMove = useCallback((ev: PointerEvent) => {
    const d = drag.current
    if (!d) return
    if (!d.moved) {
      if (Math.abs(ev.clientX - d.startClientX) + Math.abs(ev.clientY - d.startClientY) < 3) return
      d.moved = true
      setPressedId(null)
      if (d.mode === 'move') onBeginEdit()
    }
    const s = toSheet(ev.clientX, ev.clientY)
    const dx = s.x - d.startX, dy = s.y - d.startY
    if (d.mode === 'move') {
      onRect(d.id, { x: d.rect.x + dx, y: d.rect.y + dy, w: d.rect.w, h: d.rect.h })
    } else if (d.handle) {
      onRect(d.id, resizeControlRect(d.rect, d.handle, dx, dy))
    }
  }, [toSheet, onRect, onBeginEdit])
  onDragMoveRef.current = onDragMove

  const onDragUp = useCallback((ev: PointerEvent) => {
    const d = drag.current
    drag.current = null
    detachDrag()
    setPressedId(null)
    setDragId(null)
    if (!d) return
    if (d.moved) return
    if (d.mode === 'resize') return
    const c = controlsRef.current.find(x => x.id === d.id)
    if (!c) return
    if (c.type === 'button') onAction(c, { kind: 'button' })
    else if (c.type === 'togglebutton' || c.type === 'checkbox') onAction(c, { kind: 'toggle' })
    else if (c.type === 'optionbutton') onAction(c, { kind: 'option' })
    else if (c.type === 'combobox') setOpenCombo(prev => (prev === c.id ? null : c.id))
    else if (c.type === 'spinbutton') {
      const s = toSheet(ev.clientX, ev.clientY)
      const dir = s.y < d.rect.y + d.rect.h / 2 ? 1 : -1
      onAction(c, { kind: 'spin', dir })
    }
  }, [detachDrag, onAction, toSheet])
  onDragUpRef.current = onDragUp

  // 组合框弹出后：点击外部关闭
  useEffect(() => {
    if (!openCombo) return
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null
      if (t && t.closest && (t.closest('[data-combo-popup]') || t.closest(`[data-control-id="${openCombo}"]`))) return
      setOpenCombo(null)
    }
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenCombo(null) }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onEsc)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onEsc)
    }
  }, [openCombo])

  const beginDrag = (e: React.MouseEvent, c: SheetControl, mode: 'move' | 'resize', handle?: PicHandle) => {
    if (e.button === 2) {
      if (selRef.current !== c.id) onSelect(c.id)
      return
    }
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    onActivate()
    if (mode === 'move') {
      if (selRef.current !== c.id) onSelect(c.id)
      else onSelect(c.id)
    }
    setOpenCombo(null)
    const s = toSheet(e.clientX, e.clientY)
    drag.current = {
      id: c.id, mode, handle, startX: s.x, startY: s.y,
      startClientX: e.clientX, startClientY: e.clientY,
      rect: controlRect(c, geomRef.current), moved: false, pressed: mode === 'move',
    }
    if (mode === 'move') { setPressedId(c.id); setDragId(c.id) }
    attachDrag()
  }

  const onCtx = (e: React.MouseEvent, c: SheetControl) => {
    e.preventDefault()
    e.stopPropagation()
    if (selRef.current !== c.id) onSelect(c.id)
    onMenu(e.clientX, e.clientY, c.id)
  }

  return (
    <div ref={layerRef} data-testid="control-layer"
      style={{ position: 'absolute', left: 0, top: 0, width: 0, height: 0, overflow: 'visible' }}>
      {controls.map(c => {
        if (c.visible === false) return null
        const r = controlRect(c, geom)
        const st = stateOf(c, controls)
        const items = itemsOf(c)
        const pressed = pressedId === c.id || (c.type === 'togglebutton' && st.checked)
        const hover = hoverId === c.id
        const fontSize = c.fontSize || 12
        const color = c.color || '#1f2937'
        let inner: React.ReactNode = null
        if (c.type === 'button' || c.type === 'togglebutton') {
          inner = (
            <div style={{
              width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center',
              background: pressed ? '#d5d5d5' : hover ? 'linear-gradient(#f8f8f8, #e9e9e9)' : 'linear-gradient(#f5f5f5, #e1e1e1)',
              border: '1px solid #8a8a8a', borderRadius: 2, boxSizing: 'border-box',
              boxShadow: pressed ? 'inset 1px 1px 2px rgba(0,0,0,.28)' : 'inset 0 1px 0 rgba(255,255,255,.85)',
              fontSize, fontWeight: c.bold ? 600 : 400, color, padding: '0 6px',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>{c.caption || ''}</div>
          )
        } else if (c.type === 'checkbox') {
          inner = (
            <div style={{
              width: '100%', height: '100%', display: 'flex', alignItems: 'center', gap: 6,
              fontSize, fontWeight: c.bold ? 600 : 400, color, whiteSpace: 'nowrap', overflow: 'hidden',
            }}>
              <span style={{
                width: 13, height: 13, flex: '0 0 13px', border: '1px solid #333', background: '#fff',
                boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              }}>
                {st.checked && (
                  <svg width="11" height="11" viewBox="0 0 11 11" style={{ display: 'block' }}>
                    <path d="M1.5 5.6 L4.2 8.3 L9.5 2.2" fill="none" stroke="#000" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.caption || ''}</span>
            </div>
          )
        } else if (c.type === 'optionbutton') {
          inner = (
            <div style={{
              width: '100%', height: '100%', display: 'flex', alignItems: 'center', gap: 6,
              fontSize, fontWeight: c.bold ? 600 : 400, color, whiteSpace: 'nowrap', overflow: 'hidden',
            }}>
              <span style={{
                width: 13, height: 13, flex: '0 0 13px', borderRadius: '50%', border: '1px solid #333',
                background: '#fff', boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              }}>
                {st.selected && <span style={{ width: 5, height: 5, borderRadius: '50%', background: '#000' }} />}
              </span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.caption || ''}</span>
            </div>
          )
        } else if (c.type === 'combobox') {
          inner = (
            <div style={{
              width: '100%', height: '100%', display: 'flex', alignItems: 'stretch',
              background: '#fff', border: '1px solid #7a7a7a', boxSizing: 'border-box',
              fontSize, fontWeight: c.bold ? 600 : 400, color,
            }}>
              <div style={{ flex: 1, minWidth: 0, padding: '0 4px', display: 'flex', alignItems: 'center', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                {st.text || ''}
              </div>
              <div style={{
                width: 16, flex: '0 0 16px', display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: 'linear-gradient(#f5f5f5,#dcdcdc)', borderLeft: '1px solid #9a9a9a', fontSize: 9,
              }}>▾</div>
            </div>
          )
        } else if (c.type === 'listbox') {
          inner = (
            <div style={{
              width: '100%', height: '100%', background: '#fff', border: '1px solid #7a7a7a',
              boxSizing: 'border-box', overflowY: 'auto', fontSize, fontWeight: c.bold ? 600 : 400, color,
            }}>
              {items.map((it, i) => (
                <div key={i} data-ctl-item={i}
                  onMouseDown={e => { e.preventDefault(); e.stopPropagation(); onAction(c, { kind: 'list', index: i }) }}
                  style={{
                    padding: '1px 5px', lineHeight: '16px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                    background: i === st.listIndex ? '#0078d7' : 'transparent',
                    color: i === st.listIndex ? '#fff' : '#000',
                  }}>{it}</div>
              ))}
            </div>
          )
        } else if (c.type === 'spinbutton') {
          inner = (
            <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', border: '1px solid #8a8a8a', boxSizing: 'border-box', background: '#fff' }}>
              <div style={{ flex: 1, background: 'linear-gradient(#ffffff,#e7e7e7)', borderBottom: '1px solid #b0b0b0', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 7, lineHeight: 1 }}>▲</div>
              <div style={{ flex: 1, background: 'linear-gradient(#f5f5f5,#dcdcdc)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 7, lineHeight: 1 }}>▼</div>
            </div>
          )
        } else {
          inner = (
            <div style={{
              width: '100%', height: '100%', display: 'flex', alignItems: 'center',
              fontSize, fontWeight: c.bold ? 600 : 400, color,
              whiteSpace: 'nowrap', overflow: 'hidden', padding: '0 2px',
            }}>{c.caption || ''}</div>
          )
        }
        return (
          <div key={c.id} data-control-id={c.id} data-control-name={c.name} data-control-type={c.type}
            onMouseDown={e => beginDrag(e, c, 'move')}
            onContextMenu={e => onCtx(e, c)}
            onDoubleClick={e => { if (c.type === 'label') { e.stopPropagation(); onOpenFormat(c.id) } }}
            onMouseEnter={() => setHoverId(c.id)}
            onMouseLeave={() => setHoverId(prev => (prev === c.id ? null : prev))}
            style={{
              position: 'absolute', left: r.x, top: r.y, width: r.w, height: r.h,
              pointerEvents: 'auto', userSelect: 'none', zIndex: dragId === c.id ? 5 : 1,
              cursor: c.type === 'button' || c.type === 'checkbox' || c.type === 'optionbutton' || c.type === 'togglebutton' || c.type === 'combobox' || c.type === 'spinbutton' || c.type === 'listbox' ? 'default' : 'move',
              boxSizing: 'border-box',
            }}>
            {inner}
            {c.type === 'combobox' && openCombo === c.id && (
              <div data-combo-popup data-testid="control-combo-popup"
                onPointerDown={e => e.stopPropagation()}
                onMouseDown={e => e.stopPropagation()}
                style={{
                  position: 'absolute', top: '100%', left: 0, minWidth: '100%', maxHeight: 180, overflowY: 'auto',
                  background: '#fff', border: '1px solid #7a7a7a', boxShadow: '0 4px 12px rgba(0,0,0,.25)', zIndex: 90,
                }}>
                {items.map((it, i) => (
                  <div key={i}
                    onMouseDown={e => { e.preventDefault(); e.stopPropagation(); setOpenCombo(null); onAction(c, { kind: 'list', index: i }) }}
                    style={{
                      padding: '3px 6px', fontSize: 12, whiteSpace: 'nowrap', cursor: 'default',
                      background: i === st.listIndex ? '#0078d7' : 'transparent',
                      color: i === st.listIndex ? '#fff' : '#000',
                    }}>{it}</div>
                ))}
                {!items.length && <div style={{ padding: '4px 6px', fontSize: 11, color: '#888' }}>（无选项）</div>}
              </div>
            )}
          </div>
        )
      })}

      {/* 选中框与 8 个尺寸柄 */}
      {controls.map(c => {
        if (sel !== c.id || c.visible === false) return null
        const r = controlRect(c, geom)
        return (
          <div key={`f_${c.id}`} data-testid={`control-frame-${c.id}`}
            style={{ position: 'absolute', left: r.x, top: r.y, width: r.w, height: r.h, pointerEvents: 'none', zIndex: 4 }}>
            <div style={{ position: 'absolute', inset: 0, border: '1px solid #2563eb' }} />
            {HANDLES.map(h => {
              const [hx, hy] = HANDLE_POS[h]
              return (
                <div key={h} data-ctl-handle={h}
                  onMouseDown={e => beginDrag(e, c, 'resize', h)}
                  style={{
                    position: 'absolute', left: `calc(${hx * 100}% - 4px)`, top: `calc(${hy * 100}% - 4px)`,
                    width: 8, height: 8, background: '#fff', border: '1px solid #2563eb',
                    pointerEvents: 'auto', cursor: CURSOR[h], boxShadow: '0 0 1px rgba(0,0,0,.35)', boxSizing: 'border-box',
                  }} />
              )
            })}
            <div style={{
              position: 'absolute', left: 0, top: -18, background: '#2563eb', color: '#fff',
              fontSize: 10, padding: '0 4px', borderRadius: 2, whiteSpace: 'nowrap',
            }}>{c.name}</div>
          </div>
        )
      })}
    </div>
  )
}

export default ControlLayer
