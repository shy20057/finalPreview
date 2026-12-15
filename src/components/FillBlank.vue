<template>
  <div class="fill-blank">
    <div class="question-header">
      <div class="question-badges">
        <span class="badge badge-success">填空题</span>
        <span class="text-muted text-sm">{{ question.score || 2 }}分</span>
      </div>
      <button
        v-if="!batchMode"
        class="favorite-btn"
        :class="{ favorited: isFav, toggling: favAnim }"
        @click.stop="toggleFav"
        :title="isFav ? '取消收藏' : '收藏题目'"
        ref="favBtnRef"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" :fill="isFav ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2">
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
        </svg>
      </button>
      <button
        v-else
        class="batch-checkbox"
        :class="{ selected: isSelected }"
        @click.stop="toggleSelect"
      >
        <svg v-if="isSelected" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
          <polyline points="20,6 9,17 4,12"/>
        </svg>
      </button>
    </div>

    <h3 class="question-text">{{ question.question }}</h3>

    <div class="blanks-list">
      <div
        v-for="(blank, index) in blankCount"
        :key="index"
        class="blank-item"
        :class="{
          correct: submitted && isBlankCorrect(index),
          incorrect: submitted && !isBlankCorrect(index) && userAnswers[index]
        }"
      >
        <div class="blank-row">
          <span class="blank-number">{{ index + 1 }}</span>
          <div class="input-wrapper">
            <input
              type="text"
              v-model="userAnswers[index]"
              :disabled="submitted || batchMode"
              :placeholder="submitted ? '' : '请输入答案'"
              class="input blank-input"
              @keydown.enter="handleEnter(index)"
              :ref="el => blankInputs[index] = el"
            />
            <span v-if="submitted" class="blank-status">
              <svg v-if="isBlankCorrect(index)" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                <polyline points="20,6 9,17 4,12"/>
              </svg>
              <svg v-else width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                <path d="M18 6L6 18M6 6l12 12"/>
              </svg>
            </span>
          </div>
        </div>
        <span v-if="submitted && !isBlankCorrect(index)" class="correct-answer">
          正确答案: {{ Array.isArray(question.answer) ? (question.answer[index] ?? '') : '' }}
        </span>
      </div>
    </div>

    <button
      v-if="!submitted && !batchMode"
      class="btn btn-primary submit-btn"
      :disabled="!allFilled"
      @click="submitAnswer"
    >
      提交答案
    </button>
    <button
      v-if="batchMode && !submitted"
      class="btn btn-danger-solid submit-btn"
      :disabled="!isSelected"
      @click="handleBatchDelete"
    >
      删除
    </button>

    <div v-if="submitted && question.explanation" class="explanation animate-fadeIn">
      <div class="explanation-header">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="10"/>
          <path d="M12 16v-4M12 8h.01"/>
        </svg>
        <span>解析</span>
      </div>
      <p>{{ question.explanation }}</p>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted } from 'vue'
import { useFavoriteStore } from '../stores/favorite.js'
import { useQuizStore } from '../stores/quiz.js'
import { useBankStore } from '../stores/bank.js'
import { burstConfetti } from '../utils/confetti.js'

const props = defineProps({
  question: { type: Object, required: true },
  mode: { type: String, default: 'practice' },
  batchMode: { type: Boolean, default: false }
})

const emit = defineEmits(['answer', 'select'])

const favoriteStore = useFavoriteStore()
const quizStore = useQuizStore()
const bankStore = useBankStore()

const submitted = ref(false)
const userAnswers = ref([])
const blankInputs = ref([])

const blankCount = computed(() => {
  const n = Math.floor(Number(props.question?.blanks))
  if (Number.isFinite(n) && n >= 1) return Math.min(n, 20)
  if (Array.isArray(props.question?.answer) && props.question.answer.length > 0) {
    return Math.min(props.question.answer.length, 20)
  }
  return 1
})

const favBtnRef = ref(null)
const favAnim = ref(false)

const isFav = computed(() => {
  return favoriteStore.isFavorited(quizStore.bankId, props.question.id)
})

const isSelected = computed(() => {
  return quizStore.selectedQuestionIds.includes(props.question.id)
})

function toggleSelect() {
  quizStore.toggleQuestionSelection(props.question.id)
  emit('select', props.question.id)
}

async function toggleFav() {
  if (favBtnRef.value) {
    const rect = favBtnRef.value.getBoundingClientRect()
    burstConfetti(rect.left + rect.width / 2, rect.top + rect.height / 2)
  }
  favAnim.value = true
  const bank = bankStore.allBanks.find(b => String(b.id) === String(quizStore.bankId))
  await favoriteStore.toggleFavorite(
    quizStore.bankId,
    props.question.id,
    bank?.name || '未知题库',
    props.question
  )
  setTimeout(() => { favAnim.value = false }, 500)
}

onMounted(() => {
  favoriteStore.load()
})

watch(() => props.question.id, () => {
  userAnswers.value = Array(blankCount.value).fill('')
  submitted.value = false
  blankInputs.value = []
}, { immediate: true })

// 填空题输入时实时同步到 quizStore，确保错题实时记录
watch(userAnswers, (val) => {
  emit('answer', [...val])
}, { deep: true })

const allFilled = computed(() => {
  return userAnswers.value.every(ans => String(ans ?? '').trim() !== '')
})

function isBlankCorrect(index) {
  const expected = Array.isArray(props.question?.answer) ? props.question.answer[index] : ''
  return String(userAnswers.value[index] ?? '').trim().toLowerCase() === String(expected ?? '').trim().toLowerCase()
}

function handleEnter(index) {
  if (index < blankCount.value - 1) {
    nextTick(() => {
      blankInputs.value[index + 1]?.focus()
    })
  } else if (allFilled.value) {
    submitAnswer()
  }
}

function submitAnswer() {
  if (allFilled.value) {
    submitted.value = true
    quizStore.markSubmitted(props.question.id)
    emit('answer', [...userAnswers.value])
  }
}

function handleBatchDelete() {
  quizStore.removeSelectedQuestions()
}
</script>

<style scoped>
.fill-blank {
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
}

.question-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.question-badges {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.question-text {
  font-size: 1.1rem;
  font-weight: 500;
  line-height: 1.8;
  color: var(--text-primary);
}

.blanks-list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.blank-item {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0.875rem;
  background: var(--bg-surface);
  border: 1px solid var(--border-color);
  border-left: 3px solid transparent;
  border-radius: var(--radius-md);
  transition: all 0.15s ease;
}

.blank-item.correct {
  border-left-color: var(--success);
  background: var(--success-soft);
}

.blank-item.incorrect {
  border-left-color: var(--error);
  background: var(--error-soft);
}

.blank-row {
  display: flex;
  align-items: center;
  gap: 0.625rem;
}

.blank-number {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--bg-surface-raised);
  color: var(--text-muted);
  font-size: 0.75rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.input-wrapper {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex: 1;
}

.blank-input {
  flex: 1;
  padding: 0.6rem 0.875rem;
}

.blank-status {
  flex-shrink: 0;
  color: var(--text-muted);
}

.blank-item.correct .blank-status {
  color: var(--success);
}

.blank-item.incorrect .blank-status {
  color: var(--error);
}

.correct-answer {
  font-size: 0.8rem;
  color: var(--success);
  font-weight: 500;
  padding-left: 2.25rem;
}

.submit-btn {
  align-self: center;
  min-width: 160px;
  margin-top: 0.5rem;
}

.explanation {
  padding: 1rem;
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  border-radius: var(--radius-md);
}

.explanation-header {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin-bottom: 0.5rem;
  color: var(--accent-primary);
  font-weight: 600;
  font-size: 0.85rem;
}

.explanation p {
  color: var(--text-secondary);
  line-height: 1.7;
  font-size: 0.9rem;
}
</style>
