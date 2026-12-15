"""Final-exam study planner and smart mobile notification scheduler.

Integrates the session-scoped study-planning and cron-scheduler guardrails:
- Backward planning from each course's exam date with an 80% daily capacity rule
  (20% buffer reserved for overruns and rebalancing).
- Spaced repetition intervals (D+1, D+3, D+7, compressed when exams are near)
  and exam-eve protection (no heavy new chapters 24h before an exam).
- Automatic linkage with FinalPrep's existing banks, history accuracy, and wrong
  questions so weak subjects receive higher marginal-utility priority.
- Timezone-aware (default ``Asia/Shanghai``), overlap-locked, idempotent smart
  reminder evaluation with quiet hours, daily caps, auto-skip on task completion,
  and optional offline phone push webhook delivery (ntfy / Bark / generic JSON).
"""

from __future__ import annotations

import asyncio
import json
import math
import re
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import date, datetime, time, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException

from . import db
from .auth import CurrentUser, current_user

try:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]
    ZoneInfoNotFoundError = Exception  # type: ignore[assignment,misc]

router = APIRouter()

DEFAULT_TIMEZONE = "Asia/Shanghai"
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

_SCHEDULER_LOCK = asyncio.Lock()
_SCHEDULER_TASK: asyncio.Task | None = None


# --------------------------------------------------------------------------
# Timezone & parsing helpers
# --------------------------------------------------------------------------


def get_tz(tz_name: str | None = None):
    name = (tz_name or DEFAULT_TIMEZONE).strip() or DEFAULT_TIMEZONE
    if ZoneInfo is not None:
        try:
            return ZoneInfo(name)
        except Exception:
            pass
    # Windows Python without tzdata package: fall back to UTC+8 for Asia/Shanghai
    if name in ("Asia/Shanghai", "Asia/Chongqing", "Asia/Hong_Kong", "Asia/Taipei"):
        return timezone(timedelta(hours=8))
    return timezone.utc


def now_local(tz_name: str | None = None, reference_utc: datetime | None = None) -> datetime:
    base = reference_utc or datetime.now(timezone.utc)
    if base.tzinfo is None:
        base = base.replace(tzinfo=timezone.utc)
    return base.astimezone(get_tz(tz_name))


def parse_date(value: str, field: str = "date") -> date:
    text = str(value or "").strip()
    if not DATE_RE.match(text):
        raise HTTPException(status_code=400, detail=f"{field} 必须为 YYYY-MM-DD 格式")
    try:
        return date.fromisoformat(text)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"{field} 日期无效：{text}") from None


def parse_hhmm(value: str, default: str) -> str:
    text = str(value or default).strip()
    if not TIME_RE.match(text):
        raise HTTPException(status_code=400, detail=f"时间格式无效（需 HH:MM）：{text}")
    return text


def _hhmm_to_minutes(hhmm: str) -> int:
    hour, minute = hhmm.split(":")
    return int(hour) * 60 + int(minute)


def is_in_quiet_hours(local_dt: datetime, quiet_start: str, quiet_end: str) -> bool:
    cur = local_dt.hour * 60 + local_dt.minute
    start = _hhmm_to_minutes(quiet_start)
    end = _hhmm_to_minutes(quiet_end)
    if start == end:
        return False
    if start < end:
        return start <= cur < end
    # Crosses midnight, e.g. 23:00 -> 07:30
    return cur >= start or cur < end


def parse_iso_utc(value: str) -> datetime:
    text = str(value or "").strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def to_utc_iso(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# --------------------------------------------------------------------------
# Settings helpers
# --------------------------------------------------------------------------


def get_reminder_settings(user_id: int) -> dict:
    record = db.row("SELECT * FROM reminder_settings WHERE userId = ?", (user_id,))
    if not record:
        now = db.now_iso()
        db.run(
            """INSERT OR IGNORE INTO reminder_settings
               (userId, enabled, timezone, dailyHours, morningTime, focusTime,
                leadMinutes, quietStart, quietEnd, maxPerDay, pushWebhookUrl, pushWebhookTopic, updatedAt)
               VALUES (?, 1, ?, 4.0, '08:00', '19:30', 20, '23:00', '07:30', 3, '', '', ?)""",
            (user_id, DEFAULT_TIMEZONE, now),
        )
        record = db.row("SELECT * FROM reminder_settings WHERE userId = ?", (user_id,)) or {}
    return {
        "userId": user_id,
        "enabled": bool(record.get("enabled", 1)),
        "timezone": record.get("timezone") or DEFAULT_TIMEZONE,
        "dailyHours": float(record.get("dailyHours") or 4.0),
        "morningTime": record.get("morningTime") or "08:00",
        "focusTime": record.get("focusTime") or "19:30",
        "leadMinutes": int(record.get("leadMinutes") if record.get("leadMinutes") is not None else 20),
        "quietStart": record.get("quietStart") or "23:00",
        "quietEnd": record.get("quietEnd") or "07:30",
        "maxPerDay": int(record.get("maxPerDay") if record.get("maxPerDay") is not None else 3),
        "pushWebhookUrl": record.get("pushWebhookUrl") or "",
        "pushWebhookTopic": record.get("pushWebhookTopic") or "",
        "updatedAt": record.get("updatedAt") or db.now_iso(),
    }


def update_reminder_settings(user_id: int, body: dict) -> dict:
    current = get_reminder_settings(user_id)
    enabled = bool(body["enabled"]) if "enabled" in body else current["enabled"]
    tz_name = str(body.get("timezone") or current["timezone"]).strip() or DEFAULT_TIMEZONE
    daily_hours = float(body.get("dailyHours") if body.get("dailyHours") is not None else current["dailyHours"])
    daily_hours = max(0.5, min(14.0, round(daily_hours, 2)))
    morning_time = parse_hhmm(body.get("morningTime"), current["morningTime"])
    focus_time = parse_hhmm(body.get("focusTime"), current["focusTime"])
    lead_minutes = int(body.get("leadMinutes") if body.get("leadMinutes") is not None else current["leadMinutes"])
    lead_minutes = max(0, min(120, lead_minutes))
    quiet_start = parse_hhmm(body.get("quietStart"), current["quietStart"])
    quiet_end = parse_hhmm(body.get("quietEnd"), current["quietEnd"])
    max_per_day = int(body.get("maxPerDay") if body.get("maxPerDay") is not None else current["maxPerDay"])
    max_per_day = max(1, min(12, max_per_day))
    webhook_url = str(
        body["pushWebhookUrl"] if "pushWebhookUrl" in body else current["pushWebhookUrl"]
    ).strip()[:500]
    webhook_topic = str(
        body["pushWebhookTopic"] if "pushWebhookTopic" in body else current["pushWebhookTopic"]
    ).strip()[:120]
    now = db.now_iso()

    db.run(
        """INSERT INTO reminder_settings
           (userId, enabled, timezone, dailyHours, morningTime, focusTime,
            leadMinutes, quietStart, quietEnd, maxPerDay, pushWebhookUrl, pushWebhookTopic, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(userId) DO UPDATE SET
             enabled = excluded.enabled,
             timezone = excluded.timezone,
             dailyHours = excluded.dailyHours,
             morningTime = excluded.morningTime,
             focusTime = excluded.focusTime,
             leadMinutes = excluded.leadMinutes,
             quietStart = excluded.quietStart,
             quietEnd = excluded.quietEnd,
             maxPerDay = excluded.maxPerDay,
             pushWebhookUrl = excluded.pushWebhookUrl,
             pushWebhookTopic = excluded.pushWebhookTopic,
             updatedAt = excluded.updatedAt""",
        (
            user_id,
            1 if enabled else 0,
            tz_name,
            daily_hours,
            morning_time,
            focus_time,
            lead_minutes,
            quiet_start,
            quiet_end,
            max_per_day,
            webhook_url,
            webhook_topic,
            now,
        ),
    )
    return get_reminder_settings(user_id)


# --------------------------------------------------------------------------
# Weakness analysis (links with FinalPrep banks & wrong book)
# --------------------------------------------------------------------------


def summarize_user_weakness(user_id: int) -> dict[str, Any]:
    banks = db.rows("SELECT id, name, subject, questions FROM banks WHERE userId = ?", (user_id,))
    history = db.rows(
        "SELECT bankId, bankName, correctCount, wrongCount, totalQuestions, wrongQuestions, date "
        "FROM history WHERE userId = ? ORDER BY date DESC",
        (user_id,),
    )

    wrong_by_bank: dict[int, dict[Any, dict]] = {}
    stats_by_bank: dict[int, dict[str, int]] = {}
    for rec in history:
        bank_id = rec.get("bankId")
        if bank_id is None:
            continue
        stat = stats_by_bank.setdefault(int(bank_id), {"correct": 0, "total": 0, "attempts": 0})
        stat["correct"] += int(rec.get("correctCount") or 0)
        stat["total"] += int(rec.get("totalQuestions") or 0)
        stat["attempts"] += 1
        bucket = wrong_by_bank.setdefault(int(bank_id), {})
        for q in db.loads(rec.get("wrongQuestions"), []):
            qid = q.get("id")
            if qid not in bucket:
                bucket[qid] = q

    by_bank: dict[int, dict[str, Any]] = {}
    for b in banks:
        bid = int(b["id"])
        st = stats_by_bank.get(bid, {"correct": 0, "total": 0, "attempts": 0})
        accuracy = round(st["correct"] / st["total"] * 100) if st["total"] > 0 else None
        wrongs = list(wrong_by_bank.get(bid, {}).values())
        by_bank[bid] = {
            "bankId": bid,
            "bankName": b["name"],
            "subject": b.get("subject") or "",
            "questionCount": len(db.loads(b.get("questions"), [])),
            "wrongCount": len(wrongs),
            "accuracy": accuracy,
            "attempts": st["attempts"],
            "sampleWrongs": [str(q.get("question") or "")[:60] for q in wrongs[:3]],
        }

    return {"byBank": by_bank, "banks": list(by_bank.values())}


def _decode_course(record: dict, weakness_by_bank: dict[int, dict], today: date) -> dict:
    exam_d = date.fromisoformat(record["examDate"])
    days_left = (exam_d - today).days
    bank_id = record.get("bankId")
    weak = weakness_by_bank.get(int(bank_id)) if bank_id is not None else None
    topics = db.loads(record.get("topics"), [])
    return {
        "id": record["id"],
        "name": record["name"],
        "examDate": record["examDate"],
        "examTime": record.get("examTime") or "09:00",
        "credit": float(record.get("credit") or 3.0),
        "mastery": int(record.get("mastery") or 3),
        "bankId": bank_id,
        "bankName": weak["bankName"] if weak else "",
        "wrongCount": weak["wrongCount"] if weak else 0,
        "accuracy": weak["accuracy"] if weak else None,
        "topics": topics if isinstance(topics, list) else [],
        "notes": record.get("notes") or "",
        "daysLeft": days_left,
        "createdAt": record.get("createdAt"),
        "updatedAt": record.get("updatedAt"),
    }


def _normalize_topics(raw: Any) -> list[str]:
    if isinstance(raw, list):
        items = [str(item).strip() for item in raw if str(item).strip()]
    elif isinstance(raw, str):
        items = [seg.strip() for seg in re.split(r"[,，;；\n]+", raw) if seg.strip()]
    else:
        items = []
    # Deduplicate while preserving order
    return list(dict.fromkeys(items))[:30]


def list_courses_enriched(user_id: int, today: date | None = None) -> list[dict]:
    settings = get_reminder_settings(user_id)
    cur_day = today or now_local(settings["timezone"]).date()
    weakness = summarize_user_weakness(user_id)["byBank"]
    records = db.rows(
        "SELECT * FROM exam_courses WHERE userId = ? ORDER BY examDate ASC, id ASC",
        (user_id,),
    )
    tasks = db.rows("SELECT courseId, status FROM study_tasks WHERE userId = ?", (user_id,))
    task_stats: dict[int, dict[str, int]] = {}
    for t in tasks:
        st = task_stats.setdefault(int(t["courseId"]), {"total": 0, "done": 0})
        st["total"] += 1
        if t["status"] == "done":
            st["done"] += 1

    result = []
    for rec in records:
        course = _decode_course(rec, weakness, cur_day)
        st = task_stats.get(int(rec["id"]), {"total": 0, "done": 0})
        course["totalTasks"] = st["total"]
        course["doneTasks"] = st["done"]
        course["completionPercent"] = round(st["done"] / st["total"] * 100) if st["total"] > 0 else 0
        result.append(course)
    return result


# --------------------------------------------------------------------------
# Course CRUD
# --------------------------------------------------------------------------


def create_course_record(user_id: int, body: dict) -> dict:
    name = str(body.get("name") or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="科目名称不能为空")
    exam_date = parse_date(body.get("examDate") or body.get("exam_date") or "", "examDate").isoformat()
    exam_time = parse_hhmm(body.get("examTime") or body.get("exam_time"), "09:00")
    credit = max(0.5, min(15.0, float(body.get("credit") or 3.0)))
    mastery = max(1, min(5, int(body.get("mastery") or 3)))
    bank_id = body.get("bankId") if body.get("bankId") not in ("", None) else body.get("bank_id")
    if bank_id is not None:
        bank_id = int(bank_id)
        if not db.row("SELECT id FROM banks WHERE id = ? AND userId = ?", (bank_id, user_id)):
            raise HTTPException(status_code=400, detail="关联题库不存在")
    topics = _normalize_topics(body.get("topics"))
    notes = str(body.get("notes") or "").strip()
    now = db.now_iso()
    course_id = db.run(
        """INSERT INTO exam_courses
           (userId, name, examDate, examTime, credit, mastery, bankId, topics, notes, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (user_id, name, exam_date, exam_time, credit, mastery, bank_id, db.dumps(topics), notes, now, now),
    )
    settings = get_reminder_settings(user_id)
    today = now_local(settings["timezone"]).date()
    weakness = summarize_user_weakness(user_id)["byBank"]
    rec = db.row("SELECT * FROM exam_courses WHERE id = ? AND userId = ?", (course_id, user_id))
    return _decode_course(rec or {}, weakness, today)


def update_course_record(user_id: int, course_id: int, body: dict) -> dict:
    existing = db.row("SELECT * FROM exam_courses WHERE id = ? AND userId = ?", (course_id, user_id))
    if not existing:
        raise HTTPException(status_code=404, detail="科目不存在")
    name = str(body.get("name") if "name" in body else existing["name"]).strip()
    if not name:
        raise HTTPException(status_code=400, detail="科目名称不能为空")
    exam_date = parse_date(
        body.get("examDate") if "examDate" in body else existing["examDate"], "examDate"
    ).isoformat()
    exam_time = parse_hhmm(body.get("examTime") if "examTime" in body else existing["examTime"], "09:00")
    credit = max(0.5, min(15.0, float(body["credit"] if "credit" in body else existing["credit"])))
    mastery = max(1, min(5, int(body["mastery"] if "mastery" in body else existing["mastery"])))
    if "bankId" in body:
        bank_id = int(body["bankId"]) if body["bankId"] not in ("", None) else None
        if bank_id is not None and not db.row("SELECT id FROM banks WHERE id = ? AND userId = ?", (bank_id, user_id)):
            raise HTTPException(status_code=400, detail="关联题库不存在")
    else:
        bank_id = existing.get("bankId")
    topics = _normalize_topics(body["topics"]) if "topics" in body else db.loads(existing.get("topics"), [])
    notes = str(body["notes"] if "notes" in body else existing.get("notes") or "").strip()
    now = db.now_iso()
    db.run(
        """UPDATE exam_courses
           SET name = ?, examDate = ?, examTime = ?, credit = ?, mastery = ?,
               bankId = ?, topics = ?, notes = ?, updatedAt = ?
           WHERE id = ? AND userId = ?""",
        (name, exam_date, exam_time, credit, mastery, bank_id, db.dumps(topics), notes, now, course_id, user_id),
    )
    db.run(
        "UPDATE study_tasks SET courseName = ?, bankId = ? WHERE courseId = ? AND userId = ?",
        (name, bank_id, course_id, user_id),
    )
    settings = get_reminder_settings(user_id)
    today = now_local(settings["timezone"]).date()
    weakness = summarize_user_weakness(user_id)["byBank"]
    rec = db.row("SELECT * FROM exam_courses WHERE id = ? AND userId = ?", (course_id, user_id))
    return _decode_course(rec or {}, weakness, today)


# --------------------------------------------------------------------------
# Scientific backward study plan generator & adaptive rebalancing
# --------------------------------------------------------------------------


def get_weekday_class_minutes(user_id: int) -> dict[int, int]:
    """Return total scheduled class minutes per ISO weekday (1=Mon .. 7=Sun)."""
    blocks = db.rows(
        "SELECT weekday, startTime, endTime FROM class_schedule_blocks WHERE userId = ?",
        (user_id,),
    )
    totals: dict[int, int] = {d: 0 for d in range(1, 8)}
    for b in blocks:
        wd = int(b.get("weekday") or 0)
        if 1 <= wd <= 7:
            try:
                dur = max(0, _hhmm_to_minutes(b["endTime"]) - _hhmm_to_minutes(b["startTime"]))
            except Exception:
                dur = 90
            totals[wd] += dur
    return totals


def _daily_budget_for_date(base_daily_budget: int, weekday_class_mins: dict[int, int], target: date) -> int:
    """Adjust a day's study budget based on class timetable load (more classes -> less study load)."""
    class_mins = weekday_class_mins.get(target.isoweekday(), 0)
    if class_mins <= 0:
        return base_daily_budget
    # Deduct 45% of class time from self-study capacity, keeping at least 45 minutes floor
    reduced = int(round(base_daily_budget - class_mins * 0.45))
    return max(45, reduced)


def generate_study_plan(
    user_id: int,
    *,
    daily_hours: float | None = None,
    preserve_done: bool = True,
    source: str = "planner",
    reference_today: date | None = None,
) -> dict[str, Any]:
    """Build a backward-planned, spaced-repetition, weakness-weighted, timetable-aware schedule."""
    settings = get_reminder_settings(user_id)
    if daily_hours is not None:
        settings = update_reminder_settings(user_id, {"dailyHours": daily_hours})

    today = reference_today or now_local(settings["timezone"]).date()
    courses = list_courses_enriched(user_id, today=today)
    active_courses = [c for c in courses if c["daysLeft"] >= 0]
    if not active_courses:
        raise HTTPException(status_code=400, detail="请先添加至少一门尚未开考的期末科目")

    # 80% capacity rule: keep 20% daily buffer for overruns and rebalancing.
    raw_daily_minutes = int(round(settings["dailyHours"] * 60))
    daily_budget = max(45, int(round(raw_daily_minutes * 0.8)))
    buffer_minutes = max(15, raw_daily_minutes - daily_budget)
    weekday_class_mins = get_weekday_class_minutes(user_id)

    day_load: dict[date, int] = {}

    def budget_of(d: date) -> int:
        return _daily_budget_for_date(daily_budget, weekday_class_mins, d)

    def pick_slot(preferred: date, min_day: date, max_day: date, minutes: int) -> date:
        if max_day < min_day:
            return min_day
        target = max(min_day, min(preferred, max_day))
        # Try exact day, then expand outward preferring days with spare timetable capacity
        best_day = target
        best_ratio = (day_load.get(target, 0) + minutes) / max(1, budget_of(target))
        if day_load.get(target, 0) + minutes <= budget_of(target):
            return target
        span = (max_day - min_day).days
        for delta in range(1, span + 1):
            for cand in (target - timedelta(days=delta), target + timedelta(days=delta)):
                if min_day <= cand <= max_day:
                    load = day_load.get(cand, 0)
                    cap = budget_of(cand)
                    if load + minutes <= cap:
                        return cand
                    ratio = (load + minutes) / max(1, cap)
                    if ratio < best_ratio:
                        best_ratio = ratio
                        best_day = cand
        return best_day

    generated: list[dict[str, Any]] = []

    # Sort courses by marginal-utility priority (urgency + weight + weakness)
    scored_courses = []
    for c in active_courses:
        days_left = max(1, c["daysLeft"])
        wrong_boost = 1.0 + min(1.5, c["wrongCount"] * 0.12)
        acc_boost = 1.25 if (c["accuracy"] is not None and c["accuracy"] < 70) else 1.0
        urgency = 10.0 / (days_left + 1.5)
        score = round(c["credit"] * (6 - c["mastery"]) * wrong_boost * acc_boost * (1.0 + urgency), 2)
        scored_courses.append((score, c))
    scored_courses.sort(key=lambda pair: (-pair[0], pair[1]["daysLeft"]))

    for priority_score, course in scored_courses:
        exam_d = date.fromisoformat(course["examDate"])
        days_left = (exam_d - today).days

        # 1) Exam-eve protection: reserve exam_d - 1 (or today if exam is tomorrow/today)
        #    for light review + mistakes + logistics; never dump heavy new chapters there.
        eve_day = exam_d - timedelta(days=1) if days_left >= 1 else today
        eve_desc = (
            f"考前轻复盘（严禁熬夜啃新章）：速览《{course['name']}》核心框架、错题本高频错题，"
            f"确认 {course['examDate']} {course['examTime']} 考场与证件。"
        )
        eve_mins = 40 if days_left >= 1 else 30
        generated.append(
            {
                "courseId": course["id"],
                "courseName": course["name"],
                "bankId": course["bankId"],
                "title": f"{course['name']} · 考前轻复盘与考场清单",
                "description": eve_desc,
                "taskDate": eve_day.isoformat(),
                "plannedMinutes": eve_mins,
                "taskType": "eve",
                "priority": priority_score + 5.0,
            }
        )
        day_load[eve_day] = day_load.get(eve_day, 0) + eve_mins

        # Study window for new learning & spaced reviews stops BEFORE exam-eve when possible
        last_heavy_day = exam_d - timedelta(days=2) if days_left >= 2 else today
        heavy_span = max(1, (last_heavy_day - today).days + 1)

        topics = course["topics"] or [
            f"核心概念与高频考点梳理",
            f"重点题型突破与主动回忆",
            f"综合真题模拟与薄弱项复盘",
        ]

        # 2) Linked wrong-book sprint block if mistakes exist
        if course["wrongCount"] > 0:
            mistake_day = pick_slot(
                today if days_left <= 3 else today + timedelta(days=min(1, heavy_span - 1)),
                today,
                last_heavy_day,
                40,
            )
            generated.append(
                {
                    "courseId": course["id"],
                    "courseName": course["name"],
                    "bankId": course["bankId"],
                    "title": f"{course['name']} · 错题本定向攻坚（{course['wrongCount']} 题）",
                    "description": (
                        f"优先清空关联题库中的 {course['wrongCount']} 道历史错题"
                        + (f"（当前正确率 {course['accuracy']}%）" if course["accuracy"] is not None else "")
                        + "，每题用自己的话复述错因并做同类题验证。"
                    ),
                    "taskDate": mistake_day.isoformat(),
                    "plannedMinutes": 40,
                    "taskType": "mistakes",
                    "priority": priority_score + 4.0,
                }
            )
            day_load[mistake_day] = day_load.get(mistake_day, 0) + 40

        # 3) Backward-spaced topic blocks + spaced repetition review nodes
        num_topics = len(topics)
        learn_window_days = max(1, int(math.ceil(heavy_span * 0.72)))
        for idx, topic in enumerate(topics):
            offset = int(round((idx / max(1, num_topics)) * max(0, learn_window_days - 1)))
            preferred_learn = today + timedelta(days=offset)
            learn_mins = 50 if course["mastery"] <= 2 else (45 if course["mastery"] == 3 else 35)
            learn_day = pick_slot(preferred_learn, today, last_heavy_day, learn_mins)
            generated.append(
                {
                    "courseId": course["id"],
                    "courseName": course["name"],
                    "bankId": course["bankId"],
                    "title": f"{course['name']} · 首轮攻坚：{topic}",
                    "description": (
                        f"主动回忆优先：先合书列「{topic}」知识框架，再完成 10-15 道对应练习题，"
                        "将易错点记入错题笔记。"
                    ),
                    "taskDate": learn_day.isoformat(),
                    "plannedMinutes": learn_mins,
                    "taskType": "new",
                    "priority": priority_score + max(0.0, (num_topics - idx) * 0.2),
                }
            )
            day_load[learn_day] = day_load.get(learn_day, 0) + learn_mins

            # Spaced repetition touchpoints: D+1, D+3, D+7 (only if before exam_d)
            remaining_after_learn = (exam_d - learn_day).days
            intervals = [1, 3, 7] if remaining_after_learn >= 8 else ([1, 3] if remaining_after_learn >= 4 else ([1] if remaining_after_learn >= 2 else []))
            for step_i, gap in enumerate(intervals):
                target_review = learn_day + timedelta(days=gap)
                max_review = exam_d - timedelta(days=1) if days_left >= 1 else exam_d
                if target_review > max_review:
                    continue
                rev_mins = 25 if step_i == 0 else 20
                rev_day = pick_slot(target_review, target_review, max_review, rev_mins)
                generated.append(
                    {
                        "courseId": course["id"],
                        "courseName": course["name"],
                        "bankId": course["bankId"],
                        "title": f"{course['name']} · D+{gap} 间隔巩固：{topic}",
                        "description": f"对抗遗忘曲线（第 {step_i + 1} 轮回忆）：不看笔记快速默写「{topic}」核心结论并重做该节错题。",
                        "taskDate": rev_day.isoformat(),
                        "plannedMinutes": rev_mins,
                        "taskType": "review",
                        "priority": priority_score + 1.5 - step_i * 0.2,
                    }
                )
                day_load[rev_day] = day_load.get(rev_day, 0) + rev_mins

        # 4) Full timed mock exam block when >= 3 days remain
        if days_left >= 3:
            mock_pref = exam_d - timedelta(days=2)
            mock_day = pick_slot(mock_pref, today, max(today, exam_d - timedelta(days=2)), 60)
            generated.append(
                {
                    "courseId": course["id"],
                    "courseName": course["name"],
                    "bankId": course["bankId"],
                    "title": f"{course['name']} · 全真限时模拟与查漏",
                    "description": f"开启考试模式限时刷一套《{course['name']}》综合题，记录错题并复盘时间分配。",
                    "taskDate": mock_day.isoformat(),
                    "plannedMinutes": 60,
                    "taskType": "mock",
                    "priority": priority_score + 3.0,
                }
            )
            day_load[mock_day] = day_load.get(mock_day, 0) + 60

    now = db.now_iso()
    with db.tx() as c:
        if preserve_done:
            c.execute("DELETE FROM study_tasks WHERE userId = ? AND status != 'done'", (user_id,))
        else:
            c.execute("DELETE FROM study_tasks WHERE userId = ?", (user_id,))
        for item in generated:
            c.execute(
                """INSERT INTO study_tasks
                   (userId, courseId, courseName, bankId, title, description, taskDate,
                    plannedMinutes, taskType, priority, status, source, createdAt, updatedAt)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)""",
                (
                    user_id,
                    item["courseId"],
                    item["courseName"],
                    item["bankId"],
                    item["title"],
                    item["description"],
                    item["taskDate"],
                    item["plannedMinutes"],
                    item["taskType"],
                    item["priority"],
                    source,
                    now,
                    now,
                ),
            )

    return {
        "ok": True,
        "createdCount": len(generated),
        "courseCount": len(active_courses),
        "dailyBudgetMinutes": daily_budget,
        "dailyBufferMinutes": buffer_minutes,
        "today": today.isoformat(),
    }


def rebalance_overdue_tasks(
    user_id: int,
    *,
    busy_date: str | None = None,
    available_minutes: int | None = None,
    reference_today: date | None = None,
) -> dict[str, Any]:
    """Triage protocol: smoothly redistribute overdue or overloaded tasks into upcoming buffers."""
    settings = get_reminder_settings(user_id)
    today = reference_today or now_local(settings["timezone"]).date()
    daily_budget = max(45, int(round(settings["dailyHours"] * 60 * 0.85)))

    courses_by_id = {
        c["id"]: c for c in db.rows("SELECT id, examDate, name FROM exam_courses WHERE userId = ?", (user_id,))
    }
    pending_tasks = db.rows(
        "SELECT * FROM study_tasks WHERE userId = ? AND status = 'pending' ORDER BY priority DESC, taskDate ASC, id ASC",
        (user_id,),
    )

    to_move: list[dict] = []
    day_load: dict[date, int] = {}
    busy_d = parse_date(busy_date, "busyDate") if busy_date else None

    for task in pending_tasks:
        td = date.fromisoformat(task["taskDate"])
        if td < today:
            to_move.append(task)
        else:
            day_load[td] = day_load.get(td, 0) + int(task["plannedMinutes"] or 30)

    # Also shed excess tasks from a declared busy day (e.g. "明天下午有实验课")
    if busy_d is not None and busy_d >= today:
        cap = max(0, int(available_minutes if available_minutes is not None else 60))
        busy_tasks = [
            t for t in pending_tasks
            if date.fromisoformat(t["taskDate"]) == busy_d and t["taskType"] != "eve"
        ]
        # Keep highest-priority tasks within cap, move lower-priority overflow
        busy_tasks.sort(key=lambda t: (-float(t.get("priority") or 0), int(t["id"])))
        used = sum(
            int(t["plannedMinutes"] or 30)
            for t in pending_tasks
            if date.fromisoformat(t["taskDate"]) == busy_d and t["taskType"] == "eve"
        )
        for task in busy_tasks:
            mins = int(task["plannedMinutes"] or 30)
            if used + mins <= cap:
                used += mins
            else:
                to_move.append(task)
                day_load[busy_d] = max(0, day_load.get(busy_d, 0) - mins)

    moved: list[dict[str, Any]] = []
    compressed: list[dict[str, Any]] = []
    now = db.now_iso()

    with db.tx() as c:
        for task in to_move:
            course = courses_by_id.get(task["courseId"])
            exam_d = date.fromisoformat(course["examDate"]) if course else (today + timedelta(days=7))
            if exam_d < today:
                c.execute(
                    "UPDATE study_tasks SET status = 'skipped', updatedAt = ? WHERE id = ? AND userId = ?",
                    (now, task["id"], user_id),
                )
                compressed.append({"id": task["id"], "title": task["title"], "reason": "科目已过考试日期"})
                continue

            mins = int(task["plannedMinutes"] or 30)
            last_day = max(today, exam_d - timedelta(days=1)) if exam_d > today else today
            chosen = today
            best_load = float("inf")
            span = (last_day - today).days
            for delta in range(span + 1):
                cand = today + timedelta(days=delta)
                if busy_d is not None and cand == busy_d:
                    continue
                load = day_load.get(cand, 0)
                if load + mins <= daily_budget:
                    chosen = cand
                    best_load = load
                    break
                if load < best_load:
                    best_load = load
                    chosen = cand

            # If still overloaded on tightest window, trim duration by 25% (minimum 15m)
            new_mins = mins
            if day_load.get(chosen, 0) + mins > daily_budget and mins > 20:
                new_mins = max(15, int(round(mins * 0.75)))

            c.execute(
                "UPDATE study_tasks SET taskDate = ?, plannedMinutes = ?, updatedAt = ? WHERE id = ? AND userId = ?",
                (chosen.isoformat(), new_mins, now, task["id"], user_id),
            )
            day_load[chosen] = day_load.get(chosen, 0) + new_mins
            moved.append(
                {
                    "id": task["id"],
                    "title": task["title"],
                    "fromDate": task["taskDate"],
                    "toDate": chosen.isoformat(),
                    "plannedMinutes": new_mins,
                }
            )

    return {
        "ok": True,
        "movedCount": len(moved),
        "skippedCount": len(compressed),
        "moved": moved,
        "skipped": compressed,
    }


# --------------------------------------------------------------------------
# Smart timing reminder evaluator & optional offline push webhook
# --------------------------------------------------------------------------


def _send_webhook_sync(url: str, topic: str, title: str, body: str) -> tuple[bool, str]:
    target = (url or "").strip()
    if not target:
        return False, ""
    try:
        if "ntfy.sh" in target or topic:
            endpoint = target.rstrip("/")
            if topic and not endpoint.endswith("/" + topic):
                endpoint = f"{endpoint}/{urllib.parse.quote(topic)}"
            req = urllib.request.Request(
                endpoint,
                data=body.encode("utf-8"),
                method="POST",
                headers={
                    "Title": title.encode("utf-8").decode("latin-1", errors="ignore") or "FinalPrep Reminder",
                    "Tags": "books,alarm_clock",
                    "Content-Type": "text/plain; charset=utf-8",
                },
            )
        elif "api.day.app" in target:
            endpoint = target.rstrip("/")
            payload = json.dumps({"title": title, "body": body, "group": "FinalPrep"}, ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(
                endpoint,
                data=payload,
                method="POST",
                headers={"Content-Type": "application/json; charset=utf-8"},
            )
        else:
            payload = json.dumps({"title": title, "body": body, "source": "FinalPrep"}, ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(
                target,
                data=payload,
                method="POST",
                headers={"Content-Type": "application/json; charset=utf-8"},
            )
        with urllib.request.urlopen(req, timeout=8) as resp:
            return 200 <= resp.status < 300, f"HTTP {resp.status}"
    except Exception as exc:  # pragma: no cover - network dependent
        return False, str(exc)


def _enqueue_notification(
    user_id: int,
    *,
    idempotency_key: str,
    rule_type: str,
    title: str,
    body: str,
    payload: dict[str, Any],
    scheduled_at: str,
    channel: str = "app",
) -> dict | None:
    now = db.now_iso()
    existing = db.row(
        "SELECT id FROM reminder_notifications WHERE userId = ? AND idempotencyKey = ?",
        (user_id, idempotency_key),
    )
    if existing:
        return None
    notif_id = db.run(
        """INSERT INTO reminder_notifications
           (userId, idempotencyKey, ruleType, title, body, payload, scheduledAt, status, channel, createdAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)""",
        (user_id, idempotency_key, rule_type, title, body, db.dumps(payload), scheduled_at, channel, now),
    )
    rec = db.row("SELECT * FROM reminder_notifications WHERE id = ?", (notif_id,))
    return _decode_notification(rec) if rec else None


def _decode_notification(record: dict) -> dict:
    return {
        **record,
        "payload": db.loads(record.get("payload"), {}),
    }


def evaluate_reminders_for_user(user_id: int, reference_utc: datetime | None = None) -> list[dict]:
    """Evaluate smart-timing notification rules for one user with quiet hours & daily caps."""
    settings = get_reminder_settings(user_id)
    if not settings["enabled"]:
        return []

    ref_utc = reference_utc or datetime.now(timezone.utc)
    local_now = now_local(settings["timezone"], ref_utc)
    today = local_now.date()
    today_str = today.isoformat()
    now_iso_str = to_utc_iso(ref_utc)

    # Quiet hours guardrail (bypassed only for explicit user-created custom/test notifications)
    if is_in_quiet_hours(local_now, settings["quietStart"], settings["quietEnd"]):
        return []

    # Daily cap check (count non-skipped auto reminders created for today)
    day_start_local = datetime.combine(today, time(0, 0), tzinfo=local_now.tzinfo)
    day_start_utc = to_utc_iso(day_start_local)
    sent_today = db.row(
        """SELECT COUNT(*) AS n FROM reminder_notifications
           WHERE userId = ? AND ruleType IN ('morning_brief', 'pre_session', 'overdue_nudge', 'exam_eve')
             AND status != 'skipped' AND createdAt >= ?""",
        (user_id, day_start_utc),
    )
    remaining_quota = max(0, settings["maxPerDay"] - int((sent_today or {}).get("n") or 0))
    if remaining_quota <= 0:
        return []

    courses = list_courses_enriched(user_id, today=today)
    if not courses:
        return []

    today_pending = db.rows(
        """SELECT * FROM study_tasks
           WHERE userId = ? AND taskDate = ? AND status = 'pending'
           ORDER BY priority DESC, id ASC""",
        (user_id, today_str),
    )
    overdue_pending = db.rows(
        """SELECT * FROM study_tasks
           WHERE userId = ? AND taskDate < ? AND status = 'pending'
           ORDER BY priority DESC, taskDate ASC""",
        (user_id, today_str),
    )

    cur_mins = local_now.hour * 60 + local_now.minute
    morning_mins = _hhmm_to_minutes(settings["morningTime"])
    focus_mins = _hhmm_to_minutes(settings["focusTime"])
    pre_mins = max(0, focus_mins - settings["leadMinutes"])

    created: list[dict] = []

    def try_emit(key: str, rule_type: str, title: str, body: str, payload: dict[str, Any]) -> None:
        nonlocal remaining_quota
        if remaining_quota <= 0:
            return
        notif = _enqueue_notification(
            user_id,
            idempotency_key=key,
            rule_type=rule_type,
            title=title,
            body=body,
            payload=payload,
            scheduled_at=now_iso_str,
        )
        if notif:
            remaining_quota -= 1
            created.append(notif)

    # 1. Exam-eve 24h sprint checklist (highest priority)
    eve_courses = [c for c in courses if c["daysLeft"] == 1]
    if eve_courses and cur_mins >= morning_mins:
        c = eve_courses[0]
        try_emit(
            f"exam_eve:{today_str}:{c['id']}",
            "exam_eve",
            f"明天考《{c['name']}》· 考前 24h 冲刺清单",
            f"开考时间：{c['examDate']} {c['examTime']}。今天只做错题复盘与框架速览，切忌熬夜啃新章"
            + (f"（当前待清错题 {c['wrongCount']} 题）。" if c["wrongCount"] else "。"),
            {"route": "/plan", "courseId": c["id"], "bankId": c["bankId"]},
        )

    # 2. Morning brief (triggered once within [morningTime, morningTime + 180m])
    if morning_mins <= cur_mins <= morning_mins + 180 and today_pending:
        nearest = next((c for c in courses if c["daysLeft"] >= 0), courses[0])
        top_titles = "、".join(t["title"].split("·")[-1].strip() for t in today_pending[:3])
        total_mins = sum(int(t["plannedMinutes"] or 30) for t in today_pending)
        try_emit(
            f"morning_brief:{today_str}",
            "morning_brief",
            f"今日复习简报 · 距《{nearest['name']}》还剩 {max(0, nearest['daysLeft'])} 天",
            f"今天共 {len(today_pending)} 项任务（约 {total_mins} 分钟），重点：{top_titles}。",
            {"route": "/plan", "taskId": today_pending[0]["id"], "bankId": today_pending[0].get("bankId")},
        )

    # 3. Pre-session warm-up nudge (triggered within [focusTime - lead, focusTime + 45m])
    if pre_mins <= cur_mins <= focus_mins + 45 and today_pending:
        top = today_pending[0]
        try_emit(
            f"pre_session:{today_str}:{top['id']}",
            "pre_session",
            f"复习暖场提醒：{top['title']}",
            f"计划 {top['plannedMinutes']} 分钟。先花 5 分钟打开题库/笔记进入状态，完成后在手机端一键打卡即可。",
            {"route": f"/quiz/{top['bankId']}" if top.get("bankId") else "/plan", "taskId": top["id"], "bankId": top.get("bankId")},
        )

    # 4. Adaptive overdue / forgetting-curve nudge (2h after focusTime, or late afternoon if overdue exists)
    urgent_lagging = [c for c in courses if 0 <= c["daysLeft"] <= 5 and c["totalTasks"] > 0 and c["completionPercent"] < 60]
    if (cur_mins >= focus_mins + 90 and today_pending) or (cur_mins >= 16 * 60 and (overdue_pending or urgent_lagging)):
        if overdue_pending:
            sample = overdue_pending[0]
            try_emit(
                f"overdue_nudge:{today_str}",
                "overdue_nudge",
                f"遗忘曲线预警：有 {len(overdue_pending)} 项复习任务待追赶",
                f"优先保底 25 分钟完成「{sample['title']}」，或点进复习计划一键让 AI 教练平滑重排。",
                {"route": "/plan", "taskId": sample["id"], "bankId": sample.get("bankId")},
            )
        elif urgent_lagging:
            c = urgent_lagging[0]
            try_emit(
                f"urgent_nudge:{today_str}:{c['id']}",
                "overdue_nudge",
                f"《{c['name']}》倒计时 {c['daysLeft']} 天，当前进度 {c['completionPercent']}%",
                "距离考试很近了，建议今晚优先完成 30 分钟最小保底复习块（优先二刷错题本）。",
                {"route": "/plan", "courseId": c["id"], "bankId": c["bankId"]},
            )

    return created


async def dispatch_webhooks_for_notifications(user_id: int, notifications: list[dict]) -> None:
    if not notifications:
        return
    settings = get_reminder_settings(user_id)
    if not settings["pushWebhookUrl"]:
        return
    for notif in notifications:
        ok, info = await asyncio.to_thread(
            _send_webhook_sync,
            settings["pushWebhookUrl"],
            settings["pushWebhookTopic"],
            notif["title"],
            notif["body"],
        )
        if not ok and info:
            db.run("UPDATE reminder_notifications SET error = ? WHERE id = ?", (info[:300], notif["id"]))


async def run_scheduler_tick() -> int:
    """Single overlap-protected evaluation pass across all active users."""
    if _SCHEDULER_LOCK.locked():
        return 0
    async with _SCHEDULER_LOCK:
        users = db.rows("SELECT DISTINCT userId FROM exam_courses")
        total = 0
        for row_u in users:
            uid = int(row_u["userId"])
            created = evaluate_reminders_for_user(uid)
            total += len(created)
            if created:
                await dispatch_webhooks_for_notifications(uid, created)
        return total


async def _scheduler_loop() -> None:
    while True:
        try:
            await run_scheduler_tick()
        except Exception:
            pass
        await asyncio.sleep(60)


def start_scheduler() -> None:
    global _SCHEDULER_TASK
    if _SCHEDULER_TASK is None or _SCHEDULER_TASK.done():
        _SCHEDULER_TASK = asyncio.create_task(_scheduler_loop())


async def stop_scheduler() -> None:
    global _SCHEDULER_TASK
    if _SCHEDULER_TASK is not None:
        _SCHEDULER_TASK.cancel()
        try:
            await _SCHEDULER_TASK
        except asyncio.CancelledError:
            pass
        _SCHEDULER_TASK = None


# --------------------------------------------------------------------------
# REST Endpoints
# --------------------------------------------------------------------------


@router.get("/api/planner/overview")
async def planner_overview(user: CurrentUser = Depends(current_user)):
    settings = get_reminder_settings(user.id)
    today = now_local(settings["timezone"]).date()
    today_str = today.isoformat()
    courses = list_courses_enriched(user.id, today=today)
    all_tasks = db.rows(
        "SELECT * FROM study_tasks WHERE userId = ? ORDER BY taskDate ASC, priority DESC, id ASC",
        (user.id,),
    )
    today_tasks = [t for t in all_tasks if t["taskDate"] == today_str]
    overdue_tasks = [t for t in all_tasks if t["taskDate"] < today_str and t["status"] == "pending"]
    upcoming_tasks = [t for t in all_tasks if t["taskDate"] > today_str]
    unread = db.row(
        "SELECT COUNT(*) AS n FROM reminder_notifications WHERE userId = ? AND status IN ('pending', 'delivered')",
        (user.id,),
    )
    weakness = summarize_user_weakness(user.id)
    timetable = db.rows(
        "SELECT * FROM class_schedule_blocks WHERE userId = ? ORDER BY weekday ASC, startTime ASC, id ASC",
        (user.id,),
    )
    materials = [
        {**m, "extractedTopics": db.loads(m.get("extractedTopics"), [])}
        for m in db.rows(
            "SELECT id, courseId, courseName, materialType, filename, summary, extractedTopics, createdAt "
            "FROM study_materials WHERE userId = ? ORDER BY createdAt DESC, id DESC LIMIT 30",
            (user.id,),
        )
    ]
    return {
        "today": today_str,
        "timezone": settings["timezone"],
        "courses": courses,
        "todayTasks": today_tasks,
        "overdueTasks": overdue_tasks,
        "upcomingTasks": upcoming_tasks[:40],
        "unreadReminderCount": int((unread or {}).get("n") or 0),
        "settings": settings,
        "weaknessSummary": weakness["banks"],
        "timetable": timetable,
        "weekdayClassMinutes": get_weekday_class_minutes(user.id),
        "materials": materials,
    }


@router.get("/api/planner/courses")
async def list_courses(user: CurrentUser = Depends(current_user)):
    return list_courses_enriched(user.id)


@router.post("/api/planner/courses")
async def create_course(body: dict = Body(...), user: CurrentUser = Depends(current_user)):
    return create_course_record(user.id, body)


@router.put("/api/planner/courses/{course_id}")
async def update_course(course_id: int, body: dict = Body(...), user: CurrentUser = Depends(current_user)):
    return update_course_record(user.id, course_id, body)


@router.delete("/api/planner/courses/{course_id}")
async def delete_course(course_id: int, user: CurrentUser = Depends(current_user)):
    db.run("DELETE FROM exam_courses WHERE id = ? AND userId = ?", (course_id, user.id))
    return {"success": True}


@router.post("/api/planner/generate")
async def api_generate_plan(body: dict = Body(default={}), user: CurrentUser = Depends(current_user)):
    daily_hours = body.get("dailyHours")
    preserve_done = bool(body.get("preserveDone", True))
    return generate_study_plan(
        user.id,
        daily_hours=float(daily_hours) if daily_hours is not None else None,
        preserve_done=preserve_done,
        source="planner",
    )


@router.post("/api/planner/rebalance")
async def api_rebalance_plan(body: dict = Body(default={}), user: CurrentUser = Depends(current_user)):
    return rebalance_overdue_tasks(
        user.id,
        busy_date=body.get("busyDate") or None,
        available_minutes=int(body["availableMinutes"]) if body.get("availableMinutes") is not None else None,
    )


@router.get("/api/planner/tasks")
async def list_tasks(date: str | None = None, courseId: int | None = None, user: CurrentUser = Depends(current_user)):
    clauses = ["userId = ?"]
    params: list[Any] = [user.id]
    if date:
        clauses.append("taskDate = ?")
        params.append(parse_date(date, "date").isoformat())
    if courseId is not None:
        clauses.append("courseId = ?")
        params.append(courseId)
    return db.rows(
        f"SELECT * FROM study_tasks WHERE {' AND '.join(clauses)} ORDER BY taskDate ASC, priority DESC, id ASC",
        params,
    )


@router.post("/api/planner/tasks")
async def create_task(body: dict = Body(...), user: CurrentUser = Depends(current_user)):
    course_id = body.get("courseId")
    if course_id is None:
        raise HTTPException(status_code=400, detail="courseId 不能为空")
    course = db.row("SELECT * FROM exam_courses WHERE id = ? AND userId = ?", (int(course_id), user.id))
    if not course:
        raise HTTPException(status_code=404, detail="科目不存在")
    title = str(body.get("title") or "").strip()
    if not title:
        raise HTTPException(status_code=400, detail="任务标题不能为空")
    task_date = parse_date(body.get("taskDate") or "", "taskDate").isoformat()
    planned_minutes = max(10, min(300, int(body.get("plannedMinutes") or 40)))
    task_type = str(body.get("taskType") or "new")
    if task_type not in ("new", "review", "mistakes", "mock", "eve"):
        task_type = "new"
    now = db.now_iso()
    task_id = db.run(
        """INSERT INTO study_tasks
           (userId, courseId, courseName, bankId, title, description, taskDate,
            plannedMinutes, taskType, priority, status, source, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'manual', ?, ?)""",
        (
            user.id,
            course["id"],
            course["name"],
            course.get("bankId"),
            title,
            str(body.get("description") or "").strip(),
            task_date,
            planned_minutes,
            task_type,
            float(body.get("priority") or 5.0),
            now,
            now,
        ),
    )
    return db.row("SELECT * FROM study_tasks WHERE id = ? AND userId = ?", (task_id, user.id))


@router.patch("/api/planner/tasks/{task_id}")
async def update_task(task_id: int, body: dict = Body(...), user: CurrentUser = Depends(current_user)):
    existing = db.row("SELECT * FROM study_tasks WHERE id = ? AND userId = ?", (task_id, user.id))
    if not existing:
        raise HTTPException(status_code=404, detail="任务不存在")
    now = db.now_iso()
    assignments = []
    values: list[Any] = []
    if "status" in body:
        status = str(body["status"])
        if status not in ("pending", "done", "skipped"):
            raise HTTPException(status_code=400, detail="无效的任务状态")
        assignments.append("status = ?")
        values.append(status)
        assignments.append("completedAt = ?")
        values.append(now if status == "done" else None)
    if "title" in body and str(body["title"]).strip():
        assignments.append("title = ?")
        values.append(str(body["title"]).strip())
    if "description" in body:
        assignments.append("description = ?")
        values.append(str(body["description"] or "").strip())
    if "taskDate" in body:
        assignments.append("taskDate = ?")
        values.append(parse_date(body["taskDate"], "taskDate").isoformat())
    if "plannedMinutes" in body:
        assignments.append("plannedMinutes = ?")
        values.append(max(10, min(300, int(body["plannedMinutes"]))))
    assignments.append("updatedAt = ?")
    values.append(now)
    values.extend([task_id, user.id])
    db.run(f"UPDATE study_tasks SET {', '.join(assignments)} WHERE id = ? AND userId = ?", values)

    # Auto-skip any pending reminder tied to this task once completed!
    if body.get("status") == "done":
        pending = db.rows(
            "SELECT id, payload FROM reminder_notifications WHERE userId = ? AND status = 'pending'",
            (user.id,),
        )
        for item in pending:
            payload = db.loads(item["payload"], {})
            if payload.get("taskId") == task_id:
                db.run("UPDATE reminder_notifications SET status = 'skipped' WHERE id = ?", (item["id"],))

    return db.row("SELECT * FROM study_tasks WHERE id = ? AND userId = ?", (task_id, user.id))


@router.delete("/api/planner/tasks/{task_id}")
async def delete_task(task_id: int, user: CurrentUser = Depends(current_user)):
    db.run("DELETE FROM study_tasks WHERE id = ? AND userId = ?", (task_id, user.id))
    return {"success": True}


# --------------------------------------------------------------------------
# Reminder settings, due queue (for Android/Web notifications), custom & test
# --------------------------------------------------------------------------


@router.get("/api/reminders/settings")
async def api_get_reminder_settings(user: CurrentUser = Depends(current_user)):
    return get_reminder_settings(user.id)


@router.put("/api/reminders/settings")
async def api_update_reminder_settings(body: dict = Body(...), user: CurrentUser = Depends(current_user)):
    return update_reminder_settings(user.id, body)


@router.get("/api/reminders/due")
async def api_due_reminders(user: CurrentUser = Depends(current_user)):
    """Return due notifications for Android/Web clients and atomically mark them delivered."""
    # First run an idempotent evaluation pass so newly due smart reminders show up immediately.
    newly_created = evaluate_reminders_for_user(user.id)
    if newly_created:
        await dispatch_webhooks_for_notifications(user.id, newly_created)

    now = db.now_iso()
    with db.tx() as c:
        due = [
            dict(r)
            for r in c.execute(
                """SELECT * FROM reminder_notifications
                   WHERE userId = ? AND status = 'pending' AND scheduledAt <= ?
                   ORDER BY scheduledAt ASC, id ASC LIMIT 10""",
                (user.id, now),
            ).fetchall()
        ]
        if due:
            ids = [item["id"] for item in due]
            placeholders = ",".join("?" * len(ids))
            c.execute(
                f"UPDATE reminder_notifications SET status = 'delivered', deliveredAt = ? "
                f"WHERE id IN ({placeholders}) AND userId = ?",
                (now, *ids, user.id),
            )
    return {
        "notifications": [_decode_notification({**item, "status": "delivered", "deliveredAt": now}) for item in due],
        "serverTime": now,
    }


@router.get("/api/reminders/logs")
async def api_reminder_logs(limit: int = 30, user: CurrentUser = Depends(current_user)):
    records = db.rows(
        "SELECT * FROM reminder_notifications WHERE userId = ? ORDER BY createdAt DESC, id DESC LIMIT ?",
        (user.id, max(1, min(100, limit))),
    )
    return [_decode_notification(rec) for rec in records]


@router.post("/api/reminders/custom")
async def api_create_custom_reminder(body: dict = Body(...), user: CurrentUser = Depends(current_user)):
    title = str(body.get("title") or "").strip()
    if not title:
        raise HTTPException(status_code=400, detail="提醒标题不能为空")
    reminder_body = str(body.get("body") or "到复习时间了，打开手机 App 专注开始吧！").strip()
    scheduled_raw = str(body.get("scheduledAt") or "").strip()
    settings = get_reminder_settings(user.id)
    if scheduled_raw:
        # Accept either ISO string or "YYYY-MM-DD HH:MM" in user's timezone
        try:
            if "T" in scheduled_raw or scheduled_raw.endswith("Z"):
                dt_utc = parse_iso_utc(scheduled_raw)
            else:
                local_dt = datetime.strptime(scheduled_raw, "%Y-%m-%d %H:%M").replace(tzinfo=get_tz(settings["timezone"]))
                dt_utc = local_dt.astimezone(timezone.utc)
        except ValueError:
            raise HTTPException(status_code=400, detail="scheduledAt 格式需为 YYYY-MM-DD HH:MM 或 ISO 时间") from None
        scheduled_iso = to_utc_iso(dt_utc)
    else:
        scheduled_iso = db.now_iso()

    notif = _enqueue_notification(
        user.id,
        idempotency_key=f"custom:{uuid.uuid4().hex}",
        rule_type="custom",
        title=title,
        body=reminder_body,
        payload={"route": body.get("route") or "/plan", "bankId": body.get("bankId"), "taskId": body.get("taskId")},
        scheduled_at=scheduled_iso,
    )
    return notif


@router.post("/api/reminders/test")
async def api_test_reminder(user: CurrentUser = Depends(current_user)):
    settings = get_reminder_settings(user.id)
    now = db.now_iso()
    notif = _enqueue_notification(
        user.id,
        idempotency_key=f"test:{uuid.uuid4().hex}",
        rule_type="test",
        title="FinalPrep 手机提醒测试",
        body="通知通道正常！复习计划将在合适时机准点提醒你，点击可直达今日复习任务。",
        payload={"route": "/plan"},
        scheduled_at=now,
    )
    webhook_result = None
    if notif and settings["pushWebhookUrl"]:
        ok, info = await asyncio.to_thread(
            _send_webhook_sync,
            settings["pushWebhookUrl"],
            settings["pushWebhookTopic"],
            notif["title"],
            notif["body"],
        )
        webhook_result = {"ok": ok, "detail": info}
    return {"notification": notif, "webhook": webhook_result}


@router.post("/api/reminders/{notif_id}/read")
async def api_mark_reminder_read(notif_id: int, user: CurrentUser = Depends(current_user)):
    now = db.now_iso()
    db.run(
        "UPDATE reminder_notifications SET status = 'read', readAt = ? WHERE id = ? AND userId = ?",
        (now, notif_id, user.id),
    )
    return {"success": True}


@router.post("/api/reminders/evaluate")
async def api_evaluate_reminders(user: CurrentUser = Depends(current_user)):
    created = evaluate_reminders_for_user(user.id)
    if created:
        await dispatch_webhooks_for_notifications(user.id, created)
    return {"createdCount": len(created), "notifications": created}
