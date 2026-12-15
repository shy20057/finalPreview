<!-- mobile/App.vue — uni-app 应用入口（全局样式 + 启动逻辑） -->
<script>
import { useAppStore } from './stores/app.js'
import { useAuthStore } from './stores/auth.js'
import {
  bindNativeNotificationClick,
  requestNotificationPermission,
  startPhoneReminderPoller,
  stopPhoneReminderPoller,
} from './utils/notifications.js'

export default {
  onLaunch() {
    bindNativeNotificationClick()
    requestNotificationPermission()
  },
  async onShow() {
    const authStore = useAuthStore()
    await authStore.init()
    if (authStore.isLoggedIn) {
      const appStore = useAppStore()
      await appStore.fetchAiConfigs().catch(() => {})
      startPhoneReminderPoller()
    } else {
      stopPhoneReminderPoller()
    }
  },
  onHide() {
    // Keep polling only while app is active; offline pushes use optional webhook
  },
}
</script>

<style>
/* #ifndef MP-WEIXIN */
@import './styles/fonts.css';
/* #endif */
@import './styles/web-elements.css';
@import './styles/app.css';
</style>
