// 幻灯片形状内联改字（双击形状直接编辑文字）后的段落重建。
//
// 旧实现把整段文字压成一个 run，并取「第一个非空 run」的样式 —— 只要改一个字，
// 其余文字的加粗/颜色/字号/字体、字符间距，以及段落级属性（对齐/项目符号/编号）
// 全部丢失，表现就是“编辑元素里的文字时样式突然丢了”。
//
// 这里的做法按主流编辑器语义：把文字看成「字符 + 样式」的序列，只替换真正改动
// 的字符区间（公共前缀/后缀之外的中间段），被插入的字符沿用光标处字符的样式，
// 其余字符与段落属性原样保留。

export interface RetextRun {
  text?: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color?: string
  fontSize?: number
  font?: string
  spc?: number
}

export interface RetextPara {
  align?: string
  bullet?: boolean
  numbered?: boolean
  runs?: RetextRun[]
}

type Cell = { ch: string; style: RetextRun; para: RetextPara }

const runStyleKey = (r: RetextRun) =>
  JSON.stringify([r.bold, r.italic, r.underline, r.strike, r.color, r.fontSize, r.font, r.spc])

const styleOf = (r: RetextRun): RetextRun => {
  const { text: _t, ...rest } = r
  return { ...rest }
}

const paraAttrs = (p: RetextPara | undefined): Omit<RetextPara, 'runs'> => {
  const attrs: Omit<RetextPara, 'runs'> = {}
  if (!p) return attrs
  if (p.align != null) attrs.align = p.align
  if (p.bullet != null) attrs.bullet = p.bullet
  if (p.numbered != null) attrs.numbered = p.numbered
  return attrs
}

/** 把 paras 展平成「逐字符 + 样式 + 所属段落」，段间以 '\n' 分隔 */
const flatten = (paras: RetextPara[]): Cell[] => {
  const cells: Cell[] = []
  paras.forEach((p, pi) => {
    if (pi > 0) {
      const prev = cells[cells.length - 1]
      cells.push({ ch: '\n', style: prev ? prev.style : {}, para: p })
    }
    for (const r of p.runs || []) {
      const style = styleOf(r)
      for (const ch of r.text || '') cells.push({ ch, style, para: p })
    }
  })
  return cells
}

export const retextParas = <P extends RetextPara>(paras: P[], oldText: string, newText: string): P[] => {
  if (!newText) return []
  const cells = flatten(paras)
  const base = cells.map(c => c.ch).join('')

  // paras 与纯文本不一致（历史数据/外部写入）时无法对齐字符，退化为整段重建，
  // 但仍沿用第一个非空 run 的样式（不再丢成“无样式”）。
  if (base !== oldText) {
    const firstRun = paras.flatMap(p => p.runs || []).find(r => (r.text || '').trim())
    const attrs = paraAttrs(paras[0])
    const run: RetextRun = { ...(firstRun ? styleOf(firstRun) : {}), text: newText }
    return [{ ...attrs, runs: [run] } as P]
  }

  let start = 0
  const max = Math.min(base.length, newText.length)
  while (start < max && base[start] === newText[start]) start++
  let suffix = 0
  while (suffix < max - start && base[base.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix++
  const oldEnd = base.length - suffix
  const newEnd = newText.length - suffix
  // 插入的字符沿用光标处（前一个字符）的样式
  const at = cells[Math.max(0, Math.min(start, cells.length - 1))]

  const next: Cell[] = []
  for (let i = 0; i < newText.length; i++) {
    if (i < start) {
      next.push({ ch: newText[i], style: cells[i].style, para: cells[i].para })
    } else if (i >= newEnd) {
      const src = cells[oldEnd + (i - newEnd)]
      next.push({
        ch: newText[i],
        style: src ? src.style : (at?.style || {}),
        para: src ? src.para : (at?.para || paras[0] || {}),
      })
    } else {
      next.push({ ch: newText[i], style: at?.style || {}, para: at?.para || paras[0] || {} })
    }
  }

  const out: P[] = []
  let line: Cell[] = []
  const flush = () => {
    const src = line[0]?.para || at?.para || paras[0]
    const runs: RetextRun[] = []
    for (const c of line) {
      const last = runs[runs.length - 1]
      if (last && runStyleKey(last) === runStyleKey(c.style)) last.text = (last.text || '') + c.ch
      else runs.push({ ...c.style, text: c.ch })
    }
    out.push({ ...paraAttrs(src), runs } as P)
    line = []
  }
  for (const c of next) {
    if (c.ch === '\n') flush()
    else line.push(c)
  }
  if (line.length || !out.length) flush()
  return out
}
