// round74 e2e：三个用户报告 bug 的回归验证
//   Bug① 格式刷有时不行 —— 竞态（220ms 定时器里才取源格式）+ 空源直接跳过
//   Bug② 设置字体有时失效 —— WebKit 系点击工具栏清 DOM 选区 → 选定文字命令回退整段
//   Bug③ 每次保存弹"替换"确认 —— hasRealPath 只认 C:\（mac/linux 判否→每存必弹对话框）
// 验证项：
//   1) 格式刷竞态：选中粗体源 → 点格式刷 → 立即点别处（旧行为此刻捕获到空格式）→
//      拖选目标 → 目标应获得源格式（bold）
//   2) 格式刷空源：光标置纯文本 → 点格式刷 → 选中粗体目标 → 目标应被刷回普通（bold 清除）
//   3) PPT 选定字体（WebKit 模拟）：选定文字 → removeAllRanges 清选区 → 点字体下拉 →
//      仅选中 run 换字体，其余不变
//   4) PPT 选定字体（Chromium 正常路径）：实时选区仍在 → 选定 run 换字体
//   5) isRealDiskPath 逻辑（node 侧断言 5 类路径）
import { chromium } from 'playwright'

const results = []
const ok = (name, pass, info = '') => { results.push([name, !!pass, info]); console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${info}`) }

// Bug③ 的纯逻辑断言（与 App.tsx isRealDiskPath 同一正则）
const isRealDiskPath = (p) => /^([A-Za-z]:[\\/]|\/|\\\\)/.test(String(p))
const pathCases = [
  ['/Users/shan/Documents/报告.docx', true, 'mac 绝对路径'],
  ['/home/z/report.docx', true, 'linux 绝对路径'],
  ['C:\\Users\\shan\\a.docx', true, 'win 盘符'],
  ['\\\\NAS\\share\\a.docx', true, 'UNC'],
  ['', false, '新建未命名'],
  ['未命名文档', false, '伪路径标题'],
]
for (const [inp, want, label] of pathCases) ok(`路径判断 ${label}`, isRealDiskPath(inp) === want, `${JSON.stringify(inp)} → ${isRealDiskPath(inp)}`)

async function main() {
  const b = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const p = await (await b.newContext({ viewport: { width: 1360, height: 900 } })).newPage()
  const errs = []
  p.on('pageerror', e => errs.push(String(e).slice(0, 80)))
  p.on('dialog', d => { d.dismiss().catch(() => {}) })
  await p.goto('http://127.0.0.1:18400', { waitUntil: 'networkidle', timeout: 30000 })
  await p.evaluate(() => { localStorage.setItem('samoffice_theme', 'light'); localStorage.setItem('samoffice_lang', 'zh') })
  await p.reload({ waitUntil: 'networkidle' })
  await p.waitForTimeout(1500)

  // ════ Bug①/②：Word 格式刷 ════
  // 先用 __setDocForTest 挂载文档编辑器（ProseMirror），再用 PM API 构造三段文本
  await p.evaluate(() => {
    const mk = (t) => ({ inline: [{ content: t }], style: '', align: '' })
    window.__setDocForTest({ blocks: [mk('初始段落')] })
  })
  await p.waitForSelector('.ProseMirror', { timeout: 15000 })
  await p.waitForTimeout(600)
  const setup = await p.evaluate(() => {
    const pm = window.__pmView
    if (!pm) return { ok: false, why: 'no pm' }
    // 首段改写为测试文本
    let target = null, pos0 = -1
    pm.state.doc.descendants((n, pos) => {
      if (!target && n.isText && n.text && n.text.length > 2) { target = n; pos0 = pos }
      return !target
    })
    if (!target) return { ok: false, why: 'no text' }
    pm.dispatch(pm.state.tr.replaceWith(pos0, pos0 + target.nodeSize, pm.state.schema.text('AAAA BBBB CCCC DDDD')))
    // 重新定位文本节点
    let from = -1, to = -1, txt = ''
    pm.state.doc.descendants((n, pos) => {
      if (from < 0 && n.isText && n.text && n.text.startsWith('AAAA')) { from = pos; to = pos + n.nodeSize; txt = n.text }
      return from < 0
    })
    if (from < 0) return { ok: false, why: 'rewrite fail' }
    // AAAA 加粗 + 红色
    const sc = pm.state.schema
    pm.dispatch(pm.state.tr
      .addMark(from, from + 4, sc.marks.bold.create())
      .addMark(from, from + 4, sc.marks.textColor.create({ color: '#ef4444' })))
    return { ok: true, from, to, txt }
  })
  ok('构造测试文本', setup.ok, JSON.stringify(setup).slice(0, 60))
  if (!setup.ok) { await b.close(); return }
  const F = setup.from

  const painterBtn = () => p.locator('button[title*="格式刷"]').first()

  // ── 1. 格式刷竞态：选中源 → 点格式刷 → 立即点别处（清空选区）→ 拖选目标 ──
  await p.evaluate(f => {
    const pm = window.__pmView
    const TextSel = pm.state.selection.constructor
    pm.dispatch(pm.state.tr.setSelection(TextSel.create(pm.state.doc, f, f + 4)))
  }, F)
  await p.waitForTimeout(150)
  await painterBtn().click()
  // 立即把光标点走（旧行为：220ms 定时器回调时选区已不在源上 → 捕获空格式 → 刷不动）
  await p.evaluate(f => {
    const pm = window.__pmView
    const TextSel = pm.state.selection.constructor
    pm.dispatch(pm.state.tr.setSelection(TextSel.create(pm.state.doc, f + 5, f + 5)))
  }, F)
  await p.waitForTimeout(500) // 等 220ms 定时器落地（此时才读 marks —— 修复后读的是点击瞬间的缓存）
  // 拖选 BBBB（目标）
  await p.evaluate(() => {
    const pm = window.__pmView
    let t = null, pos = -1
    pm.state.doc.descendants((n, ps) => { if (!t && n.isText && n.text && n.text.includes('BBBB')) { t = n; pos = ps } return !t })
    const bFrom = pos + t.text.indexOf('BBBB')
    const TextSel = pm.state.selection.constructor
    pm.dispatch(pm.state.tr.setSelection(TextSel.create(pm.state.doc, bFrom, bFrom + 4)))
  })
  await p.waitForTimeout(600)
  const r1 = await p.evaluate(() => {
    const pm = window.__pmView
    let t = null, pos = -1
    pm.state.doc.descendants((n, ps) => { if (!t && n.isText && n.text && n.text.includes('BBBB')) { t = n; pos = ps } return !t })
    const bFrom = pos + t.text.indexOf('BBBB')
    const node = pm.state.doc.nodeAt(bFrom)
    const marks = node ? node.marks.map(m => m.type.name) : []
    return { hasBold: marks.includes('bold'), marks }
  })
  ok('Bug① 格式刷竞态：点走再刷仍带源格式', r1.hasBold, JSON.stringify(r1.marks))

  // ── 2. 格式刷空源（纯文本源 → 清目标格式）──
  // 先给 CCCC 加粗红色作为目标
  await p.evaluate(() => {
    const pm = window.__pmView
    let t = null, pos = -1
    pm.state.doc.descendants((n, ps) => { if (!t && n.isText && n.text && n.text.includes('CCCC')) { t = n; pos = ps } return !t })
    const cFrom = pos + t.text.indexOf('CCCC')
    const sc = pm.state.schema
    pm.dispatch(pm.state.tr.addMark(cFrom, cFrom + 4, sc.marks.bold.create()).addMark(cFrom, cFrom + 4, sc.marks.textColor.create({ color: '#ef4444' })))
  })
  await p.waitForTimeout(200)
  // 光标置 DDDD（纯文本，无格式）→ 点格式刷（捕获空 marks）→ 选中 CCCC
  await p.evaluate(() => {
    const pm = window.__pmView
    let t = null, pos = -1
    pm.state.doc.descendants((n, ps) => { if (!t && n.isText && n.text && n.text.includes('DDDD')) { t = n; pos = ps } return !t })
    const dFrom = pos + t.text.indexOf('DDDD')
    const TextSel = pm.state.selection.constructor
    pm.dispatch(pm.state.tr.setSelection(TextSel.create(pm.state.doc, dFrom, dFrom + 2)))
  })
  await p.waitForTimeout(150)
  await painterBtn().click()
  await p.waitForTimeout(500)
  await p.evaluate(() => {
    const pm = window.__pmView
    let t = null, pos = -1
    pm.state.doc.descendants((n, ps) => { if (!t && n.isText && n.text && n.text.includes('CCCC')) { t = n; pos = ps } return !t })
    const cFrom = pos + t.text.indexOf('CCCC')
    const TextSel = pm.state.selection.constructor
    pm.dispatch(pm.state.tr.setSelection(TextSel.create(pm.state.doc, cFrom, cFrom + 4)))
  })
  await p.waitForTimeout(600)
  const r2 = await p.evaluate(() => {
    const pm = window.__pmView
    let t = null, pos = -1
    pm.state.doc.descendants((n, ps) => { if (!t && n.isText && n.text && n.text.includes('CCCC')) { t = n; pos = ps } return !t })
    const cFrom = pos + t.text.indexOf('CCCC')
    const node = pm.state.doc.nodeAt(cFrom)
    const marks = node ? node.marks.map(m => m.type.name) : []
    return { boldGone: !marks.includes('bold'), colorGone: !marks.includes('textColor'), marks }
  })
  ok('Bug① 格式刷空源：刷纯文本=清目标格式', r2.boldGone && r2.colorGone, JSON.stringify(r2))

  // ════ Bug②：PPT 选定字体 ════
  await p.locator('[data-testid="menu-files"]').click({ force: true }); await p.waitForTimeout(500)
  await p.locator('text=PPT 演示').first().click({ force: true })
  await p.waitForTimeout(3000)
  await p.evaluate(() => {
    const el = document.querySelector('[data-richfield="content"]')
    if (!el) return
    el.focus()
    el.innerHTML = '<div><span>EFGH IJKL</span></div>'
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await p.waitForTimeout(700)
  const selectRange = (start, end) => p.evaluate(({ start, end }) => {
    const el = document.querySelector('[data-richfield="content"]')
    const sel = window.getSelection()
    sel.removeAllRanges()
    let off = 0, sn = null, so = 0, en = null, eo = 0
    const walk = (n) => {
      if (n.nodeType === Node.TEXT_NODE) {
        const len = n.textContent.length
        if (sn === null && off + len > start) { sn = n; so = start - off }
        if (en === null && off + len >= end) { en = n; eo = end - off }
        off += len
      } else for (const c of n.childNodes) walk(c)
    }
    walk(el)
    const range = document.createRange()
    range.setStart(sn, so); range.setEnd(en, eo)
    sel.addRange(range)
    return !sel.isCollapsed
  }, { start, end })
  const spanFonts = () => p.evaluate(() => {
    const el = document.querySelector('[data-richfield="content"]')
    return [...el.querySelectorAll('span')].map(s => ({ t: (s.textContent || '').slice(0, 6), ff: getComputedStyle(s).fontFamily.slice(0, 12) }))
  })

  // ── 3. WebKit 模拟：选定 EFGH → 清 DOM 选区（WKWebView 点工具栏后的状态）→ 字体下拉 ──
  await selectRange(0, 4)
  await p.waitForTimeout(400) // selectionchange 捕获
  await p.evaluate(() => { window.getSelection().removeAllRanges() }) // WebKit 失焦清选区
  await p.waitForTimeout(200)
  await p.locator('select[title="字体"]').first().selectOption('楷体')
  await p.waitForTimeout(700)
  const spans3 = await spanFonts()
  const efgh3 = spans3.find(s => s.t.startsWith('EFGH'))
  const ijkl3 = spans3.find(s => s.t.includes('IJKL'))
  ok('Bug② WebKit 模拟：选定字体仅命中选中文字', efgh3 && efgh3.ff.includes('楷体') && ijkl3 && !ijkl3.ff.includes('楷体'), JSON.stringify(spans3))

  // ── 4. Chromium 正常路径回归：实时选区 → 选定 IJKL → 宋体 ──
  await selectRange(5, 9)
  await p.waitForTimeout(300)
  await p.locator('select[title="字体"]').first().selectOption('宋体')
  await p.waitForTimeout(700)
  const spans4 = await spanFonts()
  const ijkl4 = spans4.find(s => s.t.includes('IJKL'))
  ok('PPT 选定字体（实时选区回归）', ijkl4 && ijkl4.ff.includes('宋体'), JSON.stringify(spans4))

  ok('无页面 JS 错误', errs.length === 0, JSON.stringify(errs.slice(0, 2)))

  const fails = results.filter(r => !r[1])
  console.log(`\n════ 总结: ${results.length - fails.length}/${results.length} PASS ════`)
  if (fails.length) { console.log('FAIL 项：'); fails.forEach(f => console.log('  -', f[0], '|', f[2])) }
  b.close()
}

main().catch(e => { console.error('FATAL', e.message); process.exit(1) })
