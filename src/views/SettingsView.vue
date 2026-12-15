<template>
  <div class="settings-view">
    <h1 class="page-title">设置</h1>

    <div class="settings-section card">
      <h2>AI 大模型配置（手机直连，无需电脑）</h2>
      <p class="text-muted text-sm" style="margin-bottom:1rem">
        直接填写你的大模型 API 参数，手机即可独立运行「AI 学习教练」、「发课表/考表/截图智能整理」和「AI 题目解析」，完全无需连接电脑。
      </p>

      <!-- 已保存的厂商列表 -->
      <div v-if="savedProviders.length > 0" class="provider-list">
        <span class="provider-label">已配置厂商：</span>
        <template v-for="p in savedProviders" :key="p.name">
          <button
            class="provider-chip"
            :class="{ active: editingProvider === p.name, default: p.isDefault }"
            @click="switchProvider(p.name)"
            @dblclick.stop="setAsDefault(p.name)"
            title="单击编辑，双击设为默认"
          >
            {{ p.name }}
            <span v-if="p.isDefault" class="default-badge">默认</span>
          </button>
        </template>
        <button class="provider-chip-add" @click="newProvider" title="新增厂商">+ 新增</button>
      </div>

      <div class="ai-presets">
        <span class="presets-label">快速填充：</span>
        <button class="preset-btn" @click="applyPreset('deepseek')">DeepSeek</button>
        <button class="preset-btn" @click="applyPreset('bailian')">阿里百炼</button>
        <button class="preset-btn" @click="applyPreset('siliconflow')">SiliconFlow</button>
        <button class="preset-btn" @click="applyPreset('zhipu')">智谱 GLM</button>
        <button class="preset-btn" @click="applyPreset('kimi')">Kimi</button>
        <button class="preset-btn" @click="applyPreset('minimax')">MiniMax</button>
        <button class="preset-btn" @click="applyPreset('openai')">OpenAI</button>
      </div>

      <div class="form-group">
        <label>厂商名称</label>
        <input
          v-model="aiForm.name"
          type="text"
          placeholder="deepseek / bailian / openai / ..."
          class="form-input"
          :disabled="isEditingExisting"
        />
      </div>
      <div class="form-group">
        <label>API Base URL</label>
        <input
          v-model="aiForm.baseUrl"
          type="text"
          placeholder="https://api.deepseek.com/v1"
          class="form-input"
        />
      </div>
      <div class="form-group">
        <label>API Key</label>
        <input
          v-model="aiForm.apiKey"
          type="password"
          placeholder="sk-..."
          class="form-input"
        />
      </div>
      <div class="form-group">
        <label>模型名称（识图可填支持视觉的模型如 qwen-vl-plus）</label>
        <input
          v-model="aiForm.model"
          type="text"
          placeholder="deepseek-chat"
          class="form-input"
        />
      </div>
      <div class="ai-actions">
        <button class="btn btn-primary" @click="saveAiConfig">保存配置</button>
        <button class="btn btn-secondary" @click="testAiConfig" :disabled="aiTesting">
          {{ aiTesting ? '测试中...' : '测试连接' }}
        </button>
        <button v-if="isEditingExisting && !isCurrentDefault" class="btn btn-danger-outline" @click="removeProvider">删除</button>
      </div>
      <p v-if="aiTestResult" class="ai-test-result" :class="aiTestOk ? 'text-success' : 'text-error'">{{ aiTestResult }}</p>
    </div>

    <div class="settings-section card">
      <h2>运行模式（免电脑单机 / 自建后端）</h2>
      <p class="text-muted text-sm" style="margin-bottom:0.85rem">
        <strong>纯手机单机模式（推荐）</strong>：所有课表、复习计划、笔记和 AI Key 都存在手机本地，手机直接联网请求 AI API，用安卓系统闹钟到点提醒，完全不需要连电脑。
      </p>
      <div class="setting-row">
        <div class="setting-info">
          <span class="setting-name">当前运行模式</span>
          <span class="text-muted text-sm">{{ runMode === 'local' ? '纯手机单机模式（免电脑）' : '连接自建电脑/云服务器后端' }}</span>
        </div>
        <select class="theme-select" :value="runMode" @change="onChangeRunMode($event.target.value)">
          <option value="local">纯手机单机模式（推荐）</option>
          <option value="remote">连接自建后端服务器</option>
        </select>
      </div>
      <template v-if="runMode === 'remote'">
        <div class="form-group" style="margin-top:0.75rem">
          <label>自建后端服务器地址</label>
          <input
            v-model="serverBaseUrl"
            type="url"
            placeholder="http://192.168.1.100:3000"
            class="form-input"
          />
        </div>
        <div class="ai-actions">
          <button class="btn btn-primary" @click="saveServerBase">保存地址</button>
          <button class="btn btn-secondary" :disabled="serverTesting" @click="testServerBase">
            {{ serverTesting ? '测试中...' : '测试连接' }}
          </button>
        </div>
        <p v-if="serverTestMsg" class="ai-test-result" :class="serverTestOk ? 'text-success' : 'text-error'">{{ serverTestMsg }}</p>
      </template>
    </div>

    <div class="settings-section card">
      <h2>外观</h2>
      <div class="setting-row">
        <div class="setting-info">
          <span class="setting-name">主题</span>
        </div>
        <select class="theme-select" :value="appStore.theme" @change="appStore.setTheme($event.target.value)">
          <option value="dark-blue">暗蓝风格</option>
          <option value="light">浅色主题</option>
        </select>
      </div>
    </div>

    <div class="settings-section card">
      <h2>数据管理</h2>
      <div class="setting-row">
        <div class="setting-info">
          <span class="setting-name">导出数据</span>
          <span class="text-muted text-sm">将所有题库和历史记录导出为 JSON 文件</span>
        </div>
        <button class="btn btn-secondary" @click="exportData">导出</button>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <span class="setting-name">导入数据</span>
          <span class="text-muted text-sm">从 JSON 文件恢复题库和历史记录</span>
        </div>
        <button class="btn btn-secondary" @click="triggerImport">导入</button>
        <input ref="importInput" type="file" accept=".json" style="display:none" @change="handleImport" />
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <span class="setting-name">清空历史记录</span>
          <span class="text-muted text-sm">共 {{ historyStore.recordCount }} 条记录</span>
        </div>
        <button class="btn btn-danger" @click="clearHistory">清空</button>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <span class="setting-name">重置所有数据</span>
          <span class="text-muted text-sm">删除 IndexedDB 中所有数据，不可恢复</span>
        </div>
        <button class="btn btn-danger" @click="resetAll">重置</button>
      </div>
    </div>

    <div class="settings-section card">
      <h2>关于</h2>
      <div class="about">
        <p class="text-secondary text-sm">期末复习题库系统</p>
        <p class="text-muted text-xs">版本 2.1 · 基于 Vue 3 + Pinia + IndexedDB</p>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, onMounted, reactive, computed } from 'vue'
import { useAppStore } from '../stores/app.js'
import { useHistoryStore } from '../stores/history.js'
import { exportAll, importAll, clearHistory as dbClearHistory, saveBanks } from '../utils/storage.js'
import { analyzeQuestion } from '../utils/ai.js'
import { getApiBase, setApiBase, getRunMode, setRunMode, testBackendConnection } from '../utils/api.js'

const appStore = useAppStore()
const historyStore = useHistoryStore()
const importInput = ref(null)

const runMode = ref(getRunMode())
const serverBaseUrl = ref(getApiBase())
const serverTesting = ref(false)
const serverTestMsg = ref('')
const serverTestOk = ref(false)

function onChangeRunMode(nextMode) {
  runMode.value = setRunMode(nextMode)
  if (nextMode === 'local') {
    location.reload()
  }
}

function saveServerBase() {
  serverBaseUrl.value = setApiBase(serverBaseUrl.value)
  serverTestOk.value = true
  serverTestMsg.value = serverBaseUrl.value ? `已保存后端地址：${serverBaseUrl.value}` : '已恢复默认同源地址'
}

async function testServerBase() {
  saveServerBase()
  serverTesting.value = true
  serverTestMsg.value = ''
  try {
    await testBackendConnection(serverBaseUrl.value)
    serverTestOk.value = true
    serverTestMsg.value = '后端连接成功！'
  } catch (err) {
    serverTestOk.value = false
    serverTestMsg.value = err.message || '连接失败'
  } finally {
    serverTesting.value = false
  }
}

const editingProvider = ref('')

const aiForm = reactive({
  name: '',
  baseUrl: '',
  apiKey: '',
  model: '',
})

const aiTesting = ref(false)
const aiTestResult = ref('')
const aiTestOk = ref(false)

const presets = {
  deepseek: { name: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  bailian: { name: 'bailian', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  siliconflow: { name: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  zhipu: { name: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  kimi: { name: 'kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  minimax: { name: 'minimax', baseUrl: 'https://api.minimax.chat/v1', model: 'abab6.5s-chat' },
  openai: { name: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
}

const savedProviders = computed(() => {
  return appStore.allAiConfigs.map(c => ({ name: c.name, isDefault: !!c.isDefault }))
})

const isEditingExisting = computed(() => {
  return savedProviders.value.some(p => p.name === editingProvider.value)
})
const isCurrentDefault = computed(() => {
  const c = appStore.allAiConfigs.find(c => c.name === editingProvider.value)
  return c && c.isDefault
})

function applyPreset(name) {
  const p = presets[name]
  if (p) {
    aiForm.name = p.name
    aiForm.baseUrl = p.baseUrl
    aiForm.model = p.model
    editingProvider.value = p.name
  }
}

function switchProvider(name) {
  const config = appStore.allAiConfigs.find(c => c.name === name)
  if (config) {
    editingProvider.value = name
    aiForm.name = config.name
    aiForm.baseUrl = config.baseUrl
    aiForm.apiKey = config.apiKey
    aiForm.model = config.model
  }
}

function newProvider() {
  editingProvider.value = ''
  aiForm.name = ''
  aiForm.baseUrl = ''
  aiForm.apiKey = ''
  aiForm.model = ''
}

async function setAsDefault(name) {
  await appStore.setDefaultProvider(name)
}

async function saveAiConfig() {
  if (!aiForm.name.trim()) {
    aiTestResult.value = '请输入厂商名称'
    aiTestOk.value = false
    return
  }
  try {
    await appStore.updateAiConfig({
      name: aiForm.name.trim(),
      baseUrl: aiForm.baseUrl.trim(),
      apiKey: aiForm.apiKey.trim(),
      model: aiForm.model.trim(),
      isDefault: true,
    })
    editingProvider.value = aiForm.name.trim()
    aiTestResult.value = '配置已保存！现在可以直接使用 AI 学习教练与资料智能整理'
    aiTestOk.value = true
    setTimeout(() => { aiTestResult.value = '' }, 2000)
  } catch (err) {
    aiTestResult.value = `保存失败：${err.message}`
    aiTestOk.value = false
  }
}

async function removeProvider() {
  if (!confirm(`确定删除「${editingProvider.value}」的配置？`)) return
  await appStore.removeAiConfig(editingProvider.value)
  newProvider()
}

async function testAiConfig() {
  aiTesting.value = true
  aiTestResult.value = ''
  try {
    const config = {
      baseUrl: aiForm.baseUrl.trim(),
      apiKey: aiForm.apiKey.trim(),
      model: aiForm.model.trim(),
    }
    await analyzeQuestion(config, {
      type: 'single',
      question: '测试连接',
      options: [{ label: 'A', text: '测试' }],
      answer: 'A',
    })
    aiTestResult.value = '连接成功！'
    aiTestOk.value = true
  } catch (err) {
    aiTestResult.value = `连接失败：${err.message}`
    aiTestOk.value = false
  } finally {
    aiTesting.value = false
  }
}

onMounted(async () => {
  try {
    await appStore.fetchAiConfigs()
  } catch {
    aiTestResult.value = 'AI 配置加载失败，请检查服务端连接'
    aiTestOk.value = false
  }
  const def = appStore.allAiConfigs.find(c => c.isDefault) || appStore.allAiConfigs[0]
  if (def) {
    editingProvider.value = def.name
    aiForm.name = def.name
    aiForm.baseUrl = def.baseUrl
    aiForm.apiKey = def.apiKey
    aiForm.model = def.model
  }
  historyStore.loadRecords()
})

async function exportData() {
  const data = await exportAll()
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `quiz-backup-${new Date().toISOString().slice(0, 10)}.json`
  a.click()
  URL.revokeObjectURL(url)
}

function triggerImport() {
  importInput.value?.click()
}

async function handleImport(e) {
  const file = e.target.files[0]
  if (!file) return
  const reader = new FileReader()
  reader.onload = async (ev) => {
    try {
      const data = JSON.parse(ev.target.result)
      await importAll(data)
      alert('导入成功，请刷新页面')
      location.reload()
    } catch {
      alert('导入失败，文件格式不正确')
    }
  }
  reader.readAsText(file)
  e.target.value = ''
}

async function clearHistory() {
  if (confirm('确定清空所有答题历史？')) {
    await historyStore.clearHistory()
  }
}

async function resetAll() {
  if (confirm('确定重置所有数据？此操作将删除 IndexedDB 中所有题库和历史记录，不可恢复。')) {
    await dbClearHistory()
    await saveBanks([])
    // Clear legacy localStorage as well
    localStorage.removeItem('quiz_banks')
    localStorage.removeItem('quiz_history')
    alert('已重置，页面即将刷新')
    location.reload()
  }
}
</script>

<style scoped>
.settings-view {
  display: flex;
  flex-direction: column;
  gap: 1.5rem;
  max-width: 640px;
}

.page-title {
  font-size: 1.75rem;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.settings-section {
  padding: 1.25rem;
}

.settings-section h2 {
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.03em;
  margin-bottom: 1rem;
}

.setting-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 1rem;
  padding: 0.75rem 0;
  border-bottom: 1px solid var(--border-color);
}

.setting-row:last-child {
  border-bottom: none;
  padding-bottom: 0;
}

.setting-info {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  flex: 1;
}

.setting-name {
  font-size: 0.95rem;
  font-weight: 500;
}

.about {
  text-align: center;
  padding: 0.5rem 0;
}

/* AI Config */
.ai-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 1rem;
  align-items: center;
}

.presets-label {
  font-size: 0.78rem;
  color: var(--text-muted);
  margin-right: 0.25rem;
}

.provider-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 1rem;
  align-items: center;
}

.provider-label {
  font-size: 0.78rem;
  color: var(--text-muted);
  margin-right: 0.25rem;
}

.provider-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.35rem 0.75rem;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-size: 0.8rem;
  cursor: pointer;
  transition: all 0.15s ease;
}

.provider-chip:hover {
  border-color: var(--accent-primary);
  color: var(--accent-primary);
}

.provider-chip.active {
  background: var(--accent-soft);
  border-color: var(--accent-primary);
  color: var(--accent-primary);
}

.provider-chip .default-badge {
  font-size: 0.65rem;
  background: var(--accent-primary);
  color: #fff;
  padding: 0.1rem 0.35rem;
  border-radius: 3px;
}

.provider-chip-add {
  display: inline-flex;
  align-items: center;
  padding: 0.35rem 0.6rem;
  background: transparent;
  border: 1px dashed var(--border-color);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: 0.8rem;
  cursor: pointer;
  transition: all 0.15s ease;
}

.provider-chip-add:hover {
  border-color: var(--accent-primary);
  color: var(--accent-primary);
}

.preset-btn {
  padding: 0.35rem 0.75rem;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-size: 0.8rem;
  cursor: pointer;
  transition: all 0.15s ease;
}

.preset-btn:hover {
  background: var(--accent-soft);
  border-color: var(--accent-primary);
  color: var(--accent-primary);
}

.form-group {
  margin-bottom: 0.875rem;
}

.form-group label {
  display: block;
  font-size: 0.8rem;
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: 0.35rem;
}

.form-input {
  width: 100%;
  padding: 0.625rem 0.75rem;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  font-family: inherit;
  font-size: 0.9rem;
  color: var(--text-primary);
  transition: border-color 0.15s ease;
}

.form-input:focus {
  outline: none;
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.form-input::placeholder {
  color: var(--text-muted);
}

.ai-actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 0.5rem;
}

.ai-test-result {
  margin-top: 0.75rem;
  font-size: 0.85rem;
}

.theme-select {
  padding: 0.4rem 0.75rem;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  font-family: inherit;
  font-size: 0.875rem;
  color: var(--text-primary);
  cursor: pointer;
  transition: border-color 0.15s ease;
  min-width: 140px;
}

.theme-select:focus {
  outline: none;
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

@media (max-width: 768px) {
  .settings-view {
    padding-bottom: 72px;
    gap: 1rem;
  }

  .page-title {
    font-size: 1.1rem;
  }

  .settings-section {
    padding: 1rem;
  }

  .setting-row {
    flex-direction: column;
    align-items: flex-start;
    gap: 0.5rem;
  }

  .setting-row .btn {
    width: 100%;
    justify-content: center;
  }

  .ai-presets {
    justify-content: flex-start;
  }

  .ai-actions {
    flex-direction: column;
  }

  .ai-actions .btn {
    width: 100%;
    justify-content: center;
  }
}
</style>
