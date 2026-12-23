import { chromium } from 'playwright'
// round72 顶边/左边外框兜底验证（用户报告：所有框线/外侧框线等漏掉顶部框线）：
// 1) 表格根元素 border-top/border-left 跟随首行/首列边框（折叠模式下与单元格边框合并为一条线）；
// 2) 首行单元格带 --sam-bt-w/--sam-bt-c 背景条纹变量（折叠边框丢失时的独立兜底）；
// 3) 模拟 WebView2 丢失首行单元格 border-top 后，两路兜底仍在；无顶边的预设不产生兜底线。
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
await p.evaluate(async () => { const buf = await (await fetch('/fixtures/small_table.docx')).arrayBuffer(); await window.__setFileForTest(new File([buf], 'small_table.docx')); })
await p.waitForFunction(() => !!document.querySelector('.ProseMirror table'), null, { timeout: 120000 })
await p.waitForTimeout(4000)

const boxes = await p.evaluate(() => {
  const t = [...document.querySelectorAll('.ProseMirror table')].filter(t => t.getBoundingClientRect().width > 10).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0]
  const tds = [...t.querySelectorAll('td,th')]
  const a = tds[0].getBoundingClientRect(), z = tds[tds.length - 1].getBoundingClientRect()
  return { ax: a.x + 20, ay: a.y + 10, zx: z.x + 20, zy: z.y + 10 }
})
const selectAll = async () => {
  await p.mouse.click(boxes.ax, boxes.ay); await p.waitForTimeout(120)
  await p.keyboard.down('Shift'); await p.mouse.click(boxes.zx, boxes.zy); await p.keyboard.up('Shift')
  await p.waitForTimeout(350)
}
const preset = async (label) => {
  if (!(await p.locator('button:has-text("无框线")').first().isVisible().catch(() => false))) {
    await p.locator('button[title="边框"]').first().click({ force: true }); await p.waitForTimeout(250)
  }
  await p.locator(`button:has-text("${label}")`).first().click({ force: true })
  await p.waitForTimeout(450)
}
const read = () => p.evaluate(() => {
  const t = [...document.querySelectorAll('.ProseMirror table')].filter(t => t.getBoundingClientRect().width > 10).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0]
  const td = t.querySelector('tr:first-child td, tr:first-child th')
  const cs = getComputedStyle(td)
  return { tbTop: t.style.borderTop, tbLeft: t.style.borderLeft, btW: cs.getPropertyValue('--sam-bt-w').trim(), btC: cs.getPropertyValue('--sam-bt-c').trim() }
})
const expect = {
  '所有框线': { top: true, left: true },
  '外侧框线': { top: true, left: true },
  '内部框线': { top: false, left: false },
  '内部横线': { top: false, left: false },
  '内部竖线': { top: false, left: false },
  '上框线': { top: true, left: false },
  '下框线': { top: false, left: false },
  '左框线': { top: false, left: true },
  '无框线': { top: false, left: false },
}
for (const [label, want] of Object.entries(expect)) {
  await selectAll(); await preset(label)
  const r = await read()
  ok(`「${label}」表格根外框`, (!!r.tbTop === want.top) && (!!r.tbLeft === want.left), `top=${r.tbTop || '-'} left=${r.tbLeft || '-'}`)
  ok(`「${label}」首行顶边条纹变量`, (r.btW !== '0px' && r.btC !== 'transparent') === want.top, `w=${r.btW} c=${r.btC}`)
}
// 模拟 WebView2 丢失首行单元格 border-top：表格根边框与首行条纹变量兜底仍在
await selectAll(); await preset('所有框线')
const fb = await p.evaluate(() => {
  const t = [...document.querySelectorAll('.ProseMirror table')].filter(t => t.getBoundingClientRect().width > 10).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0]
  for (const td of t.querySelectorAll('tr:first-child td, tr:first-child th')) td.style.borderTop = 'none'
  const td = t.querySelector('tr:first-child td, tr:first-child th')
  const cs = getComputedStyle(td)
  return { tbTop: t.style.borderTop, btW: cs.getPropertyValue('--sam-bt-w').trim(), btC: cs.getPropertyValue('--sam-bt-c').trim(), bgImg: cs.backgroundImage }
})
ok('首行单元格上边丢失后兜底仍在', !!fb.tbTop && fb.btW !== '0px' && fb.btC !== 'transparent' && fb.bgImg.includes('gradient'), JSON.stringify(fb))
const fails = results.filter(r => !r[1])
console.log(`\n==== 总结: ${results.length - fails.length}/${results.length} PASS ====`)
if (fails.length) { fails.forEach(f => console.log('  FAIL', f[0], '|', f[2])); process.exitCode = 1 }
await b.close()
