import test from 'node:test'
import assert from 'node:assert/strict'
import { resetDb, loadDb, formatLocalDate, addDays } from '../src/utils/localStore.js'
import { localApiRequest } from '../src/utils/localBackend.js'
import { buildUpcomingNativeAlarms } from '../src/utils/localPlanner.js'
import { ingestStudyPayloadLocal } from '../src/utils/localIngestion.js'
import { agentChatLocal, agentResumeLocal } from '../src/utils/localAgent.js'

test('standalone local engine: timetable + exam schedule + material ingestion -> plan & native alarms', async () => {
  resetDb()
  const today = formatLocalDate()
  const exam1 = addDays(today, 10)
  const exam2 = addDays(today, 14)

  // 1. Ingest class timetable offline (no AI key needed)
  const ttRes = await ingestStudyPayloadLocal({
    kind: 'auto',
    text: `周一 1-2节 高等数学 教A-101
周二 3-4节 操作系统 教B-202
周四 08:00-11:40 计算机网络实验 实验楼301`,
    autoPlan: false,
  })
  assert.equal(ttRes.detectedKind, 'timetable')
  assert.equal(ttRes.addedTimetableCount, 3)

  // 2. Ingest final exam schedule offline
  const exRes = await ingestStudyPayloadLocal({
    kind: 'auto',
    text: `期末考试安排：
操作系统 ${exam1} 09:00 教A-301
计算机网络 ${exam2} 14:30 教B-105`,
    autoPlan: true,
  })
  assert.equal(exRes.detectedKind, 'exam_schedule')
  assert.equal(exRes.upsertedCoursesCount, 2)
  assert.ok(exRes.planResult && exRes.planResult.createdCount > 0)

  // 3. Ingest study material -> extracts chapters, saves Markdown note, regenerates plan
  const matRes = await ingestStudyPayloadLocal({
    kind: 'exam_material',
    courseName: '操作系统',
    text: `第一章 进程与线程调度
- 重点：时间片轮转、多级反馈队列
第二章 死锁与银行家算法
- 必考：死锁四个必要条件
第三章 虚拟内存与页面置换`,
    autoPlan: true,
    saveNote: true,
  })
  assert.ok(matRes.extractedTopicsCount >= 3)
  assert.ok(matRes.savedNoteId)

  const overview = await localApiRequest('/api/planner/overview')
  assert.equal(overview.courses.length, 2)
  assert.equal(overview.timetable.length, 3)
  const notes = await localApiRequest('/api/notes/tree')
  assert.equal(notes.length, 1)
  assert.match(notes[0].content, /银行家算法/)

  // 4. Native Android AlarmManager schedule generation
  const custom = await localApiRequest('/api/reminders/custom', {
    method: 'POST',
    body: JSON.stringify({
      title: '二刷操作系统死锁错题',
      body: '集中攻克银行家算法',
      scheduledAt: `${addDays(today, 1)} 20:00`,
    }),
  })
  assert.ok(custom.id)

  const alarms = buildUpcomingNativeAlarms(loadDb())
  assert.ok(alarms.length >= 2)
  assert.ok(alarms.some(a => a.title.includes('二刷操作系统死锁错题')))
})

test('standalone local engine: AI configs, overdue rebalance, and test reminder work offline', async () => {
  resetDb()
  const saved = await localApiRequest('/api/ai-configs', {
    method: 'POST',
    body: JSON.stringify({
      name: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test-key',
      model: 'deepseek-chat',
      isDefault: true,
    }),
  })
  assert.equal(saved.name, 'deepseek')
  const active = await localApiRequest('/api/ai-configs/default/active')
  assert.equal(active.model, 'deepseek-chat')

  const today = formatLocalDate()
  const course = await localApiRequest('/api/planner/courses', {
    method: 'POST',
    body: JSON.stringify({
      name: '数据结构',
      examDate: addDays(today, 8),
      topics: ['二叉树', '图论最短路'],
    }),
  })
  await localApiRequest('/api/planner/tasks', {
    method: 'POST',
    body: JSON.stringify({
      courseId: course.id,
      taskDate: addDays(today, -2),
      title: '逾期任务测试',
      plannedMinutes: 45,
    }),
  })
  const reb = await localApiRequest('/api/planner/rebalance', { method: 'POST', body: '{}' })
  assert.equal(reb.movedCount, 1)

  const testRem = await localApiRequest('/api/reminders/test', { method: 'POST' })
  assert.equal(testRem.ok, true)
  const due = await localApiRequest('/api/reminders/due')
  assert.ok(due.notifications.some(n => n.rule === 'test'))
})

test('standalone AI chat accepts imported exam files, passes content to LLM, and runs HITL ingest', async () => {
  resetDb()
  await localApiRequest('/api/ai-configs', {
    method: 'POST',
    body: JSON.stringify({
      name: 'mock-llm',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-mock',
      model: 'mock-vision',
      isDefault: true,
    }),
  })

  const examDate = addDays(formatLocalDate(), 9)
  let capturedBody = null
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    capturedBody = JSON.parse(init.body)
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [
            {
              message: {
                content: '我已读取你的期末考试安排文件，建议一键导入并生成复习计划。',
                tool_calls: [
                  {
                    id: 'call_ingest_1',
                    type: 'function',
                    function: {
                      name: 'ingest_study_info',
                      arguments: JSON.stringify({
                        kind: 'exam_schedule',
                        text: `计算机组成原理 ${examDate} 09:00 教A-202`,
                        autoPlan: true,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }
      },
    }
  }

  try {
    const res = await agentChatLocal('', '', [
      {
        name: '期末考试表.txt',
        size: 128,
        kind: 'text',
        text: `计算机组成原理 ${examDate} 09:00 教A-202`,
      },
    ])
    assert.ok(capturedBody)
    const userPayload = capturedBody.messages.find(m => m.role === 'user')
    assert.match(userPayload.content, /期末考试表\.txt/)
    assert.match(userPayload.content, /计算机组成原理/)
    assert.equal(res.pending.length, 1)
    assert.equal(res.pending[0].name, 'ingest_study_info')
    assert.equal(res.messages[0].attachments[0].name, '期末考试表.txt')

    // Approve HITL proposal -> course & study plan created locally
    const resumed = await agentResumeLocal(res.threadId, [{ type: 'approve' }])
    assert.equal(resumed.pending.length, 0)
    const overview = await localApiRequest('/api/planner/overview')
    assert.ok(overview.courses.some(c => c.name.includes('计算机组成原理')))
    assert.ok(overview.todayTasks.length + overview.upcomingTasks.length > 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('standalone AI chat directly generates standardized question banks via HITL and prose JSON fallback', async () => {
  resetDb()
  await localApiRequest('/api/ai-configs', {
    method: 'POST',
    body: JSON.stringify({
      name: 'mock-llm',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-mock',
      model: 'mock-model',
      isDefault: true,
    }),
  })
  // Add a matching exam course to verify auto-linking
  await localApiRequest('/api/planner/courses', {
    method: 'POST',
    body: JSON.stringify({
      name: '遥感原理与方法',
      examDate: addDays(formatLocalDate(), 10),
    }),
  })

  const origFetch = globalThis.fetch
  let callNum = 0
  globalThis.fetch = async () => {
    callNum += 1
    if (callNum === 1) {
      // Turn 1: standard tool_calls with single, multi, fill (___), judge (auto-converted), and essay
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{
              message: {
                content: '我为你整理了 5 道遥感原理核心模拟题，确认后即可直接刷题。',
                tool_calls: [{
                  id: 'call_bank_1',
                  type: 'function',
                  function: {
                    name: 'create_question_bank',
                    arguments: JSON.stringify({
                      name: '遥感原理与方法 · 高频考点模拟卷',
                      subject: '遥感原理与方法',
                      questions: [
                        {
                          type: 'single',
                          question: '导致晴朗天空呈蓝色的主要大气散射类型是？',
                          options: ['A. 米氏散射', 'B. 瑞利散射', 'C. 非选择性散射', 'D. 拉曼散射'],
                          answer: 'B',
                          explanation: '瑞利散射与波长四次方成反比，短波蓝光散射最强。',
                        },
                        {
                          type: 'multi',
                          question: '以下属于辐射纠正步骤的有？',
                          options: [
                            { label: 'A', text: '传感器辐射定标' },
                            { label: 'B', text: '大气校正' },
                            { label: 'C', text: '地形辐射校正' },
                            { label: 'D', text: '投影变换' },
                          ],
                          answer: 'ABC',
                        },
                        {
                          type: 'fill',
                          question: '植被指数 NDVI 的计算公式为 (NIR - Red) / (___ + ___)。',
                          answer: ['NIR', 'Red'],
                        },
                        {
                          type: 'judge',
                          question: '微波遥感具有全天时、全天候观测能力。',
                          answer: '正确',
                        },
                        {
                          type: 'essay',
                          question: '简述监督分类与非监督分类的主要区别。',
                          answer: '监督分类需要已知类别的训练样本，非监督分类按光谱特征自动聚类后再赋予类别语义。',
                        },
                      ],
                    }),
                  },
                }],
              },
            }],
          }
        },
      }
    }
    // Turn 2: prose JSON fallback (model without function calling)
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{
            message: {
              content: '给你生成了补充题库：\n```json\n{"name":"遥感变化检测补充卷","subject":"遥感原理与方法","questions":[{"type":"single","question":"图像差值法主要用于？","options":[{"label":"A","text":"变化检测"},{"label":"B","text":"辐射定标"}],"answer":"A"}]}\n```',
            },
          }],
        }
      },
    }
  }

  try {
    const res1 = await agentChatLocal('根据我的遥感课件生成一套模拟题库')
    assert.equal(res1.pending.length, 1)
    assert.equal(res1.pending[0].name, 'create_question_bank')

    const resumed1 = await agentResumeLocal(res1.threadId, [{ type: 'approve' }])
    assert.equal(resumed1.pending.length, 0)
    const lastMsg = resumed1.messages[resumed1.messages.length - 1].content
    assert.match(lastMsg, /#\/quiz\/\d+/)

    const banks = await localApiRequest('/api/banks')
    assert.equal(banks.length, 1)
    const bank = banks[0]
    assert.equal(bank.questions.length, 5)
    assert.equal(bank.questions[0].options[1].label, 'B')
    assert.deepEqual(bank.questions[1].answer, ['A', 'B', 'C'])
    assert.match(bank.questions[2].question, /\(__①__\)/)
    assert.equal(bank.questions[3].type, 'single')
    assert.equal(bank.questions[3].answer, 'A')

    // Verify auto-linked to matching exam course
    const overview = await localApiRequest('/api/planner/overview')
    assert.equal(overview.courses[0].bankId, bank.id)

    // Turn 2: prose JSON fallback produces HITL card too
    const res2 = await agentChatLocal('再给我出一份变化检测补充卷', res1.threadId)
    assert.equal(res2.pending.length, 1)
    assert.equal(res2.pending[0].name, 'create_question_bank')
    await agentResumeLocal(res2.threadId, [{ type: 'approve' }])
    const banksAfter = await localApiRequest('/api/banks')
    assert.equal(banksAfter.length, 2)
  } finally {
    globalThis.fetch = origFetch
  }
})
