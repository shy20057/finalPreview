# FinalPrep - 期末复习题库与智能复习计划系统

<div align="center">

[![Version](https://img.shields.io/github/v/release/shy20057/finalPreview?color=blue&label=version)](https://github.com/shy20057/finalPreview/releases)
[![Platform](https://img.shields.io/badge/platform-Web%20%7C%20Android%20%7C%20Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](https://github.com/shy20057/finalPreview/releases)
[![Built with Vue](https://img.shields.io/badge/built%20with-Vue%203-green.svg)](https://vuejs.org/)

</div>

FinalPrep 是一个基于 Vue 3 + FastAPI 构建的期末复习、在线刷题与 AI 学习教练系统，支持单选题、多选题、填空题、简答题，提供练习模式、模拟考试、错题本、笔记系统与学习教练 Agent。

在原有 Web + FastAPI 架构基础上，当前分支补充了完整的 **期末复习规划、多格式资料导入、AI 直接出题与 Android 纯手机单机免电脑运行模式**（完全向后兼容原有 Web 远程后端与 `mobile/` uni-app 工程）：

- **科学倒推复习计划引擎**（Web + Android 单机 + FastAPI 后端）：支持按考试日期倒推排期、联动错题本薄弱项加权、课表满课日自动避让、艾宾浩斯 `D+1 / D+3 / D+7` 间隔复习、考前 24 小时保护与逾期任务一键平滑顺延。
- **Android 纯手机单机运行（免电脑后端）**：新增纯 Android Framework 原生壳 [`android/`](android/)（无需 AndroidX/HBuilderX，零外部 Maven 依赖），默认以本地持久化引擎运行在手机端，直连用户自配的 OpenAI 兼容大模型 API，并通过 `AlarmManager` + 原生系统通知通道实现定时提醒与重启自恢复；同时支持在「设置」中随时切回「远程电脑/云端后端模式」。
- **AI 助手多格式资料解析与直接生成题库**：在「AI 助手」与「复习计划 → 发资料自动整理」均支持多选导入 `.zip` / `.pdf`（基于离线 Mozilla PDF.js，支持 `FlateDecode` 压缩流、中文 CMap 字体及扫描件转图给多模态模型）/ `.pptx` / `.docx` / `.xlsx` / `.txt` / `.md` / `.csv` / 截图；AI 助手可直接调用 `create_question_bank` 生成四类标准题型，经 **人在环中（HITL）题库预览卡片审批** 后一键入库、关联考试科目并跳转刷题。
- **移动端体验与稳定性修复**：修复 `QuizView` 骨架屏与题目区 `v-if`/`v-else` key 碰撞导致的页面锁死问题、修复 PDF 数学符号 UTF-16 孤立代理引发严格 JSON 接口（如 DeepSeek）400 报错的问题，并加固题型渲染与本地存储容错。

> 原有 uni-app 移动端工程仍完整保留在 [`mobile/`](mobile/)（含新增的复习计划与 AI 助手页面适配）；Android 纯原生单机壳工程的完整构建、签名与架构说明见 [`docs/android-standalone.md`](docs/android-standalone.md)。

![首页](screenshots/home.png)

---

## 目录

- [核心功能与运行模式](#核心功能与运行模式)
- [AI 学习教练（人在环中）](#ai-学习教练人在环中)
- [技术架构与项目结构](#技术架构与项目结构)
- [快速开始（Web + 后端）](#快速开始web--后端)
- [Android 单机版 APK 构建与签名](#android-单机版-apk-构建与签名)
- [自动化测试与验证](#自动化测试与验证)
- [题库 JSON 格式规范](#题库-json-格式规范)
- [API 接口概览](#api-接口概览)
- [已知限制与安全声明](#已知限制与安全声明)
- [许可证](#许可证)

---

## 核心功能与运行模式

### 运行模式对比

| 运行模式 | 适用场景 | 数据存储 | AI 调用路径 | 定时提醒方式 |
|---|---|---|---|---|
| **Web + FastAPI 远程模式**（原有默认） | 电脑浏览器 / 局域网 / 云服务器部署 | 服务端 SQLite (`server/data/`) | 后端 LangGraph / DeepAgents | 后端提醒调度 + Web 通知 / Webhook (`ntfy`) |
| **Android 纯手机单机模式**（Android 壳默认） | 手机离线/外出独立使用，无需启动电脑 | 手机端本地持久化 (`localStorage` + 超限自动精简) | 手机直连用户配置的 OpenAI 兼容 API | Android 原生 `AlarmManager` 定时闹钟 + `NotificationChannel` + 开机自恢复 |

> 在 Android App 中可随时前往「设置 → 运行模式」在 **纯手机单机模式** 与 **远程后端模式** 之间切换。

### 功能模块一览

| 模块 | 说明 |
|---|---|
| 题库管理 | 内置新手引导题库、JSON 导入题库、**AI 助手基于课件直接生成题库** |
| 练习 / 考试模式 | 单选 / 多选 / 填空 / 简答四题型，练习即时判分、考试交卷统分、进度断点恢复 |
| 错题本与收藏 | 自动收录错题、按学科筛选重做，错题数据自动反哺复习计划薄弱项权重 |
| 历史记录与笔记 | 完整答题记录统计、题目笔记、层级文件夹 Markdown 笔记系统 |
| **期末复习计划** | 课程表 / 期末考试表 / 复习资料一键整理；科学倒推排期、艾宾浩斯复盘、逾期平滑顺延 |
| **多格式离线解析** | 浏览器/WebView 本地解析 `.zip`（递归解压 + UTF-8/GB18030 中文文件名兼容）、`.pdf`（离线 PDF.js + CJK CMap）、`.pptx`、`.docx`、`.xlsx`、文本与截图 |
| **手机原生提醒** | Android 8+ 高优先级通知通道、Android 13+ 通知权限申请、精确闹钟自动降级容错、重启自动恢复 |

---

## AI 学习教练（人在环中）

网页端与手机端均通过顶部/抽屉「AI 助手」进入。支持导入课程表、考试安排、讲义 PDF/ZIP/PPTX 或截图，与 AI 多轮对话辅助复习；所有写操作均先生成审批卡片等待用户 **批准 / 修改参数 / 拒绝** 后才执行。

### Agent 工具清单

| 工具名称 | 类型 | 作用 | 支持环境 |
|---|---|---|---|
| `list_banks` / `get_bank_questions` / `list_wrong_questions` / `search_notes` | 只读 | 查询题库、题目、错题与笔记 | FastAPI 后端 |
| `create_note` / `save_quiz_note` / `add_favorite` / `delete_note` | 写（HITL 审批） | 创建/删除笔记、保存题目笔记、收藏题目 | FastAPI 后端 |
| `add_exam_course` | 写（HITL 审批） | 新增期末考试科目与考试时间 | 单机引擎 + FastAPI 后端 |
| `generate_study_plan` | 写（HITL 审批） | 基于考试日期、课表与错题弱项生成科学倒推计划并同步提醒 | 单机引擎 + FastAPI 后端 |
| `rebalance_study_plan` | 写（HITL 审批） | 将逾期或冲突的复习任务平滑顺延到后续缓冲时段 | 单机引擎 + FastAPI 后端 |
| `schedule_phone_reminder` | 写（HITL 审批） | 创建单次自定义复习提醒并同步系统闹钟 | 单机引擎 + FastAPI 后端 |
| `ingest_study_info` | 写（HITL 审批） | 解析课程表 / 考试表 / 复习资料，自动入库建科、生成笔记并重排计划 | 单机引擎 + FastAPI 后端 |
| `create_question_bank` | 写（HITL 题库预览卡片审批） | 直接生成四类标准题型（支持新建或追加、自动关联考试科目与跳转刷题） | Android / 前端单机引擎（详见[已知限制](#已知限制与安全声明)） |

---

## 技术架构与项目结构

```text
┌─────────────────────────────────────┐   ┌────────────────────────────────────┐
│        Web / Android Frontend       │   │         Mobile (uni-app)           │
│   Vue 3 + Pinia + Router + Vite     │   │    Vue 3 + Pinia + App-Vue         │
│   ├─ documentParser (PDF.js+JSZip)  │   └─────────────────┬──────────────────┘
│   └─ local* 单机引擎 (离线/直连API)  │                     │
└──────────┬──────────────────┬───────┘                     │
           │ (单机模式直连)    │ (远程模式 HTTP API)          │
           ▼                  └──────────────┬──────────────┘
┌──────────────────────┐                     ▼
│  Android Native Shell│      ┌────────────────────────────────────┐
│  WebView + AlarmMgr  │      │         FastAPI Backend            │
│  + NotificationChnl  │      │  SQLite + LangGraph + Planner/Ingest│
└──────────────────────┘      └────────────────────────────────────┘
```

### 目录结构

```text
FinalPrep/
├── android/                         # Android 纯原生单机壳工程（Gradle 8.2.1 / AGP 8.2.1 / 无 AndroidX 依赖）
│   ├── app/src/main/java/com/finalprep/app/
│   │   ├── MainActivity.java        # 本地资源拦截、JSBridge、原生多选文件选择器
│   │   ├── AlarmScheduler.java      # AlarmManager 定时闹钟调度与持久化
│   │   ├── ReminderAlarmReceiver.java
│   │   ├── NotificationHelper.java  # Android 8+ 通知通道与 Android 13+ 权限适配
│   │   ├── BootReceiver.java        # 开机自动恢复已排程闹钟
│   │   ├── ReminderPollJobService.java
│   │   └── DocumentExtractor.java
│   └── app/build.gradle             # 通过环境变量读取 Release 签名配置（不含硬编码口令）
├── docs/
│   └── android-standalone.md        # Android 单机架构、离线解析与签名打包详细说明
├── scripts/
│   └── sync-pdfjs-assets.mjs        # 从 node_modules/pdfjs-dist 自动同步离线 worker/cmaps/fonts
├── server/                          # FastAPI 后端服务
│   ├── app/
│   │   ├── main.py                  # REST 路由（题库/错题/笔记/复习计划/资料整理/提醒/Agent）
│   │   ├── db.py                    # SQLite 数据层与表结构迁移
│   │   ├── planner.py               # 科学倒推复习计划与提醒调度引擎
│   │   ├── ingestion.py             # 课程表 / 考试表 / 复习资料解析与自动整理
│   │   ├── auth.py                  # JWT + bcrypt
│   │   └── agent.py                 # LangGraph 人在环中 Agent
│   └── requirements.txt
├── src/                             # Vue 3 前端源码
│   ├── components/                  # 题型组件、导航抽屉、弹窗、AI 解析面板等
│   ├── stores/                      # Pinia Store（bank/quiz/history/favorite/note/planner/agent/auth/app）
│   ├── views/                       # 全部页面视图（含 PlannerView / AgentView / QuizView / SettingsView）
│   ├── utils/
│   │   ├── documentParser.js        # 离线多格式文档解析（PDF.js + JSZip + UTF-16 清理 + 多文件公平预算）
│   │   ├── localStore.js            # 手机端本地持久化数据库（含 QuotaExceeded 自动精简与内存回退）
│   │   ├── localPlanner.js          # 端侧科学倒推规划与 Android 闹钟同步
│   │   ├── localIngestion.js        # 端侧课表/考表/资料整理与直连大模型提取
│   │   ├── localAgent.js            # 端侧直连大模型学习教练 + HITL + 题库生成规范化
│   │   ├── localBackend.js          # 端侧 `/api/*` 本地路由适配器
│   │   └── api.js                   # 本地单机 / 远程后端双模式统一请求入口
│   └── router/index.js
├── mobile/                          # 原有 uni-app 移动端工程（同步适配了 planner / agent 页面）
├── tests/                           # 前端 Node 测试 + 后端 Python 单元测试
├── START_GUIDE.md                   # 通用快速上手指南
└── vite.config.js
```

---

## 快速开始（Web + 后端）

### 环境要求

- **Node.js** >= 20（推荐 22+）
- **npm** >= 9
- **Python** >= 3.10（仅使用 FastAPI 远程后端时需要）
- **JDK 17 + Android SDK API 34 + Gradle 8.2.1**（仅编译 Android APK 时需要）

### 安装依赖

```bash
git clone https://github.com/shy20057/finalPreview.git
cd finalPreview

# 安装前端依赖
npm install

# （可选）安装后端依赖
pip install -r server/requirements.txt
```

> 说明：`npm run dev` 和 `npm run build` 会通过 `predev` / `prebuild` 自动执行 `scripts/sync-pdfjs-assets.mjs`，从 `node_modules/pdfjs-dist` 同步离线 `pdf.worker.min.mjs`、中文 `cmaps` 与 `standard_fonts` 到 `public/pdfjs/`（该目录已被 `.gitignore` 忽略，无需手动拷贝）。

### 启动开发服务

```bash
# 终端 1：启动前端开发服务器（http://localhost:5173）
npm run dev

# 终端 2：启动 FastAPI 后端服务（http://localhost:3000）
python -m uvicorn app.main:app --app-dir server --port 3000
```

### 生产构建

```bash
npm run build
npm run preview
```

---

## Android 单机版 APK 构建与签名

详细说明与排障指南请参阅 [`docs/android-standalone.md`](docs/android-standalone.md)。快速构建流程如下：

1. **构建前端并同步静态资源到 Android 工程**：
   ```bash
   npm run build
   # 将 dist/ 下全部文件复制到 android/app/src/main/assets/web/
   ```
   PowerShell 示例：
   ```powershell
   npm run build
   robocopy dist android\app\src\main\assets\web /E
   ```
2. **配置 Android SDK 路径**：
   - 设置环境变量 `ANDROID_HOME`（或创建 `android/local.properties` 写入 `sdk.dir=<你的 Android SDK 路径>`，该文件已被 `.gitignore` 忽略）。
3. **（可选）配置 Release 签名环境变量**：
   ```powershell
   $env:FINALPREP_KEYSTORE_PATH = "path/to/your-release.jks"
   $env:FINALPREP_KEYSTORE_PASSWORD = "<keystore-password>"
   $env:FINALPREP_KEY_ALIAS = "<key-alias>"
   $env:FINALPREP_KEY_PASSWORD = "<key-password>"
   ```
   > 仓库不包含任何 `.jks` 私钥与密码；若未设置上述环境变量，可直接执行 `assembleDebug` 生成测试安装包。
4. **编译 APK**：
   ```bash
   cd android
   gradle assembleRelease   # 或 gradle assembleDebug
   ```
   输出路径：`android/app/build/outputs/apk/release/app-release.apk`（或 `debug/app-debug.apk`）。

---

## 自动化测试与验证

### 前端与单机引擎测试（Node 内置测试框架）

```bash
node --test tests/document-parser.test.mjs tests/local-standalone.test.mjs tests/quiz-transition-root.test.mjs
```

覆盖范围：
- 真实 `FlateDecode` 压缩 PDF 文本提取（无二进制乱码）
- 递归 `.zip` 解压（含 PDF / PPTX / DOCX / XLSX 混合与 `__MACOSX` 过滤）
- 10 份大文件公平上下文截断预算（36,000 字符按头/中/尾分配）
- UTF-16 孤立代理对清理与截断边界防拆半（防止严格 `serde_json` 接口报 400）
- 端侧课表 + 考试表 + 资料整理 → 科学倒推排期 & Android 原生闹钟载荷生成
- 端侧 AI 聊天导入文件 + HITL 审批 + 直接生成标准化题库（含 `tool_calls` 与代码块 JSON 回退）
- `QuizView` 单根节点编译约束校验

### 后端规划与资料整理单元测试

```bash
python -m unittest tests.test_planner -v
```

覆盖范围：
- 课程表避让、错题弱项加权、考前 24h 保护、艾宾浩斯复盘与逾期平滑顺延
- 中文课程表 / 考试表 / 资料文本解析与入库流程

---

## 题库 JSON 格式规范

题库导入使用 UTF-8 编码的 `.json` 文件，直接保存 JSON 对象，不包含 Markdown 标题或代码块标记。顶层使用 `name`、`subject`、`questions`，不要添加 `bank` 包装层。

```json
{
  "name": "题库名称",
  "subject": "学科名称",
  "questions": [
    {
      "id": 1,
      "type": "single",
      "question": "单选题题目内容",
      "options": [
        { "label": "A", "text": "选项A" },
        { "label": "B", "text": "选项B" },
        { "label": "C", "text": "选项C" },
        { "label": "D", "text": "选项D" }
      ],
      "answer": "A",
      "score": 2,
      "explanation": "单选题解析"
    },
    {
      "id": 2,
      "type": "multi",
      "question": "多选题题目内容",
      "options": [
        { "label": "A", "text": "选项A" },
        { "label": "B", "text": "选项B" },
        { "label": "C", "text": "选项C" },
        { "label": "D", "text": "选项D" }
      ],
      "answer": ["A", "C"],
      "score": 2,
      "explanation": "多选题解析"
    },
    {
      "id": 3,
      "type": "fill",
      "question": "填空题：世界上最高的山峰是(__①__)",
      "blanks": 1,
      "answer": ["珠穆朗玛峰"],
      "score": 2,
      "explanation": "填空题解析"
    },
    {
      "id": 4,
      "type": "essay",
      "question": "简答题题目内容",
      "answer": "参考答案文本",
      "score": 5,
      "explanation": "简答题解析"
    }
  ]
}
```

单选答案为选项字母字符串，多选答案为选项字母数组；填空答案始终为字符串数组，长度等于 `blanks`；简答答案为字符串。判断题自动规范为 `single`（A「正确」/ B「错误」）。

---

## API 接口概览

| 分类 | 方法 | 路径 | 说明 |
|---|---|---|---|
| 题库 | GET / POST / PUT / DELETE | `/api/banks`, `/api/banks/:id` | 题库列表、导入、编辑与删除 |
| 答题与历史 | GET / POST / PUT / DELETE | `/api/history`, `/api/sessions` | 答题记录与断点进度持久化 |
| 笔记与收藏 | GET / POST / PUT / DELETE | `/api/notes`, `/api/notes/tree`, `/api/favorites` | 题目笔记、文件夹树笔记与收藏 |
| 复习计划 | GET / POST / PUT / DELETE | `/api/planner/overview`, `/api/planner/courses`, `/api/planner/tasks`, `/api/planner/generate`, `/api/planner/rebalance` | 考试科目、任务增删改、科学倒推排期与顺延重排 |
| 资料自动整理 | POST / DELETE | `/api/planner/ingest`, `/api/planner/timetable/:id`, `/api/planner/materials/:id` | 课表、考试表、复习资料解析入库 |
| 通知提醒 | GET / PUT / POST | `/api/reminders/settings`, `/api/reminders/due`, `/api/reminders/custom`, `/api/reminders/test` | 提醒偏好、到点拉取、自定义提醒与测试推送 |
| AI 教练 | POST / GET | `/api/agent/chat`, `/api/agent/resume`, `/api/agent/history`, `/api/agent/threads` | 对话、人在环中审批恢复与历史会话管理 |

---

## 已知限制与安全声明

1. **API Key 与数据隐私**：在 Android 单机模式下，用户填写的大模型 API Key 仅保存在本机 `localStorage` 中，并由手机直接请求用户指定的 API Base URL，不经过任何第三方中转服务器。请勿在公共设备上保存个人 Key。
2. **构建产物与私钥隔离**：本仓库通过 `.gitignore` 严格忽略 `*.apk`、`*.jks`、`android/local.properties`、`android/app/src/main/assets/web/` 与 `public/pdfjs/`，不会提交任何签名私钥、口令或大体积安装包。
3. **扫描版 PDF 处理**：对于纯图片扫描件 PDF（无内嵌文字层），离线解析器会自动将前 3 页渲染为 JPEG 并随消息发送；需要用户配置的模型支持多模态视觉（Vision）能力才能识图，纯文本模型无法读取扫描件内容。
4. **单机与远端工具差异**：`create_question_bank`（AI 对话直接生成题库）当前实现于前端单机引擎（[`src/utils/localAgent.js`](src/utils/localAgent.js)）；FastAPI 远端模式（[`server/app/agent.py`](server/app/agent.py)）后续可按相同 schema 对齐补充。
5. **国产 Android 系统后台保活**：在小米 / 华为 / OPPO / vivo 等深度定制 ROM 上，为确保 `AlarmManager` 定时提醒在熄屏或清理后台后准时触发，建议在系统设置中授予「通知权限」「闹钟与提醒权限」并关闭电池优化。

---

## 许可证

MIT License
