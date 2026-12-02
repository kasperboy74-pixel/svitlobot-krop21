import os
import re
from datetime import datetime, date
from zoneinfo import ZoneInfo
import requests
from bs4 import BeautifulSoup

CHANNEL_USERNAME = "SvitloKropyvnytskyiMisto"
QUEUE = "2.1"
CHANNEL_KEY = os.environ["CHANNEL_KEY"].strip()
KYIV_TZ = ZoneInfo("Europe/Kyiv")


def parse_intervals_to_24h(text_line: str) -> str:
    hours = ["0"] * 24
    for start_s, end_s in re.findall(r"\b(\d{1,2})(?::\d{2})?\s*[-–—]\s*(\d{1,2})(?::\d{2})?\b", text_line):
        start, end = int(start_s), int(end_s)
        if 0 <= start < 24 and 1 <= end <= 24 and start < end:
            for h in range(start, end):
                hours[h] = "1"
    return "".join(hours)


def extract_target_date(text: str, today: date) -> date | None:
    # Сначала ищем дату после слова "На" (например: "На 03.12.2026", "На 04.12", "На 04.12.26")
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
        # Переход через Новый год (в конце декабря пост на январь)
        if today.month == 12 and month == 1:
            year += 1

    try:
        return date(year, month, day)
    except ValueError:
        return None


def fetch_telegram_schedules(today: date) -> dict[date, str]:
    url = f"https://t.me/s/{CHANNEL_USERNAME}"
    resp = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=20)
    resp.raise_for_status()

    soup = BeautifulSoup(resp.text, "html.parser")
    schedules = {}

    for msg in soup.select(".tgme_widget_message_text"):
        text = msg.get_text("\n")
        target_date = extract_target_date(text, today)
        if not target_date:
            continue

        queue_match = re.search(rf"Черга\s+{re.escape(QUEUE)}\s*[:\-–]\s*([^\n]+)", text, re.IGNORECASE)
        target_line = queue_match.group(1) if queue_match else text

        if not re.search(r"\b\d{1,2}(?::\d{2})?\s*[-–—]\s*\d{1,2}(?::\d{2})?\b", target_line):
            continue

        schedules[target_date] = parse_intervals_to_24h(target_line)

    return schedules


def get_current_week_grid() -> list[str]:
    url = f"https://api.svitlobot.in.ua/website/getChannelTimetable?format=json&channel_key={CHANNEL_KEY}"
    resp = requests.get(url, timeout=20)
    resp.raise_for_status()

    # Убираем кавычки/пробелы, если массив чисел сериализован как [0,1,0,...]
    compact = re.sub(r"[\s\",\[\]]", "", resp.text)
    blocks = re.findall(r"[0-3]{24}", compact)
    if len(blocks) >= 7:
        return blocks[:7]

    print(f"Не удалось прочитать текущую сетку из API, ответ: {resp.text[:300]}")
    return ["0" * 24 for _ in range(7)]


def save_week_grid(week_grid: list[str]) -> None:
    timetable_data = ";".join(week_grid) + ";"
    url = "https://api.svitlobot.in.ua/website/timetableEditEvent"
    params = {
        "channel_key": CHANNEL_KEY,
        "timetableData": timetable_data,
    }
    resp = requests.get(url, params=params, timeout=20)
    resp.raise_for_status()
    print(f"График обновлён! Ответ сервера: {resp.text[:200]}")


def main():
    today = datetime.now(KYIV_TZ).date()
    current_year_week = today.isocalendar()[:2]  # (год, номер_недели)

    tg_schedules = fetch_telegram_schedules(today)
    if not tg_schedules:
        print("Графиков в канале пока не найдено.")
        return

    week_grid = get_current_week_grid()
    original_grid = list(week_grid)

    for sched_date, day_bits in sorted(tg_schedules.items()):
        # Берём все дни текущей календарной недели (Пн–Нд), включая вчерашний и завтрашний
        if sched_date.isocalendar()[:2] == current_year_week:
            weekday_idx = sched_date.weekday()
            if week_grid[weekday_idx] != day_bits:
                print(f"Изменение на {sched_date} (день {weekday_idx + 1}): {week_grid[weekday_idx]} -> {day_bits}")
                week_grid[weekday_idx] = day_bits

    if week_grid != original_grid:
        save_week_grid(week_grid)
    else:
        print("Изменений нет, график уже актуален.")


if __name__ == "__main__":
    main()
