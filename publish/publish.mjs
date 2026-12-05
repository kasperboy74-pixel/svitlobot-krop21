#!/usr/bin/env node
// Берёт JSON от вашего парсера, рисует графики в стиле ДТЭК и публикует в Telegram.
//
//   node publish.mjs --in parsed.json              # опубликовать то, что изменилось
//   node publish.mjs --in parsed.json --dry-run    # только нарисовать картинки в out/
//   node publish.mjs --in parsed.json --force      # перерисовать посты даже без изменений
//   cat parsed.json | node publish.mjs --in -      # вход из stdin
//
// Режимы (POST_MODE):
//   daily — свой пост на каждый день (по умолчанию). Пост дня обновляется при изменениях,
//           график на завтра выходит новым постом, посты прошлых дней остаются в канале.
//   edit  — один пост на всё, картинка в нём заменяется.
//   new   — при каждом изменении новый пост.
//
// Настройки — в .env (см. .env.example) или в переменных окружения.

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRegionJson, epochToDate, kyivToday } from './lib/convert.mjs';
import { compareSchedules, readJsonIfPresent, scheduleDiffPath } from './lib/schedule-diff.mjs';
import { startStaticServer, renderPage } from './lib/renderer.mjs';
import { sendImages, sendPhoto, editPhoto, editCaption, pinMessage, unpinMessage } from './lib/telegram.mjs';
import { buildGroupCaption, dayLabel, escapeHtml } from './lib/caption.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

// ---------- настройки ----------
async function loadDotEnv(file) {
  try {
    const text = await readFile(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      let v = m[2];
      if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch { /* .env необязателен */ }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const v = argv[i + 1] && (!argv[i + 1].startsWith('--') || argv[i + 1] === '-') ? argv[++i] : true;
    args[k] = v;
  }
  return args;
}

async function readInput(src) {
  if (!src || src === true) throw new Error('Укажите входной файл: --in parsed.json (или --in - для stdin)');
  if (src === '-') {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  return JSON.parse(await readFile(path.resolve(src), 'utf8'));
}

const list = (v, def) => {
  const s = (v ?? def ?? '').trim();
  return s ? s.split(',').map(x => x.trim()).filter(Boolean) : [];
};
const gpvFile = key => key.replace(/^GPV(\d+)\.(\d+)$/, 'gpv-$1-$2');
const toGpv = g => `GPV${String(g).replace(/^GPV/i, '')}`;
const sha = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
const save = (file, obj) => writeFile(file, JSON.stringify(obj, null, 2));

await loadDotEnv(path.join(root, '.env'));
const args = parseArgs(process.argv);

const MODES = ['daily', 'edit', 'new'];
const cfg = {
  regionId: process.env.REGION_ID || 'kirovohrad',
  regionName: process.env.REGION_NAME || 'Кіровоградська обл.',
  groups: list(process.env.GROUPS, '1.1,1.2,2.1,2.2,3.1,3.2,4.1,4.2,5.1,5.2,6.1,6.2'),
  send: list(process.env.SEND, 'overview'),            // overview, cards
  cardGroups: list(process.env.CARD_GROUPS, 'all'),    // all или 1.1,3.2
  theme: process.env.THEME === 'dark' ? 'dark' : 'light',
  scale: Number(process.env.SCALE || 2),
  token: process.env.TELEGRAM_BOT_TOKEN,
  chatId: (process.env.TELEGRAM_CHAT_ID || '').trim(),
  threadId: process.env.TELEGRAM_THREAD_ID || null,
  captionTitle: process.env.CAPTION_TITLE || null,
  captionGroup: (process.env.CAPTION_GROUP || '').trim() || null,
  chromePath: process.env.CHROME_PATH || null,
  postMode: MODES.includes((process.env.POST_MODE || '').trim()) ? process.env.POST_MODE.trim() : 'daily',
  pin: /^(1|true|yes)$/i.test(process.env.PIN || ''),
};
const dryRun = !!args['dry-run'];
const force = !!args.force;

const dataDir = path.join(root, 'data');
const stateDir = path.join(root, 'state');
const outDir = path.join(root, 'out');
const renderDir = path.join(outDir, 'render');
const jsonPath = path.join(dataDir, `${cfg.regionId}.json`);
const diffPath = scheduleDiffPath(dataDir, cfg.regionId);
const postsPath = path.join(stateDir, 'posts.json');          // daily
const sentPath = path.join(stateDir, 'last-sent.json');       // edit / new
const messagePath = path.join(stateDir, 'message.json');      // edit
await mkdir(path.join(dataDir, 'schedule-diffs'), { recursive: true });
await mkdir(stateDir, { recursive: true });

// ---------- данные ----------
const input = await readInput(args.in);
const previous = await readJsonIfPresent(jsonPath);
const current = buildRegionJson({
  input, previous, regionId: cfg.regionId, regionName: cfg.regionName, groups: cfg.groups,
});
// Отметки «+ / −» относительно последней опубликованной версии
const savedDiff = (await readJsonIfPresent(diffPath)) || {};
const diff = previous ? compareSchedules(previous, current, savedDiff) : {};

const today = kyivToday();
const allKeys = Object.keys(current.preset.sch_names);
const cardKeys = cfg.cardGroups.includes('all')
  ? allKeys
  : cfg.cardGroups.map(toGpv).filter(k => allKeys.includes(k));
const captionGroup = cfg.captionGroup
  || (cfg.send.includes('cards') && cardKeys.length === 1 && !cfg.cardGroups.includes('all') ? cardKeys[0] : null);
// Какие очереди видны на картинке — только их изменения считаются изменением поста
const visibleKeys = cfg.send.includes('overview') ? allKeys : cardKeys;

const dayList = Object.keys(current.fact.data).sort().map(epoch => ({ epoch, date: epochToDate(epoch) }));

// JSON только с выбранными днями (из него рисуются картинки и подпись)
function viewOf(data, epochs) {
  const v = structuredClone(data);
  v.fact.data = Object.fromEntries(epochs.map(e => [e, data.fact.data[e]]));
  return v;
}

function dayHash(epoch) {
  const day = current.fact.data[epoch] || {};
  return sha({ day: Object.fromEntries(visibleKeys.map(k => [k, day[k]])), attention: current.attention });
}

function captionFor(data, epochs, now = new Date()) {
  const view = viewOf(data, epochs);
  if (captionGroup) {
    return buildGroupCaption({
      data: view, gpvKey: captionGroup, today, now,
      title: cfg.captionTitle || 'Розклад:', attention: data.attention,
    });
  }
  const parts = epochs.map(e => {
    const date = epochToDate(e);
    const [y, m, d] = date.split('-');
    return `${dayLabel(date, today)} ${d}.${m}.${y}`.trim();
  });
  return [
    escapeHtml(cfg.captionTitle || `⚡️ Графік відключень (${cfg.regionName})`),
    `Графік ${parts.join(' і ')}. Оновлено: ${escapeHtml(data.fact.update)}`,
    data.attention ? `\n${escapeHtml(data.attention)}` : null,
  ].filter(Boolean).join('\n').slice(0, 1024);
}

// ---------- рендер (браузер запускается только если нужна картинка) ----------
let browser = null;
let server = null;
let baseURL = null;

async function ensureBrowser() {
  if (browser) return;
  const { chromium } = await import('playwright');
  browser = await chromium.launch({ headless: true, ...(cfg.chromePath ? { executablePath: cfg.chromePath } : {}) });
  ({ server, baseURL } = await startStaticServer(root));
  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(renderDir, 'schedule-diffs'), { recursive: true });
}

async function closeBrowser() {
  if (browser) await browser.close();
  if (server) server.close();
}

async function combineImages(files, out) {
  const srcs = await Promise.all(files.map(async f => `data:image/png;base64,${(await readFile(f)).toString('base64')}`));
  const bg = cfg.theme === 'dark' ? '#0b0d12' : '#f6f8fb';
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  await page.setContent(`<html><body style="margin:0;background:${bg}">
    <div id="c" style="display:inline-flex;flex-direction:column;background:${bg}">
      ${srcs.map(s => `<img src="${s}" style="display:block">`).join('')}
    </div></body></html>`);
  await page.waitForFunction(() => [...document.images].every(i => i.complete && i.naturalWidth));
  // Telegram: ширина + высота фото не больше 10000 px
  await page.evaluate(() => {
    const imgs = [...document.images];
    const w = Math.max(...imgs.map(i => i.naturalWidth));
    const h = imgs.reduce((a, i) => a + i.naturalHeight, 0);
    const k = Math.min(1, 9800 / (w + h));
    imgs.forEach(i => { i.style.width = `${Math.floor(i.naturalWidth * k)}px`; });
  });
  await page.locator('#c').screenshot({ path: out, type: 'png' });
  await page.close();
}

/**
 * Рисует картинки для выбранных дней. Возвращает список PNG.
 * combine=true — склеить в одну картинку (для поста из одного фото).
 */
async function renderDays(epochs, tag, combine) {
  await ensureBrowser();
  const view = viewOf(current, epochs);
  // Пост одного дня: шаблон рисует строку «сегодня» по fact.today — ставим туда этот день,
  // иначе в посте на завтра появится пустая строка «Дані графіка відсутні»
  const single = epochs.length === 1;
  if (single) view.fact.today = Number(epochs[0]);
  const dates = epochs.map(epochToDate);
  const viewDiff = Object.fromEntries(Object.entries(diff).filter(([d]) => dates.includes(d)));
  const json = path.join(renderDir, `${cfg.regionId}-${tag}.json`);
  await save(json, view);
  await save(scheduleDiffPath(renderDir, `${cfg.regionId}-${tag}`), viewDiff);

  const render = async (html, out, extra = {}) => {
    await renderPage({
      browser, baseURL, projectRoot: root, jsonPath: json,
      htmlPath: path.join(root, 'templates', 'html', html),
      outPath: out, theme: cfg.theme, deviceScaleFactor: cfg.scale,
      gpvKey: extra.gpv || null, dayArg: extra.day || null,
    });
    console.log(`[OK] ${path.relative(root, out)}`);
    return out;
  };

  const images = [];
  if (cfg.send.includes('overview')) {
    for (const e of epochs) {
      const date = epochToDate(e);
      images.push(await render('groups-template.html', path.join(outDir, `all-${date}.png`),
        { day: single || date === today ? null : 'tomorrow' }));
    }
  }
  if (cfg.send.includes('cards')) {
    for (const key of cardKeys) {
      images.push(await render('emergency-template.html', path.join(outDir, `${gpvFile(key)}-${tag}.png`), { gpv: key }));
    }
  }
  if (images.length === 0) throw new Error('Нечего рисовать: проверьте SEND');
  if (combine && images.length > 1) {
    const combined = path.join(outDir, `post-${tag}.png`);
    await combineImages(images, combined);
    console.log(`[OK] ${path.relative(root, combined)} (склеено)`);
    return [combined];
  }
  return images;
}

function requireTelegram() {
  if (!cfg.token || !cfg.chatId) {
    console.error('[ERROR] Нет TELEGRAM_BOT_TOKEN или TELEGRAM_CHAT_ID');
    process.exit(1);
  }
}

const tg = { token: cfg.token, chatId: cfg.chatId, threadId: cfg.threadId };

async function persistData() {
  await save(jsonPath, current);
  await save(diffPath, diff);
}

function fail(e) {
  console.error(`[ERROR] Telegram: ${e.message}`);
  console.error('        Проверьте токен, TELEGRAM_CHAT_ID и что бот — админ канала. Следующий запуск попробует снова.');
  process.exitCode = 1;
}

// =====================================================================
// Режим daily: свой пост на каждый день
// =====================================================================
async function runDaily() {
  let state = (await readJsonIfPresent(postsPath)) || { chatId: cfg.chatId, days: {}, pinned: null };
  if (String(state.chatId) !== String(cfg.chatId)) {
    console.log('[INFO] Сменился канал — начинаю новые посты');
    state = { chatId: cfg.chatId, days: {}, pinned: null };
  }
  // Переход со старого режима «один пост»: тот пост становится постом сегодняшнего дня
  if (!Object.keys(state.days).length) {
    const legacy = await readJsonIfPresent(messagePath);
    if (legacy?.messageId && String(legacy.chatId) === String(cfg.chatId)) {
      state.days[today] = { messageId: legacy.messageId, hash: null, caption: null };
      state.pinned = legacy.messageId;
    }
  }

  // Что делать с каждым днём
  const plan = [];
  for (const { epoch, date } of dayList) {
    const s = state.days[date];
    const hash = dayHash(epoch);
    const caption = captionFor(current, [epoch]);
    if (!s?.messageId) plan.push({ action: 'new', epoch, date, hash, caption });
    else if (s.hash !== hash || force) plan.push({ action: 'media', epoch, date, hash, caption });
    else if (s.caption !== caption) plan.push({ action: 'caption', epoch, date, hash, caption });
  }
  // Прошлые дни: один раз дописать подпись (зачеркнуть всё) и больше не трогать
  for (const [date, s] of Object.entries(state.days)) {
    if (date >= today || s.final || !s.messageId) continue;
    const epoch = Object.keys(previous?.fact?.data || {}).find(e => epochToDate(e) === date);
    if (!epoch) { s.final = true; continue; }
    const caption = captionFor(previous, [epoch]);
    if (caption !== s.caption) plan.push({ action: 'final', epoch, date, caption });
    else s.final = true;
  }

  if (!plan.length) {
    await save(postsPath, state);
    console.log('[OK] Ничего не изменилось — в канал ничего не отправляю');
    return;
  }
  for (const p of plan) console.log(`[PLAN] ${p.date}: ${{ new: 'новый пост', media: 'заменить картинку', caption: 'обновить подпись', final: 'финальная подпись (день прошёл)' }[p.action]}`);

  if (dryRun) {
    for (const p of plan.filter(p => p.action === 'new' || p.action === 'media')) {
      await renderDays([p.epoch], p.date, true);
      console.log(`[DRY-RUN] Подпись ${p.date}:\n${p.caption}\n`);
    }
    console.log('[DRY-RUN] Ничего не отправлено, состояние не сохранено');
    return;
  }
  requireTelegram();

  let allOk = true;
  for (const p of plan) {
    try {
      const s = state.days[p.date] || {};
      if (p.action === 'final' || p.action === 'caption') {
        const r = await editCaption({ ...tg, messageId: s.messageId, caption: p.caption });
        if (r === 'missing') {
          console.warn(`[WARN] Пост ${p.date} #${s.messageId} не найден (удалён?)`);
          if (p.action === 'caption') { delete state.days[p.date]; allOk = false; } // опубликуется заново в следующий запуск
          else s.final = true;
        } else {
          s.caption = p.caption;
          if (p.action === 'final') s.final = true;
          console.log(`[OK] ${p.date}: подпись поста #${s.messageId} обновлена`);
        }
      } else {
        const [file] = await renderDays([p.epoch], p.date, true);
        let messageId = s.messageId;
        let isNew = p.action === 'new';
        if (!isNew) {
          const r = await editPhoto({ ...tg, messageId, file, caption: p.caption });
          if (r === 'missing') {
            console.warn(`[WARN] Пост ${p.date} #${messageId} не найден (удалён?) — публикую заново`);
            isNew = true;
          } else {
            console.log(`[OK] ${p.date}: картинка в посте #${messageId} заменена`);
          }
        }
        if (isNew) {
          const msg = await sendPhoto({ ...tg, file, caption: p.caption });
          messageId = msg.message_id;
          console.log(`[OK] ${p.date}: опубликован новый пост #${messageId}`);
          if (cfg.pin) {
            await pinMessage({ ...tg, messageId });
            if (state.pinned && state.pinned !== messageId) await unpinMessage({ ...tg, messageId: state.pinned });
            state.pinned = messageId;
          }
        }
        state.days[p.date] = { messageId, hash: p.hash, caption: p.caption };
      }
    } catch (e) {
      fail(e);
      allOk = false;
      break;
    } finally {
      await save(postsPath, state); // сохраняем после каждого шага, чтобы не было дублей
    }
  }

  // Храним в состоянии последние 14 дней (сами посты в канале не удаляются)
  const cutoff = new Date(Date.now() - 14 * 86400e3).toISOString().slice(0, 10);
  for (const d of Object.keys(state.days)) if (d < cutoff) delete state.days[d];
  await save(postsPath, state);
  if (allOk) await persistData();
}

// =====================================================================
// Режимы edit (один пост) и new (каждый раз новый пост)
// =====================================================================
async function runSingle() {
  const epochs = dayList.map(d => d.epoch);
  const contentHash = sha({ days: epochs.map(dayHash) });
  const caption = captionFor(current, epochs);
  const lastSent = await readJsonIfPresent(sentPath);
  const changed = lastSent?.contentHash !== contentHash;

  if (!changed && !force && !dryRun) {
    const saved = await readJsonIfPresent(messagePath);
    if (cfg.postMode === 'edit' && saved?.messageId && lastSent?.caption !== caption) {
      requireTelegram();
      try {
        const r = await editCaption({ ...tg, messageId: saved.messageId, caption });
        if (r !== 'missing') {
          await save(sentPath, { ...lastSent, caption, at: new Date().toISOString() });
          console.log(`[OK] Подпись поста #${saved.messageId} обновлена`);
          return;
        }
      } catch (e) { return fail(e); }
    }
    console.log('[OK] Ничего не изменилось — в канал ничего не отправляю');
    return;
  }

  const images = await renderDays(epochs, 'all', cfg.postMode === 'edit');
  if (dryRun) {
    console.log(`[DRY-RUN] Картинки в out/, подпись:\n${caption}`);
    return;
  }
  requireTelegram();
  try {
    if (cfg.postMode === 'edit') {
      const saved = await readJsonIfPresent(messagePath);
      let done = false;
      if (saved?.messageId && String(saved.chatId) === String(cfg.chatId)) {
        const r = await editPhoto({ ...tg, messageId: saved.messageId, file: images[0], caption });
        if (r !== 'missing') { done = true; console.log(`[OK] Картинка в посте #${saved.messageId} заменена`); }
        else console.warn(`[WARN] Пост #${saved.messageId} не найден — публикую новый`);
      }
      if (!done) {
        const msg = await sendPhoto({ ...tg, file: images[0], caption });
        await save(messagePath, { chatId: cfg.chatId, messageId: msg.message_id });
        if (cfg.pin) await pinMessage({ ...tg, messageId: msg.message_id });
        console.log(`[OK] Опубликован новый пост #${msg.message_id}`);
      }
    } else {
      await sendImages({ ...tg, files: images, caption });
      console.log(`[OK] Опубликован новый пост (картинок: ${images.length})`);
    }
  } catch (e) { return fail(e); }
  await save(sentPath, { contentHash, caption, at: new Date().toISOString() });
  await persistData();
}

// ---------- запуск ----------
try {
  if (cfg.postMode === 'daily') await runDaily();
  else await runSingle();
} finally {
  await closeBrowser();
}
