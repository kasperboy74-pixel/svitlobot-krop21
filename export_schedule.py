"""
Читает графики всех очередей из Telegram-канала и сохраняет их в JSON
для publish/publish.mjs (картинки в стиле ДТЭК).

Запуск:  python export_schedule.py publish/parsed.json
Если в канале нет графика на сегодня или завтра, файл не создаётся.
"""
import json
import re
import sys
from datetime import datetime, date, timedelta
from zoneinfo import ZoneInfo

import requests
from bs4 import BeautifulSoup

CHANNEL_USERNAME = "SvitloKropyvnytskyiMisto"
KYIV_TZ = ZoneInfo("Europe/Kyiv")

GROUP_RE = r"\d{1,2}\.\d"
GROUP_LIST = rf"((?:{GROUP_RE})(?:\s*(?:,|та|і|и|&)\s*{GROUP_RE})*)"
# «Черга 1.1: …», «Черги 1.1 та 1.2: …» — где угодно в строке, несколько в строке
QUEUE_RE = re.compile(rf"Черг[аи]\s*{GROUP_LIST}\s*[:\-–—]\s*", re.IGNORECASE)
# «1.1 - …», «• 2.2 — …» — только в начале строки
BARE_RE = re.compile(rf"^\W*{GROUP_LIST}\s*[:\-–—]\s*(.+)$")
INTERVAL_RE = re.compile(r"(\d{1,2})(?:[:.](\d{2}))?\s*[-–—]\s*(\d{1,2})(?:[:.](\d{2}))?")


def extract_target_date(text: str, today: date) -> date | None:
    # Та же логика, что в update_schedule.py
    m = re.search(r"\bНа\s+(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?\b", text, re.IGNORECASE)
    if not m:
        m = re.search(r"\b(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?\b", text)
    if not m:
        return None
    day, month = int(m.group(1)), int(m.group(2))
    year_s = m.group(3)
    if year_s:
        year = int(year_s) + 2000 if len(year_s) == 2 else int(year_s)
    else:
        year = today.year
        if today.month == 12 and month == 1:
            year += 1
    try:
        return date(year, month, day)
    except ValueError:
        return None


def parse_intervals(text: str) -> list[str]:
    """'08:00-10:30, 15-18' -> ['08:00-10:30', '15:00-18:00'] с точностью до 30 минут."""
    result = []
    for h1, m1, h2, m2 in INTERVAL_RE.findall(text):
        start = int(h1) * 60 + int(m1 or 0)
        end = int(h2) * 60 + int(m2 or 0)
        if end == 0:
            end = 24 * 60  # «22:00-00:00»
        if not (0 <= start < 1440 and 0 < end <= 1440 and start < end):
            continue
        start = start // 30 * 30          # округляем наружу: лучше показать
        end = -(-end // 30) * 30          # отключение чуть шире, чем пропустить
        result.append(f"{start // 60:02d}:{start % 60:02d}-{end // 60:02d}:{end % 60:02d}")
    return result


def _segments(line: str):
    """Пары (список групп, текст с интервалами) из одной строки."""
    found = list(QUEUE_RE.finditer(line))
    if found:
        for i, m in enumerate(found):
            end = found[i + 1].start() if i + 1 < len(found) else len(line)
            yield m.group(1), line[m.end():end]
        return
    m = BARE_RE.match(line)
    if m:
        yield m.group(1), m.group(2)


def parse_groups(text: str) -> dict[str, list[str]]:
    groups = {}
    for line in text.splitlines():
        for names, value in _segments(line.strip()):
            intervals = parse_intervals(value)
            # «Черга 1.1: світло є» / «без відключень» — пустой список тоже валиден
            no_outage = re.search(r"без\s+відключень|світло\s+є|не\s+відключа", value, re.IGNORECASE)
            if not intervals and not no_outage:
                continue
            for g in re.findall(GROUP_RE, names):
                groups[g] = intervals
    return groups


def fetch_posts():
    resp = requests.get(f"https://t.me/s/{CHANNEL_USERNAME}",
                        headers={"User-Agent": "Mozilla/5.0"}, timeout=20)
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, "html.parser")
    for msg in soup.select(".tgme_widget_message"):  # от старых к новым
        text_el = msg.select_one(".tgme_widget_message_text")
        if not text_el:
            continue
        time_el = msg.select_one(".tgme_widget_message_date time")
        posted = None
        if time_el and time_el.get("datetime"):
            posted = datetime.fromisoformat(time_el["datetime"]).astimezone(KYIV_TZ)
        yield text_el.get_text("\n"), posted


def build(posts, today: date) -> dict | None:
    tomorrow = today + timedelta(days=1)
    days: dict[str, dict[str, list[str]]] = {}
    updated: datetime | None = None
    for text, posted in posts:
        target = extract_target_date(text, today)
        if target not in (today, tomorrow):
            continue
        groups = parse_groups(text)
        if not groups:
            continue
        # Более поздний пост перекрывает более ранний (по каждой очереди)
        days.setdefault(target.isoformat(), {}).update(groups)
        if posted and (updated is None or posted > updated):
            updated = posted
    if not days:
        return None
    out = {"days": dict(sorted(days.items()))}
    if updated:
        out["updated"] = updated.strftime("%d.%m.%Y %H:%M")
    return out


def main():
    out_path = sys.argv[1] if len(sys.argv) > 1 else "parsed.json"
    today = datetime.now(KYIV_TZ).date()
    data = build(fetch_posts(), today)
    if not data:
        print("Графиков на сегодня/завтра в канале не найдено — публиковать нечего.")
        return
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    for d, groups in data["days"].items():
        print(f"{d}: очередей {len(groups)}")
    print(f"Сохранено в {out_path}")


if __name__ == "__main__":
    main()
