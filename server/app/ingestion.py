"""Smart ingestion & auto-organization for timetables, final exam schedules, and exam study materials.

Accepts either uploaded files (.txt, .md, .csv, .tsv, .json, .html, .docx, .xlsx, .pdf,
or screenshots .png/.jpg/.webp when a multimodal AI model is configured) or pasted text.

Dual-engine design:
- Deterministic Chinese-university parser always runs cleanly with zero external API keys
  (supports 星期一/周一, 第1-2节, 2026年12月28日, 12.28, DOCX/XLSX tables, PDF pages, chapter outlines).
- When the user has configured an AI provider in Settings, enhances extraction/summarization
  with structured JSON output and falls back gracefully on any LLM/network error.
"""

from __future__ import annotations

import base64
import csv
import io
import json
import re
import xml.etree.ElementTree as ET
import zipfile
from datetime import date, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from langchain_core.messages import HumanMessage

from . import db
from . import planner as planner_module
from .auth import CurrentUser, current_user

try:
    from pypdf import PdfReader
except ImportError:  # pragma: no cover
    PdfReader = None  # type: ignore[assignment]

router = APIRouter()

WEEKDAY_MAP = {
    "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 7, "天": 7,
    "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7,
    "mon": 1, "monday": 1, "tue": 2, "tuesday": 2, "wed": 3, "wednesday": 3,
    "thu": 4, "thursday": 4, "fri": 5, "friday": 5, "sat": 6, "saturday": 6,
    "sun": 7, "sunday": 7,
}

# Standard Chinese university class period -> (startTime, endTime)
PERIOD_START = {
    1: "08:00", 2: "08:55", 3: "10:00", 4: "10:55",
    5: "14:00", 6: "14:55", 7: "16:00", 8: "16:55",
    9: "19:00", 10: "19:55", 11: "20:50", 12: "21:40",
}
PERIOD_END = {
    1: "08:45", 2: "09:40", 3: "10:45", 4: "11:40",
    5: "14:45", 6: "15:40", 7: "16:45", 8: "17:40",
    9: "19:45", 10: "20:40", 11: "21:35", 12: "22:25",
}

IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp")


# --------------------------------------------------------------------------
# Multi-format file text extraction
# --------------------------------------------------------------------------


def _decode_bytes(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="ignore")


def extract_text_from_docx(raw: bytes) -> str:
    lines: list[str] = []
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        xml_bytes = zf.read("word/document.xml")
    root = ET.fromstring(xml_bytes)
    ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
    # Extract table rows first (keep tab-separated columns for schedule/exam tables)
    for tbl in root.findall(".//w:tbl", ns):
        for tr in tbl.findall(".//w:tr", ns):
            cells = []
            for tc in tr.findall(".//w:tc", ns):
                cell_text = "".join(t.text or "" for t in tc.findall(".//w:t", ns)).strip()
                cells.append(re.sub(r"\s+", " ", cell_text))
            if any(cells):
                lines.append(" | ".join(cells))
    # Extract standalone paragraphs outside tables
    body = root.find("w:body", ns)
    if body is not None:
        for child in body:
            if child.tag.endswith("}p"):
                text = "".join(t.text or "" for t in child.findall(".//w:t", ns)).strip()
                if text:
                    lines.append(text)
    return "\n".join(lines)


def extract_text_from_xlsx(raw: bytes) -> str:
    lines: list[str] = []
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        shared: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in ss_root.iter():
                if si.tag.endswith("}si"):
                    shared.append("".join(el.text or "" for el in si.iter() if el.tag.endswith("}t")))
        sheets = sorted(n for n in zf.namelist() if re.match(r"^xl/worksheets/sheet\d+\.xml$", n))
        for sheet_name in sheets:
            root = ET.fromstring(zf.read(sheet_name))
            for row in root.iter():
                if not row.tag.endswith("}row"):
                    continue
                vals: list[str] = []
                for cell in row:
                    if not cell.tag.endswith("}c"):
                        continue
                    cell_type = cell.attrib.get("t", "")
                    val_text = ""
                    if cell_type == "inlineStr":
                        val_text = "".join(el.text or "" for el in cell.iter() if el.tag.endswith("}t"))
                    else:
                        v_el = next((el for el in cell if el.tag.endswith("}v")), None)
                        if v_el is not None and v_el.text is not None:
                            if cell_type == "s" and v_el.text.isdigit() and int(v_el.text) < len(shared):
                                val_text = shared[int(v_el.text)]
                            else:
                                val_text = v_el.text
                    val_text = re.sub(r"\s+", " ", val_text).strip()
                    if val_text:
                        vals.append(val_text)
                if vals:
                    lines.append(" | ".join(vals))
    return "\n".join(lines)


def extract_text_from_pdf(raw: bytes) -> str:
    if PdfReader is None:
        raise HTTPException(status_code=400, detail="后端未安装 pypdf，无法解析 PDF")
    reader = PdfReader(io.BytesIO(raw))
    pages = []
    for page in reader.pages[:60]:
        txt = (page.extract_text() or "").strip()
        if txt:
            pages.append(txt)
    return "\n\n".join(pages)


def extract_text_from_upload(filename: str, raw: bytes) -> tuple[str, bool]:
    """Return ``(extracted_text, is_image)``."""
    lower = (filename or "").lower()
    if lower.endswith(IMAGE_EXTS):
        return "", True
    if lower.endswith(".docx"):
        try:
            return extract_text_from_docx(raw), False
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Word 文档解析失败：{exc}") from None
    if lower.endswith(".xlsx"):
        try:
            return extract_text_from_xlsx(raw), False
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Excel 表格解析失败：{exc}") from None
    if lower.endswith(".pdf"):
        try:
            return extract_text_from_pdf(raw), False
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"PDF 解析失败：{exc}") from None
    text = _decode_bytes(raw)
    if lower.endswith(".csv") or lower.endswith(".tsv"):
        delim = "\t" if lower.endswith(".tsv") else ","
        rows = [" | ".join(c.strip() for c in r if c.strip()) for r in csv.reader(io.StringIO(text), delimiter=delim)]
        return "\n".join(r for r in rows if r), False
    if lower.endswith(".html") or lower.endswith(".htm"):
        cleaned = re.sub(r"<(script|style)[^>]*>.*?</\1>", "", text, flags=re.I | re.S)
        cleaned = re.sub(r"<[^>]+>", "\n", cleaned)
        return re.sub(r"\n{3,}", "\n\n", cleaned).strip(), False
    return text.strip(), False


# --------------------------------------------------------------------------
# Classification & Deterministic Parsers
# --------------------------------------------------------------------------


def detect_material_kind(text: str, filename: str = "") -> str:
    combined = f"{filename}\n{text[:2000]}"
    exam_hits = len(
        re.findall(
            r"(期末考试|考试时间|考场|监考|笔试|闭卷|开卷|\d{4}[-/年.]\d{1,2}[-/月.]\d{1,2}|\d{1,2}月\d{1,2}[日号])",
            combined,
        )
    )
    timetable_hits = len(
        re.findall(
            r"(课程表|课表|星期[一二三四五六日天]|周[一二三四五六日天]|第?\d{1,2}[-~～到]\d{1,2}节|教学楼|教[A-Z0-9]|Mon|Tue|Wed|Thu|Fri)",
            combined,
            flags=re.I,
        )
    )
    if exam_hits >= 2 and exam_hits >= timetable_hits:
        return "exam_schedule"
    if timetable_hits >= 2 and timetable_hits > exam_hits:
        return "timetable"
    if any(k in filename for k in ("课表", "课程表", "timetable", "schedule")):
        return "timetable"
    if any(k in filename for k in ("考试", "考表", "exam")):
        return "exam_schedule"
    return "exam_material"


def _resolve_date_str(year_s: str | None, month_s: str, day_s: str, today: date) -> str | None:
    m, d = int(month_s), int(day_s)
    if not (1 <= m <= 12 and 1 <= d <= 31):
        return None
    if year_s:
        y = int(year_s)
        if y < 100:
            y += 2000
    else:
        y = today.year
        try:
            cand = date(y, m, d)
            if cand < today - timedelta(days=30):
                y += 1
        except ValueError:
            return None
    try:
        return date(y, m, d).isoformat()
    except ValueError:
        return None


def parse_timetable_deterministic(text: str) -> list[dict[str, Any]]:
    """Parse weekly class schedule blocks from pasted text or CSV/Word/Excel tables."""
    blocks: list[dict[str, Any]] = []
    seen: set[tuple] = set()

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or len(line) < 3:
            continue
        # Detect weekday
        wd_match = re.search(
            r"(?:星期|周|礼拜)([一二三四五六日天1-7])|\b(Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)\b",
            line,
            flags=re.I,
        )
        if not wd_match:
            continue
        token = (wd_match.group(1) or wd_match.group(2) or "").lower()
        weekday = WEEKDAY_MAP.get(token)
        if not weekday:
            continue

        # Detect time range HH:MM-HH:MM or 第X-Y节
        start_t, end_t = "08:00", "09:40"
        time_match = re.search(r"(\d{1,2})[:：](\d{2})\s*[-~～至到]\s*(\d{1,2})[:：](\d{2})", line)
        period_match = re.search(r"第?\s*(\d{1,2})\s*[-~～到,、]\s*(\d{1,2})\s*节", line)
        if time_match:
            sh, sm, eh, em = (int(time_match.group(i)) for i in range(1, 5))
            if 0 <= sh <= 23 and 0 <= sm <= 59 and 0 <= eh <= 23 and 0 <= em <= 59:
                start_t = f"{sh:02d}:{sm:02d}"
                end_t = f"{eh:02d}:{em:02d}"
        elif period_match:
            p1, p2 = int(period_match.group(1)), int(period_match.group(2))
            start_t = PERIOD_START.get(p1, "08:00")
            end_t = PERIOD_END.get(p2, "09:40")
        else:
            # Skip header lines like "周一 | 周二 | 周三"
            if len(re.findall(r"(?:星期|周)[一二三四五六日天]", line)) >= 2:
                continue

        # Extract location if present
        loc_match = re.search(r"(?:教室[:：]?|地点[:：]?|@)\s*([^\s|,，;；]+)", line)
        location = loc_match.group(1) if loc_match else ""
        if not location:
            room_match = re.search(r"((?:教|教学楼|实验楼|综合楼|主楼|逸夫楼|A|B|C|D)[A-Za-z0-9\-一二三四五六七八九十]+室?)", line)
            if room_match and len(room_match.group(1)) <= 16:
                location = room_match.group(1)

        # Extract course name by cleaning weekday/time/location tokens
        cleaned = line
        cleaned = re.sub(r"(?:星期|周|礼拜)[一二三四五六日天1-7]", " ", cleaned)
        cleaned = re.sub(r"\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:day)?\b", " ", cleaned, flags=re.I)
        cleaned = re.sub(r"\d{1,2}[:：]\d{2}\s*[-~～至到]\s*\d{1,2}[:：]\d{2}", " ", cleaned)
        cleaned = re.sub(r"第?\s*\d{1,2}\s*[-~～到,、]\s*\d{1,2}\s*节", " ", cleaned)
        cleaned = re.sub(r"第?\d{1,2}[-~～]\d{1,2}周", " ", cleaned)
        if location:
            cleaned = cleaned.replace(location, " ")
        cleaned = re.sub(r"(?:教室|地点|课程|科目)[:：]?", " ", cleaned)
        parts = [p.strip(" -—|:：,，;；\t") for p in re.split(r"[|｜\t,，;；]+", cleaned)]
        parts = [p for p in parts if len(p) >= 2 and not re.fullmatch(r"[\d\W]+", p)]
        course_name = parts[0][:40] if parts else "专业课"

        key = (course_name, weekday, start_t, end_t)
        if key in seen:
            continue
        seen.add(key)
        blocks.append(
            {
                "courseName": course_name,
                "weekday": weekday,
                "startTime": start_t,
                "endTime": end_t,
                "location": location[:40],
                "weeks": "",
            }
        )
    return blocks


def parse_exam_schedule_deterministic(text: str, today: date) -> list[dict[str, Any]]:
    """Parse final exam schedules (course name, examDate, examTime, location/notes, credit)."""
    courses: list[dict[str, Any]] = []
    seen_names: set[str] = set()

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or len(line) < 4:
            continue
        # Match full date YYYY-MM-DD / YYYY年MM月DD日 or MM月DD日 / MM.DD / MM/DD
        date_str = None
        m_full = re.search(r"(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})[日号]?", line)
        m_short = re.search(r"(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})[日号]?", line) if not m_full else None
        m_slash = re.search(r"(?<!\d)(\d{1,2})[/.\-](\d{1,2})(?!\d)", line) if (not m_full and not m_short) else None
        if m_full:
            date_str = _resolve_date_str(m_full.group(1), m_full.group(2), m_full.group(3), today)
        elif m_short:
            date_str = _resolve_date_str(None, m_short.group(1), m_short.group(2), today)
        elif m_slash:
            date_str = _resolve_date_str(None, m_slash.group(1), m_slash.group(2), today)
        if not date_str:
            continue

        # Extract exam time
        exam_time = "09:00"
        tm = re.search(r"(\d{1,2})[:：](\d{2})", line)
        if tm:
            h, m = int(tm.group(1)), int(tm.group(2))
            if 0 <= h <= 23 and 0 <= m <= 59:
                exam_time = f"{h:02d}:{m:02d}"
        elif "下午" in line:
            exam_time = "14:00"
        elif "晚上" in line or "晚间" in line:
            exam_time = "19:00"

        # Extract optional credit
        credit = 3.0
        cm = re.search(r"(\d(?:\.\d)?)\s*学分", line)
        if cm:
            credit = float(cm.group(1))

        # Extract optional room/location note
        loc_m = re.search(r"(?:考场|教室|地点)[:：]?\s*([^\s|,，;；]+)", line)
        notes = f"考场：{loc_m.group(1)}" if loc_m else ""

        # Extract course name
        cleaned = line
        cleaned = re.sub(r"\d{4}\s*[-/年.]\s*\d{1,2}\s*[-/月.]\s*\d{1,2}[日号]?", " ", cleaned)
        cleaned = re.sub(r"\d{1,2}\s*月\s*\d{1,2}[日号]?", " ", cleaned)
        cleaned = re.sub(r"\d{1,2}[:：]\d{2}(?:\s*[-~～至到]\s*\d{1,2}[:：]\d{2})?", " ", cleaned)
        cleaned = re.sub(r"(?:星期|周)[一二三四五六日天]", " ", cleaned)
        cleaned = re.sub(r"(?:上午|下午|晚上|晚间|闭卷|开卷|笔试|机试|期末考试|考试)", " ", cleaned)
        cleaned = re.sub(r"\d(?:\.\d)?\s*学分", " ", cleaned)
        cleaned = re.sub(r"(?:考场|教室|地点)[:：]?\s*[^\s|,，;；]+", " ", cleaned)
        parts = [p.strip(" -—|:：,，;；\t《》【】") for p in re.split(r"[|｜\t,，;；]+", cleaned)]
        parts = [
            p for p in parts
            if len(p) >= 2 and not re.fullmatch(r"[\d\W]+", p) and p not in ("科目", "课程", "课程名称", "时间", "日期")
        ]
        if not parts:
            continue
        name = parts[0][:40]
        if name in seen_names:
            continue
        seen_names.add(name)
        courses.append(
            {
                "name": name,
                "examDate": date_str,
                "examTime": exam_time,
                "credit": credit,
                "mastery": 3,
                "notes": notes,
                "topics": [],
            }
        )
    return courses


def parse_exam_material_deterministic(text: str, filename: str = "", fallback_course: str = "") -> dict[str, Any]:
    """Extract course name, key chapters/topics, and a clean Markdown study outline from exam materials."""
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    course_name = fallback_course.strip()
    if not course_name and filename:
        stem = re.sub(r"\.[^.]+$", "", filename)
        stem = re.sub(r"(期末|复习|资料|大纲|提纲|重点|讲义|笔记|整理|202\d)", "", stem).strip(" _-—()（）")
        course_name = stem[:30]

    topics: list[str] = []
    bullets: list[str] = []
    heading_re = re.compile(
        r"^(?:#{1,4}\s+|第[一二三四五六七八九十百\d]+[章节讲单元篇][：:、.\s]*|"
        r"[一二三四五六七八九十]+[、.．]\s*|\d{1,2}[、.．)]\s+|Chapter\s+\d+[:.\s]*)(.+)$",
        flags=re.I,
    )

    for ln in lines:
        m = heading_re.match(ln)
        if m:
            item = m.group(1).strip(" -*•:：#")
            if 2 <= len(item) <= 45 and item not in topics:
                topics.append(item)
                bullets.append(f"- **{item}**")
        elif ln.startswith(("-", "*", "•", "·")) and len(ln) > 4:
            item = ln.lstrip("-*•· ").strip()
            if len(bullets) < 25:
                bullets.append(f"- {item[:120]}")
            if len(topics) < 12 and 2 <= len(item) <= 36 and item not in topics:
                topics.append(item.split("：")[0].split(":")[0].strip())

    # Fallback: split by sentences/lines if material had no headings
    if not topics:
        for ln in lines[:12]:
            clean = re.sub(r"\s+", " ", ln).strip()
            if 3 <= len(clean) <= 40 and clean not in topics:
                topics.append(clean)
    if not topics:
        topics = ["核心概念与定理梳理", "高频重点题型训练", "综合真题与错题复盘"]

    topics = topics[:15]
    title_label = course_name or "期末复习资料"
    summary_lines = [
        f"# {title_label} · 考试资料重点整理",
        "",
        f"> 来源：{filename or '直接粘贴文本'}（共提炼 {len(topics)} 个核心复习考点）",
        "",
        "## 核心复习章节 / 考点清单",
        *[f"{i + 1}. {t}" for i, t in enumerate(topics)],
    ]
    if bullets:
        summary_lines.extend(["", "## 资料要点摘录", *bullets[:20]])

    return {
        "courseName": course_name,
        "topics": topics,
        "summary": "\n".join(summary_lines),
    }


# --------------------------------------------------------------------------
# Optional AI-Enhanced Extraction (uses user's configured LLM if available)
# --------------------------------------------------------------------------


def _extract_json_block(text: str) -> dict | None:
    if not text:
        return None
    fenced = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.S)
    candidate = fenced.group(1) if fenced else text
    start = candidate.find("{")
    end = candidate.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(candidate[start : end + 1])
        return parsed if isinstance(parsed, dict) else None
    except ValueError:
        return None


async def _try_ai_organize(
    user_id: int,
    *,
    kind: str,
    text: str,
    image_b64: str | None = None,
    image_mime: str = "image/png",
    today: date,
) -> dict | None:
    """Use the user's configured default LLM when present to extract structured schedules/outlines."""
    config = db.row("SELECT * FROM ai_configs WHERE isDefault = 1 AND userId = ? LIMIT 1", (user_id,))
    if not config:
        config = db.row("SELECT * FROM ai_configs WHERE userId = ? ORDER BY id ASC LIMIT 1", (user_id,))
    if not config or not (config.get("apiKey") or "").strip() or not (config.get("model") or "").strip():
        return None

    from . import agent as agent_module

    prompt = (
        f"今天日期是 {today.isoformat()}。请把用户发来的学习材料整理为严格 JSON（不要输出多余解释）：\n"
        f"指定类型 hint={kind}（若是 auto，请判断为 timetable / exam_schedule / exam_material 之一）。\n"
        "返回 JSON 格式：\n"
        "{\n"
        '  "kind": "timetable" | "exam_schedule" | "exam_material",\n'
        '  "timetable": [{"courseName": "高等数学", "weekday": 1, "startTime": "08:00", "endTime": "09:40", "location": "教101"}],\n'
        '  "courses": [{"name": "操作系统", "examDate": "2026-12-28", "examTime": "09:00", "credit": 3.0, "mastery": 3, "notes": "考场A201", "topics": ["进程调度"]}],\n'
        '  "material": {"courseName": "操作系统", "topics": ["进程调度", "死锁"], "summary": "Markdown 格式核心考点整理"}\n'
        "}\n"
        "只填充实际识别到的字段，时间格式 HH:MM，日期格式 YYYY-MM-DD，weekday 为 1(周一)~7(周日)。"
    )
    try:
        model = agent_module.build_model(dict(config))
        if image_b64:
            content: Any = [
                {"type": "text", "text": prompt + (f"\n补充文字：\n{text[:4000]}" if text else "")},
                {"type": "image_url", "image_url": {"url": f"data:{image_mime};base64,{image_b64}"}},
            ]
        else:
            content = f"{prompt}\n\n待整理内容：\n{text[:12000]}"
        response = await model.ainvoke([HumanMessage(content=content)])
        raw_out = response.content if isinstance(response.content, str) else json.dumps(response.content, ensure_ascii=False)
        return _extract_json_block(raw_out)
    except Exception:
        return None


# --------------------------------------------------------------------------
# Persistence & Auto-Arrange Orchestration
# --------------------------------------------------------------------------


def _match_bank_id(user_id: int, course_name: str) -> int | None:
    if not course_name:
        return None
    banks = db.rows("SELECT id, name, subject FROM banks WHERE userId = ?", (user_id,))
    needle = course_name.lower()
    for b in banks:
        bn = str(b.get("name") or "").lower()
        bs = str(b.get("subject") or "").lower()
        if needle in bn or bn in needle or (bs and (needle in bs or bs in needle)):
            return int(b["id"])
    return None


def _upsert_exam_course(user_id: int, item: dict[str, Any]) -> dict:
    name = str(item.get("name") or "").strip()
    exam_date = str(item.get("examDate") or "").strip()
    existing = db.row("SELECT * FROM exam_courses WHERE userId = ? AND name = ? LIMIT 1", (user_id, name))
    bank_id = item.get("bankId") or _match_bank_id(user_id, name)
    if existing:
        old_topics = db.loads(existing.get("topics"), [])
        merged_topics = list(dict.fromkeys([*old_topics, *(item.get("topics") or [])]))[:30]
        return planner_module.update_course_record(
            user_id,
            int(existing["id"]),
            {
                "examDate": exam_date or existing["examDate"],
                "examTime": item.get("examTime") or existing["examTime"],
                "credit": item.get("credit") or existing["credit"],
                "bankId": existing.get("bankId") or bank_id,
                "topics": merged_topics,
                "notes": item.get("notes") or existing.get("notes") or "",
            },
        )
    return planner_module.create_course_record(
        user_id,
        {
            "name": name,
            "examDate": exam_date,
            "examTime": item.get("examTime") or "09:00",
            "credit": item.get("credit") or 3.0,
            "mastery": item.get("mastery") or 3,
            "bankId": bank_id,
            "topics": item.get("topics") or [],
            "notes": item.get("notes") or "",
        },
    )


async def ingest_and_organize(
    user_id: int,
    *,
    kind: str = "auto",
    text: str = "",
    filename: str = "",
    raw_bytes: bytes | None = None,
    content_type: str = "",
    course_id: int | None = None,
    course_name: str = "",
    auto_plan: bool = True,
    save_note: bool = True,
    use_ai: bool = True,
) -> dict[str, Any]:
    """Full pipeline: extract -> classify -> organize (AI + deterministic) -> persist -> auto-plan."""
    settings = planner_module.get_reminder_settings(user_id)
    today = planner_module.now_local(settings["timezone"]).date()

    extracted_text = (text or "").strip()
    is_image = False
    image_b64: str | None = None
    image_mime = content_type or "image/png"

    if raw_bytes is not None:
        file_text, is_image = extract_text_from_upload(filename, raw_bytes)
        if is_image:
            image_b64 = base64.b64encode(raw_bytes).decode("ascii")
            if filename.lower().endswith((".jpg", ".jpeg")):
                image_mime = "image/jpeg"
            elif filename.lower().endswith(".webp"):
                image_mime = "image/webp"
        elif file_text:
            extracted_text = f"{extracted_text}\n{file_text}".strip() if extracted_text else file_text

    if not extracted_text and not image_b64:
        raise HTTPException(status_code=400, detail="请上传文件或粘贴课程表 / 期末考试表 / 考试资料内容")

    ai_data = (
        await _try_ai_organize(
            user_id,
            kind=kind,
            text=extracted_text,
            image_b64=image_b64,
            image_mime=image_mime,
            today=today,
        )
        if use_ai
        else None
    )

    if is_image and not ai_data:
        raise HTTPException(
            status_code=400,
            detail="截图识别需要先在「设置」中配置支持识图的 AI 模型；也可以直接上传 Excel/Word/PDF 或粘贴文本。",
        )

    resolved_kind = kind if kind in ("timetable", "exam_schedule", "exam_material") else ""
    if not resolved_kind:
        ai_kind = (ai_data or {}).get("kind")
        if ai_kind in ("timetable", "exam_schedule", "exam_material"):
            resolved_kind = ai_kind
        else:
            resolved_kind = detect_material_kind(extracted_text, filename)

    imported_timetable: list[dict] = []
    imported_courses: list[dict] = []
    extracted_topics: list[str] = []
    summary_md = ""
    saved_note_id: int | None = None
    material_id: int | None = None
    now = db.now_iso()

    # 1) Timetable blocks (can come from timetable kind OR mixed AI output)
    raw_blocks = (ai_data or {}).get("timetable") if isinstance((ai_data or {}).get("timetable"), list) else []
    if not raw_blocks and resolved_kind == "timetable":
        raw_blocks = parse_timetable_deterministic(extracted_text)

    if raw_blocks:
        with db.tx() as c:
            for b in raw_blocks:
                cname = str(b.get("courseName") or "").strip()
                wd = int(b.get("weekday") or 0)
                st = str(b.get("startTime") or "08:00").strip()
                et = str(b.get("endTime") or "09:40").strip()
                if not cname or not (1 <= wd <= 7):
                    continue
                if not planner_module.TIME_RE.match(st) or not planner_module.TIME_RE.match(et):
                    st, et = "08:00", "09:40"
                dup = c.execute(
                    "SELECT id FROM class_schedule_blocks WHERE userId = ? AND courseName = ? AND weekday = ? AND startTime = ?",
                    (user_id, cname, wd, st),
                ).fetchone()
                if dup:
                    continue
                bid = c.execute(
                    """INSERT INTO class_schedule_blocks
                       (userId, courseName, weekday, startTime, endTime, location, weeks, createdAt)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                    (user_id, cname, wd, st, et, str(b.get("location") or "")[:60], str(b.get("weeks") or "")[:40], now),
                ).lastrowid
                imported_timetable.append(
                    {"id": int(bid), "courseName": cname, "weekday": wd, "startTime": st, "endTime": et, "location": str(b.get("location") or "")}
                )
        summary_md = f"已整理并导入 {len(imported_timetable)} 条课程表时段，排期时会自动避开上课负荷较重的日子。"

    # 2) Final exam schedule courses
    raw_courses = (ai_data or {}).get("courses") if isinstance((ai_data or {}).get("courses"), list) else []
    if not raw_courses and resolved_kind == "exam_schedule":
        raw_courses = parse_exam_schedule_deterministic(extracted_text, today)

    for c_item in raw_courses:
        name = str(c_item.get("name") or "").strip()
        edate = str(c_item.get("examDate") or "").strip()
        if not name or not planner_module.DATE_RE.match(edate):
            continue
        saved_c = _upsert_exam_course(user_id, c_item)
        imported_courses.append(saved_c)

    if imported_courses and not summary_md:
        names = "、".join(c["name"] for c in imported_courses[:6])
        summary_md = f"已从期末考试表中整理 {len(imported_courses)} 门考试科目：{names}。"

    # 3) Exam study materials -> extract key topics, merge into course, save review note
    if resolved_kind == "exam_material" or (not imported_timetable and not imported_courses):
        ai_mat = (ai_data or {}).get("material") if isinstance((ai_data or {}).get("material"), dict) else None
        det = parse_exam_material_deterministic(extracted_text, filename, fallback_course=course_name)
        mat_course_name = (
            course_name.strip()
            or (ai_mat.get("courseName") if ai_mat and ai_mat.get("courseName") else "")
            or det["courseName"]
        )
        extracted_topics = (
            [str(t).strip() for t in ai_mat["topics"] if str(t).strip()][:20]
            if (ai_mat and isinstance(ai_mat.get("topics"), list) and ai_mat["topics"])
            else det["topics"]
        )
        summary_md = (
            str(ai_mat["summary"]).strip()
            if (ai_mat and str(ai_mat.get("summary") or "").strip())
            else det["summary"]
        )

        # Link to target course (by explicit course_id, matching name, or create a default course)
        target_course = None
        if course_id is not None:
            target_course = db.row("SELECT * FROM exam_courses WHERE id = ? AND userId = ?", (int(course_id), user_id))
        if not target_course and mat_course_name:
            target_course = db.row(
                "SELECT * FROM exam_courses WHERE userId = ? AND name = ? LIMIT 1", (user_id, mat_course_name)
            )
        if target_course:
            merged = list(dict.fromkeys([*db.loads(target_course.get("topics"), []), *extracted_topics]))[:30]
            updated = planner_module.update_course_record(user_id, int(target_course["id"]), {"topics": merged})
            imported_courses.append(updated)
            target_course_id = int(target_course["id"])
            mat_course_name = target_course["name"]
        else:
            target_course_id = None
            if mat_course_name:
                # Auto-create course with provisional exam date (+14 days) so auto-plan works immediately
                created_c = _upsert_exam_course(
                    user_id,
                    {
                        "name": mat_course_name,
                        "examDate": (today + timedelta(days=14)).isoformat(),
                        "topics": extracted_topics,
                        "notes": "由考试资料自动建科（请按实际考试时间微调日期）",
                    },
                )
                imported_courses.append(created_c)
                target_course_id = int(created_c["id"])

        material_id = db.run(
            """INSERT INTO study_materials
               (userId, courseId, courseName, materialType, filename, contentType, rawText, summary, extractedTopics, createdAt)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                user_id,
                target_course_id,
                mat_course_name,
                resolved_kind,
                filename or "粘贴资料",
                content_type or "text/plain",
                extracted_text[:40000],
                summary_md,
                db.dumps(extracted_topics),
                now,
            ),
        )

        if save_note and summary_md:
            note_title = f"{mat_course_name or '期末资料'} · 重点整理"
            saved_note_id = db.run(
                """INSERT INTO note_tree (parent_id, title, type, content, sort_order, createdAt, updatedAt, userId)
                   VALUES (NULL, ?, 'note', ?, 0, ?, ?, ?)""",
                (note_title, summary_md, now, now, user_id),
            )
    else:
        # Also record timetable / exam_schedule upload in study_materials history
        material_id = db.run(
            """INSERT INTO study_materials
               (userId, courseId, courseName, materialType, filename, contentType, rawText, summary, extractedTopics, createdAt)
               VALUES (?, NULL, '', ?, ?, ?, ?, ?, '[]', ?)""",
            (user_id, resolved_kind, filename or "粘贴内容", content_type or "text/plain", extracted_text[:40000], summary_md, now),
        )

    # 4) Auto-arrange study plan if courses exist
    plan_result = None
    if auto_plan:
        existing_courses = planner_module.list_courses_enriched(user_id, today=today)
        if any(c["daysLeft"] >= 0 for c in existing_courses):
            plan_result = planner_module.generate_study_plan(user_id, preserve_done=True, source="planner")

    return {
        "ok": True,
        "kind": resolved_kind,
        "materialId": material_id,
        "summary": summary_md,
        "importedTimetableCount": len(imported_timetable),
        "importedTimetable": imported_timetable,
        "importedCourseCount": len(imported_courses),
        "importedCourses": imported_courses,
        "extractedTopics": extracted_topics,
        "savedNoteId": saved_note_id,
        "planResult": plan_result,
    }


# --------------------------------------------------------------------------
# REST Endpoints
# --------------------------------------------------------------------------


@router.post("/api/planner/ingest")
async def api_ingest(request: Request, user: CurrentUser = Depends(current_user)):
    """Accept either multipart/form-data (file + fields) or application/json (pasted text)."""
    ctype = (request.headers.get("content-type") or "").lower()
    if "multipart/form-data" in ctype:
        form = await request.form()
        kind = str(form.get("kind") or "auto")
        text = str(form.get("text") or "")
        course_name = str(form.get("courseName") or "")
        course_id_raw = form.get("courseId")
        course_id = int(course_id_raw) if course_id_raw not in (None, "") else None
        auto_plan = str(form.get("autoPlan") or "true").lower() not in ("false", "0", "no")
        save_note = str(form.get("saveNote") or "true").lower() not in ("false", "0", "no")
        upload = form.get("file")
        filename = ""
        raw_bytes = None
        upload_ctype = ""
        if upload is not None and hasattr(upload, "read"):
            filename = str(getattr(upload, "filename", "") or "")
            upload_ctype = str(getattr(upload, "content_type", "") or "")
            raw_bytes = await upload.read()
        return await ingest_and_organize(
            user.id,
            kind=kind,
            text=text,
            filename=filename,
            raw_bytes=raw_bytes,
            content_type=upload_ctype,
            course_id=course_id,
            course_name=course_name,
            auto_plan=auto_plan,
            save_note=save_note,
        )

    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="请求体必须为 JSON 对象")
    return await ingest_and_organize(
        user.id,
        kind=str(body.get("kind") or "auto"),
        text=str(body.get("text") or ""),
        filename=str(body.get("filename") or ""),
        course_id=int(body["courseId"]) if body.get("courseId") not in (None, "") else None,
        course_name=str(body.get("courseName") or ""),
        auto_plan=bool(body.get("autoPlan", True)),
        save_note=bool(body.get("saveNote", True)),
    )


@router.get("/api/planner/timetable")
async def api_list_timetable(user: CurrentUser = Depends(current_user)):
    return {
        "blocks": db.rows(
            "SELECT * FROM class_schedule_blocks WHERE userId = ? ORDER BY weekday ASC, startTime ASC, id ASC",
            (user.id,),
        ),
        "weekdayClassMinutes": planner_module.get_weekday_class_minutes(user.id),
    }


@router.delete("/api/planner/timetable/{block_id}")
async def api_delete_timetable_block(block_id: int, user: CurrentUser = Depends(current_user)):
    db.run("DELETE FROM class_schedule_blocks WHERE id = ? AND userId = ?", (block_id, user.id))
    return {"success": True}


@router.delete("/api/planner/timetable")
async def api_clear_timetable(user: CurrentUser = Depends(current_user)):
    db.run("DELETE FROM class_schedule_blocks WHERE userId = ?", (user.id,))
    return {"success": True}


@router.get("/api/planner/materials")
async def api_list_materials(user: CurrentUser = Depends(current_user)):
    rows = db.rows(
        "SELECT id, courseId, courseName, materialType, filename, summary, extractedTopics, createdAt "
        "FROM study_materials WHERE userId = ? ORDER BY createdAt DESC, id DESC LIMIT 50",
        (user.id,),
    )
    return [{**r, "extractedTopics": db.loads(r.get("extractedTopics"), [])} for r in rows]


@router.delete("/api/planner/materials/{material_id}")
async def api_delete_material(material_id: int, user: CurrentUser = Depends(current_user)):
    db.run("DELETE FROM study_materials WHERE id = ? AND userId = ?", (material_id, user.id))
    return {"success": True}
