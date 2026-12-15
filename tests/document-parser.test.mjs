import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import JSZip from 'jszip'
import { extractAnyBytes, buildFairAttachmentContext, sanitizeUnicodeForJson } from '../src/utils/documentParser.js'

/**
 * Build a genuine FlateDecode-compressed PDF binary (the exact stream encoding
 * that university PPT/WPS-exported PDFs use and naive regex extractors fail on).
 */
function buildFlateCompressedPdf(lines) {
  const ops = ['BT', '/F1 14 Tf', '50 750 Td', '18 TL']
  for (const line of lines) {
    const escaped = line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
    ops.push(`(${escaped}) Tj T*`)
  }
  ops.push('ET')
  const rawStream = Buffer.from(ops.join('\n'), 'latin1')
  const compressed = zlib.deflateSync(rawStream)

  const objects = []
  objects.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'))
  objects.push(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'))
  objects.push(Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n'))
  objects.push(Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'))
  objects.push(Buffer.concat([
    Buffer.from(`5 0 obj\n<< /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`),
    compressed,
    Buffer.from('\nendstream\nendobj\n'),
  ]))

  const chunks = [Buffer.from('%PDF-1.4\n')]
  const offsets = [0]
  let pos = chunks[0].length
  for (const obj of objects) {
    offsets.push(pos)
    chunks.push(obj)
    pos += obj.length
  }
  const xrefStart = pos
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  chunks.push(Buffer.from(xref))
  return new Uint8Array(Buffer.concat(chunks))
}

async function buildSamplePptx() {
  const z = new JSZip()
  z.file('ppt/slides/slide1.xml', '<p:sld><a:p><a:r><a:t>Lecture 7 Radiometric Correction</a:t></a:r></a:p><a:p><a:r><a:t>大气校正与辐射定标</a:t></a:r></a:p></p:sld>')
  z.file('ppt/slides/slide2.xml', '<p:sld><a:p><a:r><a:t>Chapter 8 Change Detection</a:t></a:r></a:p><a:p><a:r><a:t>遥感变化检测重点</a:t></a:r></a:p></p:sld>')
  z.file('ppt/notesSlides/notesSlide1.xml', '<p:notes><a:t>必考公式：DN转辐亮度</a:t></p:notes>')
  return z.generateAsync({ type: 'uint8array' })
}

async function buildSampleDocx() {
  const z = new JSZip()
  z.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>遥感原理与方法期末考纲</w:t></w:r></w:p><w:p><w:r><w:t>重点：几何纠正、监督分类、非监督分类</w:t></w:r></w:p></w:body></w:document>')
  return z.generateAsync({ type: 'uint8array' })
}

async function buildSampleXlsx() {
  const z = new JSZip()
  z.file('xl/sharedStrings.xml', '<sst><si><t>科目</t></si><si><t>遥感原理</t></si><si><t>2026-12-28</t></si></sst>')
  z.file('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row><c t="s"><v>0</v></c></row><row><c t="s"><v>1</v></c><c t="s"><v>2</v></c></row></sheetData></worksheet>')
  return z.generateAsync({ type: 'uint8array' })
}

test('extracts genuine FlateDecode compressed PDF cleanly without binary garbage', async () => {
  const pdfBytes = buildFlateCompressedPdf([
    'Remote Sensing Lecture 7: Radiometric Correction',
    'Key Topic: Atmospheric Scattering and Sensor Calibration',
    'Exam Focus: Rayleigh vs Mie Scattering',
  ])
  const items = await extractAnyBytes(pdfBytes, 'Lecture7_Radiometric.pdf')
  assert.equal(items.length, 1)
  assert.equal(items[0].error, undefined)
  assert.equal(items[0].pages, 1)
  assert.match(items[0].text, /Radiometric Correction/)
  assert.match(items[0].text, /Rayleigh vs Mie Scattering/)
})

test('recursively unpacks .zip containing compressed PDF + PPTX + DOCX + XLSX and ignores __MACOSX', async () => {
  const pdfBytes = buildFlateCompressedPdf(['Change Detection Methods', 'Image Differencing and PCA'])
  const pptxBytes = await buildSamplePptx()
  const docxBytes = await buildSampleDocx()
  const xlsxBytes = await buildSampleXlsx()

  const outerZip = new JSZip()
  outerZip.file('遥感课件/Lecture7_辐射纠正.pptx', pptxBytes)
  outerZip.file('遥感课件/变化检测.pdf', pdfBytes)
  outerZip.file('遥感课件/期末考纲.docx', docxBytes)
  outerZip.file('遥感课件/考试安排.xlsx', xlsxBytes)
  outerZip.file('__MACOSX/._变化检测.pdf', new Uint8Array([0, 1, 2, 3]))
  const zipBytes = await outerZip.generateAsync({ type: 'uint8array' })

  const items = await extractAnyBytes(zipBytes, '遥感原理课件合集.zip')
  assert.equal(items.length, 4)

  const combined = buildFairAttachmentContext(items, 36000)
  assert.match(combined, /Image Differencing and PCA/)
  assert.match(combined, /大气校正与辐射定标/)
  assert.match(combined, /必考公式：DN转辐亮度/)
  assert.match(combined, /监督分类/)
  assert.match(combined, /2026-12-28/)
})

test('fair multi-file budget ensures all 10 long files appear in prompt context', () => {
  const mockItems = Array.from({ length: 10 }, (_, i) => ({
    name: `Lecture${i + 1}.pdf`,
    pages: 30,
    text: `HEADING_LECTURE_${i + 1} ` + 'A'.repeat(10000) + ` ENDING_SUMMARY_${i + 1}`,
  }))
  const ctx = buildFairAttachmentContext(mockItems, 36000)
  assert.ok(ctx.length <= 42000)
  for (let i = 1; i <= 10; i++) {
    assert.match(ctx, new RegExp(`HEADING_LECTURE_${i}`))
    assert.match(ctx, new RegExp(`ENDING_SUMMARY_${i}`))
  }
})

test('strips lone UTF-16 surrogates and prevents surrogate splitting during truncation', () => {
  // Math italic 'f' is U+1D453 = \uD835\uDC53 (surrogate pair)
  const validPair = '\uD835\uDC53'
  const dirty = `遥感公式 ${validPair} 孤立高代理\uD835 孤立低代理\uDC53 结束`
  const cleaned = sanitizeUnicodeForJson(dirty)
  assert.ok(cleaned.includes(validPair))
  const json = JSON.stringify({ content: cleaned })
  // Strict check: JSON must contain ZERO escaped lone surrogates (\ud800-\udfff)
  assert.equal(/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(json), false)

  // Deliberately put surrogate pairs across every possible slice boundary
  const repeatingPairs = validPair.repeat(5000)
  const truncated = buildFairAttachmentContext([{ name: 'math.pdf', pages: 10, text: repeatingPairs }], 2001)
  const truncatedJson = JSON.stringify({ content: truncated })
  assert.equal(/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(truncatedJson), false)
})
