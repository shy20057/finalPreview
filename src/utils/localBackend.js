/**
 * Complete on-device API router for standalone Android / offline mode.
 * Replaces the PC FastAPI server seamlessly when running in local standalone mode.
 */

import { loadDb, saveDb, nextId, nowIso } from './localStore.js'
import {
  getPlannerOverviewLocal,
  createExamCourseLocal,
  updateExamCourseLocal,
  deleteExamCourseLocal,
  generateStudyPlanLocal,
  rebalanceStudyPlanLocal,
  createStudyTaskLocal,
  updateStudyTaskLocal,
  deleteStudyTaskLocal,
  updateReminderSettingsLocal,
  createCustomReminderLocal,
  triggerTestReminderLocal,
  markReminderReadLocal,
  getReminderLogsLocal,
  pollDueRemindersLocal,
} from './localPlanner.js'
import {
  ingestStudyPayloadLocal,
  deleteTimetableBlockLocal,
  clearTimetableLocal,
  deleteStudyMaterialLocal,
} from './localIngestion.js'
import {
  agentChatLocal,
  agentResumeLocal,
  agentHistoryLocal,
  agentThreadsLocal,
} from './localAgent.js'

export async function localApiRequest(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase()
  const [path, queryStr = ''] = String(url || '').split('?')
  const params = new URLSearchParams(queryStr)
  let body = null
  if (options.body && typeof options.body === 'string') {
    try {
      body = JSON.parse(options.body)
    } catch {
      body = {}
    }
  } else if (options.body && typeof options.body === 'object') {
    body = options.body
  }

  const db = loadDb()

  // ===== Auth =====
  if (path === '/api/auth/me') return { ...db.user }
  if (path === '/api/auth/login' || path === '/api/auth/register') {
    if (body?.username) {
      db.user = { id: 1, username: String(body.username).trim() || '本地同学' }
      saveDb(db)
    }
    return { token: 'local-device-token', user: db.user }
  }

  // ===== Banks =====
  if (path === '/api/banks' && method === 'GET') return db.banks
  if (path === '/api/banks' && method === 'POST') {
    const bank = {
      ...(body || {}),
      id: body?.id || nextId(db),
      createdAt: body?.createdAt || nowIso(),
    }
    db.banks.push(bank)
    saveDb(db)
    return bank
  }
  const bankMatch = path.match(/^\/api\/banks\/([^/]+)$/)
  if (bankMatch) {
    const id = decodeURIComponent(bankMatch[1])
    if (method === 'DELETE') {
      db.banks = db.banks.filter(b => String(b.id) !== id)
      saveDb(db)
      return { ok: true }
    }
    if (method === 'PUT') {
      const idx = db.banks.findIndex(b => String(b.id) === id)
      if (idx >= 0) {
        db.banks[idx] = { ...db.banks[idx], ...(body || {}) }
        saveDb(db)
        return db.banks[idx]
      }
      throw new Error('题库不存在')
    }
  }

  // ===== History =====
  if (path === '/api/history' && method === 'GET') return db.history
  if (path === '/api/history' && method === 'POST') {
    const rec = { ...(body || {}), id: body?.id || nextId(db), timestamp: body?.timestamp || nowIso() }
    db.history.unshift(rec)
    saveDb(db)
    return rec
  }
  if (path === '/api/history' && method === 'DELETE') {
    db.history = []
    saveDb(db)
    return { ok: true }
  }
  if (path === '/api/history/session' && method === 'PUT') {
    const sessionKey = body?.sessionId || body?.id
    const idx = db.history.findIndex(h => h.sessionId && h.sessionId === sessionKey)
    if (idx >= 0) {
      db.history[idx] = { ...db.history[idx], ...(body || {}) }
      saveDb(db)
      return db.history[idx]
    }
    const rec = { ...(body || {}), id: body?.id || nextId(db), timestamp: body?.timestamp || nowIso() }
    db.history.unshift(rec)
    saveDb(db)
    return rec
  }
  const histMatch = path.match(/^\/api\/history\/([^/]+)$/)
  if (histMatch && method === 'DELETE') {
    const id = decodeURIComponent(histMatch[1])
    db.history = db.history.filter(h => String(h.id) !== id)
    saveDb(db)
    return { ok: true }
  }

  // ===== Notes (Quiz Notes & Tree Notes) =====
  if (path === '/api/notes/quiz' && method === 'GET') return db.quizNotes
  if (path === '/api/notes/tree' && method === 'GET') {
    return db.noteTree.slice().sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0))
  }
  if (path === '/api/notes/batch-delete' && method === 'POST') {
    const idSet = new Set((body?.ids || []).map(String))
    db.quizNotes = db.quizNotes.filter(n => !idSet.has(String(n.id)))
    saveDb(db)
    return { ok: true }
  }
  if (path === '/api/notes/reorder' && method === 'POST') {
    for (const item of body?.orders || []) {
      const node = db.noteTree.find(n => String(n.id) === String(item.id))
      if (node) {
        if (item.parentId !== undefined) node.parentId = item.parentId
        if (item.sortOrder !== undefined) node.sortOrder = item.sortOrder
      }
    }
    saveDb(db)
    return { ok: true }
  }
  if (path === '/api/notes' && method === 'GET') {
    const bankId = params.get('bankId')
    return bankId ? db.quizNotes.filter(n => String(n.bankId) === String(bankId)) : db.quizNotes
  }
  if (path === '/api/notes' && method === 'POST') {
    if (body && body.bankId !== undefined && body.questionId !== undefined) {
      const idx = db.quizNotes.findIndex(
        n => String(n.bankId) === String(body.bankId) && String(n.questionId) === String(body.questionId),
      )
      if (idx >= 0) {
        db.quizNotes[idx] = { ...db.quizNotes[idx], content: body.content, updatedAt: nowIso() }
        saveDb(db)
        return db.quizNotes[idx]
      }
      const note = { id: nextId(db), ...body, createdAt: nowIso(), updatedAt: nowIso() }
      db.quizNotes.push(note)
      saveDb(db)
      return note
    }
    const node = {
      id: nextId(db),
      parentId: body?.parentId ?? null,
      title: body?.title || '未命名笔记',
      content: body?.content || '',
      isFolder: Boolean(body?.isFolder),
      sortOrder: body?.sortOrder ?? db.noteTree.length,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    db.noteTree.push(node)
    saveDb(db)
    return node
  }
  const quizNotePair = path.match(/^\/api\/notes\/([^/]+)\/([^/]+)$/)
  if (quizNotePair) {
    const bankId = decodeURIComponent(quizNotePair[1])
    const questionId = decodeURIComponent(quizNotePair[2])
    if (method === 'GET') {
      return db.quizNotes.find(n => String(n.bankId) === bankId && String(n.questionId) === questionId) || { content: '' }
    }
    if (method === 'DELETE') {
      db.quizNotes = db.quizNotes.filter(n => !(String(n.bankId) === bankId && String(n.questionId) === questionId))
      saveDb(db)
      return { ok: true }
    }
  }
  const treeNoteMatch = path.match(/^\/api\/notes\/([^/]+)$/)
  if (treeNoteMatch) {
    const id = decodeURIComponent(treeNoteMatch[1])
    if (method === 'PUT') {
      const node = db.noteTree.find(n => String(n.id) === id)
      if (!node) throw new Error('笔记不存在')
      Object.assign(node, body || {}, { updatedAt: nowIso() })
      saveDb(db)
      return node
    }
    if (method === 'DELETE') {
      db.noteTree = db.noteTree.filter(n => String(n.id) !== id && String(n.parentId) !== id)
      saveDb(db)
      return { ok: true }
    }
  }

  // ===== Favorites =====
  if (path === '/api/favorites' && method === 'GET') return db.favorites
  if (path === '/api/favorites' && method === 'POST') {
    const exists = db.favorites.find(
      f => String(f.bankId) === String(body?.bankId) && String(f.questionId) === String(body?.questionId),
    )
    if (exists) return exists
    const fav = { id: nextId(db), ...(body || {}), createdAt: nowIso() }
    db.favorites.unshift(fav)
    saveDb(db)
    return fav
  }
  const favMatch = path.match(/^\/api\/favorites\/([^/]+)\/([^/]+)$/)
  if (favMatch) {
    const bankId = decodeURIComponent(favMatch[1])
    const qId = decodeURIComponent(favMatch[2])
    if (method === 'GET') {
      const found = db.favorites.some(f => String(f.bankId) === bankId && String(f.questionId) === qId)
      return { favorited: found }
    }
    if (method === 'DELETE') {
      db.favorites = db.favorites.filter(f => !(String(f.bankId) === bankId && String(f.questionId) === qId))
      saveDb(db)
      return { ok: true }
    }
  }

  // ===== Quiz Sessions =====
  if (path === '/api/sessions' && method === 'GET') return Object.values(db.sessions)
  if (path === '/api/sessions/with-bank-info' && method === 'GET') {
    return Object.values(db.sessions).map(s => {
      const bank = db.banks.find(b => String(b.id) === String(s.bankId))
      return { ...s, bankName: bank?.name || '题库' }
    })
  }
  if (path === '/api/sessions' && method === 'PUT') {
    const key = String(body?.bankId || '')
    db.sessions[key] = { ...(body || {}), updatedAt: nowIso() }
    saveDb(db)
    return db.sessions[key]
  }
  const sessMatch = path.match(/^\/api\/sessions\/([^/]+)$/)
  if (sessMatch) {
    const key = decodeURIComponent(sessMatch[1])
    if (method === 'GET') return db.sessions[key] || null
    if (method === 'DELETE') {
      delete db.sessions[key]
      saveDb(db)
      return { ok: true }
    }
  }

  // ===== AI Configs (Direct Phone API) =====
  if (path === '/api/ai-configs' && method === 'GET') return db.aiConfigs
  if (path === '/api/ai-configs/default/active' && method === 'GET') {
    return db.aiConfigs.find(c => c.isDefault) || db.aiConfigs[0] || null
  }
  if (path === '/api/ai-configs' && method === 'POST') {
    const name = String(body?.name || '').trim()
    if (!name) throw new Error('请输入厂商名称')
    if (body?.isDefault) {
      db.aiConfigs.forEach(c => { c.isDefault = false })
    }
    const idx = db.aiConfigs.findIndex(c => c.name === name)
    const entry = {
      name,
      baseUrl: String(body?.baseUrl || '').trim(),
      apiKey: String(body?.apiKey || '').trim(),
      model: String(body?.model || '').trim(),
      isDefault: Boolean(body?.isDefault || db.aiConfigs.length === 0),
    }
    if (idx >= 0) db.aiConfigs[idx] = entry
    else db.aiConfigs.push(entry)
    saveDb(db)
    return entry
  }
  const aiDelMatch = path.match(/^\/api\/ai-configs\/([^/]+)$/)
  if (aiDelMatch && method === 'DELETE') {
    const name = decodeURIComponent(aiDelMatch[1])
    db.aiConfigs = db.aiConfigs.filter(c => c.name !== name)
    if (db.aiConfigs.length && !db.aiConfigs.some(c => c.isDefault)) {
      db.aiConfigs[0].isDefault = true
    }
    saveDb(db)
    return { ok: true }
  }

  // ===== Resources =====
  if (path === '/api/resources' && method === 'GET') return db.resources
  if (path === '/api/resources' && method === 'POST') {
    const item = { filename: body?.filename || `res-${Date.now()}.html`, content: body?.content || '', updatedAt: nowIso() }
    db.resources = db.resources.filter(r => r.filename !== item.filename)
    db.resources.push(item)
    saveDb(db)
    return item
  }
  const resMatch = path.match(/^\/api\/resources\/([^/]+)$/)
  if (resMatch && method === 'DELETE') {
    const name = decodeURIComponent(resMatch[1])
    db.resources = db.resources.filter(r => r.filename !== name)
    saveDb(db)
    return { ok: true }
  }

  // ===== Export / Import =====
  if (path === '/api/export' && method === 'GET') return db
  if (path === '/api/import' && method === 'POST') {
    if (body && typeof body === 'object') {
      const merged = { ...db, ...body }
      saveDb(merged)
    }
    return { ok: true }
  }

  // ===== Study Planner & Reminders =====
  if (path === '/api/planner/overview' && method === 'GET') return getPlannerOverviewLocal()
  if (path === '/api/planner/courses' && method === 'GET') return db.examCourses
  if (path === '/api/planner/courses' && method === 'POST') return createExamCourseLocal(body)
  const courseMatch = path.match(/^\/api\/planner\/courses\/([^/]+)$/)
  if (courseMatch) {
    const id = decodeURIComponent(courseMatch[1])
    if (method === 'PUT') return updateExamCourseLocal(id, body || {})
    if (method === 'DELETE') return deleteExamCourseLocal(id)
  }
  if (path === '/api/planner/generate' && method === 'POST') return generateStudyPlanLocal(body || {})
  if (path === '/api/planner/rebalance' && method === 'POST') return rebalanceStudyPlanLocal(body || {})
  if (path === '/api/planner/tasks' && method === 'POST') return createStudyTaskLocal(body || {})
  const taskMatch = path.match(/^\/api\/planner\/tasks\/([^/]+)$/)
  if (taskMatch) {
    const id = decodeURIComponent(taskMatch[1])
    if (method === 'PATCH') return updateStudyTaskLocal(id, body || {})
    if (method === 'DELETE') return deleteStudyTaskLocal(id)
  }

  if (path === '/api/reminders/settings' && method === 'GET') return db.reminderSettings
  if (path === '/api/reminders/settings' && method === 'PUT') return updateReminderSettingsLocal(body || {})
  if (path === '/api/reminders/due' && method === 'GET') return pollDueRemindersLocal()
  if (path === '/api/reminders/logs' && method === 'GET') return getReminderLogsLocal(params.get('limit') || 30)
  if (path === '/api/reminders/custom' && method === 'POST') return createCustomReminderLocal(body || {})
  if (path === '/api/reminders/test' && method === 'POST') return triggerTestReminderLocal()
  const readMatch = path.match(/^\/api\/reminders\/([^/]+)\/read$/)
  if (readMatch && method === 'POST') return markReminderReadLocal(decodeURIComponent(readMatch[1]))

  // ===== Smart Ingestion =====
  if (path === '/api/planner/ingest' && method === 'POST') return ingestStudyPayloadLocal(body || {})
  if (path === '/api/planner/timetable' && method === 'DELETE') return clearTimetableLocal()
  const ttMatch = path.match(/^\/api\/planner\/timetable\/([^/]+)$/)
  if (ttMatch && method === 'DELETE') return deleteTimetableBlockLocal(decodeURIComponent(ttMatch[1]))
  const matMatch = path.match(/^\/api\/planner\/materials\/([^/]+)$/)
  if (matMatch && method === 'DELETE') return deleteStudyMaterialLocal(decodeURIComponent(matMatch[1]))

  // ===== Direct Phone-to-LLM AI Study Coach =====
  if (path === '/api/agent/chat' && method === 'POST') return agentChatLocal(body?.message || '', body?.threadId || '')
  if (path === '/api/agent/resume' && method === 'POST') return agentResumeLocal(body?.threadId || '', body?.decisions || [])
  if (path === '/api/agent/history' && method === 'GET') return agentHistoryLocal(params.get('threadId') || '')
  if (path === '/api/agent/threads' && method === 'GET') return agentThreadsLocal()

  throw new Error(`本地模式暂不支持接口：${method} ${path}`)
}

export async function localExportNote(id) {
  const db = loadDb()
  const node = (db.noteTree || []).find(n => String(n.id) === String(id))
  if (!node) throw new Error('笔记不存在')
  const blob = new Blob([node.content || ''], { type: 'text/markdown;charset=utf-8' })
  return { blob, filename: `${node.title || '笔记'}.md` }
}

export async function localImportNote(file) {
  const db = loadDb()
  const content = await file.text()
  const title = String(file?.name || '导入笔记').replace(/\.md$/i, '')
  const node = {
    id: nextId(db),
    parentId: null,
    title,
    content,
    isFolder: false,
    sortOrder: db.noteTree.length,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
  db.noteTree.push(node)
  saveDb(db)
  return node
}
