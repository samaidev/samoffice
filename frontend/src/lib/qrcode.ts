/**
 * 极简 QR 码生成器（无第三方依赖）
 * 只实现「字节模式 + 纠错等级 M + 版本 1..10」，足够容纳分享地址（约 80 字节）。
 * 算法遵循 ISO/IEC 18004：数据编码 → RS 纠错 → 交织 → 功能图形 → 8 种掩码择优。
 */

/** 每个版本 M 级的分块方案（每块的纠错后码字数 = 数据码字 + 纠错码字） */
const BLOCK_SIZES_M: number[][] = [
  [16], // v1
  [28], // v2
  [44], // v3
  [32, 32], // v4
  [43, 43], // v5
  [27, 27, 27, 27], // v6
  [31, 31, 31, 31], // v7
  [38, 38, 39, 39], // v8
  [36, 36, 36, 37, 37], // v9
  [43, 43, 43, 43, 44], // v10
]

/** 每个版本 M 级每块的纠错码字数 */
const EC_PER_BLOCK_M = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26]

/** 每个版本的对齐图形中心坐标 */
const ALIGN_POS: number[][] = [
  [], // v1
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

const MAX_VERSION = 10

// === GF(256) ===
const EXP: number[] = new Array(512)
const LOG: number[] = new Array(256)
;(() => {
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
})()

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a] + LOG[b]]
}

/** 生成多项式（首项系数为 1），返回 deg+1 个系数 */
function rsGenerator(deg: number): number[] {
  let poly = [1]
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], EXP[i])
    }
    poly = next
  }
  return poly
}

/** 计算一块数据的纠错码字 */
function rsEncode(data: number[], ecLen: number): number[] {
  const gen = rsGenerator(ecLen)
  const res = new Array(ecLen).fill(0)
  for (const byte of data) {
    const factor = byte ^ res[0]
    res.shift()
    res.push(0)
    for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(gen[i + 1], factor)
  }
  return res
}

function bitLength(n: number): number {
  let len = 0
  while (n !== 0) {
    len++
    n >>>= 1
  }
  return len
}

function bchFormat(data: number): number {
  const G15 = 0x537
  const G15_MASK = 0x5412
  let d = data << 10
  while (bitLength(d) - bitLength(G15) >= 0) d ^= G15 << (bitLength(d) - bitLength(G15))
  return ((data << 10) | d) ^ G15_MASK
}

function bchVersion(version: number): number {
  const G18 = 0x1f25
  let d = version << 12
  while (bitLength(d) - bitLength(G18) >= 0) d ^= G18 << (bitLength(d) - bitLength(G18))
  return (version << 12) | d
}

/** UTF-8 编码（不依赖 TextEncoder 的旧环境兜底） */
function utf8Bytes(text: string): number[] {
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
        i++
      }
    }
    if (code < 0x80) out.push(code)
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
  }
  return out
}

/** 选择能容纳 payload 的最小版本（返回版本号，同时给出数据码字数） */
function pickVersion(payloadLen: number): number {
  for (let v = 1; v <= MAX_VERSION; v++) {
    const dataCount = BLOCK_SIZES_M[v - 1].reduce((a, b) => a + b, 0)
    const ccBits = v <= 9 ? 8 : 16
    if (4 + ccBits + payloadLen * 8 <= dataCount * 8) return v
  }
  return MAX_VERSION
}

/** 生成最终码字序列（数据 + 纠错，已交织） */
function buildCodewords(bytes: number[], version: number): number[] {
  const blocks = BLOCK_SIZES_M[version - 1]
  const ecLen = EC_PER_BLOCK_M[version - 1]
  const totalData = blocks.reduce((a, b) => a + b, 0)
  const ccBits = version <= 9 ? 8 : 16

  const bits: number[] = []
  const push = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4) // 字节模式
  push(bytes.length, ccBits)
  for (const b of bytes) push(b, 8)
  // 结束符 + 补齐到字节边界
  const capacityBits = totalData * 8
  for (let i = 0; i < 4 && bits.length < capacityBits; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const dataCodewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]
    dataCodewords.push(v)
  }
  const pad = [0xec, 0x11]
  for (let i = 0; dataCodewords.length < totalData; i++) dataCodewords.push(pad[i % 2])

  // 分块 + 纠错
  const dcBlocks: number[][] = []
  const ecBlocks: number[][] = []
  let offset = 0
  for (const size of blocks) {
    const chunk = dataCodewords.slice(offset, offset + size)
    offset += size
    dcBlocks.push(chunk)
    ecBlocks.push(rsEncode(chunk, ecLen))
  }

  // 交织
  const out: number[] = []
  const maxDc = Math.max(...blocks)
  for (let i = 0; i < maxDc; i++) {
    for (const dcb of dcBlocks) if (i < dcb.length) out.push(dcb[i])
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ecb of ecBlocks) if (i < ecb.length) out.push(ecb[i])
  }
  return out
}

const MASKS: Array<(r: number, c: number) => boolean> = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

class Matrix {
  size: number
  modules: boolean[][]
  /** true 表示功能图形（定位/校正/格式信息等），数据区不写入 */
  isFunc: boolean[][]

  constructor(version: number) {
    this.size = version * 4 + 17
    this.modules = Array.from({ length: this.size }, () => new Array(this.size).fill(false))
    this.isFunc = Array.from({ length: this.size }, () => new Array(this.size).fill(false))
  }

  setFunc(r: number, c: number, dark: boolean) {
    this.modules[r][c] = dark
    this.isFunc[r][c] = true
  }

  probe(row: number, col: number) {
    for (let r = -1; r <= 7; r++) {
      if (row + r < 0 || row + r >= this.size) continue
      for (let c = -1; c <= 7; c++) {
        if (col + c < 0 || col + c >= this.size) continue
        const dark =
          (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
          (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4)
        this.setFunc(row + r, col + c, dark)
      }
    }
  }

  align(row: number, col: number) {
    for (let r = -2; r <= 2; r++) {
      for (let c = -2; c <= 2; c++) {
        this.setFunc(row + r, col + c, Math.max(Math.abs(r), Math.abs(c)) !== 1)
      }
    }
  }

  timing() {
    for (let r = 8; r < this.size - 8; r++) {
      if (!this.isFunc[r][6]) this.setFunc(r, 6, r % 2 === 0)
    }
    for (let c = 8; c < this.size - 8; c++) {
      if (!this.isFunc[6][c]) this.setFunc(6, c, c % 2 === 0)
    }
  }

  typeInfo(mask: number) {
    const data = bchFormat((0 << 3) | mask) // M 级的纠错等级位为 00
    for (let i = 0; i < 15; i++) {
      const dark = ((data >> i) & 1) === 1
      if (i < 6) this.setFunc(i, 8, dark)
      else if (i < 8) this.setFunc(i + 1, 8, dark)
      else this.setFunc(this.size - 15 + i, 8, dark)
    }
    for (let i = 0; i < 15; i++) {
      const dark = ((data >> i) & 1) === 1
      if (i < 8) this.setFunc(8, this.size - i - 1, dark)
      else if (i < 9) this.setFunc(8, 15 - i - 1 + 1, dark)
      else this.setFunc(8, 15 - i - 1, dark)
    }
    this.setFunc(this.size - 8, 8, true) // 固定的黑模块
  }

  versionInfo(version: number) {
    if (version < 7) return
    const bits = bchVersion(version)
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >> i) & 1) === 1
      this.setFunc(Math.floor(i / 3), (i % 3) + this.size - 8 - 3, dark)
      this.setFunc((i % 3) + this.size - 8 - 3, Math.floor(i / 3), dark)
    }
  }

  /** 按 zigzag 顺序写入码字位 */
  placeData(codewords: number[], mask: number) {
    const fn = MASKS[mask]
    let byteIndex = 0
    let bitIndex = 7
    let row = this.size - 1
    let inc = -1
    for (let col = this.size - 1; col > 0; col -= 2) {
      if (col === 6) col--
      for (;;) {
        for (let c = 0; c < 2; c++) {
          const cc = col - c
          if (!this.isFunc[row][cc]) {
            let dark = false
            if (byteIndex < codewords.length) dark = ((codewords[byteIndex] >>> bitIndex) & 1) === 1
            this.modules[row][cc] = dark !== fn(row, cc)
            bitIndex--
            if (bitIndex === -1) {
              byteIndex++
              bitIndex = 7
            }
          }
        }
        row += inc
        if (row < 0 || row >= this.size) {
          row -= inc
          inc = -inc
          break
        }
      }
    }
  }
}

function penalty(m: Matrix): number {
  const size = m.size
  const mod = m.modules
  let score = 0
  // 规则 1：行/列连续同色
  for (let r = 0; r < size; r++) {
    let runColor = mod[r][0]
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (mod[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = mod[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }
  for (let c = 0; c < size; c++) {
    let runColor = mod[0][c]
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (mod[r][c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = mod[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }
  // 规则 2：2×2 同色块
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mod[r][c]
      if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3
    }
  }
  // 规则 3：类似定位图形的一维图案
  const pattern1 = [true, false, true, true, true, false, true, false, false, false, false]
  const pattern2 = [false, false, false, false, true, false, true, true, true, false, true]
  const matches = (get: (i: number) => boolean, start: number) => {
    let a = true
    let b = true
    for (let i = 0; i < 11; i++) {
      const v = get(start + i)
      if (v !== pattern1[i]) a = false
      if (v !== pattern2[i]) b = false
      if (!a && !b) return 0
    }
    return (a ? 40 : 0) + (b ? 40 : 0)
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c + 11 <= size; c++) score += matches((i) => mod[r][i], c)
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r + 11 <= size; r++) score += matches((i) => mod[i][c], r)
  }
  // 规则 4：黑白比例偏离 50%
  let dark = 0
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (mod[r][c]) dark++
  const ratio = (dark * 100) / (size * size)
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10
  return score
}

/**
 * 生成 QR 矩阵（true = 黑），不加静区；调用方可自行留白。
 */
export function qrMatrix(text: string, forcedMask?: number): boolean[][] {
  const bytes = utf8Bytes(text)
  const version = pickVersion(bytes.length)
  if (bytes.length > 0 && pickVersion(bytes.length) === MAX_VERSION) {
    const dataCount = BLOCK_SIZES_M[MAX_VERSION - 1].reduce((a, b) => a + b, 0)
    if (4 + 16 + bytes.length * 8 > dataCount * 8) throw new Error('QR payload too large')
  }
  const codewords = buildCodewords(bytes, version)

  const build = (mask: number): Matrix => {
    const m = new Matrix(version)
    m.probe(0, 0)
    m.probe(m.size - 7, 0)
    m.probe(0, m.size - 7)
    const pos = ALIGN_POS[version - 1] || []
    for (const r of pos) {
      for (const c of pos) {
        if (m.isFunc[r][c]) continue
        m.align(r, c)
      }
    }
    m.timing()
    m.versionInfo(version)
    m.typeInfo(mask)
    m.placeData(codewords, mask)
    return m
  }

  if (forcedMask != null) return build(forcedMask).modules

  let best = build(0)
  let bestScore = penalty(best)
  for (let mask = 1; mask < 8; mask++) {
    const cand = build(mask)
    const s = penalty(cand)
    if (s < bestScore) {
      best = cand
      bestScore = s
    }
  }
  return best.modules
}
