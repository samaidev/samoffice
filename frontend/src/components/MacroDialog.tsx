import { useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import {
  MACRO_TEMPLATES, deleteMacro, loadMacros, makeMacro, runMacro, saveMacro,
  type Macro, type MacroKind,
} from '../lib/macroEngine'

type CodeLang = 'js' | 'vba'

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function highlightCode(code: string, lang: CodeLang): string {
  // Tokenize to HTML with simple spans. Order matters: comments/strings first.
  const out: string[] = []
  let i = 0
  const jsKw = new Set(['break','case','catch','class','const','continue','debugger','default','delete','do','else','export','extends','false','finally','for','function','if','import','in','instanceof','let','new','null','return','super','switch','this','throw','true','try','typeof','var','void','while','with','yield','await','async','of'])
  const vbaKw = new Set(['sub','end','function','dim','as','if','then','else','elseif','for','next','to','step','each','in','do','loop','while','until','wend','select','case','with','set','let','const','call','exit','goto','on','error','resume','private','public','option','explicit','byval','byref','new','nothing','true','false','and','or','not','xor','mod','is','like'])
  const kw = lang === 'vba' ? vbaKw : jsKw
  const isIdentStart = (c: string) => /[A-Za-z_$一-鿿]/.test(c)
  const isIdent = (c: string) => /[A-Za-z0-9_$一-鿿]/.test(c)
  const push = (cls: string, text: string) => { out.push(`<span class="${cls}">${escHtml(text)}</span>`) }
  while (i < code.length) {
    const ch = code[i]
    const next2 = code.slice(i, i + 2)
    // line comment
    if ((lang === 'js' && next2 === '//') || (lang === 'vba' && (ch === "'" || (next2.toLowerCase() === 're' && code.slice(i, i + 3).toLowerCase() === 'rem' && !isIdent(code[i + 3] || ''))))) {
      let end = code.indexOf('\n', i)
      if (end < 0) end = code.length
      push('mc-comment', code.slice(i, end))
      i = end
      continue
    }
    // block comment (JS)
    if (lang === 'js' && next2 === '/*') {
      let end = code.indexOf('*/', i + 2)
      if (end < 0) end = code.length; else end += 2
      push('mc-comment', code.slice(i, end))
      i = end
      continue
    }
    // string
    if (ch === '"' || ch === "'") {
      const q = ch
      let j = i + 1
      while (j < code.length) {
        if (code[j] === '\\' && lang === 'js') { j += 2; continue }
        if (code[j] === q) { if (lang === 'vba' && code[j + 1] === q) { j += 2; continue } j++; break }
        if (code[j] === '\n') break
        j++
      }
      push('mc-string', code.slice(i, j))
      i = j
      continue
    }
    // template string (JS)
    if (lang === 'js' && ch === '`') {
      let j = i + 1
      while (j < code.length) {
        if (code[j] === '\\') { j += 2; continue }
        if (code[j] === '`') { j++; break }
        j++
      }
      push('mc-string', code.slice(i, j))
      i = j
      continue
    }
    // number
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < code.length && /[0-9._xXa-fA-F]/.test(code[j])) j++
      push('mc-num', code.slice(i, j))
      i = j
      continue
    }
    // identifier / keyword
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < code.length && isIdent(code[j])) j++
      const word = code.slice(i, j)
      const key = lang === 'vba' ? word.toLowerCase() : word
      if (kw.has(key)) push('mc-kw', word)
      else if (lang === 'js' && (word === 'console' || word === 'api' || word === 'Math' || word === 'Date' || word === 'JSON')) push('mc-api', word)
      else if (lang === 'vba' && (['msgbox','cells','range','worksheets','activesheet','thisworkbook','application','selection'].includes(word.toLowerCase()))) push('mc-api', word)
      else out.push(escHtml(word))
      i = j
      continue
    }
    out.push(escHtml(ch))
    i++
  }
  // Keep trailing newline height aligned with textarea.
  if (code.endsWith('\n')) out.push(' ')
  return out.join('')
}

// 宏对话框：左侧宏列表（新建/删除），右侧名称 + 脚本编辑器 + 运行/保存 + 输出日志。
// 松散模拟 MS Office 的“宏”对话框：脚本用 JS，通过 api 操作当前文档。
export function MacroDialog({ kind, onClose, fileMacros, onFileMacrosChange }: {
  kind: MacroKind
  onClose: () => void
  fileMacros?: Macro[]
  onFileMacrosChange?: (list: Macro[]) => void
}) {
  const { tf } = useI18n()
  const initial = useMemo(() => loadMacros(kind), [kind])
  const [list, setList] = useState<Macro[]>(initial)
  const [fList, setFList] = useState<Macro[]>(() => (fileMacros || []).map(m => ({ ...m, kind, updatedAt: m.updatedAt || 0 })))
  const all = useMemo(() => [...fList, ...list], [fList, list])
  const [curId, setCurId] = useState<string | null>(() => (fList[0] || initial[0])?.id ?? null)
  const cur = all.find(m => m.id === curId) || null
  const [name, setName] = useState<string>(() => (fList[0] || initial[0])?.name ?? '')
  const [code, setCode] = useState<string>(() => (fList[0] || initial[0])?.code ?? MACRO_TEMPLATES[kind])
  const [output, setOutput] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  const codeRef = useRef<HTMLTextAreaElement | null>(null)
  const hlRef = useRef<HTMLPreElement | null>(null)
  const codeLang: CodeLang = (cur && cur.lang === 'vba') ? 'vba' : 'js'
  const hlHtml = useMemo(() => highlightCode(code, codeLang), [code, codeLang])
  const syncScroll = () => {
    if (codeRef.current && hlRef.current) {
      hlRef.current.scrollTop = codeRef.current.scrollTop
      hlRef.current.scrollLeft = codeRef.current.scrollLeft
    }
  }

  const pick = (m: Macro | null) => {
    setCurId(m ? m.id : null)
    setName(m ? m.name : '')
    setCode(m ? m.code : MACRO_TEMPLATES[kind])
    setDirty(false)
    setOutput('')
  }

  const create = () => {
    const m = makeMacro(kind, `${tf('macro.untitled', '宏')} ${list.length + 1}`)
    saveMacro(m)
    const next = [m, ...list]
    setList(next)
    pick(m)
  }

  const remove = () => {
    if (!cur) return
    if (fList.some(m => m.id === cur.id)) {
      const next = fList.filter(m => m.id !== cur.id)
      setFList(next)
      onFileMacrosChange?.(next)
      pick(next[0] || list[0] || null)
      return
    }
    deleteMacro(cur.id)
    const next = list.filter(m => m.id !== cur.id)
    setList(next)
    pick(next[0] || fList[0] || null)
  }

  const save = (): Macro | null => {
    if (!cur) return null
    const updated: Macro = { ...cur, name: name.trim() || cur.name, code, updatedAt: Date.now() }
    if (fList.some(m => m.id === cur.id)) {
      const next = fList.map(m => (m.id === updated.id ? updated : m))
      setFList(next)
      onFileMacrosChange?.(next)
    } else {
      saveMacro(updated)
      setList(l => [updated, ...l.filter(m => m.id !== updated.id)])
    }
    setDirty(false)
    return updated
  }

  const run = async () => {
    let m = cur
    if (!m) {
      const created = makeMacro(kind, (name.trim() || tf('macro.untitled', '宏')))
      saveMacro(created)
      setList(l => [created, ...l])
      setCurId(created.id)
      m = created
    } else if (dirty) {
      m = save() || m
    }
    setBusy(true)
    const res = await runMacro(kind, code, { lang: (cur && cur.lang) || 'js', entry: name.trim() || (cur && cur.name) || '' })
    setBusy(false)
    setOutput((res.ok ? tf('macro.runOk', '运行完成') : tf('macro.runFail', '运行失败')) +
      (res.logs.length ? '\n' + res.logs.join('\n') : ''))
  }

  return (
    <div className="fixed inset-0 flex items-center justify-center" style={{ zIndex: 95, background: 'rgba(0,0,0,0.35)' }} onMouseDown={onClose}>
      <div
        className="rounded-lg shadow-xl flex flex-col overflow-hidden"
        style={{ width: 'min(820px, 92vw)', height: 'min(560px, 82vh)', background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-2.5 border-b" style={{ borderColor: 'var(--color-border)' }}>
          <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>
            ⚙️ {kind === 'spreadsheet' ? tf('macro.titleSheet', 'Excel 宏') : tf('macro.titleDoc', 'Word 宏')}
          </span>
          <button className="btn btn-ghost btn-sm" onClick={onClose} title={tf('macro.close', '关闭')}>✕</button>
        </div>

        <div className="flex flex-1 min-h-0">
          {/* 宏列表 */}
          <div className="flex flex-col border-r" style={{ width: 200, borderColor: 'var(--color-border)', background: 'var(--color-surface-alt, var(--color-surface))' }}>
            <div className="flex-1 overflow-auto p-1.5">
              {all.length === 0 && (
                <div className="text-xs px-2 py-3" style={{ color: 'var(--color-text-muted)' }}>{tf('macro.empty', '暂无宏，点“新建”创建')}</div>
              )}
              {all.map(m => (
                <div
                  key={m.id}
                  onClick={() => pick(m)}
                  className="px-2 py-1.5 rounded cursor-pointer text-xs truncate"
                  style={{
                    background: m.id === curId ? 'var(--color-primary-50)' : 'transparent',
                    color: m.id === curId ? 'var(--color-primary)' : 'var(--color-text)',
                    fontWeight: m.id === curId ? 600 : 400,
                  }}
                  title={m.name}
                >{fList.some(x => x.id === m.id) ? '📄 ' : ''}{m.name}{(m.lang === 'vba') ? ' (VBA)' : ''}</div>
              ))}
            </div>
            <div className="flex gap-1.5 p-2 border-t" style={{ borderColor: 'var(--color-border)' }}>
              <button className="btn btn-outline btn-sm flex-1" onClick={create}>＋ {tf('macro.new', '新建')}</button>
              <button className="btn btn-ghost btn-sm" onClick={remove} disabled={!cur} title={tf('macro.delete', '删除')}>🗑</button>
            </div>
          </div>

          {/* 编辑区 */}
          <div className="flex-1 flex flex-col min-w-0 p-3 gap-2">
            <input
              type="text"
              value={name}
              onChange={e => { setName(e.target.value); setDirty(true) }}
              placeholder={tf('macro.namePlaceholder', '宏名称')}
              className="text-sm px-2 py-1 rounded"
              style={{ background: 'var(--color-surface)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}
            />
            <div className="flex-1 min-h-0 relative rounded overflow-hidden" style={{ border: '1px solid var(--color-border)', background: 'var(--color-surface)' }}>
              <pre
                ref={hlRef}
                aria-hidden="true"
                className="absolute inset-0 m-0 p-2 text-xs font-mono overflow-auto pointer-events-none"
                style={{ color: 'var(--color-text)', lineHeight: 1.5, whiteSpace: 'pre', tabSize: 2 }}
                dangerouslySetInnerHTML={{ __html: hlHtml }}
              />
              <textarea
                ref={codeRef}
                value={code}
                onChange={e => { setCode(e.target.value); setDirty(true); syncScroll() }}
                onScroll={syncScroll}
                spellCheck={false}
                className="absolute inset-0 w-full h-full text-xs p-2 font-mono resize-none outline-none overflow-auto"
                style={{ background: 'transparent', color: 'transparent', caretColor: 'var(--color-text)', lineHeight: 1.5, whiteSpace: 'pre', tabSize: 2 }}
              />
              <style>{`
                .mc-kw { color: #7c3aed; font-weight: 600; }
                .mc-string { color: #059669; }
                .mc-comment { color: #6b7280; font-style: italic; }
                .mc-num { color: #d97706; }
                .mc-api { color: #2563eb; }
                @media (prefers-color-scheme: dark) {
                  .mc-kw { color: #c4b5fd; }
                  .mc-string { color: #6ee7b7; }
                  .mc-comment { color: #9ca3af; }
                  .mc-num { color: #fbbf24; }
                  .mc-api { color: #93c5fd; }
                }
              `}</style>
            </div>
            <div className="text-[11px]" style={{ color: 'var(--color-text-muted)' }}>
              {cur && cur.lang === 'vba'
                ? tf('macro.vbaHint', 'VBA 子集：Sub/Function/Dim/For/If/Do/GoTo、ThisWorkbook.Worksheets/Cells/Value/NumberFormat/End(xlUp)、MsgBox、Split/InStr/Trim/CDbl/Format 等（可用 Excel 常用对象与函数）')
                : kind === 'spreadsheet'
                ? tf('macro.sheetHint', '可用 api：getCell/setCell/getRange/setRange/setFormula/setFormat/getSheets/getActiveSheet/activateSheet/getActiveCell/selectCell/getLastRow/getLastColumn')
                : tf('macro.docHint', '可用 api：getText/insertText/appendParagraph/replaceAll/insertPageBreak/getSelectionText/getParagraphCount')}
              {' '}| {tf('macro.useConsole', '用 console.log 输出日志')}
            </div>
            {output && (
              <pre className="text-xs p-2 rounded overflow-auto max-h-24 whitespace-pre-wrap" style={{ background: 'var(--color-surface-alt, rgba(0,0,0,0.04))', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}>{output}</pre>
            )}
            <div className="flex items-center gap-2">
              <button className="btn btn-primary btn-sm" onClick={run} disabled={busy}>▶ {busy ? tf('macro.running', '运行中…') : tf('macro.run', '运行')}</button>
              <button className="btn btn-outline btn-sm" onClick={() => { save() }} disabled={!cur || !dirty}>💾 {tf('macro.save', '保存')}</button>
              {!(cur && cur.lang === 'vba') && <button className="btn btn-ghost btn-sm" onClick={() => { setCode(MACRO_TEMPLATES[kind]); setDirty(true); setOutput('') }}>{tf('macro.resetTemplate', '插入示例')}</button>}
              <div className="flex-1" />
              <button className="btn btn-ghost btn-sm" onClick={onClose}>{tf('macro.close', '关闭')}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
