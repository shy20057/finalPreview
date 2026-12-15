<template>
  <AppShell scrollable>
    <view class="planner-page">
      <view class="page-head">
        <view>
          <text class="page-title">期末复习计划</text>
          <text class="page-sub">倒推排期 · 错题加权 · Android 通知提醒</text>
        </view>
        <view class="head-btns">
          <view class="btn btn-secondary btn-xs" @click="go('/agent')">AI 教练</view>
          <view class="btn btn-primary btn-xs" @click="handleGenerate">
            {{ generating ? '排期中…' : '生成计划' }}
          </view>
        </view>
      </view>

      <view v-if="notice" class="notice-bar" :class="noticeError ? 'notice-error' : 'notice-ok'">
        <text>{{ notice }}</text>
      </view>

      <!-- 考试倒计时 -->
      <view v-if="courses.length" class="countdown-list">
        <view v-for="c in courses" :key="c.id" class="countdown-card card">
          <view class="row-between">
            <text class="course-title">{{ c.name }}</text>
            <text class="pill" :class="c.daysLeft <= 3 ? 'pill-danger' : 'pill-accent'">
              {{ c.daysLeft < 0 ? '已开考' : (c.daysLeft === 0 ? '今天开考' : `剩 ${c.daysLeft} 天`) }}
            </text>
          </view>
          <text class="meta-line">
            {{ c.examDate }} {{ c.examTime }} · 掌握 {{ c.mastery }}/5{{ c.wrongCount ? ` · 错题 ${c.wrongCount}` : '' }}
          </text>
          <view class="bar-track">
            <view class="bar-fill" :style="{ width: `${c.completionPercent}%` }" />
          </view>
          <view class="row-between meta-line">
            <text>已完成 {{ c.doneTasks }}/{{ c.totalTasks }}</text>
            <text>{{ c.completionPercent }}%</text>
          </view>
        </view>
      </view>

      <!-- 分栏 -->
      <view class="tabs">
        <view class="tab" :class="{ active: tab === 'today' }" @click="tab = 'today'">今日 ({{ todayDone }}/{{ todayTasks.length }})</view>
        <view class="tab" :class="{ active: tab === 'ingest' }" @click="tab = 'ingest'">发资料整理</view>
        <view class="tab" :class="{ active: tab === 'courses' }" @click="tab = 'courses'">科目 ({{ courses.length }})</view>
        <view class="tab" :class="{ active: tab === 'reminders' }" @click="openReminders">通知提醒</view>
      </view>

      <!-- Tab: 发课程表 / 期末考试表 / 考试资料自动整理 -->
      <view v-if="tab === 'ingest'" class="panel">
        <view class="card section-box">
          <text class="section-title">发课程表 / 考试表 / 复习资料</text>
          <text class="meta-line">直接粘贴教务/群通知文字，或选手机相册截图/拍照，系统会自动整理并安排复习计划。</text>

          <view class="field">
            <text class="field-label">资料类型</text>
            <picker mode="selector" :range="ingestKindLabels" :value="ingestKindIdx" @change="e => ingestKindIdx = Number(e.detail.value)">
              <view class="field-input">{{ ingestKindLabels[ingestKindIdx] }}</view>
            </picker>
          </view>

          <view class="field">
            <text class="field-label">所属科目（考试资料可选填）</text>
            <input v-model="ingestCourseName" class="field-input" placeholder="例如：操作系统（可留空自动识别）" />
          </view>

          <view class="field">
            <text class="field-label">粘贴课表 / 考试表 / 复习大纲文本</text>
            <textarea
              v-model="ingestText"
              class="field-textarea"
              placeholder="示例：&#10;操作系统 2026-12-28 09:00 考场A201&#10;或：周一 1-2节 操作系统 教101"
            />
          </view>

          <view class="head-btns">
            <view class="btn btn-primary" @click="submitIngestText">
              {{ ingesting ? '整理中…' : '自动整理并排期' }}
            </view>
            <view class="btn btn-secondary" @click="pickAndUploadImage">
              选图/拍照识别
            </view>
          </view>

          <view v-if="lastIngestSummary" class="ingest-box">
            <text class="bold-text">整理结果：</text>
            <text class="task-desc">{{ lastIngestSummary }}</text>
          </view>
        </view>

        <view class="card section-box">
          <view class="row-between">
            <text class="section-title">已导入课表（{{ timetable.length }} 节）</text>
            <view v-if="timetable.length" class="btn btn-danger btn-xs" @click="clearAllTimetable">清空</view>
          </view>
          <view v-if="!timetable.length" class="empty-text">暂无课表。导入后会自动避开满课日安排复习。</view>
          <view v-for="b in timetable" :key="b.id" class="course-row">
            <view class="course-row-info">
              <text class="bold-text">{{ weekdayLabel(b.weekday) }} · {{ b.courseName }}</text>
              <text class="meta-line">{{ b.startTime }} - {{ b.endTime }}{{ b.location ? ` · ${b.location}` : '' }}</text>
            </view>
            <view class="btn btn-danger btn-xs" @click="removeBlock(b.id)">删</view>
          </view>
        </view>

        <view v-if="materials.length" class="card section-box">
          <text class="section-title">已整理资料（{{ materials.length }}）</text>
          <view v-for="m in materials" :key="m.id" class="log-item">
            <text class="bold-text">{{ m.courseName || m.filename }}</text>
            <text v-if="m.extractedTopics && m.extractedTopics.length" class="task-desc">考点：{{ m.extractedTopics.join(' / ') }}</text>
            <text class="meta-line">{{ m.materialType }} · {{ m.filename }}</text>
          </view>
        </view>
      </view>

      <!-- Tab 1: 今日任务 -->
      <view v-if="tab === 'today'" class="panel">
        <view v-if="overdueTasks.length" class="card overdue-card">
          <view>
            <text class="bold-text">有 {{ overdueTasks.length }} 项逾期任务</text>
            <text class="meta-line">可一键按优先级平滑重排进后续缓冲时段</text>
          </view>
          <view class="btn btn-primary btn-xs" @click="handleRebalance">一键重排</view>
        </view>

        <view class="card section-box">
          <view class="row-between">
            <text class="section-title">今日任务（{{ today || '今天' }}）</text>
            <text class="meta-line">{{ todayTasks.length ? Math.round(todayDone / todayTasks.length * 100) : 0 }}%</text>
          </view>

          <view v-if="!todayTasks.length" class="empty-text">
            <text v-if="!courses.length">先切到「科目」添加期末考试，再点「生成计划」。</text>
            <text v-else>今天暂无待办任务，可点右上角「生成计划」或找 AI 教练安排。</text>
          </view>

          <view v-for="t in todayTasks" :key="t.id" class="task-card" :class="{ 'task-done': t.status === 'done' }">
            <view class="task-check" @click="toggleTask(t)">
              <text>{{ t.status === 'done' ? '✓' : '' }}</text>
            </view>
            <view class="task-info" @click="toggleTask(t)">
              <view class="task-head">
                <text class="type-chip">{{ taskTypeLabel(t.taskType) }}</text>
                <text class="task-name">{{ t.title }}</text>
              </view>
              <text v-if="t.description" class="task-desc">{{ t.description }}</text>
              <text class="meta-line">预计 {{ t.plannedMinutes }} 分钟</text>
            </view>
            <view v-if="t.bankId" class="btn btn-secondary btn-xs" @click="go(`/quiz/${t.bankId}`)">刷题</view>
          </view>
        </view>

        <view v-if="upcomingTasks.length" class="card section-box">
          <text class="section-title">后续日程（前 10 项）</text>
          <view v-for="t in upcomingTasks.slice(0, 10)" :key="t.id" class="upcoming-item">
            <text class="upcoming-date">{{ t.taskDate }}</text>
            <text class="type-chip">{{ taskTypeLabel(t.taskType) }}</text>
            <text class="upcoming-name">{{ t.title }}</text>
          </view>
        </view>
      </view>

      <!-- Tab 2: 考试科目 -->
      <view v-if="tab === 'courses'" class="panel">
        <view class="card section-box">
          <text class="section-title">添加期末考试科目</text>
          <view class="field">
            <text class="field-label">科目名称</text>
            <input v-model="courseForm.name" class="field-input" placeholder="例如：操作系统" />
          </view>
          <view class="field">
            <text class="field-label">考试日期 (YYYY-MM-DD)</text>
            <picker mode="date" :value="courseForm.examDate" @change="e => courseForm.examDate = e.detail.value">
              <view class="field-input">{{ courseForm.examDate }}</view>
            </picker>
          </view>
          <view class="field-row">
            <view class="field half">
              <text class="field-label">开考时间</text>
              <picker mode="time" :value="courseForm.examTime" @change="e => courseForm.examTime = e.detail.value">
                <view class="field-input">{{ courseForm.examTime }}</view>
              </picker>
            </view>
            <view class="field half">
              <text class="field-label">掌握度 (1弱-5强)</text>
              <picker mode="selector" :range="[1, 2, 3, 4, 5]" :value="courseForm.mastery - 1" @change="e => courseForm.mastery = Number(e.detail.value) + 1">
                <view class="field-input">{{ courseForm.mastery }} / 5</view>
              </picker>
            </view>
          </view>
          <view class="field">
            <text class="field-label">关联题库（自动读取错题数）</text>
            <picker mode="selector" :range="bankLabels" :value="selectedBankIdx" @change="onBankPick">
              <view class="field-input">{{ bankLabels[selectedBankIdx] || '不关联题库' }}</view>
            </picker>
          </view>
          <view class="field">
            <text class="field-label">章节/考点（逗号分隔，可留空）</text>
            <input v-model="courseForm.topicsText" class="field-input" placeholder="进程调度, 死锁, 内存分页" />
          </view>
          <view class="btn btn-primary" @click="submitCourse">添加科目</view>
        </view>

        <view v-if="courses.length" class="card section-box">
          <text class="section-title">已录入科目</text>
          <view v-for="c in courses" :key="c.id" class="course-row">
            <view class="course-row-info">
              <text class="bold-text">{{ c.name }}</text>
              <text class="meta-line">{{ c.examDate }} {{ c.examTime }} · 掌握 {{ c.mastery }}/5{{ c.bankName ? ` · ${c.bankName}` : '' }}</text>
            </view>
            <view class="btn btn-danger btn-xs" @click="removeCourse(c.id)">删除</view>
          </view>
        </view>
      </view>

      <!-- Tab 3: Android 手机通知策略 -->
      <view v-if="tab === 'reminders'" class="panel">
        <view class="card section-box">
          <view class="row-between">
            <text class="section-title">Android 手机通知策略</text>
            <view class="btn btn-primary btn-xs" @click="handleTestNotif">测试手机通知</view>
          </view>
          <text class="meta-line">
            App 运行期间会自动轮询并弹出 Android 系统通知栏消息；如需 App 彻底关闭后也收到推送，可填免费的 ntfy.sh 频道地址。
          </text>

          <view class="field-row">
            <view class="field half">
              <text class="field-label">每日复习小时</text>
              <input v-model="settingsForm.dailyHours" type="digit" class="field-input" />
            </view>
            <view class="field half">
              <text class="field-label">单日提醒上限</text>
              <input v-model="settingsForm.maxPerDay" type="number" class="field-input" />
            </view>
          </view>

          <view class="field-row">
            <view class="field half">
              <text class="field-label">晨间简报</text>
              <picker mode="time" :value="settingsForm.morningTime" @change="e => settingsForm.morningTime = e.detail.value">
                <view class="field-input">{{ settingsForm.morningTime }}</view>
              </picker>
            </view>
            <view class="field half">
              <text class="field-label">主力复习时段</text>
              <picker mode="time" :value="settingsForm.focusTime" @change="e => settingsForm.focusTime = e.detail.value">
                <view class="field-input">{{ settingsForm.focusTime }}</view>
              </picker>
            </view>
          </view>

          <view class="field-row">
            <view class="field half">
              <text class="field-label">免打扰开始</text>
              <picker mode="time" :value="settingsForm.quietStart" @change="e => settingsForm.quietStart = e.detail.value">
                <view class="field-input">{{ settingsForm.quietStart }}</view>
              </picker>
            </view>
            <view class="field half">
              <text class="field-label">免打扰结束</text>
              <picker mode="time" :value="settingsForm.quietEnd" @change="e => settingsForm.quietEnd = e.detail.value">
                <view class="field-input">{{ settingsForm.quietEnd }}</view>
              </picker>
            </view>
          </view>

          <view class="field">
            <text class="field-label">离线推送 Webhook（可选，如 https://ntfy.sh/你的频道）</text>
            <input v-model="settingsForm.pushWebhookUrl" class="field-input" placeholder="https://ntfy.sh/finalprep-xxx" />
          </view>

          <view class="head-btns">
            <view class="btn btn-primary" @click="saveSettings">保存策略</view>
            <view class="btn btn-secondary" @click="askPermission">申请通知权限</view>
          </view>
        </view>

        <view class="card section-box">
          <text class="section-title">通知触发记录</text>
          <view v-if="!logs.length" class="empty-text">暂无记录，点上方「测试手机通知」试一下吧。</view>
          <view v-for="log in logs" :key="log.id" class="log-item">
            <text class="bold-text">{{ log.title }}</text>
            <text class="task-desc">{{ log.body }}</text>
            <text class="meta-line">{{ log.ruleType }} · {{ log.status }}</text>
          </view>
        </view>
      </view>
    </view>
  </AppShell>
</template>

<script setup>
import { ref, computed } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import AppShell from '../../components/AppShell.vue'
import * as api from '../../utils/api.js'
import { useRouter, guardAuth } from '../../utils/router.js'
import { pollPhoneRemindersOnce, requestNotificationPermission } from '../../utils/notifications.js'

const router = useRouter()
const tab = ref('today')
const today = ref('')
const courses = ref([])
const todayTasks = ref([])
const overdueTasks = ref([])
const upcomingTasks = ref([])
const banks = ref([])
const timetable = ref([])
const materials = ref([])
const logs = ref([])
const generating = ref(false)
const ingesting = ref(false)
const ingestKindValues = ['auto', 'timetable', 'exam_schedule', 'exam_material']
const ingestKindLabels = ['智能自动识别', '课程表', '期末考试表', '考试资料/大纲']
const ingestKindIdx = ref(0)
const ingestCourseName = ref('')
const ingestText = ref('')
const lastIngestSummary = ref('')
const notice = ref('')
const noticeError = ref(false)

function defaultDate() {
  return new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10)
}

const courseForm = ref({
  name: '',
  examDate: defaultDate(),
  examTime: '09:00',
  mastery: 3,
  bankId: null,
  topicsText: '',
})

const selectedBankIdx = ref(0)
const bankLabels = computed(() => ['不关联题库', ...banks.value.map(b => b.name)])

const settingsForm = ref({
  enabled: true,
  dailyHours: '4',
  morningTime: '08:00',
  focusTime: '19:30',
  leadMinutes: 20,
  quietStart: '23:00',
  quietEnd: '07:30',
  maxPerDay: '3',
  pushWebhookUrl: '',
})

const todayDone = computed(() => todayTasks.value.filter(t => t.status === 'done').length)

function go(path) {
  router.push(path)
}

function showMsg(msg, isErr = false) {
  notice.value = msg
  noticeError.value = isErr
}

function taskTypeLabel(type) {
  return { new: '首轮', review: '巩固', mistakes: '错题', mock: '模拟', eve: '考前' }[type] || '复习'
}

function weekdayLabel(wd) {
  return ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'][Number(wd)] || `周${wd}`
}

async function submitIngestText() {
  if (!ingestText.value.trim()) {
    showMsg('请先粘贴课程表、期末考试表或考试资料文本', true)
    return
  }
  ingesting.value = true
  try {
    const res = await api.ingestStudyText({
      kind: ingestKindValues[ingestKindIdx.value],
      courseName: ingestCourseName.value.trim(),
      text: ingestText.value,
      autoPlan: true,
      saveNote: true,
    })
    lastIngestSummary.value = res.summary || '整理完成'
    ingestText.value = ''
    await refresh()
    showMsg('自动整理并排期完成！')
  } catch (e) {
    showMsg(e.message || '整理失败', true)
  } finally {
    ingesting.value = false
  }
}

function pickAndUploadImage() {
  uni.chooseImage({
    count: 1,
    sizeType: ['compressed'],
    sourceType: ['album', 'camera'],
    success: async (chooseRes) => {
      const filePath = chooseRes.tempFilePaths?.[0]
      if (!filePath) return
      ingesting.value = true
      try {
        const res = await api.ingestStudyFile(filePath, {
          kind: ingestKindValues[ingestKindIdx.value],
          courseName: ingestCourseName.value.trim(),
          text: ingestText.value,
          autoPlan: true,
          saveNote: true,
        })
        lastIngestSummary.value = res.summary || '图片识别整理完成'
        await refresh()
        showMsg('截图识别并自动排期完成！')
      } catch (e) {
        showMsg(e.message || '图片识别失败', true)
      } finally {
        ingesting.value = false
      }
    },
  })
}

async function removeBlock(id) {
  try {
    await api.deleteTimetableBlock(id)
    await refresh()
  } catch {}
}

async function clearAllTimetable() {
  try {
    await api.clearTimetable()
    await refresh()
    showMsg('已清空课表')
  } catch {}
}

function onBankPick(e) {
  const idx = Number(e.detail.value)
  selectedBankIdx.value = idx
  courseForm.value.bankId = idx === 0 ? null : (banks.value[idx - 1]?.id ?? null)
}

async function refresh() {
  try {
    const [overview, bankList] = await Promise.all([
      api.getPlannerOverview(),
      api.loadBanks().catch(() => []),
    ])
    today.value = overview.today || ''
    courses.value = overview.courses || []
    todayTasks.value = overview.todayTasks || []
    overdueTasks.value = overview.overdueTasks || []
    upcomingTasks.value = overview.upcomingTasks || []
    timetable.value = overview.timetable || []
    materials.value = overview.materials || []
    banks.value = bankList || []
    if (overview.settings) {
      settingsForm.value = {
        ...overview.settings,
        dailyHours: String(overview.settings.dailyHours ?? 4),
        maxPerDay: String(overview.settings.maxPerDay ?? 3),
      }
    }
  } catch (e) {
    showMsg(e.message || '加载失败', true)
  }
}

async function submitCourse() {
  if (!courseForm.value.name.trim()) {
    showMsg('请填写科目名称', true)
    return
  }
  try {
    await api.createExamCourse({
      name: courseForm.value.name.trim(),
      examDate: courseForm.value.examDate,
      examTime: courseForm.value.examTime,
      mastery: courseForm.value.mastery,
      bankId: courseForm.value.bankId,
      topics: courseForm.value.topicsText,
    })
    courseForm.value = { name: '', examDate: defaultDate(), examTime: '09:00', mastery: 3, bankId: null, topicsText: '' }
    selectedBankIdx.value = 0
    await refresh()
    showMsg('科目已添加，可点右上角「生成计划」')
  } catch (e) {
    showMsg(e.message || '添加失败', true)
  }
}

async function removeCourse(id) {
  try {
    await api.deleteExamCourse(id)
    await refresh()
    showMsg('科目已删除')
  } catch (e) {
    showMsg(e.message || '删除失败', true)
  }
}

async function handleGenerate() {
  if (!courses.value.length) {
    tab.value = 'courses'
    showMsg('请先添加至少一门期末考试科目', true)
    return
  }
  generating.value = true
  try {
    const res = await api.generateStudyPlan({ dailyHours: Number(settingsForm.value.dailyHours || 4) })
    tab.value = 'today'
    await refresh()
    showMsg(`已生成 ${res.createdCount} 项科学复习任务（每日 ${res.dailyBudgetMinutes} 分钟 + 缓冲）`)
  } catch (e) {
    showMsg(e.message || '生成失败', true)
  } finally {
    generating.value = false
  }
}

async function handleRebalance() {
  try {
    const res = await api.rebalanceStudyPlan()
    await refresh()
    showMsg(`已平滑重排 ${res.movedCount} 项逾期任务`)
  } catch (e) {
    showMsg(e.message || '重排失败', true)
  }
}

async function toggleTask(task) {
  const nextStatus = task.status === 'done' ? 'pending' : 'done'
  try {
    await api.updateStudyTask(task.id, { status: nextStatus })
    await refresh()
  } catch (e) {
    showMsg(e.message || '更新失败', true)
  }
}

async function openReminders() {
  tab.value = 'reminders'
  try {
    logs.value = await api.getReminderLogs(30)
  } catch {}
}

async function saveSettings() {
  try {
    await api.updateReminderSettings({
      ...settingsForm.value,
      dailyHours: Number(settingsForm.value.dailyHours || 4),
      maxPerDay: Number(settingsForm.value.maxPerDay || 3),
    })
    showMsg('手机通知策略已保存')
  } catch (e) {
    showMsg(e.message || '保存失败', true)
  }
}

function askPermission() {
  requestNotificationPermission()
  uni.showToast({ title: '已发起通知权限请求', icon: 'none' })
}

async function handleTestNotif() {
  try {
    await api.triggerTestReminder()
    await pollPhoneRemindersOnce()
    logs.value = await api.getReminderLogs(30)
    showMsg('测试通知已发送，请查看手机通知栏或顶部提醒横幅')
  } catch (e) {
    showMsg(e.message || '测试通知发送失败', true)
  }
}

onShow(async () => {
  if (!(await guardAuth())) return
  await refresh()
})
</script>

<style scoped>
.planner-page { display: flex; flex-direction: column; gap: 14px; padding-bottom: 24px; }
.page-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.page-title { display: block; font-size: 20px; font-weight: 700; color: var(--text-primary); }
.page-sub { display: block; font-size: 12px; color: var(--text-muted); margin-top: 2px; }
.head-btns { display: flex; gap: 8px; }
.notice-bar { padding: 10px 12px; border-radius: 10px; font-size: 13px; }
.notice-ok { background: var(--accent-soft); color: var(--accent-primary); border: 1px solid var(--accent-border); }
.notice-error { background: var(--error-soft); color: var(--error); border: 1px solid var(--error-border); }
.countdown-list { display: flex; flex-direction: column; gap: 10px; }
.countdown-card { padding: 12px; display: flex; flex-direction: column; gap: 6px; }
.row-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.course-title { font-size: 15px; font-weight: 600; color: var(--text-primary); }
.pill { padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
.pill-accent { background: var(--accent-soft); color: var(--accent-primary); }
.pill-danger { background: rgba(244, 63, 94, 0.16); color: #fb7185; }
.meta-line { font-size: 12px; color: var(--text-muted); }
.bar-track { height: 6px; border-radius: 999px; background: var(--bg-surface-raised); overflow: hidden; }
.bar-fill { height: 100%; background: var(--accent-gradient); }
.tabs { display: flex; gap: 8px; }
.tab { flex: 1; text-align: center; padding: 8px 6px; border-radius: 10px; font-size: 13px; color: var(--text-secondary); background: var(--bg-surface); border: 1px solid var(--border-color); }
.tab.active { color: var(--accent-primary); background: var(--accent-soft); border-color: var(--accent-border); font-weight: 600; }
.panel { display: flex; flex-direction: column; gap: 12px; }
.overdue-card { padding: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; background: var(--warning-soft); border-color: var(--warning-border); }
.section-box { padding: 14px; display: flex; flex-direction: column; gap: 10px; }
.section-title { font-size: 15px; font-weight: 600; color: var(--text-primary); }
.empty-text { font-size: 13px; color: var(--text-muted); padding: 10px 0; text-align: center; }
.task-card { display: flex; align-items: flex-start; gap: 10px; padding: 10px; border-radius: 10px; background: var(--bg-surface); border: 1px solid var(--border-color); }
.task-done { opacity: 0.55; }
.task-check { width: 22px; height: 22px; border-radius: 6px; border: 2px solid var(--accent-primary); display: flex; align-items: center; justify-content: center; color: var(--accent-primary); font-weight: 700; flex-shrink: 0; margin-top: 2px; }
.task-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.task-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.type-chip { padding: 1px 6px; border-radius: 999px; font-size: 11px; background: var(--accent-soft); color: var(--accent-primary); }
.task-name { font-size: 14px; font-weight: 600; color: var(--text-primary); }
.task-desc { font-size: 12px; color: var(--text-secondary); line-height: 1.45; }
.upcoming-item { display: flex; align-items: center; gap: 6px; font-size: 13px; padding: 4px 0; border-top: 1px dashed var(--border-color); }
.upcoming-date { color: var(--accent-primary); font-size: 12px; flex-shrink: 0; }
.upcoming-name { flex: 1; color: var(--text-primary); }
.field { display: flex; flex-direction: column; gap: 4px; }
.field-row { display: flex; gap: 8px; }
.half { flex: 1; min-width: 0; }
.field-label { font-size: 12px; color: var(--text-secondary); }
.field-input { padding: 9px 10px; border-radius: 8px; border: 1px solid var(--border-color); background: var(--bg-surface); color: var(--text-primary); font-size: 14px; }
.field-textarea { width: 100%; box-sizing: border-box; min-height: 96px; padding: 9px 10px; border-radius: 8px; border: 1px solid var(--border-color); background: var(--bg-surface); color: var(--text-primary); font-size: 14px; }
.ingest-box { padding: 10px; border-radius: 8px; background: var(--bg-surface); border: 1px solid var(--accent-border); display: flex; flex-direction: column; gap: 4px; }
.course-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 8px; background: var(--bg-surface); border: 1px solid var(--border-color); }
.course-row-info { display: flex; flex-direction: column; gap: 2px; }
.bold-text { font-size: 14px; font-weight: 600; color: var(--text-primary); }
.log-item { padding: 8px 10px; border-radius: 8px; background: var(--bg-surface); border: 1px solid var(--border-color); display: flex; flex-direction: column; gap: 3px; }
.btn-xs { padding: 5px 10px; font-size: 12px; border-radius: 8px; }
</style>
