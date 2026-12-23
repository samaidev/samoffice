import { chromium } from 'playwright'
// round71 边框逐按钮验证（对齐 Word 预设替换语义）：从全框线基线逐个点击每个预设，
// 断言 3×3 表格每格四边 computed style 与预设目标完全一致；并覆盖另一份仅上下边线
// 的 docx 表格与局部 2x2 选区（含选区外邻居反向边同步去除）。
const OFFICE = process.env.OFFICE || 'http://127.0.0.1:18400'
const b = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--no-sandbox'] })
const p = await (await b.newContext({ viewport: { width: 1360, height: 900 } })).newPage()
p.setDefaultTimeout(20000)
const results = []
const ok = (name, pass, info = '') => { results.push([name, !!pass, info]); console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${info}`) }
p.on('pageerror', e => console.log('[pageerror]', String(e).slice(0, 200)))
await p.goto(OFFICE, { waitUntil: 'networkidle', timeout: 30000 })
await p.evaluate(() => localStorage.setItem('samoffice_lang', 'zh'))
await p.reload({ waitUntil: 'networkidle' })
await p.waitForTimeout(1200)
await p.locator('[data-testid="menu-files"]').click({ force: true }); await p.waitForTimeout(400)
await p.locator('text=Word 文档').first().click({ force: true }); await p.waitForTimeout(2200)
ok('编辑器就绪', await p.locator('.ProseMirror').count() > 0)

// open docx fixture with two tables (table1 all grid, table2 horizontal-only)
await p.evaluate(async () => { const buf = await (await fetch('/fixtures/small_table.docx')).arrayBuffer(); await window.__setFileForTest(new File([buf], 'small_table.docx')); })
await p.waitForFunction(() => !!document.querySelector('.ProseMirror table'), null, { timeout: 120000 })
await p.waitForTimeout(4000)

const dumpSides = (idx) => p.evaluate((idx) => {
  const vis = [...document.querySelectorAll('.ProseMirror table')].filter(t => { const r = t.getBoundingClientRect(); return r.width > 10 && r.height > 10 })
  const t = vis[idx]
  return [...t.querySelectorAll('td,th')].map(td => ['Top','Right','Bottom','Left'].map(s => getComputedStyle(td)['border' + s + 'Style'] === 'none' ? 'n' : 's').join(''))
}, idx)
const openMenu = async () => {
  if (await p.locator('button:has-text("无框线")').first().isVisible().catch(() => false)) return
  await p.locator('button[title="边框"]').first().click({ force: true })
  await p.waitForTimeout(300)
}
const clickPreset = async (label) => {
  await openMenu()
  await p.locator(`button:has-text("${label}")`).first().click({ force: true })
  await p.waitForTimeout(500)
}
const selectRange = async (idx, a, z) => {
  await p.evaluate((idx) => {
    const vis = [...document.querySelectorAll('.ProseMirror table')].filter(t => { const r = t.getBoundingClientRect(); return r.width > 10 && r.height > 10 })
    vis[idx].scrollIntoView({ block: 'center' })
  }, idx)
  await p.waitForTimeout(400)
  const boxes = await p.evaluate(({ idx, a, z }) => {
    const vis = [...document.querySelectorAll('.ProseMirror table')].filter(t => { const r = t.getBoundingClientRect(); return r.width > 10 && r.height > 10 })
    const tds = [...vis[idx].querySelectorAll('td,th')]
    const ra = tds[a].getBoundingClientRect(), rz = tds[z].getBoundingClientRect()
    return { ax: ra.x + 20, ay: ra.y + 10, zx: rz.x + 20, zy: rz.y + 10 }
  }, { idx, a, z })
  await p.mouse.click(boxes.ax, boxes.ay)
  await p.waitForTimeout(120)
  await p.keyboard.down('Shift'); await p.mouse.click(boxes.zx, boxes.zy); await p.keyboard.up('Shift')
  await p.waitForTimeout(450)
}
// expected matrix for 3x3 whole-table presets, order Top Right Bottom Left
const exp = (preset) => {
  const out = []
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const p = ({
      all: [1,1,1,1], none: [0,0,0,0],
      outer: [+(r===0), +(c===2), +(r===2), +(c===0)],
      inner: [+(r>0), +(c<2), +(r<2), +(c>0)],
      innerH: [+(r>0), 0, +(r<2), 0],
      innerV: [0, +(c<2), 0, +(c>0)],
      top: [+(r===0), 0, 0, 0],
      bottom: [0, 0, +(r===2), 0],
      left: [0, 0, 0, +(c===0)],
      right: [0, +(c===2), 0, 0],
    })[preset]
    out.push(p.map(v => v ? 's' : 'n').join(''))
  }
  return out
}
const labels = { all: '所有框线', none: '无框线', outer: '外侧框线', inner: '内部框线', innerH: '内部横线', innerV: '内部竖线', top: '上框线', bottom: '下框线', left: '左框线', right: '右框线' }
const visibleCount = await p.evaluate(() => [...document.querySelectorAll('.ProseMirror table')].filter(t => { const r = t.getBoundingClientRect(); return r.width > 10 && r.height > 10 }).length)
ok('文档含 2 个可见表格', visibleCount === 2, `n=${visibleCount}`)

// A. 表格 1（全框线）从全框线基线逐个点击每个预设，断言精确四边矩阵
for (const preset of ['all','none','outer','inner','innerH','innerV','top','bottom','left','right']) {
  await selectRange(0, 0, 8)
  await clickPreset('所有框线') // reset baseline full grid (whole table still selected)
  const rr = await p.evaluate(() => (window.__pmView.state.selection.ranges || []).length)
  if (rr < 9) await selectRange(0, 0, 8)
  await clickPreset(labels[preset])
  const got = await dumpSides(0)
  const want = exp(preset)
  ok(`表格1 全框基线点「${labels[preset]}」四边精确`, JSON.stringify(got) === JSON.stringify(want), `got=${got.join(',')} want=${want.join(',')}`)
}

// B. 表格 2（只有上/下边线）逐个预设
for (const preset of ['outer','inner','innerH','innerV','top','bottom','left','right','none','all']) {
  await selectRange(1, 0, 8)
  await clickPreset(labels[preset])
  const got = await dumpSides(1)
  const want = exp(preset)
  ok(`表格2(横线表)点「${labels[preset]}」四边精确`, JSON.stringify(got) === JSON.stringify(want), `got=${got.join(',')} want=${want.join(',')}`)
}

// C. 局部选择 2x2（表格1，单元格 0,1,4,3 即左上 2x2）：内部框线/外侧框线，含边界去线传播
await selectRange(0, 0, 8)
await clickPreset('所有框线')
await selectRange(0, 0, 4) // cells 0,1,2,3 = rows 0-1, cols 0-1 (2x2)
const selC = await p.evaluate(() => (window.__pmView.state.selection.ranges || []).length)
ok('局部选区建立 2x2', selC === 4, `ranges=${selC}`)
await clickPreset('内部框线')
let got = await dumpSides(0)
// 选区内 cells 0,1,3,4: 0=内右+下 -> nssn; 1=左+下 -> ns?; compute via local coords
// cells: 0(0,0) nssn; 1(0,1) nsss? left+right+bottom for 2x2 inner: (0,1) left+bottom => ns? order T,R,B,L => n n s s? wait 2x2 inner cell(0,1): top false,right false,bottom true,left true => "nnss"
// cell(1,0)(idx3): top+right+bottom? r=1>0 top on, c=0<1 right on, r=1<1 bottom off, left off => "ssnn"
// cell(1,1)(idx4): top+left => "snns"
// outside: idx2 (0,2) left off -> "sssn"? originally ssss, keep top,right,bottom, lose left => "sssn"
// idx5 (1,2) left off => "sssn"; idx6 (2,0) top off => "nsss"; idx7 (2,1) top off => "nsss"; idx8 unchanged "ssss"
const wantInner = ['nssn','nnss','sssn','ssnn','snns','sssn','nsss','nsss','ssss']
ok('局部 2x2 内部框线（含邻居反向边同步去除）', JSON.stringify(got) === JSON.stringify(wantInner), `got=${got.join(',')} want=${wantInner.join(',')}`)

// 局部外侧框线
await selectRange(0, 0, 4)
await clickPreset('外侧框线')
got = await dumpSides(0)
const wantOuter = ['ssss','ssnn','snnn','snnn','ssnn','ssss','snnn','ssss','ssss']
// recompute proper want: selected cells 0,1,3,4 outer: 0 top+left => snns; 1 top+right => ssnn; 3 bottom+left => nnss; 4 right+bottom => nssn
// wait neighbors outside not modified for outer (only on-sides); original neighbor lines off from prior inner test? baseline was all before select, then inner removed shared edges with neighbors: idx2 left off, idx5 left off, idx6 top off, idx7 top off. Outer doesn't restore them.
const wantOuterReal = ['snns','ssnn','sssn','nnss','nssn','sssn','nsss','nsss','ssss']
ok('局部 2x2 外侧框线（选区外框开启）', JSON.stringify(got) === JSON.stringify(wantOuterReal), `got=${got.join(',')} want=${wantOuterReal.join(',')}`)

await p.screenshot({ path: '/tmp/bordertest/full_end.png' })
const fails = results.filter(r => !r[1])
console.log(`\n==== 总结: ${results.length - fails.length}/${results.length} PASS ====`)
if (fails.length) fails.forEach(f => console.log('  FAIL', f[0], '|', f[2]))
await b.close()
