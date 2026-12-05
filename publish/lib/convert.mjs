// Превращает простой JSON от вашего парсера в формат outage-data-ua,
// который понимают HTML-шаблоны (те же, что рисуют картинки ДТЭК).

import { createHash } from 'node:crypto';

const kyivDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function kyivToday(now = new Date()) {
  return kyivDate.format(now); // YYYY-MM-DD
}

// Unix-время полуночи по Киеву для даты YYYY-MM-DD
export function kyivMidnightEpoch(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  // Пробуем оба возможных смещения Киева (UTC+2 зимой, UTC+3 летом)
  for (const off of [2, 3]) {
    const t = Date.UTC(y, m - 1, d, -off, 0, 0);
    const local = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(t));
    if (local === '00:00' && kyivDate.format(new Date(t)) === dateStr) return t / 1000;
  }
  throw new Error(`Не удалось вычислить полночь для ${dateStr}`);
}

function toMinutes(s) {
  const m = String(s).trim().match(/^(\d{1,2})(?:[:.](\d{2}))?$/);
  if (!m) throw new Error(`Не понимаю время "${s}"`);
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h > 24 || min >= 60 || (h === 24 && min > 0)) throw new Error(`Неверное время "${s}"`);
  if (min % 30 !== 0) throw new Error(`Время "${s}" не кратно 30 минутам`);
  return h * 60 + min;
}

// Принимает интервалы отключений в любом из видов:
//   "00-02, 04:30-06, 22-24"
//   ["00-02", "04:30-06"]
//   [["00:00","02:00"], ["04:30","06:00"]]
export function parseIntervals(value) {
  if (value == null || value === '') return [];
  let parts;
  if (typeof value === 'string') {
    parts = value.split(/[,;]+/).map(s => s.trim()).filter(Boolean);
  } else if (Array.isArray(value)) {
    parts = value;
  } else {
    throw new Error(`Неверный формат интервалов: ${JSON.stringify(value)}`);
  }
  return parts.map(p => {
    const pair = Array.isArray(p) ? p : String(p).split(/\s*[-–—]\s*/);
    if (pair.length !== 2) throw new Error(`Неверный интервал "${p}"`);
    const from = toMinutes(pair[0]);
    const to = toMinutes(pair[1]);
    if (to <= from) throw new Error(`Интервал "${p}": конец раньше начала`);
    return [from, to];
  });
}

// 48 получасов: true = света нет
function halfHourSlots(intervals) {
  const slots = new Array(48).fill(false);
  for (const [from, to] of intervals) {
    for (let t = from; t < to; t += 30) slots[t / 30] = true;
  }
  return slots;
}

function slotsToHours(slots) {
  const hours = {};
  for (let h = 0; h < 24; h++) {
    const a = slots[h * 2];
    const b = slots[h * 2 + 1];
    hours[String(h + 1)] = a && b ? 'no' : a ? 'first' : b ? 'second' : 'yes';
  }
  return hours;
}

export function groupKey(name) {
  const m = String(name).match(/(\d+)\.(\d+)/);
  if (!m) throw new Error(`Не понимаю группу "${name}" (ожидается вид 1.1)`);
  return `GPV${Number(m[1])}.${Number(m[2])}`;
}

function sortGroups(keys) {
  return [...keys].sort((a, b) => {
    const [a1, a2] = a.slice(3).split('.').map(Number);
    const [b1, b2] = b.slice(3).split('.').map(Number);
    return a1 - b1 || a2 - b2;
  });
}

function timeZoneColumns() {
  const tz = {};
  for (let h = 0; h < 24; h++) {
    const p = n => String(n).padStart(2, '0');
    tz[String(h + 1)] = [`${p(h)}-${p(h + 1)}`, `${p(h)}:00`, `${p(h + 1)}:00`];
  }
  return tz;
}

// Нормализует вход: { date, groups } или { days: { "YYYY-MM-DD": { groups } } }
export function normalizeInput(input) {
  const days = {};
  if (input.days && typeof input.days === 'object') {
    for (const [date, v] of Object.entries(input.days)) {
      days[date] = v && v.groups ? v.groups : v;
    }
  } else if (input.date && input.groups) {
    days[input.date] = input.groups;
  } else {
    throw new Error('Во входном JSON нужно поле "date" + "groups" или поле "days"');
  }
  for (const date of Object.keys(days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Дата "${date}" должна быть в формате YYYY-MM-DD`);
  }
  return days;
}

/**
 * Собирает JSON в формате outage-data-ua.
 * @param {object} opts
 *   input     — JSON от парсера
 *   previous  — предыдущий собранный JSON (чтобы сохранить сегодняшний день, когда пришёл только завтрашний)
 *   regionId, regionName, groups — настройки
 *   now       — текущее время (для тестов)
 */
export function buildRegionJson({ input, previous, regionId, regionName, groups, now = new Date() }) {
  const today = kyivToday(now);
  const todayEpoch = kyivMidnightEpoch(today);
  const tomorrowEpoch = todayEpoch + 86400 + 3600; // запас на переход времени
  const tomorrow = kyivDate.format(new Date(tomorrowEpoch * 1000));

  // Дни из прошлого запуска (только сегодня/завтра)
  const factData = {};
  for (const [epoch, day] of Object.entries(previous?.fact?.data ?? {})) {
    const d = kyivDate.format(new Date(Number(epoch) * 1000));
    if (d === today || d === tomorrow) factData[String(kyivMidnightEpoch(d))] = day;
  }

  const inputDays = normalizeInput(input);
  const allGroups = new Set((groups && groups.length ? groups : []).map(groupKey));

  for (const [date, groupMap] of Object.entries(inputDays)) {
    if (date < today) continue; // прошедшие дни молча пропускаем
    if (date !== today && date !== tomorrow) {
      console.warn(`[WARN] Пропускаю ${date}: показываются только сегодня (${today}) и завтра (${tomorrow})`);
      continue;
    }
    const day = {};
    for (const [name, intervals] of Object.entries(groupMap || {})) {
      const key = groupKey(name);
      allGroups.add(key);
      day[key] = slotsToHours(halfHourSlots(parseIntervals(intervals)));
    }
    // Группы, которых нет в посте, — без отключений
    for (const key of allGroups) if (!day[key]) day[key] = slotsToHours(new Array(48).fill(false));
    factData[String(kyivMidnightEpoch(date))] = day;
  }

  // Дополняем все дни полным набором групп
  for (const day of Object.values(factData)) {
    for (const key of allGroups) if (!day[key]) day[key] = slotsToHours(new Array(48).fill(false));
  }

  const ordered = {};
  for (const epoch of Object.keys(factData).sort()) {
    const day = factData[epoch];
    ordered[epoch] = Object.fromEntries(sortGroups(Object.keys(day)).map(k => [k, day[k]]));
  }

  const schNames = Object.fromEntries(sortGroups([...allGroups]).map(k => [k, `Черга ${k.slice(3)}`]));
  const updateFact = input.updated || formatKyiv(now);

  const fact = { data: ordered, update: updateFact, today: todayEpoch };
  const preset = {
    days: { 1: 'Понеділок', 2: 'Вівторок', 3: 'Середа', 4: 'Четвер', 5: "П'ятниця", 6: 'Субота', 7: 'Неділя' },
    days_mini: { 1: 'Пн', 2: 'Вт', 3: 'Ср', 4: 'Чт', 5: 'Пт', 6: 'Сб', 7: 'Нд' },
    sch_names: schNames,
    time_zone: timeZoneColumns(),
    time_type: {
      yes: 'Світло є', maybe: 'Можливо відключення', no: 'Світла немає',
      first: 'Світла не буде перші 30 хв.', second: 'Світла не буде другі 30 хв',
      mfirst: 'Світла можливо не буде перші 30 хв.', msecond: 'Світла можливо не буде другі 30 хв',
    },
    // Недельного графика у облэнерго нет; ключи нужны шаблону, чтобы выбрать группу
    data: Object.fromEntries(Object.keys(schNames).map(k => [k, {}])),
    updateFact,
  };

  const attention = input.attention ?? null;
  const contentHash = createHash('sha256').update(JSON.stringify({ fact: { data: ordered } })).digest('hex');

  return {
    regionId,
    regionAffiliation: regionName,
    lastUpdated: now.toISOString(),
    fact,
    preset,
    attention,
    lastUpdateStatus: { status: 'parsed', ok: true, code: 200, message: null, at: now.toISOString(), attempt: 1 },
    meta: {
      schemaVersion: '1.0.0',
      contentHash,
      attentionHash: attention ? createHash('sha256').update(attention).digest('hex') : null,
    },
  };
}

export function formatKyiv(date) {
  const f = new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const g = t => f.find(p => p.type === t)?.value;
  return `${g('day')}.${g('month')}.${g('year')} ${g('hour')}:${g('minute')}`;
}

export function epochToDate(epoch) {
  return kyivDate.format(new Date(Number(epoch) * 1000));
}
