import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const pdfjsPkgDir = path.join(rootDir, 'node_modules', 'pdfjs-dist')
const targetDir = path.join(rootDir, 'public', 'pdfjs')

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function copyDir(src, dst) {
  ensureDir(dst)
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name)
    const dstPath = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      copyDir(srcPath, dstPath)
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath)
    }
  }
}

if (!fs.existsSync(pdfjsPkgDir)) {
  console.warn('[sync-pdfjs] pdfjs-dist is not installed yet; skipping offline asset sync.')
  process.exit(0)
}

const workerSrc = path.join(pdfjsPkgDir, 'legacy', 'build', 'pdf.worker.min.mjs')
const workerDst = path.join(targetDir, 'pdf.worker.min.mjs')
const cmapsSrc = path.join(pdfjsPkgDir, 'cmaps')
const cmapsDst = path.join(targetDir, 'cmaps')
const fontsSrc = path.join(pdfjsPkgDir, 'standard_fonts')
const fontsDst = path.join(targetDir, 'standard_fonts')

ensureDir(targetDir)

if (fs.existsSync(workerSrc)) {
  fs.copyFileSync(workerSrc, workerDst)
}
if (fs.existsSync(cmapsSrc)) {
  copyDir(cmapsSrc, cmapsDst)
}
if (fs.existsSync(fontsSrc)) {
  copyDir(fontsSrc, fontsDst)
}

console.log('[sync-pdfjs] Synced offline PDF.js worker, CJK cmaps, and standard_fonts to public/pdfjs/')
