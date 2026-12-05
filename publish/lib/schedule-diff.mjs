import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const kyivDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit',
});

// Each pair describes the two halves of an hour: true = outage, false = power on.
const factStates = new Map([
  ['no', [true, true]],
  ['yes', [false, false]],
  ['first', [true, false]],
  ['second', [false, true]],
  ['mfirst', [null, false]],
  ['msecond', [false, null]],
]);

function dateAt(epoch) {
  if (epoch == null || epoch === '') return null;
  const date = new Date(Number(epoch) * 1000);
  return Number.isFinite(date.getTime()) ? kyivDate.format(date) : null;
}

function daysByDate(data) {
  return new Map(Object.entries(data?.fact?.data ?? {}).map(([epoch, day]) => [dateAt(epoch), day]));
}

function timeColumns(preset) {
  const columns = [];
  for (const [key, times] of Object.entries(preset?.time_zone ?? {})) {
    const match = String(times?.[1] ?? times?.[0]).trim().match(/^(\d{1,2})(?::([03]0)|\s*-\s*\d{1,2})?$/);
    if (!match || Number(match[1]) >= 24) continue;
    columns.push([key, Number(match[1]) * 60 + Number(match[2] ?? 0)]);
  }
  return columns;
}

function halfHours(schedule, columns) {
  const slots = {};
  for (const [key, start] of columns) {
    const halves = factStates.get(schedule?.[key]);
    if (!halves) continue;
    slots[start] = halves[0];
    if (start + 30 < 1440) slots[start + 30] = halves[1];
  }
  return slots;
}

function compareGroup(previous, current, saved) {
  const changes = {};
  const retained = {};
  for (const [minute, outage] of Object.entries(current)) {
    if (outage == null) continue;
    const mark = outage ? 'added' : 'removed';
    if (previous[minute] != null && previous[minute] !== outage) changes[minute] = mark;
    if (saved?.[minute] === mark) retained[minute] = mark;
  }
  return Object.keys(changes).length ? changes : retained;
}

export function compareSchedules(previous, current, saved = {}) {
  if (current?.lastUpdateStatus?.ok === false) return saved;
  const today = dateAt(current?.fact?.today);
  if (!today) return {};
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  const previousDays = daysByDate(previous);
  const currentDays = daysByDate(current);
  const previousColumns = timeColumns(previous?.preset);
  const currentColumns = timeColumns(current.preset);
  const result = {};

  for (const date of [today, tomorrow]) {
    for (const [group, schedule] of Object.entries(currentDays.get(date) ?? {}).sort()) {
      if (!/^GPV\d+\.\d+$/i.test(group)) continue;
      const changes = compareGroup(
        halfHours(previousDays.get(date)?.[group], previousColumns),
        halfHours(schedule, currentColumns),
        saved[date]?.[group],
      );
      if (Object.keys(changes).length) (result[date] ??= {})[group] = changes;
    }
  }
  return result;
}

export function scheduleDiffPath(dataDir, region) {
  return path.join(dataDir, 'schedule-diffs', `${region}.json`);
}

export async function readJsonIfPresent(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export function scheduleDiffHash(diff) {
  if (diff && Object.keys(diff).length) {
    return createHash('sha256').update(JSON.stringify(diff)).digest('hex');
  }
}
