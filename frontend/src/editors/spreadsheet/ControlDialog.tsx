/**
 * ControlDialog.tsx —— 「设置控件格式」对话框（对齐 MS Excel 右键 → 设置控件格式）。
 * 按控件类型显示字段：标题/宏/链接单元格/数据源区域/选项列表/组名称/微调范围。
 */
import React, { useState } from 'react'
import { SheetControl, ControlJSON, controlTypeName } from './controls'

export interface ControlDialogProps {
  control: SheetControl
  macroNames: string[]
  onClose: () => void
  onApply: (patch: Partial<ControlJSON>) => void
}

const inputCls = 'w-full text-xs px-2 py-1 rounded border'
const inputStyle: React.CSSProperties = { borderColor: 'var(--color-border)', background: 'var(--color-bg)', color: 'var(--color-text)' }

export default function ControlDialog({ control, macroNames, onClose, onApply }: ControlDialogProps) {
  const c = control
  const [name, setName] = useState(c.name)
  const [caption, setCaption] = useState(c.caption || '')
  const [onAction, setOnAction] = useState(c.onAction || '')
  const [linkedCell, setLinkedCell] = useState(c.linkedCell || '')
  const [listFillRange, setListFillRange] = useState(c.listFillRange || '')
  const [listItems, setListItems] = useState((c.listItems || []).join('\n'))
  const [groupName, setGroupName] = useState(c.groupName || '')
  const [min, setMin] = useState(String(c.min ?? 0))
  const [max, setMax] = useState(String(c.max ?? 100))
  const [step, setStep] = useState(String(c.step ?? 1))
  const [w, setW] = useState(String(Math.round(c.w)))
  const [h, setH] = useState(String(Math.round(c.h)))

  const isList = c.type === 'combobox' || c.type === 'listbox'
  const isSpin = c.type === 'spinbutton'
  const hasCaption = c.type !== 'spinbutton' && c.type !== 'combobox' && c.type !== 'listbox'
  const isOption = c.type === 'optionbutton'

  const apply = () => {
    const patch: Partial<ControlJSON> = {
      name: name.trim() || c.name,
      w: Math.max(8, Number(w) || c.w),
      h: Math.max(8, Number(h) || c.h),
    }
    if (hasCaption) patch.caption = caption
    patch.onAction = onAction.trim()
    patch.linkedCell = linkedCell.trim()
    if (isList) {
      patch.listFillRange = listFillRange.trim()
      patch.listItems = listItems.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    }
    if (isOption) patch.groupName = groupName.trim()
    if (isSpin) {
      patch.min = Number(min) || 0
      const mx = Number(max)
      patch.max = Number.isFinite(mx) && max.trim() !== '' ? mx : 100
      patch.step = Math.max(1, Number(step) || 1)
    }
    onApply(patch)
    onClose()
  }

  const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
    <div className="flex items-center gap-2 mb-2">
      <label className="text-xs flex-shrink-0" style={{ width: 96, color: 'var(--color-text-secondary)' }}>{label}</label>
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  )

  return (
    <div className="fixed inset-0 flex items-center justify-center" style={{ zIndex: 110, background: 'rgba(0,0,0,0.35)' }} onMouseDown={onClose}>
      <div className="rounded-lg shadow-xl border p-4" data-testid="control-dialog"
        style={{ background: 'var(--color-surface)', borderColor: 'var(--color-border)', width: 430, maxWidth: '92vw' }}
        onMouseDown={e => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>设置控件格式 - {controlTypeName(c.type)}</span>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button>
        </div>
        <Row label="名称">
          <input className={inputCls} style={inputStyle} value={name} onChange={e => setName(e.target.value)} data-testid="ctl-name-input" />
        </Row>
        {hasCaption && (
          <Row label="标题文字">
            <input className={inputCls} style={inputStyle} value={caption} onChange={e => setCaption(e.target.value)} data-testid="ctl-caption-input" />
          </Row>
        )}
        <Row label="指定宏">
          <input className={inputCls} style={inputStyle} list="ctl-macro-list" placeholder="宏名（留空则调用 <控件名>_Click）"
            value={onAction} onChange={e => setOnAction(e.target.value)} data-testid="ctl-macro-input" />
          <datalist id="ctl-macro-list">
            {macroNames.map(n => <option key={n} value={n} />)}
          </datalist>
        </Row>
        <Row label="单元格链接">
          <input className={inputCls} style={inputStyle} placeholder="如 A1 或 Sheet2!B2" value={linkedCell}
            onChange={e => setLinkedCell(e.target.value)} data-testid="ctl-linked-input" />
        </Row>
        {isList && (
          <>
            <Row label="数据源区域">
              <input className={inputCls} style={inputStyle} placeholder="如 A1:A5 或 Sheet2!$A$1:$A$5" value={listFillRange}
                onChange={e => setListFillRange(e.target.value)} data-testid="ctl-range-input" />
            </Row>
            <Row label="选项（每行一个）">
              <textarea className={inputCls} style={{ ...inputStyle, minHeight: 64 }} value={listItems}
                onChange={e => setListItems(e.target.value)} data-testid="ctl-items-input" />
            </Row>
          </>
        )}
        {isOption && (
          <Row label="组名称">
            <input className={inputCls} style={inputStyle} placeholder="同组选项按钮互斥" value={groupName}
              onChange={e => setGroupName(e.target.value)} data-testid="ctl-group-input" />
          </Row>
        )}
        {isSpin && (
          <>
            <Row label="当前值范围">
              <div className="flex items-center gap-2">
                <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>最小</span>
                <input className={inputCls} style={inputStyle} value={min} onChange={e => setMin(e.target.value)} />
                <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>最大</span>
                <input className={inputCls} style={inputStyle} value={max} onChange={e => setMax(e.target.value)} />
                <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>步长</span>
                <input className={inputCls} style={inputStyle} value={step} onChange={e => setStep(e.target.value)} />
              </div>
            </Row>
          </>
        )}
        <Row label="大小（宽 × 高）">
          <div className="flex items-center gap-2">
            <input className={inputCls} style={inputStyle} value={w} onChange={e => setW(e.target.value)} />
            <span className="text-xs">×</span>
            <input className={inputCls} style={inputStyle} value={h} onChange={e => setH(e.target.value)} />
            <span className="text-xs" style={{ color: 'var(--color-text-muted)' }}>px</span>
          </div>
        </Row>
        <div className="flex justify-end gap-2 mt-3">
          <button className="btn btn-sm" style={{ background: 'var(--color-bg-alt)', color: 'var(--color-text)' }} onClick={onClose}>取消</button>
          <button className="btn btn-primary btn-sm" onClick={apply} data-testid="ctl-dialog-ok">确定</button>
        </div>
      </div>
    </div>
  )
}
