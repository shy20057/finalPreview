# FinalPrep 快速启动指南

## 1. Web + FastAPI 完整开发模式

```bash
# 安装前端依赖
npm install

# 启动前端（自动同步离线 PDF.js 资源，访问 http://localhost:5173）
npm run dev
```

另开一个终端启动后端（可选，仅使用远程服务端模式时需要）：

```bash
pip install -r server/requirements.txt
python -m uvicorn app.main:app --app-dir server --host 0.0.0.0 --port 3000
```

---

## 2. Android 纯手机单机模式（免电脑后端）

1. 按 [`docs/android-standalone.md`](docs/android-standalone.md) 构建并安装 APK。
2. 首次打开 App 时授予「通知权限」。
3. 进入「设置 → AI 大模型配置」，选择常用厂商预设（DeepSeek / 阿里百炼 / SiliconFlow / 智谱 GLM / Kimi / MiniMax / OpenAI）并填入 API Key。
4. 即可在手机本地离线使用：
   - **复习计划 → 发资料自动整理**：上传课程表、期末考试表、复习资料（`.zip`/`.pdf`/`.pptx`/`.docx`/`.xlsx`/文本/截图）自动建科并倒推排期，自动同步手机原生闹钟提醒。
   - **AI 助手**：点左侧「📎 文件」导入课件，让 AI 提取重点、重排复习任务，或直接生成四类标准题型题库（审批后一键进入刷题）。

---

## 3. 运行自动化测试

```bash
# 前端解析器、单机引擎与视图约束测试
node --test tests/document-parser.test.mjs tests/local-standalone.test.mjs tests/quiz-transition-root.test.mjs

# 后端规划与资料整理单元测试
python -m unittest tests.test_planner -v
```
