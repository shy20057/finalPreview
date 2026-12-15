# Android 纯手机单机版与端侧复习智能体说明

本文档面向开发者与贡献者，说明 FinalPrep 在 `android/` 原生壳工程与 `src/utils/local*.js` 端侧引擎上的架构设计、关键修复、构建签名与验证流程。

---

## 1. 设计目标

1. **零电脑依赖**：学生在手机上安装 APK 后，填入自己的 OpenAI 兼容大模型 API（如 DeepSeek、阿里百炼、SiliconFlow、智谱 GLM、Kimi、MiniMax、OpenAI），即可完成课表整理、倒推复习规划、多格式课件解析、AI 直接出题与系统闹钟提醒，无需在电脑上启动 Python 服务。
2. **零破坏兼容**：保留原有的 Web + FastAPI 远程模式和 `mobile/` uni-app 工程；在「设置 → 运行模式」中可随时切换回远程后端。
3. **极简原生壳、离线可编译**：`android/` 仅依赖 Android Framework 标准库（`android.useAndroidX=false`），无第三方 Maven 依赖，适合离线/内网快速编译。

---

## 2. 核心架构与文件清单

### 2.1 端侧引擎（`src/utils/`）

| 文件 | 职责 |
|---|---|
| `src/utils/localStore.js` | 本地数据库 `finalprep-local-db-v1` 读写；支持 Node 测试内存回退，以及浏览器 `QuotaExceededError` 时自动精简旧对话附件原文并保持内存/存储状态一致 |
| `src/utils/documentParser.js` | 离线多格式文档解析：Mozilla PDF.js（`legacy/build/pdf.mjs` + `Promise.withResolvers` 兼容旧版 Android WebView）、JSZip 递归解压（UTF-8 失败自动回退 GB18030 处理 Windows 中文文件名，忽略 `__MACOSX`）、纯 JS 解析 `.pptx`/`.docx`/`.xlsx`、扫描件 PDF 转 JPEG、36,000 字符多文件公平预算（头 60% + 中 20% + 尾 20%）、UTF-16 孤立代理对深度清理 |
| `src/utils/localPlanner.js` | 科学倒推排期引擎：按考试日期倒推、课表每日课时扣除、错题本薄弱项加权、`D+1/D+3/D+7` 间隔复习、考前 24 小时保护、逾期任务平滑顺延，并生成未来 7 天原生闹钟列表同步给 Android `AlarmManager` |
| `src/utils/localIngestion.js` | 课程表、期末考试表、复习资料本地确定性解析 + 可选直连大模型 JSON 结构化提取与自动生成复习笔记 |
| `src/utils/localAgent.js` | 手机直连大模型学习教练（HITL 审批）：支持多文件对话附件、失败消息自动回滚、工具调用与代码块 JSON 回退、`create_question_bank` 题库规范化（判断题自动转单选、选项去重、多选字母校验、填空 `blanks` 对齐） |
| `src/utils/localBackend.js` | 端侧 `/api/*` 路由层，使原有 Pinia Store 无需大幅重写即可在单机模式无缝运行 |

### 2.2 Android 原生壳（`android/app/src/main/java/com/finalprep/app/`）

| 文件 | 职责 |
|---|---|
| `MainActivity.java` | 通过 `shouldInterceptRequest` 将 `http://finalprep.local/*` 映射到 `assets/web/*`；屏蔽无外网环境下的 Google Fonts 阻塞；提供原生多选文件选择器（`ACTION_OPEN_DOCUMENT` + `EXTRA_ALLOW_MULTIPLE`）；暴露 `window.FinalPrepAndroid` JSBridge |
| `NotificationHelper.java` | 创建高优先级通知通道 `finalprep_reminders`，适配 Android 13+ `POST_NOTIFICATIONS` 动态权限与点击通知深链跳转 |
| `AlarmScheduler.java` & `ReminderAlarmReceiver.java` | 将端侧同步的提醒写入 `SharedPreferences` 并通过 `AlarmManager` 排程（Android 12+ 自动检查 `canScheduleExactAlarms()`，无精确权限时安全降级 `setAndAllowWhileIdle`） |
| `BootReceiver.java` | 监听 `BOOT_COMPLETED` 重启后自动恢复全部未过期闹钟 |
| `ReminderPollJobService.java` | 远程后端模式下的后台轮询任务（单机模式自动停用） |

---

## 3. 关键缺陷修复记录

1. **进入 AI 生成题库后卡死在骨架屏且无法跳转其他功能界面**
   - **根因**：`src/views/QuizView.vue` 中 `v-if="quizLoading"`（Vue 3 编译器自动分配 `key: 0`）与 `v-else :key="quizStore.currentIndex"`（第 1 题为 `0`）产生同标签同 key 碰撞，加载完成瞬间 Vue 错误复用并尝试移除静态提升节点 `skeleton-title`，抛出 `Cannot read properties of null (reading 'parentNode')`，遗留未挂载的 `<SingleChoice>` VNode；切页时进一步抛出 `Cannot destructure property 'bum' of 'P' as it is null`，彻底中断 `<Transition>` 路由切换。
   - **修复**：为 `QuizView` 三个条件分支设置显式互斥字符串 `key`（`quiz-loading` / `quiz-empty` / ``q-${bankId}-${currentIndex}``）；为 `App.vue` 路由过渡增加 `mode="out-in"`、`:key="route.fullPath"` 和 `onErrorCaptured` 兜底；修复移动端题目导航 `@jump` 自动收起、AI 对话内链拦截走 `router.push`、以及 `MobileDrawer` 路由变化自动关闭。
2. **多份中文课件 PDF 上传 DeepSeek 报 HTTP 400 (`unexpected end of hex escape`)**
   - **根因**：PDF 中的数学公式或生僻字符含 UTF-16 代理对，`.slice()` 截断将高低代理劈开产生孤立代理，被严格遵循 RFC 8259 的 `serde_json` 拒绝。
   - **修复**：在 `documentParser.js` 实现 `sanitizeUnicodeForJson()` 并在提取后、截断后以及请求体深拷贝前三次清理，同时在请求失败时自动回滚本轮脏消息。
3. **PDF 压缩二进制流 (`FlateDecode`) 无法读取 & 缺少 `.zip` / `.pptx` 支持**
   - **修复**：引入 `pdfjs-dist` 与 `jszip`，自动同步离线 worker、169 份 CJK CMap 与 16 份标准字体，支持离线解析压缩中文 PDF 与递归解压 GBK/UTF-8 编码的 ZIP 压缩包。

---

## 4. 本地构建与签名指南

### 4.1 前置要求

- Node.js >= 20、npm >= 9
- JDK 17（`JAVA_HOME` 指向 JDK 17）
- Android SDK Platform 34 & Build-Tools 34.0.0（`ANDROID_HOME` 指向 SDK 目录）
- Gradle 8.2.1

### 4.2 构建前端与同步 Web 资源

```bash
npm install
npm run build
```

`npm run build` 会自动先运行 `scripts/sync-pdfjs-assets.mjs` 将离线 PDF.js 资源同步至 `public/pdfjs/`，再将完整前端输出到 `dist/`。随后将 `dist/` 内容复制到 `android/app/src/main/assets/web/`：

```bash
# macOS / Linux
rm -rf android/app/src/main/assets/web
mkdir -p android/app/src/main/assets/web
cp -R dist/. android/app/src/main/assets/web/

# Windows PowerShell
robocopy dist android\app\src\main\assets\web /E
```

### 4.3 编译 Debug / Release APK

**Debug 包（无需签名密钥）**：

```bash
cd android
gradle assembleDebug
```

**签名 Release 包（通过环境变量提供本地 keystore，严禁将私钥提交至 Git）**：

```bash
# 生成本地签名密钥（首次）
keytool -genkeypair -v -keystore my-release.jks -keyalg RSA -keysize 2048 -validity 10000 -alias finalprep

# 注入环境变量后构建（Bash 示例）
export FINALPREP_KEYSTORE_PATH="$(pwd)/my-release.jks"
export FINALPREP_KEYSTORE_PASSWORD="<your-store-password>"
export FINALPREP_KEY_ALIAS="finalprep"
export FINALPREP_KEY_PASSWORD="<your-key-password>"

cd android
gradle assembleRelease
```

### 4.4 验证签名与包体信息

```bash
apksigner verify --verbose android/app/build/outputs/apk/release/app-release.apk
aapt2 dump badging android/app/build/outputs/apk/release/app-release.apk | head -n 20
```

---

## 5. 测试验证清单

```bash
# 1. 前端离线文档解析、单机引擎与 QuizView 单根节点约束测试
node --test tests/document-parser.test.mjs tests/local-standalone.test.mjs tests/quiz-transition-root.test.mjs

# 2. 后端规划引擎与资料整理测试（如已安装 Python 依赖）
python -m unittest tests.test_planner -v

# 3. 前端生产构建检查
npm run build
```
