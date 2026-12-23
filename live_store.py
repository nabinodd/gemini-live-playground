"""Settings, usage estimates and local conversation history."""

import json
import re
import sqlite3
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4


LIVE = "gemini-live-1"
DUPLEX = "gemini-live-duplex-1"
DATABASE = Path(__file__).with_name("var") / "gemini-live.sqlite3"
DEFAULTS = {
    LIVE: {
        "model": LIVE, "voice": "Zephyr", "language": "ne", "thinking": "minimal",
        "prompt": "नेपालीमा बोल्नुहोस्। नेपालमा बोलिने स्वाभाविक र सरल नेपाली प्रयोग गर्नुहोस्। उत्तर सामान्यतया एक वा दुई वाक्यमा दिनुहोस्।",
        "greeting": "नमस्ते, स्वागत छ! कुरा सुरु गरौँ।",
        "minutes": 5, "save_transcript": True, "silence_ms": None,
        "start_sensitivity": "", "end_sensitivity": "", "standby_seconds": None,
    },
    DUPLEX: {
        "model": DUPLEX, "voice": "Fola", "language": "en-US", "thinking": "low",
        "prompt": "You are a call center agent. Listen carefully and keep answers helpful, conversational and brief.",
        "greeting": "Hello, welcome. How can I help you today?",
        "minutes": 5, "save_transcript": True, "standby_seconds": None,
        "silence_ms": None, "start_sensitivity": "", "end_sensitivity": "",
    },
}
INPUT_RATES = {"text": 0.75, "audio": 3.0, "image": 1.0, "video": 1.0}
OUTPUT_RATES = {"text": 4.5, "audio": 12.0}


def session_settings(overrides):
    if not isinstance(overrides, dict):
        raise ValueError("Expected call settings.")
    model = overrides.get("model", LIVE)
    if model not in (LIVE, DUPLEX):
        raise ValueError("Choose a supported Live model.")
    settings = {**DEFAULTS[model], **{key: value for key, value in overrides.items() if key in DEFAULTS[model]}}

    for field, limit in (("voice", 128), ("language", 32), ("prompt", 8000), ("greeting", 500)):
        value = settings[field]
        if not isinstance(value, str) or len(value) > limit:
            raise ValueError(f"Check the {field} field (maximum {limit} characters).")
        settings[field] = value.strip()
    if not settings["voice"] or not re.fullmatch(r"[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*", settings["language"]):
        raise ValueError("Enter a voice and a language code such as ne or en-US.")
    levels = ("minimal", "low", "medium", "high") if model == LIVE else ("low", "medium", "high")
    if settings["thinking"] not in levels:
        raise ValueError("Choose a thinking level supported by the selected model.")

    for field, minimum, maximum in (("minutes", 1, 15), ("silence_ms", 100, 3000), ("standby_seconds", 5, 60)):
        value = settings[field]
        if value is None and field != "minutes":
            continue
        if type(value) is not int or not minimum <= value <= maximum:
            raise ValueError(f"{field.replace('_', ' ').capitalize()} must be between {minimum} and {maximum}.")
    if type(settings["save_transcript"]) is not bool or any(
        settings[field] not in ("", "high", "low") for field in ("start_sensitivity", "end_sensitivity")
    ):
        raise ValueError("Check the speech sensitivity and transcript settings.")

    if model == DUPLEX:
        settings.update(silence_ms=None, start_sensitivity="", end_sensitivity="")
    else:
        settings["standby_seconds"] = None
    return settings


def gemini_config(settings):
    prompt = settings["prompt"]
    generation = {
        "thinking_level": settings["thinking"],
        "speech_config": [{"voice": settings["voice"], "language": settings["language"]}],
    }
    audio = {}
    if settings["model"] == DUPLEX:
        if settings["greeting"]:
            prompt = f'{prompt}\n\nAt the start of this call, greet the caller once by saying: {settings["greeting"]}'
        if settings["standby_seconds"] is not None:
            audio["standby_config"] = {"idle_timeout_seconds": settings["standby_seconds"]}
    else:
        for setting, parameter in (
            ("silence_ms", "silence_duration_ms"),
            ("start_sensitivity", "start_of_speech_sensitivity"),
            ("end_sensitivity", "end_of_speech_sensitivity"),
        ):
            if settings[setting]:
                audio[parameter] = settings[setting]
    if audio:
        generation["audio_config"] = audio
    config = {"model": settings["model"], "store": False, "generation_config": generation}
    if prompt.strip():
        config["system_instruction"] = prompt.strip()
    return config


def count(value):
    return value if type(value) is int and 0 <= value <= 10**12 else 0


def breakdown(report, key):
    result = Counter()
    values = report.get(key)
    if isinstance(values, list):
        for value in values:
            if isinstance(value, dict) and isinstance(value.get("modality"), str):
                result[value["modality"].lower()] += count(value.get("tokens"))
    return result


def live_price(report):
    inputs = breakdown(report, "input_tokens_by_modality")
    outputs = breakdown(report, "output_tokens_by_modality")
    cached = breakdown(report, "cached_tokens_by_modality")
    cache_total = count(report.get("total_cached_tokens"))
    if cache_total and not cached and len(inputs) == 1:
        cached[next(iter(inputs))] = min(cache_total, sum(inputs.values()))

    input_cost = 0.0
    if not cache_total or sum(cached.values()) == cache_total:
        for modality, rate in INPUT_RATES.items():
            discounted = min(inputs[modality], cached[modality])
            input_cost += (inputs[modality] - discounted) * rate + discounted * rate * 0.05
    output_cost = sum(outputs[modality] * rate for modality, rate in OUTPUT_RATES.items())
    thoughts = count(report.get("total_thought_tokens"))
    output_total = count(report.get("total_output_tokens"))
    unlisted_output = max(0, output_total - sum(outputs.values()))
    reported_total = count(report.get("total_tokens"))
    thoughts_in_output_total = 0 < reported_total <= count(report.get("total_input_tokens")) + output_total
    unpriced_thoughts = min(thoughts, unlisted_output) if thoughts_in_output_total else thoughts
    output_cost += unpriced_thoughts * OUTPUT_RATES["text"]
    complete = (
        count(report.get("total_input_tokens")) <= sum(inputs[key] for key in INPUT_RATES)
        and (not unlisted_output or thoughts_in_output_total and unlisted_output <= thoughts)
        and not (inputs.keys() - INPUT_RATES.keys())
        and not (outputs.keys() - OUTPUT_RATES.keys())
        and cache_total <= sum(cached.values())
    )
    return (input_cost + output_cost) / 1_000_000, complete


def usage_stats(model, reports, duration_ms):
    if model == DUPLEX:
        reports = reports[-1:]
    token_keys = {
        "input_tokens": "total_input_tokens", "output_tokens": "total_output_tokens",
        "cached_tokens": "total_cached_tokens", "thinking_tokens": "total_thought_tokens",
        "total_tokens": "total_tokens",
    }
    stats = {
        name: sum(count(report.get(field)) for report in reports)
        if any(field in report for report in reports) else None
        for name, field in token_keys.items()
    }
    if stats["total_tokens"] is None and any(stats[name] is not None for name in ("input_tokens", "output_tokens")):
        stats["total_tokens"] = (stats["input_tokens"] or 0) + (stats["output_tokens"] or 0) + (stats["thinking_tokens"] or 0)
    for direction in ("input", "output"):
        field = f"{direction}_tokens_by_modality"
        details = Counter()
        for report in reports:
            details.update(breakdown(report, field))
        stats[f"{direction}_by_modality"] = dict(details)

    if model == LIVE:
        priced = [live_price(report) for report in reports]
        dollars = sum(cost for cost, _ in priced)
        stats["estimated_usd"] = round(dollars, 8) if priced and (dollars or all(full for _, full in priced)) else None
        stats["cost_basis"] = (
            "Waiting for token usage" if not reports else
            "Reported token usage" if all(full for _, full in priced) else "Partial estimate · missing token breakdown"
        )
    else:
        report = reports[0] if reports else {}
        has_duration = any(key in report for key in ("total_audio_seconds", "total_audio_video_seconds", "total_standby_seconds"))
        audio = count(report.get("total_audio_seconds"))
        video = count(report.get("total_audio_video_seconds"))
        standby = count(report.get("total_standby_seconds"))
        cached = min(stats["input_tokens"] or 0, stats["cached_tokens"] or 0)
        # Use the token total to avoid adding reasoning twice if already included in output.
        output = stats["output_tokens"] or 0
        if not count(report.get("total_tokens")) or stats["total_tokens"] > (stats["input_tokens"] or 0) + output:
            output += stats["thinking_tokens"] or 0
        thinking = (((stats["input_tokens"] or 0) - cached) * 1.5 + cached * 0.075 + output * 7.5) / 1_000_000
        duration_cost = (audio * 0.09 + video * 0.105 + standby * 0.02) / 60 if has_duration else duration_ms / 60_000 * 0.09
        stats.update(
            estimated_usd=round(duration_cost + thinking, 8) if has_duration or duration_ms else None,
            cost_basis="Reported session time + thinking" if has_duration else "Browser time estimate · waiting for Gemini usage",
            billed_seconds=audio + video + standby if has_duration else None,
            standby_seconds=standby if has_duration else None,
        )
    return stats


def initialize():
    DATABASE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(DATABASE)) as db, db:
        db.execute("PRAGMA journal_mode = WAL")
        db.execute("""
            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL,
                model TEXT NOT NULL,
                settings TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 0,
                duration_ms INTEGER NOT NULL DEFAULT 0,
                state TEXT NOT NULL DEFAULT 'Connecting',
                preview TEXT NOT NULL DEFAULT '',
                messages TEXT NOT NULL DEFAULT '[]',
                usage TEXT NOT NULL DEFAULT '[]',
                stats TEXT NOT NULL DEFAULT '{}'
            )
        """)


def db_connection():
    db = sqlite3.connect(DATABASE)
    db.row_factory = sqlite3.Row
    return db


def create_conversation(settings):
    conversation_id = uuid4().hex
    created_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    with closing(db_connection()) as db, db:
        db.execute(
            "INSERT INTO conversations (id, created_at, model, settings) VALUES (?, ?, ?, ?)",
            (conversation_id, created_at, settings["model"], json.dumps(settings)),
        )
    return conversation_id


def read_conversations(conversation_id=None):
    with closing(db_connection()) as db:
        if conversation_id is None:
            rows = db.execute("""
                SELECT id, created_at, model, state, duration_ms, preview, stats
                FROM conversations ORDER BY created_at DESC
            """).fetchall()
            return [{**dict(row), "stats": json.loads(row["stats"])} for row in rows]
        row = db.execute("SELECT * FROM conversations WHERE id = ?", (conversation_id,)).fetchone()
        if row is None:
            return None
        result = dict(row)
        for field in ("settings", "messages", "usage", "stats"):
            result[field] = json.loads(result[field])
        return result


def delete_conversation(conversation_id):
    with closing(db_connection()) as db, db:
        return db.execute("DELETE FROM conversations WHERE id = ?", (conversation_id,)).rowcount == 1


def save_conversation(conversation_id, snapshot):
    revision = count(snapshot.get("revision"))
    state = snapshot.get("state")
    messages = snapshot.get("messages", [])
    reports = snapshot.get("usage", [])
    if not revision or state not in ("Active", "Ended", "Interrupted", "Failed") or not isinstance(messages, list) or not isinstance(reports, list):
        raise ValueError("Invalid conversation snapshot.")
    if any(not isinstance(report, dict) for report in reports):
        raise ValueError("Invalid usage report.")
    for message in messages:
        if not isinstance(message, dict) or message.get("role") not in ("user", "model") or not isinstance(message.get("text"), str):
            raise ValueError("Invalid transcript message.")
    duration = count(snapshot.get("duration_ms"))

    with closing(db_connection()) as db, db:
        row = db.execute("SELECT model, settings, revision, stats FROM conversations WHERE id = ?", (conversation_id,)).fetchone()
        if row is None:
            return None
        if row["revision"] >= revision:
            return json.loads(row["stats"])
        stats = usage_stats(row["model"], reports, duration)
        for field in ("interruptions", "response_count", "first_reply_ms", "last_turn_ms"):
            stats[field] = count(snapshot[field]) if snapshot.get(field) is not None else None
        if not json.loads(row["settings"])["save_transcript"]:
            messages = []
        preview = next((message["text"][:120] for message in messages if message["role"] == "user"), "")
        db.execute("""
            UPDATE conversations SET revision = ?, duration_ms = ?, state = ?, preview = ?,
                messages = ?, usage = ?, stats = ? WHERE id = ? AND revision < ?
        """, (revision, duration, state, preview, json.dumps(messages, ensure_ascii=False),
              json.dumps(reports), json.dumps(stats), conversation_id, revision))
    return stats
