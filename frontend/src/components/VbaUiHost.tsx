import { useEffect, useRef, useState } from 'react'
import {
  setVbaUiHandler, msgBoxButtons, VbaFormHandle, VbaMsgBoxRequest, VbaInputBoxRequest,
  VbaUiFormSnapshot, VbaUiControlSnapshot, VbaUiControlKind,
} from '../lib/vbaUi'

// VBA 宏界面宿主：渲染 MsgBox、InputBox 和 UserForm（按钮/文本框/下拉框/列表框/复选框/单选框/标签/框架）。
// 与 Office 一样的模态小窗口；消息框/输入框按队列依次弹出。

type MsgState = { req: VbaMsgBoxRequest; resolve: (code: number) => void }
type InputState = { req: VbaInputBoxRequest; resolve: (v: string | null) => void }

const KIND_ICON: Record<VbaUiControlKind, string> = {
  label: '', textbox: '', commandbutton: '', combobox: '', listbox: '',
  checkbox: '', optionbutton: '', togglebutton: '', frame: '', image: '🖼',
}

function FormControl({
  ctl, form, onChange, onAction,
}: {
  ctl: VbaUiControlSnapshot
  form: VbaFormHandle
  onChange: (v: any) => void
  onAction: (action: 'click' | 'change' | 'dblclick' | 'keydown', payload?: any) => void
}) {
  if (!ctl.visible) return null
  const boxStyle: React.CSSProperties = {
    position: 'absolute', left: ctl.left, top: ctl.top, width: ctl.width, height: ctl.height,
    fontSize: ctl.fontSize || 12, color: ctl.foreColor || '#1f2937', opacity: ctl.enabled ? 1 : 0.55,
  }
  const inputStyle: React.CSSProperties = {
    ...boxStyle,
    fontSize: ctl.fontSize || 12, padding: '2px 6px',
    border: '1px solid #9ca3af', background: ctl.locked ? '#f3f4f6' : '#fff', color: ctl.foreColor || '#111827',
    borderRadius: 2, outline: 'none', boxSizing: 'border-box',
  }
  const kind = ctl.kind
  if (kind === 'label') {
    return (
      <div style={{ ...boxStyle, whiteSpace: 'pre-wrap', overflow: 'hidden', lineHeight: 1.3 }}
        onDoubleClick={() => onAction('dblclick')}>{ctl.caption}</div>
    )
  }
  if (kind === 'textbox') {
    if (ctl.multiLine) {
      return (
        <textarea
          style={{ ...inputStyle, resize: 'none', fontFamily: 'inherit' }}
          value={ctl.text}
          readOnly={ctl.locked}
          onFocus={() => onAction('keydown')}
          onChange={(e) => onChange(e.target.value)}
          onBlur={() => onAction('change', ctl.text)}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onAction('keydown', 'Enter') } }}
        />
      )
    }
    return (
      <input
        type="text"
        style={inputStyle}
        value={ctl.text}
        readOnly={ctl.locked}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => onAction('change', ctl.text)}
        onDoubleClick={() => onAction('dblclick')}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); onAction('keydown', 'Enter') } }}
      />
    )
  }
  if (kind === 'commandbutton' || kind === 'togglebutton') {
    const isToggle = kind === 'togglebutton'
    const pressed = isToggle && !!ctl.value
    return (
      <button
        style={{
          ...boxStyle,
          border: '1px solid #6b7280', borderRadius: 3, cursor: 'pointer',
          background: pressed ? '#93c5fd' : '#f3f4f6', color: '#111827',
          boxShadow: pressed ? 'inset 0 1px 3px rgba(0,0,0,0.25)' : '0 1px 1px rgba(0,0,0,0.08)',
          fontWeight: ctl.isDefault ? 600 : 400,
        }}
        disabled={!ctl.enabled}
        onClick={() => onAction('click')}
      >{ctl.caption || ctl.name}</button>
    )
  }
  if (kind === 'combobox') {
    const idx = ctl.listIndex
    const opts = [...ctl.listItems]
    if (ctl.text && opts.indexOf(ctl.text) < 0) opts.unshift(ctl.text)
    return (
      <select
        style={{ ...inputStyle, padding: '0 4px' }}
        value={idx >= 0 && idx < ctl.listItems.length ? ctl.listItems[idx] : ctl.text}
        disabled={!ctl.enabled}
        onChange={(e) => onChange(e.target.value)}
      >
        {ctl.text === '' && idx < 0 && <option value=""></option>}
        {opts.map((item, i) => <option key={i} value={item}>{item}</option>)}
      </select>
    )
  }
  if (kind === 'listbox') {
    return (
      <div style={{ ...boxStyle, border: '1px solid #9ca3af', background: '#fff', overflow: 'auto', borderRadius: 2 }}>
        {ctl.listItems.map((item, i) => (
          <div
            key={i}
            onClick={() => onChange(i)}
            style={{
              padding: '1px 6px', fontSize: ctl.fontSize || 12, cursor: 'pointer',
              background: i === ctl.listIndex ? '#2563eb' : 'transparent',
              color: i === ctl.listIndex ? '#fff' : (ctl.foreColor || '#111827'),
              whiteSpace: 'pre-wrap',
            }}
          >{item}</div>
        ))}
      </div>
    )
  }
  if (kind === 'checkbox') {
    return (
      <label style={{ ...boxStyle, display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer', overflow: 'hidden' }}>
        <input
          type="checkbox"
          checked={!!ctl.value}
          disabled={!ctl.enabled}
          onChange={(e) => onChange(e.target.checked)}
          style={{ margin: 0 }}
        />
        <span style={{ whiteSpace: 'pre-wrap', lineHeight: 1.2 }}>{ctl.caption}</span>
      </label>
    )
  }
  if (kind === 'optionbutton') {
    return (
      <label style={{ ...boxStyle, display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer', overflow: 'hidden' }}>
        <input
          type="radio"
          name={`${form.id}-${ctl.name}`}
          checked={!!ctl.value}
          disabled={!ctl.enabled}
          onChange={() => onChange(true)}
          style={{ margin: 0 }}
        />
        <span style={{ whiteSpace: 'pre-wrap', lineHeight: 1.2 }}>{ctl.caption}</span>
      </label>
    )
  }
  if (kind === 'frame') {
    return (
      <fieldset style={{ ...boxStyle, border: '1px solid #cbd5e1', borderRadius: 3, margin: 0, padding: '2px 6px' }}>
        <legend style={{ fontSize: 11, padding: '0 4px' }}>{ctl.caption}</legend>
      </fieldset>
    )
  }
  if (kind === 'image') {
    return (
      <div style={{ ...boxStyle, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#e5e7eb', color: '#6b7280', border: '1px solid #d1d5db', fontSize: 22 }}>
        {KIND_ICON[kind]}
      </div>
    )
  }
  return null
}

function UserFormWindow({ form, snap }: { form: VbaFormHandle; snap: VbaUiFormSnapshot }) {
  const dragRef = useRef<{ dx: number; dy: number; left: number; top: number } | null>(null)
  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    dragRef.current = { dx: e.clientX, dy: e.clientY, left: snap.left, top: snap.top }
    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current
      if (!d) return
      form.setPosition(d.left + ev.clientX - d.dx, d.top + ev.clientY - d.dy)
    }
    const onUp = () => {
      dragRef.current = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  const controls = snap.controls.filter(c => c.visible)
  const defaultBtn = controls.find(c => c.kind === 'commandbutton' && c.isDefault)
  const cancelBtn = controls.find(c => c.kind === 'commandbutton' && c.isCancel)
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (cancelBtn) form.onControlAction(cancelBtn.name, 'click')
      else form.onFormClose()
    } else if (e.key === 'Enter') {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'BUTTON' || tag === 'TEXTAREA') return
      const t = e.target as HTMLTextAreaElement
      if (tag === 'INPUT' && (t as any).type === 'text') return
      if (defaultBtn) {
        e.preventDefault()
        e.stopPropagation()
        form.onControlAction(defaultBtn.name, 'click')
      }
    }
  }
  return (
    <div
      data-vba-form={snap.id}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => { e.stopPropagation(); form.onControlAction('__form__', 'click') }}
      style={{
        position: 'fixed', left: snap.left, top: snap.top, width: snap.width, height: snap.height + 28,
        zIndex: 2200, background: snap.backColor || '#f0f0f0', borderRadius: 5,
        boxShadow: '0 10px 35px rgba(0,0,0,0.35), 0 0 0 1px rgba(0,0,0,0.25)',
        display: 'flex', flexDirection: 'column', overflow: 'hidden', userSelect: 'none',
      }}
    >
      <div
        onMouseDown={onMouseDown}
        style={{
          height: 28, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '0 4px 0 10px', background: 'linear-gradient(#f8fafc,#e5e7eb)', borderBottom: '1px solid #d1d5db',
          cursor: 'move', fontSize: 12, fontWeight: 600, color: '#1f2937',
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{snap.caption || snap.name}</span>
        <button
          onClick={(e) => { e.stopPropagation(); form.onFormClose() }}
          title="关闭"
          style={{
            width: 22, height: 20, border: '1px solid #cbd5e1', borderRadius: 2, background: '#fff',
            fontSize: 11, lineHeight: '18px', cursor: 'pointer', color: '#374151',
          }}
        >✕</button>
      </div>
      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        {controls.filter(c => c.kind === 'frame').map(c => (
          <FormControl key={c.name} ctl={c} form={form} onChange={() => {}} onAction={() => {}} />
        ))}
        {controls.filter(c => c.kind !== 'frame').map(c => (
          <FormControl
            key={c.name}
            ctl={c}
            form={form}
            onChange={(v) => form.onControlAction(c.name, 'change', v)}
            onAction={(action, payload) => form.onControlAction(c.name, action, payload)}
          />
        ))}
      </div>
    </div>
  )
}

export function VbaUiHost() {
  const [msg, setMsg] = useState<MsgState | null>(null)
  const [input, setInput] = useState<InputState | null>(null)
  const [inputVal, setInputVal] = useState('')
  const [forms, setForms] = useState<VbaFormHandle[]>([])
  const [, setTick] = useState(0)
  const msgQueue = useRef<MsgState[]>([])
  const inputQueue = useRef<InputState[]>([])
  const msgRef = useRef<MsgState | null>(null); msgRef.current = msg
  const inputRef = useRef<InputState | null>(null); inputRef.current = input
  const unsubs = useRef<Map<string, () => void>>(new Map())
  const defaultBtnRef = useRef<HTMLButtonElement>(null)
  const inputElRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const pumpMsg = () => {
      const cur = msgRef.current
      if (!cur && msgQueue.current.length) {
        const next = msgQueue.current.shift()!
        setMsg(next)
      }
    }
    const pumpInput = () => {
      const cur = inputRef.current
      if (!cur && inputQueue.current.length) {
        const next = inputQueue.current.shift()!
        setInput(next)
        setInputVal(next.req.defaultValue || '')
      }
    }
    setVbaUiHandler({
      msgBox(req) {
        return new Promise<number>((resolve) => {
          msgQueue.current.push({ req, resolve })
          pumpMsg()
        })
      },
      inputBox(req) {
        return new Promise<string | null>((resolve) => {
          inputQueue.current.push({ req, resolve })
          pumpInput()
        })
      },
      openForm(form) {
        setForms(prev => (prev.some(f => f.id === form.id) ? prev : [...prev, form]))
        if (!unsubs.current.has(form.id)) {
          unsubs.current.set(form.id, form.subscribe(() => setTick(t => t + 1)))
        }
        setTick(t => t + 1)
      },
      closeForm(formId) {
        const unsub = unsubs.current.get(formId)
        if (unsub) { unsub(); unsubs.current.delete(formId) }
        setForms(prev => prev.filter(f => f.id !== formId))
      },
      notify() { setTick(t => t + 1) },
    })
    return () => {
      setVbaUiHandler(null)
      unsubs.current.forEach(u => u())
      unsubs.current.clear()
    }
  }, [])

  useEffect(() => {
    if (msg) setTimeout(() => defaultBtnRef.current?.focus(), 30)
  }, [msg])

  useEffect(() => {
    if (input) {
      setInputVal(input.req.defaultValue || '')
      setTimeout(() => { inputElRef.current?.focus(); inputElRef.current?.select() }, 30)
    }
  }, [input])

  const closeMsg = (code: number) => {
    const cur = msgRef.current
    if (!cur) return
    msgRef.current = null
    setMsg(null)
    cur.resolve(code)
    // 继续队列里的下一条
    if (msgQueue.current.length) {
      const next = msgQueue.current.shift()!
      setTimeout(() => setMsg(next), 0)
    }
  }

  const closeInput = (v: string | null) => {
    const cur = inputRef.current
    if (!cur) return
    inputRef.current = null
    setInput(null)
    cur.resolve(v)
    if (inputQueue.current.length) {
      const next = inputQueue.current.shift()!
      setTimeout(() => { setInput(next); setInputVal(next.req.defaultValue || '') }, 0)
    }
  }

  return (
    <>
      {msg && (() => {
        const { buttons, defaultIndex } = msgBoxButtons(msg.req.buttons, msg.req.defaultButton)
        const icon = msg.req.icon & 0x3f
        const iconChar = icon === 16 ? '❌' : icon === 32 ? '❓' : icon === 48 ? '⚠️' : icon === 64 ? 'ℹ️' : ''
        const iconColor = icon === 16 ? '#dc2626' : icon === 32 ? '#2563eb' : icon === 48 ? '#d97706' : '#2563eb'
        return (
          <div
            className="fixed inset-0 flex items-center justify-center"
            style={{ zIndex: 2100, background: 'rgba(0,0,0,0.25)' }}
            onMouseDown={(e) => { e.stopPropagation() }}
            onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') closeMsg(buttons.length > 1 ? 2 : 1) }}
          >
            <div
              role="dialog"
              style={{
                minWidth: 320, maxWidth: 520, background: '#f8fafc', borderRadius: 6,
                boxShadow: '0 12px 40px rgba(0,0,0,0.35), 0 0 0 1px rgba(0,0,0,0.2)',
                overflow: 'hidden', fontFamily: 'system-ui, -apple-system, "PingFang SC", sans-serif',
              }}
            >
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '7px 10px', background: 'linear-gradient(#f8fafc,#e5e7eb)', borderBottom: '1px solid #d1d5db',
                fontSize: 12, fontWeight: 600, color: '#1f2937',
              }}>
                <span>{msg.req.title || 'Microsoft Excel'}</span>
                <button
                  onClick={() => closeMsg(buttons.length > 1 ? 2 : 1)}
                  style={{ width: 22, height: 20, border: '1px solid #cbd5e1', borderRadius: 2, background: '#fff', fontSize: 11, cursor: 'pointer', color: '#374151' }}
                >✕</button>
              </div>
              <div style={{ display: 'flex', gap: 12, padding: '18px 18px 14px', alignItems: 'flex-start' }}>
                {iconChar && <div style={{ fontSize: 28, lineHeight: 1, color: iconColor }}>{iconChar}</div>}
                <div style={{ flex: 1, fontSize: 13, lineHeight: 1.55, color: '#111827', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '55vh', overflow: 'auto' }}>
                  {msg.req.text}
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: 8, padding: '0 16px 14px', flexWrap: 'wrap' }}>
                {buttons.map((b, i) => (
                  <button
                    key={b.code}
                    ref={i === defaultIndex ? defaultBtnRef : undefined}
                    onClick={() => closeMsg(b.code)}
                    style={{
                      minWidth: 82, padding: '5px 14px', fontSize: 12, borderRadius: 3, cursor: 'pointer',
                      border: '1px solid #9ca3af',
                      background: i === defaultIndex ? '#2563eb' : '#fff',
                      color: i === defaultIndex ? '#fff' : '#111827',
                      fontWeight: i === defaultIndex ? 600 : 400,
                      outline: i === defaultIndex ? '2px solid rgba(37,99,235,0.35)' : 'none',
                    }}
                  >{b.label}</button>
                ))}
              </div>
            </div>
          </div>
        )
      })()}

      {input && (
        <div
          className="fixed inset-0 flex items-center justify-center"
          style={{ zIndex: 2100, background: 'rgba(0,0,0,0.25)' }}
          onMouseDown={(e) => { e.stopPropagation() }}
        >
          <div
            role="dialog"
            style={{
              minWidth: 320, maxWidth: 480, background: '#f8fafc', borderRadius: 6,
              boxShadow: '0 12px 40px rgba(0,0,0,0.35), 0 0 0 1px rgba(0,0,0,0.2)', overflow: 'hidden',
            }}
          >
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '7px 10px', background: 'linear-gradient(#f8fafc,#e5e7eb)', borderBottom: '1px solid #d1d5db',
              fontSize: 12, fontWeight: 600, color: '#1f2937',
            }}>
              <span>{input.req.title || '输入'}</span>
              <button
                onClick={() => closeInput(null)}
                style={{ width: 22, height: 20, border: '1px solid #cbd5e1', borderRadius: 2, background: '#fff', fontSize: 11, cursor: 'pointer', color: '#374151' }}
              >✕</button>
            </div>
            <div style={{ padding: '16px 18px 8px', fontSize: 13, lineHeight: 1.5, color: '#111827', whiteSpace: 'pre-wrap' }}>
              {input.req.prompt}
            </div>
            <div style={{ padding: '4px 18px 14px' }}>
              <input
                ref={inputElRef}
                type="text"
                value={inputVal}
                onChange={(e) => setInputVal(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') { e.preventDefault(); closeInput(inputVal) }
                  else if (e.key === 'Escape') { e.preventDefault(); closeInput(null) }
                }}
                style={{
                  width: '100%', padding: '5px 8px', fontSize: 13, borderRadius: 3,
                  border: '1px solid #9ca3af', outline: 'none', background: '#fff', color: '#111827', boxSizing: 'border-box',
                }}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '0 16px 14px' }}>
              <button onClick={() => closeInput(null)}
                style={{ minWidth: 76, padding: '5px 12px', fontSize: 12, borderRadius: 3, border: '1px solid #9ca3af', background: '#fff', color: '#111827', cursor: 'pointer' }}>取消</button>
              <button onClick={() => closeInput(inputVal)}
                style={{ minWidth: 76, padding: '5px 12px', fontSize: 12, borderRadius: 3, border: '1px solid #2563eb', background: '#2563eb', color: '#fff', cursor: 'pointer', fontWeight: 600 }}>确定</button>
            </div>
          </div>
        </div>
      )}

      {forms.map((form) => (
        <UserFormWindow key={form.id} form={form} snap={form.snapshot()} />
      ))}
    </>
  )
}
