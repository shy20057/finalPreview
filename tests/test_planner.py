"""Unit & HTTP API tests for the FinalPrep study planner, mobile notifications, and agent tools."""

import io
import os
import pathlib
import sys
import tempfile
import unittest
import zipfile
from datetime import date, datetime, timedelta, timezone

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

_TMP = pathlib.Path(tempfile.mkdtemp(prefix="quiz-planner-test-"))
os.environ["QUIZ_DB_PATH"] = str(_TMP / "planner.db")
os.environ["QUIZ_CHECKPOINT_PATH"] = str(_TMP / "planner-checkpoints.db")
os.environ["JWT_SECRET"] = "test-only-secret"

from fastapi.testclient import TestClient  # noqa: E402
from langchain_core.language_models.chat_models import BaseChatModel  # noqa: E402
from langchain_core.messages import AIMessage  # noqa: E402
from langchain_core.outputs import ChatGeneration, ChatResult  # noqa: E402

from app import agent as agent_module  # noqa: E402
from app import db  # noqa: E402
from app import planner as planner_module  # noqa: E402
from app.main import app  # noqa: E402


class FakePlannerModel(BaseChatModel):
    calls: list = []
    done: bool = False

    @property
    def _llm_type(self) -> str:
        return "fake-planner"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs) -> ChatResult:
        if not self.done and self.calls:
            call = self.calls.pop(0)
            message = AIMessage(
                content="",
                tool_calls=[{"name": call["name"], "args": call["args"], "id": call.get("id", "call_plan_1")}],
            )
            self.done = True
        else:
            message = AIMessage(content="期末复习计划与提醒已处理完毕。")
        return ChatResult(generations=[ChatGeneration(message=message)])


class StudyPlannerAndReminderTest(unittest.TestCase):
    def setUp(self):
        self._db_file = str(_TMP / f"{self._testMethodName}.db")
        db.use_database(self._db_file)
        db.init()
        self._orig_build_model = agent_module.build_model

    def tearDown(self):
        agent_module.build_model = self._orig_build_model

    def _register(self, client, username="student1", password="password123"):
        resp = client.post("/api/auth/register", json={"username": username, "password": password})
        self.assertEqual(resp.status_code, 200)
        token = resp.json()["token"]
        return {"Authorization": f"Bearer {token}"}, resp.json()["user"]["id"]

    def test_course_wrongbook_linkage_and_backward_plan_generation(self):
        with TestClient(app) as client:
            headers, _ = self._register(client, "alice_plan")
            other_headers, _ = self._register(client, "bob_plan")

            # Seed a bank and history with 2 wrong questions
            bank = client.post(
                "/api/banks",
                headers=headers,
                json={"name": "操作系统期末库", "subject": "OS", "questions": [{"id": 1, "question": "死锁四个必要条件"}]},
            ).json()
            client.post(
                "/api/history",
                headers=headers,
                json={
                    "bankId": bank["id"],
                    "bankName": bank["name"],
                    "correctCount": 3,
                    "wrongCount": 2,
                    "totalQuestions": 5,
                    "wrongQuestions": [{"id": 1, "question": "死锁"}, {"id": 2, "question": "分页"}],
                },
            )

            exam_date = (planner_module.now_local().date() + timedelta(days=10)).isoformat()
            course_resp = client.post(
                "/api/planner/courses",
                headers=headers,
                json={
                    "name": "操作系统",
                    "examDate": exam_date,
                    "examTime": "09:00",
                    "credit": 4,
                    "mastery": 2,
                    "bankId": bank["id"],
                    "topics": ["进程调度", "死锁与银行家算法", "内存分页"],
                },
            )
            self.assertEqual(course_resp.status_code, 200)
            course = course_resp.json()
            self.assertEqual(course["wrongCount"], 2)
            self.assertEqual(course["accuracy"], 60)

            # User isolation: bob cannot see alice's courses
            self.assertEqual(client.get("/api/planner/courses", headers=other_headers).json(), [])

            # Generate scientific plan (80% budget rule + spaced repetition + exam-eve protection)
            gen = client.post("/api/planner/generate", headers=headers, json={"dailyHours": 5})
            self.assertEqual(gen.status_code, 200)
            gen_body = gen.json()
            self.assertEqual(gen_body["dailyBudgetMinutes"], 240)  # 80% of 300m
            self.assertEqual(gen_body["dailyBufferMinutes"], 60)
            self.assertGreaterEqual(gen_body["createdCount"], 6)

            tasks = client.get("/api/planner/tasks", headers=headers).json()
            task_types = {t["taskType"] for t in tasks}
            self.assertIn("new", task_types)
            self.assertIn("review", task_types)
            self.assertIn("mistakes", task_types)
            self.assertIn("eve", task_types)

            # Exam-eve protection: no 'new' task scheduled on examDate - 1
            eve_date = (date.fromisoformat(exam_date) - timedelta(days=1)).isoformat()
            self.assertFalse(any(t["taskDate"] == eve_date and t["taskType"] == "new" for t in tasks))

    def test_rebalance_overdue_and_busy_day(self):
        with TestClient(app) as client:
            headers, user_id = self._register(client, "rebalance_user")
            today = planner_module.now_local().date()
            exam_date = (today + timedelta(days=7)).isoformat()
            course = client.post(
                "/api/planner/courses",
                headers=headers,
                json={"name": "计算机网络", "examDate": exam_date, "mastery": 2, "topics": ["TCP", "路由"]},
            ).json()

            # Insert an overdue pending task from 2 days ago
            yesterday = (today - timedelta(days=2)).isoformat()
            task = client.post(
                "/api/planner/tasks",
                headers=headers,
                json={
                    "courseId": course["id"],
                    "title": "补做 TCP 拥塞控制",
                    "taskDate": yesterday,
                    "plannedMinutes": 40,
                    "taskType": "new",
                },
            ).json()

            rebal = client.post("/api/planner/rebalance", headers=headers, json={})
            self.assertEqual(rebal.status_code, 200)
            self.assertEqual(rebal.json()["movedCount"], 1)

            updated = db.row("SELECT taskDate FROM study_tasks WHERE id = ? AND userId = ?", (task["id"], user_id))
            self.assertGreaterEqual(updated["taskDate"], today.isoformat())

    def test_smart_reminders_quiet_hours_idempotency_and_auto_skip(self):
        with TestClient(app) as client:
            headers, user_id = self._register(client, "notif_user")
            today = planner_module.now_local().date()
            course = client.post(
                "/api/planner/courses",
                headers=headers,
                json={"name": "数据库", "examDate": (today + timedelta(days=5)).isoformat(), "topics": ["B+树", "事务"]},
            ).json()
            task = client.post(
                "/api/planner/tasks",
                headers=headers,
                json={
                    "courseId": course["id"],
                    "title": "数据库 · 事务隔离级别",
                    "taskDate": today.isoformat(),
                    "plannedMinutes": 45,
                    "taskType": "new",
                },
            ).json()

            tz = planner_module.get_tz("Asia/Shanghai")
            # 1) Quiet hours (01:00 Asia/Shanghai) -> must emit 0 reminders
            quiet_dt = datetime(today.year, today.month, today.day, 1, 0, tzinfo=tz).astimezone(timezone.utc)
            self.assertEqual(planner_module.evaluate_reminders_for_user(user_id, reference_utc=quiet_dt), [])

            # 2) Morning brief time (08:15 Asia/Shanghai) -> emits once, second call is idempotent
            morning_dt = datetime(today.year, today.month, today.day, 8, 15, tzinfo=tz).astimezone(timezone.utc)
            first = planner_module.evaluate_reminders_for_user(user_id, reference_utc=morning_dt)
            self.assertEqual(len(first), 1)
            self.assertEqual(first[0]["ruleType"], "morning_brief")
            second = planner_module.evaluate_reminders_for_user(user_id, reference_utc=morning_dt)
            self.assertEqual(second, [])

            # 3) Marking task done auto-skips pending task-linked reminder
            client.patch(f"/api/planner/tasks/{task['id']}", headers=headers, json={"status": "done"})
            notif = db.row("SELECT status FROM reminder_notifications WHERE id = ?", (first[0]["id"],))
            self.assertEqual(notif["status"], "skipped")

            # 4) Test notification + due polling marks delivered once
            test_resp = client.post("/api/reminders/test", headers=headers)
            self.assertEqual(test_resp.status_code, 200)
            due_1 = client.get("/api/reminders/due", headers=headers).json()["notifications"]
            self.assertTrue(any(n["ruleType"] == "test" for n in due_1))
            due_2 = client.get("/api/reminders/due", headers=headers).json()["notifications"]
            self.assertFalse(any(n["id"] == due_1[0]["id"] for n in due_2))

    def test_agent_schedule_phone_reminder_requires_hitl_approval(self):
        model = FakePlannerModel(
            calls=[
                {
                    "name": "schedule_phone_reminder",
                    "args": {
                        "title": "今晚刷高数错题",
                        "body": "完成 10 道积分错题",
                        "remind_at": "",
                    },
                }
            ]
        )
        agent_module.build_model = lambda config: model
        with TestClient(app) as client:
            headers, _ = self._register(client, "agent_plan_user")
            client.post(
                "/api/ai-configs",
                headers=headers,
                json={"name": "openai", "apiKey": "k", "model": "m", "isDefault": True},
            )
            chat = client.post("/api/agent/chat", headers=headers, json={"message": "今晚提醒我刷高数错题"})
            self.assertEqual(chat.status_code, 200)
            body = chat.json()
            self.assertEqual(body["status"], "awaiting_approval")
            self.assertEqual(body["pending"][0]["name"], "schedule_phone_reminder")

            # Approve
            resumed = client.post(
                "/api/agent/resume",
                headers=headers,
                json={"threadId": body["threadId"], "decisions": [{"type": "approve"}]},
            )
            self.assertEqual(resumed.status_code, 200)
            self.assertEqual(resumed.json()["status"], "done")

            logs = client.get("/api/reminders/logs", headers=headers).json()
            self.assertTrue(any(item["title"] == "今晚刷高数错题" for item in logs))

    def test_ingest_timetable_exam_schedule_and_docx_xlsx_auto_arrange(self):
        with TestClient(app) as client:
            headers, _ = self._register(client, "ingest_user")
            today = planner_module.now_local().date()
            d1 = (today + timedelta(days=9)).isoformat()
            d2 = (today + timedelta(days=12)).isoformat()

            # 1) Seed an existing bank so exam schedule auto-links to it
            bank = client.post(
                "/api/banks",
                headers=headers,
                json={"name": "操作系统期末题库", "subject": "操作系统", "questions": []},
            ).json()

            # 2) Ingest class timetable (pasted text)
            tt_resp = client.post(
                "/api/planner/ingest",
                headers=headers,
                json={
                    "kind": "auto",
                    "text": "周一 1-2节 操作系统 教101\n周一 3-4节 线性代数 教102\n周三 14:00-15:40 计算机网络 教204",
                    "autoPlan": False,
                },
            )
            self.assertEqual(tt_resp.status_code, 200)
            tt_body = tt_resp.json()
            self.assertEqual(tt_body["kind"], "timetable")
            self.assertEqual(tt_body["importedTimetableCount"], 3)

            tt_list = client.get("/api/planner/timetable", headers=headers).json()
            self.assertGreater(tt_list["weekdayClassMinutes"]["1"], tt_list["weekdayClassMinutes"]["3"])

            # 3) Ingest final exam schedule (Excel .xlsx multipart upload)
            xlsx_buf = io.BytesIO()
            with zipfile.ZipFile(xlsx_buf, "w") as zf:
                zf.writestr(
                    "xl/sharedStrings.xml",
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                    f"<si><t>操作系统</t></si><si><t>{d1} 09:00</t></si><si><t>考场A201</t></si>"
                    f"<si><t>计算机网络</t></si><si><t>{d2} 14:00</t></si><si><t>考场B305</t></si>"
                    "</sst>",
                )
                zf.writestr(
                    "xl/worksheets/sheet1.xml",
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
                    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>'
                    '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" t="s"><v>5</v></c></row>'
                    "</sheetData></worksheet>",
                )
            xlsx_resp = client.post(
                "/api/planner/ingest",
                headers=headers,
                data={"kind": "exam_schedule", "autoPlan": "true"},
                files={"file": ("期末考试表.xlsx", xlsx_buf.getvalue(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            self.assertEqual(xlsx_resp.status_code, 200)
            xlsx_body = xlsx_resp.json()
            self.assertEqual(xlsx_body["importedCourseCount"], 2)
            self.assertIsNotNone(xlsx_body["planResult"])
            os_course = next(c for c in xlsx_body["importedCourses"] if c["name"] == "操作系统")
            self.assertEqual(os_course["bankId"], bank["id"])

            # 4) Ingest exam study material (.docx upload) -> extracts chapters, updates course topics, saves note, re-plans!
            docx_buf = io.BytesIO()
            with zipfile.ZipFile(docx_buf, "w") as zf:
                zf.writestr(
                    "word/document.xml",
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
                    "<w:p><w:r><w:t>第一章 进程调度与同步互斥</w:t></w:r></w:p>"
                    "<w:p><w:r><w:t>第二章 死锁检测与银行家算法</w:t></w:r></w:p>"
                    "<w:p><w:r><w:t>第三章 虚拟内存与页面置换</w:t></w:r></w:p>"
                    "</w:body></w:document>",
                )
            docx_resp = client.post(
                "/api/planner/ingest",
                headers=headers,
                data={"kind": "exam_material", "courseName": "操作系统", "autoPlan": "true", "saveNote": "true"},
                files={"file": ("操作系统复习提纲.docx", docx_buf.getvalue(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(docx_resp.status_code, 200)
            docx_body = docx_resp.json()
            self.assertIn("死锁检测与银行家算法", docx_body["extractedTopics"])
            self.assertIsNotNone(docx_body["savedNoteId"])
            self.assertGreater(docx_body["planResult"]["createdCount"], 0)

            notes = client.get("/api/notes/tree", headers=headers).json()
            self.assertTrue(any(n["id"] == docx_body["savedNoteId"] for n in notes))

    def test_agent_ingest_study_info_tool_requires_approval_and_auto_arranges(self):
        today = planner_module.now_local().date()
        exam_d = (today + timedelta(days=8)).isoformat()
        model = FakePlannerModel(
            calls=[
                {
                    "name": "ingest_study_info_tool",
                    "args": {
                        "text": f"数据结构 {exam_d} 09:00 考场C102 4学分",
                        "kind": "exam_schedule",
                        "auto_plan": True,
                    },
                }
            ]
        )
        agent_module.build_model = lambda config: model
        with TestClient(app) as client:
            headers, _ = self._register(client, "agent_ingest_user")
            client.post(
                "/api/ai-configs",
                headers=headers,
                json={"name": "openai", "apiKey": "k", "model": "m", "isDefault": True},
            )
            chat = client.post("/api/agent/chat", headers=headers, json={"message": "这是我的期末考试表，帮我整理并安排复习"})
            self.assertEqual(chat.status_code, 200)
            body = chat.json()
            self.assertEqual(body["status"], "awaiting_approval")
            self.assertEqual(body["pending"][0]["name"], "ingest_study_info_tool")

            resumed = client.post(
                "/api/agent/resume",
                headers=headers,
                json={"threadId": body["threadId"], "decisions": [{"type": "approve"}]},
            )
            self.assertEqual(resumed.status_code, 200)
            self.assertEqual(resumed.json()["status"], "done")

            overview = client.get("/api/planner/overview", headers=headers).json()
            self.assertTrue(any(c["name"] == "数据结构" for c in overview["courses"]))
            self.assertGreater(len(overview["todayTasks"]) + len(overview["upcomingTasks"]), 0)


if __name__ == "__main__":
    unittest.main()
