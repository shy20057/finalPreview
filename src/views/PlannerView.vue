<template>
  <div class="planner-view">
    <header class="planner-header">
      <div>
        <h1 class="planner-title">期末复习计划与提醒</h1>
        <p class="text-muted text-sm">
          倒推排期 · 80% 容量留缓冲 · 错题本加权 · 智能时机手机/桌面通知
        </p>
      </div>
      <div class="header-actions">
        <router-link to="/agent" class="btn btn-secondary btn-sm">问 AI 教练调计划</router-link>
        <button class="btn btn-primary btn-sm" :disabled="busy || !planner.courses.length" @click="handleGenerate">
          {{ generating ? '排期中…' : '一键生成科学计划' }}
        </button>
      </div>
    </header>

    <div v-if="notice" class="planner-banner" :class="noticeType === 'error' ? 'banner-error' : 'banner-ok'">
      <span>{{ notice }}</span>
      <button class="banner-close" @click="notice = ''">×</button>
    </div>

    <!-- 考试倒计时横条 -->
    <section v-if="planner.courses.length" class="countdown-strip">
      <div v-for="c in planner.courses" :key="c.id" class="countdown-card card">
        <div class="countdown-top">
          <span class="course-name">{{ c.name }}</span>
          <span class="badge" :class="c.daysLeft <= 3 ? 'badge-danger' : 'badge-accent'">
            {{ c.daysLeft < 0 ? '已开考' : (c.daysLeft === 0 ? '今天开考' : `剩 ${c.daysLeft} 天`) }}
          </span>
        </div>
        <div class="countdown-meta text-xs text-muted">
          <span>{{ c.examDate }} {{ c.examTime }}</span>
          <span>学分 {{ c.credit }} · 掌握度 {{ c.mastery }}/5</span>
          <span v-if="c.wrongCount > 0" class="text-warning">错题 {{ c.wrongCount }} 题</span>
        </div>
        <div class="progress-bar">
          <div class="progress-fill" :style="{ width: `${c.completionPercent}%` }"></div>
        </div>
        <div class="progress-label text-xs text-muted">
          <span>已完成 {{ c.doneTasks }}/{{ c.totalTasks }} 项</span>
          <span>{{ c.completionPercent }}%</span>
        </div>
      </div>
    </section>

    <!-- 标签切换 -->
    <nav class="planner-tabs">
      <button class="tab-btn" :class="{ active: activeTab === 'today' }" @click="activeTab = 'today'">
        今日计划 ({{ planner.todayDoneCount }}/{{ planner.todayTasks.length }})
      </button>
      <button class="tab-btn" :class="{ active: activeTab === 'ingest' }" @click="activeTab = 'ingest'">
        发资料自动整理
      </button>
      <button class="tab-btn" :class="{ active: activeTab === 'courses' }" @click="activeTab = 'courses'">
        考试科目 ({{ planner.courses.length }})
      </button>
      <button class="tab-btn" :class="{ active: activeTab === 'reminders' }" @click="openRemindersTab">
        手机通知策略
      </button>
    </nav>

    <!-- Tab: 发课程表 / 期末考试表 / 考试资料自动整理 -->
    <section v-if="activeTab === 'ingest'" class="tab-panel">
      <form class="card section-card" @submit.prevent="submitIngest">
        <div class="section-head">
          <h2>一键投喂：课程表 / 期末考试表 / 考试资料</h2>
          <span class="text-xs text-muted">支持 .xlsx / .docx / .pdf / .txt / .md / .csv / 截图 或直接粘贴文本</span>
        </div>

        <div class="form-grid">
          <label class="field">
            <span>资料类型</span>
            <select v-model="ingestForm.kind" class="input">
              <option value="auto">智能自动识别</option>
              <option value="timetable">课程表（自动避开满课日）</option>
              <option value="exam_schedule">期末考试表（自动建科+关联错题）</option>
              <option value="exam_material">考试资料/大纲（提炼考点+生成笔记）</option>
            </select>
          </label>
          <label class="field">
            <span>所属科目（考试资料时可选填）</span>
            <input v-model="ingestForm.courseName" class="input" placeholder="例如：操作系统（留空自动从文件名/内容提取）" />
          </label>
          <label class="field">
            <span>上传文件（支持 ZIP / PDF / PPTX / DOCX / XLSX / 文本 / 截图）</span>
            <input type="file" class="input" accept=".zip,.pdf,.pptx,.docx,.xlsx,.txt,.md,.csv,.tsv,.json,.html,.png,.jpg,.jpeg,.webp" @change="onIngestFileChange" />
          </label>
        </div>

        <label class="field">
          <span>或直接粘贴文本（如教务系统复制的课表、微信群期末考试通知、考试复习提纲）</span>
          <textarea
            v-model="ingestForm.text"
            class="input"
            rows="5"
            placeholder="示例（期末考试表）：&#10;操作系统 2026-12-28 09:00 考场A201 4学分&#10;计算机网络 12月30日 下午14:00 考场B305&#10;&#10;示例（课程表）：&#10;周一 1-2节 操作系统 教101&#10;周三 14:00-15:40 计算机网络 教204"
          ></textarea>
        </label>

        <div class="ingest-options">
          <label class="check-inline">
            <input type="checkbox" v-model="ingestForm.autoPlan" />
            <span>整理后自动按课程表空闲时长重排期末复习计划</span>
          </label>
          <label class="check-inline">
            <input type="checkbox" v-model="ingestForm.saveNote" />
            <span>考试资料同步保存为「笔记」重点讲义</span>
          </label>
        </div>

        <div class="form-actions">
          <button type="submit" class="btn btn-primary btn-sm" :disabled="ingesting">
            {{ ingesting ? '正在整理并排期…' : '一键自动整理并安排' }}
          </button>
        </div>

        <div v-if="lastIngestSummary" class="ingest-result">
          <strong>整理完成：</strong>
          <pre class="ingest-summary-pre">{{ lastIngestSummary }}</pre>
        </div>
      </form>

      <div class="card section-card">
        <div class="section-head">
          <h2>已导入每周课程表（{{ planner.timetable.length }} 节）</h2>
          <button v-if="planner.timetable.length" class="btn btn-danger btn-xs" @click="planner.clearAllTimetable()">清空课表</button>
        </div>
        <div v-if="!planner.timetable.length" class="text-sm text-muted">
          尚未导入课程表。导入后，系统会自动在满课日减少复习任务量、把重点攻坚挪到空课日。
        </div>
        <div v-else class="course-list">
          <div v-for="b in planner.timetable" :key="b.id" class="course-row">
            <div class="course-row-title">
              <span class="badge badge-accent">{{ weekdayLabel(b.weekday) }}</span>
              <strong>{{ b.courseName }}</strong>
              <span class="text-xs text-muted">{{ b.startTime }} - {{ b.endTime }}</span>
              <span v-if="b.location" class="text-xs text-muted">@ {{ b.location }}</span>
            </div>
            <button class="btn btn-ghost btn-xs" @click="planner.removeTimetableBlock(b.id)">删</button>
          </div>
        </div>
      </div>

      <div v-if="planner.materials.length" class="card section-card">
        <h2>已整理资料库（{{ planner.materials.length }}）</h2>
        <div class="course-list">
          <div v-for="m in planner.materials" :key="m.id" class="course-row">
            <div class="course-row-main">
              <div class="course-row-title">
                <span class="badge badge-accent">{{ materialTypeLabel(m.materialType) }}</span>
                <strong>{{ m.courseName || m.filename }}</strong>
                <span class="text-xs text-muted">{{ m.filename }}</span>
              </div>
              <div v-if="m.extractedTopics?.length" class="text-xs text-muted">
                提炼考点：{{ m.extractedTopics.join(' / ') }}
              </div>
            </div>
            <button class="btn btn-ghost btn-xs" @click="planner.removeMaterial(m.id)">删</button>
          </div>
        </div>
      </div>
    </section>

    <!-- Tab 1: 今日复习 & 未来日程 -->
    <section v-if="activeTab === 'today'" class="tab-panel">
      <div v-if="planner.overdueTasks.length" class="overdue-bar card">
        <div>
          <strong>有 {{ planner.overdueTasks.length }} 项逾期未打卡任务</strong>
          <p class="text-xs text-muted">系统不会让你背负“欠债山”，可一键按优先级平滑吸收进后续 20% 缓冲时段。</p>
        </div>
        <button class="btn btn-primary btn-sm" :disabled="busy" @click="handleRebalance">
          {{ rebalancing ? '重排中…' : '一键平滑重排' }}
        </button>
      </div>

      <div class="card section-card">
        <div class="section-head">
          <h2>今日复习清单（{{ planner.today || '今天' }}）</h2>
          <span class="text-sm text-muted">完成进度 {{ planner.todayProgress }}%</span>
        </div>

        <div v-if="!planner.todayTasks.length" class="empty-block text-muted">
          <p v-if="!planner.courses.length">还没有添加期末考试科目，先切到「考试科目」录入课程吧。</p>
          <p v-else>今天暂无待办任务，可点击右上角「一键生成科学计划」或让 AI 教练为你排期。</p>
        </div>

        <div v-else class="task-list">
          <div
            v-for="task in planner.todayTasks"
            :key="task.id"
            class="task-item"
            :class="{ done: task.status === 'done' }"
          >
            <input
              type="checkbox"
              class="task-check"
              :checked="task.status === 'done'"
              @change="planner.toggleTaskStatus(task)"
            />
            <div class="task-main">
              <div class="task-title-row">
                <span class="task-type-tag" :class="`type-${task.taskType}`">{{ taskTypeLabel(task.taskType) }}</span>
                <span class="task-title">{{ task.title }}</span>
                <span class="task-mins text-xs text-muted">{{ task.plannedMinutes }} 分钟</span>
              </div>
              <p v-if="task.description" class="task-desc text-xs text-muted">{{ task.description }}</p>
            </div>
            <div class="task-actions">
              <router-link
                v-if="task.bankId"
                :to="`/quiz/${task.bankId}`"
                class="btn btn-secondary btn-xs"
              >去刷题</router-link>
              <button class="btn btn-ghost btn-xs" @click="planner.removeTask(task.id)">删</button>
            </div>
          </div>
        </div>
      </div>

      <div v-if="upcomingGrouped.length" class="card section-card">
        <div class="section-head">
          <h2>后续日程预览</h2>
          <span class="text-xs text-muted">含艾宾浩斯 D+1 / D+3 / D+7 间隔巩固与考前轻复盘</span>
        </div>
        <div v-for="group in upcomingGrouped" :key="group.date" class="day-group">
          <div class="day-group-title">{{ group.date }}（共 {{ group.totalMinutes }} 分钟）</div>
          <div v-for="task in group.items" :key="task.id" class="upcoming-row">
            <span class="task-type-tag" :class="`type-${task.taskType}`">{{ taskTypeLabel(task.taskType) }}</span>
            <span class="upcoming-title">{{ task.title }}</span>
            <span class="text-xs text-muted">{{ task.plannedMinutes }}m</span>
          </div>
        </div>
      </div>
    </section>

    <!-- Tab 2: 考试科目管理 -->
    <section v-if="activeTab === 'courses'" class="tab-panel">
      <form class="card section-card course-form" @submit.prevent="submitCourse">
        <h2>{{ editingCourseId ? '编辑期末科目' : '添加期末考试科目' }}</h2>
        <div class="form-grid">
          <label class="field">
            <span>科目名称 *</span>
            <input v-model="courseForm.name" class="input" required placeholder="例如：操作系统 / 高等数学" />
          </label>
          <label class="field">
            <span>考试日期 *</span>
            <input v-model="courseForm.examDate" type="date" class="input" required />
          </label>
          <label class="field">
            <span>开考时间</span>
            <input v-model="courseForm.examTime" type="time" class="input" />
          </label>
          <label class="field">
            <span>学分 / 权重</span>
            <input v-model.number="courseForm.credit" type="number" step="0.5" min="0.5" max="15" class="input" />
          </label>
          <label class="field">
            <span>当前掌握度（1 最弱 ~ 5 熟练）</span>
            <select v-model.number="courseForm.mastery" class="input">
              <option :value="1">1 - 几乎没学（最高优先）</option>
              <option :value="2">2 - 比较薄弱</option>
              <option :value="3">3 - 一般掌握</option>
              <option :value="4">4 - 较熟练</option>
              <option :value="5">5 - 很稳（轻度保持）</option>
            </select>
          </label>
          <label class="field">
            <span>关联已有题库（自动读取错题数）</span>
            <select v-model="courseForm.bankId" class="input">
              <option value="">不关联题库</option>
              <option v-for="b in bankStore.allBanks" :key="b.id" :value="b.id">
                {{ b.name }}{{ b.subject ? ` (${b.subject})` : '' }}
              </option>
            </select>
          </label>
        </div>
        <label class="field">
          <span>核心章节 / 考点（逗号或换行分隔，留空则自动拆解三轮考点）</span>
          <textarea
            v-model="courseForm.topicsText"
            class="input"
            rows="2"
            placeholder="例如：进程调度, 死锁与银行家算法, 内存分页, 文件系统"
          ></textarea>
        </label>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary btn-sm" :disabled="busy">
            {{ editingCourseId ? '保存修改' : '添加科目' }}
          </button>
          <button v-if="editingCourseId" type="button" class="btn btn-secondary btn-sm" @click="resetCourseForm">
            取消编辑
          </button>
        </div>
      </form>

      <div v-if="planner.courses.length" class="card section-card">
        <h2>已录入科目</h2>
        <div class="course-list">
          <div v-for="c in planner.courses" :key="c.id" class="course-row">
            <div class="course-row-main">
              <div class="course-row-title">
                <strong>{{ c.name }}</strong>
                <span class="text-xs text-muted">{{ c.examDate }} {{ c.examTime }}</span>
                <span v-if="c.bankName" class="badge badge-accent">题库：{{ c.bankName }}</span>
                <span v-if="c.wrongCount > 0" class="badge badge-warning">错题 {{ c.wrongCount }}</span>
              </div>
              <div class="text-xs text-muted">
                学分 {{ c.credit }} · 掌握度 {{ c.mastery }}/5 · 考点：{{ c.topics.length ? c.topics.join(' / ') : '自动三轮' }}
              </div>
            </div>
            <div class="course-row-actions">
              <button class="btn btn-secondary btn-xs" @click="startEditCourse(c)">编辑</button>
              <button class="btn btn-danger btn-xs" @click="handleDeleteCourse(c.id)">删除</button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- Tab 3: 手机通知策略 & 提醒日志 -->
    <section v-if="activeTab === 'reminders'" class="tab-panel">
      <form class="card section-card" @submit.prevent="saveReminderConfig">
        <div class="section-head">
          <h2>智能时机通知策略</h2>
          <div class="header-actions">
            <button type="button" class="btn btn-secondary btn-xs" @click="enableBrowserNotif">
              开启系统通知权限（{{ notifPermLabel }}）
            </button>
            <button type="button" class="btn btn-primary btn-xs" :disabled="busy" @click="handleTestReminder">
              发送测试通知
            </button>
          </div>
        </div>

        <p class="text-xs text-muted" style="margin-bottom: 0.75rem;">
          纯手机单机模式下，保存策略或生成计划后会自动写入 Android 系统本地闹钟，<strong>无需连接电脑、断网和退出后台也能按时弹出系统通知栏提醒</strong>。
        </p>

        <div class="form-grid">
          <label class="field">
            <span>启用智能提醒</span>
            <select v-model="settingsForm.enabled" class="input">
              <option :value="true">开启</option>
              <option :value="false">暂停</option>
            </select>
          </label>
          <label class="field">
            <span>每日可用复习时长（小时，排期按 80% 算）</span>
            <input v-model.number="settingsForm.dailyHours" type="number" step="0.5" min="0.5" max="14" class="input" />
          </label>
          <label class="field">
            <span>晨间简报时间</span>
            <input v-model="settingsForm.morningTime" type="time" class="input" />
          </label>
          <label class="field">
            <span>主力复习时段</span>
            <input v-model="settingsForm.focusTime" type="time" class="input" />
          </label>
          <label class="field">
            <span>复习前提前暖场（分钟）</span>
            <input v-model.number="settingsForm.leadMinutes" type="number" min="0" max="120" class="input" />
          </label>
          <label class="field">
            <span>单日最多自动提醒（条）</span>
            <input v-model.number="settingsForm.maxPerDay" type="number" min="1" max="12" class="input" />
          </label>
          <label class="field">
            <span>免打扰开始</span>
            <input v-model="settingsForm.quietStart" type="time" class="input" />
          </label>
          <label class="field">
            <span>免打扰结束</span>
            <input v-model="settingsForm.quietEnd" type="time" class="input" />
          </label>
        </div>

        <div class="form-grid" style="margin-top: 0.5rem;">
          <label class="field">
            <span>离线手机推送 Webhook（可选，支持 ntfy / Bark）</span>
            <input
              v-model="settingsForm.pushWebhookUrl"
              class="input"
              placeholder="例如：https://ntfy.sh/my-finalprep-2026"
            />
          </label>
          <label class="field">
            <span>ntfy 频道名（可选，若地址已包含则留空）</span>
            <input v-model="settingsForm.pushWebhookTopic" class="input" placeholder="例如：my-finalprep-2026" />
          </label>
        </div>

        <div class="form-actions">
          <button type="submit" class="btn btn-primary btn-sm" :disabled="busy">保存提醒策略</button>
        </div>
      </form>

      <form class="card section-card" @submit.prevent="submitCustomReminder">
        <h2>添加单次定时提醒</h2>
        <div class="form-grid">
          <label class="field">
            <span>提醒标题 *</span>
            <input v-model="customForm.title" class="input" required placeholder="例如：二刷操作系统死锁错题" />
          </label>
          <label class="field">
            <span>提醒时间（留空则立即触发）</span>
            <input v-model="customForm.scheduledAt" type="datetime-local" class="input" />
          </label>
        </div>
        <label class="field">
          <span>提醒内容</span>
          <input v-model="customForm.body" class="input" placeholder="到点啦，先花 5 分钟打开错题本热身！" />
        </label>
        <div class="form-actions">
          <button type="submit" class="btn btn-secondary btn-sm" :disabled="busy">创建提醒</button>
        </div>
      </form>

      <div class="card section-card">
        <div class="section-head">
          <h2>通知触发日志</h2>
          <button class="btn btn-secondary btn-xs" @click="planner.fetchReminderLogs()">刷新</button>
        </div>
        <div v-if="!planner.reminderLogs.length" class="text-sm text-muted">暂无通知记录，可点上方「发送测试通知」验证链路。</div>
        <div v-else class="log-list">
          <div v-for="log in planner.reminderLogs" :key="log.id" class="log-row">
            <div class="log-main">
              <div class="log-title-line">
                <span class="badge badge-accent">{{ ruleLabel(log.ruleType) }}</span>
                <strong>{{ log.title }}</strong>
                <span class="text-xs text-muted">{{ statusLabel(log.status) }}</span>
              </div>
              <p class="text-xs text-muted">{{ log.body }}</p>
            </div>
            <span class="text-xs text-muted">{{ formatTime(log.scheduledAt) }}</span>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { usePlannerStore } from '../stores/planner.js'
import { useBankStore } from '../stores/bank.js'

const planner = usePlannerStore()
const bankStore = useBankStore()

const activeTab = ref('today')
const busy = ref(false)
const generating = ref(false)
const rebalancing = ref(false)
const ingesting = ref(false)
const lastIngestSummary = ref('')
const ingestForm = ref({
  kind: 'auto',
  courseName: '',
  text: '',
  file: null,
  autoPlan: true,
  saveNote: true,
})
const notice = ref('')
const noticeType = ref('ok')
const editingCourseId = ref(null)
const notifPerm = ref(planner.getNotificationPermissionStatus())

const courseForm = ref({
  name: '',
  examDate: defaultExamDate(),
  examTime: '09:00',
  credit: 3,
  mastery: 3,
  bankId: '',
  topicsText: '',
})

const settingsForm = ref({ ...planner.settings })
const customForm = ref({ title: '', body: '', scheduledAt: '' })

watch(() => planner.settings, val => {
  settingsForm.value = { ...val }
}, { deep: true })

function defaultExamDate() {
  const d = new Date(Date.now() + 14 * 86400000)
  return d.toISOString().slice(0, 10)
}

const notifPermLabel = computed(() => {
  if (notifPerm.value === 'granted') return '已开启'
  if (notifPerm.value === 'denied') return '已拒绝'
  if (notifPerm.value === 'unsupported') return '浏览器不支持'
  return '未授权'
})

const upcomingGrouped = computed(() => {
  const map = new Map()
  for (const task of planner.upcomingTasks) {
    if (!map.has(task.taskDate)) map.set(task.taskDate, [])
    map.get(task.taskDate).push(task)
  }
  return Array.from(map.entries()).slice(0, 7).map(([date, items]) => ({
    date,
    items,
    totalMinutes: items.reduce((sum, item) => sum + Number(item.plannedMinutes || 0), 0),
  }))
})

function flash(msg, type = 'ok') {
  notice.value = msg
  noticeType.value = type
}

function taskTypeLabel(type) {
  return {
    new: '首轮攻坚',
    review: '间隔巩固',
    mistakes: '错题攻坚',
    mock: '限时模拟',
    eve: '考前轻复盘',
  }[type] || '复习任务'
}

function ruleLabel(rule) {
  return {
    morning_brief: '晨间简报',
    pre_session: '复习暖场',
    overdue_nudge: '拖延/遗忘预警',
    exam_eve: '考前 24h',
    custom: '自定义提醒',
    test: '测试通知',
  }[rule] || rule
}

function weekdayLabel(wd) {
  return ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'][Number(wd)] || `周${wd}`
}

function materialTypeLabel(t) {
  return { timetable: '课程表', exam_schedule: '期末考试表', exam_material: '考试资料' }[t] || t
}

function onIngestFileChange(e) {
  ingestForm.value.file = e.target?.files?.[0] || null
}

async function submitIngest() {
  if (!ingestForm.value.file && !ingestForm.value.text.trim()) {
    flash('请上传文件或粘贴课程表 / 期末考试表 / 考试资料内容', 'error')
    return
  }
  ingesting.value = true
  lastIngestSummary.value = ''
  try {
    const res = await planner.ingestMaterial(ingestForm.value)
    const parts = [res.summary || '整理完成']
    if (res.savedNoteId) parts.push('已同步保存重点讲义到「笔记」')
    if (res.planResult?.createdCount) parts.push(`已自动重排 ${res.planResult.createdCount} 项期末复习任务`)
    lastIngestSummary.value = parts.join('\n')
    ingestForm.value.text = ''
    ingestForm.value.file = null
    flash(`自动整理成功（识别为：${materialTypeLabel(res.kind)}）`)
  } catch (e) {
    flash(e.message || '自动整理失败', 'error')
  } finally {
    ingesting.value = false
  }
}

function statusLabel(status) {
  return {
    pending: '待触发',
    delivered: '已送达',
    read: '已读',
    skipped: '已打卡静默',
    failed: '失败',
  }[status] || status
}

function formatTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function resetCourseForm() {
  editingCourseId.value = null
  courseForm.value = {
    name: '',
    examDate: defaultExamDate(),
    examTime: '09:00',
    credit: 3,
    mastery: 3,
    bankId: '',
    topicsText: '',
  }
}

function startEditCourse(c) {
  editingCourseId.value = c.id
  courseForm.value = {
    name: c.name,
    examDate: c.examDate,
    examTime: c.examTime || '09:00',
    credit: c.credit,
    mastery: c.mastery,
    bankId: c.bankId ?? '',
    topicsText: (c.topics || []).join(', '),
  }
}

async function submitCourse() {
  busy.value = true
  try {
    const payload = {
      name: courseForm.value.name.trim(),
      examDate: courseForm.value.examDate,
      examTime: courseForm.value.examTime || '09:00',
      credit: Number(courseForm.value.credit || 3),
      mastery: Number(courseForm.value.mastery || 3),
      bankId: courseForm.value.bankId === '' ? null : Number(courseForm.value.bankId),
      topics: courseForm.value.topicsText,
    }
    if (editingCourseId.value) {
      await planner.editCourse(editingCourseId.value, payload)
      flash('科目已更新')
    } else {
      await planner.addCourse(payload)
      flash('科目已添加，可点击右上角「一键生成科学计划」')
    }
    resetCourseForm()
  } catch (e) {
    flash(e.message || '保存失败', 'error')
  } finally {
    busy.value = false
  }
}

async function handleDeleteCourse(courseId) {
  busy.value = true
  try {
    await planner.removeCourse(courseId)
    flash('科目及相关任务已删除')
  } catch (e) {
    flash(e.message || '删除失败', 'error')
  } finally {
    busy.value = false
  }
}

async function handleGenerate() {
  busy.value = true
  generating.value = true
  try {
    const res = await planner.generatePlan({ dailyHours: settingsForm.value.dailyHours })
    activeTab.value = 'today'
    flash(`已按科学倒推法则生成 ${res.createdCount} 项任务（每日预算 ${res.dailyBudgetMinutes} 分钟 + 缓冲 ${res.dailyBufferMinutes} 分钟）`)
  } catch (e) {
    flash(e.message || '生成计划失败', 'error')
  } finally {
    busy.value = false
    generating.value = false
  }
}

async function handleRebalance() {
  busy.value = true
  rebalancing.value = true
  try {
    const res = await planner.rebalancePlan()
    flash(`已完成平滑重排：移动 ${res.movedCount} 项任务到后续缓冲时段`)
  } catch (e) {
    flash(e.message || '重排失败', 'error')
  } finally {
    busy.value = false
    rebalancing.value = false
  }
}

async function openRemindersTab() {
  activeTab.value = 'reminders'
  await planner.fetchReminderLogs()
}

async function enableBrowserNotif() {
  notifPerm.value = await planner.requestBrowserPermission()
}

async function saveReminderConfig() {
  busy.value = true
  try {
    await planner.saveSettings(settingsForm.value)
    flash('提醒策略已保存')
  } catch (e) {
    flash(e.message || '保存失败', 'error')
  } finally {
    busy.value = false
  }
}

async function submitCustomReminder() {
  busy.value = true
  try {
    const scheduledAt = customForm.value.scheduledAt
      ? customForm.value.scheduledAt.replace('T', ' ')
      : ''
    await planner.scheduleCustomReminder({
      title: customForm.value.title,
      body: customForm.value.body,
      scheduledAt,
    })
    customForm.value = { title: '', body: '', scheduledAt: '' }
    await planner.pollNow()
    flash('自定义提醒已创建')
  } catch (e) {
    flash(e.message || '创建失败', 'error')
  } finally {
    busy.value = false
  }
}

async function handleTestReminder() {
  busy.value = true
  try {
    const res = await planner.sendTestReminder()
    const hookMsg = res.webhook ? `（离线 Webhook：${res.webhook.ok ? '成功' : res.webhook.detail}）` : ''
    flash(`测试通知已触发！请查看页面顶部提醒横幅或系统通知${hookMsg}`)
  } catch (e) {
    flash(e.message || '发送失败', 'error')
  } finally {
    busy.value = false
  }
}

function refreshNotifPerm() {
  notifPerm.value = planner.getNotificationPermissionStatus()
}

onMounted(async () => {
  window.addEventListener('finalprep-notif-perm', refreshNotifPerm)
  refreshNotifPerm()
  await Promise.all([
    planner.fetchOverview(),
    bankStore.loadBanks?.().catch(() => {}),
  ])
})

onUnmounted(() => {
  window.removeEventListener('finalprep-notif-perm', refreshNotifPerm)
})
</script>

<style scoped>
.planner-view {
  display: flex;
  flex-direction: column;
  gap: 1rem;
  padding-bottom: 2rem;
}

.planner-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
}

.planner-title {
  margin: 0 0 0.25rem;
  font-size: 1.45rem;
  font-family: var(--font-display);
}

.header-actions {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.planner-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.65rem 0.9rem;
  border-radius: var(--radius-md);
  font-size: 0.875rem;
}

.banner-ok {
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  color: var(--accent-primary);
}

.banner-error {
  background: var(--error-soft);
  border: 1px solid var(--error-border);
  color: var(--error);
}

.banner-close {
  background: none;
  border: none;
  color: inherit;
  font-size: 1.1rem;
  cursor: pointer;
}

.countdown-strip {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 0.75rem;
}

.countdown-card {
  padding: 0.9rem;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.countdown-top,
.progress-label,
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.course-name {
  font-weight: 600;
  font-size: 0.98rem;
}

.countdown-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.progress-bar {
  height: 6px;
  border-radius: 999px;
  background: var(--bg-surface-raised);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: var(--accent-gradient);
  transition: width 0.3s ease;
}

.planner-tabs {
  display: flex;
  gap: 0.5rem;
  border-bottom: 1px solid var(--border-color);
  padding-bottom: 0.5rem;
}

.tab-btn {
  padding: 0.45rem 0.9rem;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  font-weight: 500;
}

.tab-btn.active {
  color: var(--accent-primary);
  background: var(--accent-soft);
  border-color: var(--accent-border);
}

.tab-panel {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.overdue-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.85rem 1rem;
  border-color: var(--warning-border);
  background: var(--warning-soft);
  flex-wrap: wrap;
}

.section-card {
  padding: 1rem 1.15rem;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.section-card h2 {
  margin: 0;
  font-size: 1.05rem;
}

.task-list,
.course-list,
.log-list {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.task-item {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  padding: 0.75rem;
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
}

.task-item.done {
  opacity: 0.6;
}

.task-item.done .task-title {
  text-decoration: line-through;
}

.task-check {
  margin-top: 0.2rem;
  width: 18px;
  height: 18px;
  accent-color: var(--accent-primary);
  cursor: pointer;
}

.task-main {
  flex: 1;
  min-width: 0;
}

.task-title-row {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
}

.task-title {
  font-weight: 600;
  font-size: 0.92rem;
}

.task-desc {
  margin: 0.3rem 0 0;
  line-height: 1.5;
}

.task-actions {
  display: flex;
  gap: 0.35rem;
  flex-shrink: 0;
}

.task-type-tag {
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
}

.type-new { background: var(--accent-soft); color: var(--accent-primary); }
.type-review { background: rgba(59, 130, 246, 0.14); color: #60a5fa; }
.type-mistakes { background: rgba(245, 158, 11, 0.15); color: #f59e0b; }
.type-mock { background: rgba(168, 85, 247, 0.15); color: #c084fc; }
.type-eve { background: rgba(244, 63, 94, 0.15); color: #fb7185; }

.day-group {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding-top: 0.5rem;
  border-top: 1px dashed var(--border-color);
}

.day-group:first-of-type {
  border-top: none;
  padding-top: 0;
}

.day-group-title {
  font-weight: 600;
  font-size: 0.85rem;
  color: var(--accent-primary);
}

.upcoming-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.85rem;
}

.upcoming-title {
  flex: 1;
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 0.75rem;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  font-size: 0.82rem;
  color: var(--text-secondary);
}

.form-actions {
  display: flex;
  gap: 0.5rem;
}

.course-row,
.log-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.7rem 0.8rem;
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  flex-wrap: wrap;
}

.course-row-title,
.log-title-line {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
}

.course-row-actions {
  display: flex;
  gap: 0.4rem;
}

.empty-block {
  padding: 1.5rem 0;
  text-align: center;
  font-size: 0.9rem;
}

.btn-xs {
  padding: 0.25rem 0.55rem;
  font-size: 0.78rem;
}

.badge-danger {
  background: rgba(244, 63, 94, 0.16);
  color: #fb7185;
  border: 1px solid rgba(244, 63, 94, 0.35);
}

.text-warning {
  color: #f59e0b;
}

.ingest-options {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  font-size: 0.84rem;
  color: var(--text-secondary);
}

.check-inline {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  cursor: pointer;
}

.ingest-result {
  padding: 0.75rem 0.9rem;
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  border: 1px solid var(--accent-border);
}

.ingest-summary-pre {
  margin: 0.4rem 0 0;
  white-space: pre-wrap;
  font-family: inherit;
  font-size: 0.84rem;
  line-height: 1.55;
  color: var(--text-secondary);
}
</style>
