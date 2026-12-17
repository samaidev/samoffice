// VBA 宏的界面层：消息框、输入框、UserForm 窗口与控件。
// 解释器只调用这里的 Promise 接口；实际渲染由 <VbaUiHost /> 完成。
// 无宿主时（Node 测试 / 无界面环境）给出安全默认值，不阻塞宏执行。

export type VbaUiControlKind =
  | 'label' | 'textbox' | 'commandbutton' | 'combobox' | 'listbox'
  | 'checkbox' | 'optionbutton' | 'togglebutton' | 'frame' | 'image'

export interface VbaUiControlSnapshot {
  name: string
  kind: VbaUiControlKind
  caption: string
  text: string
  value: any
  left: number
  top: number
  width: number
  height: number
  visible: boolean
  enabled: boolean
  listItems: string[]
  listIndex: number
  tabIndex: number
  isDefault: boolean
  isCancel: boolean
  fontSize: number
  foreColor: string
  backColor: string
  multiLine: boolean
  locked: boolean
}

export interface VbaUiFormSnapshot {
  id: string
  name: string
  caption: string
  width: number
  height: number
  backColor: string
  modal: boolean
  left: number
  top: number
  controls: VbaUiControlSnapshot[]
}

export interface VbaFormHandle {
  id: string
  snapshot(): VbaUiFormSnapshot
  subscribe(fn: () => void): () => void
  setPosition(left: number, top: number): void
  /** 用户操作控件：解释器负责更新控件值并触发 VBA 事件过程 */
  onControlAction(name: string, action: 'click' | 'change' | 'dblclick' | 'keydown', payload?: any): void
  /** 用户点窗口关闭按钮 */
  onFormClose(): void
}

export interface VbaMsgBoxRequest {
  text: string
  title: string
  buttons: number
  icon: number
  defaultButton: number
}

export interface VbaInputBoxRequest {
  prompt: string
  title: string
  defaultValue: string
}

export interface VbaUiHandler {
  msgBox(req: VbaMsgBoxRequest): Promise<number>
  inputBox(req: VbaInputBoxRequest): Promise<string | null>
  openForm(form: VbaFormHandle, modal: boolean): void
  closeForm(formId: string): void
  notify?(formId: string): void
}

let handler: VbaUiHandler | null = null

export function setVbaUiHandler(h: VbaUiHandler | null) {
  handler = h
}

export function hasVbaUiHandler(): boolean {
  return handler !== null
}

// 按钮常量（与 VBA 一致）
export const VB_OK = 1
export const VB_CANCEL = 2
export const VB_ABORT = 3
export const VB_RETRY = 4
export const VB_IGNORE = 5
export const VB_YES = 6
export const VB_NO = 7

export function msgBoxButtons(buttons: number, defaultButton: number) {
  if (defaultButton === 0) defaultButton = buttons & 0x0f
  if (defaultButton === 256) defaultButton = 1
  else if (defaultButton === 512) defaultButton = 2
  else if (defaultButton === 768) defaultButton = 3
  else defaultButton = 1
  const defIdx = defaultButton - 1
  const group = buttons & 0x0f
  const specs: { code: number; label: string }[][] = [
    [{ code: VB_OK, label: '确定' }],
    [{ code: VB_OK, label: '确定' }, { code: VB_CANCEL, label: '取消' }],
    [{ code: VB_ABORT, label: '中止' }, { code: VB_RETRY, label: '重试' }, { code: VB_IGNORE, label: '忽略' }],
    [{ code: VB_YES, label: '是' }, { code: VB_NO, label: '否' }, { code: VB_CANCEL, label: '取消' }],
    [{ code: VB_YES, label: '是' }, { code: VB_NO, label: '否' }],
    [{ code: VB_RETRY, label: '重试' }, { code: VB_CANCEL, label: '取消' }],
  ]
  const list = specs[group] || specs[0]
  return { buttons: list, defaultIndex: Math.min(Math.max(0, defIdx), list.length - 1) }
}

export function showMsgBoxUi(req: VbaMsgBoxRequest): Promise<number> {
  if (handler) return handler.msgBox(req)
  // 无 UI 宿主：返回默认按钮
  const { buttons, defaultIndex } = msgBoxButtons(req.buttons, req.defaultButton)
  return Promise.resolve(buttons[defaultIndex]?.code ?? VB_OK)
}

export function showInputBoxUi(req: VbaInputBoxRequest): Promise<string | null> {
  if (handler) return handler.inputBox(req)
  return Promise.resolve(null)
}

// ---- UserForm 显示/隐藏 ----

const formResolvers = new Map<string, () => void>()

export function showFormUi(form: VbaFormHandle, modal: boolean): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!handler) {
      // 无界面环境：直接返回（模态 Show 不阻塞）
      resolve()
      return
    }
    formResolvers.set(form.id, resolve)
    handler.openForm(form, modal)
  })
}

export function hideFormUi(form: VbaFormHandle): void {
  const resolve = formResolvers.get(form.id)
  formResolvers.delete(form.id)
  if (handler) handler.closeForm(form.id)
  if (resolve) resolve()
}

export function notifyFormUi(formId: string) {
  if (handler?.notify) handler.notify(formId)
}
