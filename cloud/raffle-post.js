'use strict';

function rafflePostInput(core, body, username) {
  const { SantaError } = core;
  const channel = String(body.channel || '').trim().replace(/^https:\/\/t\.me\//i, '@').replace(/\/$/, '');
  if (!/^@[a-z\d_]{5,32}$/i.test(channel) && !/^-100\d{5,16}$/.test(channel)) {
    throw new SantaError(400, 'Укажите @имя, ссылку t.me или ID Telegram-канала');
  }
  const image = body.image ? core.parsePhoto(body.image) : null;
  const results = body.kind === 'results';
  if (results && !image) throw new SantaError(400, 'Добавьте картинку к итогам розыгрыша');
  const text = String(body.text || '');
  const limit = image ? 1024 : 4096;
  if (!text.trim() || text.length > limit) throw new SantaError(400, `Текст объявления должен содержать от 1 до ${limit} символов`);

  if (!Array.isArray(body.buttons) || body.buttons.length > (results ? 9 : 10)) throw new SantaError(400, 'В публикации может быть до 10 кнопок');
  const buttons = body.buttons.map((button) => {
    const label = String(button?.label || '').trim();
    if (!label || label.length > 64) throw new SantaError(400, 'Введите подпись каждой кнопки (до 64 символов)');
    if (button.kind === 'start') return { text: label, url: `https://t.me/${username}?start=raffle` };
    if (button.kind !== 'link') throw new SantaError(400, 'Выберите действие кнопки');
    let url;
    try { url = new URL(String(button.url || '').trim()); } catch { /* неверный адрес */ }
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
      throw new SantaError(400, 'Введите полную ссылку для каждой кнопки');
    }
    return { text: label, url: url.href };
  });
  if (results) buttons.push({ text: 'Проверить результаты', url: `https://t.me/${username}?start=raffle_results` });
  return { channel, text, image, buttons, ...(results ? { kind: 'results' } : {}) };
}

function raffleResultsCaption(post, winners) {
  const [intro, outro] = post.text.replace(/\r\n/g, '\n').trim().split(/^\{winners\}$/m);
  const title = intro.split('\n', 1)[0].trimEnd();
  const captionEntities = title ? [{ type: 'bold', offset: 0, length: title.length }] : [];
  let text = intro.trimEnd() + (outro === undefined ? '\n' : '');
  winners.forEach(({ name, number, username }, i) => {
    text += `\n${i + 1}. ${name} №${number}`;
    if (username) {
      text += ' — ';
      captionEntities.push({ type: 'text_link', offset: text.length, length: username.length + 1, url: 'https://t.me/' + username });
      text += '@' + username;
    }
  });
  if (outro?.trim()) text += '\n\n' + outro.trim();
  return { text, captionEntities };
}

function validateRaffleResultsCaption(core, post, count) {
  const markers = post.text.match(/^(?:\{winners\})\r?$/gm) || [];
  if (markers.length > 1 || (markers.length && post.text.trimStart().startsWith('{winners}'))) {
    throw new core.SantaError(400, 'Укажите {winners} отдельной строкой после заголовка один раз');
  }
  const longest = raffleResultsCaption(post, Array(count).fill({
    name: 'А'.repeat(20), number: Number.MAX_SAFE_INTEGER, username: 'a'.repeat(32),
  }));
  if (longest.text.length > 1024) throw new core.SantaError(400, 'Сократите текст, чтобы в подписи к картинке поместился список победителей');
}

async function publishRafflePost(fetcher, token, post) {
  const call = async (method, body) => {
    const multipart = body instanceof FormData;
    const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: multipart ? undefined : { 'Content-Type': 'application/json' },
      body: multipart ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    return response.json();
  };
  let sending = false;
  try {
    const chat = await call('getChat', { chat_id: post.channel });
    if (!chat.ok) return { status: 'failed', error: chat.description || 'Telegram не нашёл канал' };
    if (chat.result.type !== 'channel') return { status: 'failed', error: 'Указанный чат должен быть Telegram-каналом' };
    const markup = { inline_keyboard: post.buttons.map((button) => [button]) };
    const chatId = String(chat.result.id);
    let method = 'sendMessage';
    let payload = { chat_id: chatId, text: post.text, reply_markup: markup, link_preview_options: { is_disabled: true } };
    if (post.image) {
      method = 'sendPhoto';
      payload = new FormData();
      payload.set('chat_id', chatId);
      payload.set('caption', post.text);
      if (post.captionEntities?.length) payload.set('caption_entities', JSON.stringify(post.captionEntities));
      payload.set('reply_markup', JSON.stringify(markup));
      const { type, data } = post.image;
      payload.set('photo', new Blob([Buffer.from(data, 'base64')], { type }), 'raffle.' + type.split('/')[1]);
    }
    sending = true;
    const sent = await call(method, payload);
    if (!sent.ok) return { status: 'failed', error: sent.description || 'Telegram отклонил публикацию' };
    const messageId = sent.result.message_id;
    if (!Number.isSafeInteger(messageId)) throw new Error('Telegram did not return a message ID');
    const channelPath = chat.result.username || 'c/' + chatId.slice(4);
    return { status: 'published', url: `https://t.me/${channelPath}/${messageId}` };
  } catch {
    return sending
      ? { status: 'unknown', error: 'Telegram не подтвердил доставку. Проверьте канал перед повторной публикацией.' }
      : { status: 'failed', error: 'Не удалось проверить канал в Telegram.' };
  }
}

module.exports = { rafflePostInput, publishRafflePost, raffleResultsCaption, validateRaffleResultsCaption };
