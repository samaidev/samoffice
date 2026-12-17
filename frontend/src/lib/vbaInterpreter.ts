// VBA 子集解释器（JS 引擎）：语法按 VBA，执行由 JS 完成。
// 支持：Sub/Function（参数 ByVal/ByRef/Optional/ParamArray）、Dim/Const/数组/ReDim、
// If/ElseIf/Else、For/Next、For Each、While/Wend、Do/Loop、Select Case、With、
// Exit/GoTo/标签/On Error GoTo/Resume Next、模块级常量与枚举、Type 自定义类型、
// 表达式/内置函数、MsgBox/InputBox/UserForm 窗口与控件、集合/字典、字符串与日期函数。
// 对象模型：Application/Workbook/Worksheet/Range（值/公式/样式/边框/排序/查找/
// 合并/复制粘贴/验证下拉框）/Rows/Columns/Cells/UsedRange/Sheets/Workbooks。
// 文件与网络：Open/Print/Line Input/Input、FileSystemObject、Dir/Kill/MkDir 等，
// 以及 MSXML2.ServerXMLHTTP / ADODB.Stream（经 SamOffice Go 桥接执行）。
// 不支持的语法会报错并指出行号，不猜测执行。

import {
  showMsgBoxUi, showInputBoxUi, showFormUi, hideFormUi, notifyFormUi,
  VbaFormHandle, VbaUiFormSnapshot, VbaUiControlSnapshot, VbaUiControlKind,
} from './vbaUi'
import {
  vbaBridgeHttp, vbaBridgeFs, vbaBridgeDialog,
  bytesToB64, b64ToBytes, bytesToText, encodeTextWithBridge,
} from './vbaBridge'

export interface VbaHostApi {
  vbaSheetNames?: () => string[]
  vbaGetCell?: (sheet: string, r: number, c: number) => string
  vbaSetCell?: (sheet: string, r: number, c: number, v: any) => void
  vbaSetNumberFormat?: (sheet: string, r: number, c: number, f: string) => void
  vbaGetFormula?: (sheet: string, r: number, c: number) => string
  vbaSetFormula?: (sheet: string, r: number, c: number, f: string) => void
  vbaGetCellStyle?: (sheet: string, r: number, c: number) => Record<string, any>
  vbaSetCellStyle?: (sheet: string, r: number, c: number, patch: Record<string, any>) => void
  vbaGetUsedRange?: (sheet: string) => { rows: number; cols: number }
  vbaGetSelection?: () => { active: { r: number; c: number }; r1: number; c1: number; r2: number; c2: number }
  vbaSelect?: (sheet: string, r1: number, c1: number, r2: number, c2: number) => void
  vbaGetActiveSheet?: () => string
  vbaActivateSheet?: (name: string) => void
  vbaAddSheet?: () => string
  vbaDeleteSheet?: (name: string) => void
  vbaRenameSheet?: (oldName: string, newName: string) => void
  vbaGetColWidth?: (sheet: string, c: number) => number
  vbaSetColWidth?: (sheet: string, c: number, w: number) => void
  vbaGetRowHeight?: (sheet: string, r: number) => number
  vbaSetRowHeight?: (sheet: string, r: number, h: number) => void
  vbaGetControls?: (sheet: string) => any[]
  vbaAddControl?: (sheet: string, spec: any) => any
  vbaUpdateControl?: (sheet: string, name: string, patch: any) => any
  vbaDeleteControl?: (sheet: string, name: string) => boolean
  vbaGetFilePath?: () => string
  vbaSave?: () => void
  vbaMsgBox?: (text: string, title: string) => void
  vbaStatus?: (v: any) => void
  getActiveSheet?: () => string
  [k: string]: any
}

export interface VbaRunResult { ok: boolean; logs: string[] }

class VbaError extends Error {
  vbaNum: number
  constructor(msg: string, num = 5) { super(msg); this.vbaNum = num }
}
class JumpSignal { constructor(public label: string, public err: VbaError) {} }
class EndSignal {}
class ExitSignal { constructor(public what: string) {} }

type Tok = { t: 'id' | 'num' | 'str' | 'op'; v: string; n?: number; line: number }

const CONSTS: Record<string, any> = {
  // ---- MsgBox / InputBox ----
  vbokonly: 0, vbokcancel: 1, vbabortretryignore: 2, vbyesnocancel: 3, vbyesno: 4, vbretrycancel: 5,
  vbcritical: 16, vbquestion: 32, vbexclamation: 48, vbinformation: 64,
  vbdefaultbutton1: 0, vbdefaultbutton2: 256, vbdefaultbutton3: 512, vbdefaultbutton4: 768,
  vbapplicationmodal: 0, vbsystemmodal: 4096,
  vbok: 1, vbcancel: 2, vbabort: 3, vbretry: 4, vbignore: 5, vbyes: 6, vbno: 7,
  vbcrlf: '\r\n', vbcr: '\r', vblf: '\n', vbnewline: '\r\n', vbnullstring: '', vbobjecterror: -2147221504,
  vbtab: '\t', vbnullchar: '\0', vbbackspace: '\b', vbformfeed: '\f', vbverticaltab: '\v',
  vbtrue: -1, vbfalse: 0, vbmodal: 1, vbmodeless: 0,
  vbmsgboxhelpbutton: 16384, vbmsgboxsetforeground: 65536, vbmsgboxright: 524288, vbmsgboxrtlreading: 1048576,
  vbformcontrolmenu: 0, vbformcode: 1, vbappwindows: 2, vbapptaskmanager: 3,
  vbbinarycompare: 0, vbtextcompare: 1,
  vbnormal: 0, vbreadonly: 1, vbhidden: 2, vbsystem: 4, vbdirectory: 16, vbarchive: 32,
  // ---- Excel 方向/单元格类型/粘贴 ----
  xlup: -4162, xldown: -4121, xltoleft: -4159, xltoright: -4161,
  xlcelltypelastcell: 11, xlcelltypevisible: 12, xlcelltypeconstants: 2, xlcelltypeformulas: -4123, xlcelltypeblanks: 4,
  xlvalues: -4163, xlformulas: -4123, xlpastevalues: -4163, xlpasteformats: -4122, xlpasteall: -4104,
  xlpastevaluesandnumberformats: 12, xlpasteformulas: -4123, xlpastevalidation: 6, xlpastecolumnwidths: 8,
  xlpasteallexceptborders: 7,
  xlshiftdown: -4121, xlshifttoright: -4161, xlshiftup: -4162, xlshifttoleft: -4159,
  xlbyrows: 1, xlbycolumns: 2, xlascending: 1, xldescending: 2,
  xlyes: 1, xlno: 2, xlguess: 0,
  xlwhole: 1, xlpart: 2, xlnext: 1, xlprevious: 2,
  xlnone: -4142, xlcontinuous: 1, xldash: -4115, xldot: -4118, xldouble: -4117,
  xlthin: 2, xlmedium: -4138, xlthick: 4, xlhairline: 1, xlsolid: 1, xlgray50: 2, xlgray25: 15,
  xlpatternnone: -4142, xlpatternsolid: 1,
  xlleft: -4131, xlcenter: -4108, xlright: -4152, xljustify: -4130, xlgeneral: 1, xlfill: 5,
  xltop: -4160, xlbottom: -4107, xlvcenter: -4108, xlvjustify: -4130,
  xledgeleft: 7, xledgetop: 8, xledgebottom: 9, xledgeright: 10, xlinsidevertical: 11, xlinsidehorizontal: 12, xldiagonaldown: 5, xldiagonalup: 6,
  xlvalidateinputonly: 0, xlvalidatelist: 3, xlvalidatedecimal: 2, xlvalidatewhole: 1,
  xlvalidatetextlength: 6, xlvalidatecustom: 7, xlvalidatedate: 4, xlvalidatetime: 5,
  xlvalidalertstop: 1, xlvalidalertwarning: 2, xlvalidalertinformation: 3,
  xlbetween: 1, xlnotbetween: 2, xlequal: 3, xlnotEqual: 4, xlgreater: 5, xlless: 6, xlgreaterEqual: 7, xllessEqual: 8,
  xlautomatic: -4105, xlcolorindexautomatic: -4105, xlcolorindexnone: -4142,
  xlcalculationautomatic: -4105, xlcalculationmanual: -4135, xlcalculationsemiautomatic: 2,
  xlfiltercopy: 1, xlfilterinplace: 2,
  // ---- 窗体控件 ----
  xlon: 1, xloff: -4146, xlmixed: 2,
  xlbuttoncontrol: 0, xlcheckbox: 1, xldropdown: 2, xleditbox: 3, xlgroupbox: 4, xllabel: 5,
  xllistbox: 6, xloptionbutton: 7, xlscrollbar: 8, xlspinner: 9, xltogglebutton: 10,
  xlmoveandsizeremains: 1, xlmove: 2, xlmovesizeremains: 3, xlfreefloating: 4,
  msofiledialogopen: 1, msofiledialogsaveas: 2, msofiledialogfilepicker: 3, msofiledialogfolderpicker: 4,
  // ---- 其他 ----
  vbleft: 1, vbcenter: 2, vbright: 3,
}

const PALETTE = [
  '#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff',
  '#800000', '#008000', '#000080', '#808000', '#800080', '#008080', '#c0c0c0', '#808080',
  '#9999ff', '#993366', '#ffffcc', '#ccffff', '#660066', '#ff8080', '#0066cc', '#ccccff',
  '#000080', '#ff00ff', '#ffff00', '#00ffff', '#800080', '#800000', '#008080', '#0000ff',
]

function stripComment(line: string): string {
  let inStr = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') inStr = !inStr
    else if (ch === "'" && !inStr) return line.slice(0, i)
  }
  if (/^\s*rem(\s|$)/i.test(line)) return ''
  return line
}

function logicalLines(code: string): { text: string; line: number }[] {
  const raw = code.replace(/\r\n?/g, '\n').split('\n')
  const out: { text: string; line: number }[] = []
  let buf = ''
  let startLine = 1
  for (let i = 0; i < raw.length; i++) {
    let line = stripComment(raw[i])
    if (buf === '' && !line.trim()) continue
    if (buf === '') startLine = i + 1
    if (/_(\s*)$/.test(line) && !/^\s*'/.test(raw[i])) {
      // 行续接：去掉末尾下划线（保留引号内内容）
      let inStr = false
      let cut = -1
      for (let j = 0; j < line.length; j++) {
        if (line[j] === '"') inStr = !inStr
        else if (line[j] === '_' && !inStr && /^\s*$/.test(line.slice(j + 1))) { cut = j; break }
      }
      if (cut >= 0) {
        buf += ' ' + line.slice(0, cut)
        continue
      }
    }
    const text = (buf + ' ' + line).trim()
    if (text) out.push({ text, line: startLine })
    buf = ''
  }
  if (buf.trim()) out.push({ text: buf.trim(), line: startLine })
  return out
}

function tokenize(text: string, line: number): Tok[] {
  const toks: Tok[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '"') {
      let s = ''
      i++
      for (;;) {
        if (i >= text.length) throw new VbaError(`第 ${line} 行：字符串未闭合`)
        if (text[i] === '"') {
          if (text[i + 1] === '"') { s += '"'; i += 2; continue }
          i++; break
        }
        s += text[i++]
      }
      toks.push({ t: 'str', v: s, line })
      continue
    }
    // 十六进制/八进制字面量 &HFF / &O77
    if (ch === '&' && (text[i + 1] === 'H' || text[i + 1] === 'h' || text[i + 1] === 'O' || text[i + 1] === 'o')) {
      const hex = text[i + 1] === 'H' || text[i + 1] === 'h'
      const m = (hex ? /^&[Hh][0-9A-Fa-f]+/ : /^&[Oo][0-7]+/).exec(text.slice(i))
      if (m) {
        const num = parseInt(m[0].slice(2), hex ? 16 : 8)
        toks.push({ t: 'num', v: m[0], n: num, line })
        i += m[0].length
        continue
      }
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      const m = /^[0-9]*\.?[0-9]+([eE][+-]?[0-9]+)?/.exec(text.slice(i))!
      toks.push({ t: 'num', v: m[0], n: parseFloat(m[0]), line })
      i += m[0].length
      continue
    }
    if (/[A-Za-z_\u4e00-\u9fff]/.test(ch)) {
      const m = /^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*[$%]?/.exec(text.slice(i))!
      toks.push({ t: 'id', v: m[0], line })
      i += m[0].length
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === '<=' || two === '>=' || two === '<>' || two === '==' || two === ':=') {
      toks.push({ t: 'op', v: two === '==' ? '=' : two, line }); i += 2; continue
    }
    if ('+-*/\\^&=<>(),.:;#'.includes(ch)) {
      toks.push({ t: 'op', v: ch, line }); i++; continue
    }
    if (ch === '!' && /[A-Za-z_"\u4e00-\u9fff]/.test(text[i + 1] || '')) {
      toks.push({ t: 'op', v: '!', line }); i++; continue
    }
    throw new VbaError(`第 ${line} 行：无法识别的字符 "${ch}"`)
  }
  return toks
}

interface ParamDef { name: string; byRef: boolean; optional: boolean; defaultExpr: any; paramArray: boolean }
interface Proc { name: string; kind: 'sub' | 'function'; params: ParamDef[]; body: any[]; isPublic: boolean }
interface TypeDef { name: string; fields: { name: string; dims: boolean }[] }

// 按顶层分隔符切分 token（忽略括号内）
function splitTop(toks: Tok[], sep: string): Tok[][] {
  const out: Tok[][] = [[]]
  let depth = 0
  for (const tk of toks) {
    if (tk.v === '(') depth++
    if (tk.v === ')') depth--
    if (tk.v === sep && depth === 0) { out.push([]); continue }
    out[out.length - 1].push(tk)
  }
  if (out.length === 1 && out[0].length === 0) return []
  return out
}
function findTopOp(toks: Tok[], op: string): number {
  let depth = 0
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].v === '(') depth++
    if (toks[i].v === ')') depth--
    if (depth === 0 && toks[i].v === op) return i
  }
  return -1
}
function findTopKw(toks: Tok[], kw: string, from = 0): number {
  let depth = 0
  for (let i = from; i < toks.length; i++) {
    if (toks[i].v === '(') depth++
    if (toks[i].v === ')') depth--
    if (depth === 0 && toks[i].t === 'id' && toks[i].v.toLowerCase() === kw) return i
  }
  return -1
}

class Parser {
  lines: { text: string; line: number; toks: Tok[] }[]
  idx = 0
  procs: Proc[] = []
  moduleStmts: any[] = []
  types = new Map<string, TypeDef>()
  enumDefs: { name: string; members: { name: string; expr: any }[] }[] = []
  consumed = 0

  constructor(code: string) {
    const ll = logicalLines(code)
    const out: { text: string; line: number; toks: Tok[] }[] = []
    for (const l of ll) {
      let all: Tok[]
      try { all = tokenize(l.text, l.line) } catch (e) { throw e }
      if (!all.length) continue
      // 条件编译指令行（#If/#Else/#End If 等）：忽略整行
      if (all[0].v === '#' && all[1] && all[1].t === 'id' && ['if', 'else', 'elseif', 'end', 'const'].includes(all[1].v.toLowerCase())) continue
      const trailingColon = all[all.length - 1].t === 'op' && all[all.length - 1].v === ':'
      const segs: Tok[][] = [[]]
      let depth = 0
      for (const tk of all) {
        if (tk.t === 'op' && tk.v === '(') depth++
        else if (tk.t === 'op' && tk.v === ')') depth = Math.max(0, depth - 1)
        if (tk.t === 'op' && tk.v === ':' && depth === 0) { segs.push([]); continue }
        segs[segs.length - 1].push(tk)
      }
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i]
        if (!seg.length) continue
        const followedByColon = i < segs.length - 1 || trailingColon
        if (seg.length === 1 && seg[0].t === 'id' && followedByColon) {
          out.push({ text: '', line: l.line, toks: [seg[0], { t: 'op', v: ':', line: l.line }] })
          continue
        }
        const first = seg[0].t === 'id' ? seg[0].v.toLowerCase() : ''
        if (first === 'if') {
          const ti = seg.findIndex(t => t.t === 'id' && t.v.toLowerCase() === 'then')
          if (ti >= 0 && ti < seg.length - 1 && i < segs.length - 1) {
            // 单行 If 跨冒号：把同一物理行后续语句并入 Then 分支
            const merged = [...seg]
            for (let j = i + 1; j < segs.length; j++) {
              if (segs[j].length) merged.push({ t: 'op', v: ':', line: l.line }, ...segs[j])
            }
            out.push({ text: '', line: l.line, toks: merged })
            break
          }
        }
        out.push({ text: '', line: l.line, toks: seg })
      }
    }
    this.lines = out
  }
  lw(t: Tok | undefined): string { return t && t.t === 'id' ? t.v.toLowerCase() : '' }
  isEnd(toks: Tok[], what: string): boolean {
    return this.lw(toks[0]) === 'end' && this.lw(toks[1]) === what
  }
  parseProgram(): Proc[] {
    while (this.idx < this.lines.length) {
      const ln = this.lines[this.idx]
      const k = this.lw(ln.toks[0])
      if (k === 'attribute' || k === 'option' || k === 'declare' || ln.toks[0].v === '#') { this.idx++; continue }
      if (k === 'type') { this.parseType(); continue }
      if (k === 'enum') { this.parseEnum(); continue }
      let isPublic = true
      let p = 0
      if (k === 'public' || k === 'private') { isPublic = k === 'public'; p = 1 }
      const kw = this.lw(ln.toks[p])
      if (kw === 'sub' || kw === 'function') {
        this.idx++
        this.procs.push(this.parseProc(ln, p, kw, isPublic))
        continue
      }
      if (kw === 'property') {
        // Property Get/Let/Set：按普通 Function/Sub 解析（属性名加前缀，便于粗略支持）
        const kindTok = this.lw(ln.toks[p + 1])
        const nameTok = ln.toks[p + 2]
        if (nameTok && nameTok.t === 'id') {
          const fakeKind: 'sub' | 'function' = kindTok === 'get' ? 'function' : 'sub'
          const fakeLn = { ...ln, toks: [ln.toks[p + 1], ...ln.toks.slice(p + 2)] }
          this.idx++
          this.procs.push(this.parseProc(fakeLn, 1, fakeKind, isPublic))
          continue
        }
        throw new VbaError(`第 ${ln.line} 行：Property 声明不完整`)
      }
      if (kw === 'const' || kw === 'dim' || kw === 'static') {
        const toks = ln.toks.slice(p)
        this.idx++
        if (kw === 'const') {
          const rest = toks.slice(1)
          for (const part of splitTop(rest, ',')) {
            const eq = part.findIndex(t => t.v === '=')
            if (eq <= 0) continue
            const name = part[0].v
            const value = this.parseExprTokens(part.slice(eq + 1), ln.line)
            this.moduleStmts.push({ t: 'const', name, value, line: ln.line })
          }
        } else {
          this.moduleStmts.push({ t: 'dim', decls: this.parseDecls(toks.slice(1)), line: ln.line })
        }
        continue
      }
      if (k === '#' || k === 'imports') { this.idx++; continue }
      throw new VbaError(`第 ${ln.line} 行：模块级只支持 Sub/Function/Const/Dim/Type/Enum 声明`)
    }
    return this.procs
  }
  parseType() {
    const ln = this.lines[this.idx]
    const name = ln.toks[1]?.v || ''
    this.idx++
    const fields: { name: string; dims: boolean }[] = []
    while (this.idx < this.lines.length && !this.isEnd(this.lines[this.idx].toks, 'type')) {
      const t = this.lines[this.idx].toks
      if (t.length && t[0].t === 'id') {
        const hasDims = t.some(tk => tk.v === '(')
        fields.push({ name: t[0].v, dims: hasDims })
      }
      this.idx++
    }
    this.idx++ // End Type
    this.types.set(name.toLowerCase(), { name, fields })
  }
  parseEnum() {
    const ln = this.lines[this.idx]
    const name = ln.toks[1]?.v || ''
    this.idx++
    const members: { name: string; expr: any }[] = []
    while (this.idx < this.lines.length && !this.isEnd(this.lines[this.idx].toks, 'enum')) {
      const t = this.lines[this.idx].toks
      if (t.length && t[0].t === 'id') {
        const eq = t.findIndex(tk => tk.v === '=')
        const expr = eq > 0 ? this.parseExprTokens(t.slice(eq + 1), this.lines[this.idx].line) : null
        members.push({ name: t[0].v, expr })
      }
      this.idx++
    }
    this.idx++
    this.enumDefs.push({ name, members })
  }
  parseProc(ln: { line: number; toks: Tok[] }, p: number, kind: 'sub' | 'function', isPublic: boolean): Proc {
    const nameTok = ln.toks[p + 1]
    if (!nameTok || nameTok.t !== 'id') throw new VbaError(`第 ${ln.line} 行：缺少过程名`)
    const params: ParamDef[] = []
    let i = p + 2
    if (ln.toks[i] && ln.toks[i].v === '(') {
      const inner: Tok[] = []
      let depth = 0
      i++
      for (; i < ln.toks.length; i++) {
        const tk = ln.toks[i]
        if (tk.v === '(') depth++
        if (tk.v === ')') { if (depth === 0) { i++; break } depth-- }
        inner.push(tk)
      }
      for (const part of splitTop(inner, ',')) {
        if (!part.length) continue
        let q = 0
        let optional = false
        let byRef = true
        let paramArray = false
        for (;;) {
          const w = this.lw(part[q])
          if (w === 'optional') { optional = true; q++; continue }
          if (w === 'byval') { byRef = false; q++; continue }
          if (w === 'byref') { byRef = true; q++; continue }
          if (w === 'paramarray') { paramArray = true; q++; continue }
          break
        }
        if (q >= part.length || part[q].t !== 'id') continue
        const pname = part[q].v
        let defaultExpr: any = null
        const eq = part.findIndex(tk => tk.v === '=')
        if (eq > q) {
          try { defaultExpr = this.parseExprTokens(part.slice(eq + 1), ln.line) } catch { defaultExpr = null }
        }
        params.push({ name: pname, byRef, optional, defaultExpr, paramArray })
      }
    }
    const body = this.parseBlock((toks) => this.isEnd(toks, 'sub') || this.isEnd(toks, 'function'))
    const endLn = this.lines[this.idx]
    if (!endLn || !(this.isEnd(endLn.toks, 'sub') || this.isEnd(endLn.toks, 'function'))) {
      throw new VbaError(`第 ${ln.line} 行：过程 ${nameTok.v} 缺少 End ${kind === 'sub' ? 'Sub' : 'Function'}`)
    }
    this.idx++
    return { name: nameTok.v, kind, params, body, isPublic }
  }
  parseBlock(stop: (toks: Tok[]) => boolean): any[] {
    const stmts: any[] = []
    while (this.idx < this.lines.length) {
      const ln = this.lines[this.idx]
      if (stop(ln.toks)) break
      if (!ln.toks.length) { this.idx++; continue }
      const st = this.parseStmt(ln)
      if (st) stmts.push(st)
    }
    return stmts
  }
  parseStmt(ln: { line: number; toks: Tok[] }): any {
    const toks = ln.toks
    if (!toks.length) { this.idx++; return null }
    if (toks.length === 2 && toks[0].t === 'id' && toks[1].v === ':') {
      this.idx++
      return { t: 'label', name: toks[0].v.toLowerCase(), line: ln.line }
    }
    const k = this.lw(toks[0])
    const bad = (msg: string): never => { throw new VbaError(`第 ${ln.line} 行：${msg}`) }
    if (k === 'dim' || k === 'static') {
      this.idx++
      return { t: 'dim', decls: this.parseDecls(toks.slice(1)), line: ln.line }
    }
    if (k === 'const') {
      this.idx++
      const out: any[] = []
      for (const part of splitTop(toks.slice(1), ',')) {
        const eq = part.findIndex(t => t.v === '=')
        if (eq <= 0) bad('Const 缺少赋值')
        out.push({ name: part[0].v, value: this.parseExprTokens(part.slice(eq + 1), ln.line) })
      }
      return { t: 'const', decls: out, line: ln.line }
    }
    if (k === 'redim') return this.parseReDim(ln)
    if (k === 'if') return this.parseIf(ln)
    if (k === 'for') return this.parseFor(ln)
    if (k === 'do') return this.parseDo(ln)
    if (k === 'while') return this.parseWhile(ln)
    if (k === 'select') return this.parseSelect(ln)
    if (k === 'with') return this.parseWith(ln)
    if (k === 'on') {
      this.idx++
      if (this.lw(toks[1]) !== 'error') bad('只支持 On Error ...')
      const mode = this.lw(toks[2])
      if (mode === 'resume' && this.lw(toks[3]) === 'next') return { t: 'onerror', mode: 'resume', line: ln.line }
      if (mode === 'goto') {
        const rest = toks.slice(3)
        if (rest.length && rest[0].t === 'num' && rest[0].n === 0) return { t: 'onerror', mode: '0', line: ln.line }
        if (rest.length === 2 && rest[0].v === '-' && rest[1].t === 'num' && rest[1].n === 1) return { t: 'onerror', mode: '0', line: ln.line }
        if (rest.length && rest[0].t === 'id') return { t: 'onerror', mode: 'goto', label: rest[0].v.toLowerCase(), line: ln.line }
      }
      bad('只支持 On Error GoTo 标签 / On Error Resume Next / On Error GoTo 0')
    }
    if (k === 'goto') {
      this.idx++
      const lab = toks[1]
      if (!lab || (lab.t !== 'id' && lab.t !== 'num')) bad('GoTo 缺少标签')
      return { t: 'goto', label: lab!.t === 'num' ? String(lab!.n) : lab!.v.toLowerCase(), line: ln.line }
    }
    if (k === 'exit') {
      this.idx++
      const what = this.lw(toks[1])
      if (!['sub', 'function', 'for', 'do', 'while', 'select', 'property'].includes(what)) bad('Exit 后只支持 Sub/Function/For/Do/Select')
      return { t: 'exit', what: what === 'property' ? 'sub' : what, line: ln.line }
    }
    if (k === 'erase') {
      this.idx++
      return { t: 'erase', targets: splitTop(toks.slice(1), ',').map(p => new Parser('').parseTargetTokens(p, ln.line)), line: ln.line }
    }
    if (k === 'open') return this.parseOpen(ln)
    if (k === 'close') {
      this.idx++
      const rest = toks.slice(1)
      const nums: any[] = []
      for (const part of splitTop(rest, ',')) {
        let p = part
        if (p[0]?.v === '#') p = p.slice(1)
        if (p.length) nums.push(this.parseExprTokens(p, ln.line))
      }
      return { t: 'close', nums, line: ln.line }
    }
    if (k === 'print' || k === 'debug') return this.parsePrint(ln, k === 'debug')
    if (k === 'write') return this.parseWrite(ln)
    if (k === 'line') {
      if (this.lw(toks[1]) === 'input') return this.parseLineInput(ln)
      bad('不支持该 Line 语句')
    }
    if (k === 'input') return this.parseFileInput(ln)
    if (k === 'seek') {
      this.idx++
      const rest = toks.slice(1)
      if (rest[0]?.v === '#') rest.shift()
      const comma = findTopOp(rest, ',')
      if (comma < 0) bad('Seek 缺少位置')
      return { t: 'seek', file: this.parseExprTokens(rest.slice(0, comma), ln.line), pos: this.parseExprTokens(rest.slice(comma + 1), ln.line), line: ln.line }
    }
    if (k === 'kill' || k === 'mkdir' || k === 'rmdir' || k === 'chdir' || k === 'chdrive') {
      this.idx++
      return { t: 'fsop', op: k, path: toks.length > 1 ? this.parseExprTokens(toks.slice(1), ln.line) : null, line: ln.line }
    }
    if (k === 'filecopy') {
      this.idx++
      const parts = splitTop(toks.slice(1), ',')
      if (parts.length < 2) bad('FileCopy 需要两个参数')
      return { t: 'filecopy', src: this.parseExprTokens(parts[0], ln.line), dst: this.parseExprTokens(parts[1], ln.line), line: ln.line }
    }
    if (k === 'name') {
      this.idx++
      const rest = toks.slice(1)
      const asIdx = findTopKw(rest, 'as')
      if (asIdx < 0) bad('Name 缺少 As')
      return { t: 'rename', src: this.parseExprTokens(rest.slice(0, asIdx), ln.line), dst: this.parseExprTokens(rest.slice(asIdx + 1), ln.line), line: ln.line }
    }
    if (k === 'load' || k === 'unload') {
      this.idx++
      return { t: k, expr: toks.length > 1 ? this.parseExprTokens(toks.slice(1), ln.line) : null, line: ln.line }
    }
    if (k === 'randomize' || k === 'beep' || k === 'doevents') {
      this.idx++
      return { t: k === 'doevents' ? 'doevents' : k, line: ln.line }
    }
    if (k === 'end') {
      this.idx++
      // 裸 End 表示结束宏；End If/End Sub 等由块解析器处理，不应走到这里
      return { t: 'end', line: ln.line }
    }
    if (k === 'stop') { this.idx++; return { t: 'stop', line: ln.line } }
    if (k === 'resume') { this.idx++; return { t: 'noop', line: ln.line } }
    if (k === 'option') { this.idx++; return { t: 'noop', line: ln.line } }
    if (k === 'call') {
      this.idx++
      const rest = toks.slice(1)
      if (!rest.length) bad('Call 缺少过程名')
      return { t: 'callstmt', call: this.parseExprTokens(rest, ln.line), line: ln.line }
    }
    if (k === 'let') {
      this.idx++
      return this.parseExprStmt(toks.slice(1), ln.line)
    }
    if (k === 'set') {
      this.idx++
      return this.parseExprStmt(toks, ln.line)
    }
    // 其他结构关键字不支持
    if (k === 'sub' || k === 'function' || k === 'public' || k === 'private') {
      bad(`不支持嵌套声明 "${toks[0].v}"`)
    }
    // 表达式 / 赋值 / 调用
    this.idx++
    return this.parseExprStmt(toks, ln.line)
  }
  parseDecls(toks: Tok[]): { name: string; bounds: any[] | null; dims: boolean; asType: string }[] {
    const out: { name: string; bounds: any[] | null; dims: boolean; asType: string }[] = []
    for (const part of splitTop(toks, ',')) {
      if (!part.length || part[0].t !== 'id') continue
      const name = part[0].v
      let dims = false
      let bounds: any[] | null = null
      let asType = ''
      let i = 1
      if (part[i] && part[i].v === '(') {
        dims = true
        const inner: Tok[] = []
        let depth = 0
        i++
        for (; i < part.length; i++) {
          const tk = part[i]
          if (tk.v === '(') depth++
          if (tk.v === ')') { if (depth === 0) { i++; break } depth-- }
          inner.push(tk)
        }
        bounds = []
        if (inner.length) {
          for (const b of splitTop(inner, ',')) {
            const toIdx = findTopKw(b, 'to')
            try {
              if (toIdx >= 0) {
                bounds.push({
                  lo: this.parseExprTokens(b.slice(0, toIdx), part[0].line),
                  hi: this.parseExprTokens(b.slice(toIdx + 1), part[0].line),
                })
              } else {
                bounds.push({
                  lo: { t: 'num', v: '0', n: 0, line: part[0].line },
                  hi: this.parseExprTokens(b, part[0].line),
                })
              }
            } catch { bounds.push({ lo: null, hi: { t: 'num', v: '0', n: 0, line: part[0].line } }) }
          }
        }
      }
      for (; i < part.length; i++) {
        if (this.lw(part[i]) === 'as') {
          if (part[i + 1]) asType = part[i + 1].v
          if (part[i + 1] && this.lw(part[i + 1]) === 'new') {
            asType = part[i + 2] ? 'new:' + part[i + 2].v : asType
          }
          break
        }
      }
      out.push({ name, bounds, dims, asType })
    }
    return out
  }
  parseReDim(ln: { line: number; toks: Tok[] }): any {
    this.idx++
    let rest = ln.toks.slice(1)
    let preserve = false
    if (this.lw(rest[0]) === 'preserve') { preserve = true; rest = rest.slice(1) }
    const decls = this.parseDecls(rest)
    return { t: 'redim', preserve, decls, line: ln.line }
  }
  parseOpen(ln: { line: number; toks: Tok[] }): any {
    this.idx++
    const toks = ln.toks
    const forIdx = findTopKw(toks, 'for', 1)
    if (forIdx < 0) throw new VbaError(`第 ${ln.line} 行：Open 缺少 For`)
    const asIdx = findTopKw(toks, 'as', forIdx + 1)
    if (asIdx < 0) throw new VbaError(`第 ${ln.line} 行：Open 缺少 As`)
    const pathExpr = this.parseExprTokens(toks.slice(1, forIdx), ln.line)
    const modeExpr = toks[forIdx + 1] ? toks[forIdx + 1].v.toLowerCase() : 'input'
    let access = ''
    const accIdx = findTopKw(toks, 'access', forIdx + 1)
    if (accIdx >= 0 && accIdx < asIdx) {
      const part = toks.slice(accIdx + 1, asIdx)
      access = part.map(t => t.v.toLowerCase()).join(' ')
    }
    let numToks = toks.slice(asIdx + 1)
    if (numToks[0]?.v === '#') numToks = numToks.slice(1)
    const fileExpr = this.parseExprTokens(numToks, ln.line)
    return { t: 'open', path: pathExpr, mode: modeExpr, access, file: fileExpr, line: ln.line }
  }
  parsePrint(ln: { line: number; toks: Tok[] }, isDebug: boolean): any {
    this.idx++
    let rest = ln.toks.slice(1)
    if (isDebug && this.lw(rest[0]) === 'print') rest = rest.slice(1)
    if (rest[0]?.v !== '#') throw new VbaError(`第 ${ln.line} 行：Print 只支持文件输出（Print #1, ...）`)
    const comma = findTopOp(rest, ',')
    const fileToks = comma >= 0 ? rest.slice(1, comma) : rest.slice(1)
    if (!fileToks.length) throw new VbaError(`第 ${ln.line} 行：Print 缺少文件号`)
    const items: { expr: any; sepAfter: string }[] = []
    if (comma >= 0) {
      const body = rest.slice(comma + 1)
      // 按顶层 , 和 ; 切分
      let cur: Tok[] = []
      let depth = 0
      let lastSep = ''
      const flush = (sep: string) => {
        if (cur.length) { items.push({ expr: this.parseExprTokens(cur, ln.line), sepAfter: sep }); cur = [] }
        else if (items.length) { items[items.length - 1].sepAfter = sep }
        lastSep = sep
      }
      for (const tk of body) {
        if (tk.v === '(') depth++
        else if (tk.v === ')') depth--
        if (depth === 0 && (tk.v === ',' || tk.v === ';')) { flush(tk.v); continue }
        cur.push(tk)
      }
      if (cur.length) items.push({ expr: this.parseExprTokens(cur, ln.line), sepAfter: '' })
      else if (lastSep && items.length) items[items.length - 1].sepAfter = lastSep
    }
    return { t: 'print', file: this.parseExprTokens(fileToks, ln.line), items, line: ln.line }
  }
  parseWrite(ln: { line: number; toks: Tok[] }): any {
    this.idx++
    const rest = ln.toks.slice(1)
    if (rest[0]?.v !== '#') throw new VbaError(`第 ${ln.line} 行：Write 只支持文件输出（Write #1, ...）`)
    const comma = findTopOp(rest, ',')
    const fileToks = comma >= 0 ? rest.slice(1, comma) : rest.slice(1)
    const args: any[] = []
    if (comma >= 0) {
      for (const part of splitTop(rest.slice(comma + 1), ',')) {
        if (part.length) args.push(this.parseExprTokens(part, ln.line))
      }
    }
    return { t: 'write', file: this.parseExprTokens(fileToks, ln.line), args, line: ln.line }
  }
  parseLineInput(ln: { line: number; toks: Tok[] }): any {
    this.idx++
    const toks = ln.toks.slice(2)
    if (toks[0]?.v !== '#') throw new VbaError(`第 ${ln.line} 行：Line Input 缺少 #`)
    const comma = findTopOp(toks, ',')
    if (comma < 0) throw new VbaError(`第 ${ln.line} 行：Line Input 缺少目标变量`)
    const fileToks = toks.slice(1, comma)
    const target = this.parseTargetTokens(toks.slice(comma + 1), ln.line)
    return { t: 'lineinput', file: this.parseExprTokens(fileToks, ln.line), target, line: ln.line }
  }
  parseFileInput(ln: { line: number; toks: Tok[] }): any {
    this.idx++
    const toks = ln.toks.slice(1)
    if (toks[0]?.v !== '#') throw new VbaError(`第 ${ln.line} 行：Input 语句缺少 #`)
    const comma = findTopOp(toks, ',')
    if (comma < 0) throw new VbaError(`第 ${ln.line} 行：Input 缺少目标变量`)
    const fileToks = toks.slice(1, comma)
    const targets = splitTop(toks.slice(comma + 1), ',').map(part => this.parseTargetTokens(part, ln.line))
    return { t: 'fileinput', file: this.parseExprTokens(fileToks, ln.line), targets, line: ln.line }
  }
  parseIf(ln: { line: number; toks: Tok[] }): any {
    const toks = ln.toks
    this.idx++
    const ti = findTopKw(toks, 'then', 1)
    if (ti < 0) throw new VbaError(`第 ${ln.line} 行：If 缺少 Then`)
    const cond = new Parser('').parseExprTokens(toks.slice(1, ti), ln.line)
    const rest = toks.slice(ti + 1)
    if (rest.length) {
      // 单行 If（可能含冒号分隔的多条语句及 Else）
      const elseIdx = findTopKw(rest, 'else')
      const thenToks = elseIdx >= 0 ? rest.slice(0, elseIdx) : rest
      const elseToks = elseIdx >= 0 ? rest.slice(elseIdx + 1) : []
      const splitColons = (ts: Tok[]): Tok[][] => {
        const out: Tok[][] = [[]]
        let depth = 0
        for (const tk of ts) {
          if (tk.t === 'op' && tk.v === '(') depth++
          else if (tk.t === 'op' && tk.v === ')') depth = Math.max(0, depth - 1)
          if (tk.t === 'op' && tk.v === ':' && depth === 0) { out.push([]); continue }
          out[out.length - 1].push(tk)
        }
        return out.filter(x => x.length)
      }
      const thenStmts = splitColons(thenToks).map(part => this.parseInlineStmt(part, ln.line))
      const elseStmts = splitColons(elseToks).map(part => this.parseInlineStmt(part, ln.line))
      return {
        t: 'if', line: ln.line,
        branches: [{ cond, body: thenStmts }],
        elseBody: elseStmts,
      }
    }
    const branches: { cond: any; body: any[] }[] = []
    let elseBody: any[] = []
    let curCond = cond
    for (;;) {
      const body = this.parseBlock(t => {
        const w0 = this.lw(t[0])
        if (w0 === 'elseif' || w0 === 'else') return true
        if (this.isEnd(t, 'if')) return true
        return false
      })
      branches.push({ cond: curCond, body })
      const nx = this.lines[this.idx]
      if (!nx) throw new VbaError(`第 ${ln.line} 行：If 缺少 End If`)
      if (this.lw(nx.toks[0]) === 'elseif') {
        const t = nx.toks
        const j = findTopKw(t, 'then', 1)
        if (j < 0) throw new VbaError(`第 ${nx.line} 行：ElseIf 缺少 Then`)
        curCond = new Parser('').parseExprTokens(t.slice(1, j), nx.line)
        this.idx++
        continue
      }
      if (this.lw(nx.toks[0]) === 'else') {
        this.idx++
        elseBody = this.parseBlock(t => this.isEnd(t, 'if'))
        const endL = this.lines[this.idx]
        if (!endL) throw new VbaError(`第 ${ln.line} 行：If 缺少 End If`)
        this.idx++
        break
      }
      if (this.isEnd(nx.toks, 'if')) { this.idx++; break }
      throw new VbaError(`第 ${nx.line} 行：If 结构错误`)
    }
    return { t: 'if', branches, elseBody, line: ln.line }
  }
  parseInlineStmt(toks: Tok[], line: number): any {
    if (!toks.length) return { t: 'noop', line }
    const k = this.lw(toks[0])
    if (k === 'goto') {
      const lab = toks[1]
      return { t: 'goto', label: lab ? (lab.t === 'num' ? String(lab.n) : lab.v.toLowerCase()) : '', line }
    }
    if (k === 'exit') return { t: 'exit', what: this.lw(toks[1]) || 'sub', line }
    if (k === 'call') return { t: 'callstmt', call: new Parser('').parseExprTokens(toks.slice(1), line), line }
    if (k === 'set') return this.parseExprStmt(toks, line)
    if (k === 'let') return this.parseExprStmt(toks.slice(1), line)
    return this.parseExprStmt(toks, line)
  }
  parseFor(ln: { line: number; toks: Tok[] }): any {
    const toks = ln.toks
    this.idx++
    if (this.lw(toks[1]) === 'each') {
      const v = toks[2]?.v
      if (!v || this.lw(toks[3]) !== 'in') throw new VbaError(`第 ${ln.line} 行：For Each 语法错误`)
      const expr = new Parser('').parseExprTokens(toks.slice(4), ln.line)
      const body = this.parseBlock(t => this.lw(t[0]) === 'next')
      if (this.idx >= this.lines.length) throw new VbaError(`第 ${ln.line} 行：For Each 缺少 Next`)
      this.idx++
      return { t: 'foreach', v, expr, body, line: ln.line }
    }
    const v = toks[1]?.v
    const eq = toks.findIndex(t => t.v === '=')
    if (!v || eq < 0) throw new VbaError(`第 ${ln.line} 行：For 语法错误`)
    let toIdx = -1, stepIdx = -1
    for (let i = eq + 1; i < toks.length; i++) {
      const lw = this.lw(toks[i])
      if (lw === 'to' && toIdx < 0) toIdx = i
      if (lw === 'step') stepIdx = i
    }
    if (toIdx < 0) throw new VbaError(`第 ${ln.line} 行：For 缺少 To`)
    const p = new Parser('')
    const from = p.parseExprTokens(toks.slice(eq + 1, toIdx), ln.line)
    const to = p.parseExprTokens(toks.slice(toIdx + 1, stepIdx < 0 ? toks.length : stepIdx), ln.line)
    const step = stepIdx >= 0 ? p.parseExprTokens(toks.slice(stepIdx + 1), ln.line) : { t: 'num', v: '1', n: 1, line: ln.line }
    const body = this.parseBlock(t => this.lw(t[0]) === 'next')
    if (this.idx >= this.lines.length) throw new VbaError(`第 ${ln.line} 行：For 缺少 Next`)
    this.idx++
    return { t: 'for', v, from, to, step, body, line: ln.line }
  }
  parseDo(ln: { line: number; toks: Tok[] }): any {
    const toks = ln.toks
    this.idx++
    const p = new Parser('')
    let cond: any = null
    let until = false
    if (toks.length > 1) {
      const kw = this.lw(toks[1])
      if (kw === 'while' || kw === 'until') { until = kw === 'until'; cond = p.parseExprTokens(toks.slice(2), ln.line) }
      else throw new VbaError(`第 ${ln.line} 行：Do 语法错误`)
    }
    const body = this.parseBlock(t => this.lw(t[0]) === 'loop')
    if (this.idx >= this.lines.length) throw new VbaError(`第 ${ln.line} 行：Do 缺少 Loop`)
    const loopLn = this.lines[this.idx]
    this.idx++
    let postCond: any = null
    let postUntil = false
    if (loopLn.toks.length > 1) {
      const kw = this.lw(loopLn.toks[1])
      if (kw === 'while' || kw === 'until') { postUntil = kw === 'until'; postCond = p.parseExprTokens(loopLn.toks.slice(2), loopLn.line) }
    }
    return { t: 'do', cond, until, postCond, postUntil, body, line: ln.line }
  }
  parseWhile(ln: { line: number; toks: Tok[] }): any {
    this.idx++
    const cond = new Parser('').parseExprTokens(ln.toks.slice(1), ln.line)
    const body = this.parseBlock(t => this.lw(t[0]) === 'wend')
    if (this.idx >= this.lines.length) throw new VbaError(`第 ${ln.line} 行：While 缺少 Wend`)
    this.idx++
    return { t: 'while', cond, body, line: ln.line }
  }
  parseWith(ln: { line: number; toks: Tok[] }): any {
    this.idx++
    const obj = new Parser('').parseExprTokens(ln.toks.slice(1), ln.line)
    const body = this.parseBlock(t => this.isEnd(t, 'with'))
    if (this.idx >= this.lines.length) throw new VbaError(`第 ${ln.line} 行：With 缺少 End With`)
    this.idx++
    return { t: 'with', obj, body, line: ln.line }
  }
  parseSelect(ln: { line: number; toks: Tok[] }): any {
    this.idx++
    const expr = new Parser('').parseExprTokens(ln.toks.slice(2), ln.line)
    const cases: { tests: any[]; body: any[] }[] = []
    let elseBody: any[] = []
    const isCaseLine = (t: Tok[]) => this.lw(t[0]) === 'case'
    for (;;) {
      const nx = this.lines[this.idx]
      if (!nx) throw new VbaError(`第 ${ln.line} 行：Select Case 缺少 End Select`)
      if (this.isEnd(nx.toks, 'select')) { this.idx++; break }
      if (!isCaseLine(nx.toks)) throw new VbaError(`第 ${nx.line} 行：Select Case 结构错误`)
      const rest = nx.toks.slice(1)
      this.idx++
      if (this.lw(rest[0]) === 'else') {
        elseBody = this.parseBlock(t => isCaseLine(t) || this.isEnd(t, 'select'))
        continue
      }
      const tests: any[] = []
      for (const part of splitTop(rest, ',')) {
        if (!part.length) continue
        if (this.lw(part[0]) === 'is' && part.length >= 2) {
          const op = part[1].v
          tests.push({ op: 'cmp', cmp: op, expr: new Parser('').parseExprTokens(part.slice(2), nx.line) })
        } else {
          const toIdx = findTopKw(part, 'to')
          if (toIdx >= 0) {
            tests.push({
              op: 'range',
              lo: new Parser('').parseExprTokens(part.slice(0, toIdx), nx.line),
              hi: new Parser('').parseExprTokens(part.slice(toIdx + 1), nx.line),
            })
          } else {
            tests.push({ op: 'eq', expr: new Parser('').parseExprTokens(part, nx.line) })
          }
        }
      }
      const body = this.parseBlock(t => isCaseLine(t) || this.isEnd(t, 'select'))
      cases.push({ tests, body })
    }
    return { t: 'select', expr, cases, elseBody, line: ln.line }
  }
  parseExprStmt(toks: Tok[], line: number): any {
    if (!toks.length) return { t: 'noop', line }
    if (this.lw(toks[0]) === 'set') {
      const rest = toks.slice(1)
      const eq = findTopOp(rest, '=')
      if (eq < 0) throw new VbaError(`第 ${line} 行：Set 缺少赋值`)
      return {
        t: 'assign', target: new Parser('').parseTargetTokens(rest.slice(0, eq), line),
        value: new Parser('').parseExprTokens(rest.slice(eq + 1), line), isSet: true, line,
      }
    }
    const p = new Parser('')
    const target = p.parseTargetTokens(toks, line)
    const used = p.consumed
    const rest = toks.slice(used)
    if (rest.length && rest[0].v === '=' && !(rest[1] && rest[1].v === '=')) {
      return { t: 'assign', target, value: p.parseExprTokens(rest.slice(1), line), isSet: false, line }
    }
    if (target.t === 'call') {
      if (rest.length) {
        const args = this.parseNoParenArgs(rest, line)
        target.args.push(...args)
      }
      return { t: 'callstmt', call: target, line }
    }
    if (target.t === 'id' || target.t === 'member' || target.t === 'withMember') {
      const args = rest.length ? this.parseNoParenArgs(rest, line) : []
      return { t: 'callstmt', call: { t: 'call', callee: target, args, line }, line }
    }
    return { t: 'exprstmt', expr: target, line }
  }
  parseNoParenArgs(rest: Tok[], line: number): any[] {
    const args: any[] = []
    for (const part of splitTop(rest, ',')) {
      if (!part.length) { args.push({ t: 'empty', line }); continue }
      // 命名参数 name:=expr
      if (part.length >= 2 && part[0].t === 'id' && part[1].v === ':=') {
        args.push({ t: 'named', name: part[0].v, value: new Parser('').parseExprTokens(part.slice(2), line), line })
        continue
      }
      args.push(new Parser('').parseExprTokens(part, line))
    }
    return args
  }
  parseTargetTokens(toks: Tok[], line: number): any {
    if (!toks.length) throw new VbaError(`第 ${line} 行：赋值目标为空`)
    let node: any = null
    let i = 0
    const first = toks[0]
    if (first.v === '.') {
      const nm = toks[1]
      if (!nm || nm.t !== 'id') throw new VbaError(`第 ${line} 行：成员名缺失`)
      node = { t: 'withMember', name: nm.v, line }
      i = 2
    } else if (first.t === 'id') {
      node = { t: 'id', v: first.v, line }
      i = 1
    } else {
      throw new VbaError(`第 ${line} 行：语句开头无效`)
    }
    for (;;) {
      if (i < toks.length && toks[i].v === '.') {
        const nm = toks[i + 1]
        if (!nm || nm.t !== 'id') throw new VbaError(`第 ${line} 行：成员名缺失`)
        node = { t: 'member', obj: node, name: nm.v, line }
        i += 2
        continue
      }
      if (i < toks.length && toks[i].v === '!') {
        const nm = toks[i + 1]
        if (!nm) throw new VbaError(`第 ${line} 行：成员名缺失`)
        node = { t: 'member', obj: node, name: nm.t === 'str' ? nm.v : nm.v, line }
        i += 2
        continue
      }
      if (i < toks.length && toks[i].v === '(') {
        let depth = 0
        const inner: Tok[] = []
        let j = i + 1
        for (; j < toks.length; j++) {
          const tk = toks[j]
          if (tk.v === '(') depth++
          else if (tk.v === ')') { if (depth === 0) break; depth-- }
          inner.push(tk)
        }
        if (j >= toks.length) throw new VbaError(`第 ${line} 行：括号未闭合`)
        const args: any[] = []
        if (inner.length) {
          for (const part of splitTop(inner, ',')) args.push(part.length ? this.parseExprTokens(part, line) : { t: 'empty', line })
        }
        node = { t: 'call', callee: node, args, explicit: true, line }
        i = j + 1
        continue
      }
      break
    }
    this.consumed = i
    return node
  }
  parseExprTokens(toks: Tok[], line: number): any {
    if (!toks.length) throw new VbaError(`第 ${line} 行：表达式为空`)
    let pos = 0
    const peek = () => toks[pos]
    const peek2 = () => toks[pos + 1]
    const PREC: Record<string, number> = {
      or: 1, xor: 2, and: 3,
      '=': 4, '<>': 4, '<': 4, '>': 4, '<=': 4, '>=': 4, is: 4, like: 4,
      '&': 5, '+': 6, '-': 6,
      mod: 7, '\\': 7,
      '*': 8, '/': 8,
      '^': 10,
    }
    const parsePrimary = (): any => {
      const tk = peek()
      if (!tk) throw new VbaError(`第 ${line} 行：表达式不完整`)
      if (tk.t === 'num') { pos++; return { t: 'num', v: tk.v, n: tk.n, line } }
      if (tk.t === 'str') { pos++; return { t: 'str', v: tk.v, line } }
      if (tk.t === 'op' && tk.v === '(') {
        pos++
        const e = parseExpr(0)
        if (!peek() || peek()!.t !== 'op' || peek()!.v !== ')') throw new VbaError(`第 ${line} 行：括号未闭合`)
        pos++
        return e
      }
      if (tk.v === '.' && tk.t === 'op') {
        pos++
        const nm = peek()
        if (!nm || nm.t !== 'id') throw new VbaError(`第 ${line} 行：成员名缺失`)
        pos++
        return parsePostfix({ t: 'withMember', name: nm.v, line })
      }
      if (tk.v === '-' || tk.v === '+') {
        pos++
        return { t: 'un', op: tk.v, e: parseExpr(9), line }
      }
      if (tk.t === 'id') {
        const l = tk.v.toLowerCase()
        if (l === 'true') { pos++; return { t: 'bool', v: true, line } }
        if (l === 'false') { pos++; return { t: 'bool', v: false, line } }
        if (l === 'nothing') { pos++; return { t: 'nothing', line } }
        if (l === 'null') { pos++; return { t: 'null', line } }
        if (l === 'empty') { pos++; return { t: 'str', v: '', line } }
        if (l === 'not') { pos++; return { t: 'un', op: 'not', e: parseExpr(4), line } }
        if (l === 'new') {
          pos++
          const nm = peek()
          if (!nm || nm.t !== 'id') throw new VbaError(`第 ${line} 行：New 后缺少类名`)
          pos++
          return parsePostfix({ t: 'new', className: nm.v, line })
        }
        if (l === 'addressof') throw new VbaError(`第 ${line} 行：不支持 AddressOf`)
        pos++
        return parsePostfix({ t: 'id', v: tk.v, line })
      }
      throw new VbaError(`第 ${line} 行：无效表达式片段 "${tk.v}"`)
    }
    const parseArgList = (): any[] => {
      const args: any[] = []
      const isClose = () => { const p = peek(); return !!p && p.t === 'op' && p.v === ')' }
      const isComma = () => { const p = peek(); return !!p && p.t === 'op' && p.v === ',' }
      if (isClose()) { pos++; return args }
      for (;;) {
        if (isComma()) { args.push({ t: 'empty', line }); pos++; if (isClose()) { pos++; break } continue }
        if (peek() && peek()!.t === 'id' && peek2() && peek2()!.t === 'op' && peek2()!.v === ':=') {
          const nm = peek()!.v
          pos += 2
          const val = parseExpr(0)
          args.push({ t: 'named', name: nm, value: val, line })
        } else {
          args.push(parseExpr(0))
        }
        const nx = peek()
        if (nx && nx.t === 'op' && nx.v === ',') { pos++; if (isClose()) { pos++; break } continue }
        if (nx && nx.t === 'op' && nx.v === ')') { pos++; break }
        throw new VbaError(`第 ${line} 行：缺少右括号`)
      }
      return args
    }
    const parsePostfix = (node: any): any => {
      for (;;) {
        const tk = peek()
        if (!tk) break
        if (tk.t === 'op' && tk.v === '.') {
          const nm = toks[pos + 1]
          if (!nm || nm.t !== 'id') throw new VbaError(`第 ${line} 行：成员名缺失`)
          pos += 2
          node = { t: 'member', obj: node, name: nm.v, line }
          continue
        }
        if (tk.t === 'op' && tk.v === '!') {
          const nm = toks[pos + 1]
          if (!nm) throw new VbaError(`第 ${line} 行：成员名缺失`)
          pos += 2
          node = { t: 'member', obj: node, name: nm.t === 'str' ? nm.v : nm.v, line }
          continue
        }
        if (tk.t === 'op' && tk.v === '(') {
          pos++
          const args = parseArgList()
          node = { t: 'call', callee: node, args, line }
          continue
        }
        break
      }
      return node
    }
    const parseExpr = (minPrec: number): any => {
      let left = parsePrimary()
      for (;;) {
        const tk = peek()
        if (!tk) break
        const opName = tk.t === 'op' ? tk.v : (tk.t === 'id' ? tk.v.toLowerCase() : '')
        const prec = PREC[opName]
        if (prec === undefined || prec < minPrec) break
        pos++
        if (opName === 'is') {
          const right = parseExpr(prec + 1)
          left = { t: 'bin', op: 'is', l: left, r: right, line }
          continue
        }
        if (opName === 'like') {
          const right = parseExpr(prec + 1)
          left = { t: 'bin', op: 'like', l: left, r: right, line }
          continue
        }
        const right = parseExpr(prec + 1)
        left = { t: 'bin', op: opName, l: left, r: right, line }
      }
      return left
    }
    const result = parseExpr(0)
    if (pos < toks.length) throw new VbaError(`第 ${line} 行：多余内容 "${toks[pos].v}"`)
    return result
  }
}

// ---------------- 运行时基础 -------------

function pad2(n: number): string { return String(n).padStart(2, '0') }
function excelSerial(d: Date): number {
  return (d.getTime() - Date.UTC(1899, 11, 30)) / 86400000
}
function fromExcelSerial(n: number): Date {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(n * 86400000))
}
function toDate(v: any): Date {
  if (v instanceof Date) return v
  if (typeof v === 'number') return fromExcelSerial(v)
  if (typeof v === 'string') {
    const t = v.trim()
    if (/^-?\d+(\.\d+)?$/.test(t)) return fromExcelSerial(Number(t))
    const d = new Date(t.replace(/\//g, '-'))
    if (!isNaN(d.getTime())) return d
  }
  throw new VbaError(`类型不匹配：无法把 "${toStr(v)}" 当作日期`, 13)
}

function toNum(v: any): number {
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? -1 : 0
  if (v instanceof Date) return excelSerial(v)
  if (v == null) return 0
  if (v && v.__vbaRange) { const x = v.vget('value'); return toNum(x) }
  const s = String(v).trim()
  if (s === '') return 0
  const n = Number(s)
  if (isNaN(n)) throw new VbaError(`类型不匹配：无法把 "${s}" 当作数字`, 13)
  return n
}
function toStr(v: any): string {
  if (v == null) return ''
  if (typeof v === 'number') return String(v)
  if (typeof v === 'boolean') return v ? 'True' : 'False'
  if (v instanceof Date) return v.toString()
  if (v && v.__vbaArray) {
    // Variant 数组直接转字符串没有意义，按元素拼接
    return v.data.map(toStr).join('')
  }
  return String(v)
}
function truthy(v: any): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (v == null) return false
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'true') return true
    if (s === 'false' || s === '') return false
    const n = Number(s)
    if (!isNaN(n)) return n !== 0
    return true
  }
  return true
}
function vbaFormatDateTime(d: Date, fmt: string): string {
  // 逐 token 替换；m 在 h 之后按“分钟”解释（hh:mm:ss），否则按“月”解释
  const hasHour = /h/i.test(fmt)
  const parts: string[] = []
  let i = 0
  const lower = fmt.toLowerCase()
  while (i < fmt.length) {
    const rest = lower.slice(i)
    let m: RegExpExecArray | null = null
    if ((m = /^yyyy/.exec(rest))) parts.push(String(d.getFullYear()))
    else if ((m = /^yy/.exec(rest))) parts.push(String(d.getFullYear()).slice(-2))
    else if ((m = /^mmmm/.exec(rest))) parts.push(['January','February','March','April','May','June','July','August','September','October','November','December'][d.getMonth()])
    else if ((m = /^mmm/.exec(rest))) parts.push(['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()])
    else if ((m = /^mm/.exec(rest))) {
      const before = lower.slice(0, i)
      const minute = hasHour && /h/i.test(before) && !/yyyy|dd/i.test(lower.slice(i + 2, i + 4)) ? true : (hasHour && /h/i.test(before))
      parts.push(minute ? pad2(d.getMinutes()) : pad2(d.getMonth() + 1))
    }
    else if ((m = /^m/.exec(rest))) {
      const before = lower.slice(0, i)
      const minute = hasHour && /h/i.test(before)
      parts.push(minute ? String(d.getMinutes()) : String(d.getMonth() + 1))
    }
    else if ((m = /^dd/.exec(rest))) parts.push(pad2(d.getDate()))
    else if ((m = /^d/.exec(rest))) parts.push(String(d.getDate()))
    else if ((m = /^hh/.exec(rest))) parts.push(pad2(d.getHours()))
    else if ((m = /^h/.exec(rest))) parts.push(String(d.getHours()))
    else if ((m = /^nn/.exec(rest))) parts.push(pad2(d.getMinutes()))
    else if ((m = /^n/.exec(rest))) parts.push(String(d.getMinutes()))
    else if ((m = /^ss/.exec(rest))) parts.push(pad2(d.getSeconds()))
    else if ((m = /^s/.exec(rest))) parts.push(String(d.getSeconds()))
    else if ((m = /^am\/pm/.exec(rest))) parts.push(d.getHours() < 12 ? 'AM' : 'PM')
    else if ((m = /^ampm/.exec(rest))) parts.push(d.getHours() < 12 ? 'AM' : 'PM')
    else if ((m = /^q/.exec(rest))) parts.push(String(Math.floor(d.getMonth() / 3) + 1))
    else if ((m = /^ww/.exec(rest))) parts.push(String(Math.ceil(((d.getTime() - new Date(d.getFullYear(), 0, 1).getTime()) / 86400000 + 1) / 7)))
    if (m) { i += m[0].length; continue }
    parts.push(fmt[i])
    i++
  }
  return parts.join('')
}

// VBA 数组（带下界/上界，多维）
class VbaArray {
  __vbaArray = true
  dims: { lo: number; hi: number }[]
  data: any[]
  constructor(dims: { lo: number; hi: number }[], data?: any[]) {
    this.dims = dims
    let total = 1
    for (const d of dims) total *= Math.max(0, d.hi - d.lo + 1)
    if (data && data.length === total) this.data = data
    else this.data = new Array(Math.max(0, total)).fill('')
  }
  private offset(idx: number[]): number {
    if (idx.length !== this.dims.length) throw new VbaError(`数组下标数量不匹配（需要 ${this.dims.length} 个）`, 9)
    let off = 0
    for (let i = 0; i < this.dims.length; i++) {
      const d = this.dims[i]
      const k = idx[i]
      if (!Number.isFinite(k) || k < d.lo || k > d.hi) throw new VbaError(`下标越界: ${k}`, 9)
      off = off * (d.hi - d.lo + 1) + (k - d.lo)
    }
    return off
  }
  get(idx: number[]): any { return this.data[this.offset(idx)] }
  set(idx: number[], v: any): void { this.data[this.offset(idx)] = v }
  ubound(dim = 1): number {
    const d = this.dims[dim - 1]
    if (!d) throw new VbaError('数组维数超出范围', 9)
    return d.hi
  }
  lbound(dim = 1): number {
    const d = this.dims[dim - 1]
    if (!d) throw new VbaError('数组维数超出范围', 9)
    return d.lo
  }
  toNested(): any {
    if (this.dims.length === 1) return this.flat1D()
    const walk = (level: number, base: number): any[] => {
      const d = this.dims[level]
      const out: any[] = []
      for (let k = d.lo; k <= d.hi; k++) {
        if (level === this.dims.length - 1) out.push(this.data[base + (k - d.lo)])
        else out.push(walk(level + 1, base + (k - d.lo) * this.dims.slice(level + 1).reduce((a, x) => a * Math.max(0, x.hi - x.lo + 1), 1)))
      }
      return out
    }
    return walk(0, 0)
  }
  flat1D(): any[] {
    if (this.dims.length === 1) {
      const out: any[] = []
      const d = this.dims[0]
      for (let k = d.lo; k <= d.hi; k++) out.push(this.get([k]))
      return out
    }
    return this.data.slice()
  }
  *[Symbol.iterator]() { for (const v of this.data) yield v }
  static from1D(arr: any[], base = 0): VbaArray {
    const dims = arr.length ? [{ lo: base, hi: base + arr.length - 1 }] : [{ lo: base, hi: base - 1 }]
    return new VbaArray(dims, arr.slice())
  }
  static from2D(rows: any[][], base = 1): VbaArray {
    const nr = rows.length
    const nc = nr ? rows[0].length : 0
    const dims = [{ lo: base, hi: base + nr - 1 }, { lo: base, hi: base + nc - 1 }]
    const data: any[] = []
    for (const r of rows) for (const v of r) data.push(v)
    return new VbaArray(dims, data)
  }
  static vector(vals: any[]): VbaArray {
    return this.from1D(vals.length ? vals : [], 1)
  }
  to2D(): any[][] {
    if (this.dims.length === 1) {
      return [this.flat1D()]
    }
    const rows: any[][] = []
    const d0 = this.dims[0]
    const d1 = this.dims[1]
    const stride = Math.max(0, d1.hi - d1.lo + 1)
    for (let r = 0; r <= d0.hi - d0.lo; r++) {
      const row: any[] = []
      for (let c = 0; c <= d1.hi - d1.lo; c++) row.push(this.data[r * stride + c])
      rows.push(row)
    }
    return rows
  }
}

function uboundOf(v: any, dim = 1): number {
  if (v && v.__vbaArray) return v.ubound(dim)
  if (Array.isArray(v)) {
    if (dim === 1) return v.length - 1
    if (Array.isArray(v[0])) return (v[0] as any[]).length - 1
    throw new VbaError('数组维数超出范围', 9)
  }
  throw new VbaError('需要数组参数', 13)
}
function lboundOf(v: any, dim = 1): number {
  if (v && v.__vbaArray) return v.lbound(dim)
  if (Array.isArray(v)) {
    if (dim === 1) return 0
    if (dim === 2 && Array.isArray(v[0])) return 0
    return 0
  }
  throw new VbaError('需要数组参数', 13)
}

// 作用域：支持 ByRef 引用箱
function varKey(name: string): string {
  return name.toLowerCase().replace(/[$%]$/, '')
}

class Scope {
  map = new Map<string, any>()
  constructor(public parent: Scope | null = null) {}
  private find(name: string): Scope | null {
    const l = varKey(name)
    if (this.map.has(l)) return this
    return this.parent ? this.parent.find(l) : null
  }
  has(name: string): boolean { return this.find(name) !== null }
  raw(name: string): any {
    const s = this.find(name)
    if (!s) return undefined
    return s.map.get(varKey(name))
  }
  get(name: string): any {
    const v = this.raw(name)
    if (v && v.__vbaRef) return v.get()
    return v
  }
  set(name: string, v: any) {
    const l = varKey(name)
    const s = this.find(l)
    if (s) {
      const cur = s.map.get(l)
      if (cur && cur.__vbaRef) { cur.set(v); return }
      s.map.set(l, v)
      return
    }
    this.map.set(l, v)
  }
  declare(name: string, v: any) { this.map.set(varKey(name), v) }
  declareRef(name: string, ref: any) { this.map.set(varKey(name), ref) }
  refFor(name: string): any {
    const l = varKey(name)
    if (this.find(l)) {
      return {
        __vbaRef: true,
        get: () => this.get(l),
        set: (v: any) => this.set(l, v),
      }
    }
    return null
  }
}

function makeRef(get: () => any, set: (v: any) => void): any {
  return { __vbaRef: true, get, set }
}

// 颜色/样式转换
function rgbToHex(n: any): string {
  if (typeof n === 'string') {
    const s = n.trim()
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase()
    if (/^#[0-9a-f]{3}$/i.test(s)) return ('#' + s[1]+s[1]+s[2]+s[2]+s[3]+s[3]).toLowerCase()
    if (/^\d+$/.test(s)) n = Number(s)
    else return ''
  }
  const num = Number(n)
  if (!isFinite(num) || num < 0) return ''
  const r = num & 0xff, g = (num >> 8) & 0xff, b = (num >> 16) & 0xff
  const h = (x: number) => x.toString(16).padStart(2, '0')
  return `#${h(r)}${h(g)}${h(b)}`
}
function hexToRgb(hex: any): number {
  if (typeof hex === 'number') return hex
  const s = String(hex || '').trim()
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(s)
  if (!m) return 0
  const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16)
  return r | (g << 8) | (b << 16)
}
function paletteColor(idx: any): string {
  const n = toNum(idx)
  if (n === -4142) return ''
  if (n === -4105) return '#000000'
  return PALETTE[Math.max(0, n - 1)] || '#000000'
}
function colorIndexFromHex(hex: string): number {
  const l = String(hex || '').toLowerCase()
  const i = PALETTE.indexOf(l)
  return i >= 0 ? i + 1 : 0
}

// 单元格值转换：字符串 ↔ VBA 值。保留前导零（股票代码等）
function parseCellValue(raw: string): any {
  if (raw === '') return ''
  const t = raw.trim()
  if (t === 'TRUE' || t === 'FALSE') return t === 'TRUE'
  if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(t)) {
    const n = Number(t)
    if (isFinite(n)) return n
  }
  return raw
}
function serializeCellValue(v: any): string {
  if (v == null) return ''
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  if (v instanceof Date) return String(excelSerial(v))
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  if (v && v.__vbaRange) return serializeCellValue(v.vget('value'))
  if (v && v.__vbaArray) return serializeCellValue(v.data[0])
  return String(v)
}
function parseCellCol(col: string): number {
  let n = 0
  for (const ch of col.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}
function colToName(c: number): string {
  let s = ''
  let n = c
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}
function a1Ref(r: number, c: number, absR = false, absC = false): string {
  return `${absC ? '$' : ''}${colToName(c)}${absR ? '$' : ''}${r}`
}
interface CellRect { sheet: string; r1: number; c1: number; r2: number; c2: number }
function normRect(x: CellRect): CellRect {
  return { sheet: x.sheet, r1: Math.min(x.r1, x.r2), c1: Math.min(x.c1, x.c2), r2: Math.max(x.r1, x.r2), c2: Math.max(x.c1, x.c2) }
}
function parseA1Part(s: string, sheet: string): CellRect | null {
  const t = s.trim().replace(/\s+/g, '')
  // 整行 1:3
  let m = /^\$?(\d+):\$?(\d+)$/.exec(t)
  if (m) return { sheet, r1: parseInt(m[1], 10), r2: parseInt(m[2], 10), c1: 1, c2: 0 }
  // 整列 A:C
  m = /^\$?([A-Za-z]+):\$?([A-Za-z]+)$/.exec(t)
  if (m) return { sheet, r1: 1, r2: 0, c1: parseCellCol(m[1]), c2: parseCellCol(m[2]) }
  m = /^\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?$/.exec(t)
  if (!m) return null
  const c1 = parseCellCol(m[1]), r1 = parseInt(m[2], 10)
  const c2 = m[3] ? parseCellCol(m[3]) : c1, r2 = m[4] ? parseInt(m[4], 10) : r1
  return normRect({ sheet, r1, c1, r2, c2 })
}

// 命名参数读取
function isNamedArg(a: any): boolean { return !!(a && typeof a === 'object' && a.__vbaNamed) }
function getArg(args: any[], pos: number, names: string | string[]): any {
  const nm = (Array.isArray(names) ? names : [names]).map(x => x.toLowerCase())
  for (const a of args) if (isNamedArg(a) && nm.includes(a.__vbaNamed)) return a.value
  let idx = 0
  for (const a of args) {
    if (isNamedArg(a)) continue
    if (idx === pos) return a
    idx++
  }
  return undefined
}
function hasNamedArg(args: any[], names: string | string[]): boolean {
  const nm = (Array.isArray(names) ? names : [names]).map(x => x.toLowerCase())
  return args.some(a => isNamedArg(a) && nm.includes(a.__vbaNamed))
}

// 可调用对象（既可用 x(...) 调用，又有属性 .Count 等）
function callable(fn: (...args: any[]) => any, vget?: (name: string) => any, vset?: (name: string, v: any) => boolean): any {
  const f: any = fn
  if (vget) f.vget = vget
  if (vset) f.vset = vset
  return f
}

// 文件路径工具
function toPosixPath(p: string): string {
  let s = String(p || '').replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(s)) s = s.slice(2)
  return s
}
function baseName(p: string): string {
  const s = toPosixPath(p).replace(/\/+$/, '')
  const i = s.lastIndexOf('/')
  return i >= 0 ? s.slice(i + 1) : s
}
function dirName(p: string): string {
  const s = toPosixPath(p).replace(/\/+$/, '')
  const i = s.lastIndexOf('/')
  if (i < 0) return ''
  if (i === 0) return '/'
  return s.slice(0, i)
}
function decodeAutoBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return bytesToText(bytes, 'utf-16le')
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return bytesToText(bytes, 'utf-8')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    try { return new TextDecoder('gb18030').decode(bytes) } catch { return new TextDecoder('utf-8').decode(bytes) }
  }
}

// ---------------- COM / 文件对象 ----------------

function makeDict(): any {
  const m = new Map<string, any>()
  let compareMode = 0
  const norm = (k: any) => compareMode === 1 ? String(k).toLowerCase() : String(k)
  const itemGet = (k: any) => {
    const kk = norm(k)
    if (!m.has(kk)) throw new VbaError(`字典中不存在键 "${String(k)}"`, 32811)
    return m.get(kk)
  }
  const itemSet = (k: any, v: any) => { m.set(norm(k), v) }
  const itemFn: any = (k: any) => itemGet(k)
  itemFn.itemSet = itemSet
  itemFn.itemGet = itemGet
  return {
    __typeName: 'Dictionary',
    itemGet, itemSet,
    [Symbol.iterator]() { return m.keys() },
    vget(name: string) {
      if (name === 'count') return m.size
      if (name === 'keys') return Array.from(m.keys())
      if (name === 'items') return Array.from(m.values())
      if (name === 'comparemode') return compareMode
      if (name === 'exists') return (k: any) => m.has(norm(k))
      if (name === 'add') return (k: any, v: any) => {
        const kk = norm(k)
        if (m.has(kk)) throw new VbaError(`键已存在: ${String(k)}`, 457)
        m.set(kk, v)
      }
      if (name === 'remove') return (k: any) => {
        const kk = norm(k)
        if (!m.has(kk)) throw new VbaError(`键不存在: ${String(k)}`, 32811)
        m.delete(kk)
      }
      if (name === 'removeall') return () => { m.clear() }
      if (name === 'item') return itemFn
      return undefined
    },
    vset(name: string, v: any) {
      if (name === 'comparemode') { compareMode = Number(v) ? 1 : 0; return true }
      if (name === 'item') return false
      return false
    },
  }
}

function makeCollection(): any {
  const items: { key?: string; val: any }[] = []
  const findIndex = (k: any): number => {
    if (typeof k === 'number') {
      const i = Math.trunc(k) - 1
      if (i < 0 || i >= items.length) throw new VbaError(`集合下标无效: ${k}`, 9)
      return i
    }
    const ks = String(k).toLowerCase()
    const i = items.findIndex(x => x.key !== undefined && x.key.toLowerCase() === ks)
    if (i < 0) throw new VbaError(`集合中不存在键: ${String(k)}`, 5)
    return i
  }
  const itemGet = (k: any) => items[findIndex(k)].val
  return {
    __typeName: 'Collection',
    itemGet,
    [Symbol.iterator]() { return items.map(x => x.val)[Symbol.iterator]() },
    vget(name: string) {
      if (name === 'count') return items.length
      if (name === 'add') return (val: any, key?: any, before?: any, after?: any) => {
        const entry: { key?: string; val: any } = { val }
        if (key !== undefined && key !== null && key !== '') {
          const ks = String(key).toLowerCase()
          if (items.some(x => x.key !== undefined && x.key.toLowerCase() === ks)) throw new VbaError(`键已存在: ${String(key)}`, 457)
          entry.key = String(key)
        }
        if (before !== undefined) items.splice(findIndex(before), 0, entry)
        else if (after !== undefined) items.splice(findIndex(after) + 1, 0, entry)
        else items.push(entry)
        return val
      }
      if (name === 'item') return (k: any) => itemGet(k)
      if (name === 'remove') return (k: any) => { items.splice(findIndex(k), 1) }
      return undefined
    },
  }
}

function bytesFromAny(v: any): Uint8Array {
  if (v instanceof Uint8Array) return v
  if (typeof v === 'string') return new TextEncoder().encode(v)
  if (Array.isArray(v)) return new Uint8Array(v.map(x => Number(x) & 0xff))
  if (v && v.__vbaArray) return new Uint8Array(v.data.map((x: any) => Number(x) & 0xff))
  if (v && v.__vbaRange) return bytesFromAny(v.vget('value'))
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  return new Uint8Array()
}

function makeHttp(it: Interp): any {
  const h: any = {
    _method: 'GET', _url: '', _headers: {} as Record<string, string>,
    status: 0, statusText: '', responseBytes: new Uint8Array(), headers: {} as Record<string, string>,
    _lastError: '',
    settimeouts: () => {},
    setoption: () => {},
    setproxy: () => {},
    waitforresponse: () => true,
    abort: () => {},
    open: (m: any, u: any, _async?: any, _user?: any, _pass?: any) => { h._method = String(m || 'GET'); h._url = String(u); h.status = 0; h.statusText = ''; h.responseBytes = new Uint8Array(); h.headers = {} },
    setrequestheader: (k: any, v: any) => { h._headers[String(k)] = String(v) },
    send: async (bodyArg?: any) => {
      try {
        if (!h._url) throw new VbaError('URL 为空', 5)
        let body: Uint8Array | null = null
        if (bodyArg !== undefined && bodyArg !== null && bodyArg !== '') {
          if (typeof bodyArg === 'string') body = new TextEncoder().encode(bodyArg)
          else body = bytesFromAny(bodyArg)
        }
        const res = await vbaBridgeHttp({ method: h._method, url: h._url, headers: h._headers, body })
        if (res.error) throw new VbaError('网络请求失败：' + res.error, 5)
        h.status = res.status
        h.statusText = res.statusText || String(res.status)
        h.headers = res.headers || {}
        h.responseBytes = res.body || new Uint8Array()
      } catch (e: any) {
        if (e instanceof VbaError) throw e
        throw new VbaError('网络请求失败：' + (e && e.message ? e.message : String(e)), 5)
      }
    },
    getresponseheader: (k: any) => {
      const kl = String(k || '').toLowerCase()
      return h.headers[kl] || ''
    },
    getallresponseheaders: () => Object.entries(h.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n'),
    vget(name: string) {
      if (name === 'status') return h.status
      if (name === 'statustext') return h.statusText
      if (name === 'responsebody') {
        // 返回 Variant()/Byte() 数组（0 基），供 ADODB.Stream.Write 等使用
        const arr = Array.from(h.responseBytes)
        return arr
      }
      if (name === 'responsetext') {
        let cs = 'utf-8'
        const ct = String(h.headers['content-type'] || '')
        const m = /charset=([^;\s]+)/i.exec(ct)
        if (m) cs = m[1].replace(/["']/g, '')
        try { return new TextDecoder(cs === 'gb2312' ? 'gb18030' : cs).decode(h.responseBytes) }
        catch { return bytesToText(h.responseBytes, 'utf-8') }
      }
      if (name === 'readystate') return h.status ? 4 : 0
      if (name === 'settimeouts') return h.settimeouts
      if (name === 'setoption') return h.setoption
      if (name === 'setproxy') return h.setproxy
      if (name === 'waitforresponse') return h.waitforresponse
      if (name === 'abort') return h.abort
      if (name === 'open') return h.open
      if (name === 'setrequestheader') return h.setrequestheader
      if (name === 'send') return h.send
      if (name === 'getresponseheader') return h.getresponseheader
      if (name === 'getallresponseheaders') return h.getallresponseheaders
      return undefined
    },
    vset(name: string, v: any) {
      if (name === 'onreadystatechange') return true
      if (name === 'responsebody' || name === 'responsetext') return true
      return false
    },
  }
  return h
}

function makeStream(it: Interp): any {
  const st: any = {
    typ: 1, pos: 0, charset: '', bytes: new Uint8Array(),
    open: () => {},
    close: () => {},
    flush: () => {},
    write: async (b: any) => {
      if (typeof b === 'string') {
        const enc = st.charset || 'utf-8'
        const encBytes = await encodeTextWithBridge(b, enc)
        st.bytes = encBytes
      } else {
        st.bytes = bytesFromAny(b)
      }
      st.pos = 0
    },
    writetext: async (s: any, opt?: any) => {
      const enc = st.charset || 'utf-8'
      st.bytes = await encodeTextWithBridge(toStr(s), enc)
      if (Number(opt) === 1) {
        const sep = new Uint8Array(await encodeTextWithBridge('\r\n', enc))
        const merged = new Uint8Array(st.bytes.length + sep.length)
        merged.set(st.bytes); merged.set(sep, st.bytes.length)
        st.bytes = merged
      }
      st.pos = st.bytes.length
    },
    loadfromfile: async (path: any) => {
      const res = await vbaBridgeFs({ op: 'read', path: it.resolvePath(String(path)) })
      if (!res.ok || !res.data) throw new VbaError(`无法读取文件: ${String(path)} ${res.error || ''}`, 53)
      st.bytes = b64ToBytes(res.data)
      st.pos = 0
    },
    savetofile: async (path: any, options?: any) => {
      const p = it.resolvePath(String(path))
      if (Number(options) !== 2) {
        const ex = await vbaBridgeFs({ op: 'exists', path: p })
        if (ex.exists) throw new VbaError(`文件已存在: ${String(path)}`, 3004)
      }
      const res = await vbaBridgeFs({ op: 'write', path: p, data: bytesToB64(st.bytes) })
      if (!res.ok) throw new VbaError(`保存文件失败: ${res.error || ''}`, 5)
    },
    readtext: (charsetArg?: any) => {
      const cs = charsetArg ? String(charsetArg) : (st.charset || 'utf-8')
      const text = bytesToText(st.bytes, cs)
      let out = text
      if (st.pos > 0) out = text.slice(st.pos)
      st.pos = st.bytes.length
      return out
    },
    readall: () => st.typ === 2 ? bytesToText(st.bytes, st.charset || 'utf-8') : st.bytes.slice(),
    read: (num?: any) => {
      const n = num === undefined ? st.bytes.length - st.pos : Number(num)
      const out = st.bytes.slice(st.pos, st.pos + Math.max(0, n))
      st.pos += out.length
      return out
    },
    copyto: (dest: any, num?: any) => {
      const n = num === undefined ? st.bytes.length - st.pos : Number(num)
      const chunk = st.bytes.slice(st.pos, st.pos + Math.max(0, n))
      st.pos += chunk.length
      if (dest && typeof dest.write === 'function') return dest.write(bytesToB64(chunk))
      return undefined
    },
    vget(name: string) {
      if (name === 'position') return st.pos
      if (name === 'type') return st.typ
      if (name === 'charset') return st.charset
      if (name === 'size') return st.typ === 2 ? bytesToText(st.bytes, st.charset || 'utf-8').length : st.bytes.length
      if (name === 'eos') return st.pos >= st.bytes.length
      if (name === 'state') return 1
      if (name === 'lineseparator') return -1
      if (name === 'open') return st.open
      if (name === 'close') return st.close
      if (name === 'flush') return st.flush
      if (name === 'write') return st.write
      if (name === 'writetext') return st.writetext
      if (name === 'readtext') return st.readtext()
      if (name === 'readall') return st.readall()
      if (name === 'read') return st.read
      if (name === 'loadfromfile') return st.loadfromfile
      if (name === 'savetofile') return st.savetofile
      if (name === 'copyto') return st.copyto
      if (name === 'cancel') return () => {}
      return undefined
    },
    vset(name: string, v: any) {
      if (name === 'position') { st.pos = Math.max(0, Number(v) || 0); return true }
      if (name === 'type') { st.typ = Number(v) || 1; return true }
      if (name === 'charset') { st.charset = String(v || ''); return true }
      if (name === 'lineseparator') return true
      return false
    },
  }
  return st
}

// FSO TextStream
function makeFsoStream(it: Interp, path: string, mode: 'read' | 'write' | 'append', encoding: string, text: string): any {
  let buf = text
  let pos = 0
  let dirty = false
  const flush = async () => {
    if (!dirty) return
    const res = encoding === 'utf-16le'
      ? await vbaBridgeFs({ op: 'write', path, data: bytesToB64(await encodeTextWithBridge(buf, 'utf-16le')) })
      : await vbaBridgeFs({ op: 'writeText', path, content: buf, encoding })
    if (!res.ok) throw new VbaError(`写入失败: ${res.error || ''}`, 5)
    dirty = false
  }
  const writeStr = async (s: string) => {
    if (mode === 'read') throw new VbaError('文件以只读方式打开', 5)
    buf = buf.slice(0, pos) + s + buf.slice(pos)
    pos += s.length
    dirty = true
    await flush()
  }
  const obj: any = {
    __typeName: 'TextStream',
    vget(name: string) {
      if (name === 'atendofstream') return pos >= buf.length
      if (name === 'line') return buf.slice(0, pos).split('\n').length
      if (name === 'column') { const i = buf.lastIndexOf('\n', pos - 1); return pos - i }
      if (name === 'path') return path
      if (name === 'readall') return () => { const r = buf.slice(pos); pos = buf.length; return r }
      if (name === 'readline') return () => {
        if (pos >= buf.length) return ''
        let end = buf.indexOf('\n', pos)
        let line: string
        if (end < 0) { line = buf.slice(pos); pos = buf.length }
        else { line = buf.slice(pos, end); pos = end + 1 }
        return line.replace(/\r$/, '')
      }
      if (name === 'read') return (n: any) => { const r = buf.slice(pos, pos + Math.max(0, Number(n) || 0)); pos += r.length; return r }
      if (name === 'write') return async (s: any) => { await writeStr(toStr(s)) }
      if (name === 'writeline') return async (s?: any) => { await writeStr(toStr(s) + '\r\n') }
      if (name === 'writeblanklines') return async (n: any) => { await writeStr('\r\n'.repeat(Math.max(0, Number(n) || 0))) }
      if (name === 'skip') return (n: any) => { pos = Math.min(buf.length, pos + Math.max(0, Number(n) || 0)) }
      if (name === 'skipline') return () => { const end = buf.indexOf('\n', pos); pos = end < 0 ? buf.length : end + 1 }
      if (name === 'close') return async () => { await flush() }
      return undefined
    },
  }
  return obj
}

function makeFileObj(it: Interp, path: string, size: number, modTime: number): any {
  return {
    __typeName: 'File',
    vget(name: string) {
      if (name === 'name' || name === 'shortname') return baseName(path)
      if (name === 'path' || name === 'shortpath') return path
      if (name === 'size') return size
      if (name === 'datelastmodified' || name === 'datemodified' || name === 'datecreated') return new Date(modTime || Date.now())
      if (name === 'type') return 1
      if (name === 'parentfolder') return dirName(path) || '/'
      if (name === 'attributes') return 0
      if (name === 'delete') return async (_force?: any) => {
        const res = await vbaBridgeFs({ op: 'delete', path })
        if (!res.ok) throw new VbaError(`删除失败: ${res.error || ''}`, 53)
      }
      if (name === 'copy') return async (dst: any, overwrite?: any) => {
        const d = it.resolvePath(String(dst))
        if (overwrite === false || overwrite === 0) {
          const ex = await vbaBridgeFs({ op: 'exists', path: d })
          if (ex.exists) throw new VbaError(`目标已存在: ${String(dst)}`, 58)
        }
        const res = await vbaBridgeFs({ op: 'copy', path, path2: d })
        if (!res.ok) throw new VbaError(`复制失败: ${res.error || ''}`, 53)
      }
      if (name === 'move') return async (dst: any) => {
        const d = it.resolvePath(String(dst))
        let target = d
        if (d.endsWith('/')) target = d + baseName(path)
        const res = await vbaBridgeFs({ op: 'move', path, path2: target })
        if (!res.ok) throw new VbaError(`移动失败: ${res.error || ''}`, 53)
      }
      if (name === 'openastextstream') return async (mode?: any, format?: any) => it.openFsoTextFile(path, Number(mode ?? 1), 0, Number(format ?? 0))
      return undefined
    },
  }
}

function makeFolderObj(it: Interp, path: string, entries: { name: string; isDir: boolean; size: number; modTime: number }[], modTime: number): any {
  const files = entries.filter(e => !e.isDir).map(e => makeFileObj(it, (path === '/' ? '' : path) + '/' + e.name, e.size, e.modTime))
  const folders = entries.filter(e => e.isDir).map(e => makeFolderObjLazy(it, (path === '/' ? '' : path) + '/' + e.name, e.modTime))
  const filesColl = callable((k: any) => typeof k === 'number' ? files[Math.trunc(k) - 1] : files.find(f => String(f.vget('name')).toLowerCase() === String(k).toLowerCase()), (n: string) => n === 'count' ? files.length : undefined)
  const foldersColl = callable((k: any) => typeof k === 'number' ? folders[Math.trunc(k) - 1] : folders.find(f => String(f.vget('name')).toLowerCase() === String(k).toLowerCase()), (n: string) => n === 'count' ? folders.length : undefined)
  return {
    __typeName: 'Folder',
    vget(name: string) {
      if (name === 'name' || name === 'shortname') return baseName(path)
      if (name === 'path' || name === 'shortpath') return path
      if (name === 'files') return filesColl
      if (name === 'subfolders') return foldersColl
      if (name === 'datecreated' || name === 'datemodified' || name === 'datelastmodified') return new Date(modTime || Date.now())
      if (name === 'parentfolder') return dirName(path) || '/'
      if (name === 'size') return entries.reduce((a, e) => a + (e.isDir ? 0 : e.size), 0)
      if (name === 'delete') return async (force?: any) => {
        const res = await vbaBridgeFs({ op: 'delete', path, recursive: !!force })
        if (!res.ok) throw new VbaError(`删除失败: ${res.error || ''}`, 75)
      }
      if (name === 'copy') return async (dst: any, overwrite?: any) => {
        const res = await vbaBridgeFs({ op: 'copy', path, path2: it.resolvePath(String(dst)), recursive: true })
        if (!res.ok) throw new VbaError(`复制失败: ${res.error || ''}`, 5)
      }
      if (name === 'move') return async (dst: any) => {
        const res = await vbaBridgeFs({ op: 'move', path, path2: it.resolvePath(String(dst)) })
        if (!res.ok) throw new VbaError(`移动失败: ${res.error || ''}`, 5)
      }
      return undefined
    },
  }
}

function makeFolderObjLazy(it: Interp, path: string, modTime: number): any {
  return {
    __typeName: 'Folder',
    vget(name: string) {
      if (name === 'name') return baseName(path)
      if (name === 'path') return path
      if (name === 'datecreated' || name === 'datemodified' || name === 'datelastmodified') return new Date(modTime || Date.now())
      if (name === 'parentfolder') return dirName(path) || '/'
      if (name === 'delete') return async (force?: any) => {
        const res = await vbaBridgeFs({ op: 'delete', path, recursive: !!force })
        if (!res.ok) throw new VbaError(`删除失败: ${res.error || ''}`, 75)
      }
      if (name === 'files' || name === 'subfolders' || name === 'size') {
        return async () => { const f = await it.getFolderObj(path); const v = f.vget(name); return typeof v === 'function' ? v() : v }
      }
      return undefined
    },
  }
}

function makeFso(it: Interp): any {
  return {
    __typeName: 'FileSystemObject',
    vget(name: string) {
      if (name === 'fileexists') return async (p: any) => {
        const res = await vbaBridgeFs({ op: 'stat', path: it.resolvePath(String(p)) })
        return !!(res.ok && res.exists && !res.isDir)
      }
      if (name === 'folderexists') return async (p: any) => {
        const res = await vbaBridgeFs({ op: 'stat', path: it.resolvePath(String(p)) })
        return !!(res.ok && res.exists && res.isDir)
      }
      if (name === 'createfolder') return async (p: any) => {
        const rp = it.resolvePath(String(p))
        const ex = await vbaBridgeFs({ op: 'stat', path: rp })
        if (ex.exists) throw new VbaError(`文件夹已存在: ${String(p)}`, 58)
        const res = await vbaBridgeFs({ op: 'mkdir', path: rp })
        if (!res.ok) throw new VbaError(`创建文件夹失败: ${res.error || ''}`, 76)
        return it.getFolderObj(rp)
      }
      if (name === 'deletefile') return async (p: any, _force?: any) => {
        const res = await vbaBridgeFs({ op: 'delete', path: it.resolvePath(String(p)) })
        if (!res.ok) throw new VbaError(`删除失败: ${res.error || ''}`, 53)
      }
      if (name === 'deletefolder') return async (p: any, force?: any) => {
        const res = await vbaBridgeFs({ op: 'delete', path: it.resolvePath(String(p)), recursive: !!force })
        if (!res.ok) throw new VbaError(`删除失败: ${res.error || ''}`, 75)
      }
      if (name === 'copyfile') return async (src: any, dst: any, overwrite?: any) => {
        const sp = it.resolvePath(String(src)), dp = it.resolvePath(String(dst))
        let target = dp
        if (dp.endsWith('/')) target = dp + baseName(sp)
        if (overwrite === false || overwrite === 0) {
          const ex = await vbaBridgeFs({ op: 'exists', path: target })
          if (ex.exists) throw new VbaError(`目标已存在: ${String(dst)}`, 58)
        }
        const res = await vbaBridgeFs({ op: 'copy', path: sp, path2: target })
        if (!res.ok) throw new VbaError(`复制失败: ${res.error || ''}`, 53)
      }
      if (name === 'movefile') return async (src: any, dst: any) => {
        const res = await vbaBridgeFs({ op: 'move', path: it.resolvePath(String(src)), path2: it.resolvePath(String(dst)) })
        if (!res.ok) throw new VbaError(`移动失败: ${res.error || ''}`, 53)
      }
      if (name === 'getfile') return async (p: any) => {
        const rp = it.resolvePath(String(p))
        const res = await vbaBridgeFs({ op: 'stat', path: rp })
        if (!res.ok || !res.exists || res.isDir) throw new VbaError(`找不到文件: ${String(p)}`, 53)
        return makeFileObj(it, rp, res.size || 0, res.modTime || 0)
      }
      if (name === 'getfolder') return async (p: any) => it.getFolderObj(it.resolvePath(String(p)))
      if (name === 'createtextfile') return async (p: any, overwrite?: any, unicode?: any) => it.createFsoTextFile(String(p), overwrite !== false && overwrite !== 0, !!unicode)
      if (name === 'opentextfile') return async (p: any, iomode?: any, create?: any, format?: any) => it.openFsoTextFile(String(p), Number(iomode ?? 1), create ? 1 : 0, Number(format ?? 0))
      if (name === 'buildpath') return (p: any, n: any) => {
        const a = String(p || '').replace(/\/+$/, '')
        return a + '/' + String(n || '')
      }
      if (name === 'getbasename') return (p: any) => baseName(String(p)).replace(/\.[^.]*$/, '')
      if (name === 'getfilename') return (p: any) => baseName(String(p))
      if (name === 'getextensionname') return (p: any) => { const b = baseName(String(p)); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1) : '' }
      if (name === 'getparentfoldername') return (p: any) => dirName(String(p))
      if (name === 'getabsolutepathname') return (p: any) => it.resolvePath(String(p))
      if (name === 'gettempname') return () => `sam${Math.random().toString(36).slice(2, 10)}.tmp`
      if (name === 'driveexists') return async (p: any) => { const res = await vbaBridgeFs({ op: 'exists', path: String(p) }); return !!res.exists }
      return undefined
    },
  }
}

// ---------------- Excel 对象模型 ----------------

const STYLE_KEYS = ['bold', 'italic', 'under', 'strike', 'color', 'bg', 'fontSize', 'fontFamily', 'align', 'valign', 'wrap', 'border', 'borderColor', 'fmt', 'valid', 'mergeRange', 'hiddenBy']

function shiftFormula(f: string, dr: number, dc: number): string {
  return f.replace(/(\$?)([A-Za-z]{1,3})(\$?)(\d+)/g, (m, a, col, b, row) => {
    if (col.length > 2) return m
    let c = parseCellCol(col)
    let r = parseInt(row, 10)
    if (!a) c += dc
    if (!b) r += dr
    if (c < 1 || r < 1 || c > 16384 || r > 1048576) return m
    return `${a}${colToName(c)}${b}${r}`
  })
}

function makeRange(it: Interp, rectIn: CellRect, areasIn?: CellRect[]): any {
  const R = normRect(rectIn)
  const sheet = R.sheet
  const areas = (areasIn && areasIn.length ? areasIn : [R]).map(normRect)
  const rects = () => (areas.length > 1 ? areas : [R])
  const single = R.r1 === R.r2 && R.c1 === R.c2
  const cellValue = (r: number, c: number) => it.getCellValue(sheet, r, c)
  const getValuesMatrix = (rc: CellRect): any[][] => {
    const rows: any[][] = []
    for (let r = rc.r1; r <= rc.r2; r++) {
      const row: any[] = []
      for (let c = rc.c1; c <= rc.c2; c++) row.push(it.getCellValue(sheet, r, c))
      rows.push(row)
    }
    return rows
  }
  const forEachCell = (cb: (r: number, c: number) => void) => {
    for (const rc of rects()) for (let r = rc.r1; r <= rc.r2; r++) for (let c = rc.c1; c <= rc.c2; c++) cb(r, c)
  }
  const patchAll = (patch: Record<string, any>) => forEachCell((r, c) => it.patchStyle(sheet, r, c, patch))
  const clearStyleAll = () => {
    const patch: Record<string, any> = {}
    for (const k of STYLE_KEYS) patch[k] = undefined
    patchAll(patch)
  }
  const setValueAt = (r: number, c: number, v: any) => {
    if (v && v.__vbaRange) { v = v.vget('value') }
    if (v instanceof Date) { it.setRawValue(sheet, r, c, String(excelSerial(v))); return }
    if (typeof v === 'string' && v.startsWith('=') && v.length > 1) { it.setFormula(sheet, r, c, v); return }
    it.setRawValue(sheet, r, c, serializeCellValue(v))
  }
  const writeValue = (v: any) => {
    // Range 赋值：str / number 填满；VbaArray / 二维数组按行列写入；一维数组按行写入
    let matrix: any[][] | null = null
    if (v && v.__vbaRange) v = v.vget('value')
    if (v && v.__vbaArray) {
      const va: VbaArray = v
      if (va.dims.length === 1) {
        matrix = [va.flat1D()]
      } else {
        matrix = va.to2D()
      }
    } else if (Array.isArray(v)) {
      if (v.length && Array.isArray(v[0])) matrix = v
      else matrix = [v]
    }
    if (matrix) {
      for (const rc of rects()) {
        if (rc.r1 === rc.r2 && rc.c1 === rc.c2 && matrix.length === 1 && matrix[0].length === 1) {
          setValueAt(rc.r1, rc.c1, matrix[0][0]); continue
        }
        const isCol = rc.r1 !== rc.r2 && rc.c1 === rc.c2 && matrix.length === 1 && matrix[0].length > 1 && matrix[0].length === rc.r2 - rc.r1 + 1
        if (isCol) {
          for (let i = 0; i < matrix[0].length; i++) setValueAt(rc.r1 + i, rc.c1, matrix[0][i])
          continue
        }
        for (let r = 0; r < matrix.length && rc.r1 + r <= rc.r2; r++) {
          const row = matrix[r]
          for (let c = 0; c < row.length && rc.c1 + c <= rc.c2; c++) setValueAt(rc.r1 + r, rc.c1 + c, row[c])
        }
      }
      return
    }
    forEachCell((r, c) => setValueAt(r, c, v))
  }
  const getFormulaAt = (r: number, c: number) => it.getFormula(sheet, r, c)
  const setFormulaAll = (v: any) => {
    const apply = (r: number, c: number, val: any) => {
      let f = toStr(val)
      if (f && !f.startsWith('=')) f = '=' + f
      it.setFormula(sheet, r, c, f)
    }
    if (v && v.__vbaArray) {
      const mat = v.dims.length === 1 ? [v.flat1D()] : v.to2D()
      for (const rc of rects()) for (let r = 0; r < mat.length && rc.r1 + r <= rc.r2; r++) for (let c = 0; c < mat[r].length && rc.c1 + c <= rc.c2; c++) apply(rc.r1 + r, rc.c1 + c, mat[r][c])
      return
    }
    if (Array.isArray(v)) {
      const mat = v.length && Array.isArray(v[0]) ? v : [v]
      for (const rc of rects()) for (let r = 0; r < mat.length && rc.r1 + r <= rc.r2; r++) for (let c = 0; c < mat[r].length && rc.c1 + c <= rc.c2; c++) apply(rc.r1 + r, rc.c1 + c, mat[r][c])
      return
    }
    forEachCell((r, c) => apply(r, c, v))
  }

  // ---- 剪贴板（复制/粘贴）----
  const buildClip = (): any => {
    const cells: { value: string; formula: string; style: Record<string, any> }[][] = []
    for (const rc of rects()) {
      for (let r = rc.r1; r <= rc.r2; r++) {
        const row: any[] = []
        for (let c = rc.c1; c <= rc.c2; c++) {
          row.push({ value: it.getRaw(sheet, r, c), formula: it.getFormula(sheet, r, c), style: { ...it.getStyle(sheet, r, c) } })
        }
        cells.push(row)
      }
    }
    return { cells, cut: false, source: { sheet, rects: rects().map(x => ({ ...x })) } }
  }
  const pasteInto = (dstRects: CellRect[], mode: string, transpose: boolean) => {
    const clip = it.clipboard
    if (!clip) return
    let cells = clip.cells
    if (transpose) {
      const nr = cells.length, nc = cells[0]?.length || 0
      const out: any[][] = []
      for (let c = 0; c < nc; c++) { const row: any[] = []; for (let r = 0; r < nr; r++) row.push(cells[r][c]); out.push(row) }
      cells = out
    }
    const nr = cells.length, nc = cells[0]?.length || 0
    const wantValues = mode !== 'formats'
    const wantFormats = mode !== 'values'
    dstRects.forEach((rc, di) => {
      const dr0 = rc.r1, dc0 = rc.c1
      for (let r = 0; r < nr; r++) {
        for (let c = 0; c < nc; c++) {
          const rr = dr0 + r, cc = dc0 + c
          if (rr > 1048576 || cc > 16384) continue
          const src = cells[r][c]
          if (wantValues) {
            if (src.formula) {
              const srcRect = clip.source.rects[Math.min(di, clip.source.rects.length - 1)] || clip.source.rects[0]
              const f = shiftFormula(src.formula, rr - (srcRect.r1 + r), cc - (srcRect.c1 + c))
              it.setFormula(sheet, rr, cc, f)
            } else {
              it.setRawValue(sheet, rr, cc, src.value)
            }
          }
          if (wantFormats) {
            const st: Record<string, any> = {}
            for (const k of STYLE_KEYS) st[k] = src.style[k]
            it.patchStyle(sheet, rr, cc, st)
          }
        }
      }
    })
  }

  // ---- 属性对象 ----
  const interiorObj = {
    vget(name: string) {
      if (name === 'color') return hexToRgb(it.getStyle(sheet, R.r1, R.c1).bg || '')
      if (name === 'colorindex') return colorIndexFromHex(it.getStyle(sheet, R.r1, R.c1).bg || '')
      if (name === 'pattern') return 1
      if (name === 'patterncolorindex') return 0
      if (name === 'patterncolor') return 0
      return undefined
    },
    vset(name: string, v: any) {
      if (name === 'color') { patchAll({ bg: rgbToHex(v) || undefined }); return true }
      if (name === 'colorindex') { patchAll({ bg: paletteColor(v) || undefined }); return true }
      if (name === 'pattern') return true
      if (name === 'patterncolorindex' || name === 'patterncolor') return true
      return false
    },
  }
  const fontObj = {
    vget(name: string) {
      const st = it.getStyle(sheet, R.r1, R.c1)
      if (name === 'bold') return !!st.bold
      if (name === 'italic') return !!st.italic
      if (name === 'underline' || name === 'underlinestyle') return st.under ? 2 : -4142
      if (name === 'strikethrough') return !!st.strike
      if (name === 'size') return Number(st.fontSize) || 11
      if (name === 'name') return st.fontFamily || 'Calibri'
      if (name === 'color') return hexToRgb(st.color || '')
      if (name === 'colorindex') return colorIndexFromHex(st.color || '')
      if (name === 'bordercolor') return 0
      return undefined
    },
    vset(name: string, v: any) {
      if (name === 'bold') { patchAll({ bold: truthy(v) }); return true }
      if (name === 'italic') { patchAll({ italic: truthy(v) }); return true }
      if (name === 'underline' || name === 'underlinestyle') { patchAll({ under: truthy(v) && Number(v) !== -4142 }); return true }
      if (name === 'strikethrough') { patchAll({ strike: truthy(v) }); return true }
      if (name === 'size') { patchAll({ fontSize: toNum(v) }); return true }
      if (name === 'name') { patchAll({ fontFamily: String(v) }); return true }
      if (name === 'color') { patchAll({ color: rgbToHex(v) || undefined }); return true }
      if (name === 'colorindex') { patchAll({ color: paletteColor(v) || undefined }); return true }
      return false
    },
  }
  const borderObj = {
    vget(name: string) {
      const st = it.getStyle(sheet, R.r1, R.c1)
      if (name === 'linestyle') return st.border ? 1 : -4142
      if (name === 'weight') return st.border === 'thick' ? 4 : st.border === 'medium' ? -4138 : 2
      if (name === 'color') return hexToRgb(st.borderColor || '')
      if (name === 'colorindex') return colorIndexFromHex(st.borderColor || '')
      return undefined
    },
    vset(name: string, v: any) {
      if (name === 'linestyle') {
        if (Number(v) === -4142) patchAll({ border: undefined })
        else patchAll({ border: 'thin' })
        return true
      }
      if (name === 'weight') {
        const w = Number(v)
        patchAll({ border: w === 4 ? 'thick' : (w === -4138 || w === 3) ? 'medium' : 'thin' })
        return true
      }
      if (name === 'color') { patchAll({ borderColor: rgbToHex(v) || undefined }); return true }
      if (name === 'colorindex') { patchAll({ borderColor: paletteColor(v) || undefined }); return true }
      return false
    },
  }
  const bordersObj = callable((_edge?: any) => borderObj, (name: string) => borderObj.vget(name), (name: string, v: any) => borderObj.vset(name, v))

  const validationObj = {
    vget(name: string) {
      const st = it.getStyle(sheet, R.r1, R.c1)
      if (name === 'type') return 3
      if (name === 'formula1') return st.valid || ''
      if (name === 'value') return st.valid || ''
      if (name === 'ignoreblank') return true
      if (name === 'incelldropdown') return true
      if (name === 'add') return (...args: any[]) => {
        const type = getArg(args, 0, ['type'])
        let f1 = getArg(args, 3, ['formula1'])
        if (f1 === undefined && args.length && !(type === 3 || type === undefined)) f1 = getArg(args, 0, ['formula1'])
        if (f1 === undefined) f1 = getArg(args, 0, ['formula1', 'value'])
        if (f1 === undefined) return
        let list = toStr(f1)
        // =Sheet2!$A$1:$A$3 或 =A1:A5 形式：读取区域值并拼接
        if (list.startsWith('=')) {
          const ref = list.slice(1)
          const bang = ref.indexOf('!')
          try {
            if (bang > 0) {
              const sh = ref.slice(0, bang).replace(/^'|'$/g, '')
              const rc = it.parseRect(sh, ref.slice(bang + 1))
              const vals: string[] = []
              for (let r = rc.r1; r <= rc.r2; r++) for (let c = rc.c1; c <= rc.c2; c++) { const s = it.getRaw(rc.sheet, r, c); if (s !== '') vals.push(s) }
              list = vals.join(',')
            } else {
              const rc = it.parseRect(sheet, ref)
              const vals: string[] = []
              for (let r = rc.r1; r <= rc.r2; r++) for (let c = rc.c1; c <= rc.c2; c++) { const s = it.getRaw(sheet, r, c); if (s !== '') vals.push(s) }
              list = vals.join(',')
            }
          } catch { list = list.slice(1) }
        }
        patchAll({ valid: list })
      }
      if (name === 'delete') return () => { patchAll({ valid: undefined }) }
      if (name === 'modify') return (...args: any[]) => {
        const f1 = getArg(args, 0, ['formula1'])
        if (f1 !== undefined) patchAll({ valid: toStr(f1) })
      }
      return undefined
    },
    vset(name: string, v: any) {
      if (name === 'formula1' || name === 'value') {
        let list = toStr(v)
        if (list.startsWith('=')) list = list.slice(1)
        patchAll({ valid: list }); return true
      }
      if (name === 'ignoreblank' || name === 'incelldropdown') return true
      return false
    },
  }

  // ---- 行列整行/整列 ----
  const rowsRange = () => makeRange(it, R)
  const makeRowRange = (idx: any): any => {
    let rr1: number, rr2: number
    if (typeof idx === 'number' || /^\d+$/.test(String(idx))) {
      const n = Number(idx)
      rr1 = rr2 = R.r1 + Math.trunc(n) - 1
    } else {
      const m = /^\$?(\d+):\$?(\d+)$/.exec(String(idx).trim())
      if (!m) throw new VbaError(`行号无效: ${String(idx)}`, 13)
      rr1 = parseInt(m[1], 10); rr2 = parseInt(m[2], 10)
    }
    if (rr1 < 1 || rr1 > 1048576) throw new VbaError('行号越界', 9)
    const d = it.usedDims(sheet)
    return makeRange(it, { sheet, r1: rr1, c1: 1, r2: rr2, c2: Math.max(1, d.cols) })
  }
  const makeColRange = (idx: any): any => {
    let cc1: number, cc2: number
    if (typeof idx === 'number' || /^\d+$/.test(String(idx))) {
      const n = Number(idx)
      cc1 = cc2 = R.c1 + Math.trunc(n) - 1
    } else {
      const m = /^\$?([A-Za-z]+):\$?([A-Za-z]+)$/.exec(String(idx).trim())
      if (!m) throw new VbaError(`列号无效: ${String(idx)}`, 13)
      cc1 = parseCellCol(m[1]); cc2 = parseCellCol(m[2])
    }
    if (cc1 < 1 || cc1 > 16384) throw new VbaError('列号越界', 9)
    const d = it.usedDims(sheet)
    return makeRange(it, { sheet, r1: 1, c1: cc1, r2: Math.max(1, d.rows), c2: cc2 })
  }
  const rowsFn: any = callable(
    (...args: any[]) => makeRowRange(args[0]),
    (name: string) => {
      if (name === 'count') return R.r2 - R.r1 + 1
      return undefined
    },
  )
  const colsFn: any = callable(
    (...args: any[]) => makeColRange(args[0]),
    (name: string) => {
      if (name === 'count') return R.c2 - R.c1 + 1
      return undefined
    },
  )
  const cellsFn: any = callable(
    (...args: any[]) => {
      if (!args.length || args[0] === undefined) return makeRange(it, R)
      const r = R.r1 + Math.trunc(toNum(args[0])) - 1
      const c = R.c1 + Math.trunc(toNum(args[1])) - 1
      return makeRange(it, { sheet, r1: r, c1: c, r2: r, c2: c })
    },
    (name: string) => makeRange(it, R).vget(name, name),
    (name: string, v: any) => makeRange(it, R).vset(name, v),
  )

  const rng: any = {
    __vbaRange: true,
    __typeName: 'Range',
    _rect: R,
    [Symbol.iterator]: function* () {
      for (const rc of rects()) for (let r = rc.r1; r <= rc.r2; r++) for (let c = rc.c1; c <= rc.c2; c++) yield makeRange(it, { sheet, r1: r, c1: c, r2: r, c2: c })
    },
    vget(name: string, origName?: string) {
      switch (name) {
        case 'value': case 'value2': {
          if (single) return cellValue(R.r1, R.c1)
          return VbaArray.from2D(getValuesMatrix(R))
        }
        case 'text': {
          if (single) return it.getRaw(sheet, R.r1, R.c1)
          const rows = getValuesMatrix(R).map(row => row.map(toStr))
          return VbaArray.from2D(rows)
        }
        case 'formula': case 'formulaarray': {
          if (single) {
            const f = getFormulaAt(R.r1, R.c1)
            return f || it.getRaw(sheet, R.r1, R.c1)
          }
          const rows: any[][] = []
          for (let r = R.r1; r <= R.r2; r++) {
            const row: any[] = []
            for (let c = R.c1; c <= R.c2; c++) { const f = getFormulaAt(r, c); row.push(f || it.getRaw(sheet, r, c)) }
            rows.push(row)
          }
          return VbaArray.from2D(rows)
        }
        case 'hasformula': return !!getFormulaAt(R.r1, R.c1)
        case 'address': {
          const fmt = (rowsAbs?: any, colsAbs?: any) => {
            const ra = rowsAbs === undefined ? true : truthy(rowsAbs)
            const ca = colsAbs === undefined ? true : truthy(colsAbs)
            const a = a1Ref(R.r1, R.c1, ra, ca)
            if (single) return a
            return a + ':' + a1Ref(R.r2, R.c2, ra, ca)
          }
          const fn: any = (rowsAbs?: any, colsAbs?: any) => fmt(rowsAbs, colsAbs)
          fn.toString = () => fmt()
          fn.valueOf = () => fmt()
          return fn
        }
        case 'row': return R.r1
        case 'column': return R.c1
        case 'count': return rects().reduce((a, rc) => a + (rc.r2 - rc.r1 + 1) * (rc.c2 - rc.c1 + 1), 0)
        case 'countlarge': return rects().reduce((a, rc) => a + (rc.r2 - rc.r1 + 1) * (rc.c2 - rc.c1 + 1), 0)
        case 'rows': return rowsFn
        case 'columns': return colsFn
        case 'cells': return cellsFn
        case 'offset': return (dr?: any, dc?: any) => {
          const rr = Math.trunc(toNum(dr ?? 0)), cc = Math.trunc(toNum(dc ?? 0))
          const n = normRect({ sheet, r1: R.r1 + rr, c1: R.c1 + cc, r2: R.r2 + rr, c2: R.c2 + cc })
          if (n.r1 < 1 || n.c1 < 1) throw new VbaError('Offset 超出工作表范围', 1004)
          return makeRange(it, n)
        }
        case 'resize': return (rows?: any, cols?: any) => {
          const nr = rows === undefined ? R.r2 - R.r1 + 1 : Math.trunc(toNum(rows))
          const nc = cols === undefined ? R.c2 - R.c1 + 1 : Math.trunc(toNum(cols))
          if (nr < 1 || nc < 1) throw new VbaError('Resize 尺寸无效', 1004)
          return makeRange(it, { sheet, r1: R.r1, c1: R.c1, r2: R.r1 + nr - 1, c2: R.c1 + nc - 1 })
        }
        case 'end': return (dir: any) => {
          const d = Math.trunc(toNum(dir))
          const u = it.usedDims(sheet)
          if (d === -4162) { // xlUp
            for (let r = R.r1; r >= 1; r--) if (it.getRaw(sheet, r, R.c1) !== '') return makeRange(it, { sheet, r1: r, c1: R.c1, r2: r, c2: R.c1 })
            return makeRange(it, { sheet, r1: 1, c1: R.c1, r2: 1, c2: R.c1 })
          }
          if (d === -4121) { // xlDown
            const max = Math.max(u.rows, R.r2) + 1
            for (let r = R.r2; r <= max; r++) if (it.getRaw(sheet, r, R.c1) !== '') return makeRange(it, { sheet, r1: r, c1: R.c1, r2: r, c2: R.c1 })
            return makeRange(it, { sheet, r1: Math.min(1048576, R.r2), c1: R.c1, r2: Math.min(1048576, R.r2), c2: R.c1 })
          }
          if (d === -4159) { // xlToLeft
            for (let c = R.c1; c >= 1; c--) if (it.getRaw(sheet, R.r1, c) !== '') return makeRange(it, { sheet, r1: R.r1, c1: c, r2: R.r1, c2: c })
            return makeRange(it, { sheet, r1: R.r1, c1: 1, r2: R.r1, c2: 1 })
          }
          if (d === -4161) { // xlToRight
            const max = Math.max(u.cols, R.c2) + 1
            for (let c = R.c2; c <= max; c++) if (it.getRaw(sheet, R.r1, c) !== '') return makeRange(it, { sheet, r1: R.r1, c1: c, r2: R.r1, c2: c })
            return makeRange(it, { sheet, r1: R.r1, c1: Math.min(16384, R.c2), r2: R.r1, c2: Math.min(16384, R.c2) })
          }
          throw new VbaError(`End 方向无效: ${dir}`, 5)
        }
        case 'entirerow': {
          const d = it.usedDims(sheet)
          return makeRange(it, { sheet, r1: R.r1, c1: 1, r2: R.r2, c2: Math.max(1, d.cols) })
        }
        case 'entirecolumn': {
          const d = it.usedDims(sheet)
          return makeRange(it, { sheet, r1: 1, c1: R.c1, r2: Math.max(1, d.rows), c2: R.c2 })
        }
        case 'next': return makeRange(it, { sheet, r1: R.r1, c1: R.c2 + 1, r2: R.r2, c2: R.c2 + 1 })
        case 'previous': return makeRange(it, { sheet, r1: R.r1, c1: Math.max(1, R.c1 - 1), r2: R.r2, c2: Math.max(1, R.c1 - 1) })
        case 'currentregion': {
          const u = it.usedDims(sheet)
          let r1 = R.r1, r2 = R.r2, c1 = R.c1, c2 = R.c2
          for (let guard = 0; guard < 500; guard++) {
            let changed = false
            while (r1 > 1 && (() => { for (let c = c1; c <= c2; c++) if (it.getRaw(sheet, r1 - 1, c) !== '') return true; return false })()) { r1--; changed = true }
            while (r2 < Math.max(u.rows, r2) && (() => { for (let c = c1; c <= c2; c++) if (it.getRaw(sheet, r2 + 1, c) !== '') return true; return false })()) { r2++; changed = true }
            while (c1 > 1 && (() => { for (let r = r1; r <= r2; r++) if (it.getRaw(sheet, r, c1 - 1) !== '') return true; return false })()) { c1--; changed = true }
            while (c2 < Math.max(u.cols, c2) && (() => { for (let r = r1; r <= r2; r++) if (it.getRaw(sheet, r, c2 + 1) !== '') return true; return false })()) { c2++; changed = true }
            if (!changed) break
          }
          return makeRange(it, { sheet, r1, c1, r2, c2 })
        }
        case 'interior': return interiorObj
        case 'font': return fontObj
        case 'borders': return bordersObj
        case 'validation': return validationObj
        case 'numberformat': case 'numberformatlocal': return it.getStyle(sheet, R.r1, R.c1).fmt || 'General'
        case 'horizontalalignment': {
          const a = it.getStyle(sheet, R.r1, R.c1).align
          return a === 'center' ? -4108 : a === 'right' ? -4152 : a === 'left' ? -4131 : 1
        }
        case 'verticalalignment': {
          const a = it.getStyle(sheet, R.r1, R.c1).valign
          return a === 'middle' ? -4108 : a === 'top' ? -4160 : a === 'bottom' ? -4107 : -4107
        }
        case 'wraptext': return !!it.getStyle(sheet, R.r1, R.c1).wrap
        case 'mergecells': {
          const st = it.getStyle(sheet, R.r1, R.c1)
          return !!(st.mergeRange || st.hiddenBy)
        }
        case 'columnwidth': return it.getColWidth(sheet, R.c1)
        case 'rowheight': return it.getRowHeight(sheet, R.r1)
        case 'clear': return () => {
          forEachCell((r, c) => { it.setRawValue(sheet, r, c, ''); it.setFormula(sheet, r, c, '') })
          clearStyleAll()
        }
        case 'clearcontents': return () => forEachCell((r, c) => { it.setRawValue(sheet, r, c, ''); it.setFormula(sheet, r, c, '') })
        case 'clearformats': return () => clearStyleAll()
        case 'clearcomments': return () => {}
        case 'copy': return (dest?: any) => {
          it.clipboard = buildClip()
          if (dest && dest.__vbaRange) {
            const dstRects = dest.rects ? dest.rects() : (dest._rect ? [dest._rect] : [])
            if (dstRects.length) pasteInto(dstRects, 'all', false)
          }
        }
        case 'cut': return (dest?: any) => {
          it.clipboard = buildClip()
          it.clipboard.cut = true
          if (dest && dest.__vbaRange) {
            const dstRects = dest.rects ? dest.rects() : (dest._rect ? [dest._rect] : [])
            if (dstRects.length) {
              pasteInto(dstRects, 'all', false)
              forEachCell((r, c) => { it.setRawValue(sheet, r, c, ''); it.setFormula(sheet, r, c, '') })
            }
          }
        }
        case 'pastespecial': return (...args: any[]) => {
          const pasteArg = getArg(args, 0, ['paste'])
          const transpose = truthy(getArg(args, 3, ['transpose']))
          let mode = 'all'
          if (pasteArg === undefined || pasteArg === -4104) mode = 'all'
          else if (pasteArg === -4163 || pasteArg === 12 || pasteArg === -4163) mode = 'values'
          else if (pasteArg === -4122) mode = 'formats'
          pasteInto(rects(), mode, transpose)
        }
        case 'select': return () => { it.selectRange(sheet, R) }
        case 'activate': return () => { it.selectRange(sheet, R) }
        case 'delete': return (shift?: any) => {
          const sh = shift === undefined ? (R.c1 === R.c2 && R.r1 !== R.r2 ? -4121 : -4159) : Math.trunc(toNum(shift))
          it.shiftDelete(sheet, R, sh)
        }
        case 'insert': return (shift?: any) => {
          const sh = shift === undefined ? -4159 : Math.trunc(toNum(shift))
          it.shiftInsert(sheet, R, sh)
        }
        case 'autofit': return () => {}
        case 'merge': return (across?: any) => {
          if (R.r1 === R.r2 && R.c1 === R.c2) return
          for (const rc of rects()) {
            for (let r = rc.r1; r <= rc.r2; r++) for (let c = rc.c1; c <= rc.c2; c++) {
              if (r === rc.r1 && c === rc.c1) it.patchStyle(sheet, r, c, { mergeRange: { rowSpan: rc.r2 - rc.r1 + 1, colSpan: rc.c2 - rc.c1 + 1 }, hiddenBy: undefined })
              else it.patchStyle(sheet, r, c, { mergeRange: undefined, hiddenBy: `${rc.r1 - 1}-${rc.c1 - 1}` })
            }
          }
          void across
        }
        case 'unmerge': return () => {
          for (const rc of rects()) {
            for (let r = rc.r1; r <= rc.r2; r++) for (let c = rc.c1; c <= rc.c2; c++) it.patchStyle(sheet, r, c, { mergeRange: undefined, hiddenBy: undefined })
          }
        }
        case 'find': return (...args: any[]) => it.rangeFind(sheet, R, args)
        case 'findnext': return (after?: any) => it.rangeFindNext(after)
        case 'findprevious': return (after?: any) => it.rangeFindPrev(after)
        case 'replace': return (...args: any[]) => it.rangeReplace(rects(), args)
        case 'sort': return (...args: any[]) => it.rangeSort(R, args)
        case 'autofill': return (dest?: any, _type?: any) => {
          if (!dest || !dest.__vbaRange) return
          const d: CellRect = dest._rect
          const srcH = R.r2 - R.r1 + 1, srcW = R.c2 - R.c1 + 1
          for (let r = R.r1; r <= Math.max(d.r2, R.r2); r++) for (let c = R.c1; c <= Math.max(d.c2, R.c2); c++) {
            if (r <= R.r2 && c <= R.c2) continue
            const sr = R.r1 + ((r - R.r1) % srcH)
            const sc = R.c1 + ((c - R.c1) % srcW)
            if (r > R.r2 && c <= R.c2) { it.setRawValue(sheet, r, c, it.getRaw(sheet, sr, c)); const st = it.getStyle(sheet, sr, c); const p: any = {}; for (const k of STYLE_KEYS) p[k] = st[k]; it.patchStyle(sheet, r, c, p) }
            else if (c > R.c2 && r <= R.r2) { it.setRawValue(sheet, r, c, it.getRaw(sheet, r, sc)); const st = it.getStyle(sheet, r, sc); const p: any = {}; for (const k of STYLE_KEYS) p[k] = st[k]; it.patchStyle(sheet, r, c, p) }
            else { it.setRawValue(sheet, r, c, it.getRaw(sheet, sr, sc)); const st = it.getStyle(sheet, sr, sc); const p: any = {}; for (const k of STYLE_KEYS) p[k] = st[k]; it.patchStyle(sheet, r, c, p) }
          }
        }
        case 'rects': return rects
        case 'item': return () => rng
        default: return undefined
      }
    },
    vset(name: string, v: any) {
      switch (name) {
        case 'value': case 'value2': writeValue(v); return true
        case 'formula': case 'formulaarray': setFormulaAll(v); return true
        case 'numberformat': case 'numberformatlocal': {
          const f = toStr(v)
          patchAll({ fmt: (!f || f === 'General') ? undefined : f })
          return true
        }
        case 'horizontalalignment': {
          const s = typeof v === 'string' ? v.toLowerCase() : ''
          let a: any = undefined
          if (s) a = s.includes('center') ? 'center' : s.includes('right') ? 'right' : s.includes('left') ? 'left' : undefined
          else {
            const n = Math.trunc(toNum(v))
            a = n === -4108 ? 'center' : n === -4152 ? 'right' : n === -4131 ? 'left' : undefined
          }
          patchAll({ align: a }); return true
        }
        case 'verticalalignment': {
          const s = typeof v === 'string' ? v.toLowerCase() : ''
          let a: any = undefined
          if (s) a = s.includes('center') || s.includes('middle') ? 'middle' : s.includes('top') ? 'top' : s.includes('bottom') ? 'bottom' : undefined
          else {
            const n = Math.trunc(toNum(v))
            a = n === -4108 ? 'middle' : n === -4160 ? 'top' : n === -4107 ? 'bottom' : undefined
          }
          patchAll({ valign: a }); return true
        }
        case 'wraptext': patchAll({ wrap: truthy(v) }); return true
        case 'columnwidth': for (const rc of rects()) for (let c = rc.c1; c <= rc.c2; c++) it.setColWidth(sheet, c, toNum(v)); return true
        case 'rowheight': for (const rc of rects()) for (let r = rc.r1; r <= rc.r2; r++) it.setRowHeight(sheet, r, toNum(v)); return true
        case 'locked': return true
        case 'formula1': return true
        default: return false
      }
    },
  }
  rng.rects = rects
  return rng
}

// 单个 Range 列表（对话框选中项）
function makeItemsCollection(items: any[]): any {
  const get = (k: any) => {
    if (typeof k === 'number') {
      const i = Math.trunc(k) - 1
      if (i < 0 || i >= items.length) throw new VbaError('集合下标无效', 9)
      return items[i]
    }
    return items[0]
  }
  return callable((...args: any[]) => get(args[0]), (name: string) => {
    if (name === 'count') return items.length
    if (name === 'item') return get
    return undefined
  })
}

// ---- 工作表窗体控件（Shapes / Buttons / CheckBoxes / OptionButtons / DropDowns ...）----

const FORM_CONTROL_TYPES: Record<number, string> = {
  0: 'button', 1: 'checkbox', 2: 'combobox', 3: 'label', 4: 'label', 5: 'label',
  6: 'listbox', 7: 'optionbutton', 8: 'spinbutton', 9: 'spinbutton', 10: 'togglebutton',
}
const XL_PX_PER_PT = 4 / 3
const ptToPx = (v: number) => v * XL_PX_PER_PT
const pxToPt = (v: number) => Math.round((Number(v) || 0) * 0.75 * 100) / 100
const ctlOn = (v: any): boolean => {
  if (typeof v === 'number') return !(v === 0 || v === -4146 || v === 2)
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') { const s = v.trim().toLowerCase(); return s === 'true' || s === '-1' || s === 'yes' || s === '1' }
  return !!v
}

function makeControlObj(it: Interp, sheetName: string, initialName: string): any {
  let curName = initialName
  const getD = (): any => {
    const arr = it.api.vbaGetControls?.(sheetName) || []
    const d = arr.find((x: any) => String(x.name).toLowerCase() === curName.toLowerCase())
    if (!d) throw new VbaError(`控件不存在或已删除: ${curName}`, 424)
    return d
  }
  const update = (patch: any): any => {
    const res = it.api.vbaUpdateControl?.(sheetName, curName, patch)
    if (res && res.name) curName = res.name
    return res
  }
  const valueOf = (d: any): any => {
    switch (d.type) {
      case 'checkbox': case 'togglebutton': return d.checked ? 1 : -4146
      case 'optionbutton': return d.selected ? 1 : -4146
      case 'combobox': case 'listbox': return d.text || ''
      case 'spinbutton': return Number(d.value) || 0
      default: return d.caption || ''
    }
  }
  const obj: any = {
    __typeName: 'Shape',
    vget(prop: string) {
      let d: any
      if (prop === 'delete') return () => { it.api.vbaDeleteControl?.(sheetName, curName) }
      if (prop === 'controlformat') return obj
      if (prop === 'font') {
        return {
          vget: (p: string) => {
            const dd = getD()
            if (p === 'bold') return !!dd.bold
            if (p === 'size') return dd.fontSize || 12
            if (p === 'name') return 'Microsoft YaHei'
            if (p === 'italic' || p === 'underline' || p === 'strikethrough') return false
            return undefined
          },
          vset: (p: string, v: any) => {
            if (p === 'bold') { update({ bold: truthy(v) }); return true }
            if (p === 'size') { update({ fontSize: Math.max(6, toNum(v)) }); return true }
            return p === 'name' || p === 'italic' || p === 'underline' || p === 'color'
          },
        }
      }
      if (prop === 'textframe') {
        return {
          vget: (p: string) => {
            if (p === 'characters') return obj.vget('characters')
            return undefined
          },
          vset: () => false,
        }
      }
      if (prop === 'characters') {
        return {
          vget: (p: string) => {
            if (p === 'text') return getD().caption || ''
            return undefined
          },
          vset: (p: string, v: any) => {
            if (p === 'text') { update({ caption: toStr(v) }); return true }
            return false
          },
        }
      }
      d = getD()
      switch (prop) {
        case 'name': return d.name
        case 'caption': return d.caption || ''
        case 'onaction': return d.onAction || ''
        case 'linkedcell': return d.linkedCell || ''
        case 'visible': return d.visible !== false ? -1 : 0
        case 'enabled': return -1
        case 'printobject': return true
        case 'placement': return 2
        case 'left': return pxToPt(d.x)
        case 'top': return pxToPt(d.y)
        case 'width': return pxToPt(d.w)
        case 'height': return pxToPt(d.h)
        case 'value': return valueOf(d)
        case 'text': return (d.type === 'combobox' || d.type === 'listbox') ? (d.text || '') : (d.caption || '')
        case 'listindex': return d.listIndex >= 0 ? d.listIndex + 1 : 0
        case 'listcount': return d.itemCount || 0
        case 'listfillrange': return d.listFillRange || ''
        case 'groupname': return d.groupName || ''
        case 'min': return d.min ?? 0
        case 'max': return d.max ?? 100
        case 'smallchange': return d.step ?? 1
        case 'dropdownlines': return 8
        case 'list': return (d.listItems || []).join('\n')
        case 'additem': return (text: any, idx?: any) => {
          const cur = getD()
          const items: string[] = [...(cur.listItems || [])]
          const t = toStr(text)
          let pos = items.length
          if (idx !== undefined && !isNaN(Number(idx))) {
            const i = Math.trunc(Number(idx)) - 1
            if (i >= 0 && i <= items.length) pos = i
          }
          items.splice(pos, 0, t)
          update({ listItems: items })
        }
        case 'removeitem': return (idx: any) => {
          const cur = getD()
          const items: string[] = [...(cur.listItems || [])]
          const i = Math.trunc(toNum(idx)) - 1
          if (i >= 0 && i < items.length) {
            items.splice(i, 1)
            update({ listItems: items })
          }
        }
        case 'removeallitems': return () => { update({ listItems: [], listIndex: -1 }) }
        case 'activate': case 'copy': case 'select': return () => {}
        default: return undefined
      }
    },
    vset(prop: string, v: any) {
      switch (prop) {
        case 'name': {
          const nn = toStr(v).trim()
          if (!nn) return true
          update({ name: nn })
          curName = nn
          return true
        }
        case 'caption': update({ caption: toStr(v) }); return true
        case 'onaction': update({ onAction: toStr(v) }); return true
        case 'linkedcell': update({ linkedCell: toStr(v) }); return true
        case 'visible': update({ visible: truthy(v) }); return true
        case 'left': { const d = getD(); update({ x: ptToPx(toNum(v)) }); void d; return true }
        case 'top': update({ y: ptToPx(toNum(v)) }); return true
        case 'width': update({ w: Math.max(8, ptToPx(toNum(v))) }); return true
        case 'height': update({ h: Math.max(8, ptToPx(toNum(v))) }); return true
        case 'value': {
          const d = getD()
          if (d.type === 'checkbox' || d.type === 'togglebutton') update({ checked: ctlOn(v) })
          else if (d.type === 'optionbutton') update({ selected: ctlOn(v) })
          else if (d.type === 'spinbutton') update({ value: toNum(v) })
          else if (d.type === 'combobox' || d.type === 'listbox') update({ value: toStr(v) })
          else update({ caption: toStr(v) })
          return true
        }
        case 'text': {
          const d = getD()
          if (d.type === 'combobox' || d.type === 'listbox') update({ value: toStr(v) })
          else update({ caption: toStr(v) })
          return true
        }
        case 'listindex': {
          const li = Math.trunc(toNum(v))
          update({ listIndex: li > 0 ? li - 1 : -1 })
          return true
        }
        case 'listfillrange': update({ listFillRange: toStr(v) }); return true
        case 'groupname': update({ groupName: toStr(v) }); return true
        case 'min': update({ min: toNum(v) }); return true
        case 'max': update({ max: toNum(v) }); return true
        case 'smallchange': update({ step: Math.max(1, toNum(v)) }); return true
        case 'enabled': case 'printobject': case 'placement': case 'locked': case 'dropdownlines':
        case 'multiselect': case 'liststyle': case 'display3dshading': case 'shadow':
          return true
        default: return false
      }
    },
  }
  return obj
}

function makeControlCollection(it: Interp, sheetName: string, typeFilter?: string): any {
  const list = (): any[] => it.api.vbaGetControls?.(sheetName) || []
  const filtered = (): any[] => (typeFilter ? list().filter(d => d.type === typeFilter) : list())
  const item = (k: any): any => {
    const arr = filtered()
    if (typeof k === 'number' || /^\d+$/.test(String(k))) {
      const idx = Math.trunc(toNum(k)) - 1
      if (idx < 0 || idx >= arr.length) throw new VbaError(`控件索引无效: ${String(k)}`, 9)
      return makeControlObj(it, sheetName, arr[idx].name)
    }
    const name = String(k)
    const found = arr.find(d => String(d.name).toLowerCase() === name.toLowerCase())
    if (!found) throw new VbaError(`找不到控件: ${name}`, 9)
    return makeControlObj(it, sheetName, found.name)
  }
  const add = (left?: any, top?: any, width?: any, height?: any): any => {
    const spec: any = { type: typeFilter || 'button' }
    if (left !== undefined) spec.x = ptToPx(toNum(left))
    if (top !== undefined) spec.y = ptToPx(toNum(top))
    if (width !== undefined) spec.w = Math.max(8, ptToPx(toNum(width)))
    if (height !== undefined) spec.h = Math.max(8, ptToPx(toNum(height)))
    const d = it.api.vbaAddControl?.(sheetName, spec)
    if (!d) throw new VbaError('无法插入控件', 1004)
    return makeControlObj(it, sheetName, d.name)
  }
  const coll: any = callable((...args: any[]) => item(args[0]), (name: string) => {
    if (name === 'count') return filtered().length
    if (name === 'item') return item
    if (name === 'add') return add
    if (typeFilter === undefined && name === 'addformcontrol') {
      return (...args: any[]) => {
        const kind = Math.trunc(toNum(getArg(args, 0, ['type']) ?? 0))
        const t = FORM_CONTROL_TYPES[kind] || 'button'
        const spec: any = { type: t }
        const left = getArg(args, 1, ['left'])
        const top = getArg(args, 2, ['top'])
        const width = getArg(args, 3, ['width'])
        const height = getArg(args, 4, ['height'])
        if (left !== undefined) spec.x = ptToPx(toNum(left))
        if (top !== undefined) spec.y = ptToPx(toNum(top))
        if (width !== undefined) spec.w = Math.max(8, ptToPx(toNum(width)))
        if (height !== undefined) spec.h = Math.max(8, ptToPx(toNum(height)))
        const d = it.api.vbaAddControl?.(sheetName, spec)
        if (!d) throw new VbaError('无法插入控件', 1004)
        return makeControlObj(it, sheetName, d.name)
      }
    }
    return undefined
  })
  coll.itemGet = (i: number) => item(i)
  coll.__typeName = 'Controls'
  return coll
}

function makeSheet(it: Interp, nameIn: string): any {
  let name = nameIn
  const used = () => it.usedDims(name)
  const usedRange = () => {
    const d = used()
    return makeRange(it, { sheet: name, r1: 1, c1: 1, r2: Math.max(1, d.rows), c2: Math.max(1, d.cols) })
  }
  const rangeFn = callable((...args: any[]) => {
    const a0 = args[0]
    if (a0 && a0.__vbaRange) return a0
    const s1 = toStr(a0)
    if (args.length > 1 && args[1] !== undefined) {
      const p1 = it.parseRect(name, s1)
      const p2 = it.parseRect(name, toStr(args[1]))
      const sh = p1.sheet
      return makeRange(it, { sheet: sh, r1: Math.min(p1.r1, p2.r1), c1: Math.min(p1.c1, p2.c1), r2: Math.max(p1.r2, p2.r2), c2: Math.max(p1.c2, p2.c2) })
    }
    if (s1.includes(',')) {
      const parts = s1.split(',').map(x => x.trim()).filter(Boolean)
      const rects = parts.map(p => it.parseRect(name, p))
      return makeRange(it, rects[0], rects)
    }
    return makeRange(it, it.parseRect(name, s1))
  })
  const cellsFn = callable((...args: any[]) => {
    if (!args.length || args[0] === undefined) return usedRange()
    const r = Math.trunc(toNum(args[0]))
    const c = args[1] === undefined ? 1 : Math.trunc(toNum(args[1]))
    if (r < 1 || c < 1) throw new VbaError('单元格坐标无效', 1004)
    return makeRange(it, { sheet: name, r1: r, c1: c, r2: r, c2: c })
  }, (p: string) => usedRange().vget(p, p), (p: string, v: any) => usedRange().vset(p, v))
  const makeRows = (a: any): any => {
    const d = used()
    let r1: number, r2: number
    if (typeof a === 'string') {
      const m = /^\$?(\d+):\$?(\d+)$/.exec(a.trim())
      if (!m) {
        const one = /^\$?(\d+)$/.exec(a.trim())
        if (!one) throw new VbaError(`行号无效: ${a}`, 13)
        r1 = r2 = parseInt(one[1], 10)
      } else { r1 = parseInt(m[1], 10); r2 = parseInt(m[2], 10) }
    } else {
      const n = Math.trunc(toNum(a))
      r1 = r2 = n
    }
    if (r1 < 1 || r2 > 1048576) throw new VbaError('行号越界', 9)
    return makeRange(it, { sheet: name, r1: Math.min(r1, r2), c1: 1, r2: Math.max(r1, r2), c2: Math.max(1, d.cols) })
  }
  const makeCols = (a: any): any => {
    const d = used()
    let c1: number, c2: number
    if (typeof a === 'string') {
      const m = /^\$?([A-Za-z]+):\$?([A-Za-z]+)$/.exec(a.trim())
      if (!m) {
        const one = /^\$?([A-Za-z]+)$/.exec(a.trim())
        if (!one) throw new VbaError(`列号无效: ${a}`, 13)
        c1 = c2 = parseCellCol(one[1])
      } else { c1 = parseCellCol(m[1]); c2 = parseCellCol(m[2]) }
    } else {
      const n = Math.trunc(toNum(a))
      c1 = c2 = n
    }
    if (c1 < 1 || c2 > 16384) throw new VbaError('列号越界', 9)
    return makeRange(it, { sheet: name, r1: 1, c1: Math.min(c1, c2), r2: Math.max(1, d.rows), c2: Math.max(c1, c2) })
  }
  const rowsFn = callable((...args: any[]) => args.length ? makeRows(args[0]) : makeRows('1:' + Math.max(1, used().rows)), (p: string) => p === 'count' ? 1048576 : undefined)
  const colsFn = callable((...args: any[]) => args.length ? makeCols(args[0]) : makeCols('A:' + colToName(Math.max(1, used().cols))), (p: string) => p === 'count' ? 16384 : undefined)
  const tabObj = {
    vget(p: string) { if (p === 'color') return 0; if (p === 'colorindex') return -4142; return undefined },
    vset(p: string, _v: any) { return p === 'color' || p === 'colorindex' || p === 'themedcolor' },
  }
  return {
    __typeName: 'Worksheet',
    _sheetName: () => name,
    vget(prop: string) {
      switch (prop) {
        case 'name': return name
        case 'codename': return name
        case 'index': return Math.max(1, it.sheets().findIndex(x => x.toLowerCase() === name.toLowerCase()) + 1)
        case 'cells': return cellsFn
        case 'rows': return rowsFn
        case 'columns': return colsFn
        case 'range': return rangeFn
        case 'usedrange': return usedRange()
        case 'visible': return -1
        case 'standardwidth': return 8.43
        case 'tab': return tabObj
        case 'next': {
          const names = it.sheets(); const i = names.findIndex(x => x === name)
          if (i >= 0 && i + 1 < names.length) return makeSheet(it, names[i + 1])
          return null
        }
        case 'previous': {
          const names = it.sheets(); const i = names.findIndex(x => x === name)
          if (i > 0) return makeSheet(it, names[i - 1])
          return null
        }
        case 'activate': return () => it.activateSheet(name)
        case 'select': return () => it.activateSheet(name)
        case 'delete': return () => { it.deleteSheet(name) }
        case 'calculate': return () => {}
        case 'protect': case 'unprotect': return () => {}
        case 'copy': case 'move': return () => { throw new VbaError('暂不支持复制/移动工作表', 1004) }
        case 'paste': return () => {}
        case 'shapes': return makeControlCollection(it, name)
        case 'buttons': return makeControlCollection(it, name, 'button')
        case 'togglebuttons': return makeControlCollection(it, name, 'togglebutton')
        case 'checkboxes': return makeControlCollection(it, name, 'checkbox')
        case 'optionbuttons': return makeControlCollection(it, name, 'optionbutton')
        case 'dropdowns': case 'comboboxes': return makeControlCollection(it, name, 'combobox')
        case 'listboxes': return makeControlCollection(it, name, 'listbox')
        case 'spinners': return makeControlCollection(it, name, 'spinbutton')
        case 'labels': return makeControlCollection(it, name, 'label')
        default: return undefined
      }
    },
    vset(prop: string, v: any) {
      if (prop === 'name') {
        const nn = String(v)
        if (nn === name) return true
        it.renameSheet(name, nn)
        name = nn
        return true
      }
      if (prop === 'visible' || prop === 'displaypagebreaks' || prop === 'protectcontents') return true
      return false
    },
  }
}

function makeSheetCollection(it: Interp): any {
  const item = (k: any): any => {
    const names = it.sheets()
    if (typeof k === 'number' || /^\d+$/.test(String(k))) {
      const idx = Math.trunc(toNum(k)) - 1
      if (idx < 0 || idx >= names.length) throw new VbaError(`工作表索引无效: ${String(k)}`, 9)
      return makeSheet(it, names[idx])
    }
    const target = String(k)
    const found = names.find(n => n.toLowerCase() === target.toLowerCase())
    if (!found) throw new VbaError(`工作表不存在: ${target}`, 9)
    return makeSheet(it, found)
  }
  return callable((...args: any[]) => item(args[0]), (name: string) => {
    if (name === 'count') return it.sheets().length
    if (name === 'item') return item
    if (name === 'add') return (..._args: any[]) => {
      const newName = it.addSheet()
      return makeSheet(it, newName)
    }
    if (name === 'delete') return () => { /* 需通过具体 Sheet.Delete */ throw new VbaError('请对指定工作表调用 Delete', 1004) }
    return undefined
  })
}

function makeWorkbook(it: Interp): any {
  const saved = { v: true }
  const fp = () => it.workbookPath()
  return {
    __typeName: 'Workbook',
    vget(prop: string) {
      switch (prop) {
        case 'worksheets': case 'sheets': return makeSheetCollection(it)
        case 'activesheet': return makeSheet(it, it.activeSheetName())
        case 'name': return baseName(fp()) || '工作簿1'
        case 'path': return dirName(fp())
        case 'fullname': return fp() || baseName(fp()) || '工作簿1'
        case 'saved': return saved.v
        case 'readonly': return false
        case 'codename': return 'ThisWorkbook'
        case 'application': return makeApp(it)
        case 'save': return () => { saved.v = true; it.api.vbaSave?.() }
        case 'saveas': return (_p?: any) => { saved.v = true; it.api.vbaSave?.() }
        case 'close': return (saveChanges?: any) => { if (arguments.length === 0 || truthy(saveChanges)) { saved.v = true; it.api.vbaSave?.() } }
        case 'activate': return () => {}
        case 'protect': case 'unprotect': return () => {}
        default: return undefined
      }
    },
    vset(prop: string, v: any) { if (prop === 'saved') { saved.v = truthy(v); return true } return false },
  }
}

function makeWorkbooks(it: Interp): any {
  const wb = () => it.thisWorkbook()
  return callable((...args: any[]) => {
    const k = args[0]
    if (typeof k === 'number' && Math.trunc(k) !== 1) throw new VbaError('工作簿索引无效', 9)
    return wb()
  }, (name: string) => {
    if (name === 'count') return 1
    if (name === 'item') return () => wb()
    if (name === 'open') return async () => { throw new VbaError('暂不支持在宏里打开其他工作簿', 1004) }
    if (name === 'add') return () => { throw new VbaError('暂不支持在宏里新建工作簿', 1004) }
    return undefined
  })
}

// ---- WorksheetFunction ----

function flattenAny(v: any, out: any[] = []): any[] {
  if (v && v.__vbaRange) { flattenAny(v.vget('value'), out); return out }
  if (v && v.__vbaArray) { for (const x of v.data) flattenAny(x, out); return out }
  if (Array.isArray(v)) { for (const x of v) flattenAny(x, out); return out }
  out.push(v)
  return out
}
function flattenNumbers(v: any): number[] {
  const out: number[] = []
  for (const x of flattenAny(v)) {
    if (typeof x === 'number' && isFinite(x)) out.push(x)
    else if (typeof x === 'string') {
      const t = x.trim()
      if (t !== '' && !isNaN(Number(t))) out.push(Number(t))
    } else if (typeof x === 'boolean') out.push(x ? 1 : 0)
  }
  return out
}
function criteriaMatch(val: any, crit: any): boolean {
  if (crit instanceof Date) crit = excelSerial(crit)
  const cs = toStr(crit).trim()
  const m = /^(<=|>=|<>|=|<|>)(.*)$/.exec(cs)
  if (m) {
    const op = m[1]
    const rhsRaw = m[2].trim()
    const rhsNum = rhsRaw !== '' && !isNaN(Number(rhsRaw)) ? Number(rhsRaw) : null
    const lv = typeof val === 'number' ? val : (toStr(val).trim() !== '' && !isNaN(Number(toStr(val).trim())) ? Number(toStr(val).trim()) : null)
    let cmp: number
    if (rhsNum !== null && lv !== null) cmp = lv < rhsNum ? -1 : lv > rhsNum ? 1 : 0
    else {
      const a = toStr(val).toLowerCase(), b = rhsRaw.toLowerCase()
      cmp = a < b ? -1 : a > b ? 1 : 0
    }
    switch (op) {
      case '=': return cmp === 0
      case '<>': return cmp !== 0
      case '<': return cmp < 0
      case '>': return cmp > 0
      case '<=': return cmp <= 0
      case '>=': return cmp >= 0
    }
  }
  if (cs.includes('*') || cs.includes('?')) {
    const re = new RegExp('^' + cs.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
    return re.test(toStr(val))
  }
  const lv = toStr(val).trim(), rv = toStr(crit).trim()
  if (lv !== '' && rv !== '' && !isNaN(Number(lv)) && !isNaN(Number(rv))) return Number(lv) === Number(rv)
  return lv.toLowerCase() === rv.toLowerCase()
}

function makeWorksheetFunction(it: Interp): any {
  const num = (v: any) => flattenNumbers(v)
  return {
    __typeName: 'WorksheetFunction',
    vget(name: string) {
      switch (name) {
        case 'sum': return (...a: any[]) => a.reduce((s, x) => s + num(x).reduce((p, n) => p + n, 0), 0)
        case 'average': return (...a: any[]) => { const arr = a.flatMap(x => num(x)); if (!arr.length) throw new VbaError('#DIV/0!', 2015); return arr.reduce((p, n) => p + n, 0) / arr.length }
        case 'min': return (...a: any[]) => { const arr = a.flatMap(x => num(x)); return arr.length ? Math.min(...arr) : 0 }
        case 'max': return (...a: any[]) => { const arr = a.flatMap(x => num(x)); return arr.length ? Math.max(...arr) : 0 }
        case 'count': return (...a: any[]) => a.reduce((s, x) => s + num(x).length, 0)
        case 'counta': return (...a: any[]) => a.reduce((s, x) => s + flattenAny(x).filter(v => v !== '' && v !== null && v !== undefined).length, 0)
        case 'countblank': return (...a: any[]) => a.reduce((s, x) => s + flattenAny(x).filter(v => v === '' || v === null || v === undefined).length, 0)
        case 'countif': return (range: any, crit: any) => flattenAny(range).filter(v => criteriaMatch(v, crit)).length
        case 'sumif': return (range: any, crit: any, sumRange?: any) => {
          const vals = flattenAny(range)
          const sums = flattenAny(sumRange ?? range)
          let total = 0
          vals.forEach((v, i) => { if (criteriaMatch(v, crit)) total += Number(sums[i]) || 0 })
          return total
        }
        case 'sumifs': return (sumRange: any, ...pairs: any[]) => {
          const sums = flattenAny(sumRange)
          let total = 0
          for (let i = 0; i < sums.length; i++) {
            let ok = true
            for (let p = 0; p + 1 < pairs.length; p += 2) {
              const rv = flattenAny(pairs[p])
              if (!criteriaMatch(rv[i], pairs[p + 1])) { ok = false; break }
            }
            if (ok) total += Number(sums[i]) || 0
          }
          return total
        }
        case 'countifs': return (...pairs: any[]) => {
          if (!pairs.length) return 0
          const first = flattenAny(pairs[0])
          let cnt = 0
          for (let i = 0; i < first.length; i++) {
            let ok = true
            for (let p = 0; p + 1 < pairs.length; p += 2) {
              const rv = flattenAny(pairs[p])
              if (!criteriaMatch(rv[i], pairs[p + 1])) { ok = false; break }
            }
            if (ok) cnt++
          }
          return cnt
        }
        case 'sumproduct': return (...a: any[]) => {
          const arrays = a.map(x => flattenAny(x))
          const len = arrays[0]?.length || 0
          let total = 0
          for (let i = 0; i < len; i++) { let p = 1; for (const arr of arrays) p *= Number(arr[i]) || 0; total += p }
          return total
        }
        case 'vlookup': return (lookup: any, table: any, colIndex: any, rangeLookup?: any) => {
          const mat = it.rangeMatrix(table)
          const col = Math.trunc(toNum(colIndex))
          const exact = rangeLookup === undefined ? false : !truthy(rangeLookup)
          if (exact) {
            for (const row of mat) if (criteriaMatch(row[0], lookup)) return row[col - 1] ?? ''
          } else {
            let best: any = null
            for (const row of mat) {
              const a = Number(row[0]), b = Number(lookup)
              if (!isNaN(a) && !isNaN(b)) { if (a <= b) best = row } else if (toStr(row[0]).toLowerCase() <= toStr(lookup).toLowerCase()) best = row
            }
            if (best) return best[col - 1] ?? ''
          }
          throw new VbaError('#N/A', 2042)
        }
        case 'hlookup': return (lookup: any, table: any, rowIndex: any, rangeLookup?: any) => {
          const mat = it.rangeMatrix(table)
          const rowIdx = Math.trunc(toNum(rowIndex))
          const exact = rangeLookup === undefined ? false : !truthy(rangeLookup)
          const header = mat[0] || []
          if (exact) {
            for (let c = 0; c < header.length; c++) if (criteriaMatch(header[c], lookup)) return mat[rowIdx - 1]?.[c] ?? ''
          } else {
            let best = -1
            for (let c = 0; c < header.length; c++) {
              const a = Number(header[c]), b = Number(lookup)
              if (!isNaN(a) && !isNaN(b)) { if (a <= b) best = c } else if (toStr(header[c]).toLowerCase() <= toStr(lookup).toLowerCase()) best = c
            }
            if (best >= 0) return mat[rowIdx - 1]?.[best] ?? ''
          }
          throw new VbaError('#N/A', 2042)
        }
        case 'match': return (lookup: any, arr: any, matchType?: any) => {
          const vals = flattenAny(arr)
          const mt = matchType === undefined ? 1 : Math.trunc(toNum(matchType))
          if (mt === 0) {
            for (let i = 0; i < vals.length; i++) if (criteriaMatch(vals[i], lookup)) return i + 1
            throw new VbaError('#N/A', 2042)
          }
          let best = -1
          for (let i = 0; i < vals.length; i++) {
            const a = Number(vals[i]), b = Number(lookup)
            const cmp = (!isNaN(a) && !isNaN(b)) ? a - b : (toStr(vals[i]).toLowerCase() < toStr(lookup).toLowerCase() ? -1 : toStr(vals[i]).toLowerCase() > toStr(lookup).toLowerCase() ? 1 : 0)
            if (mt === 1 && cmp <= 0) best = i
            if (mt === -1 && cmp >= 0) best = i
          }
          if (best >= 0) return best + 1
          throw new VbaError('#N/A', 2042)
        }
        case 'index': return (arr: any, rowNum: any, colNum?: any) => {
          const mat = it.rangeMatrix(arr)
          const r = rowNum === undefined ? 1 : Math.trunc(toNum(rowNum))
          const c = colNum === undefined ? 1 : Math.trunc(toNum(colNum))
          if (r < 1 || r > mat.length) throw new VbaError('#REF!', 2023)
          return mat[r - 1]?.[c - 1] ?? ''
        }
        case 'round': return (v: any, d?: any) => { const p = Math.pow(10, d === undefined ? 0 : toNum(d)); return Math.round(toNum(v) * p) / p }
        case 'roundup': return (v: any, d: any) => { const p = Math.pow(10, toNum(d)); return Math.ceil(toNum(v) * p) / p }
        case 'rounddown': return (v: any, d: any) => { const p = Math.pow(10, toNum(d)); return Math.floor(toNum(v) * p) / p }
        case 'abs': return (v: any) => Math.abs(toNum(v))
        case 'int': return (v: any) => Math.floor(toNum(v))
        case 'mod': return (a: any, b: any) => toNum(a) % toNum(b)
        case 'sqrt': return (v: any) => Math.sqrt(toNum(v))
        case 'power': return (a: any, b: any) => Math.pow(toNum(a), toNum(b))
        case 'trim': return (v: any) => toStr(v).trim()
        case 'len': return (v: any) => toStr(v).length
        case 'left': return (v: any, n: any) => toStr(v).slice(0, toNum(n))
        case 'right': return (v: any, n: any) => { const s = toStr(v); const k = toNum(n); return k <= 0 ? '' : s.slice(Math.max(0, s.length - k)) }
        case 'mid': return (v: any, start: any, n: any) => toStr(v).substr(toNum(start) - 1, toNum(n))
        case 'upper': return (v: any) => toStr(v).toUpperCase()
        case 'lower': return (v: any) => toStr(v).toLowerCase()
        case 'proper': return (v: any) => toStr(v).replace(/\b\w/g, ch => ch.toUpperCase())
        case 'text': return (v: any, f: any) => formatValue(v, toStr(f))
        case 'value': return (v: any) => toNum(v)
        case 'isnumber': return (v: any) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v)))
        case 'istext': return (v: any) => typeof v === 'string' && v !== '' && isNaN(Number(v))
        case 'iserror': case 'isna': return () => false
        case 'transpose': return (v: any) => {
          const mat = it.rangeMatrix(v)
          const out: any[][] = []
          for (let c = 0; c < (mat[0]?.length || 0); c++) { const row: any[] = []; for (let r = 0; r < mat.length; r++) row.push(mat[r][c]); out.push(row) }
          return VbaArray.from2D(out)
        }
        case 'large': return (arr: any, k: any) => { const v = flattenNumbers(arr).sort((a, b) => b - a); return v[Math.trunc(toNum(k)) - 1] ?? 0 }
        case 'small': return (arr: any, k: any) => { const v = flattenNumbers(arr).sort((a, b) => a - b); return v[Math.trunc(toNum(k)) - 1] ?? 0 }
        case 'median': return (arr: any) => { const v = flattenNumbers(arr).sort((a, b) => a - b); if (!v.length) return 0; const m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2 }
        case 'rows': return (v: any) => it.rangeMatrix(v).length
        case 'columns': return (v: any) => it.rangeMatrix(v)[0]?.length || 0
        default: return undefined
      }
    },
  }
}

function makeFileDialogObject(it: Interp, kind: any): any {
  const k = Math.trunc(toNum(kind))
  let allowMulti = false
  let initial = ''
  let title = ''
  let selected: string[] = []
  return {
    vget(name: string) {
      if (name === 'allowmultiselect') return allowMulti
      if (name === 'initialfilename') return initial
      if (name === 'title') return title
      if (name === 'selecteditems') return makeItemsCollection(selected)
      if (name === 'show') return async () => {
        const sk = k === 2 ? 'save' : k === 4 ? 'folder' : 'open'
        const p = await vbaBridgeDialog(sk, { defaultName: baseName(initial), format: (initial.split('.').pop() || 'txt'), title })
        selected = p ? [p] : []
        return p ? -1 : 0
      }
      if (name === 'filters') {
        return {
          vget: (n: string) => n === 'count' ? 0 : undefined,
          vset: () => true,
          vget2: () => undefined,
        }
      }
      return undefined
    },
    vset(name: string, v: any) {
      if (name === 'allowmultiselect') { allowMulti = truthy(v); return true }
      if (name === 'initialfilename') { initial = toStr(v); return true }
      if (name === 'title') { title = toStr(v); return true }
      if (name === 'filters') return true
      return false
    },
  }
}

function makeApp(it: Interp): any {
  const state: Record<string, any> = {
    screenupdating: true, displayalerts: true, enableevents: true, calculation: -4105,
    statusbar: false, displaystatusbar: false, volatile: false,
  }
  const wf = makeWorksheetFunction(it)
  const app: any = {
    __typeName: 'Application',
    vget(name: string) {
      if (name in state) {
        if (name === 'statusbar' && state.statusbar === false) return false
        return state[name]
      }
      switch (name) {
        case 'worksheetfunction': return wf
        case 'run': return async (macroName: any, ...args: any[]) => it.runMacroByName(toStr(macroName), args)
        case 'inputbox': return async (...args: any[]) => it.appInputBox(args)
        case 'union': return (...ranges: any[]) => {
          const valid = ranges.filter(r => r && r.__vbaRange)
          if (!valid.length) throw new VbaError('Union 需要 Range 参数', 13)
          const all: CellRect[] = []
          for (const r of valid) all.push(...r.rects())
          return makeRange(it, all[0], all)
        }
        case 'intersect': return (...ranges: any[]) => {
          const valid = ranges.filter(r => r && r.__vbaRange)
          if (valid.length < 2) return null
          let r1 = 1, c1 = 1, r2 = 1048576, c2 = 16384
          let sheet = valid[0]._rect.sheet
          for (const r of valid) {
            const rc = r._rect
            if (rc.sheet !== sheet) return null
            r1 = Math.max(r1, rc.r1); c1 = Math.max(c1, rc.c1); r2 = Math.min(r2, rc.r2); c2 = Math.min(c2, rc.c2)
          }
          if (r1 > r2 || c1 > c2) return null
          return makeRange(it, { sheet, r1, c1, r2, c2 })
        }
        case 'filedialog': return (kind: any) => makeFileDialogObject(it, kind)
        case 'wait': return async (t: any) => {
          let ms = 100
          if (typeof t === 'number') ms = Math.min(10000, Math.max(0, (t - Date.now() / 86400000 + 25569) * 86400000))
          else if (t instanceof Date) ms = Math.min(10000, Math.max(0, t.getTime() - Date.now()))
          const time = t instanceof Date ? t : (typeof t === 'number' ? fromExcelSerial(t) : null)
          if (time) ms = Math.min(10000, Math.max(0, time.getTime() - Date.now()))
          await new Promise(res => setTimeout(res, ms))
          return true
        }
        case 'version': return '16.0'
        case 'name': return 'SamOffice'
        case 'defaultfilepath': case 'path': return dirName(it.workbookPath()) || it.currentDir()
        case 'activecell': return it.activeCell()
        case 'selection': return it.selection()
        case 'activesheet': return makeSheet(it, it.activeSheetName())
        case 'sheets': case 'worksheets': return makeSheetCollection(it)
        case 'activeworkbook': case 'thisworkbook': return it.thisWorkbook()
        case 'workbooks': return makeWorkbooks(it)
        case 'caller': return ''
        case 'calculation': return state.calculation
        case 'automationsecurity': return 3
        case 'cursor': return -4143
        case 'screenupdating': return state.screenupdating
        case 'displayalerts': return state.displayalerts
        case 'enableevents': return state.enableevents
        case 'statusbar': return false
        case 'displaystatusbar': return state.displaystatusbar
        default: return undefined
      }
    },
    vset(name: string, v: any) {
      if (name === 'statusbar') {
        state.statusbar = v
        it.api.vbaStatus?.(v)
        return true
      }
      if (name in state) { state[name] = v; return true }
      if (['cursor', 'displaystatusbar', 'automationsecurity', 'calculation', 'screenupdating', 'displayalerts', 'enableevents'].includes(name)) return true
      return false
    },
  }
  return app
}

interface VbaFileHandle {
  num: number
  path: string
  mode: string
  text: string
  pos: number
  dirty: boolean
}

interface Ctx {
  proc: Proc | null
  labels: Map<string, number>
  handler: string | null
  resumeNext: boolean
  err: { num: number; desc: string }
  withStack: any[]
  self?: VbaFormRuntime | null
}

class Interp {
  procs = new Map<string, Proc>()
  logs: string[]
  api: VbaHostApi
  globals = new Scope(null)
  types = new Map<string, TypeDef>()
  enumConsts = new Map<string, any>()
  clipboard: any = null
  files = new Map<number, VbaFileHandle>()
  dirState: { items: string[]; idx: number } | null = null
  lastFind: any = null
  errState: { num: number; desc: string } = { num: 0, desc: '' }
  cwd: string | null = null
  forms = new Map<string, VbaFormRuntime>()
  appObj: any = null
  wbObj: any = null
  source = ''

  constructor(api: VbaHostApi, logs: string[]) {
    this.api = api
    this.logs = logs
  }

  makeErrObj(): any {
    const state = this.errState
    return {
      state,
      vget(name: string) {
        if (name === 'description') return state.desc
        if (name === 'number') return state.num
        if (name === 'source') return ''
        if (name === 'helpfile') return ''
        if (name === 'helpcontext') return 0
        if (name === 'lastdllerror') return 0
        if (name === 'clear') return () => { state.num = 0; state.desc = '' }
        if (name === 'raise') return (num?: any, _src?: any, desc?: any) => {
          const msg = desc ? String(desc) : `运行时错误 ${num ?? 5}`
          const e = new VbaError(msg, Number(num) || 5)
          throw e
        }
        return undefined
      },
    }
  }

  // ---- 单元格/样式基础 ----
  getRaw(sheet: string, r: number, c: number): string {
    if (!this.api.vbaGetCell) return ''
    const v = this.api.vbaGetCell(sheet, r - 1, c - 1)
    return v == null ? '' : String(v)
  }
  getCellValue(sheet: string, r: number, c: number): any {
    return parseCellValue(this.getRaw(sheet, r, c))
  }
  setRawValue(sheet: string, r: number, c: number, val: string): void {
    if (this.api.vbaSetCell) { this.api.vbaSetCell(sheet, r - 1, c - 1, val); return }
    if (this.api.vbaSetFormula) this.api.vbaSetFormula(sheet, r - 1, c - 1, '')
  }
  getFormula(sheet: string, r: number, c: number): string {
    if (this.api.vbaGetFormula) return String(this.api.vbaGetFormula(sheet, r - 1, c - 1) || '')
    return ''
  }
  setFormula(sheet: string, r: number, c: number, f: string): void {
    if (this.api.vbaSetFormula) { this.api.vbaSetFormula(sheet, r - 1, c - 1, f); return }
    this.setRawValue(sheet, r, c, f)
  }
  getStyle(sheet: string, r: number, c: number): Record<string, any> {
    if (this.api.vbaGetCellStyle) return this.api.vbaGetCellStyle(sheet, r - 1, c - 1) || {}
    return {}
  }
  patchStyle(sheet: string, r: number, c: number, patch: Record<string, any>): void {
    if (this.api.vbaSetCellStyle) this.api.vbaSetCellStyle(sheet, r - 1, c - 1, patch)
    else if (patch.fmt !== undefined && this.api.vbaSetNumberFormat) this.api.vbaSetNumberFormat(sheet, r - 1, c - 1, String(patch.fmt || ''))
  }
  getColWidth(sheet: string, c: number): number {
    const v = this.api.vbaGetColWidth ? this.api.vbaGetColWidth(sheet, c - 1) : undefined
    return v == null ? 80 : Number(v)
  }
  setColWidth(sheet: string, c: number, w: number): void { this.api.vbaSetColWidth?.(sheet, c - 1, w) }
  getRowHeight(sheet: string, r: number): number {
    const v = this.api.vbaGetRowHeight ? this.api.vbaGetRowHeight(sheet, r - 1) : undefined
    return v == null ? 28 : Number(v)
  }
  setRowHeight(sheet: string, r: number, h: number): void { this.api.vbaSetRowHeight?.(sheet, r - 1, h) }

  sheets(): string[] {
    if (this.api.vbaSheetNames) { try { return this.api.vbaSheetNames() } catch { return [] } }
    if (this.api.getSheets) { try { return this.api.getSheets() } catch { return [] } }
    return [this.api.getActiveSheet?.() || 'Sheet1']
  }
  activeSheetName(): string {
    try {
      if (this.api.vbaGetActiveSheet) return this.api.vbaGetActiveSheet()
      if (this.api.getActiveSheet) return this.api.getActiveSheet()
    } catch { /* ignore */ }
    return this.sheets()[0] || 'Sheet1'
  }
  activateSheet(name: string): void {
    if (!this.api.vbaActivateSheet && !this.api.activateSheet) return
    if (this.api.vbaActivateSheet) this.api.vbaActivateSheet(name)
    else this.api.activateSheet(name)
  }
  addSheet(): string {
    if (this.api.vbaAddSheet) return this.api.vbaAddSheet()
    throw new VbaError('当前环境不支持新建工作表', 1004)
  }
  deleteSheet(name: string): void {
    if (this.api.vbaDeleteSheet) { this.api.vbaDeleteSheet(name); return }
    throw new VbaError('当前环境不支持删除工作表', 1004)
  }
  renameSheet(oldName: string, newName: string): void {
    if (!this.api.vbaRenameSheet) throw new VbaError('当前环境不支持重命名工作表', 1004)
    this.api.vbaRenameSheet(oldName, newName)
  }
  usedDims(sheet: string): { rows: number; cols: number } {
    if (this.api.vbaGetUsedRange) {
      try {
        const r = this.api.vbaGetUsedRange(sheet)
        return { rows: Math.max(1, r.rows), cols: Math.max(1, r.cols) }
      } catch { /* fallback */ }
    }
    // 回退：扫描有限范围
    let rows = 1, cols = 1
    if (this.api.vbaGetCell) {
      for (let r = 1; r <= 200; r++) {
        for (let c = 1; c <= 40; c++) {
          if (this.getRaw(sheet, r, c) !== '') { if (r > rows) rows = r; if (c > cols) cols = c }
        }
      }
    }
    return { rows, cols }
  }
  parseRect(baseSheet: string, addrIn: string): CellRect {
    let addr = String(addrIn ?? '').trim()
    let sheet = baseSheet
    // Sheet2!A1 / 'My Sheet'!A1
    const bang = addr.lastIndexOf('!')
    if (bang > 0) {
      let sh = addr.slice(0, bang).trim()
      if ((sh.startsWith("'") && sh.endsWith("'")) || (sh.startsWith('"') && sh.endsWith('"'))) sh = sh.slice(1, -1).replace(/''/g, "'")
      const names = this.sheets()
      const found = names.find(n => n.toLowerCase() === sh.toLowerCase())
      if (found) { sheet = found; addr = addr.slice(bang + 1).trim() }
    }
    const rect = parseA1Part(addr, sheet)
    if (!rect) throw new VbaError(`Range 地址无效: ${addrIn}`, 1004)
    if (rect.c2 === 0) {
      const d = this.usedDims(sheet)
      rect.c1 = 1; rect.c2 = Math.max(1, d.cols)
    }
    if (rect.r2 === 0) {
      const d = this.usedDims(sheet)
      rect.r1 = 1; rect.r2 = Math.max(1, d.rows)
    }
    return normRect(rect)
  }
  rangeMatrix(v: any): any[][] {
    if (v && v.__vbaRange) {
      const r = v._rect
      if (r.r1 === r.r2 && r.c1 === r.c2) return [[this.getCellValue(r.sheet, r.r1, r.c1)]]
      const rows: any[][] = []
      for (let rr = r.r1; rr <= r.r2; rr++) {
        const row: any[] = []
        for (let cc = r.c1; cc <= r.c2; cc++) row.push(this.getCellValue(r.sheet, rr, cc))
        rows.push(row)
      }
      return rows
    }
    if (v && v.__vbaArray) return v.dims.length === 1 ? [v.flat1D()] : v.to2D()
    if (Array.isArray(v)) return v.length && Array.isArray(v[0]) ? v : [v]
    return [[v]]
  }
  workbookPath(): string {
    try { return this.api.vbaGetFilePath ? String(this.api.vbaGetFilePath() || '') : '' } catch { return '' }
  }
  currentDir(): string {
    return this.cwd || dirName(this.workbookPath()) || ''
  }
  resolvePath(p: string): string {
    let s = toPosixPath(p)
    if (s === '') return ''
    if (s.startsWith('~')) return s
    if (s.startsWith('/')) return s
    const base = this.currentDir()
    if (base) return (base.replace(/\/+$/, '') + '/' + s).replace(/\/\//g, '/')
    return s
  }
  activeCell(): any {
    try {
      if (this.api.vbaGetSelection) {
        const s = this.api.vbaGetSelection()
        return makeRange(this, { sheet: this.activeSheetName(), r1: s.active.r + 1, c1: s.active.c + 1, r2: s.active.r + 1, c2: s.active.c + 1 })
      }
      const ref = this.api.getActiveCell?.()
      if (ref) {
        const rc = this.parseRect(this.activeSheetName(), String(ref))
        return makeRange(this, rc)
      }
    } catch { /* ignore */ }
    return makeRange(this, { sheet: this.activeSheetName(), r1: 1, c1: 1, r2: 1, c2: 1 })
  }
  selection(): any {
    try {
      if (this.api.vbaGetSelection) {
        const s = this.api.vbaGetSelection()
        return makeRange(this, { sheet: this.activeSheetName(), r1: s.r1 + 1, c1: s.c1 + 1, r2: s.r2 + 1, c2: s.c2 + 1 })
      }
    } catch { /* ignore */ }
    return this.activeCell()
  }
  selectRange(sheet: string, rc: CellRect): void {
    if (sheet.toLowerCase() !== this.activeSheetName().toLowerCase()) this.activateSheet(sheet)
    if (this.api.vbaSelect) { this.api.vbaSelect(sheet, rc.r1, rc.c1, rc.r2, rc.c2); return }
    if (rc.r1 === rc.r2 && rc.c1 === rc.c2 && this.api.selectCell) {
      this.api.selectCell(a1Ref(rc.r1, rc.c1))
    }
  }
  thisWorkbook(): any {
    if (!this.wbObj) this.wbObj = makeWorkbook(this)
    return this.wbObj
  }
  application(): any {
    if (!this.appObj) this.appObj = makeApp(this)
    return this.appObj
  }

  // ---- 查找/替换/排序/移位 ----
  matchFind(val: any, what: any, lookAt: number, matchCase: boolean): boolean {
    const s = toStr(val)
    const w = toStr(what)
    if (lookAt === 1) return matchCase ? s === w : s.toLowerCase() === w.toLowerCase()
    return matchCase ? s.includes(w) : s.toLowerCase().includes(w.toLowerCase())
  }
  findOrderCells(rect: CellRect, order: number, dir: number, after?: { r: number; c: number } | null): { r: number; c: number }[] {
    const cells: { r: number; c: number }[] = []
    if (order === 2) {
      for (let c = rect.c1; c <= rect.c2; c++) for (let r = rect.r1; r <= rect.r2; r++) cells.push({ r, c })
    } else {
      for (let r = rect.r1; r <= rect.r2; r++) for (let c = rect.c1; c <= rect.c2; c++) cells.push({ r, c })
    }
    if (dir === 2 && order !== 2) cells.reverse()
    else if (dir === 2 && order === 2) cells.reverse()
    if (after) {
      const idx = cells.findIndex(x => x.r === after.r && x.c === after.c)
      if (idx >= 0) {
        const start = (idx + (dir === 2 ? -1 : 1) + cells.length) % cells.length
        return [...cells.slice(start), ...cells.slice(0, start)]
      }
    }
    return cells
  }
  rangeFind(sheet: string, rect: CellRect, args: any[]): any {
    const what = getArg(args, 0, ['what'])
    const after = getArg(args, 1, ['after'])
    const lookAt = Math.trunc(toNum(getArg(args, 3, ['lookat']) ?? 2))
    const order = Math.trunc(toNum(getArg(args, 4, ['searchorder']) ?? 1))
    const dir = Math.trunc(toNum(getArg(args, 5, ['searchdirection']) ?? 1))
    const matchCase = truthy(getArg(args, 6, ['matchcase']))
    const afterPos = after && after.__vbaRange ? { r: after._rect.r1, c: after._rect.c1 } : null
    const cells = this.findOrderCells(rect, order, dir, afterPos)
    for (const pos of cells) {
      if (this.matchFind(this.getRaw(sheet, pos.r, pos.c), what, lookAt, matchCase) || this.matchFind(this.getFormula(sheet, pos.r, pos.c), what, lookAt, matchCase)) {
        this.lastFind = { sheet, rect, what, lookAt, order, dir, matchCase, last: pos }
        return makeRange(this, { sheet, r1: pos.r, c1: pos.c, r2: pos.r, c2: pos.c })
      }
    }
    this.lastFind = null
    return null
  }
  rangeFindNext(_after?: any): any {
    const f = this.lastFind
    if (!f) return null
    const cells = this.findOrderCells(f.rect, f.order, f.dir, f.last)
    // 跳过起点（first cell is after last），环绕但避免回到起点
    for (let i = 0; i < cells.length - 1; i++) {
      const pos = cells[i]
      if (this.matchFind(this.getRaw(f.sheet, pos.r, pos.c), f.what, f.lookAt, f.matchCase) || this.matchFind(this.getFormula(f.sheet, pos.r, pos.c), f.what, f.lookAt, f.matchCase)) {
        f.last = pos
        return makeRange(this, { sheet: f.sheet, r1: pos.r, c1: pos.c, r2: pos.r, c2: pos.c })
      }
    }
    return null
  }
  rangeFindPrev(after?: any): any {
    const f = this.lastFind
    if (!f) return null
    const f2 = { ...f, dir: f.dir === 2 ? 1 : 2 }
    const cells = this.findOrderCells(f2.rect, f2.order, f2.dir, f.last)
    for (let i = 0; i < cells.length - 1; i++) {
      const pos = cells[i]
      if (this.matchFind(this.getRaw(f.sheet, pos.r, pos.c), f2.what, f2.lookAt, f2.matchCase) || this.matchFind(this.getFormula(f.sheet, pos.r, pos.c), f2.what, f2.lookAt, f2.matchCase)) {
        f.last = pos
        return makeRange(this, { sheet: f.sheet, r1: pos.r, c1: pos.c, r2: pos.r, c2: pos.c })
      }
    }
    void after
    return null
  }
  rangeReplace(rects: CellRect[], args: any[]): boolean {
    const what = toStr(getArg(args, 0, ['what']))
    const repl = toStr(getArg(args, 1, ['replacement']))
    const lookAt = Math.trunc(toNum(getArg(args, 2, ['lookat']) ?? 2))
    const matchCase = truthy(getArg(args, 4, ['matchcase']))
    let changed = false
    const apply = (s: string): string => {
      if (s === '') return s
      if (lookAt === 1) return (matchCase ? s === what : s.toLowerCase() === what.toLowerCase()) ? repl : s
      if (matchCase) return s.split(what).join(repl)
      const re = new RegExp(what.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
      return s.replace(re, repl)
    }
    for (const rc of rects) {
      for (let r = rc.r1; r <= rc.r2; r++) {
        for (let c = rc.c1; c <= rc.c2; c++) {
          const raw = this.getRaw(rc.sheet, r, c)
          const f = this.getFormula(rc.sheet, r, c)
          if (f) {
            const nf = apply(f)
            if (nf !== f) { changed = true }
            const nraw = raw !== '' ? apply(raw) : ''
            if (nf !== f) this.setFormula(rc.sheet, r, c, nf)
            if (nraw !== raw) this.setRawValue(rc.sheet, r, c, nraw)
          } else {
            const nr = apply(raw)
            if (nr !== raw) { this.setRawValue(rc.sheet, r, c, nr); changed = true }
          }
        }
      }
    }
    return changed
  }
  rangeSort(rectIn: CellRect, args: any[]): void {
    const R = normRect(rectIn)
    const sheet = R.sheet
    const key1 = getArg(args, 0, ['key1'])
    if (key1 === undefined) throw new VbaError('Sort 缺少 Key1', 1004)
    const order1 = Math.trunc(toNum(getArg(args, 1, ['order1']) ?? 1))
    const header = Math.trunc(toNum(getArg(args, 2, ['header']) ?? 2))
    const key2 = getArg(args, 3, ['key2'])
    const order2 = Math.trunc(toNum(getArg(args, 4, ['order2']) ?? 1))
    const hasHeader = header === 1
    let keyCol = R.c1
    if (key1 && key1.__vbaRange) keyCol = key1._rect.c1
    else if (typeof key1 === 'string') {
      const m = /^\$?([A-Za-z]{1,3})\$?\d*$/.exec(key1.trim())
      if (m) keyCol = parseCellCol(m[1])
    } else if (typeof key1 === 'number') keyCol = R.c1 + Math.trunc(key1) - 1
    let keyCol2 = -1
    if (key2 !== undefined) {
      if (key2 && key2.__vbaRange) keyCol2 = key2._rect.c1
      else if (typeof key2 === 'string') {
        const m = /^\$?([A-Za-z]{1,3})\$?\d*$/.exec(key2.trim())
        if (m) keyCol2 = parseCellCol(m[1])
      }
    }
    const startR = hasHeader ? R.r1 + 1 : R.r1
    const rows: { r: number; cells: { raw: string; formula: string; style: Record<string, any> }[] }[] = []
    for (let r = startR; r <= R.r2; r++) {
      const row: any[] = []
      for (let c = R.c1; c <= R.c2; c++) row.push({ raw: this.getRaw(sheet, r, c), formula: this.getFormula(sheet, r, c), style: { ...this.getStyle(sheet, r, c) } })
      rows.push({ r, cells: row })
    }
    const cmpVal = (a: any, b: any): number => {
      const na = parseCellValue(toStr(a)), nb = parseCellValue(toStr(b))
      if (typeof na === 'number' && typeof nb === 'number') return na < nb ? -1 : na > nb ? 1 : 0
      const sa = toStr(a).toLowerCase(), sb = toStr(b).toLowerCase()
      return sa < sb ? -1 : sa > sb ? 1 : 0
    }
    const keyIdx = (col: number) => col - R.c1
    rows.sort((x, y) => {
      let c = cmpVal(x.cells[keyIdx(keyCol)]?.raw ?? '', y.cells[keyIdx(keyCol)]?.raw ?? '')
      if (order1 === 2) c = -c
      if (c === 0 && keyCol2 > 0) {
        c = cmpVal(x.cells[keyIdx(keyCol2)]?.raw ?? '', y.cells[keyIdx(keyCol2)]?.raw ?? '')
        if (order2 === 2) c = -c
      }
      return c
    })
    rows.forEach((row, i) => {
      const targetR = startR + i
      const dr = targetR - row.r
      row.cells.forEach((cell, ci) => {
        const c = R.c1 + ci
        if (cell.formula) {
          const f = dr !== 0 ? shiftFormula(cell.formula, dr, 0) : cell.formula
          this.setFormula(sheet, targetR, c, f)
        } else {
          this.setRawValue(sheet, targetR, c, cell.raw)
        }
        const st: Record<string, any> = {}
        for (const k of STYLE_KEYS) st[k] = cell.style[k]
        this.patchStyle(sheet, targetR, c, st)
      })
    })
  }
  copyCellData(sheet: string, sr: number, sc: number, dr: number, dc: number): void {
    const raw = this.getRaw(sheet, sr, sc)
    const f = this.getFormula(sheet, sr, sc)
    const st = { ...this.getStyle(sheet, sr, sc) }
    const df = f ? (sr !== dr || sc !== dc ? shiftFormula(f, dr - sr, dc - sc) : f) : ''
    if (df) this.setFormula(sheet, dr, dc, df)
    else this.setRawValue(sheet, dr, dc, raw)
    const patch: Record<string, any> = {}
    for (const k of STYLE_KEYS) patch[k] = st[k]
    this.patchStyle(sheet, dr, dc, patch)
  }
  clearCellAll(sheet: string, r: number, c: number): void {
    this.setRawValue(sheet, r, c, '')
    this.setFormula(sheet, r, c, '')
    const patch: Record<string, any> = {}
    for (const k of STYLE_KEYS) patch[k] = undefined
    this.patchStyle(sheet, r, c, patch)
  }
  shiftDelete(sheet: string, rect: CellRect, shift: number): void {
    const R = normRect(rect)
    const d = this.usedDims(sheet)
    const h = R.r2 - R.r1 + 1, w = R.c2 - R.c1 + 1
    if (shift === -4162) { // up
      for (let r = R.r1; r + h <= Math.max(d.rows, R.r2); r++) for (let c = R.c1; c <= R.c2; c++) this.copyCellData(sheet, r + h, c, r, c)
      for (let r = Math.max(R.r1, d.rows - h + 1); r <= Math.max(d.rows, R.r2); r++) for (let c = R.c1; c <= R.c2; c++) this.clearCellAll(sheet, r, c)
    } else if (shift === -4159) { // left
      for (let c = R.c1; c + w <= Math.max(d.cols, R.c2); c++) for (let r = R.r1; r <= R.r2; r++) this.copyCellData(sheet, r, c + w, r, c)
      for (let c = Math.max(R.c1, d.cols - w + 1); c <= Math.max(d.cols, R.c2); c++) for (let r = R.r1; r <= R.r2; r++) this.clearCellAll(sheet, r, c)
    } else { // down/etc: clear
      for (let r = R.r1; r <= R.r2; r++) for (let c = R.c1; c <= R.c2; c++) this.clearCellAll(sheet, r, c)
    }
  }
  shiftInsert(sheet: string, rectIn: CellRect, shift: number): void {
    const R = normRect(rectIn)
    const d = this.usedDims(sheet)
    const h = R.r2 - R.r1 + 1, w = R.c2 - R.c1 + 1
    if (shift === -4161) { // right
      const maxC = Math.max(d.cols, R.c2)
      for (let c = maxC; c >= R.c1 + w; c--) for (let r = R.r1; r <= R.r2; r++) this.copyCellData(sheet, r, c - w, r, c)
      for (let c = R.c1; c < R.c1 + w; c++) for (let r = R.r1; r <= R.r2; r++) this.clearCellAll(sheet, r, c)
    } else { // down
      const maxR = Math.max(d.rows, R.r2)
      for (let r = maxR; r >= R.r1 + h; r--) for (let c = R.c1; c <= R.c2; c++) this.copyCellData(sheet, r - h, c, r, c)
      for (let r = R.r1; r < R.r1 + h; r++) for (let c = R.c1; c <= R.c2; c++) this.clearCellAll(sheet, r, c)
    }
  }

  // ---- 表单入口（延迟创建）----
  getOrCreateForm(name: string): VbaFormRuntime | null {
    const l = name.toLowerCase()
    if (this.forms.has(l)) return this.forms.get(l)!
    if (!isFormCandidate(this, l)) return null
    const form = new VbaFormRuntime(this, name)
    this.forms.set(l, form)
    return form
  }

  // ---- 文件 I/O ----
  fileByNum(n: number): VbaFileHandle {
    const h = this.files.get(n)
    if (!h) throw new VbaError(`文件未打开或文件号无效: ${n}`, 52)
    return h
  }
  async flushFile(h: VbaFileHandle): Promise<void> {
    if (!h.dirty) return
    const res = await vbaBridgeFs({ op: 'writeText', path: h.path, content: h.text, encoding: 'utf-8' })
    if (!res.ok) throw new VbaError(`写入文件失败: ${h.path} ${res.error || ''}`, 75)
    h.dirty = false
  }
  async openVbaFile(pathExpr: string, mode: string, _access: string, num: number): Promise<void> {
    const path = this.resolvePath(pathExpr)
    const textPath = path
    if (this.files.has(num)) throw new VbaError(`文件号已被占用: #${num}`, 55)
    if (mode === 'input') {
      const res = await vbaBridgeFs({ op: 'read', path: textPath })
      if (!res.ok || !res.data) throw new VbaError(`找不到文件: ${pathExpr}`, 53)
      const text = decodeAutoBytes(b64ToBytes(res.data))
      this.files.set(num, { num, path: textPath, mode, text, pos: 0, dirty: false })
      return
    }
    if (mode === 'output') {
      this.files.set(num, { num, path: textPath, mode, text: '', pos: 0, dirty: true })
      await this.flushFile(this.files.get(num)!)
      return
    }
    if (mode === 'append') {
      let text = ''
      const ex = await vbaBridgeFs({ op: 'read', path: textPath })
      if (ex.ok && ex.data) text = decodeAutoBytes(b64ToBytes(ex.data))
      this.files.set(num, { num, path: textPath, mode, text, pos: text.length, dirty: false })
      return
    }
    if (mode === 'binary') {
      const ex = await vbaBridgeFs({ op: 'read', path: textPath })
      const data = ex.ok && ex.data ? b64ToBytes(ex.data) : new Uint8Array()
      const text = decodeAutoBytes(data)
      this.files.set(num, { num, path: textPath, mode: 'input', text, pos: 0, dirty: false })
      return
    }
    throw new VbaError(`不支持的 Open 模式: ${mode}`, 5)
  }
  async closeVbaFiles(nums: number[]): Promise<void> {
    if (!nums.length) nums = Array.from(this.files.keys())
    for (const n of nums) {
      const h = this.files.get(n)
      if (!h) throw new VbaError(`文件未打开: #${n}`, 52)
      await this.flushFile(h)
      this.files.delete(n)
    }
  }
  async closeAllFiles(): Promise<void> {
    for (const h of this.files.values()) {
      try { await this.flushFile(h) } catch { /* 收尾时忽略 */ }
    }
    this.files.clear()
  }
  async printToFile(h: VbaFileHandle, text: string): Promise<void> {
    if (h.mode === 'input') throw new VbaError('不能向只读文件写入', 54)
    h.text = h.text.slice(0, h.pos) + text + h.text.slice(h.pos)
    h.pos += text.length
    h.dirty = true
    await this.flushFile(h)
  }
  readLineFromHandle(h: VbaFileHandle): string {
    if (h.pos >= h.text.length) return ''
    let end = h.text.indexOf('\n', h.pos)
    let line: string
    if (end < 0) { line = h.text.slice(h.pos); h.pos = h.text.length }
    else { line = h.text.slice(h.pos, end); h.pos = end + 1 }
    return line.replace(/\r$/, '')
  }
  readInputToken(h: VbaFileHandle): any {
    // 跳过空白/逗号
    while (h.pos < h.text.length && /[\s,]/.test(h.text[h.pos])) h.pos++
    if (h.pos >= h.text.length) return ''
    if (h.text[h.pos] === '"') {
      h.pos++
      let s = ''
      while (h.pos < h.text.length) {
        const ch = h.text[h.pos++]
        if (ch === '"') {
          if (h.text[h.pos] === '"') { s += '"'; h.pos++; continue }
          break
        }
        s += ch
      }
      return s
    }
    let s = ''
    while (h.pos < h.text.length && !/[\n\r,]/.test(h.text[h.pos])) {
      s += h.text[h.pos++]
      if (h.text[h.pos] === ',') { h.pos++; break }
    }
    s = s.trim()
    if (s === '') return ''
    if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return Number(s)
    return s
  }

  // ---- FSO 辅助 ----
  async getFolderObj(path: string): Promise<any> {
    const res = await vbaBridgeFs({ op: 'stat', path })
    if (!res.ok || !res.exists || !res.isDir) throw new VbaError(`找不到文件夹: ${path}`, 76)
    const ls = await vbaBridgeFs({ op: 'list', path })
    return makeFolderObj(this, path, ls.entries || [], res.modTime || 0)
  }
  async createFsoTextFile(pathIn: string, overwrite: boolean, unicode: boolean): Promise<any> {
    const p = this.resolvePath(pathIn)
    const ex = await vbaBridgeFs({ op: 'stat', path: p })
    if (ex.exists && !overwrite) throw new VbaError(`文件已存在: ${pathIn}`, 58)
    const encoding = unicode ? 'utf-16le' : 'utf-8'
    const res = await vbaBridgeFs({ op: 'writeText', path: p, content: '', encoding })
    if (!res.ok) throw new VbaError(`创建文件失败: ${res.error || ''}`, 76)
    return makeFsoStream(this, p, 'write', encoding, '')
  }
  async openFsoTextFile(pathIn: string, iomode: number, create: number, format: number): Promise<any> {
    const p = this.resolvePath(pathIn)
    const encoding = format === -1 ? 'utf-16le' : 'utf-8'
    if (iomode === 1) {
      const res = await vbaBridgeFs({ op: 'read', path: p })
      if (!res.ok || !res.data) {
        if (create) { await vbaBridgeFs({ op: 'writeText', path: p, content: '', encoding }); return makeFsoStream(this, p, 'read', encoding, '') }
        throw new VbaError(`找不到文件: ${pathIn}`, 53)
      }
      return makeFsoStream(this, p, 'read', encoding, decodeAutoBytes(b64ToBytes(res.data)))
    }
    if (iomode === 2) {
      const res = await vbaBridgeFs({ op: 'writeText', path: p, content: '', encoding })
      if (!res.ok) throw new VbaError(`无法写入文件: ${pathIn}`, 76)
      return makeFsoStream(this, p, 'write', encoding, '')
    }
    if (iomode === 8) {
      const ex = await vbaBridgeFs({ op: 'read', path: p })
      const text = ex.ok && ex.data ? decodeAutoBytes(b64ToBytes(ex.data)) : ''
      return makeFsoStream(this, p, 'append', encoding, text)
    }
    throw new VbaError(`OpenTextFile 模式无效: ${iomode}`, 5)
  }
  async appInputBox(args: any[]): Promise<any> {
    const prompt = toStr(getArg(args, 0, ['prompt']))
    const title = toStr(getArg(args, 1, ['title']))
    const def = getArg(args, 2, ['default'])
    const typeArg = getArg(args, 7, ['type'])
    const type = typeArg === undefined ? 2 : Math.trunc(toNum(typeArg))
    const res = await showInputBoxUi({ prompt, title: title || '输入', defaultValue: def === undefined ? '' : toStr(def) })
    if (res === null) return false
    if (type === 8) {
      const rc = this.parseRect(this.activeSheetName(), res.trim() || 'A1')
      return makeRange(this, rc)
    }
    if (type === 1) { const n = Number(res); return isNaN(n) ? 0 : n }
    if (type === 4) return truthy(res)
    if (type === 2) return res
    return res
  }
  async builtinInputBox(args: any[]): Promise<string> {
    const prompt = toStr(getArg(args, 0, ['prompt']))
    const title = toStr(getArg(args, 1, ['title']))
    const def = getArg(args, 2, ['default'])
    const res = await showInputBoxUi({ prompt, title: title || '输入', defaultValue: def === undefined ? '' : toStr(def) })
    return res === null ? '' : res
  }
  async handleDir(args: any[]): Promise<string> {
    const first = args.length ? args[0] : undefined
    if (first !== undefined && first !== null && String(first) !== '') {
      const raw = toPosixPath(String(first))
      const resolved = this.resolvePath(raw)
      let items: string[] = []
      if (/[*?]/.test(raw)) {
        const base = this.dirNameOfPattern(resolved)
        const pat = baseName(resolved)
        const res = await vbaBridgeFs({ op: 'glob', path: base, pattern: pat })
        items = (res.paths || []).map(p => baseName(p)).sort((a, b) => a.localeCompare(b))
      } else {
        const st = await vbaBridgeFs({ op: 'stat', path: resolved })
        if (st.ok && st.exists) items = [baseName(resolved)]
      }
      this.dirState = { items, idx: 0 }
      return items.length ? items[0] : ''
    }
    if (!this.dirState) return ''
    this.dirState.idx++
    if (this.dirState.idx >= this.dirState.items.length) { this.dirState = null; return '' }
    return this.dirState.items[this.dirState.idx]
  }
  dirNameOfPattern(p: string): string {
    const i = p.lastIndexOf('/')
    if (i < 0) return '.'
    return i === 0 ? '/' : p.slice(0, i)
  }
  async runMacroByName(name: string, args: any[]): Promise<any> {
    const l = name.toLowerCase()
    if (this.procs.has(l)) return this.runProc(l, args)
    throw new VbaError(`找不到宏过程: ${name}`, 13)
  }

  // ---- 过程执行 ----
  makeCtx(proc: Proc | null): Ctx {
    const ctx: Ctx = { proc, labels: new Map(), handler: null, resumeNext: false, err: this.errState, withStack: [] }
    if (proc) {
      proc.body.forEach((st: any, i: number) => { if (st.t === 'label') ctx.labels.set(st.name, i) })
    }
    return ctx
  }
  async runProc(name: string, args: any[], refs?: (any | null)[]): Promise<any> {
    const proc = this.procs.get(name.toLowerCase())
    if (!proc) throw new VbaError(`找不到宏过程: ${name}`, 13)
    const scope = new Scope(this.globals)
    const ctx = this.makeCtx(proc)
    scope.declare(proc.name, proc.kind === 'function' ? '' : undefined)
    let ai = 0
    for (const p of proc.params) {
      if (p.paramArray) { scope.declare(p.name, args.slice(ai)); ai = args.length; continue }
      let val: any
      if (ai < args.length && args[ai] !== undefined) val = args[ai]
      else if (p.defaultExpr) { try { val = await this.evalExpr(p.defaultExpr, scope, ctx) } catch { val = '' } }
      else val = p.optional ? '' : ''
      const ref = refs && refs[ai]
      if (ref && p.byRef) scope.declareRef(p.name, ref)
      else scope.declare(p.name, val)
      ai++
    }
    try {
      const sig = await this.execFunctionBody(proc.body, scope, ctx)
      void sig
      if (proc.kind === 'function') return scope.get(proc.name)
      return undefined
    } catch (e) {
      if (e instanceof EndSignal) return undefined
      throw e
    }
  }
  async execEventProc(proc: Proc, scope: Scope, args: any[]): Promise<void> {
    const ctx = this.makeCtx(proc)
    let ai = 0
    for (const p of proc.params) {
      if (p.paramArray) { scope.declare(p.name, args.slice(ai)); ai = args.length; continue }
      scope.declare(p.name, args[ai] !== undefined ? args[ai] : '')
      ai++
    }
    try {
      await this.execFunctionBody(proc.body, scope, ctx)
    } catch (e) {
      if (e instanceof EndSignal) return
      throw e
    }
  }

  async execFunctionBody(body: any[], scope: Scope, ctx: Ctx): Promise<any> {
    let i = 0
    while (i < body.length) {
      const st = body[i]
      if (st.t === 'label') { i++; continue }
      try {
        const sig = await this.execStmt(st, scope, ctx)
        if (sig instanceof JumpSignal) {
          const li = ctx.labels.get(sig.label)
          ctx.handler = null
          if (li === undefined) throw sig.err
          i = li + 1; continue
        }
        if (sig && sig.kind === 'goto') {
          const li = ctx.labels.get(sig.label)
          if (li === undefined) throw new VbaError(`找不到标签: ${sig.label}`)
          i = li + 1; continue
        }
        if (sig && sig.kind === 'exit') {
          if (sig.what === 'sub' || sig.what === 'function' || sig.what === 'property') return sig
          return sig
        }
      } catch (e: any) {
        if (e instanceof EndSignal) throw e
        if (e instanceof JumpSignal) {
          const li = ctx.labels.get(e.label)
          ctx.handler = null
          if (li === undefined) throw e.err
          i = li + 1; continue
        }
        if (!(e instanceof VbaError)) throw e
        this.errState.num = e.vbaNum
        this.errState.desc = e.message
        if (ctx.resumeNext) { i++; continue }
        if (ctx.handler) {
          const li = ctx.labels.get(ctx.handler)
          ctx.handler = null
          if (li !== undefined) { i = li + 1; continue }
        }
        throw e
      }
      i++
    }
    return null
  }

  async runNested(body: any[], scope: Scope, ctx: Ctx): Promise<any> {
    let i = 0
    while (i < body.length) {
      const st = body[i]
      if (st.t === 'label') { i++; continue }
      try {
        const sig = await this.execStmt(st, scope, ctx)
        if (sig) {
          if (sig.kind === 'goto') return sig
          if (sig.kind === 'exit') return sig
          return sig
        }
      } catch (e: any) {
        if (e instanceof EndSignal) throw e
        if (e instanceof JumpSignal) return e
        if (!(e instanceof VbaError)) throw e
        this.errState.num = e.vbaNum
        this.errState.desc = e.message
        if (ctx.resumeNext) { i++; continue }
        if (ctx.handler) return new JumpSignal(ctx.handler, e)
        throw e
      }
      i++
    }
    return null
  }

  makeArrayFromBounds(bounds: any[] | null, scope: Scope, ctx: Ctx): Promise<VbaArray> {
    return (async () => {
      if (!bounds || !bounds.length) return new VbaArray([{ lo: 0, hi: -1 }])
      const dims: { lo: number; hi: number }[] = []
      for (const b of bounds) {
        const lo = b.lo ? Math.trunc(toNum(await this.evalExpr(b.lo, scope, ctx))) : 0
        const hi = Math.trunc(toNum(await this.evalExpr(b.hi, scope, ctx)))
        dims.push({ lo, hi })
      }
      return new VbaArray(dims)
    })()
  }
  newObjectByClass(className: string): any {
    const c = className.toLowerCase()
    if (c === 'collection') return makeCollection()
    if (c === 'dictionary' || c === 'scripting.dictionary') return makeDict()
    if (c === 'scripting.filesystemobject' || c === 'filesystemobject') return makeFso(this)
    throw new VbaError(`不支持的 New 类型: ${className}`, 429)
  }
  assignConst(scope: Scope, name: string, value: any) {
    scope.declare(name, value)
  }
  withTop(ctx: Ctx): any {
    if (!ctx.withStack.length) throw new VbaError('无效的 . 成员访问（不在 With 块内）', 5)
    return ctx.withStack[ctx.withStack.length - 1]
  }

  async execStmt(st: any, scope: Scope, ctx: Ctx): Promise<any> {
    switch (st.t) {
      case 'noop': case 'label': return null
      case 'dim': {
        for (const d of st.decls) {
          let val: any = ''
          if (d.dims) {
            val = await this.makeArrayFromBounds(d.bounds, scope, ctx)
          } else if (d.asType) {
            const t = d.asType.toLowerCase()
            if (t.startsWith('new:')) val = this.newObjectByClass(t.slice(4))
            else if (this.types.has(t)) {
              const td = this.types.get(t)!
              const obj: any = {}
              for (const f of td.fields) obj[f.name.toLowerCase()] = f.dims ? new VbaArray([{ lo: 0, hi: 10 }]) : ''
              val = obj
            }
          }
          scope.declare(d.name, val)
        }
        return null
      }
      case 'const': {
        for (const d of st.decls) {
          const val = await this.evalExpr(d.value, scope, ctx)
          scope.declare(d.name, val)
        }
        return null
      }
      case 'redim': {
        for (const d of st.decls) {
          const old = scope.get(d.name)
          const arr = await this.makeArrayFromBounds(d.bounds, scope, ctx)
          if (st.preserve && old && old.__vbaArray) {
            for (let i = 0; i < arr.data.length; i++) {
              if (i < old.data.length) arr.data[i] = old.data[i]
            }
          }
          scope.set(d.name, arr)
        }
        return null
      }
      case 'erase': {
        for (const t of st.targets) {
          if (t.t === 'id') {
            const old = scope.get(t.v)
            if (old && old.__vbaArray) scope.set(t.v, new VbaArray(old.dims.map((d: any) => ({ ...d }))))
            else scope.set(t.v, [])
          }
        }
        return null
      }
      case 'onerror':
        if (st.mode === 'resume') { ctx.resumeNext = true; ctx.handler = null }
        else if (st.mode === 'goto') { ctx.handler = st.label; ctx.resumeNext = false }
        else { ctx.handler = null; ctx.resumeNext = false }
        return null
      case 'goto': return { kind: 'goto', label: st.label }
      case 'exit': return { kind: 'exit', what: st.what }
      case 'assign': {
        const val = st.value && st.value.t === 'empty' ? '' : await this.evalExpr(st.value, scope, ctx)
        if (st.isSet && val == null) { /* Nothing */ }
        if (st.target.t === 'id') { scope.set(st.target.v, val); return null }
        await this.assignTarget(st.target, val, scope, ctx)
        if (st.isSet && (val === null || val === undefined)) {
          // Set obj = Nothing 后的后续访问会触发错误
        }
        return null
      }
      case 'callstmt':
        await this.evalExpr(st.call, scope, ctx)
        return null
      case 'exprstmt':
        await this.evalExpr(st.expr, scope, ctx)
        return null
      case 'if': {
        for (const br of st.branches) {
          const c = await this.evalExpr(br.cond, scope, ctx)
          if (truthy(c)) return await this.runNested(br.body, scope, ctx)
        }
        if (st.elseBody && st.elseBody.length) return await this.runNested(st.elseBody, scope, ctx)
        return null
      }
      case 'with': {
        const obj = await this.evalExpr(st.obj, scope, ctx)
        if (obj == null) throw new VbaError('With 对象为空', 91)
        ctx.withStack.push(obj)
        try {
          return await this.runNested(st.body, scope, ctx)
        } finally {
          ctx.withStack.pop()
        }
      }
      case 'select': {
        const v = await this.evalExpr(st.expr, scope, ctx)
        let matched = false
        for (const c of st.cases) {
          let ok = false
          for (const test of c.tests) {
            if (test.op === 'eq') {
              const x = await this.evalExpr(test.expr, scope, ctx)
              if (this.cmp(v, x) === 0) ok = true
            } else if (test.op === 'range') {
              const lo = await this.evalExpr(test.lo, scope, ctx)
              const hi = await this.evalExpr(test.hi, scope, ctx)
              if (this.cmp(v, lo) >= 0 && this.cmp(v, hi) <= 0) ok = true
            } else {
              const x = await this.evalExpr(test.expr, scope, ctx)
              const c0 = this.cmp(v, x)
              const op = test.cmp
              if ((op === '=' && c0 === 0) || (op === '<>' && c0 !== 0) || (op === '<' && c0 < 0) || (op === '>' && c0 > 0) || (op === '<=' && c0 <= 0) || (op === '>=' && c0 >= 0)) ok = true
            }
            if (ok) break
          }
          if (ok) {
            matched = true
            const sig = await this.runNested(c.body, scope, ctx)
            if (sig) {
              if (sig.kind === 'exit' && (sig.what === 'select' || sig.what === 'sub' || sig.what === 'function')) {
                if (sig.what === 'select') return null
                return sig
              }
              return sig
            }
            break
          }
        }
        if (!matched && st.elseBody && st.elseBody.length) {
          const sig = await this.runNested(st.elseBody, scope, ctx)
          if (sig) {
            if (sig.kind === 'exit' && sig.what === 'select') return null
            return sig
          }
        }
        return null
      }
      case 'for': {
        const from = toNum(await this.evalExpr(st.from, scope, ctx))
        const to = toNum(await this.evalExpr(st.to, scope, ctx))
        const step = toNum(await this.evalExpr(st.step, scope, ctx)) || 1
        let v = from
        let guard = 0
        for (; step > 0 ? v <= to : v >= to; v += step) {
          if (++guard > 5000000) throw new VbaError('循环次数过多，已中止')
          scope.set(st.v, v)
          const sig = await this.runNested(st.body, scope, ctx)
          if (sig instanceof JumpSignal) return sig
          if (sig && sig.kind === 'goto') return sig
          if (sig && sig.kind === 'exit') {
            if (sig.what === 'for') break
            return sig
          }
        }
        return null
      }
      case 'foreach': {
        const arr = await this.evalExpr(st.expr, scope, ctx)
        let items: any[] = []
        if (Array.isArray(arr)) items = arr
        else if (arr && arr.__vbaArray) items = arr.data.slice()
        else if (arr && typeof arr[Symbol.iterator] === 'function') items = Array.from(arr)
        else if (arr && typeof arr.itemGet === 'function') {
          // 集合/Dictionary 可枚举
          const cnt = arr.vget ? arr.vget('count') : 0
          for (let i = 1; i <= cnt; i++) items.push(arr.itemGet(i))
        }
        for (const it of items) {
          scope.set(st.v, it)
          const sig = await this.runNested(st.body, scope, ctx)
          if (sig instanceof JumpSignal) return sig
          if (sig && sig.kind === 'goto') return sig
          if (sig && sig.kind === 'exit') {
            if (sig.what === 'for') break
            return sig
          }
        }
        return null
      }
      case 'while': {
        let guard = 0
        while (truthy(await this.evalExpr(st.cond, scope, ctx))) {
          if (++guard > 5000000) throw new VbaError('循环次数过多，已中止')
          const sig = await this.runNested(st.body, scope, ctx)
          if (sig instanceof JumpSignal) return sig
          if (sig && sig.kind === 'goto') return sig
          if (sig && sig.kind === 'exit') {
            if (sig.what === 'do' || sig.what === 'while') break
            return sig
          }
        }
        return null
      }
      case 'do': {
        let guard = 0
        for (;;) {
          if (++guard > 5000000) throw new VbaError('循环次数过多，已中止')
          if (st.cond !== null && st.cond !== undefined) {
            const c = truthy(await this.evalExpr(st.cond, scope, ctx))
            if (st.until ? c : !c) break
          }
          const sig = await this.runNested(st.body, scope, ctx)
          if (sig instanceof JumpSignal) return sig
          if (sig && sig.kind === 'goto') return sig
          if (sig && sig.kind === 'exit') {
            if (sig.what === 'do' || sig.what === 'while') break
            return sig
          }
          if (st.postCond !== null && st.postCond !== undefined) {
            const c = truthy(await this.evalExpr(st.postCond, scope, ctx))
            if (st.postUntil ? c : !c) break
          }
        }
        return null
      }
      case 'open': {
        const path = toStr(await this.evalExpr(st.path, scope, ctx))
        const num = Math.trunc(toNum(await this.evalExpr(st.file, scope, ctx)))
        await this.openVbaFile(path, st.mode, st.access, num)
        return null
      }
      case 'close': {
        const nums: number[] = []
        for (const e of st.nums) nums.push(Math.trunc(toNum(await this.evalExpr(e, scope, ctx))))
        await this.closeVbaFiles(nums)
        return null
      }
      case 'print': {
        const num = Math.trunc(toNum(await this.evalExpr(st.file, scope, ctx)))
        const h = this.fileByNum(num)
        let out = ''
        if (!st.items.length) out = '\r\n'
        else {
          for (let i = 0; i < st.items.length; i++) {
            const item = st.items[i]
            const val = await this.evalExpr(item.expr, scope, ctx)
            out += toStr(val)
            const next = st.items[i + 1]
            if (item.sepAfter === ',') out += '\t'
            if (!next && item.sepAfter === '') out += '\r\n'
          }
        }
        await this.printToFile(h, out)
        return null
      }
      case 'write': {
        const num = Math.trunc(toNum(await this.evalExpr(st.file, scope, ctx)))
        const h = this.fileByNum(num)
        const parts: string[] = []
        for (const a of st.args) {
          const v = await this.evalExpr(a, scope, ctx)
          if (typeof v === 'string') parts.push('"' + v.replace(/"/g, '""') + '"')
          else if (typeof v === 'boolean') parts.push(v ? '#TRUE#' : '#FALSE#')
          else if (v instanceof Date) parts.push(String(excelSerial(v)))
          else if (v == null) parts.push('#NULL#')
          else parts.push(String(v))
        }
        await this.printToFile(h, parts.join(',') + '\r\n')
        return null
      }
      case 'lineinput': {
        const num = Math.trunc(toNum(await this.evalExpr(st.file, scope, ctx)))
        const h = this.fileByNum(num)
        if (h.mode !== 'input') throw new VbaError('文件不是以 Input 方式打开', 54)
        const line = this.readLineFromHandle(h)
        if (st.target.t === 'id') scope.set(st.target.v, line)
        else await this.assignTarget(st.target, line, scope, ctx)
        return null
      }
      case 'fileinput': {
        const num = Math.trunc(toNum(await this.evalExpr(st.file, scope, ctx)))
        const h = this.fileByNum(num)
        if (h.mode !== 'input') throw new VbaError('文件不是以 Input 方式打开', 54)
        for (const t of st.targets) {
          const tok = this.readInputToken(h)
          if (t.t === 'id') scope.set(t.v, tok)
          else await this.assignTarget(t, tok, scope, ctx)
        }
        return null
      }
      case 'seek': {
        const num = Math.trunc(toNum(await this.evalExpr(st.file, scope, ctx)))
        const h = this.fileByNum(num)
        const pos = Math.trunc(toNum(await this.evalExpr(st.pos, scope, ctx)))
        h.pos = Math.max(0, pos - 1)
        return null
      }
      case 'fsop': {
        if (st.op === 'chdrive') return null
        const raw = st.path ? toStr(await this.evalExpr(st.path, scope, ctx)) : ''
        if (st.op === 'chdir') { this.cwd = this.resolvePath(raw); return null }
        if (st.op === 'mkdir') {
          const res = await vbaBridgeFs({ op: 'mkdir', path: this.resolvePath(raw) })
          if (!res.ok) throw new VbaError(`创建目录失败: ${res.error || ''}`, 76)
          return null
        }
        if (st.op === 'rmdir') {
          const res = await vbaBridgeFs({ op: 'delete', path: this.resolvePath(raw), recursive: false })
          if (!res.ok) throw new VbaError(`删除目录失败: ${res.error || ''}`, 75)
          return null
        }
        if (st.op === 'kill') {
          if (/[*?]/.test(raw)) {
            const resolved = this.resolvePath(raw)
            const base = this.dirNameOfPattern(resolved)
            const pat = baseName(resolved)
            const gl = await vbaBridgeFs({ op: 'glob', path: base, pattern: pat })
            for (const p of gl.paths || []) await vbaBridgeFs({ op: 'delete', path: p })
          } else {
            const res = await vbaBridgeFs({ op: 'delete', path: this.resolvePath(raw) })
            if (!res.ok) throw new VbaError(`删除文件失败: ${res.error || ''}`, 53)
          }
          return null
        }
        return null
      }
      case 'filecopy': {
        const src = this.resolvePath(toStr(await this.evalExpr(st.src, scope, ctx)))
        const dst = this.resolvePath(toStr(await this.evalExpr(st.dst, scope, ctx)))
        const res = await vbaBridgeFs({ op: 'copy', path: src, path2: dst })
        if (!res.ok) throw new VbaError(`文件复制失败: ${res.error || ''}`, 53)
        return null
      }
      case 'rename': {
        const src = this.resolvePath(toStr(await this.evalExpr(st.src, scope, ctx)))
        const dst = this.resolvePath(toStr(await this.evalExpr(st.dst, scope, ctx)))
        const res = await vbaBridgeFs({ op: 'move', path: src, path2: dst })
        if (!res.ok) throw new VbaError(`重命名失败: ${res.error || ''}`, 53)
        return null
      }
      case 'load': {
        const obj = st.expr ? await this.evalExpr(st.expr, scope, ctx) : null
        if (obj && typeof obj.__load === 'function') obj.__load()
        return null
      }
      case 'unload': {
        const obj = st.expr ? await this.evalExpr(st.expr, scope, ctx) : null
        if (obj && typeof obj.__unload === 'function') await obj.__unload()
        else if (obj instanceof VbaFormRuntime) await obj.unload()
        return null
      }
      case 'end': case 'stop': throw new EndSignal()
      case 'randomize': case 'beep': case 'doevents': return null
      default:
        throw new VbaError('不支持的语句: ' + st.t)
    }
  }

  async assignTarget(target: any, val: any, scope: Scope, ctx: Ctx): Promise<void> {
    if (target.t === 'id') { scope.set(target.v, val); return }
    if (target.t === 'withMember') {
      const obj = this.withTop(ctx)
      this.setProp(obj, target.name, val)
      return
    }
    if (target.t === 'member') {
      const obj = await this.evalExpr(target.obj, scope, ctx)
      this.setProp(obj, target.name, val)
      return
    }
    if (target.t === 'call') {
      const callee = target.callee
      const args = await this.evalArgs(target.args, scope, ctx)
      if (callee.t === 'id') {
        const v = scope.get(callee.v)
        if (v && v.__vbaArray) { v.set(args.map((x: any) => Math.trunc(toNum(x))), val); return }
        if (v && typeof v.itemSet === 'function') { v.itemSet(args[0], val); return }
        if (Array.isArray(v)) {
          if (args.length === 1) { v[Math.trunc(toNum(args[0]))] = val; return }
          let cur: any = v
          for (let i = 0; i < args.length - 1; i++) cur = cur[Math.trunc(toNum(args[i]))]
          cur[Math.trunc(toNum(args[args.length - 1]))] = val
          return
        }
        throw new VbaError(`无法给 ${callee.v} 赋值`, 13)
      }
      if (callee.t === 'member' || callee.t === 'withMember') {
        const obj = callee.t === 'member' ? await this.evalExpr(callee.obj, scope, ctx) : this.withTop(ctx)
        const prop = this.getProp(obj, callee.name)
        if (prop && prop.__vbaArray) { prop.set(args.map((x: any) => Math.trunc(toNum(x))), val); return }
        if (prop && typeof prop.itemSet === 'function') { prop.itemSet(args[0], val); return }
        if (Array.isArray(prop)) { prop[Math.trunc(toNum(args[0]))] = val; return }
        throw new VbaError('不支持该赋值目标', 13)
      }
      const obj2 = await this.evalExpr(callee, scope, ctx)
      if (obj2 && obj2.__vbaArray) { obj2.set(args.map((x: any) => Math.trunc(toNum(x))), val); return }
      if (obj2 && typeof obj2.itemSet === 'function') { obj2.itemSet(args[0], val); return }
      if (Array.isArray(obj2)) { obj2[Math.trunc(toNum(args[0]))] = val; return }
    }
    throw new VbaError('不支持的赋值目标', 5)
  }

  getProp(obj: any, name: string): any {
    if (obj == null) throw new VbaError(`对象为空，无法访问 .${name}`, 91)
    const l = name.toLowerCase()
    if (obj instanceof Date) {
      if (l === 'year') return obj.getFullYear()
      if (l === 'month') return obj.getMonth() + 1
      if (l === 'day') return obj.getDate()
      if (l === 'hour') return obj.getHours()
      if (l === 'minute') return obj.getMinutes()
      if (l === 'second') return obj.getSeconds()
      if (l === 'weekday') return obj.getDay() + 1
      if (l === 'valueoftime' || l === 'value') return obj.getTime()
    }
    if (typeof obj.vget === 'function') {
      let r: any
      try { r = obj.vget(l, name) } catch (e) { throw e }
      if (r !== undefined) return r
    }
    if (typeof obj[l] !== 'undefined') return obj[l]
    if (typeof obj[name] !== 'undefined') return obj[name]
    throw new VbaError(`对象不支持属性或方法 .${name}`, 438)
  }
  setProp(obj: any, name: string, val: any): void {
    if (obj == null) throw new VbaError(`对象为空，无法设置 .${name}`, 91)
    const l = name.toLowerCase()
    if (typeof obj.vset === 'function') {
      if (obj.vset(l, val)) return
      if (typeof obj[l] === 'undefined') throw new VbaError(`对象不支持设置属性 .${name}`, 438)
    }
    if (typeof obj[l] !== 'undefined' || !(obj instanceof Object)) { (obj as any)[l] = val; return }
    obj[l] = val
  }

  async evalExpr(n: any, scope: Scope, ctx: Ctx): Promise<any> {
    if (!n) return undefined
    switch (n.t) {
      case 'num': return n.n
      case 'str': return n.v
      case 'bool': return n.v
      case 'nothing': return null
      case 'null': return null
      case 'empty': return ''
      case 'id': return await this.evalId(n.v, scope, ctx)
      case 'withMember': {
        const obj = this.withTop(ctx)
        return this.getProp(obj, n.name)
      }
      case 'member': {
        const obj = await this.evalExpr(n.obj, scope, ctx)
        return this.getProp(obj, n.name)
      }
      case 'new': return this.newObjectByClass(n.className)
      case 'call': return await this.evalCall(n, scope, ctx)
      case 'un': {
        const v = await this.evalExpr(n.e, scope, ctx)
        if (n.op === 'not') return typeof v === 'number' ? ~v : !truthy(v)
        if (n.op === '-') return -toNum(v)
        return toNum(v)
      }
      case 'bin': {
        if (n.op === 'and' || n.op === 'or' || n.op === 'xor') {
          const a = await this.evalExpr(n.l, scope, ctx)
          const b = await this.evalExpr(n.r, scope, ctx)
          if (typeof a === 'number' && typeof b === 'number') {
            return n.op === 'and' ? (a & b) : n.op === 'or' ? (a | b) : (a ^ b)
          }
          return n.op === 'and' ? (truthy(a) && truthy(b)) : n.op === 'or' ? (truthy(a) || truthy(b)) : (truthy(a) !== truthy(b))
        }
        const a = await this.evalExpr(n.l, scope, ctx)
        const b = await this.evalExpr(n.r, scope, ctx)
        switch (n.op) {
          case '&': return toStr(a) + toStr(b)
          case '+':
            if (typeof a === 'string' && typeof b === 'string') return a + b
            return toNum(a) + toNum(b)
          case '-': return toNum(a) - toNum(b)
          case '*': return toNum(a) * toNum(b)
          case '/': { const d = toNum(b); if (d === 0) throw new VbaError('除数为零', 11); return toNum(a) / d }
          case '\\': { const d = toNum(b); if (d === 0) throw new VbaError('除数为零', 11); return Math.trunc(toNum(a) / d) }
          case 'mod': { const d = toNum(b); if (d === 0) throw new VbaError('除数为零', 11); return toNum(a) % d }
          case '^': return Math.pow(toNum(a), toNum(b))
          case '=': return this.cmp(a, b) === 0
          case '<>': return this.cmp(a, b) !== 0
          case '<': return this.cmp(a, b) < 0
          case '>': return this.cmp(a, b) > 0
          case '<=': return this.cmp(a, b) <= 0
          case '>=': return this.cmp(a, b) >= 0
          case 'is': return a === b || (a == null && b == null)
          case 'like': {
            const pat = toStr(b)
            const rx = '^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.').replace(/#/g, '\\d') + '$'
            return new RegExp(rx).test(toStr(a))
          }
        }
        throw new VbaError('不支持的运算符 ' + n.op)
      }
      default:
        throw new VbaError('不支持的表达式: ' + n.t)
    }
  }
  cmp(a: any, b: any): number {
    if (a && a.__vbaRange) a = a.vget('value')
    if (b && b.__vbaRange) b = b.vget('value')
    if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0
    if (a instanceof Date || b instanceof Date) {
      const na = a instanceof Date ? excelSerial(a) : Number(a)
      const nb = b instanceof Date ? excelSerial(b) : Number(b)
      return na < nb ? -1 : na > nb ? 1 : 0
    }
    if (a == null && b == null) return 0
    if (a == null) a = ''
    if (b == null) b = ''
    if (typeof a === 'boolean' || typeof b === 'boolean') {
      const ta = truthy(a), tb = truthy(b)
      return ta === tb ? 0 : ta ? 1 : -1
    }
    const sa = toStr(a), sb = toStr(b)
    const tsa = sa.trim(), tsb = sb.trim()
    if (/^-?\d+(\.\d+)?$/.test(tsa) && /^-?\d+(\.\d+)?$/.test(tsb)) {
      const na = Number(tsa), nb = Number(tsb)
      return na < nb ? -1 : na > nb ? 1 : 0
    }
    return sa < sb ? -1 : sa > sb ? 1 : 0
  }

  async evalId(name: string, scope: Scope, ctx: Ctx): Promise<any> {
    const l = name.toLowerCase()
    if (name.endsWith('$') || name.endsWith('%')) {
      const base = name.slice(0, -1).toLowerCase()
      if (scope.has(base)) return scope.get(base)
    }
    if (scope.has(l)) return scope.get(l)
    if (l === 'err') return this.makeErrObj()
    if (l === 'thisworkbook' || l === 'activeworkbook') return this.thisWorkbook()
    if (l === 'workbooks') return makeWorkbooks(this)
    if (l === 'worksheets' || l === 'sheets') return makeSheetCollection(this)
    if (l === 'activesheet') return makeSheet(this, this.activeSheetName())
    if (l === 'activecell') return this.activeCell()
    if (l === 'selection') return this.selection()
    if (l === 'application') return this.application()
    if (l === 'worksheetfunction') return this.application().vget('worksheetfunction')
    if (l === 'range' || l === 'cells' || l === 'rows' || l === 'columns') {
      return makeSheet(this, this.activeSheetName()).vget(l)
    }
    if (l in CONSTS) return CONSTS[l]
    if (this.enumConsts.has(l)) return this.enumConsts.get(l)
    if (this.procs.has(l)) return await this.runProc(l, [])
    if (l in BUILTINS) return await BUILTINS[l]([], this, ctx)
    // UserForm 对象（按过程名自动推断控件）
    const form = this.getOrCreateForm(name)
    if (form) return form
    throw new VbaError(`未定义的变量: ${name}`, 424)
  }

  async evalArgs(argNodes: any[], scope: Scope, ctx: Ctx): Promise<any[]> {
    const out: any[] = []
    for (const a of argNodes || []) {
      if (!a || a.t === 'empty') { out.push(undefined); continue }
      if (a.t === 'named') {
        out.push({ __vbaNamed: a.name.toLowerCase(), value: a.value ? await this.evalExpr(a.value, scope, ctx) : undefined })
        continue
      }
      out.push(await this.evalExpr(a, scope, ctx))
    }
    return out
  }

  async evalCall(n: any, scope: Scope, ctx: Ctx): Promise<any> {
    const callee = n.callee
    if (callee.t === 'id') {
      const name = callee.v
      const l = name.toLowerCase()
      // 过程调用：支持 ByRef 变量写回
      if (this.procs.has(l)) {
        if (!scope.has(l)) {
          const proc = this.procs.get(l)!
          const values: any[] = []
          const refs: (any | null)[] = []
          let ai = 0
          for (const argNode of n.args || []) {
            if (!argNode || argNode.t === 'empty') { values.push(undefined); refs.push(null); ai++; continue }
            const val = argNode.t === 'named' ? (argNode.value ? await this.evalExpr(argNode.value, scope, ctx) : undefined) : await this.evalExpr(argNode, scope, ctx)
            const param = proc.params[Math.min(ai, proc.params.length - 1)]
            let ref: any = null
            if (param && param.byRef && argNode.t === 'id' && scope.has(argNode.v)) ref = scope.refFor(argNode.v)
            values.push(val); refs.push(ref); ai++
          }
          return await this.runProc(l, values, refs)
        } else {
          const v = scope.get(l)
          if (typeof v !== 'function' && !(v && (v.itemGet || v.invoke)) && !Array.isArray(v) && !(v && v.__vbaArray)) {
            // 函数名变量仍是返回值默认值 → 视为递归/过程调用
            return await this.runProc(l, await this.evalArgs(n.args || [], scope, ctx))
          }
        }
      }
      if (scope.has(l)) {
        const v = scope.get(l)
        const args = await this.evalArgs(n.args || [], scope, ctx)
        if (typeof v === 'function') return await v(...args)
        if (v && typeof v.itemGet === 'function') return v.itemGet(args[0])
        if (v && typeof v.invoke === 'function') return await v.invoke(args)
        if (v && v.__vbaArray) return v.get(args.map((x: any) => Math.trunc(toNum(x))))
        if (Array.isArray(v)) {
          if (args.length > 1) { let cur: any = v; for (const k of args) cur = cur[Math.trunc(toNum(k))]; return cur }
          return v[Math.trunc(toNum(args[0]))]
        }
        throw new VbaError(`"${name}" 不是可调用的`, 13)
      }
      const args = await this.evalArgs(n.args || [], scope, ctx)
      return await this.callByName(name, args, ctx)
    }
    if (callee.t === 'member' || callee.t === 'withMember') {
      const obj = callee.t === 'member' ? await this.evalExpr(callee.obj, scope, ctx) : this.withTop(ctx)
      if (obj == null) throw new VbaError(`对象为空，无法调用 .${callee.name}`, 91)
      const prop = this.getProp(obj, callee.name)
      const args = await this.evalArgs(n.args || [], scope, ctx)
      if (typeof prop === 'function') return await prop.apply(obj, args)
      if (prop && typeof prop.invoke === 'function') return await prop.invoke(args)
      if (prop && typeof prop.itemGet === 'function') return prop.itemGet(args[0])
      if (prop && prop.__vbaArray) return prop.get(args.map((x: any) => Math.trunc(toNum(x))))
      if (Array.isArray(prop)) {
        if (args.length > 1) { let cur: any = prop; for (const k of args) cur = cur[Math.trunc(toNum(k))]; return cur }
        return prop[Math.trunc(toNum(args[0]))]
      }
      throw new VbaError(`.${callee.name} 不是函数`, 438)
    }
    const f = await this.evalExpr(callee, scope, ctx)
    const args = await this.evalArgs(n.args || [], scope, ctx)
    if (typeof f === 'function') return await f(...args)
    if (f && f.__vbaArray) return f.get(args.map((x: any) => Math.trunc(toNum(x))))
    if (Array.isArray(f)) {
      if (args.length > 1) { let cur: any = f; for (const k of args) cur = cur[Math.trunc(toNum(k))]; return cur }
      return f[Math.trunc(toNum(args[0]))]
    }
    if (f && typeof f.itemGet === 'function') return f.itemGet(args[0])
    if (f && typeof f.invoke === 'function') return await f.invoke(args)
    throw new VbaError('表达式不可调用', 13)
  }

  async callByName(name: string, args: any[], ctx: Ctx): Promise<any> {
    const l = name.toLowerCase()
    if (this.procs.has(l)) return await this.runProc(l, args)
    const b = BUILTINS[l]
    if (b) return await b(args, this, ctx)
    switch (l) {
      case 'range': case 'cells': case 'rows': case 'columns':
        return makeSheet(this, this.activeSheetName()).vget(l)(...args)
      case 'worksheets': case 'sheets': return makeSheetCollection(this)(...args)
      case 'workbooks': return makeWorkbooks(this)(...args)
      default: break
    }
    throw new VbaError(`未定义的函数: ${name}`, 13)
  }
}

// ---------------- UserForm 窗口与控件 ----------------

const CONTROL_EVENTS = ['click', 'change', 'initialize', 'activate', 'deactivate', 'enter', 'exit', 'dblclick', 'keydown', 'keypress', 'keyup', 'mousedown', 'mouseup', 'mousemove', 'terminate', 'queryclose', 'afterupdate', 'beforeupdate', 'gotfocus', 'lostfocus']

let formIdSeq = 0

interface VbaControlState {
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
  obj: any
}

function isFormCandidate(it: Interp, l: string): boolean {
  for (const k of it.procs.keys()) {
    if (k.startsWith(l + '_')) return true
    if ((l === 'userform' || /^userform\d*$/i.test(l)) && k.startsWith('userform_')) return true
  }
  if (/^(userform|frm|form)/i.test(l)) return true
  return false
}

function controlKindFromName(name: string): VbaUiControlKind {
  const l = name.toLowerCase()
  if (l.startsWith('commandbutton')) return 'commandbutton'
  if (l.startsWith('textbox')) return 'textbox'
  if (l.startsWith('combobox')) return 'combobox'
  if (l.startsWith('listbox')) return 'listbox'
  if (l.startsWith('checkbox')) return 'checkbox'
  if (l.startsWith('optionbutton')) return 'optionbutton'
  if (l.startsWith('togglebutton')) return 'togglebutton'
  if (l.startsWith('label')) return 'label'
  if (l.startsWith('frame')) return 'frame'
  if (l.startsWith('image')) return 'image'
  return 'label'
}

function colorStr(v: any): string {
  if (typeof v === 'number' || /^\d+$/.test(String(v))) return rgbToHex(v) || '#f0f0f0'
  return String(v || '#f0f0f0')
}

class VbaFormRuntime implements VbaFormHandle {
  __typeName = 'UserForm'
  id: string
  name: string
  it: Interp
  caption: string
  width = 380
  height = 240
  backColor = '#f0f0f0'
  left = 0
  top = 0
  visible = false
  modal = true
  initialized = false
  terminated = false
  controls = new Map<string, VbaControlState>()
  listeners = new Set<() => void>()
  formEventProcs = new Map<string, Proc>()
  controlEventProcs = new Map<string, Map<string, Proc>>()
  private wrapper: any = null
  private queue: Promise<any> = Promise.resolve()

  constructor(it: Interp, name: string) {
    this.it = it
    this.name = name
    this.caption = name
    this.id = `vbaform_${++formIdSeq}`
    this.discover()
    this.layout()
    this.wrapper = this.makeWrapper()
  }

  discover() {
    const formNameLower = this.name.toLowerCase()
    const found = new Map<string, string>() // lower -> canonical name
    const scanControl = (raw: string) => {
      const l = raw.toLowerCase()
      if (l === formNameLower || l === 'userform' || l === 'me') return
      if (!found.has(l)) found.set(l, raw)
    }
    for (const [key, proc] of this.it.procs) {
      const m = /^(.+)_([a-z]+)$/.exec(key)
      if (!m) continue
      const event = m[2]
      if (!CONTROL_EVENTS.includes(event)) continue
      const prefixRaw = proc.name.slice(0, proc.name.length - event.length - 1)
      const pl = prefixRaw.toLowerCase()
      if (pl === formNameLower || pl === 'userform') {
        if (!this.formEventProcs.has(event)) this.formEventProcs.set(event, proc)
        continue
      }
      scanControl(prefixRaw)
      if (!this.controlEventProcs.has(pl)) this.controlEventProcs.set(pl, new Map())
      this.controlEventProcs.get(pl)!.set(event, proc)
    }
    // 从源码里再扫描控件名（有些控件只在代码里引用，没有事件过程）
    const re = /\b((?:CommandButton|TextBox|ComboBox|ListBox|CheckBox|OptionButton|ToggleButton|Label|Frame|Image)\d+)\b/gi
    let mm: RegExpExecArray | null
    while ((mm = re.exec(this.it.source))) scanControl(mm[1])
    const names = Array.from(found.values()).sort((a, b) => {
      const na = parseInt(a.replace(/^\D+/, ''), 10) || 0
      const nb = parseInt(b.replace(/^\D+/, ''), 10) || 0
      return na - nb || a.localeCompare(b)
    })
    for (const cname of names) {
      const kind = controlKindFromName(cname)
      const ctl: VbaControlState = {
        name: cname, kind,
        caption: kind === 'label' || kind === 'commandbutton' || kind === 'checkbox' || kind === 'optionbutton' || kind === 'togglebutton' || kind === 'frame' ? cname : '',
        text: '', value: kind === 'checkbox' || kind === 'optionbutton' || kind === 'togglebutton' || kind === 'commandbutton' ? false : '',
        left: 20, top: 20, width: 340, height: 24,
        visible: true, enabled: true,
        listItems: [], listIndex: -1, tabIndex: this.controls.size,
        isDefault: false, isCancel: false,
        fontSize: 12, foreColor: '#111827', backColor: '#ffffff',
        multiLine: false, locked: false, obj: null,
      }
      this.controls.set(cname.toLowerCase(), ctl)
    }
    for (const ctl of this.controls.values()) ctl.obj = this.makeControlObject(ctl)
  }

  layout() {
    const all = Array.from(this.controls.values())
    const buttons = all.filter(c => c.kind === 'commandbutton' || c.kind === 'togglebutton')
    const others = all.filter(c => c.kind !== 'commandbutton' && c.kind !== 'togglebutton')
    let y = 18
    for (const c of others) {
      c.left = 20; c.top = y; c.width = 340
      if (c.kind === 'label') c.height = 20
      else if (c.kind === 'textbox') c.height = 26
      else if (c.kind === 'combobox') c.height = 26
      else if (c.kind === 'listbox') c.height = 88
      else if (c.kind === 'checkbox' || c.kind === 'optionbutton') c.height = 22
      else if (c.kind === 'frame') c.height = 50
      else if (c.kind === 'image') c.height = 60
      else c.height = 24
      y += c.height + 8
    }
    if (buttons.length) {
      const bw = Math.max(76, Math.min(110, Math.floor((360 - (buttons.length - 1) * 10) / buttons.length)))
      const totalW = buttons.length * bw + (buttons.length - 1) * 10
      let x = Math.max(12, Math.floor((380 - totalW) / 2))
      for (const b of buttons) {
        b.left = x; b.top = y + 6; b.width = bw; b.height = 28
        x += bw + 10
      }
      y += 28 + 18
    } else {
      y += 10
    }
    this.width = 380
    this.height = Math.max(120, y + 6)
  }

  snapshot(): VbaUiFormSnapshot {
    return {
      id: this.id, name: this.name, caption: this.caption,
      width: this.width, height: this.height, backColor: this.backColor,
      modal: this.modal, left: this.left, top: this.top,
      controls: Array.from(this.controls.values()).map(c => ({
        name: c.name, kind: c.kind, caption: c.caption, text: c.text, value: c.value,
        left: c.left, top: c.top, width: c.width, height: c.height,
        visible: c.visible, enabled: c.enabled, listItems: c.listItems.slice(), listIndex: c.listIndex,
        tabIndex: c.tabIndex, isDefault: c.isDefault, isCancel: c.isCancel,
        fontSize: c.fontSize, foreColor: c.foreColor, backColor: c.backColor,
        multiLine: c.multiLine, locked: c.locked,
      })),
    }
  }
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  emit() {
    for (const fn of this.listeners) { try { fn() } catch { /* ignore */ } }
    notifyFormUi(this.id)
  }
  setPosition(left: number, top: number) {
    this.left = Math.max(0, left); this.top = Math.max(0, top)
    this.emit()
  }

  controlObj(name: string): any {
    const c = this.controls.get(name.toLowerCase())
    return c ? c.obj : undefined
  }
  vget(name: string): any { return this.wrapper ? this.wrapper.vget(name) : undefined }
  vset(name: string, v: any): boolean { return this.wrapper ? this.wrapper.vset(name, v) : false }

  makeControlObject(ctl: VbaControlState): any {
    const runtime = this
    const setListItemsFrom = (v: any) => {
      if (v && v.__vbaArray) ctl.listItems = v.flat1D().map(toStr)
      else if (Array.isArray(v)) ctl.listItems = v.map(toStr)
      else ctl.listItems = []
    }
    const obj: any = {
      __typeName: ctl.kind,
      vget(name: string) {
        switch (name) {
          case 'name': return ctl.name
          case 'caption': return ctl.caption
          case 'text': return ctl.kind === 'combobox' && ctl.listIndex >= 0 ? (ctl.listItems[ctl.listIndex] ?? '') : ctl.text
          case 'value': {
            if (ctl.kind === 'combobox' || ctl.kind === 'listbox') {
              if (ctl.listIndex >= 0) return ctl.listItems[ctl.listIndex] ?? ''
              return ctl.value
            }
            if (ctl.kind === 'textbox') return ctl.text
            return ctl.value
          }
          case 'left': return ctl.left
          case 'top': return ctl.top
          case 'width': return ctl.width
          case 'height': return ctl.height
          case 'visible': return ctl.visible
          case 'enabled': return ctl.enabled
          case 'locked': return ctl.locked
          case 'listindex': return ctl.listIndex
          case 'listcount': return ctl.listItems.length
          case 'list': return (i: any) => ctl.listItems[Math.trunc(toNum(i))] ?? ''
          case 'backcolor': return hexToRgb(ctl.backColor)
          case 'forecolor': return hexToRgb(ctl.foreColor)
          case 'fontsize': return ctl.fontSize
          case 'font': return {
            vget: (p: string) => p === 'size' ? ctl.fontSize : p === 'bold' ? false : p === 'name' ? 'Microsoft YaHei' : undefined,
            vset: (p: string, v: any) => { if (p === 'size') { ctl.fontSize = toNum(v); runtime.emit(); return true } return true },
          }
          case 'additem': return (item: any, idx?: any) => {
            const s = toStr(item)
            if (idx === undefined || idx === null) ctl.listItems.push(s)
            else {
              const i = Math.trunc(toNum(idx))
              ctl.listItems.splice(Math.max(0, Math.min(ctl.listItems.length, i)), 0, s)
            }
            runtime.emit()
          }
          case 'removeitem': return (idx: any) => {
            const i = Math.trunc(toNum(idx))
            if (i >= 0 && i < ctl.listItems.length) ctl.listItems.splice(i, 1)
            if (ctl.listIndex >= ctl.listItems.length) ctl.listIndex = ctl.listItems.length - 1
            runtime.emit()
          }
          case 'clear': return () => { ctl.listItems = []; ctl.listIndex = -1; ctl.text = ''; ctl.value = ''; runtime.emit() }
          case 'setfocus': return () => {}
          case 'copy': case 'cut': case 'paste': return () => {}
          case 'default': return ctl.isDefault
          case 'cancel': return ctl.isCancel
          case 'tag': return ''
          case 'tabindex': return ctl.tabIndex
          case 'multiline': return ctl.multiLine
          default: return undefined
        }
      },
      vset(name: string, v: any) {
        switch (name) {
          case 'caption': ctl.caption = toStr(v); runtime.emit(); return true
          case 'text': ctl.text = toStr(v); ctl.value = ctl.text; runtime.emit(); return true
          case 'value': {
            if (ctl.kind === 'checkbox' || ctl.kind === 'optionbutton' || ctl.kind === 'togglebutton' || ctl.kind === 'commandbutton') {
              ctl.value = truthy(v)
            } else if (ctl.kind === 'combobox' || ctl.kind === 'listbox') {
              const s = toStr(v)
              const idx = ctl.listItems.findIndex(x => x === s)
              ctl.listIndex = idx
              ctl.text = s
              ctl.value = s
            } else {
              ctl.text = toStr(v); ctl.value = ctl.text
            }
            runtime.emit(); return true
          }
          case 'left': ctl.left = toNum(v); runtime.emit(); return true
          case 'top': ctl.top = toNum(v); runtime.emit(); return true
          case 'width': ctl.width = Math.max(0, toNum(v)); runtime.emit(); return true
          case 'height': ctl.height = Math.max(0, toNum(v)); runtime.emit(); return true
          case 'visible': ctl.visible = truthy(v); runtime.emit(); return true
          case 'enabled': ctl.enabled = truthy(v); runtime.emit(); return true
          case 'locked': ctl.locked = truthy(v); runtime.emit(); return true
          case 'listindex': {
            const i = Math.trunc(toNum(v))
            ctl.listIndex = i < 0 || i >= ctl.listItems.length ? -1 : i
            if (ctl.listIndex >= 0) { ctl.text = ctl.listItems[ctl.listIndex]; ctl.value = ctl.text }
            runtime.emit(); return true
          }
          case 'list': setListItemsFrom(v); runtime.emit(); return true
          case 'backcolor': case 'backcolour': ctl.backColor = colorStr(v); runtime.emit(); return true
          case 'forecolor': case 'forecolour': ctl.foreColor = colorStr(v); runtime.emit(); return true
          case 'fontsize': ctl.fontSize = toNum(v); runtime.emit(); return true
          case 'default': ctl.isDefault = truthy(v); runtime.emit(); return true
          case 'cancel': ctl.isCancel = truthy(v); runtime.emit(); return true
          case 'multiline': ctl.multiLine = truthy(v); runtime.emit(); return true
          case 'tabindex': ctl.tabIndex = toNum(v); return true
          case 'tag': return true
          case 'font': return true
          default: return false
        }
      },
    }
    return obj
  }

  makeWrapper(): any {
    const runtime = this
    return {
      __typeName: 'UserForm',
      __load: () => runtime.runInitialize(),
      __unload: () => runtime.unload(),
      vget(name: string) {
        switch (name) {
          case 'caption': return runtime.caption
          case 'name': return runtime.name
          case 'width': return runtime.width
          case 'height': return runtime.height
          case 'left': return runtime.left
          case 'top': return runtime.top
          case 'backcolor': case 'backcolour': return hexToRgb(runtime.backColor)
          case 'forecolor': return 0
          case 'visible': return runtime.visible
          case 'show': return async (a?: any) => runtime.show(a === undefined ? [1] : [a])
          case 'showmodal': return async () => runtime.show([1])
          case 'showmodeless': return () => runtime.show([0])
          case 'hide': return () => runtime.hide()
          case 'repaint': case 'setfocus': return () => {}
          case 'controls': return callable((...a: any[]) => {
            if (typeof a[0] === 'number') {
              const arr = Array.from(runtime.controls.values())
              return arr[Math.trunc(a[0]) - 1]?.obj
            }
            return runtime.controlObj(String(a[0]))
          }, (n: string) => n === 'count' ? runtime.controls.size : undefined)
          case 'font': return { vget: () => undefined, vset: () => true }
          default: {
            const c = runtime.controls.get(name)
            if (c) return c.obj
            return undefined
          }
        }
      },
      vset(name: string, v: any) {
        switch (name) {
          case 'caption': runtime.caption = toStr(v); runtime.emit(); return true
          case 'width': runtime.width = Math.max(50, toNum(v)); runtime.emit(); return true
          case 'height': runtime.height = Math.max(50, toNum(v)); runtime.emit(); return true
          case 'left': runtime.left = toNum(v); runtime.emit(); return true
          case 'top': runtime.top = toNum(v); runtime.emit(); return true
          case 'backcolor': case 'backcolour': runtime.backColor = colorStr(v); runtime.emit(); return true
          case 'startupposition': case 'bordercolor': case 'caption2': return true
          default: return false
        }
      },
    }
  }

  private async runFormEvent(event: string, args: any[] = []) {
    const proc = this.formEventProcs.get(event.toLowerCase())
    if (!proc) return null
    const scope = new Scope(this.it.globals)
    scope.declare('me', this.wrapper)
    scope.declare(this.name, this.wrapper)
    scope.declare('userform', this.wrapper)
    for (const c of this.controls.values()) scope.declare(c.name, c.obj)
    await this.it.execEventProc(proc, scope, args)
    return scope
  }
  async runControlEvent(controlName: string, event: string, args: any[] = []) {
    const ctl = this.controls.get(controlName.toLowerCase())
    if (!ctl) return
    const eventMap = this.controlEventProcs.get(ctl.name.toLowerCase())
    const proc = eventMap?.get(event.toLowerCase())
    if (!proc) return
    const scope = new Scope(this.it.globals)
    scope.declare('me', this.wrapper)
    scope.declare(this.name, this.wrapper)
    scope.declare('userform', this.wrapper)
    for (const c of this.controls.values()) scope.declare(c.name, c.obj)
    await this.it.execEventProc(proc, scope, args)
  }
  private enqueue(fn: () => Promise<void>) {
    this.queue = this.queue.then(fn).catch((e: any) => {
      const msg = e && e.message ? e.message : String(e)
      this.it.logs.push(`[窗口事件] 错误: ${msg}`)
    })
  }

  async runInitialize() {
    if (this.initialized) return
    this.initialized = true
    try { await this.runFormEvent('initialize') } catch (e: any) { this.it.logs.push(`[窗口] Initialize 错误: ${e?.message || e}`) }
    this.emit()
  }

  async show(args: any[]): Promise<void> {
    if (this.terminated) return
    await this.runInitialize()
    const modalArg = args && args.length ? toNum(args[0]) : 1
    const modal = modalArg !== 0
    this.modal = modal
    if (!this.visible) {
      this.visible = true
      if (this.left === 0 && this.top === 0 && typeof window !== 'undefined') {
        this.left = Math.max(20, Math.floor((window.innerWidth - this.width) / 2))
        this.top = Math.max(20, Math.floor((window.innerHeight - this.height - 28) / 2))
      }
    }
    this.emit()
    if (!this._shown) this._shown = true
    const p = showFormUi(this, modal)
    // Activate 在窗口显示后触发（不阻塞）
    this.enqueue(async () => { try { await this.runFormEvent('activate') } catch (e: any) { this.it.logs.push(`[窗口] Activate 错误: ${e?.message || e}`) } })
    if (modal) await p
  }
  private _shown = false
  hide() {
    if (!this.visible) return
    this.visible = false
    this.emit()
    hideFormUi(this)
    this.enqueue(async () => { try { await this.runFormEvent('deactivate') } catch { /* ignore */ } })
  }
  async unload() {
    if (this.terminated) return
    this.terminated = true
    this.visible = false
    this.emit()
    hideFormUi(this)
    try { await this.runFormEvent('terminate') } catch (e: any) { this.it.logs.push(`[窗口] Terminate 错误: ${e?.message || e}`) }
    this.it.forms.delete(this.name.toLowerCase())
  }
  onFormClose() {
    this.enqueue(async () => {
      const proc = this.formEventProcs.get('queryclose')
      if (proc) {
        const scope = new Scope(this.it.globals)
        scope.declare('me', this.wrapper)
        scope.declare(this.name, this.wrapper)
        scope.declare('userform', this.wrapper)
        for (const c of this.controls.values()) scope.declare(c.name, c.obj)
        try {
          await this.it.execEventProc(proc, scope, [0, 0])
          const cancel = truthy(scope.get('cancel'))
          if (cancel) return
        } catch (e: any) { this.it.logs.push(`[窗口] QueryClose 错误: ${e?.message || e}`) }
      }
      await this.unload()
    })
  }
  onControlAction(name: string, action: 'click' | 'change' | 'dblclick' | 'keydown', payload?: any) {
    if (name === '__form__') return
    this.enqueue(async () => {
      const ctl = this.controls.get(name.toLowerCase())
      if (!ctl) return
      if (action === 'click') {
        if (ctl.kind === 'commandbutton') ctl.value = true
        else if (ctl.kind === 'togglebutton') ctl.value = !ctl.value
        this.emit()
        await this.runControlEvent(ctl.name, 'click', [])
        return
      }
      if (action === 'change') {
        if (ctl.kind === 'checkbox' || ctl.kind === 'optionbutton' || ctl.kind === 'togglebutton') {
          ctl.value = truthy(payload)
          if (ctl.kind === 'optionbutton' && ctl.value) {
            for (const c of this.controls.values()) if (c !== ctl && c.kind === 'optionbutton') c.value = false
          }
          this.emit()
          await this.runControlEvent(ctl.name, 'click', [])
          return
        }
        if (ctl.kind === 'listbox') {
          const idx = Math.trunc(toNum(payload))
          ctl.listIndex = idx >= 0 && idx < ctl.listItems.length ? idx : -1
          ctl.value = ctl.listIndex >= 0 ? ctl.listItems[ctl.listIndex] : ''
          this.emit()
          await this.runControlEvent(ctl.name, 'click', [])
          return
        }
        if (ctl.kind === 'combobox') {
          const s = toStr(payload)
          ctl.text = s
          const idx = ctl.listItems.findIndex(x => x === s)
          ctl.listIndex = idx
          ctl.value = s
          this.emit()
          await this.runControlEvent(ctl.name, 'change', [])
          return
        }
        // textbox 等
        ctl.text = toStr(payload)
        ctl.value = ctl.text
        this.emit()
        await this.runControlEvent(ctl.name, 'change', [])
        return
      }
      if (action === 'dblclick') {
        await this.runControlEvent(ctl.name, 'dblclick', [])
        return
      }
      if (action === 'keydown') {
        const keyCode = payload === 'Enter' ? 13 : 0
        await this.runControlEvent(ctl.name, 'keydown', [keyCode, 0])
      }
    })
  }
  setControlValueFromCode() { this.emit() }
}

// ---------------- 内置函数 ----------------

type Builtin = (args: any[], it: Interp, ctx: Ctx) => any

function roundVba(v: number, d = 0): number {
  const p = Math.pow(10, d)
  const n = v * p
  const fl = Math.floor(n)
  const frac = n - fl
  let r: number
  if (Math.abs(frac) === 0.5) {
    // 银行家舍入：向偶数取整
    r = (fl % 2 === 0) ? fl : fl + Math.sign(n)
  } else {
    r = Math.round(n)
  }
  return r / p
}

function formatValue(v: any, fmt: string): string {
  if (v instanceof Date) return vbaFormatDateTime(v, fmt)
  if (typeof v === 'boolean') return v ? 'True' : 'False'
  if (v == null) return ''
  if (typeof v !== 'number') {
    const s = toStr(v)
    const f = fmt.trim()
    const m = /^(0+)$/.exec(f)
    if (m) return s.padStart(m[1].length, '0')
    return s
  }
  const f = fmt.trim()
  if (!f || f.toLowerCase() === 'general') return String(v)
  if (/(yyyy|yy|dd|hh|nn|ss|am\/pm)/i.test(f)) return vbaFormatDateTime(fromExcelSerial(v), f)
  if (f.endsWith('%')) {
    const m = /^(0(?:\.0+)?)%$/.exec(f)
    const dec = m && m[1].includes('.') ? (m[1].split('.')[1] || '').length : 0
    return (v * 100).toFixed(dec) + '%'
  }
  const parts = f.split(';')
  const neg = v < 0
  if (neg && parts.length > 1) return formatValue(Math.abs(v), parts[1])
  const core = parts[0]
  const hasComma = core.includes(',')
  const m2 = /0(?:\.(0+))?/.exec(core)
  const dec = m2 && m2[1] ? m2[1].length : 0
  let out = Math.abs(v).toFixed(dec)
  if (hasComma) {
    const [ip, fp] = out.split('.')
    out = ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (fp !== undefined ? '.' + fp : '')
  }
  const prefix = core.replace(/[0#,.].*$/, '').replace(/"/g, '')
  const suffix = core.replace(/^[^0#]*[0#,.]+/, '').replace(/"/g, '')
  return (neg ? '-' : '') + prefix + out + suffix
}

function parseVal(s: string): number {
  const t = String(s || '').trim()
  const h = /^&[Hh]([0-9A-Fa-f]+)/.exec(t)
  if (h) return parseInt(h[1], 16)
  const m = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(t)
  return m ? Number(m[0]) : 0
}

function dateIntervalAdd(d: Date, interval: string, n: number): Date {
  const out = new Date(d.getTime())
  const iv = interval.toLowerCase()
  if (iv === 'yyyy' || iv === 'yy') { out.setFullYear(out.getFullYear() + n); return out }
  if (iv === 'q') { out.setMonth(out.getMonth() + n * 3); return out }
  if (iv === 'm') { out.setMonth(out.getMonth() + n); return out }
  if (iv === 'y' || iv === 'd') { out.setDate(out.getDate() + n); return out }
  if (iv === 'w') { out.setDate(out.getDate() + n * 7); return out }
  if (iv === 'ww') { out.setDate(out.getDate() + n * 7); return out }
  if (iv === 'h') { out.setHours(out.getHours() + n); return out }
  if (iv === 'n') { out.setMinutes(out.getMinutes() + n); return out }
  if (iv === 's') { out.setSeconds(out.getSeconds() + n); return out }
  throw new VbaError(`DateAdd 间隔无效: ${interval}`, 5)
}
function dateIntervalDiff(d1: Date, d2: Date, interval: string): number {
  const iv = interval.toLowerCase()
  const ms = d2.getTime() - d1.getTime()
  const dayMs = 86400000
  if (iv === 'yyyy' || iv === 'yy') return d2.getFullYear() - d1.getFullYear()
  if (iv === 'q') return (d2.getFullYear() - d1.getFullYear()) * 4 + (Math.floor(d2.getMonth() / 3) - Math.floor(d1.getMonth() / 3))
  if (iv === 'm') return (d2.getFullYear() - d1.getFullYear()) * 12 + (d2.getMonth() - d1.getMonth())
  if (iv === 'y' || iv === 'd') return Math.trunc(ms / dayMs)
  if (iv === 'w' || iv === 'ww') return Math.trunc(ms / (dayMs * 7))
  if (iv === 'h') return Math.trunc(ms / 3600000)
  if (iv === 'n') return Math.trunc(ms / 60000)
  if (iv === 's') return Math.trunc(ms / 1000)
  throw new VbaError(`DateDiff 间隔无效: ${interval}`, 5)
}

const BUILTINS: Record<string, Builtin> = {
  // ---- 字符串 ----
  len: (a) => toStr(a[0]).length,
  trim: (a) => toStr(a[0]).trim(),
  ltrim: (a) => toStr(a[0]).replace(/^\s+/, ''),
  rtrim: (a) => toStr(a[0]).replace(/\s+$/, ''),
  cstr: (a) => toStr(a[0]),
  str: (a) => { const n = toNum(a[0]); return n >= 0 ? ' ' + String(n) : String(n) },
  space: (a) => ' '.repeat(Math.max(0, Math.trunc(toNum(a[0])))),
  string: (a) => {
    const n = Math.max(0, Math.trunc(toNum(a[0])))
    const ch = typeof a[1] === 'number' ? String.fromCharCode(Math.trunc(a[1])) : (toStr(a[1])[0] || ' ')
    return ch.repeat(n)
  },
  strreverse: (a) => toStr(a[0]).split('').reverse().join(''),
  strcomp: (a) => {
    const compare = a[2] !== undefined ? Math.trunc(toNum(a[2])) : 0
    let s1 = toStr(a[0]), s2 = toStr(a[1])
    if (compare === 1) { s1 = s1.toLowerCase(); s2 = s2.toLowerCase() }
    return s1 < s2 ? -1 : s1 > s2 ? 1 : 0
  },
  instr: (a) => {
    let start = 1, s: string, f: string, compare = 0
    if (a.length >= 3 && typeof a[0] === 'number') {
      start = Math.max(1, Math.trunc(toNum(a[0])))
      s = toStr(a[1]); f = toStr(a[2])
      if (a[3] !== undefined) compare = Math.trunc(toNum(a[3]))
    } else {
      s = toStr(a[0]); f = toStr(a[1])
      if (a[2] !== undefined) compare = Math.trunc(toNum(a[2]))
    }
    let hay = s.slice(start - 1), needle = f
    if (compare === 1) { hay = hay.toLowerCase(); needle = needle.toLowerCase() }
    const idx = hay.indexOf(needle)
    return idx < 0 ? 0 : idx + start
  },
  instrrev: (a) => {
    const s = toStr(a[0]); const f = toStr(a[1])
    const start = a[2] !== undefined ? Math.trunc(toNum(a[2])) : s.length
    const compare = a[3] !== undefined ? Math.trunc(toNum(a[3])) : 0
    let hay = s.slice(0, start), needle = f
    if (compare === 1) { hay = hay.toLowerCase(); needle = needle.toLowerCase() }
    const idx = hay.lastIndexOf(needle)
    return idx < 0 ? 0 : idx + 1
  },
  mid: (a) => {
    const s = toStr(a[0]); const start = Math.max(0, Math.trunc(toNum(a[1])) - 1)
    if (a[2] !== undefined) return s.substr(start, Math.max(0, Math.trunc(toNum(a[2]))))
    return s.slice(start)
  },
  left: (a) => toStr(a[0]).slice(0, Math.max(0, Math.trunc(toNum(a[1])))),
  right: (a) => { const n = Math.trunc(toNum(a[1])); const s = toStr(a[0]); return n <= 0 ? '' : s.slice(Math.max(0, s.length - n)) },
  replace: (a) => {
    const s = toStr(a[0]); const find = toStr(a[1]); const repl = a[2] !== undefined ? toStr(a[2]) : ''
    if (find === '') return s
    let out = s.split(find).join(repl)
    void out
    const start = a[3] !== undefined ? Math.max(1, Math.trunc(toNum(a[3]))) : 1
    const count = a[4] !== undefined ? Math.trunc(toNum(a[4])) : -1
    const compare = a[5] !== undefined ? Math.trunc(toNum(a[5])) : 0
    const base = s.slice(start - 1)
    const prefix = s.slice(0, start - 1)
    if (compare === 1) {
      const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
      out = base.replace(re, () => repl)
      if (count >= 0) {
        let n = 0
        out = base.replace(re, () => (n++ < count ? repl : ''))
      }
    } else {
      if (count < 0) out = base.split(find).join(repl)
      else {
        let res = ''; let pos = 0; let n = 0
        while (n < count) {
          const idx = base.indexOf(find, pos)
          if (idx < 0) break
          res += base.slice(pos, idx) + repl
          pos = idx + find.length
          n++
        }
        out = res + base.slice(pos)
      }
    }
    return prefix + out
  },
  split: (a) => {
    const s = toStr(a[0])
    const delim = a[1] !== undefined ? toStr(a[1]) : ' '
    const limit = a[2] !== undefined ? Math.trunc(toNum(a[2])) : -1
    if (s === '') return []
    let parts: string[]
    if (limit > 0) {
      if (delim === '') parts = [s]
      else {
        parts = []
        let rest = s
        while (parts.length < limit - 1) {
          const idx = rest.indexOf(delim)
          if (idx < 0) break
          parts.push(rest.slice(0, idx))
          rest = rest.slice(idx + delim.length)
        }
        parts.push(rest)
      }
    } else {
      parts = delim === '' ? [s] : s.split(delim)
    }
    return parts
  },
  join: (a) => {
    const arr = a[0]
    const delim = a[1] !== undefined ? toStr(a[1]) : ' '
    if (arr && arr.__vbaArray) return arr.data.map(toStr).join(delim)
    return (Array.isArray(arr) ? arr : []).map(toStr).join(delim)
  },
  filter: (a) => {
    const arr = a[0] && a[0].__vbaArray ? a[0].data : (Array.isArray(a[0]) ? a[0] : [])
    const match = toStr(a[1])
    const include = a[2] === undefined ? true : truthy(a[2])
    const compare = a[3] !== undefined ? Math.trunc(toNum(a[3])) : 0
    const ml = compare === 1 ? match.toLowerCase() : match
    return arr.filter((x: any) => {
      const sx = toStr(x); const t = compare === 1 ? sx.toLowerCase() : sx
      const has = t.includes(ml)
      return include ? has : !has
    })
  },
  ucase: (a) => toStr(a[0]).toUpperCase(),
  lcase: (a) => toStr(a[0]).toLowerCase(),
  proper: (a) => toStr(a[0]).replace(/\w+/g, w => w[0].toUpperCase() + w.slice(1).toLowerCase()),
  chr: (a) => String.fromCharCode(Math.trunc(toNum(a[0]))),
  chrw: (a) => String.fromCharCode(Math.trunc(toNum(a[0]))),
  asc: (a) => toStr(a[0]).charCodeAt(0) || 0,
  ascw: (a) => toStr(a[0]).charCodeAt(0) || 0,
  // ---- 类型转换/数值 ----
  cdbl: (a) => { const s = toStr(a[0]).replace(/[,\s$￥¥]/g, ''); const n = Number(s); if (s === '' || isNaN(n)) throw new VbaError(`类型不匹配：无法转换为数字 "${toStr(a[0])}"`, 13); return n },
  ccur: (a) => toNum(a[0]),
  csng: (a) => toNum(a[0]),
  cint: (a) => roundVba(toNum(a[0]), 0),
  clng: (a) => roundVba(toNum(a[0]), 0),
  cbyte: (a) => { const n = Math.round(toNum(a[0])); if (n < 0 || n > 255) throw new VbaError('溢出', 6); return n },
  cbool: (a) => truthy(a[0]),
  cvar: (a) => a[0],
  cdate: (a) => toDate(a[0]),
  int: (a) => Math.floor(toNum(a[0])),
  fix: (a) => Math.trunc(toNum(a[0])),
  abs: (a) => Math.abs(toNum(a[0])),
  sgn: (a) => { const n = toNum(a[0]); return n > 0 ? 1 : n < 0 ? -1 : 0 },
  sqr: (a) => Math.sqrt(toNum(a[0])),
  exp: (a) => Math.exp(toNum(a[0])),
  log: (a) => Math.log(toNum(a[0])),
  round: (a) => roundVba(toNum(a[0]), a[1] !== undefined ? Math.trunc(toNum(a[1])) : 0),
  hex: (a) => { const n = Math.trunc(toNum(a[0])); return (n < 0 ? (n >>> 0) : n).toString(16).toUpperCase() },
  oct: (a) => Math.trunc(toNum(a[0])).toString(8),
  val: (a) => parseVal(toStr(a[0])),
  rnd: () => Math.random(),
  randomize: () => 0,
  // ---- 判断/数组 ----
  isnumeric: (a) => { if (typeof a[0] === 'number') return true; const s = toStr(a[0]).trim(); return s !== '' && !isNaN(Number(s)) },
  isarray: (a) => Array.isArray(a[0]) || !!(a[0] && a[0].__vbaArray),
  isempty: (a) => a[0] === '' || a[0] === undefined || a[0] === null,
  isnull: (a) => a[0] === null,
  isobject: (a) => !!(a[0] && typeof a[0] === 'object' && !Array.isArray(a[0]) && !(a[0] instanceof Date) && !a[0].__vbaArray),
  isdate: (a) => { try { toDate(a[0]); return true } catch { return false } },
  ismissing: () => false,
  iserror: () => false,
  typename: (a) => {
    const v = a[0]
    if (v == null) return 'Nothing'
    if (v.__vbaArray) return 'Variant()'
    if (Array.isArray(v)) return 'Variant()'
    if (typeof v === 'string') return 'String'
    if (typeof v === 'number') return 'Double'
    if (typeof v === 'boolean') return 'Boolean'
    if (v instanceof Date) return 'Date'
    return v.__typeName || 'Object'
  },
  vartype: (a) => {
    const v = a[0]
    if (v == null) return 1
    if (v.__vbaArray || Array.isArray(v)) return 8192 + 12
    if (typeof v === 'string') return 8
    if (typeof v === 'number') return Number.isInteger(v) ? 3 : 5
    if (typeof v === 'boolean') return 11
    if (v instanceof Date) return 7
    return 9
  },
  array: (a) => a.slice(),
  ubound: (a) => uboundOf(a[0], a[1] !== undefined ? Math.trunc(toNum(a[1])) : 1),
  lbound: (a) => lboundOf(a[0], a[1] !== undefined ? Math.trunc(toNum(a[1])) : 1),
  // ---- 日期/时间 ----
  now: () => new Date(),
  date: () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d },
  time: () => { const d = new Date(); return (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400 },
  timer: () => { const d = new Date(); return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds() },
  year: (a) => toDate(a[0] ?? new Date()).getFullYear(),
  month: (a) => toDate(a[0] ?? new Date()).getMonth() + 1,
  day: (a) => toDate(a[0] ?? new Date()).getDate(),
  hour: (a) => toDate(a[0] ?? new Date()).getHours(),
  minute: (a) => toDate(a[0] ?? new Date()).getMinutes(),
  second: (a) => toDate(a[0] ?? new Date()).getSeconds(),
  weekday: (a) => {
    const d = toDate(a[0] ?? new Date())
    const fdw = a[1] !== undefined ? Math.trunc(toNum(a[1])) : 1
    const js = d.getDay() // 0=周日
    if (fdw === 1) return js + 1
    return ((js - (fdw - 1) + 7) % 7) + 1
  },
  dateadd: (a) => dateIntervalAdd(toDate(a[2]), toStr(a[0]), toNum(a[1])),
  datediff: (a) => dateIntervalDiff(toDate(a[1]), toDate(a[2]), toStr(a[0])),
  datepart: (a) => {
    const iv = toStr(a[0]).toLowerCase()
    const d = toDate(a[1])
    if (iv === 'yyyy') return d.getFullYear()
    if (iv === 'yy') return d.getFullYear() % 100
    if (iv === 'm') return d.getMonth() + 1
    if (iv === 'd') return d.getDate()
    if (iv === 'y') { const st = new Date(d.getFullYear(), 0, 1); return Math.floor((d.getTime() - st.getTime()) / 86400000) + 1 }
    if (iv === 'q') return Math.floor(d.getMonth() / 3) + 1
    if (iv === 'w') return d.getDay() + 1
    if (iv === 'ww') { const st = new Date(d.getFullYear(), 0, 1); return Math.ceil((Math.floor((d.getTime() - st.getTime()) / 86400000) + st.getDay() + 1) / 7) }
    if (iv === 'h') return d.getHours()
    if (iv === 'n') return d.getMinutes()
    if (iv === 's') return d.getSeconds()
    return 0
  },
  dateserial: (a) => new Date(Math.trunc(toNum(a[0])), Math.trunc(toNum(a[1])) - 1, Math.trunc(toNum(a[2]) || 0)),
  timeserial: (a) => {
    const s = Math.trunc(toNum(a[0]) || 0) * 3600 + Math.trunc(toNum(a[1]) || 0) * 60 + Math.trunc(toNum(a[2]) || 0)
    return ((s % 86400) + 86400) % 86400 / 86400
  },
  datevalue: (a) => { const d = toDate(a[0]); d.setHours(0, 0, 0, 0); return d },
  timevalue: (a) => { const d = toDate(a[0]); return (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400 },
  // ---- 格式化 ----
  format: (a) => {
    const v = a[0]
    const fmt = a[1]
    if (v instanceof Date) return fmt !== undefined ? vbaFormatDateTime(v, toStr(fmt)) : v.toString()
    if (fmt === undefined || fmt === '') return toStr(v)
    return formatValue(v, toStr(fmt))
  },
  formatnumber: (a) => {
    const n = toNum(a[0]); const dec = a[1] !== undefined ? Math.trunc(toNum(a[1])) : 2
    return n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })
  },
  formatpercent: (a) => {
    const n = toNum(a[0]); const dec = a[1] !== undefined ? Math.trunc(toNum(a[1])) : 2
    return (n * 100).toFixed(dec) + '%'
  },
  formatcurrency: (a) => {
    const n = toNum(a[0]); const dec = a[1] !== undefined ? Math.trunc(toNum(a[1])) : 2
    return '¥' + n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })
  },
  formatdatetime: (a) => {
    const d = toDate(a[0])
    const kind = a[1] !== undefined ? Math.trunc(toNum(a[1])) : 0
    if (kind === 1) return vbaFormatDateTime(d, 'yyyy-mm-dd')
    if (kind === 2) return vbaFormatDateTime(d, 'yyyy-mm-dd hh:mm')
    if (kind === 3) return vbaFormatDateTime(d, 'hh:mm:ss')
    if (kind === 4) return vbaFormatDateTime(d, 'hh:mm')
    return d.toString()
  },
  // ---- 逻辑/颜色 ----
  iif: (a) => truthy(a[0]) ? a[1] : a[2],
  choose: (a) => { const i = Math.trunc(toNum(a[0])); return i >= 1 && i < a.length ? a[i] : null },
  switch: (a) => { for (let i = 0; i + 1 < a.length; i += 2) if (truthy(a[i])) return a[i + 1]; return null },
  rgb: (a) => (Math.trunc(toNum(a[0])) & 255) | ((Math.trunc(toNum(a[1])) & 255) << 8) | ((Math.trunc(toNum(a[2])) & 255) << 16),
  qbcolor: (a) => {
    const basic = [0, 0x000080, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0, 0x808080, 0x0000ff, 0x00ff00, 0x00ffff, 0xff0000, 0xff00ff, 0xffff00, 0xffffff]
    return basic[Math.max(0, Math.min(15, Math.trunc(toNum(a[0]))))] || 0
  },
  // ---- 界面 ----
  msgbox: async (a, it) => {
    const prompt = toStr(getArg(a, 0, ['prompt']))
    const buttons = Math.trunc(toNum(getArg(a, 1, ['buttons']) ?? 0))
    const title = toStr(getArg(a, 2, ['title']))
    it.logs.push(`[消息框]${title ? title + '：' : ''}${prompt.replace(/\r?\n/g, ' / ')}`)
    const code = await showMsgBoxUi({ text: prompt, title, buttons, icon: buttons & 0x70, defaultButton: buttons & 0x300 })
    return code
  },
  inputbox: async (a, it) => await it.builtinInputBox(a),
  doevents: () => 0,
  beep: () => 0,
  environ: () => '',
  // ---- 文件/系统 ----
  dir: async (a, it) => await it.handleDir(a),
  freefile: (a, it) => {
    const range = a[0] !== undefined ? Math.trunc(toNum(a[0])) : 0
    const start = range === 0 ? 1 : range
    for (let i = start; i < start + 512; i++) if (!it.files.has(i)) return i
    return 1
  },
  eof: (a, it) => {
    const h = it.fileByNum(Math.trunc(toNum(a[0])))
    return h.pos >= h.text.length
  },
  lof: (a, it) => {
    const h = it.fileByNum(Math.trunc(toNum(a[0])))
    return new TextEncoder().encode(h.text).length
  },
  loc: (a, it) => { const h = it.fileByNum(Math.trunc(toNum(a[0]))); return h.pos },
  filelen: async (a, it) => {
    const res = await vbaBridgeFs({ op: 'stat', path: it.resolvePath(toStr(a[0])) })
    if (!res.ok || !res.exists) throw new VbaError(`找不到文件: ${toStr(a[0])}`, 53)
    return res.size || 0
  },
  filedatetime: async (a, it) => {
    const res = await vbaBridgeFs({ op: 'stat', path: it.resolvePath(toStr(a[0])) })
    if (!res.ok || !res.exists) throw new VbaError(`找不到文件: ${toStr(a[0])}`, 53)
    return new Date(res.modTime || Date.now())
  },
  getattr: () => 0,
  curdir: (a, it) => it.currentDir() || '/',
  gettempname: () => `sam${Math.random().toString(36).slice(2, 10)}.tmp`,
  // ---- COM 对象 ----
  createobject: (a, it) => {
    const id = toStr(a[0]).toLowerCase()
    if (id.includes('scripting.dictionary')) return makeDict()
    if (id.includes('scripting.filesystemobject')) return makeFso(it)
    if (id.includes('xmlhttp')) return makeHttp(it)
    if (id.includes('winhttp')) return makeHttp(it)
    if (id.includes('adodb.stream')) return makeStream(it)
    if (id.includes('scripting.collection')) return makeCollection()
    throw new VbaError(`不支持的 COM 对象: ${toStr(a[0])}`, 429)
  },
  shell: () => { throw new VbaError('暂不支持 Shell 命令', 5) },
  callbyname: () => { throw new VbaError('暂不支持 CallByName', 5) },
}

// Trim$/Format$/Mid$/Left$/Right$ 等带 $ 的别名在求值时统一去后缀
for (const name of ['trim', 'format', 'mid', 'left', 'right', 'ucase', 'lcase', 'chr', 'asc', 'join', 'replace', 'space', 'str', 'string']) {
  BUILTINS[name + '$'] = BUILTINS[name]
}

export async function runVbaMacro(code: string, entry: string, api: VbaHostApi | null): Promise<VbaRunResult> {
  const logs: string[] = []
  if (!api) return { ok: false, logs: ['当前编辑器不可用，无法运行宏'] }
  let it: Interp | null = null
  try {
    const parser = new Parser(code)
    const procs = parser.parseProgram()
    it = new Interp(api, logs)
    it.source = code
    it.types = parser.types
    for (const p of procs) it.procs.set(p.name.toLowerCase(), p)
    const globalCtx: Ctx = { proc: null, labels: new Map(), handler: null, resumeNext: false, err: it.errState, withStack: [] }
    // 枚举常量
    for (const e of parser.enumDefs) {
      let next = 0
      for (const m of e.members) {
        let val: any = next
        if (m.expr) {
          try { val = await it.evalExpr(m.expr, it.globals, globalCtx) } catch { val = next }
        }
        it.enumConsts.set(m.name.toLowerCase(), val)
        it.globals.declare(m.name, val)
        next = typeof val === 'number' ? val + 1 : next + 1
      }
    }
    for (const st of parser.moduleStmts) {
      if (st.t === 'const') {
        const val = await it.evalExpr(st.value, it.globals, globalCtx)
        it.globals.declare(st.name, val)
      } else if (st.t === 'dim') {
        await it.execStmt(st, it.globals, globalCtx)
      }
    }
    // 选择入口：指定名 → 任意公开且非事件的 Sub → 任意 Sub → Function
    let target = entry || ''
    const isEventName = (n: string) => CONTROL_EVENTS.some(ev => n.toLowerCase().endsWith('_' + ev))
    if (!target || !it.procs.has(target.toLowerCase())) {
      const pub = procs.find(p => p.kind === 'sub' && p.isPublic && !isEventName(p.name))
        || procs.find(p => p.kind === 'sub' && !isEventName(p.name))
        || procs.find(p => p.kind === 'sub')
        || procs.find(p => p.kind === 'function')
        || procs[0]
      if (!pub) throw new VbaError('代码里没有可运行的 Sub/Function')
      target = pub.name
    }
    try {
      await it.runProc(target, [])
    } finally {
      await it.closeAllFiles()
    }
    return { ok: true, logs }
  } catch (e: any) {
    logs.push('错误: ' + (e && e.message ? e.message : String(e)))
    return { ok: false, logs }
  }
}

