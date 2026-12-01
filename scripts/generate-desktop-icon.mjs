import { Buffer } from 'node:buffer'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const desktopDir = join(root, 'desktop')
const svgPath = join(root, 'public', 'icon.svg')
const faviconPath = join(root, 'src', 'app', 'favicon.ico')

/**
 * 将多尺寸 PNG 帧打包为标准 ICO 二进制文件。
 */
function packIco(frames) {
  const count = frames.length
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(count, 4)

  const dirEntries = Buffer.alloc(16 * count)
  let offset = 6 + 16 * count
  frames.forEach(({ size, png }, index) => {
    const base = index * 16
    dirEntries[base] = size >= 256 ? 0 : size
    dirEntries[base + 1] = size >= 256 ? 0 : size
    dirEntries[base + 2] = 0
    dirEntries[base + 3] = 0
    dirEntries.writeUInt16LE(1, base + 4)
    dirEntries.writeUInt16LE(32, base + 6)
    dirEntries.writeUInt32LE(png.length, base + 8)
    dirEntries.writeUInt32LE(offset, base + 12)
    offset += png.length
  })

  return Buffer.concat([header, dirEntries, ...frames.map(f => f.png)])
}

// 读取主 SVG 图标并编码为 data URL，确保所有尺寸共享同一矢量源
const svgDataUrl = `data:image/svg+xml;base64,${readFileSync(svgPath).toString('base64')}`

const browser = await chromium.launch()
try {
  const context = await browser.newContext({ deviceScaleFactor: 1 })
  const page = await context.newPage()

  /**
   * 按指定像素边长光栅化透明背景 PNG。
   */
  async function renderPng(size) {
    await page.setViewportSize({ width: size, height: size })
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:transparent"><img id="i" src="${svgDataUrl}" width="${size}" height="${size}" style="display:block"></body></html>`,
    )
    await page.locator('#i').evaluate(img => img.decode())
    return page.screenshot({
      omitBackground: true,
      clip: { x: 0, y: 0, width: size, height: size },
    })
  }

  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const frames = []
  for (const size of sizes) {
    frames.push({ size, png: await renderPng(size) })
  }

  mkdirSync(desktopDir, { recursive: true })
  mkdirSync(dirname(faviconPath), { recursive: true })

  const icoBuffer = packIco(frames)
  const png256 = frames.find(f => f.size === 256).png
  const faviconFrames = frames.filter(f => f.size === 16 || f.size === 32 || f.size === 48)
  const faviconBuffer = packIco(faviconFrames)

  const icoPath = join(desktopDir, 'icon.ico')
  const pngPath = join(desktopDir, 'icon.png')
  writeFileSync(icoPath, icoBuffer)
  writeFileSync(pngPath, png256)
  writeFileSync(faviconPath, faviconBuffer)

  process.stdout.write(
    `Generated ${icoPath} (${icoBuffer.length} bytes), ${pngPath} (${png256.length} bytes), and ${faviconPath} (${faviconBuffer.length} bytes)\n`,
  )
} finally {
  await browser.close()
}
