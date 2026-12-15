/**
 * On-device Smart Ingestion for class timetables, final exam schedules, and exam study materials.
 * Works 100% offline with deterministic Chinese-university parsers AND upgrades automatically
 * with direct phone-to-LLM text/vision extraction when an AI API Key is configured!
 */

import {
  loadDb,
  saveDb,
  nextId,
  nowIso,
  formatLocalDate,
  addDays,
  getDefaultAiConfigLocal,
} from './localStore.js'
import { generateStudyPlanLocal, syncNativeAlarmsLocal } from './localPlanner.js'
import { extractFileToItems, buildFairAttachmentContext, sanitizeUnicodeForJson } from './documentParser.js'

const PERIOD_MAP = {
  1: ['08:00', '08:45'],
  2: ['08:55', '09:40'],
  3: ['10:00', '10:45'],
  4: ['10:55', '11:40'],
  5: ['14:00', '14:45'],
  6: ['14:55', '15:40'],
  7: ['16:00', '16:45'],
  8: ['16:55', '17:40'],
  9: ['19:00', '19:45'],
  10: ['19:55', '20:40'],
  11: ['20:50', '21:35'],
  12: ['21:45', '22:30'],
}

const WEEKDAY_MAP = {
  '一': 1, '1': 1, 'mon': 1, 'monday': 1,
  '二': 2, '2': 2, 'tue': 2, 'tuesday': 2,
  '三': 3, '3': 3, 'wed': 3, 'wednesday': 3,
  '四': 4, '4': 4, 'thu': 4, 'thursday': 4,
  '五': 5, '5': 5, 'fri': 5, 'friday': 5,
  '六': 6, '6': 6, 'sat': 6, 'saturday': 6,
  '日': 7, '天': 7, '7': 7, 'sun': 7, 'sunday': 7,
}

/**
 * Extract one or more files for AI Assistant chat (supports .zip recursive extraction,
 * real FlateDecode/CJK .pdf, .pptx, .docx, .xlsx, plain text, and images).
 */
export async function extractAttachmentForChat(file) {
  const items = await extractFileToItems(file)
  return items[0] || { name: file?.name || '附件', size: 0, kind: 'text', text: '', charCount: 0, dataUrl: '' }
}

export async function extractAttachmentsForChat(files) {
  const allItems = []
  for (const f of files || []) {
    const items = await extractFileToItems(f)
    allItems.push(...items)
  }
  return allItems
}

async function callDirectLlm(aiConfig, messages) {
  const baseUrl = String(aiConfig.baseUrl || '').trim().replace(/\/+$/, '')
  const apiKey = String(aiConfig.apiKey || '').trim()
  const model = String(aiConfig.model || '').trim()
  if (!baseUrl || !apiKey || !model) {
    throw new Error('请先在「设置 -> AI 配置」填写完整的 API Base URL、API Key 和模型名')
  }
  const safeMessages = (messages || []).map(m => ({
    ...m,
    content: typeof m.content === 'string'
      ? sanitizeUnicodeForJson(m.content)
      : Array.isArray(m.content)
        ? m.content.map(part => part?.type === 'text' ? { ...part, text: sanitizeUnicodeForJson(part.text) } : part)
        : m.content,
  }))
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: safeMessages,
      temperature: 0.2,
    }),
  })
  if (!res.ok) {
    const txt = await res.text().catch(() => '')
    throw new Error(`AI API 请求失败 (${res.status}): ${txt.slice(0, 180)}`)
  }
  const data = await res.json()
  return data?.choices?.[0]?.message?.content || ''
}

function extractJsonObject(text) {
  const s = String(text || '')
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1] : s
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return null
  }
}

export function detectKind(text, hint = 'auto', filename = '') {
  if (hint && hint !== 'auto') return hint
  const s = `${filename}\n${text}`
  const examHits = (s.match(/考试|期末|考场|监考|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/g) || []).length
  const timetableHits = (s.match(/(?:周一|周二|周三|周四|周五|周六|周日|星期[一二三四五六日天]|第?\d+[-~～]\d+节)/g) || []).length
  if (timetableHits >= 2 && timetableHits >= examHits) return 'timetable'
  if (examHits >= 2) return 'exam_schedule'
  return 'exam_material'
}

export function parseTimetableDeterministic(text) {
  const blocks = []
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)

  for (const line of lines) {
    const wdMatch = line.match(/(?:星期|周)([一二三四五六日天1-7])|(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i)
    if (!wdMatch) continue
    const key = (wdMatch[1] || wdMatch[2] || '').toLowerCase()
    const weekday = WEEKDAY_MAP[key]
    if (!weekday) continue

    let startTime = '08:00'
    let endTime = '09:40'
    const timeMatch = line.match(/(\d{1,2}[:：]\d{2})\s*[-~～到至]\s*(\d{1,2}[:：]\d{2})/)
    const periodMatch = line.match(/第?\s*(\d{1,2})\s*[-~～]\s*(\d{1,2})\s*节/)
    if (timeMatch) {
      startTime = timeMatch[1].replace('：', ':').padStart(5, '0')
      endTime = timeMatch[2].replace('：', ':').padStart(5, '0')
    } else if (periodMatch) {
      const p1 = Number(periodMatch[1])
      const p2 = Number(periodMatch[2])
      if (PERIOD_MAP[p1]) startTime = PERIOD_MAP[p1][0]
      if (PERIOD_MAP[p2]) endTime = PERIOD_MAP[p2][1]
    }

    const cleaned = line
      .replace(/(?:星期|周)[一二三四五六日天1-7]/g, ' ')
      .replace(/第?\s*\d{1,2}\s*[-~～]\s*\d{1,2}\s*节/g, ' ')
      .replace(/\d{1,2}[:：]\d{2}\s*[-~～到至]\s*\d{1,2}[:：]\d{2}/g, ' ')
      .replace(/[|,，;；\t]+/g, ' ')
      .trim()

    const parts = cleaned.split(/\s+/).filter(Boolean)
    const courseName = parts[0] || '课程'
    const location = parts.slice(1).join(' ')
    blocks.push({ weekday, startTime, endTime, courseName, location })
  }
  return blocks
}

export function parseExamScheduleDeterministic(text) {
  const courses = []
  const now = new Date()
  const defaultYear = now.getFullYear()
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)

  for (const line of lines) {
    const isoMatch = line.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/)
    const mdMatch = !isoMatch ? line.match(/(\d{1,2})月(\d{1,2})日?/) : null
    if (!isoMatch && !mdMatch) continue

    let y = defaultYear
    let m = 1
    let d = 1
    if (isoMatch) {
      y = Number(isoMatch[1])
      m = Number(isoMatch[2])
      d = Number(isoMatch[3])
    } else {
      m = Number(mdMatch[1])
      d = Number(mdMatch[2])
      if (m < now.getMonth() + 1 - 6) y += 1
    }
    const examDate = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    const tMatch = line.match(/(\d{1,2}[:：]\d{2})/)
    const examTime = tMatch ? tMatch[1].replace('：', ':').padStart(5, '0') : '09:00'

    const cleaned = line
      .replace(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g, ' ')
      .replace(/\d{1,2}月\d{1,2}日?/g, ' ')
      .replace(/\d{1,2}[:：]\d{2}(?:\s*[-~～]\s*\d{1,2}[:：]\d{2})?/g, ' ')
      .replace(/考试时间|期末考试|考场|地点|科目|[:：|,，;；\t]+/g, ' ')
      .trim()
    const name = (cleaned.split(/\s+/).find(s => s.length >= 2) || '未命名科目').slice(0, 30)
    if (!courses.some(c => c.name === name && c.examDate === examDate)) {
      courses.push({ name, examDate, examTime, credit: 3, mastery: 3, topics: [] })
    }
  }
  return courses
}

export function parseStudyMaterialDeterministic(text, fallbackCourse = '') {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const topics = []
  const keyPoints = []

  for (const line of lines) {
    if (/^(?:#{1,4}\s+|第[一二三四五六七八九十\d]+[章讲节单元]|Unit\s*\d+|Chapter\s*\d+|\d+[\.、]\s*)/i.test(line)) {
      const clean = line.replace(/^#{1,4}\s+/, '').trim()
      if (clean.length >= 2 && clean.length <= 60 && !topics.includes(clean)) {
        topics.push(clean)
      }
    } else if (/^[-*•·]\s+/.test(line) || line.includes('重点') || line.includes('必考') || line.includes('公式')) {
      keyPoints.push(line.replace(/^[-*•·]\s+/, '').trim())
    }
  }

  if (!topics.length && lines.length) {
    for (const l of lines.slice(0, 6)) {
      if (l.length >= 2) topics.push(l.slice(0, 40))
    }
  }

  const courseName = fallbackCourse || (lines[0] || '综合复习资料').replace(/^#+\s*/, '').slice(0, 24)
  const mdLines = [
    `# ${courseName} · 期末复习重点提炼`,
    '',
    '## 核心章节 / 考点',
    ...(topics.length ? topics.map((t, i) => `${i + 1}. ${t}`) : ['1. 核心概念与高频考点梳理']),
    '',
    '## 重点摘录',
    ...(keyPoints.length ? keyPoints.slice(0, 25).map(p => `- ${p}`) : lines.slice(0, 20).map(p => `- ${p}`)),
  ]
  return {
    courseName,
    topics: topics.slice(0, 12),
    noteMarkdown: mdLines.join('\n'),
  }
}

async function extractFileContent(file, aiConfig) {
  const filename = file?.name || '上传文件'
  const items = await extractFileToItems(file)
  const textItems = items.filter(it => it.kind !== 'image' && it.text && it.text.trim())
  const imageItems = items.filter(it => it.kind === 'image' && it.dataUrl)
  const errors = items.filter(it => it.error).map(it => it.error)

  const pieces = []
  if (textItems.length) {
    pieces.push(buildFairAttachmentContext(textItems, 28000))
  }

  if (imageItems.length) {
    if (!aiConfig || !aiConfig.apiKey) {
      if (!pieces.length) {
        throw new Error('识别图片或扫描版 PDF 需要先在「设置 -> AI 配置」填写支持视觉的大模型 API Key（或上传文字版 PDF / PPTX / DOCX / XLSX / ZIP）')
      }
    } else {
      const imgUrls = []
      for (const im of imageItems) {
        if (im.dataUrl) imgUrls.push(im.dataUrl)
        if (Array.isArray(im.extraImages)) imgUrls.push(...im.extraImages)
      }
      const ocrText = await callDirectLlm(aiConfig, [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '请精准识别并提取这些图片中的所有文字内容（如果是课程表请按「周几 节次/时间 课程名 地点」逐行输出；如果是期末考试表请按「科目 YYYY-MM-DD HH:MM 考场」逐行输出；如果是复习资料/课件请完整保留章节标题与重点）。',
            },
            ...imgUrls.slice(0, 4).map(url => ({ type: 'image_url', image_url: { url } })),
          ],
        },
      ])
      if (ocrText && ocrText.trim()) pieces.push(ocrText.trim())
    }
  }

  const combined = pieces.join('\n\n').trim()
  if (!combined) {
    throw new Error(errors[0] || `未能从「${filename}」提取到有效文字内容`)
  }
  return { text: combined, filename }
}

async function tryLlmStructuredOrganize(rawText, kindHint, courseNameHint, aiConfig) {
  if (!aiConfig || !aiConfig.apiKey || !aiConfig.baseUrl || !aiConfig.model) return null
  const prompt = `你是大学期末复习整理助手。请分析以下用户发来的资料，输出严格合法的 JSON（不要输出其他多余文字）：
{
  "detectedKind": "timetable" | "exam_schedule" | "exam_material",
  "timetableBlocks": [{"weekday": 1, "startTime": "08:00", "endTime": "09:40", "courseName": "", "location": ""}],
  "examCourses": [{"name": "", "examDate": "YYYY-MM-DD", "examTime": "09:00", "credit": 3, "mastery": 3, "topics": ["章节1"]}],
  "materialCourseName": "",
  "topics": ["考点1", "考点2"],
  "noteMarkdown": "# 复习重点..."
}
要求：
1. 若 kindHint="${kindHint}" 不是 auto，优先按该类型解析；
2. 当前今天日期是 ${formatLocalDate()}，若考表没写年份请合理补全年份；
3. weekday 为 1(周一) 到 7(周日)；
4. 若是考试资料，请提炼 3-10 个可复习章节/考点到 topics，并写一份结构清晰的 Markdown 复习讲义到 noteMarkdown。

用户指定科目名：${courseNameHint || '未指定'}
资料内容：
${rawText.slice(0, 6000)}`

  try {
    const reply = await callDirectLlm(aiConfig, [{ role: 'user', content: prompt }])
    return extractJsonObject(reply)
  } catch {
    return null
  }
}

export async function ingestStudyPayloadLocal({
  file = null,
  text = '',
  kind = 'auto',
  courseName = '',
  courseId = null,
  autoPlan = true,
  saveNote = true,
} = {}) {
  const db = loadDb()
  const aiConfig = getDefaultAiConfigLocal(db)

  let combinedText = String(text || '').trim()
  let sourceName = '文本粘贴'

  if (file) {
    const extracted = await extractFileContent(file, aiConfig)
    sourceName = extracted.filename || '上传文件'
    combinedText = [combinedText, extracted.text].filter(Boolean).join('\n\n').trim()
  }

  if (!combinedText) {
    throw new Error('请上传文件或粘贴课程表 / 期末考试表 / 考试资料内容')
  }

  // Try LLM structured extraction when configured, always fall back/supplement with deterministic parsers
  const llmData = await tryLlmStructuredOrganize(combinedText, kind, courseName, aiConfig)
  const detectedKind = llmData?.detectedKind || detectKind(combinedText, kind, sourceName)

  let addedTimetableCount = 0
  let upsertedCoursesCount = 0
  let extractedTopicsCount = 0
  let savedNoteId = null
  let summaryParts = []

  // 1. Timetable blocks
  const timetableBlocks = (Array.isArray(llmData?.timetableBlocks) && llmData.timetableBlocks.length)
    ? llmData.timetableBlocks
    : (detectedKind === 'timetable' ? parseTimetableDeterministic(combinedText) : [])

  if (timetableBlocks.length) {
    for (const b of timetableBlocks) {
      const wd = Math.max(1, Math.min(7, Number(b.weekday || 1)))
      const st = String(b.startTime || '08:00').slice(0, 5)
      const et = String(b.endTime || '09:40').slice(0, 5)
      const cname = String(b.courseName || '课程').trim()
      const dup = db.classScheduleBlocks.some(x => x.weekday === wd && x.startTime === st && x.courseName === cname)
      if (!dup) {
        db.classScheduleBlocks.push({
          id: nextId(db),
          weekday: wd,
          startTime: st,
          endTime: et,
          courseName: cname,
          location: String(b.location || '').trim(),
          createdAt: nowIso(),
        })
        addedTimetableCount += 1
      }
    }
    summaryParts.push(`已整理课程表 ${addedTimetableCount} 节`)
  }

  // 2. Exam schedule courses
  const parsedExams = (Array.isArray(llmData?.examCourses) && llmData.examCourses.length)
    ? llmData.examCourses
    : (detectedKind === 'exam_schedule' ? parseExamScheduleDeterministic(combinedText) : [])

  if (parsedExams.length) {
    for (const c of parsedExams) {
      const name = String(c.name || '').trim()
      const examDate = String(c.examDate || '').trim()
      if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(examDate)) continue
      const linkedBank = (db.banks || []).find(b => b.name && (b.name.includes(name) || name.includes(b.name)))
      const existing = db.examCourses.find(x => x.name === name)
      const incomingTopics = Array.isArray(c.topics) ? c.topics.map(t => String(t).trim()).filter(Boolean) : []
      if (existing) {
        existing.examDate = examDate
        existing.examTime = String(c.examTime || existing.examTime || '09:00')
        if (!existing.bankId && linkedBank) existing.bankId = linkedBank.id
        if (incomingTopics.length) {
          existing.topics = Array.from(new Set([...(existing.topics || []), ...incomingTopics]))
        }
      } else {
        db.examCourses.push({
          id: nextId(db),
          name,
          examDate,
          examTime: String(c.examTime || '09:00'),
          credit: Number(c.credit || 3),
          mastery: Math.max(1, Math.min(5, Number(c.mastery || 3))),
          bankId: linkedBank ? linkedBank.id : null,
          topics: incomingTopics,
          createdAt: nowIso(),
        })
      }
      upsertedCoursesCount += 1
    }
    summaryParts.push(`已录入/更新考试科目 ${upsertedCoursesCount} 门`)
  }

  // 3. Exam study material topics + Markdown note
  if (detectedKind === 'exam_material' || (!timetableBlocks.length && !parsedExams.length)) {
    const det = parseStudyMaterialDeterministic(combinedText, courseName)
    const targetCourseName = String(courseName || llmData?.materialCourseName || det.courseName).trim()
    const topics = (Array.isArray(llmData?.topics) && llmData.topics.length)
      ? llmData.topics.map(t => String(t).trim()).filter(Boolean)
      : det.topics
    const noteMarkdown = (llmData?.noteMarkdown && String(llmData.noteMarkdown).trim())
      ? String(llmData.noteMarkdown).trim()
      : det.noteMarkdown

    extractedTopicsCount = topics.length

    // Attach topics to target course (or create course with default +14d exam date)
    let targetCourse = courseId
      ? db.examCourses.find(c => String(c.id) === String(courseId))
      : db.examCourses.find(c => c.name === targetCourseName || c.name.includes(targetCourseName) || targetCourseName.includes(c.name))

    if (!targetCourse) {
      targetCourse = {
        id: nextId(db),
        name: targetCourseName,
        examDate: addDays(formatLocalDate(), 14),
        examTime: '09:00',
        credit: 3,
        mastery: 3,
        bankId: null,
        topics: [],
        createdAt: nowIso(),
      }
      db.examCourses.push(targetCourse)
      upsertedCoursesCount += 1
    }
    targetCourse.topics = Array.from(new Set([...(targetCourse.topics || []), ...topics]))
    summaryParts.push(`已提炼「${targetCourse.name}」考点 ${topics.length} 个`)

    if (saveNote) {
      const noteNode = {
        id: nextId(db),
        parentId: null,
        title: `${targetCourse.name} · 复习讲义（${sourceName}）`,
        content: noteMarkdown,
        isFolder: false,
        sortOrder: db.noteTree.length,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      }
      db.noteTree.push(noteNode)
      savedNoteId = noteNode.id
    }
  }

  // Save material record
  db.studyMaterials.unshift({
    id: nextId(db),
    materialType: detectedKind,
    title: sourceName,
    courseName: courseName || '',
    summary: summaryParts.join('，') || '已完成资料整理',
    rawLength: combinedText.length,
    createdAt: nowIso(),
  })

  saveDb(db)

  let planResult = null
  if (autoPlan && db.examCourses.some(c => c.examDate >= formatLocalDate())) {
    try {
      planResult = generateStudyPlanLocal()
      summaryParts.push(`已自动重排 ${planResult.createdCount} 项复习任务`)
    } catch {}
  } else {
    syncNativeAlarmsLocal(db)
  }

  return {
    ok: true,
    detectedKind,
    summary: summaryParts.join('，') || '已完成资料整理',
    addedTimetableCount,
    upsertedCoursesCount,
    extractedTopicsCount,
    savedNoteId,
    planResult,
    usedAi: Boolean(llmData),
  }
}

export function deleteTimetableBlockLocal(blockId) {
  const db = loadDb()
  db.classScheduleBlocks = (db.classScheduleBlocks || []).filter(b => String(b.id) !== String(blockId))
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return { ok: true }
}

export function clearTimetableLocal() {
  const db = loadDb()
  db.classScheduleBlocks = []
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return { ok: true }
}

export function deleteStudyMaterialLocal(materialId) {
  const db = loadDb()
  db.studyMaterials = (db.studyMaterials || []).filter(m => String(m.id) !== String(materialId))
  saveDb(db)
  return { ok: true }
}
