/**
 * Android / H5 phone notification bridge for FinalPrep (uni-app).
 *
 * - On Android App (APP-PLUS): triggers native status-bar notifications via
 *   ``plus.push.createMessage`` with click-through routing and vibration.
 * - On H5 / browser: uses Web Notification API when granted + in-app toast banner.
 * - Polls ``/api/reminders/due`` every 30s while authenticated.
 */

import { getToken, pollDueReminders, markReminderRead } from './api.js'
import { toUrl } from './router.js'

let pollTimer = null
let pushClickBound = false
const seenIds = new Set()

function openTargetRoute(payload) {
  const target = (payload && payload.route) || '/plan'
  const url = toUrl(target)
  if (!url) return
  uni.navigateTo({
    url,
    fail: () => uni.reLaunch({ url }),
  })
}

export function bindNativeNotificationClick() {
  if (pushClickBound) return
  pushClickBound = true
  // #ifdef APP-PLUS
  try {
    if (typeof plus !== 'undefined' && plus.push) {
      plus.push.addEventListener('click', (msg) => {
        let payload = {}
        try {
          payload = typeof msg?.payload === 'string' ? JSON.parse(msg.payload) : (msg?.payload || {})
        } catch {}
        if (payload?.notifId) {
          markReminderRead(payload.notifId).catch(() => {})
        }
        openTargetRoute(payload)
      })
    }
  } catch {}
  // #endif
}

export function requestNotificationPermission() {
  // #ifdef APP-PLUS
  try {
    if (typeof plus !== 'undefined' && plus.os?.name === 'Android') {
      const main = plus.android.runtimeMainActivity()
      const Build = plus.android.importClass('android.os.Build')
      if (Build.VERSION.SDK_INT >= 33) {
        plus.android.requestPermissions(['android.permission.POST_NOTIFICATIONS'], () => {}, () => {})
      }
    }
  } catch {}
  // #endif
  // #ifdef H5
  try {
    if (typeof window !== 'undefined' && 'Notification' in window && window.Notification.permission === 'default') {
      window.Notification.requestPermission().catch(() => {})
    }
  } catch {}
  // #endif
}

export function firePhoneNotification(notif) {
  if (!notif) return
  const title = notif.title || '期末复习提醒'
  const body = notif.body || ''
  const payload = { ...(notif.payload || {}), notifId: notif.id }

  // Always emit in-app event so AppShell displays an interactive banner
  uni.$emit('finalprep-reminder', { ...notif, payload })

  // #ifdef APP-PLUS
  try {
    if (typeof plus !== 'undefined' && plus.push) {
      plus.push.createMessage(body, JSON.stringify(payload), {
        title,
        sound: 'system',
        cover: false,
      })
      try {
        plus.device?.vibrate?.(180)
      } catch {}
      return
    }
  } catch {}
  // #endif

  // #ifdef H5
  try {
    if (typeof window !== 'undefined' && 'Notification' in window && window.Notification.permission === 'granted') {
      const instance = new window.Notification(title, { body, icon: '/static/icon.svg' })
      instance.onclick = () => {
        window.focus()
        openTargetRoute(payload)
        instance.close()
      }
    }
  } catch {}
  // #endif
}

export async function pollPhoneRemindersOnce() {
  if (!getToken()) return []
  try {
    const res = await pollDueReminders()
    const items = res?.notifications || []
    for (const item of items) {
      if (seenIds.has(item.id)) continue
      seenIds.add(item.id)
      firePhoneNotification(item)
    }
    return items
  } catch {
    return []
  }
}

export function startPhoneReminderPoller() {
  bindNativeNotificationClick()
  if (pollTimer) return
  pollPhoneRemindersOnce()
  pollTimer = setInterval(pollPhoneRemindersOnce, 30000)
}

export function stopPhoneReminderPoller() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}
