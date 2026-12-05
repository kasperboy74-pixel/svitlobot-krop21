// Отправка картинок через Telegram Bot API (без сторонних библиотек, Node 18+)
import { readFile } from 'node:fs/promises';
import path from 'node:path';

async function call(token, method, form) {
  const res = await fetch(`${process.env.TELEGRAM_API_BASE || 'https://api.telegram.org'}/bot${token}/${method}`, { method: 'POST', body: form });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    throw new Error(`Telegram ${method}: ${res.status} ${body.description || ''}`.trim());
  }
  return body.result;
}

async function blobOf(file) {
  return new Blob([await readFile(file)], { type: 'image/png' });
}

/**
 * Одна картинка — sendPhoto, несколько — альбомами по 10 (sendMediaGroup).
 * Подпись ставится на первую картинку первого альбома.
 */
export async function sendImages({ token, chatId, threadId, files, caption }) {
  if (files.length === 1) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (threadId) form.append('message_thread_id', String(threadId));
    if (caption) { form.append('caption', caption); form.append('parse_mode', 'HTML'); }
    form.append('photo', await blobOf(files[0]), path.basename(files[0]));
    return call(token, 'sendPhoto', form);
  }

  for (let i = 0; i < files.length; i += 10) {
    const chunk = files.slice(i, i + 10);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (threadId) form.append('message_thread_id', String(threadId));
    const media = [];
    for (let j = 0; j < chunk.length; j++) {
      const name = `file${j}`;
      form.append(name, await blobOf(chunk[j]), path.basename(chunk[j]));
      const item = { type: 'photo', media: `attach://${name}` };
      if (i === 0 && j === 0 && caption) { item.caption = caption; item.parse_mode = 'HTML'; }
      media.push(item);
    }
    // Альбом из одной картинки Telegram не принимает
    if (media.length === 1) {
      const single = new FormData();
      single.append('chat_id', String(chatId));
      if (threadId) single.append('message_thread_id', String(threadId));
      single.append('photo', await blobOf(chunk[0]), path.basename(chunk[0]));
      await call(token, 'sendPhoto', single);
      continue;
    }
    form.append('media', JSON.stringify(media));
    await call(token, 'sendMediaGroup', form);
  }
}

// ---------- режим «один пост»: отправить / заменить фото / закрепить ----------

export async function sendPhoto({ token, chatId, threadId, file, caption }) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (threadId) form.append('message_thread_id', String(threadId));
  if (caption) { form.append('caption', caption); form.append('parse_mode', 'HTML'); }
  form.append('photo', await blobOf(file), path.basename(file));
  return call(token, 'sendPhoto', form); // -> Message (есть message_id)
}

/**
 * Заменяет фото и подпись в уже опубликованном посте.
 * Возвращает 'edited', 'same' (Telegram сказал, что ничего не изменилось) или 'missing' (пост удалён).
 */
export async function editPhoto({ token, chatId, messageId, file, caption }) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('message_id', String(messageId));
  form.append('photo', await blobOf(file), path.basename(file));
  const media = { type: 'photo', media: 'attach://photo' };
  if (caption) { media.caption = caption; media.parse_mode = 'HTML'; }
  form.append('media', JSON.stringify(media));
  try {
    await call(token, 'editMessageMedia', form);
    return 'edited';
  } catch (e) {
    const msg = String(e.message);
    if (/message is not modified/i.test(msg)) return 'same';
    if (/message to edit not found|MESSAGE_ID_INVALID|message can't be edited/i.test(msg)) return 'missing';
    throw e;
  }
}

export async function pinMessage({ token, chatId, messageId }) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('message_id', String(messageId));
  form.append('disable_notification', 'true');
  try {
    await call(token, 'pinChatMessage', form);
  } catch (e) {
    console.warn(`[WARN] Не удалось закрепить пост (нужно право «Закреплять сообщения»): ${e.message}`);
  }
}

/** Меняет только подпись поста. 'edited' | 'same' | 'missing' */
export async function editCaption({ token, chatId, messageId, caption }) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('message_id', String(messageId));
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  try {
    await call(token, 'editMessageCaption', form);
    return 'edited';
  } catch (e) {
    const msg = String(e.message);
    if (/message is not modified/i.test(msg)) return 'same';
    if (/message to edit not found|MESSAGE_ID_INVALID|message can't be edited/i.test(msg)) return 'missing';
    throw e;
  }
}

export async function unpinMessage({ token, chatId, messageId }) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('message_id', String(messageId));
  try {
    await call(token, 'unpinChatMessage', form);
  } catch (e) {
    console.warn(`[WARN] Не удалось открепить прошлый пост: ${e.message}`);
  }
}
