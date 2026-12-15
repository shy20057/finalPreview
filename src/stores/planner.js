import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import * as api from '../utils/api.js'
import { isDemoMode } from '../utils/demoMode.js'
import { syncNativeAlarmsLocal } from '../utils/localPlanner.js'

export const usePlannerStore = defineStore('planner', () => {
  const today = ref('')
  const timezone = ref('Asia/Shanghai')
  const courses = ref([])
  const todayTasks = ref([])
  const overdueTasks = ref([])
  const upcomingTasks = ref([])
  const settings = ref({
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
  })
  const weaknessSummary = ref([])
  const timetable = ref([])
  const weekdayClassMinutes = ref({})
  const materials = ref([])
  const reminderLogs = ref([])
  const activeAlerts = ref([])
  const unreadReminderCount = ref(0)
  const loading = ref(false)
  const error = ref('')

  let pollTimer = null

  const todayDoneCount = computed(() => todayTasks.value.filter(t => t.status === 'done').length)
  const todayProgress = computed(() => {
    if (!todayTasks.value.length) return 0
    return Math.round((todayDoneCount.value / todayTasks.value.length) * 100)
  })

  async function fetchOverview() {
    if (isDemoMode) return
    loading.value = true
    error.value = ''
    try {
      const data = await api.getPlannerOverview()
      today.value = data.today || ''
      timezone.value = data.timezone || 'Asia/Shanghai'
      courses.value = data.courses || []
      todayTasks.value = data.todayTasks || []
      overdueTasks.value = data.overdueTasks || []
      upcomingTasks.value = data.upcomingTasks || []
      unreadReminderCount.value = data.unreadReminderCount || 0
      if (data.settings) settings.value = data.settings
      weaknessSummary.value = data.weaknessSummary || []
      timetable.value = data.timetable || []
      weekdayClassMinutes.value = data.weekdayClassMinutes || {}
      materials.value = data.materials || []
    } catch (e) {
      error.value = e.message || '加载复习计划失败'
    } finally {
      loading.value = false
    }
  }

  async function fetchReminderLogs() {
    if (isDemoMode) return
    try {
      reminderLogs.value = await api.getReminderLogs(40)
    } catch {}
  }

  async function addCourse(payload) {
    const course = await api.createExamCourse(payload)
    await fetchOverview()
    return course
  }

  async function editCourse(courseId, payload) {
    const course = await api.updateExamCourse(courseId, payload)
    await fetchOverview()
    return course
  }

  async function removeCourse(courseId) {
    await api.deleteExamCourse(courseId)
    await fetchOverview()
  }

  async function generatePlan(options = {}) {
    const res = await api.generateStudyPlan(options)
    await fetchOverview()
    return res
  }

  async function rebalancePlan(options = {}) {
    const res = await api.rebalanceStudyPlan(options)
    await fetchOverview()
    return res
  }

  async function toggleTaskStatus(task) {
    const nextStatus = task.status === 'done' ? 'pending' : 'done'
    await api.updateStudyTask(task.id, { status: nextStatus })
    await fetchOverview()
  }

  async function removeTask(taskId) {
    await api.deleteStudyTask(taskId)
    await fetchOverview()
  }

  async function saveSettings(patch) {
    settings.value = await api.updateReminderSettings(patch)
    await fetchOverview()
    return settings.value
  }

  async function scheduleCustomReminder(payload) {
    const notif = await api.createCustomReminder(payload)
    await fetchReminderLogs()
    return notif
  }

  async function sendTestReminder() {
    const res = await api.triggerTestReminder()
    await pollNow()
    await fetchReminderLogs()
    return res
  }

  async function ingestMaterial(payload) {
    const res = await api.ingestStudyPayload(payload)
    await fetchOverview()
    return res
  }

  async function removeTimetableBlock(blockId) {
    await api.deleteTimetableBlock(blockId)
    await fetchOverview()
  }

  async function clearAllTimetable() {
    await api.clearTimetable()
    await fetchOverview()
  }

  async function removeMaterial(materialId) {
    await api.deleteStudyMaterial(materialId)
    await fetchOverview()
  }

  function showBrowserNotification(notif) {
    if (typeof window === 'undefined') return
    if (window.FinalPrepAndroid && typeof window.FinalPrepAndroid.showNotification === 'function') {
      try {
        window.FinalPrepAndroid.showNotification(
          Number(notif.id) || Math.floor(Date.now() % 2147483647),
          String(notif.title || '期末复习提醒'),
          String(notif.body || ''),
          String(notif.payload?.route || '/plan'),
        )
        return
      } catch {}
    }
    if (!('Notification' in window)) return
    if (window.Notification.permission === 'granted') {
      try {
        const instance = new window.Notification(notif.title || '期末复习提醒', {
          body: notif.body || '',
          icon: '/icon.svg',
          tag: `finalprep-${notif.id}`,
        })
        instance.onclick = () => {
          window.focus()
          const targetRoute = notif.payload?.route || '/plan'
          if (location.hash !== `#${targetRoute}`) location.hash = `#${targetRoute}`
          instance.close()
        }
      } catch {}
    }
  }

  function getNotificationPermissionStatus() {
    if (typeof window === 'undefined') return 'unsupported'
    if (window.FinalPrepAndroid && typeof window.FinalPrepAndroid.getNotificationPermission === 'function') {
      try {
        return window.FinalPrepAndroid.getNotificationPermission() || 'default'
      } catch {
        return 'default'
      }
    }
    return 'Notification' in window ? window.Notification.permission : 'unsupported'
  }

  async function requestBrowserPermission() {
    if (typeof window === 'undefined') return 'unsupported'
    if (window.FinalPrepAndroid && typeof window.FinalPrepAndroid.requestNotificationPermission === 'function') {
      try {
        window.FinalPrepAndroid.requestNotificationPermission()
        return getNotificationPermissionStatus()
      } catch {
        return 'default'
      }
    }
    if (!('Notification' in window)) return 'unsupported'
    if (window.Notification.permission === 'granted') return 'granted'
    try {
      return await window.Notification.requestPermission()
    } catch {
      return 'denied'
    }
  }

  async function pollNow() {
    if (isDemoMode || !api.getToken()) return
    try {
      const res = await api.pollDueReminders()
      const items = res?.notifications || []
      for (const item of items) {
        if (!activeAlerts.value.some(a => a.id === item.id)) {
          activeAlerts.value.unshift(item)
          showBrowserNotification(item)
        }
      }
      if (activeAlerts.value.length > 5) {
        activeAlerts.value = activeAlerts.value.slice(0, 5)
      }
      if (items.length) {
        unreadReminderCount.value += items.length
      }
    } catch {}
  }

  async function dismissAlert(notifId) {
    activeAlerts.value = activeAlerts.value.filter(a => a.id !== notifId)
    try {
      await api.markReminderRead(notifId)
      unreadReminderCount.value = Math.max(0, unreadReminderCount.value - 1)
    } catch {}
  }

  function startPolling() {
    if (isDemoMode || pollTimer) return
    if (api.isLocalStandaloneMode()) {
      syncNativeAlarmsLocal()
    }
    pollNow()
    pollTimer = setInterval(pollNow, 30000)
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function reset() {
    stopPolling()
    courses.value = []
    todayTasks.value = []
    overdueTasks.value = []
    upcomingTasks.value = []
    reminderLogs.value = []
    activeAlerts.value = []
    unreadReminderCount.value = 0
  }

  return {
    today,
    timezone,
    courses,
    todayTasks,
    overdueTasks,
    upcomingTasks,
    settings,
    weaknessSummary,
    timetable,
    weekdayClassMinutes,
    materials,
    reminderLogs,
    activeAlerts,
    unreadReminderCount,
    loading,
    error,
    todayDoneCount,
    todayProgress,
    fetchOverview,
    fetchReminderLogs,
    addCourse,
    editCourse,
    removeCourse,
    generatePlan,
    rebalancePlan,
    toggleTaskStatus,
    removeTask,
    saveSettings,
    scheduleCustomReminder,
    sendTestReminder,
    ingestMaterial,
    removeTimetableBlock,
    clearAllTimetable,
    removeMaterial,
    getNotificationPermissionStatus,
    requestBrowserPermission,
    pollNow,
    dismissAlert,
    startPolling,
    stopPolling,
    reset,
  }
})
