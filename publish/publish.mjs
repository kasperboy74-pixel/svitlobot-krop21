#!/usr/bin/env node
// Берёт JSON от вашего парсера, рисует графики в стиле ДТЭК и отправляет в Telegram.
//
// Примеры:
//   node publish.mjs --in parsed.json              # собрать, нарисовать, отправить (если график изменился)
//   node publish.mjs --in parsed.json --dry-run    # только нарисовать картинки в out/, ничего не отправлять
//   node publish.mjs --in parsed.json --force      # отправить даже если график не изменился
//   cat parsed.json | node publish.mjs --in -      # вход из stdin
//
// Настройки — в файле .env (см. .env.example) или в переменных окружения.

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRegionJson, epochToDate, kyivToday } from './lib/convert.mjs';
import { compareSchedules, readJsonIfPresent, scheduleDiffPath } from './lib/schedule-diff.mjs';
import { startStaticServer, renderPage } from './lib/renderer.mjs';
import { sendImages, sendPhoto, editPhoto, editCaption, pinMessage } from './lib/telegram.mjs';
import { buildGroupCaption, escapeHtml } from './lib/caption.mjs';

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

function list(v, def) {
  const s = (v ?? def ?? '').trim();
  return s ? s.split(',').map(x => x.trim()).filter(Boolean) : [];
}

function gpvFile(key) {
  return key.replace(/^GPV(\d+)\.(\d+)$/, 'gpv-$1-$2');
}

// ---------- main ----------
await loadDotEnv(path.join(root, '.env'));
const args = parseArgs(process.argv);

const cfg = {
  regionId: process.env.REGION_ID || 'kirovohrad',
  regionName: process.env.REGION_NAME || 'Кіровоградська обл.',
  groups: list(process.env.GROUPS, '1.1,1.2,2.1,2.2,3.1,3.2,4.1,4.2,5.1,5.2,6.1,6.2'),
  send: list(process.env.SEND, 'overview'),            // overview, cards
  cardGroups: list(process.env.CARD_GROUPS, 'all'),    // all или 1.1,3.2
  theme: process.env.THEME === 'dark' ? 'dark' : 'light',
  scale: Number(process.env.SCALE || 2),
  token: process.env.TELEGRAM_BOT_TOKEN,
  chatId: process.env.TELEGRAM_CHAT_ID,
  threadId: process.env.TELEGRAM_THREAD_ID || null,
  captionTitle: process.env.CAPTION_TITLE || null,
  chromePath: process.env.CHROME_PATH || null,
  // edit — один пост, картинка в нём заменяется; new — каждый раз новый пост
  postMode: (process.env.POST_MODE || 'edit').trim() === 'new' ? 'new' : 'edit',
  pin: /^(1|true|yes)$/i.test(process.env.PIN || ''),
  captionGroup: (process.env.CAPTION_GROUP || '').trim() || null,
};
const dryRun = !!args['dry-run'];
const force = !!args.force;

const dataDir = path.join(root, 'data');
const outDir = path.join(root, 'out');
const jsonPath = path.join(dataDir, `${cfg.regionId}.json`);
const sentPath = path.join(root, 'state', 'last-sent.json');
const messagePath = path.join(root, 'state', 'message.json');
await mkdir(path.join(dataDir, 'schedule-diffs'), { recursive: true });
await mkdir(path.dirname(sentPath), { recursive: true });

const input = await readInput(args.in);
const previous = await readJsonIfPresent(jsonPath);
const current = buildRegionJson({
  input, previous, regionId: cfg.regionId, regionName: cfg.regionName, groups: cfg.groups,
});

const lastSent = await readJsonIfPresent(sentPath);
const changed = lastSent?.contentHash !== current.meta.contentHash
  || lastSent?.attentionHash !== current.meta.attentionHash;
// Отметки «+ добавлено / − отменено» относительно последней опубликованной версии.
// Пока отправка не прошла, всё пишется во временную папку out/render,
// а в data/ попадает только после успешной публикации.
const diffPath = scheduleDiffPath(dataDir, cfg.regionId);
const savedDiff = (await readJsonIfPresent(diffPath)) || {};
const diff = previous ? compareSchedules(previous, current, savedDiff) : {};

// ---------- подпись ----------
const today = kyivToday();
const days = Object.keys(current.fact.data).map(e => ({ epoch: e, date: epochToDate(e) }));
// Подпись как у СвітлоБота — когда публикуется карточка одной очереди
const captionGroup = cfg.captionGroup
  || (cfg.send.includes('cards') && cfg.cardGroups.length === 1 && cfg.cardGroups[0] !== 'all' ? cfg.cardGroups[0] : null);
let caption;
if (captionGroup) {
  caption = buildGroupCaption({
    data: current, gpvKey: `GPV${captionGroup.replace(/^GPV/i, '')}`, today,
    title: cfg.captionTitle || 'Розклад:', attention: current.attention,
  });
} else {
  const dayNames = days.map(d => d.date === today ? 'сьогодні' : 'завтра').join(' і ');
  caption = [
    escapeHtml(cfg.captionTitle || `⚡️ Графік відключень (${cfg.regionName})`),
    `На ${dayNames}. Оновлено: ${escapeHtml(current.fact.update)}`,
    current.attention ? `\n${escapeHtml(current.attention)}` : null,
  ].filter(Boolean).join('\n').slice(0, 1024);
}

// График тот же, но изменилась подпись (закончилось отключение — его надо зачеркнуть):
// меняем только подпись, картинку не трогаем
if (!changed && !force && !dryRun) {
  const saved = await readJsonIfPresent(messagePath);
  if (cfg.postMode === 'edit' && saved?.messageId && lastSent?.caption !== caption) {
    try {
      const r = await editCaption({ token: cfg.token, chatId: cfg.chatId, messageId: saved.messageId, caption });
      if (r !== 'missing') {
        await writeFile(sentPath, JSON.stringify({ ...lastSent, caption, at: new Date().toISOString() }, null, 2));
        console.log(`[OK] Telegram: подпись поста #${saved.messageId} обновлена`);
        process.exit(0);
      }
    } catch (e) {
      console.error(`[ERROR] Не удалось обновить подпись: ${e.message}`);
      process.exit(1);
    }
  }
  console.log('[OK] График не изменился — ничего не отправляю (используйте --force, чтобы отправить всё равно)');
  process.exit(0);
}

// ---------- рендер ----------
const { chromium } = await import('playwright');
const browser = await chromium.launch({ headless: true, ...(cfg.chromePath ? { executablePath: cfg.chromePath } : {}) });
const { server, baseURL } = await startStaticServer(root);
await rm(outDir, { recursive: true, force: true });
const renderDir = path.join(outDir, 'render');
const renderJson = path.join(renderDir, `${cfg.regionId}.json`);
await mkdir(path.join(renderDir, 'schedule-diffs'), { recursive: true });
await writeFile(renderJson, JSON.stringify(current, null, 2));
await writeFile(scheduleDiffPath(renderDir, cfg.regionId), JSON.stringify(diff, null, 2));

const images = [];

async function combineImages(browser, files, out) {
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

async function render(html, out, extra = {}) {
  await renderPage({
    browser, baseURL, projectRoot: root, jsonPath: renderJson,
    htmlPath: path.join(root, 'templates', 'html', html),
    outPath: out, theme: cfg.theme, deviceScaleFactor: cfg.scale,
    gpvKey: extra.gpv || null, dayArg: extra.day || null,
  });
  console.log(`[OK] ${path.relative(root, out)}`);
  return out;
}

try {
  if (cfg.send.includes('overview')) {
    for (const d of days) {
      const day = d.date === today ? null : 'tomorrow';
      images.push(await render('groups-template.html', path.join(outDir, `all-${d.date}.png`), { day }));
    }
  }
  if (cfg.send.includes('cards')) {
    const allKeys = Object.keys(current.preset.sch_names);
    const keys = cfg.cardGroups.includes('all')
      ? allKeys
      : cfg.cardGroups.map(g => `GPV${g.replace(/^GPV/i, '')}`).filter(k => allKeys.includes(k));
    for (const key of keys) {
      images.push(await render('emergency-template.html', path.join(outDir, `${gpvFile(key)}.png`), { gpv: key }));
    }
  }
  // В режиме «один пост» все картинки склеиваются в одну (сегодня + завтра и т.д.)
  if (cfg.postMode === 'edit' && images.length > 1) {
    const combined = path.join(outDir, 'post.png');
    await combineImages(browser, images, combined);
    images.splice(0, images.length, combined);
    console.log(`[OK] ${path.relative(root, combined)} (склеено)`);
  }
} finally {
  await browser.close();
  server.close();
}

// ---------- отправка ----------
if (dryRun) {
  console.log(`[DRY-RUN] Картинки в ${path.relative(root, outDir)}/ (состояние не сохранено), подпись:\n${caption}`);
  process.exit(0);
}
if (!cfg.token || !cfg.chatId) {
  console.error('[ERROR] Нет TELEGRAM_BOT_TOKEN или TELEGRAM_CHAT_ID в .env');
  process.exit(1);
}
if (images.length === 0) {
  console.error('[ERROR] Нечего отправлять: проверьте SEND в .env');
  process.exit(1);
}

let report;
try {
  if (cfg.postMode === 'edit') {
    report = await publishSinglePost(images[0]);
  } else {
    await sendImages({ token: cfg.token, chatId: cfg.chatId, threadId: cfg.threadId, files: images, caption });
    report = `новый пост, картинок: ${images.length}`;
  }
} catch (e) {
  console.error(`[ERROR] Не удалось отправить в Telegram: ${e.message}`);
  console.error('        Проверьте токен, TELEGRAM_CHAT_ID и что бот — админ канала. Состояние не сохранено, следующий запуск попробует снова.');
  process.exit(1);
}

async function publishSinglePost(file) {
  const saved = await readJsonIfPresent(messagePath);
  if (saved?.messageId && String(saved.chatId) === String(cfg.chatId)) {
    const r = await editPhoto({ token: cfg.token, chatId: cfg.chatId, messageId: saved.messageId, file, caption });
    if (r !== 'missing') return `картинка в посте #${saved.messageId} заменена`;
    console.warn(`[WARN] Пост #${saved.messageId} не найден (удалён?) — публикую новый`);
  }
  const msg = await sendPhoto({ token: cfg.token, chatId: cfg.chatId, threadId: cfg.threadId, file, caption });
  await writeFile(messagePath, JSON.stringify({ chatId: cfg.chatId, messageId: msg.message_id }, null, 2));
  if (cfg.pin) await pinMessage({ token: cfg.token, chatId: cfg.chatId, messageId: msg.message_id });
  return `опубликован новый пост #${msg.message_id}`;
}
await writeFile(jsonPath, JSON.stringify(current, null, 2));
await writeFile(diffPath, JSON.stringify(diff, null, 2));
await writeFile(sentPath, JSON.stringify({
  contentHash: current.meta.contentHash,
  attentionHash: current.meta.attentionHash,
  caption,
  at: new Date().toISOString(),
}, null, 2));
console.log(`[OK] Telegram: ${report}`);
