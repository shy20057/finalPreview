/**
 * On-device persistent local database for standalone Android / offline mode.
 * Uses localStorage in browser/WebView and falls back to in-memory storage in Node tests.
 */

const STORAGE_KEY = 'finalprep-local-db-v1'
let memoryFallback = null
let storageWriteFailed = false

export function defaultReminderSettings() {
  return {
    enabled: true,
    timezone: 'Asia/Shanghai',
    dailyHours: 4,
    morningTime: '08:00',
    focusTime: '19:30',
    leadMinutes: 20,
    quietStart: '23:00',
    quietEnd: '07:30',
    maxPerDay: 3,
    pushWebhookUrl: '',
    pushWebhookTopic: '',
  }
}

export function createEmptyDb() {
  return {
    seq: 100,
    user: { id: 1, username: '本地同学' },
    banks: [],
    history: [],
    quizNotes: [],
    noteTree: [],
    favorites: [],
    sessions: {},
    aiConfigs: [],
    resources: [],
    examCourses: [],
    studyTasks: [],
    reminderSettings: defaultReminderSettings(),
    reminderNotifications: [],
    classScheduleBlocks: [],
    studyMaterials: [],
    agentThreads: {},
  }
}

function readRaw() {
  if (storageWriteFailed && memoryFallback !== null) {
    return memoryFallback
  }
  if (typeof localStorage !== 'undefined') {
    try {
      return localStorage.getItem(STORAGE_KEY)
    } catch {
      return memoryFallback
    }
  }
  return memoryFallback
}

function writeRaw(str) {
  memoryFallback = str
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, str)
      storageWriteFailed = false
      return true
    } catch {
      storageWriteFailed = true
      return false
    }
  }
  return true
}

export function loadDb() {
  const raw = readRaw()
  if (!raw) {
    const fresh = createEmptyDb()
    saveDb(fresh)
    return fresh
  }
  try {
    const parsed = JSON.parse(raw)
    const base = createEmptyDb()
    return {
      ...base,
      ...parsed,
      reminderSettings: {
        ...defaultReminderSettings(),
        ...(parsed.reminderSettings || {}),
      },
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      agentThreads: parsed.agentThreads && typeof parsed.agentThreads === 'object' ? parsed.agentThreads : {},
    }
  } catch {
    const fresh = createEmptyDb()
    saveDb(fresh)
    return fresh
  }
}

function pruneOversizedAttachmentContexts(db) {
  const threads = Object.values(db?.agentThreads || {})
    .sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')))
  for (const t of threads) {
    if (!Array.isArray(t.messages)) continue
    for (const m of t.messages) {
      if (m && typeof m.attachmentContext === 'string' && m.attachmentContext.length > 4000) {
        m.attachmentContext = `${m.attachmentContext.slice(0, 4000)}\n...[本地存储空间接近上限，已自动精简较早附件原文]`
      }
    }
  }
}

export function saveDb(db) {
  const ok = writeRaw(JSON.stringify(db))
  if (!ok) {
    pruneOversizedAttachmentContexts(db)
    writeRaw(JSON.stringify(db))
  }
}

export function resetDb() {
  const fresh = createEmptyDb()
  saveDb(fresh)
  return fresh
}

export function nextId(db) {
  db.seq = Number(db.seq || 100) + 1
  return db.seq
}

export function nowIso() {
  return new Date().toISOString()
}

export function formatLocalDate(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function formatLocalDateTime(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${formatLocalDate(date)} ${hh}:${mm}:${ss}`
}

export function parseLocalDate(dateStr) {
  const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0)
}

export function addDays(dateStr, delta) {
  const d = parseLocalDate(dateStr) || new Date()
  d.setDate(d.getDate() + delta)
  return formatLocalDate(d)
}

export function diffDays(fromDateStr, toDateStr) {
  const a = parseLocalDate(fromDateStr)
  const b = parseLocalDate(toDateStr)
  if (!a || !b) return 0
  return Math.round((b.getTime() - a.getTime()) / 86400000)
}

export function isoWeekday(dateStr) {
  const d = parseLocalDate(dateStr) || new Date()
  const day = d.getDay() // 0=Sun..6=Sat
  return day === 0 ? 7 : day // 1=Mon..7=Sun
}

export function getDefaultAiConfigLocal(db = null) {
  const state = db || loadDb()
  const list = state.aiConfigs || []
  if (!list.length) return null
  return list.find(c => c.isDefault) || list[0]
}
