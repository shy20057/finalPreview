<template>
  <AppShell scrollable>
    <view class="agent-page">
      <view class="agent-head">
        <view>
          <text class="page-title">AI 学习教练</text>
          <text class="page-sub">可读取错题、排期末计划、设手机提醒（写操作需你确认）</text>
        </view>
        <view class="btn btn-secondary btn-xs" @click="newThread">新对话</view>
      </view>

      <view v-if="error" class="err-box">
        <text>{{ error }}</text>
      </view>

      <view v-if="!visibleMessages.length && !pending.length" class="card empty-card">
        <text class="empty-tip">可以直接告诉我你的考试安排或复习困扰：</text>
        <view class="sample-list">
          <view v-for="s in samples" :key="s" class="sample-chip" @click="useSample(s)">
            <text>{{ s }}</text>
          </view>
        </view>
      </view>

      <view class="msg-list">
        <view v-for="(msg, idx) in visibleMessages" :key="msg.id || idx" class="msg-row" :class="msg.role">
          <view v-if="msg.role === 'tool'" class="tool-pill">
            <text>🔧 已调用 {{ msg.name || 'tool' }}</text>
          </view>
          <view v-else class="bubble" :class="msg.role === 'user' ? 'bubble-user' : 'bubble-ai'">
            <text selectable>{{ msg.content }}</text>
          </view>
        </view>
      </view>

      <!-- 人在环中审批卡片 -->
      <view v-if="pending.length" class="approval-box card">
        <text class="approval-title">待你确认 {{ pending.length }} 项写操作</text>
        <view v-for="item in pending" :key="item.id" class="approval-item">
          <text class="tool-name">{{ item.name }}</text>
          <text v-if="item.description" class="meta-line">{{ item.description }}</text>
          <text class="args-text">{{ formatArgs(item.args) }}</text>
          <view class="choice-row">
            <view
              class="btn btn-xs"
              :class="choices[item.id] === 'approve' ? 'btn-primary' : 'btn-secondary'"
              @click="choices[item.id] = 'approve'"
            >批准</view>
            <view
              class="btn btn-xs"
              :class="choices[item.id] === 'reject' ? 'btn-danger' : 'btn-secondary'"
              @click="choices[item.id] = 'reject'"
            >拒绝</view>
          </view>
        </view>
        <view class="btn btn-primary" @click="submitDecisions">
          {{ loading ? '执行中…' : '提交确认决定' }}
        </view>
      </view>

      <view v-if="loading" class="meta-line">AI 正在思考并调用工具…</view>

      <view class="composer">
        <textarea
          v-model="input"
          class="composer-input"
          auto-height
          :placeholder="pending.length ? '请先确认上方待审批操作' : '输入复习问题、排期要求或提醒时间…'"
        />
        <view class="btn btn-primary send-btn" @click="send">发送</view>
      </view>
    </view>
  </AppShell>
</template>

<script setup>
import { ref, computed } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import AppShell from '../../components/AppShell.vue'
import * as api from '../../utils/api.js'
import { guardAuth } from '../../utils/router.js'

const THREAD_KEY = 'quiz-mobile-agent-thread'
const threadId = ref(uni.getStorageSync(THREAD_KEY) || '')
const messages = ref([])
const pending = ref([])
const choices = ref({})
const input = ref('')
const loading = ref(false)
const error = ref('')

const samples = [
  '结合我的错题本，帮我生成期末复习计划',
  '明天下午有实验课，帮我平滑重排这周任务',
  '今晚 20:00 发个手机提醒叫我二刷错题',
  '帮我看看最近做错的题并讲解一道',
]

const visibleMessages = computed(() =>
  messages.value.filter(m => m.role !== 'system' && String(m.content || '').trim())
)

function formatArgs(args) {
  try {
    return JSON.stringify(args || {}, null, 2)
  } catch {
    return String(args || '')
  }
}

function applyResult(res) {
  if (res?.threadId) {
    threadId.value = res.threadId
    uni.setStorageSync(THREAD_KEY, res.threadId)
  }
  messages.value = res?.messages || []
  pending.value = res?.pending || []
  const nextChoices = {}
  for (const item of pending.value) nextChoices[item.id] = 'approve'
  choices.value = nextChoices
}

async function send() {
  const text = input.value.trim()
  if (!text || loading.value || pending.value.length) return
  input.value = ''
  error.value = ''
  loading.value = true
  messages.value.push({ id: `local-${Date.now()}`, role: 'user', content: text })
  try {
    const res = await api.agentChat(text, threadId.value)
    applyResult(res)
  } catch (e) {
    error.value = e.message || '请求失败，请检查设置中的 AI 配置'
  } finally {
    loading.value = false
  }
}

function useSample(text) {
  input.value = text
  send()
}

async function submitDecisions() {
  if (loading.value || !pending.value.length) return
  const decisions = pending.value.map(item =>
    choices.value[item.id] === 'reject'
      ? { type: 'reject', message: '用户在移动端拒绝了该操作' }
      : { type: 'approve' }
  )
  loading.value = true
  error.value = ''
  try {
    const res = await api.agentResume(threadId.value, decisions)
    applyResult(res)
  } catch (e) {
    error.value = e.message || '提交决定失败'
  } finally {
    loading.value = false
  }
}

function newThread() {
  if (loading.value) return
  threadId.value = ''
  uni.removeStorageSync(THREAD_KEY)
  messages.value = []
  pending.value = []
  choices.value = {}
  error.value = ''
}

onShow(async () => {
  if (!(await guardAuth())) return
  if (threadId.value) {
    try {
      const res = await api.agentHistory(threadId.value)
      applyResult(res)
    } catch {}
  }
})
</script>

<style scoped>
.agent-page { display: flex; flex-direction: column; gap: 12px; padding-bottom: 24px; }
.agent-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.page-title { display: block; font-size: 20px; font-weight: 700; color: var(--text-primary); }
.page-sub { display: block; font-size: 12px; color: var(--text-muted); margin-top: 2px; }
.err-box { padding: 10px; border-radius: 10px; background: var(--error-soft); color: var(--error); font-size: 13px; }
.empty-card { padding: 14px; display: flex; flex-direction: column; gap: 10px; }
.empty-tip { font-size: 13px; color: var(--text-secondary); }
.sample-list { display: flex; flex-direction: column; gap: 8px; }
.sample-chip { padding: 9px 12px; border-radius: 10px; background: var(--bg-surface); border: 1px solid var(--border-color); font-size: 13px; color: var(--accent-primary); }
.msg-list { display: flex; flex-direction: column; gap: 10px; }
.msg-row { display: flex; }
.msg-row.user { justify-content: flex-end; }
.bubble { max-width: 88%; padding: 10px 12px; border-radius: 12px; font-size: 14px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
.bubble-user { background: var(--accent-soft); border: 1px solid var(--accent-border); color: var(--text-primary); }
.bubble-ai { background: var(--bg-surface); border: 1px solid var(--border-color); color: var(--text-primary); }
.tool-pill { padding: 4px 10px; border-radius: 999px; font-size: 12px; background: var(--bg-surface); color: var(--text-muted); border: 1px solid var(--border-color); }
.approval-box { padding: 12px; display: flex; flex-direction: column; gap: 10px; background: var(--warning-soft); border-color: var(--warning-border); }
.approval-title { font-size: 14px; font-weight: 700; color: var(--text-primary); }
.approval-item { padding: 10px; border-radius: 10px; background: var(--bg-surface); border: 1px solid var(--border-color); display: flex; flex-direction: column; gap: 6px; }
.tool-name { font-size: 13px; font-weight: 700; color: var(--accent-primary); }
.args-text { font-size: 12px; color: var(--text-secondary); white-space: pre-wrap; word-break: break-all; }
.choice-row { display: flex; gap: 8px; }
.meta-line { font-size: 12px; color: var(--text-muted); }
.composer { display: flex; gap: 8px; align-items: flex-end; padding-top: 6px; }
.composer-input { flex: 1; min-height: 40px; padding: 10px; border-radius: 10px; background: var(--bg-surface); border: 1px solid var(--border-color); color: var(--text-primary); font-size: 14px; }
.send-btn { flex-shrink: 0; padding: 10px 14px; }
.btn-xs { padding: 5px 10px; font-size: 12px; border-radius: 8px; }
</style>
