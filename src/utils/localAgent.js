/**
 * Direct Phone-to-LLM AI Study Coach with Human-in-the-Loop (HITL) approval cards.
 * Calls the user's configured OpenAI-compatible API directly from the device — no PC backend needed.
 */

import { loadDb, saveDb, nextId, nowIso, formatLocalDate, getDefaultAiConfigLocal } from './localStore.js'
import {
  getPlannerOverviewLocal,
  createExamCourseLocal,
  generateStudyPlanLocal,
  rebalanceStudyPlanLocal,
  createCustomReminderLocal,
} from './localPlanner.js'
import { ingestStudyPayloadLocal, extractAttachmentsForChat } from './localIngestion.js'
import { buildFairAttachmentContext, sanitizeUnicodeForJson } from './documentParser.js'

function sanitizeDeep(val) {
  if (typeof val === 'string') return sanitizeUnicodeForJson(val)
  if (Array.isArray(val)) return val.map(sanitizeDeep)
  if (val && typeof val === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      out[k] = sanitizeDeep(v)
    }
    return out
  }
  return val
}

const TOOL_DESCRIPTIONS = {
  create_question_bank: '直接生成一套可刷题的标准化题库（支持单选、多选、填空、简答，带详细解析），保存至题库并自动关联对应考试科目',
  add_exam_course: '新增一门期末考试科目（含考试日期、学分、掌握度与章节）',
  generate_study_plan: '按科学倒推法则重新生成每日复习计划并同步手机定时提醒',
  rebalance_study_plan: '将逾期或忙碌日（如实验课/满课）的任务平滑顺延到后续缓冲时段',
  schedule_phone_reminder: '在手机系统闹钟中创建一条定时通知提醒',
  ingest_study_info: '自动整理用户发来的课程表、期末考试表或考试资料，并自动更新计划与笔记',
}

const TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'create_question_bank',
      description: TOOL_DESCRIPTIONS.create_question_bank,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '题库名称，例如：遥感原理与方法 · 辐射与几何纠正期末模拟卷' },
          subject: { type: 'string', description: '所属科目，例如：遥感原理与方法' },
          appendToBankName: {
            type: 'string',
            description: '可选：如果要向已有同名题库追加题目而不是新建，填该题库名称',
          },
          questions: {
            type: 'array',
            description: '题目列表（建议 8-20 题，覆盖核心考点）',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['single', 'multi', 'fill', 'essay'],
                  description: '题型：single(单选)、multi(多选)、fill(填空)、essay(简答)',
                },
                question: {
                  type: 'string',
                  description: '题干；fill 填空题空位请用 (__①__)、(__②__) 标出',
                },
                options: {
                  type: 'array',
                  description: 'single/multi 题型的选项列表',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string', description: '选项字母如 A/B/C/D' },
                      text: { type: 'string', description: '选项内容' },
                    },
                    required: ['label', 'text'],
                  },
                },
                answer: {
                  description: 'single 填字母如 "B"；multi 填字母数组如 ["A","C"]；fill 填答案数组如 ["瑞利散射","米氏散射"]；essay 填完整参考答案字符串',
                },
                blanks: { type: 'number', description: 'fill 填空题的空位数' },
                score: { type: 'number', description: '分值，如 single 2分、multi 3分、fill 2分、essay 5分' },
                explanation: { type: 'string', description: '详细考点解析' },
              },
              required: ['type', 'question', 'answer'],
            },
          },
        },
        required: ['name', 'subject', 'questions'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'add_exam_course',
      description: TOOL_DESCRIPTIONS.add_exam_course,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '科目名称，例如 操作系统' },
          examDate: { type: 'string', description: '考试日期 YYYY-MM-DD' },
          examTime: { type: 'string', description: '考试时间 HH:MM，默认 09:00' },
          credit: { type: 'number', description: '学分，默认 3' },
          mastery: { type: 'number', description: '当前掌握度 1-5，1最弱 5最强' },
          topics: { type: 'array', items: { type: 'string' }, description: '核心章节/考点列表' },
        },
        required: ['name', 'examDate'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_study_plan',
      description: TOOL_DESCRIPTIONS.generate_study_plan,
      parameters: {
        type: 'object',
        properties: {
          dailyHours: { type: 'number', description: '每日可用复习小时数，默认沿用设置' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rebalance_study_plan',
      description: TOOL_DESCRIPTIONS.rebalance_study_plan,
      parameters: {
        type: 'object',
        properties: {
          busyDates: {
            type: 'array',
            items: { type: 'string' },
            description: '需要避开的忙碌日期列表 YYYY-MM-DD',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'schedule_phone_reminder',
      description: TOOL_DESCRIPTIONS.schedule_phone_reminder,
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '提醒标题' },
          body: { type: 'string', description: '提醒内容' },
          scheduledAt: { type: 'string', description: '提醒时间 YYYY-MM-DD HH:MM（留空则立即触发）' },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ingest_study_info',
      description: TOOL_DESCRIPTIONS.ingest_study_info,
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['auto', 'timetable', 'exam_schedule', 'exam_material'] },
          courseName: { type: 'string', description: '可选科目名称' },
          text: { type: 'string', description: '原始课程表、期末考试表或复习资料文本' },
          autoPlan: { type: 'boolean', description: '是否整理后自动重排计划，默认 true' },
        },
        required: ['text'],
      },
    },
  },
]

function buildSystemPrompt() {
  const overview = getPlannerOverviewLocal()
  const coursesText = overview.courses.length
    ? overview.courses.map(c => `- ${c.name}：${c.examDate} ${c.examTime || '09:00'}（掌握度 ${c.mastery}/5，考点：${(c.topics || []).join('、') || '未填'}）`).join('\n')
    : '暂无已录入科目'
  const todayText = overview.todayTasks.length
    ? overview.todayTasks.map(t => `- [${t.status === 'done' ? '已完成' : '待办'}] ${t.title}（${t.plannedMinutes}分钟）`).join('\n')
    : '今日暂无任务'
  const overdueText = overview.overdueTasks.length
    ? `${overview.overdueTasks.length} 项逾期未完成`
    : '无逾期'
  const weakText = overview.weaknessSummary.length
    ? overview.weaknessSummary.slice(0, 5).map(w => `${w.bankName}(错题${w.wrongCount}道)`).join('、')
    : '暂无错题记录'
  const timetableText = overview.timetable.length
    ? `已录入 ${overview.timetable.length} 节每周课程`
    : '暂未录入课程表'

  return `你是「期末复习智能体」手机端专属学习教练。请用简洁清晰的中文回答用户。
当前本地日期：${overview.today}
当前考试科目：
${coursesText}
今日复习任务：
${todayText}
逾期状态：${overdueText}
错题薄弱项：${weakText}
课表状态：${timetableText}

当用户要求生成题库/出题/做模拟卷、添加考试科目、重排计划、因有事顺延任务、设定定时手机提醒、或导入/发送课程表、期末考试表、考纲与复习资料文件让你整理时：
1. 充分阅读用户导入的附件内容，直接给出清晰的要点总结、考点分析或针对性辅导；
2. 如果用户希望**生成题库、出期末练习题、根据课件/考纲生成刷题卷**，请直接调用 \`create_question_bank\` 工具生成规范化题目（题型仅用 \`single\` 单选、\`multi\` 多选、\`fill\` 填空、\`essay\` 简答；填空题空位使用 \`(__①__)\`、\`(__②__)\`；每题附带 \`explanation\` 解析），用户点确认后即可一键入库直接刷题；
3. 如果附件中包含课程表、期末考试时间表或需要纳入复习计划的章节/重点资料，请优先调用 \`ingest_study_info\`（把整理后的核心文本放入 \`text\` 参数）或 \`add_exam_course\` 等工具，让用户一键确认即可同步到复习计划、笔记和手机系统闹钟。
如果只是咨询复习方法或讲解知识点，直接基于已导入资料和当前学情清晰回答即可。`
}

async function requestChatCompletion(aiConfig, messages, withTools = true, hasImages = false) {
  const baseUrl = String(aiConfig.baseUrl || '').trim().replace(/\/+$/, '')
  const apiKey = String(aiConfig.apiKey || '').trim()
  const model = String(aiConfig.model || '').trim()
  if (!baseUrl || !apiKey || !model) {
    throw new Error('请先在「设置 -> AI 配置」填写 API Base URL、API Key 和模型名')
  }

  const body = sanitizeDeep({ model, messages, temperature: 0.4 })
  if (withTools) {
    body.tools = TOOL_SPECS
    body.tool_choice = 'auto'
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  })

  // Some providers/models reject `tools`; gracefully retry once without tools
  if (!res.ok && withTools && (res.status === 400 || res.status === 422)) {
    return requestChatCompletion(aiConfig, messages, false, hasImages)
  }

  if (!res.ok) {
    const txt = await res.text().catch(() => '')
    if (hasImages && (res.status === 400 || res.status === 422)) {
      throw new Error(`当前模型（${model}）不支持直接识图。请在「设置 -> AI 配置」切换支持视觉的模型（如阿里百炼 qwen-vl-plus / 智谱 glm-4v-flash / gpt-4o-mini），或改传 .docx/.xlsx/.txt 文件。原始错误：${txt.slice(0, 120)}`)
    }
    throw new Error(`AI 接口返回错误 (${res.status})：${txt.slice(0, 200)}`)
  }
  return res.json()
}

function getOrCreateThread(db, threadId, firstTitle = '') {
  const id = threadId || `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  if (!db.agentThreads[id]) {
    db.agentThreads[id] = {
      threadId: id,
      title: (firstTitle || '新对话').slice(0, 24),
      updatedAt: nowIso(),
      status: 'idle',
      messages: [],
      pending: [],
    }
  }
  return db.agentThreads[id]
}

function normalizeOptionItem(opt, idx, usedLabels = null) {
  const fallbackLabel = String.fromCharCode(65 + Math.min(idx, 7))
  let label = fallbackLabel
  let text = ''
  if (typeof opt === 'string') {
    const trimmed = opt.trim()
    const m = trimmed.match(/^([A-Ha-h])[\.、:\s）)]+\s*(.*)$/)
    if (m) {
      label = m[1].toUpperCase()
      text = m[2].trim() || trimmed
    } else {
      text = trimmed
    }
  } else if (opt && typeof opt === 'object') {
    const rawLabel = String(opt.label || opt.key || '').trim().toUpperCase()
    const m = rawLabel.match(/^(?:选项\s*|CHOICE\s*|OPTION\s*)?([A-H])\b/)
    label = m ? m[1] : fallbackLabel
    text = String(opt.text || opt.content || opt.value || '').trim() || `选项 ${label}`
  } else {
    text = String(opt || '')
  }
  if (usedLabels) {
    if (usedLabels.has(label)) {
      for (let i = 0; i < 8; i++) {
        const cand = String.fromCharCode(65 + i)
        if (!usedLabels.has(cand)) {
          label = cand
          break
        }
      }
    }
    usedLabels.add(label)
  }
  return { label, text }
}

function normalizeAnswerLetters(raw, validLabels = null) {
  const tokens = []
  const extract = (val) => {
    const s = String(val || '').trim().toUpperCase()
    if (!s) return
    // Direct compact letters like "A", "AC", "A, B, D", "A、C"
    if (/^[A-H\s,，、;；/|]+$/.test(s)) {
      const m = s.match(/[A-H]/g)
      if (m) tokens.push(...m)
      return
    }
    // Leading label like "A. xxx" or "选项 B" or "Choice C"
    const lead = s.match(/^(?:选项\s*|CHOICE\s*|OPTION\s*)?([A-H])(?:\b|[\.、:\s）)])/)
    if (lead) {
      tokens.push(lead[1])
      return
    }
    const isolated = s.match(/\b[A-H]\b/g)
    if (isolated) tokens.push(...isolated)
  }
  if (Array.isArray(raw)) {
    for (const item of raw) extract(item)
  } else {
    extract(raw)
  }
  const unique = Array.from(new Set(tokens))
  if (validLabels && validLabels.length) {
    const allowed = new Set(validLabels)
    return unique.filter(l => allowed.has(l))
  }
  return unique
}

export function normalizeGeneratedQuestions(rawQuestions, startId = 1) {
  if (!Array.isArray(rawQuestions)) return []
  const normalized = []
  let qId = startId

  for (let raw of rawQuestions) {
    if (!raw || typeof raw !== 'object') continue
    const qText = sanitizeUnicodeForJson(String(raw.question || raw.stem || raw.title || '').trim())
    if (!qText) continue

    let rawType = String(raw.type || 'single').trim().toLowerCase()
    const usedLabels = new Set()
    let options = Array.isArray(raw.options) ? raw.options.map((o, i) => normalizeOptionItem(o, i, usedLabels)) : []

    // Auto-convert judge / true_false to standard single-choice A/B so QuizView renders seamlessly
    if (rawType === 'judge' || rawType === 'true_false' || rawType === 'tf' || rawType === 'boolean') {
      rawType = 'single'
      if (options.length < 2) {
        options = [
          { label: 'A', text: '正确' },
          { label: 'B', text: '错误' },
        ]
      }
      const ansStr = String(raw.answer ?? '').trim().toLowerCase()
      const isTrue = ansStr === 'true' || ansStr === 't' || ansStr === '对' || ansStr === '正确' || ansStr === 'a' || ansStr === '1'
      raw = { ...raw, answer: isTrue ? 'A' : 'B' }
    }

    if (!['single', 'multi', 'fill', 'essay'].includes(rawType)) {
      rawType = options.length >= 2 ? 'single' : 'essay'
    }

    const explanation = sanitizeUnicodeForJson(String(raw.explanation || raw.analysis || '').trim())

    if (rawType === 'single') {
      if (options.length < 2) {
        options = [
          { label: 'A', text: '正确' },
          { label: 'B', text: '错误' },
        ]
      }
      const validLabels = options.map(o => o.label)
      const letters = normalizeAnswerLetters(raw.answer, validLabels)
      const answer = letters[0] || options[0].label
      normalized.push({
        id: qId++,
        type: 'single',
        question: qText,
        options: options.map(o => ({ label: o.label, text: sanitizeUnicodeForJson(o.text) })),
        answer,
        score: Number(raw.score) > 0 ? Number(raw.score) : 2.0,
        ...(explanation ? { explanation } : {}),
      })
    } else if (rawType === 'multi') {
      if (options.length < 2) {
        options = [
          { label: 'A', text: '选项 A' },
          { label: 'B', text: '选项 B' },
        ]
      }
      const validLabels = options.map(o => o.label)
      const letters = normalizeAnswerLetters(raw.answer, validLabels)
      const answer = letters.length ? letters : [options[0].label]
      normalized.push({
        id: qId++,
        type: 'multi',
        question: qText,
        options: options.map(o => ({ label: o.label, text: sanitizeUnicodeForJson(o.text) })),
        answer,
        score: Number(raw.score) > 0 ? Number(raw.score) : 3.0,
        ...(explanation ? { explanation } : {}),
      })
    } else if (rawType === 'fill') {
      const answers = Array.isArray(raw.answer)
        ? raw.answer.map(a => sanitizeUnicodeForJson(String(a || '').trim())).filter(Boolean)
        : String(raw.answer || '').split(/[;；|、]/).map(a => sanitizeUnicodeForJson(a.trim())).filter(Boolean)
      const safeAnswers = answers.length ? answers : ['待补充']
      let formattedQ = qText
      // Ensure standard (__①__) blank placeholders exist if LLM used ___ instead
      if (!/\(__[①②③④⑤⑥⑦⑧⑨⑩\d]+__\)/.test(formattedQ)) {
        const circled = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩']
        let idx = 0
        if (/_{2,}|（\s*）|\(\s*\)/.test(formattedQ)) {
          formattedQ = formattedQ.replace(/_{2,}|（\s*）|\(\s*\)/g, () => `(__${circled[idx++] || (idx)}__)`)
        } else {
          formattedQ = `${formattedQ} (__①__)`
        }
      }
      normalized.push({
        id: qId++,
        type: 'fill',
        question: formattedQ,
        blanks: safeAnswers.length,
        answer: safeAnswers,
        score: Number(raw.score) > 0 ? Number(raw.score) : 2.0,
        ...(explanation ? { explanation } : {}),
      })
    } else {
      const answer = Array.isArray(raw.answer)
        ? raw.answer.map(a => sanitizeUnicodeForJson(String(a || ''))).join('\n')
        : sanitizeUnicodeForJson(String(raw.answer || '略').trim())
      normalized.push({
        id: qId++,
        type: 'essay',
        question: qText,
        answer,
        score: Number(raw.score) > 0 ? Number(raw.score) : 5.0,
        ...(explanation ? { explanation } : {}),
      })
    }
  }
  return normalized
}

function createQuestionBankLocal(args = {}) {
  const db = loadDb()
  const name = sanitizeUnicodeForJson(String(args.name || '').trim()) || `${String(args.subject || '期末复习').trim()} · AI 专项题库`
  const subject = sanitizeUnicodeForJson(String(args.subject || '').trim()) || '综合复习'
  const appendName = String(args.appendToBankName || '').trim()

  const existingToAppend = appendName
    ? db.banks.find(b => b.name === appendName || b.name.includes(appendName))
    : null

  if (existingToAppend) {
    const startId = (existingToAppend.questions || []).reduce((mx, q) => Math.max(mx, Number(q.id) || 0), 0) + 1
    const newQs = normalizeGeneratedQuestions(args.questions, startId)
    if (!newQs.length) throw new Error('未能解析到有效题目，请重试')
    existingToAppend.questions = [...(existingToAppend.questions || []), ...newQs]
    saveDb(db)
    return {
      bank: existingToAppend,
      addedCount: newQs.length,
      appended: true,
    }
  }

  const questions = normalizeGeneratedQuestions(args.questions, 1)
  if (!questions.length) throw new Error('未能解析到有效题目，请重试')

  const bank = {
    id: nextId(db),
    name,
    subject,
    sourceFile: 'ai-agent',
    createdAt: nowIso(),
    questions,
  }
  db.banks.unshift(bank)

  // Auto-link to matching exam course if one doesn't have a bankId yet
  const matchedCourse = (db.examCourses || []).find(
    c => !c.bankId && c.name && (c.name.includes(subject) || subject.includes(c.name) || name.includes(c.name)),
  )
  if (matchedCourse) {
    matchedCourse.bankId = bank.id
  }

  saveDb(db)
  return {
    bank,
    addedCount: questions.length,
    appended: false,
    linkedCourseName: matchedCourse?.name || '',
  }
}

async function executeLocalTool(name, args = {}) {
  switch (name) {
    case 'create_question_bank': {
      const res = createQuestionBankLocal(args)
      const qCounts = {
        single: res.bank.questions.filter(q => q.type === 'single').length,
        multi: res.bank.questions.filter(q => q.type === 'multi').length,
        fill: res.bank.questions.filter(q => q.type === 'fill').length,
        essay: res.bank.questions.filter(q => q.type === 'essay').length,
      }
      const breakdown = [
        qCounts.single ? `单选 ${qCounts.single}` : '',
        qCounts.multi ? `多选 ${qCounts.multi}` : '',
        qCounts.fill ? `填空 ${qCounts.fill}` : '',
        qCounts.essay ? `简答 ${qCounts.essay}` : '',
      ].filter(Boolean).join(' / ')
      const linkNote = res.linkedCourseName ? `，并已自动关联到考试科目「${res.linkedCourseName}」` : ''
      const actionLabel = res.appended
        ? `已向题库「${res.bank.name}」追加 **${res.addedCount} 道题**（当前共 ${res.bank.questions.length} 题：${breakdown}）`
        : `已成功生成题库 **「${res.bank.name}」**（共 **${res.bank.questions.length} 题**：${breakdown}）${linkNote}`
      return `${actionLabel}。\n\n👉 [立即开始刷这套题](#/quiz/${res.bank.id}) ｜ [查看全部题库](#/banks)`
    }
    case 'add_exam_course': {
      const c = createExamCourseLocal(args)
      return `已添加科目「${c.name}」（考试日期 ${c.examDate} ${c.examTime}）。`
    }
    case 'generate_study_plan': {
      const res = generateStudyPlanLocal(args)
      return `已按科学倒推法则生成 ${res.createdCount} 项复习任务（每日有效预算 ${res.dailyBudgetMinutes} 分钟），并已同步手机本地闹钟提醒。`
    }
    case 'rebalance_study_plan': {
      const res = rebalanceStudyPlanLocal(args)
      return `已完成平滑顺延重排：共移动 ${res.movedCount} 项任务到后续缓冲时段，并更新了手机提醒。`
    }
    case 'schedule_phone_reminder': {
      const notif = createCustomReminderLocal(args)
      return `已创建手机定时提醒「${notif.title}」（触发时间：${notif.scheduledAt}），已同步至系统闹钟。`
    }
    case 'ingest_study_info': {
      const res = await ingestStudyPayloadLocal({
        kind: args.kind || 'auto',
        courseName: args.courseName || '',
        text: args.text || '',
        autoPlan: args.autoPlan !== false,
        saveNote: true,
      })
      return `资料整理完成：${res.summary}。`
    }
    default:
      return `未知工具 ${name}`
  }
}

export async function agentChatLocal(message, threadId = '', files = []) {
  const db = loadDb()
  const aiConfig = getDefaultAiConfigLocal(db)
  if (!aiConfig || !aiConfig.apiKey) {
    throw new Error('还没有配置 AI API Key，请先到「设置 -> AI 配置」填好你的大模型接口（如 DeepSeek / 阿里百炼）')
  }

  const extractedList = await extractAttachmentsForChat(files || [])

  const textAttachments = extractedList.filter(item => item.text && item.text.trim())
  const imageUrls = []
  for (const item of extractedList) {
    if (item.kind === 'image' && item.dataUrl) imageUrls.push(item.dataUrl)
    if (Array.isArray(item.extraImages)) {
      for (const extra of item.extraImages) {
        if (extra) imageUrls.push(extra)
      }
    }
  }
  const failedItems = extractedList.filter(item => item.error && !item.text && !item.dataUrl)

  if ((files || []).length > 0 && !textAttachments.length && !imageUrls.length) {
    throw new Error(failedItems.map(i => i.error).join('；') || '未能从所选文件中提取到可读内容')
  }

  let attachmentContext = buildFairAttachmentContext(textAttachments, 36000)
  if (failedItems.length) {
    const warnBlock = `【部分文件未能提取文字】\n${failedItems.map(i => `- ${i.name}：${i.error}`).join('\n')}`
    attachmentContext = [attachmentContext, warnBlock].filter(Boolean).join('\n\n')
  }

  const attachmentMeta = extractedList.map(item => ({
    name: item.name,
    kind: item.kind,
    size: item.size,
    charCount: item.charCount || (item.text ? item.text.length : 0),
    pages: item.pages || 0,
    error: item.error || '',
  }))

  const originalNames = (files || []).map(f => f?.name).filter(Boolean)
  const visibleText = String(message || '').trim()
    || (originalNames.length
      ? `我导入了 ${originalNames.join('、')}（本地已解析 ${extractedList.length - failedItems.length}/${extractedList.length} 份文件），请帮我基于文件内容提取核心考点、整理重点并辅助安排复习计划。`
      : '')

  const thread = getOrCreateThread(db, threadId, visibleText)
  if (!thread.messages.length && visibleText) {
    const titleSeed = originalNames.length ? `[文件] ${originalNames[0]}` : visibleText
    thread.title = String(titleSeed).trim().slice(0, 24)
  }

  const userMsgObj = {
    id: `u-${Date.now()}`,
    role: 'user',
    content: visibleText,
    ...(attachmentMeta.length ? { attachments: attachmentMeta } : {}),
    ...(attachmentContext ? { attachmentContext } : {}),
  }

  thread.messages.push(userMsgObj)
  thread.updatedAt = nowIso()
  saveDb(db)

  const historyMsgs = thread.messages
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .slice(-16)

  const llmMessages = [{ role: 'system', content: buildSystemPrompt() }]
  historyMsgs.forEach((m, idx) => {
    const isLatest = idx === historyMsgs.length - 1
    let fullText = m.content || ''
    if (m.attachmentContext) {
      fullText = `${fullText}\n\n以下是手机本地已完整提取的考试相关文件内容（请直接基于以下真实正文内容分析，不要猜测）：\n${m.attachmentContext}`
    }
    if (isLatest && imageUrls.length > 0) {
      llmMessages.push({
        role: 'user',
        content: [
          { type: 'text', text: fullText },
          ...imageUrls.slice(0, 6).map(url => ({
            type: 'image_url',
            image_url: { url },
          })),
        ],
      })
    } else {
      llmMessages.push({ role: m.role, content: fullText })
    }
  })

  let data
  try {
    data = await requestChatCompletion(aiConfig, llmMessages, true, imageUrls.length > 0)
  } catch (err) {
    // Roll back the failed user message so broken/duplicate payloads don't pollute subsequent turns
    thread.messages = thread.messages.filter(m => m.id !== userMsgObj.id)
    thread.updatedAt = nowIso()
    saveDb(db)
    throw err
  }
  const choice = data?.choices?.[0]?.message || {}
  const toolCalls = Array.isArray(choice.tool_calls) ? choice.tool_calls.slice() : []

  // Fallback for models that emit a JSON question bank block in prose instead of tool_calls
  if (!toolCalls.length && choice.content) {
    const fenced = String(choice.content).match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced) {
      try {
        const parsed = JSON.parse(fenced[1].trim())
        if (parsed && Array.isArray(parsed.questions) && parsed.questions.length > 0) {
          toolCalls.push({
            id: `fallback-bank-${Date.now()}`,
            type: 'function',
            function: {
              name: 'create_question_bank',
              arguments: JSON.stringify({
                name: parsed.name || `${parsed.subject || '期末复习'} · AI 题库`,
                subject: parsed.subject || '综合复习',
                questions: parsed.questions,
              }),
            },
          })
        }
      } catch {}
    }
  }

  if (choice.content && String(choice.content).trim()) {
    thread.messages.push({
      id: `a-${Date.now()}`,
      role: 'assistant',
      content: String(choice.content).trim(),
    })
  }

  if (toolCalls.length) {
    thread.pending = toolCalls.map((tc, idx) => {
      const fnName = tc?.function?.name || 'unknown'
      let parsedArgs = {}
      try {
        parsedArgs = JSON.parse(tc?.function?.arguments || '{}')
      } catch {}
      return {
        id: tc.id || `call-${Date.now()}-${idx}`,
        name: fnName,
        description: TOOL_DESCRIPTIONS[fnName] || `执行 ${fnName}`,
        args: parsedArgs,
        allowedDecisions: ['approve', 'edit', 'reject'],
      }
    })
    thread.status = 'awaiting_approval'
  } else {
    thread.pending = []
    thread.status = 'idle'
    if (!choice.content || !String(choice.content).trim()) {
      thread.messages.push({
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: '我收到了你的消息，但模型返回了空内容，请重试或检查模型配置。',
      })
    }
  }

  thread.updatedAt = nowIso()
  saveDb(db)
  return {
    threadId: thread.threadId,
    messages: thread.messages,
    pending: thread.pending,
  }
}

export async function agentResumeLocal(threadId, decisions = []) {
  const db = loadDb()
  const thread = db.agentThreads[threadId]
  if (!thread) throw new Error('会话不存在')

  const pendingItems = thread.pending || []
  const summaries = []

  for (let i = 0; i < pendingItems.length; i++) {
    const item = pendingItems[i]
    const decision = decisions[i] || { type: 'reject' }
    if (decision.type === 'reject') {
      summaries.push(`已取消执行 \`${item.name}\`${decision.message ? `（原因：${decision.message}）` : ''}`)
      continue
    }
    const execName = decision.type === 'edit' && decision.edited_action?.name ? decision.edited_action.name : item.name
    const execArgs = decision.type === 'edit' && decision.edited_action?.args ? decision.edited_action.args : item.args
    try {
      const resultText = await executeLocalTool(execName, execArgs)
      thread.messages.push({
        id: `t-${Date.now()}-${i}`,
        role: 'tool',
        name: execName,
        content: resultText,
      })
      summaries.push(resultText)
    } catch (err) {
      summaries.push(`执行 \`${execName}\` 失败：${err.message}`)
    }
  }

  // Reload db after tools mutated it, then persist updated thread messages
  const freshDb = loadDb()
  const freshThread = freshDb.agentThreads[threadId] || thread
  freshThread.messages = thread.messages
  freshThread.pending = []
  freshThread.status = 'idle'
  freshThread.messages.push({
    id: `a-${Date.now()}-done`,
    role: 'assistant',
    content: summaries.join('\n\n') || '操作已处理完成。',
  })
  freshThread.updatedAt = nowIso()
  freshDb.agentThreads[threadId] = freshThread
  saveDb(freshDb)

  return {
    threadId: freshThread.threadId,
    messages: freshThread.messages,
    pending: [],
  }
}

export function agentHistoryLocal(threadId) {
  const db = loadDb()
  const thread = db.agentThreads[threadId]
  if (!thread) return { threadId, messages: [], pending: [] }
  return {
    threadId: thread.threadId,
    messages: thread.messages || [],
    pending: thread.pending || [],
  }
}

export function agentThreadsLocal() {
  const db = loadDb()
  const list = Object.values(db.agentThreads || {})
    .map(t => ({
      threadId: t.threadId,
      title: t.title || '新对话',
      updatedAt: t.updatedAt,
      status: t.status || 'idle',
    }))
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  return { threads: list }
}
