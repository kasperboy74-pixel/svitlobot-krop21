// Подпись к посту в стиле СвітлоБота:
//
//   Розклад:
//   🗓 на сьогодні, 05.12.2026 (Субота):
//   <s>05:30 - 09:00 (3.5 год.)</s>      ← уже закончилось
//   14:00 - 20:00 (6 год.)

import { epochToDate } from './convert.mjs';

const WEEKDAYS = ['Неділя', 'Понеділок', 'Вівторок', 'Середа', 'Четвер', "П'ятниця", 'Субота'];

const HALVES = { no: [1, 1], first: [1, 0], second: [0, 1], yes: [0, 0] };

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// { "1": "no", ... "24": "yes" } -> [[startMin, endMin], ...]
export function outageIntervals(hours) {
  const slots = [];
  for (let h = 1; h <= 24; h++) slots.push(...(HALVES[hours?.[String(h)]] || [0, 0]));
  const res = [];
  for (let i = 0; i < 48; i++) {
    if (!slots[i]) continue;
    const start = i;
    while (i < 48 && slots[i]) i++;
    res.push([start * 30, i * 30]);
  }
  return res;
}

export function dayLabel(date, today) {
  if (date === today) return 'на сьогодні';
  if (date > today) return 'на завтра';
  return '';
}

const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const dur = m => `${Number.isInteger(m / 60) ? m / 60 : (m / 60).toFixed(1)} год.`;

function kyivNowMinutes(now) {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  return Number(p.find(x => x.type === 'hour').value) * 60 + Number(p.find(x => x.type === 'minute').value);
}

/**
 * HTML-подпись для одной группы (parse_mode=HTML).
 * @param data   JSON в формате outage-data-ua
 * @param gpvKey например 'GPV2.1'
 * @param today  'YYYY-MM-DD' по Киеву
 */
export function buildGroupCaption({ data, gpvKey, today, now = new Date(), title = 'Розклад:', attention = null }) {
  const lines = [escapeHtml(title)];
  const nowMin = kyivNowMinutes(now);
  const epochs = Object.keys(data?.fact?.data || {}).sort();
  for (const epoch of epochs) {
    const date = epochToDate(epoch);
    const [y, m, d] = date.split('-');
    const weekday = WEEKDAYS[new Date(Date.UTC(+y, +m - 1, +d)).getUTCDay()];
    const label = dayLabel(date, today);
    lines.push(`🗓 <b>${label ? `${label}, ` : ''}${d}.${m}.${y} (${weekday}):</b>`);
    const intervals = outageIntervals(data.fact.data[epoch]?.[gpvKey]);
    if (!intervals.length) {
      lines.push('Відключень не заплановано ✅');
    }
    for (const [s, e] of intervals) {
      const text = `${hhmm(s)} - ${hhmm(e)} (${dur(e - s)})`;
      // Зачёркнуто: уже закончилось (для прошлых дней — всё)
      const past = date < today || (date === today && e <= nowMin);
      lines.push(past ? `<s>${text}</s>` : text);
    }
    lines.push('');
  }
  if (attention) lines.push(escapeHtml(attention));
  return lines.join('\n').trim().slice(0, 1024);
}
