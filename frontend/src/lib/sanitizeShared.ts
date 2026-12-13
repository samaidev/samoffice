// 智能体方言归一化（agent-dialect-fix）
//
// 背景：外部智能体经 POST /api/shared/session 写入的 docx 内容常带非标准
// UDM 方言字段，直接喂给编辑器会崩溃（TypeError / ProseMirror RangeError）：
//   - block.inlines（应为 inline）
//   - inline.text（应为 content）
//   - table rows[].cells（应为 rows[][] 直接单元格数组）
//   - block.list + type:"list"（应为 items/ordered 的 BulletList）
//   - style:"HeadingN"（应为 level:N 的 Heading）
//   - document.styles 为 {} 等非数组值（应为 StyleDef[]）
// 本模块在进入编辑器前做一次深克隆 + 递归归一化，只修字段不改语义；
// 任何异常都原样返回输入（宁可让下游报可捕获错误，不在归一化层崩溃）。

function normalizeBlock(o: any): any {
  if (!o || typeof o !== 'object') return o
  // inlines → inline
  if (o.inlines && !o.inline) o.inline = o.inlines
  // inline[].text → content
  if (Array.isArray(o.inline)) {
    o.inline = o.inline.map((z: any) =>
      z && z.text != null && z.content == null ? { ...z, content: String(z.text) } : z,
    )
  }
  // rows[].cells → rows[][]；单元格内 blocks 递归归一化
  if (Array.isArray(o.rows)) {
    o.rows = o.rows.map((w: any) =>
      ((w && w.cells) || w || []).map((c: any) => {
        if (c && Array.isArray(c.blocks)) c.blocks = c.blocks.map(normalizeBlock)
        return c
      }),
    )
  }
  // list 方言 → BulletList
  if (o.list) {
    o.items = [[{ inline: o.inline || [{ content: '' }], style: '' }]]
    o.ordered = o.list.format !== 'bullet'
    delete o.list
    delete o.type
  }
  // style:"HeadingN" → level:N
  const m = /^Heading(\d)$/i.exec(o.style || '')
  if (m) o.level = Number(m[1])
  // paragraph/table 的显式 type 字段与 blockType 推断冲突（textbox 等合法 type 保留）
  if (o.type === 'paragraph' || o.type === 'table') delete o.type
  return o
}

export function sanitizeSharedUDM<T>(doc: T): T {
  try {
    const d: any = JSON.parse(JSON.stringify(doc))
    if (Array.isArray(d.blocks)) d.blocks = d.blocks.map(normalizeBlock)
    if (d.styles && !Array.isArray(d.styles)) delete d.styles
    return d
  } catch {
    return doc
  }
}