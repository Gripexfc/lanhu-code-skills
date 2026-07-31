#!/usr/bin/env node

/**
 * lanhu-to-code 像素级 diff 验证脚本
 *
 * 用途：把渲染截图与设计稿截图做像素级对比，输出差异热力图 + 差异占比 + Top 差异区域。
 * 属于 SKILL.md §4.0 像素级 diff 验证门禁的执行工具。
 *
 * 用法：
 *   node scripts/pixel-diff.js --expected <设计稿.png> --actual <渲染.png|预览URL> [选项]
 *
 * 选项：
 *   --expected <path>   设计稿截图（PNG）             [必填]
 *   --actual <path|url> 渲染截图 PNG，或 H5 预览 URL   [必填]
 *   --viewport <WxH>    URL 模式截图视口（默认 375x812）
 *   --wait <ms>         URL 模式截图前等待（默认 1500）
 *   --threshold <0..1>  单像素差异灵敏度（默认 0.1，容忍字体抗锯齿微差）
 *   --max-diff <0..1>   门禁阈值，差异占比超此 exit 1（默认 0.01=1%）
 *   --grid <N>          Top 区域网格划分数（默认 8）
 *   --out <dir>         diff.png 与 actual.png 输出目录（默认当前目录）
 *   --save-actual <path> URL 模式下保存截图的路径（默认 <out>/actual.png）
 *
 * 依赖（不随 skill 打包，运行时从消费者项目 cwd 解析）：
 *   pngjs + pixelmatch（diff 核心，必需）
 *   playwright（仅 URL 模式自动截图需要；缺失则提示降级人工模式）
 *
 * 输出：stdout JSON + <out>/diff.png，exit code: 0=通过 / 1=超门禁 / 2=环境错误
 */

const fs = require('fs')
const path = require('path')
const { createRequire } = require('module')

// ─── 参数解析 ────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { viewport: '375x812', wait: 1500, threshold: 0.1, maxDiff: 0.01, grid: 8, out: '.' }
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i]
    const v = argv[++i]
    switch (k) {
      case '--expected': args.expected = v; break
      case '--actual': args.actual = v; break
      case '--viewport': args.viewport = v; break
      case '--wait': args.wait = parseInt(v, 10); break
      case '--threshold': args.threshold = parseFloat(v); break
      case '--max-diff': args.maxDiff = parseFloat(v); break
      case '--grid': args.grid = parseInt(v, 10); break
      case '--out': args.out = v; break
      case '--save-actual': args.saveActual = v; break
      default:
        console.error(`未知参数: ${k}`)
        process.exit(2)
    }
  }
  if (!args.expected || !args.actual) {
    console.error('用法: node scripts/pixel-diff.js --expected <设计稿.png> --actual <渲染.png|预览URL>')
    process.exit(2)
  }
  // 数值参数边界校验（提前给出可读错误，避免下游除零 / 非法范围导致晦涩 crash）
  if (!Number.isFinite(args.grid) || args.grid < 1) {
    console.error(JSON.stringify({ error: 'bad-arg', message: `--grid 必须是 ≥1 的整数，收到: ${args.grid}` }))
    process.exit(2)
  }
  if (!Number.isFinite(args.wait) || args.wait < 0) {
    console.error(JSON.stringify({ error: 'bad-arg', message: `--wait 必须是 ≥0 的整数（毫秒），收到: ${args.wait}` }))
    process.exit(2)
  }
  if (!Number.isFinite(args.threshold) || args.threshold < 0 || args.threshold > 1) {
    console.error(JSON.stringify({ error: 'bad-arg', message: `--threshold 必须 0..1，收到: ${args.threshold}` }))
    process.exit(2)
  }
  if (!Number.isFinite(args.maxDiff) || args.maxDiff < 0 || args.maxDiff > 1) {
    console.error(JSON.stringify({ error: 'bad-arg', message: `--max-diff 必须 0..1，收到: ${args.maxDiff}` }))
    process.exit(2)
  }
  // viewport 仅 URL 模式（auto 截图）用到；提前校验格式，避免 chromium 启动后才崩
  const vpParts = String(args.viewport).split('x').map((n) => parseInt(n, 10))
  if (vpParts.length !== 2 || !Number.isFinite(vpParts[0]) || !Number.isFinite(vpParts[1]) || vpParts[0] <= 0 || vpParts[1] <= 0) {
    console.error(JSON.stringify({ error: 'bad-arg', message: `--viewport 必须为 <宽>x<高>（如 375x812），收到: ${args.viewport}` }))
    process.exit(2)
  }
  return args
}

// ─── 依赖解析（从消费者项目 cwd）────────────────────────────

function loadFromCwd(name) {
  // 先从脚本自身解析链找（万一 skill 目录恰好有 node_modules），再从 cwd 找
  try { return require(name) } catch (e) { /* fallthrough */ }
  try {
    const cwdRequire = createRequire(path.join(process.cwd(), 'package.json'))
    return cwdRequire(name)
  } catch (e) { return null }
}

function ensureCoreDeps() {
  const pngjs = loadFromCwd('pngjs')
  let pixelmatch = loadFromCwd('pixelmatch')
  // pixelmatch 7.x 为 ESM（package.json type:module），CJS require 得到 { __esModule, default: fn }；
  // 6.x 为 CJS 直接函数。两者统一取到函数。
  if (pixelmatch && typeof pixelmatch !== 'function' && typeof pixelmatch.default === 'function') {
    pixelmatch = pixelmatch.default
  }
  if (!pngjs || !pngjs.PNG || typeof pixelmatch !== 'function') {
    console.error(JSON.stringify({
      error: 'missing-deps',
      message: '缺少 diff 核心依赖 pngjs / pixelmatch。请在消费者项目安装：npm i -D pngjs pixelmatch',
    }))
    process.exit(2)
  }
  return { PNG: pngjs.PNG, pixelmatch }
}

// ─── 最近邻缩放（对齐尺寸，纯 JS，无额外依赖）──────────────

function resizeNearest(src, dstW, dstH) {
  const dst = Buffer.alloc(dstW * dstH * 4)
  const xRatio = src.width / dstW
  const yRatio = src.height / dstH
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x * xRatio))
      const sy = Math.min(src.height - 1, Math.floor(y * yRatio))
      const si = (sy * src.width + sx) * 4
      const di = (y * dstW + x) * 4
      dst[di] = src.data[si]
      dst[di + 1] = src.data[si + 1]
      dst[di + 2] = src.data[si + 2]
      dst[di + 3] = src.data[si + 3]
    }
  }
  return { width: dstW, height: dstH, data: dst }
}

// ─── Playwright 自动截图（URL 模式）─────────────────────────

async function screenshotFromUrl(url, viewport, waitMs, savePath) {
  const pw = loadFromCwd('playwright')
  if (!pw) {
    console.error(JSON.stringify({
      error: 'missing-playwright',
      message: 'URL 模式需要 playwright 自动截图，但未找到。请安装 npm i -D playwright 并 npx playwright install chromium；或改为人工截图后用 --actual <截图.png> 跑 diff。',
    }))
    process.exit(2)
  }
  const [w, h] = viewport.split('x').map((n) => parseInt(n, 10))
  const browser = await pw.chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: w, height: h } })
    await page.goto(url, { waitUntil: 'load', timeout: 30000 })
    if (waitMs > 0) await page.waitForTimeout(waitMs)
    await page.screenshot({ path: savePath, fullPage: false })
  } finally {
    await browser.close()
  }
}

// ─── 网格 Top 区域统计 ────────────────────────────────────────
// 不依赖 pixelmatch 的 diff 图语义（pixelmatch 7.x output 对匹配像素也写非零 alpha）。
// 直接对齐后的 expected/actual 两图自行判定每像素差异：最大通道差 > threshold*255 视为差异。
// 说明：与 diffPercent（pixelmatch 感知算法 numDiff）的判定略有差异，本结果用于「差异集中在哪个区域」的定位辅助。

function computeTopRegions(d1, d2, width, height, gridN, topK, threshold) {
  const cellW = Math.ceil(width / gridN)
  const cellH = Math.ceil(height / gridN)
  const cells = []
  for (let i = 0; i < gridN * gridN; i++) {
    cells.push({ x: (i % gridN) * cellW, y: Math.floor(i / gridN) * cellH, w: cellW, h: cellH, diff: 0, total: 0 })
  }
  const maxChannelDelta = threshold * 255
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const cellIdx = Math.min(Math.floor(y / cellH) * gridN + Math.floor(x / cellW), cells.length - 1)
      const cell = cells[cellIdx]
      cell.total++
      const dr = Math.abs(d1[i] - d2[i])
      const dg = Math.abs(d1[i + 1] - d2[i + 1])
      const db = Math.abs(d1[i + 2] - d2[i + 2])
      if (Math.max(dr, dg, db) > maxChannelDelta) cell.diff++
    }
  }
  return cells
    .map((c) => ({ x: c.x, y: c.y, w: c.w, h: c.h, localDiffPct: +(c.diff / c.total).toFixed(4) }))
    .sort((a, b) => b.localDiffPct - a.localDiffPct)
    .slice(0, topK)
}

// ─── 主流程 ──────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv)
  const { PNG, pixelmatch } = ensureCoreDeps()

  const isUrl = /^https?:\/\//i.test(args.actual)
  let mode = isUrl ? 'auto' : 'manual'
  let actualPath = args.actual

  // 提前确保 out 目录存在：URL 模式截图会先写入 <out>/actual.png，否则 playwright 写盘失败
  const outDir = args.out
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true })

  if (isUrl) {
    actualPath = args.saveActual || path.join(outDir, 'actual.png')
    // 同理：自定义 --save-actual 路径的父目录缺失时也要建好
    const saveDir = path.dirname(actualPath)
    if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, { recursive: true })
    try {
      await screenshotFromUrl(args.actual, args.viewport, args.wait, actualPath)
    } catch (e) {
      console.error(JSON.stringify({ error: 'screenshot-failed', message: String(e.message || e) }))
      process.exit(2)
    }
  }

  if (!fs.existsSync(args.expected)) {
    console.error(JSON.stringify({ error: 'expected-not-found', path: args.expected }))
    process.exit(2)
  }
  if (!fs.existsSync(actualPath)) {
    console.error(JSON.stringify({ error: 'actual-not-found', path: actualPath }))
    process.exit(2)
  }

  const expected = PNG.sync.read(fs.readFileSync(args.expected))
  let actual = PNG.sync.read(fs.readFileSync(actualPath))

  let resized = false
  if (actual.width !== expected.width || actual.height !== expected.height) {
    resized = true
    actual = resizeNearest(actual, expected.width, expected.height)
  }

  const { width, height } = expected
  const diff = new PNG({ width, height })
  const numDiff = pixelmatch(expected.data, actual.data, diff.data, width, height, {
    threshold: args.threshold,
  })

  const totalPixels = width * height
  const diffPercent = +(numDiff / totalPixels).toFixed(4)
  const topRegions = computeTopRegions(expected.data, actual.data, width, height, args.grid, 5, args.threshold)

  // outDir 已在 URL 模式分支前确保存在；manual 模式兜底再校验一次（无副作用）
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true })
  const diffPath = path.join(outDir, 'diff.png')
  fs.writeFileSync(diffPath, PNG.sync.write(diff))

  const passed = diffPercent <= args.maxDiff
  const result = {
    mode,
    resized,
    width,
    height,
    diffPixels: numDiff,
    diffPercent,
    maxDiff: args.maxDiff,
    passed,
    diffPath,
    topRegions,
  }
  console.log(JSON.stringify(result, null, 2))
  process.exit(passed ? 0 : 1)
}

main().catch((e) => {
  console.error(JSON.stringify({ error: 'unexpected', message: String(e && e.message || e) }))
  process.exit(2)
})
