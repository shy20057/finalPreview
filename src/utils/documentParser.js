/**
 * Unified on-device document parser for Android WebView, Web, and Node.js.
 * Supports:
 * - .pdf (real Mozilla PDF.js FlateDecode + CJK ToUnicode/CID CMap offline extraction + scanned PDF page rendering)
 * - .zip (recursive archive extraction with Windows GBK/GB18030 & UTF-8 Chinese filename support)
 * - .pptx (PowerPoint slide-by-slide + speaker notes XML extraction)
 * - .docx (Word paragraphs & tables XML extraction)
 * - .xlsx (Excel sharedStrings + worksheet rows XML extraction)
 * - .txt / .md / .csv / .tsv / .json / .html / .xml (UTF-8 + GB18030 smart decoding)
 * - .png / .jpg / .jpeg / .webp (multimodal image data URL)
 */

import JSZip from 'jszip'

// Polyfill Promise.withResolvers for older Android System WebView (< Chromium 119)
if (typeof Promise.withResolvers !== 'function') {
  Promise.withResolvers = function withResolvers() {
    let resolve, reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }
}

let pdfjsPromise = null

async function getPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs').then(mod => {
      if (typeof window !== 'undefined' && mod.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.mjs'
      }
      return mod
    })
  }
  return pdfjsPromise
}

export function decodeTextSmart(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  // Strip UTF-8 BOM if present
  const slice = arr.length >= 3 && arr[0] === 0xef && arr[1] === 0xbb && arr[2] === 0xbf
    ? arr.subarray(3)
    : arr
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(slice)
  } catch {
    try {
      return new TextDecoder('gb18030').decode(slice)
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(slice)
    }
  }
}

export function uint8ToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode.apply(null, arr.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(Number(n)) } catch { return '' }
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)) } catch { return '' }
    })
}

/**
 * Ensure a string contains zero unpaired UTF-16 surrogates (which break strict JSON
 * parsers like DeepSeek's serde_json with "unexpected end of hex escape") and zero
 * invalid control characters. Works on all Android WebView versions.
 */
export function sanitizeUnicodeForJson(input) {
  const str = String(input ?? '')
  let out = ''
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    // Skip NUL, control chars (except \t=9, \n=10, \r=13), DEL, and non-characters U+FFFE/U+FFFF
    if (
      (code <= 0x08)
      || code === 0x0b
      || code === 0x0c
      || (code >= 0x0e && code <= 0x1f)
      || code === 0x7f
      || code === 0xfffe
      || code === 0xffff
    ) {
      out += ' '
      continue
    }
    // High surrogate (0xD800 - 0xDBFF)
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          // Valid surrogate pair — keep both code units together
          out += str[i] + str[i + 1]
          i++
          continue
        }
      }
      // Lone high surrogate — drop cleanly
      continue
    }
    // Lone low surrogate (0xDC00 - 0xDFFF) — drop cleanly
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue
    }
    out += str[i]
  }
  return out
}

function cleanExtractedText(text) {
  return sanitizeUnicodeForJson(text)
    .replace(/[ \t]{3,}/g, '  ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export async function extractPdfFromBytes(bytes, filename = 'document.pdf') {
  const pdfjs = await getPdfJs()
  const data = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes)

  const isBrowser = typeof window !== 'undefined'
  const loadingParams = {
    data,
    useSystemFonts: true,
    disableFontFace: !isBrowser,
    isEvalSupported: false,
    verbosity: 0,
  }
  if (isBrowser) {
    loadingParams.cMapUrl = '/pdfjs/cmaps/'
    loadingParams.cMapPacked = true
    loadingParams.standardFontDataUrl = '/pdfjs/standard_fonts/'
  } else {
    // Node.js environment: point to local node_modules CMap & standard fonts via dynamic file URL
    try {
      const pMod = 'node:path'
      const uMod = 'node:url'
      const pathMod = await import(/* @vite-ignore */ pMod)
      const urlMod = await import(/* @vite-ignore */ uMod)
      const cmapDir = pathMod.resolve(process.cwd(), 'node_modules/pdfjs-dist/cmaps')
      const fontDir = pathMod.resolve(process.cwd(), 'node_modules/pdfjs-dist/standard_fonts')
      loadingParams.cMapUrl = urlMod.pathToFileURL(cmapDir).href.replace(/\/?$/, '/')
      loadingParams.cMapPacked = true
      loadingParams.standardFontDataUrl = urlMod.pathToFileURL(fontDir).href.replace(/\/?$/, '/')
    } catch {}
  }

  const loadingTask = pdfjs.getDocument(loadingParams)
  const pdfDoc = await loadingTask.promise
  const numPages = pdfDoc.numPages || 0

  // Evenly sample up to 80 pages for huge textbooks so mobile RAM stays responsive
  const maxPagesToRead = 80
  const pageIndices = []
  if (numPages <= maxPagesToRead) {
    for (let p = 1; p <= numPages; p++) pageIndices.push(p)
  } else {
    for (let i = 0; i < maxPagesToRead; i++) {
      const p = Math.min(numPages, Math.max(1, Math.round(1 + (i * (numPages - 1)) / (maxPagesToRead - 1))))
      if (!pageIndices.includes(p)) pageIndices.push(p)
    }
  }

  const pageBlocks = []
  for (const pageNum of pageIndices) {
    const page = await pdfDoc.getPage(pageNum)
    const content = await page.getTextContent()
    const lines = []
    let currentLine = ''
    let lastY = null

    for (const item of content.items || []) {
      const str = typeof item.str === 'string' ? item.str : ''
      const y = Array.isArray(item.transform) ? Math.round(item.transform[5]) : lastY
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
        if (currentLine.trim()) lines.push(currentLine.trim())
        currentLine = str
      } else {
        currentLine += (currentLine && str && !currentLine.endsWith(' ') && !str.startsWith(' ') && /^[A-Za-z0-9]$/.test(currentLine.slice(-1)) && /^[A-Za-z0-9]$/.test(str[0]))
          ? ` ${str}`
          : str
      }
      if (item.hasEOL) {
        if (currentLine.trim()) lines.push(currentLine.trim())
        currentLine = ''
      }
      lastY = y
    }
    if (currentLine.trim()) lines.push(currentLine.trim())
    const pageText = lines.join('\n').trim()
    if (pageText) {
      pageBlocks.push(`[第${pageNum}页]\n${pageText}`)
    }
  }

  const fullText = cleanExtractedText(pageBlocks.join('\n\n'))

  // If scanned image-only PDF (< 25 chars of text) in browser/WebView, render up to 3 pages as JPEG for Vision LLM
  const renderedImages = []
  if (fullText.length < 25 && numPages > 0 && isBrowser && typeof document !== 'undefined') {
    const renderCount = Math.min(3, numPages)
    for (let p = 1; p <= renderCount; p++) {
      try {
        const page = await pdfDoc.getPage(p)
        const viewport = page.getViewport({ scale: 1.25 })
        const canvas = document.createElement('canvas')
        canvas.width = Math.min(1400, Math.round(viewport.width))
        canvas.height = Math.min(2000, Math.round(viewport.height))
        const ctx = canvas.getContext('2d')
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport }).promise
          const dataUrl = canvas.toDataURL('image/jpeg', 0.78)
          if (dataUrl && dataUrl.startsWith('data:image/')) {
            renderedImages.push(dataUrl)
          }
        }
      } catch {}
    }
  }

  try {
    await pdfDoc.destroy()
  } catch {}

  if (fullText.length >= 10) {
    return {
      name: filename,
      kind: 'text',
      text: fullText,
      pages: numPages,
      charCount: fullText.length,
      dataUrl: '',
      extraImages: [],
    }
  }

  if (renderedImages.length > 0) {
    return {
      name: filename,
      kind: 'image',
      text: `（${filename} 共 ${numPages} 页，检测为扫描图片版 PDF，已自动将前 ${renderedImages.length} 页转为图片供视觉模型识别）`,
      pages: numPages,
      charCount: 0,
      dataUrl: renderedImages[0],
      extraImages: renderedImages.slice(1),
    }
  }

  return {
    name: filename,
    kind: 'text',
    text: '',
    pages: numPages,
    charCount: 0,
    error: `未能从「${filename}」中提取到可选中文字（共 ${numPages} 页，可能为纯扫描图片或加密 PDF）`,
  }
}

export async function extractDocxFromBytes(bytes, filename = 'document.docx') {
  const zip = await JSZip.loadAsync(bytes)
  const docEntry = zip.file('word/document.xml')
  if (!docEntry) throw new Error(`「${filename}」缺少 word/document.xml`)
  const xml = await docEntry.async('string')

  const lines = []
  // Split by paragraph tags <w:p ...>...</w:p>
  const paraRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g
  let pm
  while ((pm = paraRe.exec(xml)) !== null) {
    const inner = pm[1]
    const parts = []
    const textRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>/g
    let tm
    while ((tm = textRe.exec(inner)) !== null) {
      if (tm[1] !== undefined) parts.push(decodeXmlEntities(tm[1]))
      else parts.push('\t')
    }
    const line = parts.join('').trim()
    if (line) lines.push(line)
  }

  const text = cleanExtractedText(lines.join('\n'))
  return { name: filename, kind: 'text', text, charCount: text.length, dataUrl: '' }
}

export async function extractPptxFromBytes(bytes, filename = 'slides.pptx') {
  const zip = await JSZip.loadAsync(bytes)
  const slideEntries = []
  zip.forEach((relPath, entry) => {
    const m = relPath.match(/^ppt\/slides\/slide(\d+)\.xml$/i)
    if (m && !entry.dir) {
      slideEntries.push({ num: Number(m[1]), entry })
    }
  })
  slideEntries.sort((a, b) => a.num - b.num)

  const slideBlocks = []
  for (const s of slideEntries) {
    const xml = await s.entry.async('string')
    const paraRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g
    const lines = []
    let pm
    while ((pm = paraRe.exec(xml)) !== null) {
      const parts = []
      const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g
      let tm
      while ((tm = tRe.exec(pm[1])) !== null) {
        parts.push(decodeXmlEntities(tm[1]))
      }
      const line = parts.join('').trim()
      if (line) lines.push(line)
    }

    // Optional speaker notes
    const notesEntry = zip.file(`ppt/notesSlides/notesSlide${s.num}.xml`)
    if (notesEntry) {
      try {
        const nXml = await notesEntry.async('string')
        const nParts = []
        const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g
        let tm
        while ((tm = tRe.exec(nXml)) !== null) {
          const val = decodeXmlEntities(tm[1]).trim()
          if (val && !/^\d+$/.test(val)) nParts.push(val)
        }
        if (nParts.length) {
          lines.push(`（备注：${nParts.join(' ')}）`)
        }
      } catch {}
    }

    if (lines.length) {
      slideBlocks.push(`[幻灯片 ${s.num}]\n${lines.join('\n')}`)
    }
  }

  const text = cleanExtractedText(slideBlocks.join('\n\n'))
  return {
    name: filename,
    kind: 'text',
    text,
    pages: slideEntries.length,
    charCount: text.length,
    dataUrl: '',
  }
}

export async function extractXlsxFromBytes(bytes, filename = 'sheet.xlsx') {
  const zip = await JSZip.loadAsync(bytes)
  const sharedStrings = []
  const sstEntry = zip.file('xl/sharedStrings.xml')
  if (sstEntry) {
    const sstXml = await sstEntry.async('string')
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
    let sm
    while ((sm = siRe.exec(sstXml)) !== null) {
      const parts = []
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
      let tm
      while ((tm = tRe.exec(sm[1])) !== null) {
        parts.push(decodeXmlEntities(tm[1]))
      }
      sharedStrings.push(parts.join(''))
    }
  }

  const sheetEntries = []
  zip.forEach((relPath, entry) => {
    const m = relPath.match(/^xl\/worksheets\/sheet(\d+)\.xml$/i)
    if (m && !entry.dir) sheetEntries.push({ num: Number(m[1]), entry })
  })
  sheetEntries.sort((a, b) => a.num - b.num)

  const rowsOut = []
  for (const sh of sheetEntries) {
    const xml = await sh.entry.async('string')
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g
    let rm
    while ((rm = rowRe.exec(xml)) !== null) {
      const cells = []
      const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g
      let cm
      while ((cm = cRe.exec(rm[1])) !== null) {
        const attrs = cm[1]
        const inner = cm[2]
        const tMatch = attrs.match(/\bt="([^"]+)"/)
        const cellType = tMatch ? tMatch[1] : ''
        let val = ''
        if (cellType === 'inlineStr') {
          const parts = []
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
          let tm
          while ((tm = tRe.exec(inner)) !== null) parts.push(decodeXmlEntities(tm[1]))
          val = parts.join('')
        } else {
          const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/)
          val = vMatch ? decodeXmlEntities(vMatch[1]).trim() : ''
          if (cellType === 's' && val !== '') {
            const idx = Number(val)
            if (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length) {
              val = sharedStrings[idx]
            }
          }
        }
        if (val.trim()) cells.push(val.trim())
      }
      if (cells.length) rowsOut.push(cells.join('\t'))
    }
  }

  const text = cleanExtractedText(rowsOut.join('\n'))
  return { name: filename, kind: 'text', text, charCount: text.length, dataUrl: '' }
}

function isIgnorableZipEntry(name) {
  const n = String(name || '')
  if (!n || n.endsWith('/')) return true
  if (n.startsWith('__MACOSX/') || n.includes('/__MACOSX/')) return true
  const base = n.split('/').pop() || ''
  if (base.startsWith('._') || base === '.DS_Store' || base === 'Thumbs.db') return true
  return false
}

function isSupportedExt(filename) {
  return /\.(pdf|pptx|docx|xlsx|zip|txt|md|csv|tsv|json|html?|xml|log|png|jpe?g|webp|bmp)$/i.test(String(filename || ''))
}

export async function extractAnyBytes(bytes, filename, size = 0, depth = 0) {
  const name = String(filename || '未命名文件')
  const lower = name.toLowerCase()
  const byteSize = size || bytes.byteLength || 0

  // 1. ZIP archive -> recursively extract all supported documents inside
  if (lower.endsWith('.zip')) {
    if (depth >= 2) {
      return [{ name, size: byteSize, kind: 'text', text: '', charCount: 0, error: '嵌套压缩包层级过深，已跳过' }]
    }
    const zip = await JSZip.loadAsync(bytes, {
      decodeFileName(rawNameBytes) {
        return decodeTextSmart(rawNameBytes)
      },
    })
    const entries = []
    zip.forEach((relPath, entry) => {
      if (!entry.dir && !isIgnorableZipEntry(relPath) && isSupportedExt(relPath)) {
        entries.push({ relPath, entry })
      }
    })
    entries.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-CN', { numeric: true }))

    if (!entries.length) {
      return [{
        name,
        size: byteSize,
        kind: 'text',
        text: '',
        charCount: 0,
        error: `压缩包「${name}」中未找到可解析的 PDF / PPTX / DOCX / XLSX / 文本或图片文件`,
      }]
    }

    const results = []
    const maxEntries = 30
    for (const item of entries.slice(0, maxEntries)) {
      const displayName = `${name} / ${item.relPath}`
      try {
        const entryBytes = await item.entry.async('uint8array')
        const subItems = await extractAnyBytes(entryBytes, displayName, entryBytes.byteLength, depth + 1)
        results.push(...subItems)
      } catch (err) {
        results.push({
          name: displayName,
          size: 0,
          kind: 'text',
          text: '',
          charCount: 0,
          error: `解析失败：${err?.message || '文件损坏或已加密'}`,
        })
      }
    }
    return results
  }

  // 2. PDF (real PDF.js FlateDecode + CJK CMap)
  if (lower.endsWith('.pdf')) {
    try {
      const res = await extractPdfFromBytes(bytes, name)
      return [{ ...res, size: byteSize }]
    } catch (err) {
      return [{
        name,
        size: byteSize,
        kind: 'text',
        text: '',
        charCount: 0,
        error: `PDF「${name}」解析失败：${err?.message || '文件可能已加密或损坏'}`,
      }]
    }
  }

  // 3. PPTX / DOCX / XLSX
  if (lower.endsWith('.pptx')) {
    const res = await extractPptxFromBytes(bytes, name)
    return [{ ...res, size: byteSize }]
  }
  if (lower.endsWith('.docx')) {
    const res = await extractDocxFromBytes(bytes, name)
    return [{ ...res, size: byteSize }]
  }
  if (lower.endsWith('.xlsx')) {
    const res = await extractXlsxFromBytes(bytes, name)
    return [{ ...res, size: byteSize }]
  }

  // 4. Images
  if (/\.(png|jpe?g|webp|bmp|gif)$/.test(lower)) {
    const mime = lower.endsWith('.png') ? 'image/png' : (lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg')
    return [{
      name,
      size: byteSize,
      kind: 'image',
      text: '',
      charCount: 0,
      dataUrl: `data:${mime};base64,${uint8ToBase64(bytes)}`,
      extraImages: [],
    }]
  }

  // 5. Plain text formats (UTF-8 / GB18030)
  const text = cleanExtractedText(decodeTextSmart(bytes))
  return [{
    name,
    size: byteSize,
    kind: 'text',
    text,
    charCount: text.length,
    dataUrl: '',
    extraImages: [],
  }]
}

/**
 * Extract one File object (or mock test object) into one or more normalized items.
 * A .zip file expands into multiple extracted document items automatically.
 */
export async function extractFileToItems(file) {
  if (!file) return []
  // Support plain mock/pre-parsed objects (used in tests)
  if (typeof file.arrayBuffer !== 'function' && typeof file.text !== 'function') {
    const text = String(file.text || '')
    return [{
      name: String(file.name || '附件'),
      size: Number(file.size || 0),
      kind: file.kind || (file.dataUrl ? 'image' : 'text'),
      text,
      charCount: text.length,
      dataUrl: file.dataUrl || '',
      extraImages: [],
    }]
  }
  const buf = await file.arrayBuffer()
  return extractAnyBytes(new Uint8Array(buf), file.name || '未命名文件', file.size || buf.byteLength, 0)
}

/**
 * Fairly allocate a character budget across multiple extracted files (e.g., 10 lecture PDFs)
 * so every lecture contributes headings, middle core concepts, and ending summaries instead
 * of letting file #1 consume the entire prompt window.
 */
export function buildFairAttachmentContext(items, maxTotalChars = 36000) {
  const valid = (items || []).filter(it => it.text && it.text.trim())
  if (!valid.length) return ''

  // First pass: calculate total raw length
  const totalRaw = valid.reduce((sum, it) => sum + it.text.length, 0)
  const formatted = []

  if (totalRaw <= maxTotalChars) {
    for (const it of valid) {
      const pageTag = it.pages ? `（共 ${it.pages} 页）` : ''
      formatted.push(`【文件：${it.name}${pageTag}】\n${it.text}`)
    }
    return formatted.join('\n\n---\n\n')
  }

  // Fair redistribution: short files take full length; long files share remaining budget evenly
  let remainingBudget = maxTotalChars
  const budgets = new Map()
  const longItems = []

  const avg = Math.floor(maxTotalChars / valid.length)
  for (const it of valid) {
    if (it.text.length <= avg) {
      budgets.set(it, it.text.length)
      remainingBudget -= it.text.length
    } else {
      longItems.push(it)
    }
  }
  const perLong = longItems.length ? Math.max(800, Math.floor(remainingBudget / longItems.length)) : avg
  for (const it of longItems) {
    budgets.set(it, perLong)
  }

  for (const it of valid) {
    const limit = budgets.get(it) || perLong
    let snippet = it.text
    if (snippet.length > limit) {
      const headLen = Math.floor(limit * 0.6)
      const midLen = Math.floor(limit * 0.2)
      const tailLen = Math.max(100, limit - headLen - midLen)
      const midStart = Math.max(headLen, Math.floor((snippet.length - midLen) / 2))
      snippet = sanitizeUnicodeForJson([
        snippet.slice(0, headLen),
        `\n...（已智能节选中间核心内容，全文共 ${it.text.length} 字）...\n`,
        snippet.slice(midStart, midStart + midLen),
        '\n...（以下为后半部分总结/要点）...\n',
        snippet.slice(snippet.length - tailLen),
      ].join(''))
    }
    const pageTag = it.pages ? `（共 ${it.pages} 页，全文 ${it.text.length} 字）` : ''
    formatted.push(`【文件：${sanitizeUnicodeForJson(it.name)}${pageTag}】\n${sanitizeUnicodeForJson(snippet)}`)
  }

  return sanitizeUnicodeForJson(formatted.join('\n\n---\n\n'))
}
