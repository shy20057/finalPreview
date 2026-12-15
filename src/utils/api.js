/**
 * HTTP API client for backend (FastAPI + SQLite)
 */

const API_BASE_KEY = 'finalprep-api-base'
const RUN_MODE_KEY = 'finalprep-run-mode'
const TOKEN_KEY = 'quiz-token'
import { isDemoMode } from './demoMode.js'
import { demoApiRequest, demoExportNote, demoImportNote } from './demoApi.js'
import { localApiRequest, localExportNote, localImportNote } from './localBackend.js'
import { ingestStudyPayloadLocal } from './localIngestion.js'
import { agentChatLocal } from './localAgent.js'

export function isAndroidShell() {
  return typeof window !== 'undefined' && Boolean(window.FinalPrepAndroid)
}

export function getRunMode() {
  if (typeof window === 'undefined') return 'remote'
  const saved = localStorage.getItem(RUN_MODE_KEY)
  if (saved === 'local' || saved === 'remote') return saved
  return isAndroidShell() ? 'local' : 'remote'
}

export function setRunMode(mode) {
  const normalized = mode === 'remote' ? 'remote' : 'local'
  if (typeof window !== 'undefined') {
    localStorage.setItem(RUN_MODE_KEY, normalized)
    syncNativeSession()
  }
  return normalized
}

export function isLocalStandaloneMode() {
  return !isDemoMode && getRunMode() === 'local'
}

export function normalizeApiBase(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

export function getApiBase() {
  if (typeof window === 'undefined') return ''
  const saved = normalizeApiBase(localStorage.getItem(API_BASE_KEY) || '')
  if (saved) return saved
  if (isAndroidShell() && typeof window.FinalPrepAndroid.getDefaultApiBase === 'function') {
    return normalizeApiBase(window.FinalPrepAndroid.getDefaultApiBase())
  }
  return ''
}

function syncNativeSession() {
  if (isAndroidShell() && typeof window.FinalPrepAndroid.syncSession === 'function') {
    try {
      // Only pass remote polling session when explicitly in remote mode
      if (getRunMode() === 'remote') {
        window.FinalPrepAndroid.syncSession(getApiBase(), getToken())
      } else {
        window.FinalPrepAndroid.syncSession('', '')
      }
    } catch {}
  }
}

export function setApiBase(url) {
  const normalized = normalizeApiBase(url)
  if (normalized) localStorage.setItem(API_BASE_KEY, normalized)
  else localStorage.removeItem(API_BASE_KEY)
  syncNativeSession()
  return normalized
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || ''
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token)
  else localStorage.removeItem(TOKEN_KEY)
  syncNativeSession()
}

export async function testBackendConnection(customBase = null) {
  const base = customBase !== null ? normalizeApiBase(customBase) : getApiBase()
  if (isAndroidShell() && !base) {
    throw new Error('请先填写后端服务器地址，例如 http://192.168.1.100:3000')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 6000)
  try {
    const res = await fetch(`${base}/api/auth/me`, {
      method: 'GET',
      headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {},
      signal: controller.signal,
    })
    if (res.status === 200 || res.status === 401) {
      return { ok: true, status: res.status }
    }
    throw new Error(`服务端返回异常状态码 ${res.status}`)
  } catch (e) {
    if (e?.name === 'AbortError') {
      throw new Error('连接超时（6秒），请确认手机与电脑在同一 Wi-Fi 且后端已启动')
    }
    throw new Error(e?.message || '无法连接后端服务器')
  } finally {
    clearTimeout(timer)
  }
}

if (typeof window !== 'undefined') {
  syncNativeSession()
}

async function request(url, options = {}) {
  const token = getToken()
  if (isDemoMode) return demoApiRequest(url, options, token)
  if (isLocalStandaloneMode()) return localApiRequest(url, options)
  const base = getApiBase()
  if (isAndroidShell() && !base) {
    throw new Error('当前为远程后端模式，请先填写服务器地址，或切回「纯手机单机模式」')
  }
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers['Authorization'] = `Bearer ${token}`
  const res = await fetch(`${base}${url}`, {
    headers,
    ...options,
  })
  if (res.status === 401) {
    // token 失效，清除并跳转登录
    setToken('')
    window.dispatchEvent(new Event('quiz-auth-expired'))
    if (location.hash !== '#/login') {
      location.hash = '#/login'
    }
    throw new Error('登录已过期')
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let msg = text
    try { msg = JSON.parse(text).error || text } catch {}
    throw new Error(msg || `API Error ${res.status}`)
  }
  return res.json()
}

// ===== Auth =====
export async function register(username, password) {
  const data = await request('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
  setToken(data.token)
  return data
}

export async function login(username, password) {
  const data = await request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
  setToken(data.token)
  return data
}

export async function getMe() {
  return request('/api/auth/me')
}

// Banks
export async function loadBanks() {
  return request('/api/banks')
}

export async function addBank(bank) {
  return request('/api/banks', {
    method: 'POST',
    body: JSON.stringify(bank),
  })
}

export async function deleteBank(bankId) {
  return request(`/api/banks/${bankId}`, { method: 'DELETE' })
}

export async function updateBank(bankId, data) {
  return request(`/api/banks/${bankId}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  })
}

export async function getBank(bankId) {
  const banks = await loadBanks()
  return banks.find(b => String(b.id) === String(bankId)) || null
}

export async function bankExists(name) {
  const banks = await loadBanks()
  return banks.some(b => b.name === name)
}

// History
export async function loadHistory() {
  return request('/api/history')
}

export async function addHistoryRecord(record) {
  return request('/api/history', {
    method: 'POST',
    body: JSON.stringify(record),
  })
}

export async function deleteHistoryRecord(recordId) {
  return request(`/api/history/${recordId}`, { method: 'DELETE' })
}

export async function upsertHistorySession(data) {
  return request('/api/history/session', {
    method: 'PUT',
    body: JSON.stringify(data),
  })
}

export async function clearHistory() {
  return request('/api/history', { method: 'DELETE' })
}

// Notes
export async function loadQuizNotes() {
  return request('/api/notes/quiz')
}

export async function getNote(bankId, questionId) {
  return request(`/api/notes/${bankId}/${questionId}`)
}

export async function saveNote(bankId, questionId, content) {
  return request('/api/notes', {
    method: 'POST',
    body: JSON.stringify({ bankId, questionId, content }),
  })
}

export async function deleteNote(bankId, questionId) {
  return request(`/api/notes/${bankId}/${questionId}`, { method: 'DELETE' })
}

export async function deleteQuizNotes(ids) {
  return request('/api/notes/batch-delete', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  })
}

export async function loadNotesByBank(bankId) {
  return request(`/api/notes?bankId=${bankId}`)
}

// Export / Import
export async function exportAll() {
  return request('/api/export')
}

export async function importAll(data) {
  return request('/api/import', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

// AI Configs
export async function loadAiConfigs() {
  return request('/api/ai-configs')
}

export async function getDefaultAiConfig() {
  return request('/api/ai-configs/default/active')
}

export async function saveAiConfig(config) {
  return request('/api/ai-configs', {
    method: 'POST',
    body: JSON.stringify(config),
  })
}

export async function deleteAiConfig(name) {
  return request(`/api/ai-configs/${name}`, { method: 'DELETE' })
}

// Notes
export async function loadNotesTree() {
  return request('/api/notes/tree')
}

export async function createTreeNote(data) {
  return request('/api/notes', { method: 'POST', body: JSON.stringify(data) })
}

export async function updateTreeNote(id, data) {
  return request(`/api/notes/${id}`, { method: 'PUT', body: JSON.stringify(data) })
}

export async function deleteTreeNote(id) {
  return request(`/api/notes/${id}`, { method: 'DELETE' })
}

export async function reorderTreeNotes(orders) {
  return request('/api/notes/reorder', { method: 'POST', body: JSON.stringify({ orders }) })
}

export async function exportNote(id) {
  if (isDemoMode) return demoExportNote(id)
  if (isLocalStandaloneMode()) return localExportNote(id)
  const res = await fetch(`${getApiBase()}/api/notes/export/${id}`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  })
  if (!res.ok) throw new Error('导出失败')
  const blob = await res.blob()
  const contentDisposition = res.headers.get('Content-Disposition')
  const filename = contentDisposition?.match(/filename="(.+)"/)?.[1] || '笔记.md'
  return { blob, filename }
}

export async function importNote(file) {
  if (isDemoMode) return demoImportNote(file)
  if (isLocalStandaloneMode()) return localImportNote(file)
  // 读取文件内容，通过 JSON body 发送 filename + content
  const content = await file.text()
  const filename = file.name.replace(/\.md$/, '')
  const res = await fetch(`${getApiBase()}/api/notes/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
    body: JSON.stringify({ filename, content })
  })
  if (!res.ok) throw new Error('导入失败')
  return res.json()
}

// Favorites
export async function loadFavorites() {
  return request('/api/favorites')
}

export async function addFavorite(data) {
  return request('/api/favorites', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function removeFavorite(bankId, questionId) {
  return request(`/api/favorites/${bankId}/${questionId}`, { method: 'DELETE' })
}

export async function checkFavorite(bankId, questionId) {
  return request(`/api/favorites/${bankId}/${questionId}`)
}

// Quiz Sessions
export async function getAllSessions() {
  return request('/api/sessions')
}

export async function getSessionsWithBankInfo() {
  return request('/api/sessions/with-bank-info')
}

export async function getSession(bankId) {
  return request(`/api/sessions/${bankId}`)
}

export async function saveSession(data) {
  return request('/api/sessions', {
    method: 'PUT',
    body: JSON.stringify(data),
  })
}

export async function deleteSession(bankId) {
  return request(`/api/sessions/${bankId}`, { method: 'DELETE' })
}

// Agent (LangChain + LangGraph + DeepAgents, human-in-the-loop)
export async function agentChat(message, threadId = '', files = []) {
  if (isLocalStandaloneMode()) {
    return agentChatLocal(message, threadId, files)
  }
  let finalMessage = String(message || '').trim()
  if (files && files.length) {
    const blocks = []
    for (const f of files) {
      try {
        if (/\.(txt|md|csv|tsv|json|html)$/i.test(f.name || '')) {
          const txt = await f.text()
          blocks.push(`【导入文件：${f.name}】\n${txt.slice(0, 8000)}`)
        } else {
          const res = await ingestStudyPayload({ file: f, kind: 'auto', autoPlan: false, saveNote: true })
          blocks.push(`【已通过服务端解析文件：${f.name}】\n${res.summary || '已导入并解析'}`)
        }
      } catch (err) {
        blocks.push(`【文件 ${f.name} 读取失败：${err.message}】`)
      }
    }
    const prefix = finalMessage || '请帮我分析以下导入的考试相关资料，辅助我复习并安排计划。'
    finalMessage = `${prefix}\n\n${blocks.join('\n\n')}`
  }
  return request('/api/agent/chat', {
    method: 'POST',
    body: JSON.stringify({ message: finalMessage, threadId }),
  })
}

export async function agentResume(threadId, decisions) {
  return request('/api/agent/resume', {
    method: 'POST',
    body: JSON.stringify({ threadId, decisions }),
  })
}

export async function agentHistory(threadId) {
  return request(`/api/agent/history?threadId=${encodeURIComponent(threadId)}`)
}

export async function agentThreads() {
  return request('/api/agent/threads')
}

// Resources (HTML files managed by backend)
export async function listResources() {
  return request('/api/resources')
}

export async function uploadResource(filename, content) {
  return request('/api/resources', {
    method: 'POST',
    body: JSON.stringify({ filename, content }),
  })
}

export async function deleteResource(filename) {
  return request(`/api/resources/${encodeURIComponent(filename)}`, { method: 'DELETE' })
}

// Study Planner & Phone Reminders
export async function getPlannerOverview() {
  return request('/api/planner/overview')
}

export async function listExamCourses() {
  return request('/api/planner/courses')
}

export async function createExamCourse(data) {
  return request('/api/planner/courses', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function updateExamCourse(courseId, data) {
  return request(`/api/planner/courses/${courseId}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  })
}

export async function deleteExamCourse(courseId) {
  return request(`/api/planner/courses/${courseId}`, { method: 'DELETE' })
}

export async function generateStudyPlan(data = {}) {
  return request('/api/planner/generate', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function rebalanceStudyPlan(data = {}) {
  return request('/api/planner/rebalance', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function createStudyTask(data) {
  return request('/api/planner/tasks', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function updateStudyTask(taskId, data) {
  return request(`/api/planner/tasks/${taskId}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  })
}

export async function deleteStudyTask(taskId) {
  return request(`/api/planner/tasks/${taskId}`, { method: 'DELETE' })
}

export async function getReminderSettings() {
  return request('/api/reminders/settings')
}

export async function updateReminderSettings(data) {
  return request('/api/reminders/settings', {
    method: 'PUT',
    body: JSON.stringify(data),
  })
}

export async function pollDueReminders() {
  return request('/api/reminders/due')
}

export async function getReminderLogs(limit = 30) {
  return request(`/api/reminders/logs?limit=${limit}`)
}

export async function createCustomReminder(data) {
  return request('/api/reminders/custom', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function triggerTestReminder() {
  return request('/api/reminders/test', { method: 'POST' })
}

export async function markReminderRead(notifId) {
  return request(`/api/reminders/${notifId}/read`, { method: 'POST' })
}

// Smart Ingestion (Timetable / Exam Schedule / Exam Materials)
export async function ingestStudyPayload({ file = null, text = '', kind = 'auto', courseName = '', courseId = null, autoPlan = true, saveNote = true }) {
  if (isLocalStandaloneMode()) {
    return ingestStudyPayloadLocal({ file, text, kind, courseName, courseId, autoPlan, saveNote })
  }
  if (file) {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('kind', kind)
    fd.append('text', text || '')
    fd.append('courseName', courseName || '')
    if (courseId != null && courseId !== '') fd.append('courseId', String(courseId))
    fd.append('autoPlan', String(autoPlan))
    fd.append('saveNote', String(saveNote))
    const headers = {}
    const token = getToken()
    if (token) headers['Authorization'] = `Bearer ${token}`
    const res = await fetch(`${getApiBase()}/api/planner/ingest`, {
      method: 'POST',
      headers,
      body: fd,
    })
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      let msg = txt
      try { msg = JSON.parse(txt).error || txt } catch {}
      throw new Error(msg || `上传整理失败 (${res.status})`)
    }
    return res.json()
  }
  return request('/api/planner/ingest', {
    method: 'POST',
    body: JSON.stringify({ kind, text, courseName, courseId, autoPlan, saveNote }),
  })
}

export async function deleteTimetableBlock(blockId) {
  return request(`/api/planner/timetable/${blockId}`, { method: 'DELETE' })
}

export async function clearTimetable() {
  return request('/api/planner/timetable', { method: 'DELETE' })
}

export async function deleteStudyMaterial(materialId) {
  return request(`/api/planner/materials/${materialId}`, { method: 'DELETE' })
}
