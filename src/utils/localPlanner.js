/**
 * On-device scientific final-exam study planner & native Android AlarmManager sync.
 * Mirrors server/app/planner.py with zero server dependency.
 */

import {
  loadDb,
  saveDb,
  nextId,
  nowIso,
  formatLocalDate,
  formatLocalDateTime,
  parseLocalDate,
  addDays,
  diffDays,
  isoWeekday,
} from './localStore.js'

function parseHHMM(text, fallbackH = 8, fallbackM = 0) {
  const m = String(text || '').trim().match(/^(\d{1,2}):(\d{2})/)
  if (!m) return { h: fallbackH, m: fallbackM }
  const h = Math.max(0, Math.min(23, Number(m[1])))
  const min = Math.max(0, Math.min(59, Number(m[2])))
  return { h, m: min }
}

function hhmmMinutes(text, fallback = 480) {
  const m = String(text || '').trim().match(/^(\d{1,2}):(\d{2})/)
  if (!m) return fallback
  return Number(m[1]) * 60 + Number(m[2])
}

function isInQuietHours(dateObj, settings) {
  const cur = dateObj.getHours() * 60 + dateObj.getMinutes()
  const qs = hhmmMinutes(settings.quietStart || '23:00', 23 * 60)
  const qe = hhmmMinutes(settings.quietEnd || '07:30', 7 * 60 + 30)
  if (qs === qe) return false
  if (qs < qe) return cur >= qs && cur < qe
  return cur >= qs || cur < qe
}

export function getWeekdayClassMinutes(db) {
  const map = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 }
  for (const b of db.classScheduleBlocks || []) {
    const wd = Number(b.weekday || 1)
    if (wd < 1 || wd > 7) continue
    const start = hhmmMinutes(b.startTime || '08:00', 480)
    const end = hhmmMinutes(b.endTime || '09:40', 580)
    const dur = Math.max(30, Math.min(300, end - start > 0 ? end - start : 90))
    map[wd] += dur
  }
  return map
}

export function summarizeUserWeakness(db) {
  const banks = db.banks || []
  const history = db.history || []
  const byBank = new Map()
  for (const b of banks) {
    byBank.set(String(b.id), {
      bankId: b.id,
      bankName: b.name || `题库#${b.id}`,
      totalQuestions: Array.isArray(b.questions) ? b.questions.length : Number(b.questionCount || 0),
      wrongCount: 0,
      attemptCount: 0,
      accuracy: null,
      weaknessScore: 0.4,
    })
  }
  for (const rec of history) {
    const key = String(rec.bankId ?? '')
    const entry = byBank.get(key)
    if (!entry) continue
    entry.attemptCount += 1
    const wrongIds = Array.isArray(rec.wrongIds) ? rec.wrongIds.length : Number(rec.wrongCount || 0)
    entry.wrongCount += wrongIds
    const total = Number(rec.total || 0)
    const correct = Number(rec.correct || 0)
    if (total > 0) {
      const acc = correct / total
      entry.accuracy = entry.accuracy == null ? acc : (entry.accuracy + acc) / 2
    }
  }
  const summary = []
  for (const item of byBank.values()) {
    const wrongFactor = Math.min(1, item.wrongCount / 20)
    const accFactor = item.accuracy == null ? 0.35 : Math.max(0, 1 - item.accuracy)
    item.weaknessScore = Number(Math.min(1, 0.25 + wrongFactor * 0.45 + accFactor * 0.45).toFixed(2))
    summary.push(item)
  }
  summary.sort((a, b) => b.weaknessScore - a.weaknessScore)
  return summary
}

export function getPlannerOverviewLocal(todayStr = formatLocalDate()) {
  const db = loadDb()
  const courses = (db.examCourses || []).slice().sort((a, b) => String(a.examDate).localeCompare(String(b.examDate)))
  const tasks = db.studyTasks || []
  const todayTasks = tasks.filter(t => t.taskDate === todayStr)
  const overdueTasks = tasks.filter(t => t.taskDate < todayStr && t.status !== 'done' && t.status !== 'skipped')
  const upcomingTasks = tasks
    .filter(t => t.taskDate > todayStr)
    .sort((a, b) => String(a.taskDate).localeCompare(String(b.taskDate)) || (b.priority || 0) - (a.priority || 0))
  const unreadReminderCount = (db.reminderNotifications || []).filter(n => !n.readAt && n.status === 'sent').length
  const timetable = (db.classScheduleBlocks || [])
    .slice()
    .sort((a, b) => Number(a.weekday) - Number(b.weekday) || String(a.startTime).localeCompare(String(b.startTime)))
  const materials = (db.studyMaterials || [])
    .slice()
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
  return {
    today: todayStr,
    timezone: db.reminderSettings?.timezone || 'Asia/Shanghai',
    courses,
    todayTasks,
    overdueTasks,
    upcomingTasks,
    unreadReminderCount,
    settings: db.reminderSettings,
    weaknessSummary: summarizeUserWeakness(db),
    timetable,
    weekdayClassMinutes: getWeekdayClassMinutes(db),
    materials,
  }
}

export function createExamCourseLocal(data) {
  const db = loadDb()
  const name = String(data?.name || '').trim()
  const examDate = String(data?.examDate || '').trim()
  if (!name) throw new Error('请输入科目名称')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(examDate)) throw new Error('考试日期格式应为 YYYY-MM-DD')

  const topics = Array.isArray(data.topics)
    ? data.topics.map(t => String(t).trim()).filter(Boolean)
    : []

  const course = {
    id: nextId(db),
    name,
    examDate,
    examTime: String(data.examTime || '09:00').trim() || '09:00',
    credit: Number(data.credit || 3),
    mastery: Math.max(1, Math.min(5, Number(data.mastery || 3))),
    bankId: data.bankId || null,
    topics,
    createdAt: nowIso(),
  }
  db.examCourses.push(course)
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return course
}

export function updateExamCourseLocal(courseId, data) {
  const db = loadDb()
  const idx = db.examCourses.findIndex(c => String(c.id) === String(courseId))
  if (idx < 0) throw new Error('科目不存在')
  const cur = db.examCourses[idx]
  const updated = {
    ...cur,
    name: data.name !== undefined ? String(data.name).trim() || cur.name : cur.name,
    examDate: data.examDate !== undefined ? String(data.examDate).trim() || cur.examDate : cur.examDate,
    examTime: data.examTime !== undefined ? String(data.examTime).trim() || cur.examTime : cur.examTime,
    credit: data.credit !== undefined ? Number(data.credit) : cur.credit,
    mastery: data.mastery !== undefined ? Math.max(1, Math.min(5, Number(data.mastery))) : cur.mastery,
    bankId: data.bankId !== undefined ? (data.bankId || null) : cur.bankId,
    topics: Array.isArray(data.topics) ? data.topics.map(t => String(t).trim()).filter(Boolean) : cur.topics,
  }
  db.examCourses[idx] = updated
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return updated
}

export function deleteExamCourseLocal(courseId) {
  const db = loadDb()
  db.examCourses = db.examCourses.filter(c => String(c.id) !== String(courseId))
  db.studyTasks = db.studyTasks.filter(t => String(t.courseId) !== String(courseId))
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return { ok: true }
}

export function generateStudyPlanLocal(options = {}) {
  const db = loadDb()
  const todayStr = options.today || formatLocalDate()
  const dailyHours = Math.max(0.5, Math.min(14, Number(options.dailyHours || db.reminderSettings?.dailyHours || 4)))
  const baseDailyBudget = Math.round(dailyHours * 60 * 0.8)
  const dailyBufferMinutes = Math.round(dailyHours * 60 * 0.2)
  const classMinutesByWd = getWeekdayClassMinutes(db)
  const weaknessMap = new Map(summarizeUserWeakness(db).map(w => [String(w.bankId), w]))

  const courses = (db.examCourses || []).filter(c => c.examDate >= todayStr)
  if (!courses.length) {
    throw new Error('请先添加至少一门未开考的科目（或直接上传期末考试表）')
  }

  // Keep completed tasks; regenerate pending future/today tasks
  const preserved = (db.studyTasks || []).filter(t => t.status === 'done')
  const created = []
  const dailyLoad = new Map()

  function dayCapacity(dateStr) {
    const wd = isoWeekday(dateStr)
    const classMin = classMinutesByWd[wd] || 0
    // Deduct half of class time from heavy study capacity so full-class days stay realistic
    const deducted = Math.round(classMin * 0.45)
    return Math.max(60, baseDailyBudget - deducted)
  }

  function allocateDate(preferredDate, maxDate, minutes) {
    let cursor = preferredDate < todayStr ? todayStr : preferredDate
    for (let i = 0; i < 60; i++) {
      if (cursor > maxDate) break
      const used = dailyLoad.get(cursor) || 0
      if (used + minutes <= dayCapacity(cursor)) {
        dailyLoad.set(cursor, used + minutes)
        return cursor
      }
      cursor = addDays(cursor, 1)
    }
    const fallback = preferredDate <= maxDate ? (preferredDate < todayStr ? todayStr : preferredDate) : maxDate
    dailyLoad.set(fallback, (dailyLoad.get(fallback) || 0) + minutes)
    return fallback
  }

  // Sort courses by urgency (soonest exam + lower mastery + higher credit)
  const ranked = courses.slice().sort((a, b) => {
    const da = Math.max(1, diffDays(todayStr, a.examDate))
    const dbDays = Math.max(1, diffDays(todayStr, b.examDate))
    const wa = (a.credit || 3) * (6 - (a.mastery || 3)) / da
    const wb = (b.credit || 3) * (6 - (b.mastery || 3)) / dbDays
    return wb - wa
  })

  for (const course of ranked) {
    const daysLeft = diffDays(todayStr, course.examDate)
    const eveDate = daysLeft >= 1 ? addDays(course.examDate, -1) : course.examDate
    const lastStudyDate = daysLeft >= 2 ? addDays(course.examDate, -2) : todayStr
    const weakness = course.bankId ? weaknessMap.get(String(course.bankId)) : null
    const topics = (course.topics && course.topics.length)
      ? course.topics
      : [`${course.name} 核心概念梳理`, `${course.name} 高频题型与真题`]

    // 1. Exam-eve light review (protected: no heavy new chapters within 24h)
    created.push({
      id: nextId(db),
      courseId: course.id,
      courseName: course.name,
      bankId: course.bankId || null,
      taskDate: eveDate,
      title: `【考前轻复盘】${course.name} 错题速览与公式卡片`,
      taskType: 'eve',
      plannedMinutes: 45,
      priority: 95,
      status: 'pending',
      createdAt: nowIso(),
    })
    dailyLoad.set(eveDate, (dailyLoad.get(eveDate) || 0) + 45)

    // 2. First-pass topic learning + spaced repetition (D+1, D+3, D+7)
    const studySpan = Math.max(1, diffDays(todayStr, lastStudyDate) + 1)
    topics.forEach((topic, idx) => {
      const offset = Math.min(studySpan - 1, Math.floor((idx * studySpan) / Math.max(1, topics.length)))
      const firstDate = allocateDate(addDays(todayStr, offset), lastStudyDate, 50)
      created.push({
        id: nextId(db),
        courseId: course.id,
        courseName: course.name,
        bankId: course.bankId || null,
        taskDate: firstDate,
        title: `${course.name} · ${topic}`,
        taskType: 'new',
        plannedMinutes: 50,
        priority: 80 + Math.max(0, 5 - (course.mastery || 3)) * 3,
        status: 'pending',
        createdAt: nowIso(),
      })

      for (const gap of [1, 3, 7]) {
        const revCandidate = addDays(firstDate, gap)
        if (revCandidate <= lastStudyDate) {
          const revDate = allocateDate(revCandidate, lastStudyDate, 25)
          created.push({
            id: nextId(db),
            courseId: course.id,
            courseName: course.name,
            bankId: course.bankId || null,
            taskDate: revDate,
            title: `【D+${gap}巩固】${course.name} · ${topic}`,
            taskType: 'review',
            plannedMinutes: 25,
            priority: 70,
            status: 'pending',
            createdAt: nowIso(),
          })
        }
      }
    })

    // 3. Wrong-book focus & mock exam if enough days remain
    if (weakness && weakness.wrongCount > 0 && lastStudyDate >= todayStr) {
      const midDate = addDays(todayStr, Math.max(0, Math.floor(studySpan / 2)))
      const mDate = allocateDate(midDate, lastStudyDate, 40)
      created.push({
        id: nextId(db),
        courseId: course.id,
        courseName: course.name,
        bankId: course.bankId || null,
        taskDate: mDate,
        title: `【错题攻坚】${course.name}（累计错题 ${weakness.wrongCount} 道）`,
        taskType: 'mistakes',
        plannedMinutes: 40,
        priority: 90,
        status: 'pending',
        createdAt: nowIso(),
      })
    }

    if (daysLeft >= 3) {
      const mockTarget = addDays(course.examDate, -2)
      const mockDate = allocateDate(mockTarget, lastStudyDate, 60)
      created.push({
        id: nextId(db),
        courseId: course.id,
        courseName: course.name,
        bankId: course.bankId || null,
        taskDate: mockDate,
        title: `【限时模拟】${course.name} 整套真题/综合测验`,
        taskType: 'mock',
        plannedMinutes: 60,
        priority: 88,
        status: 'pending',
        createdAt: nowIso(),
      })
    }
  }

  db.studyTasks = [...preserved, ...created]
  if (options.dailyHours) {
    db.reminderSettings.dailyHours = dailyHours
  }
  saveDb(db)
  syncNativeAlarmsLocal(db)

  return {
    createdCount: created.length,
    dailyBudgetMinutes: baseDailyBudget,
    dailyBufferMinutes,
    coursesCount: courses.length,
  }
}

export function rebalanceStudyPlanLocal(options = {}) {
  const db = loadDb()
  const todayStr = options.today || formatLocalDate()
  const busyDates = new Set(Array.isArray(options.busyDates) ? options.busyDates : [])
  const dailyHours = Number(db.reminderSettings?.dailyHours || 4)
  const cap = Math.max(90, Math.round(dailyHours * 60 * 0.9))

  const courseExamMap = new Map((db.examCourses || []).map(c => [String(c.id), c.examDate]))
  const toMove = (db.studyTasks || []).filter(t => {
    if (t.status === 'done' || t.status === 'skipped') return false
    return t.taskDate < todayStr || busyDates.has(t.taskDate)
  })

  const load = new Map()
  for (const t of db.studyTasks || []) {
    if (t.status === 'done' || t.status === 'skipped') continue
    if (toMove.includes(t)) continue
    load.set(t.taskDate, (load.get(t.taskDate) || 0) + Number(t.plannedMinutes || 30))
  }

  let movedCount = 0
  for (const task of toMove) {
    const examDate = courseExamMap.get(String(task.courseId)) || addDays(todayStr, 14)
    const maxDate = examDate > todayStr ? addDays(examDate, -1) : todayStr
    let cursor = todayStr
    let placed = false
    for (let i = 0; i < 30; i++) {
      if (cursor > maxDate) break
      if (!busyDates.has(cursor)) {
        const curLoad = load.get(cursor) || 0
        if (curLoad + Number(task.plannedMinutes || 30) <= cap) {
          task.taskDate = cursor
          load.set(cursor, curLoad + Number(task.plannedMinutes || 30))
          movedCount += 1
          placed = true
          break
        }
      }
      cursor = addDays(cursor, 1)
    }
    if (!placed) {
      task.taskDate = maxDate >= todayStr ? maxDate : todayStr
      movedCount += 1
    }
  }

  saveDb(db)
  syncNativeAlarmsLocal(db)
  return { movedCount }
}

export function createStudyTaskLocal(data) {
  const db = loadDb()
  const course = (db.examCourses || []).find(c => String(c.id) === String(data.courseId))
  const task = {
    id: nextId(db),
    courseId: course ? course.id : (data.courseId || null),
    courseName: course ? course.name : String(data.courseName || '通用复习'),
    bankId: course?.bankId || data.bankId || null,
    taskDate: String(data.taskDate || formatLocalDate()),
    title: String(data.title || '').trim() || '复习任务',
    taskType: String(data.taskType || 'new'),
    plannedMinutes: Math.max(10, Number(data.plannedMinutes || 45)),
    priority: Number(data.priority || 75),
    status: 'pending',
    createdAt: nowIso(),
  }
  db.studyTasks.push(task)
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return task
}

export function updateStudyTaskLocal(taskId, patch) {
  const db = loadDb()
  const task = (db.studyTasks || []).find(t => String(t.id) === String(taskId))
  if (!task) throw new Error('任务不存在')
  if (patch.status !== undefined) task.status = patch.status
  if (patch.title !== undefined) task.title = String(patch.title)
  if (patch.taskDate !== undefined) task.taskDate = String(patch.taskDate)
  if (patch.plannedMinutes !== undefined) task.plannedMinutes = Number(patch.plannedMinutes)
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return task
}

export function deleteStudyTaskLocal(taskId) {
  const db = loadDb()
  db.studyTasks = (db.studyTasks || []).filter(t => String(t.id) !== String(taskId))
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return { ok: true }
}

export function updateReminderSettingsLocal(patch) {
  const db = loadDb()
  db.reminderSettings = {
    ...db.reminderSettings,
    ...(patch || {}),
  }
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return db.reminderSettings
}

export function createCustomReminderLocal(data) {
  const db = loadDb()
  const title = String(data?.title || '').trim()
  if (!title) throw new Error('请输入提醒标题')
  const scheduledAt = String(data?.scheduledAt || '').trim() || formatLocalDateTime(new Date())
  const notif = {
    id: nextId(db),
    rule: 'custom',
    title,
    body: String(data?.body || '').trim() || '到点了，打开期末复习智能体开始专注学习吧！',
    scheduledAt,
    status: 'pending',
    readAt: null,
    payload: { route: data?.route || '/plan' },
    createdAt: nowIso(),
  }
  db.reminderNotifications.unshift(notif)
  saveDb(db)
  syncNativeAlarmsLocal(db)
  return notif
}

export function triggerTestReminderLocal() {
  const db = loadDb()
  const notif = {
    id: nextId(db),
    rule: 'test',
    title: '期末复习智能体 · 手机提醒测试',
    body: '本机通知与系统闹钟引擎运行正常！无需连接电脑也能按时提醒你复习。',
    scheduledAt: formatLocalDateTime(new Date()),
    status: 'sent',
    sentAt: nowIso(),
    readAt: null,
    payload: { route: '/plan' },
    createdAt: nowIso(),
  }
  db.reminderNotifications.unshift(notif)
  saveDb(db)
  return { ok: true, notification: notif, webhook: null }
}

export function markReminderReadLocal(notifId) {
  const db = loadDb()
  const item = (db.reminderNotifications || []).find(n => String(n.id) === String(notifId))
  if (item) {
    item.readAt = nowIso()
    saveDb(db)
  }
  return { ok: true }
}

export function getReminderLogsLocal(limit = 30) {
  const db = loadDb()
  return (db.reminderNotifications || []).slice(0, Number(limit) || 30)
}

/**
 * Compute concrete future native Android AlarmManager schedules (next 7 days)
 * + any pending custom reminders, respecting quiet hours and daily cap.
 */
export function buildUpcomingNativeAlarms(db = null, now = new Date()) {
  const state = db || loadDb()
  const settings = state.reminderSettings || {}
  if (!settings.enabled) return []

  const alarms = []
  const nowMs = now.getTime()
  const todayStr = formatLocalDate(now)
  const maxPerDay = Math.max(1, Number(settings.maxPerDay || 3))
  const tasks = state.studyTasks || []
  const courses = state.examCourses || []

  const morning = parseHHMM(settings.morningTime || '08:00', 8, 0)
  const focus = parseHHMM(settings.focusTime || '19:30', 19, 30)
  const leadMin = Math.max(0, Number(settings.leadMinutes ?? 20))

  // 1. Custom pending reminders
  for (const n of state.reminderNotifications || []) {
    if (n.status !== 'pending') continue
    const dt = parseFlexibleDateTime(n.scheduledAt)
    if (!dt) continue
    const ts = dt.getTime()
    if (ts > nowMs - 60000) {
      alarms.push({
        id: Number(n.id) || Math.floor((ts / 1000) % 2000000000),
        triggerAtMillis: Math.max(nowMs + 2000, ts),
        title: n.title || '期末复习提醒',
        body: n.body || '',
        route: n.payload?.route || '/plan',
      })
    }
  }

  // 2. Next 7 days automatic schedule reminders (morning_brief, pre_session, exam_eve)
  for (let d = 0; d < 7; d++) {
    const dateStr = addDays(todayStr, d)
    const dayTasks = tasks.filter(t => t.taskDate === dateStr && t.status !== 'done' && t.status !== 'skipped')
    const baseDate = parseLocalDate(dateStr)
    if (!baseDate) continue

    let dayCount = 0

    // Morning brief
    if (dayTasks.length > 0 && dayCount < maxPerDay) {
      const mTime = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate(), morning.h, morning.m, 0)
      if (mTime.getTime() > nowMs && !isInQuietHours(mTime, settings)) {
        const totalMin = dayTasks.reduce((s, t) => s + Number(t.plannedMinutes || 0), 0)
        alarms.push({
          id: 900000 + d * 10 + 1,
          triggerAtMillis: mTime.getTime(),
          title: `早安！今日有 ${dayTasks.length} 项期末复习任务`,
          body: `预计 ${totalMin} 分钟，首项：${dayTasks[0].title}`,
          route: '/plan',
        })
        dayCount += 1
      }
    }

    // Pre-session warm-up
    if (dayTasks.length > 0 && dayCount < maxPerDay) {
      const fTime = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate(), focus.h, focus.m, 0)
      fTime.setMinutes(fTime.getMinutes() - leadMin)
      if (fTime.getTime() > nowMs && !isInQuietHours(fTime, settings)) {
        alarms.push({
          id: 900000 + d * 10 + 2,
          triggerAtMillis: fTime.getTime(),
          title: `还有 ${leadMin} 分钟进入主力复习时段`,
          body: `准备开始：${dayTasks[0].title}（剩余 ${dayTasks.length} 项）`,
          route: '/plan',
        })
        dayCount += 1
      }
    }

    // Exam-eve 24h alert (for exams happening tomorrow)
    const tomorrowStr = addDays(dateStr, 1)
    const tomorrowExams = courses.filter(c => c.examDate === tomorrowStr)
    if (tomorrowExams.length > 0 && dayCount < maxPerDay) {
      const eTime = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate(), 20, 0, 0)
      if (eTime.getTime() > nowMs && !isInQuietHours(eTime, settings)) {
        const names = tomorrowExams.map(c => `${c.name}(${c.examTime || '09:00'})`).join('、')
        alarms.push({
          id: 900000 + d * 10 + 3,
          triggerAtMillis: eTime.getTime(),
          title: '考前 24 小时提醒：明天开考！',
          body: `明日科目：${names}。今晚只看错题与核心公式，早点休息！`,
          route: '/plan',
        })
      }
    }
  }

  return alarms
}

export function syncNativeAlarmsLocal(db = null) {
  if (typeof window === 'undefined') return []
  const alarms = buildUpcomingNativeAlarms(db)
  if (window.FinalPrepAndroid && typeof window.FinalPrepAndroid.syncAlarms === 'function') {
    try {
      window.FinalPrepAndroid.syncAlarms(JSON.stringify(alarms))
    } catch {}
  }
  return alarms
}

function parseFlexibleDateTime(str) {
  const s = String(str || '').trim().replace('T', ' ')
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/)
  if (!m) return null
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] || 0),
    Number(m[5] || 0),
    Number(m[6] || 0),
    0,
  )
}

export function pollDueRemindersLocal(now = new Date()) {
  const db = loadDb()
  const nowMs = now.getTime()
  const due = []
  let changed = false

  for (const n of db.reminderNotifications || []) {
    if (n.status === 'pending') {
      const dt = parseFlexibleDateTime(n.scheduledAt)
      if (!dt || dt.getTime() <= nowMs) {
        n.status = 'sent'
        n.sentAt = nowIso()
        due.push(n)
        changed = true
      }
    } else if (n.status === 'sent' && !n.deliveredInApp) {
      n.deliveredInApp = true
      due.push(n)
      changed = true
    }
  }

  if (changed) {
    saveDb(db)
    syncNativeAlarmsLocal(db)
  }
  return { notifications: due }
}
