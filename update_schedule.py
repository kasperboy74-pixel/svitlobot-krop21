import os
import re
from datetime import datetime
from zoneinfo import ZoneInfo
import requests
from bs4 import BeautifulSoup

CHANNEL_USERNAME = "SvitloKropyvnytskyiMisto"
QUEUE = "2.1"
CHANNEL_KEY = os.environ["CHANNEL_KEY"].strip()
KYIV_TZ = ZoneInfo("Europe/Kyiv")


def parse_intervals_to_24h(text_line: str) -> str:
    hours = ["0"] * 24
    # Поддерживает форматы "06-08", "06:00-08:00", "6-8" и разные тире
    for start_s, end_s in re.findall(r"\b(\d{1,2})(?::\d{2})?\s*[-–—]\s*(\d{1,2})(?::\d{2})?\b", text_line):
        start, end = int(start_s), int(end_s)
        if 0 <= start < 24 and 1 <= end <= 24 and start < end:
            for h in range(start, end):
                hours[h] = "1"
    return "".join(hours)


def fetch_telegram_schedules() -> dict[datetime.date, str]:
    url = f"https://t.me/s/{CHANNEL_USERNAME}"
    resp = requests.get(url, headers={"User-Agent": "Mozilla/5.0"}, timeout=20)
    resp.raise_for_status()

    soup = BeautifulSoup(resp.text, "html.parser")
    schedules = {}

    for msg in soup.select(".tgme_widget_message_text"):
        text = msg.get_text("\n")

        # Ищем дату формата ДД.ММ.ГГГГ (например, "На 02.12.2026")
        date_match = re.search(r"На\s+(\d{2}\.\d{2}\.\d{4})", text, re.IGNORECASE)
        if not date_match:
            date_match = re.search(r"(\d{2}\.\d{2}\.\d{4})", text)
        if not date_match:
            continue

        try:
            target_date = datetime.strptime(date_match.group(1), "%d.%m.%Y").date()
        except ValueError:
            continue

        # Ищем строку конкретно для Черги 2.1; если в посте только одна очередь без префикса — берём весь пост
        queue_match = re.search(rf"Черга\s+{re.escape(QUEUE)}\s*[:\-–]\s*([^\n]+)", text, re.IGNORECASE)
        target_line = queue_match.group(1) if queue_match else text

        # Проверяем, что в тексте вообще есть интервалы времени
        if not re.search(r"\b\d{1,2}(?::\d{2})?\s*[-–—]\s*\d{1,2}(?::\d{2})?\b", target_line):
            continue

        day_grid = parse_intervals_to_24h(target_line)
        # Посты идут сверху вниз от старых к новым, поэтому свежие правки перезапишут старые
        schedules[target_date] = day_grid

    return schedules


def get_current_week_grid() -> list[str]:
    url = f"https://api.svitlobot.in.ua/website/getChannelTimetable?format=json&channel_key={CHANNEL_KEY}"
    resp = requests.get(url, timeout=20)
    resp.raise_for_status()

    # Ищем в ответе 7 блоков по 24 цифры (работает при любой структуре JSON)
    blocks = re.findall(r"[0-9]{24}", resp.text)
    if len(blocks) >= 7:
        return blocks[:7]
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
    tg_schedules = fetch_telegram_schedules()
    if not tg_schedules:
        print("Графиков в канале пока не найдено.")
        return

    week_grid = get_current_week_grid()
    original_grid = list(week_grid)

    for sched_date, day_bits in sorted(tg_schedules.items()):
        delta_days = (sched_date - today).days
        # Обновляем только актуальные дни (сегодня и до 6 дней вперёд), чтобы не затереть будущую неделю прошлым постом
        if 0 <= delta_days <= 6:
            weekday_idx = sched_date.weekday()  # 0 = Пн ... 6 = Вс
            if week_grid[weekday_idx] != day_bits:
                print(f"Изменение на {sched_date} (день недели {weekday_idx + 1}): {week_grid[weekday_idx]} -> {day_bits}")
                week_grid[weekday_idx] = day_bits

    if week_grid != original_grid:
        save_week_grid(week_grid)
    else:
        print("Изменений нет, график уже актуален.")


if __name__ == "__main__":
    main()
