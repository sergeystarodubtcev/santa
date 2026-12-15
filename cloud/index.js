'use strict';
/*
 * Бэкенд тайного Санты для Yandex Cloud Functions (бесплатный тариф).
 *
 * Запросы приходят через API Gateway (/api/...), база — JSON-файл в приватном бакете
 * Object Storage. Доступ к бакету — по IAM-токену сервисного аккаунта функции.
 * Логика та же, что и у обычного сервера: public/js/core.js (копируется сюда при деплое).
 *
 * Переменные окружения функции:
 *   BUCKET          имя бакета
 *   ADMIN_PASSWORD  пароль админки (если пустой — генерируется и хранится в бакете)
 */
const crypto = require('node:crypto');
let core;
try { core = require('./core.js'); } catch (e) { core = require('../public/js/core.js'); } // при деплое core.js кладётся рядом

const { createBot, imgSig, isReportUpdate, isDossierChatUpdate, isFollowupSend, isFollowupReply, isCodexRequestUpdate, dailyReportSlot } = require('./bot.js');
const { rafflePostInput, publishRafflePost, raffleResultsCaption, validateRaffleResultsCaption } = require('./raffle-post.js');

const BUCKET = process.env.BUCKET;
const TG_TOKEN = process.env.TG_BOT_TOKEN || '';
const TG_USERNAME = process.env.TG_BOT_USERNAME || '';
const SITE_URL = (process.env.SITE_URL || '').replace(/\/$/, '');
// Секрет вебхука Telegram (заголовок X-Telegram-Bot-Api-Secret-Token); deploy.sh считает его так же.
const TG_HOOK_SECRET = TG_TOKEN ? crypto.createHash('sha256').update(TG_TOKEN).digest('hex').slice(0, 32) : '';
// Режим «ретранслятора»: из облака нет связи с Telegram, поэтому бота крутит GitHub Actions (relay/bot-runner.js).
// Он забирает апдейты у Telegram, передаёт их сюда (/api/tg/relay) и отправляет ответы; исходящие уведомления
// копятся в очереди db.tgOutbox и забираются через /api/tg/outbox. Секрет общий: sha256(токен бота).
const TG_RELAY_SECRET = process.env.TG_RELAY_SECRET || '';
const CODEX_BRIDGE_SECRET = process.env.CODEX_BRIDGE_SECRET || '';
const codexRequests = require('./codex-requests.js');
// Страницы, за которыми следит бот: когда начнут отвечать 200 — один раз пишем админам.
const WATCH = [
  {
    key: 'tastycoffee-advent-2027', title: 'Адвент-календарь Tasty Coffee 2027',
    url: 'https://shop.tastycoffee.ru/coffee/advent-music-calendar-2027', slug: 'advent-music-calendar-2027',
    mustContain: [/адвент/i, /advent/i],
  },
  {
    // ждём не появления страницы (она уже есть с кнопкой «Узнать о старте продаж»), а старта продаж
    key: 'tastycoffee-advent-secret-2027-sale', title: 'Секретный адвент-календарь Tasty Coffee 2027',
    url: 'https://shop.tastycoffee.ru/coffee/advent-secret-calendar-2027', slug: 'advent-secret-calendar-2027',
    mustContain: [/адвент/i, /advent/i], onSale: true,
  },
];

// Состояние товара на странице магазина (Nuxt): данные лежат в <script id="__NUXT_DATA__"> массивом,
// где поля объекта — номера ячеек. Пока продаж нет, у товара is_archive = true и на странице
// кнопка «Узнать о старте продаж»; в продаже — is_archive = false и есть цена.
function shopProduct(html, slug) {
  const m = /<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!m) return null;
  let arr;
  try { arr = JSON.parse(m[1]); } catch (e) { return null; }
  if (!Array.isArray(arr)) return null;
  const val = (i) => (Number.isInteger(i) && i >= 0 && i < arr.length ? arr[i] : undefined);
  for (const x of arr) {
    if (!x || typeof x !== 'object' || Array.isArray(x) || !('is_archive' in x) || !('slug' in x)) continue;
    if (!String(val(x.slug) || '').includes(slug)) continue;
    return { name: val(x.name), price: Number(val(x.price)) || 0, archived: val(x.is_archive) === true };
  }
  return null;
}
const WATCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const S3 = 'https://storage.yandexcloud.net';
const DB_KEY = 'data/db.json';
const TOKEN_TTL = 1000 * 60 * 60 * 24 * 60;

// ---------- Object Storage ----------
async function s3(method, key, token, body, type, options = {}) {
  const r = await fetch(`${S3}/${BUCKET}/${key}`, {
    method,
    headers: Object.assign({ 'X-YaCloud-SubjectToken': token }, body != null ? { 'Content-Type': type || 'application/json' } : {}, options.headers),
    body,
  });
  if (method === 'GET' && r.status === 404) return null;
  if (options.headers && [409, 412].includes(r.status)) return false;
  if (!r.ok) throw new Error(`Object Storage ${method} ${key}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  if (options.readVersion) return { post: await r.json(), etag: r.headers.get('etag') };
  return method === 'GET' ? r.text() : true;
}

const RAFFLE_POST_KEY = 'data/raffle-channel-post.json';
const readRafflePost = (token) => s3('GET', RAFFLE_POST_KEY, token, null, null, { readVersion: true });
const writeRafflePost = (token, current, next) => s3('PUT', RAFFLE_POST_KEY, token, JSON.stringify(next), null, {
  headers: current ? { 'If-Match': current.etag } : { 'If-None-Match': '*' },
});
const rafflePostExpired = (post) => post.status === 'sending' && Date.now() - post.startedAt > 180000;
function rafflePostStatus(post) {
  if (!post) return null;
  const { id, channel, status, url, error, plannedAt, drawCount } = post;
  const schedule = plannedAt ? { plannedAt, drawCount } : {};
  if (rafflePostExpired(post)) return { id, channel, status: 'unknown', error: 'Доставка не подтверждена. Проверьте канал перед повторной публикацией.', ...schedule };
  return { id, channel, status, url, error, ...schedule };
}

function raffleScheduleTime(value, earliest, now) {
  const plannedAt = value ?? earliest;
  if (!Number.isSafeInteger(plannedAt) || plannedAt % 60000 !== 0 || !Number.isFinite(new Date(plannedAt).getTime())) {
    throw new core.SantaError(400, 'Укажите дату и время по Москве с точностью до минуты');
  }
  if (plannedAt <= now) throw new core.SantaError(400, 'Укажите время в будущем');
  if (plannedAt < earliest) throw new core.SantaError(400, 'Время розыгрыша не может быть раньше окончания приёма отправок для розыгрыша');
  return plannedAt;
}

function rafflePostWinners(db) {
  const results = core.rafflePublicResults(db);
  return results?.winners.map((winner, i) => {
    const uid = db.raffle.draw.winners[i].uid;
    const handle = db.users.find((user) => user.id === uid)?.tg;
    const username = /^[a-z0-9_]{4,32}$/i.test(handle || '') && !/^tg\d+$/i.test(handle) ? handle : undefined;
    return { ...winner, username };
  });
}

async function finalizeScheduledRaffle(token, ctx, bot, count) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const stored = await s3('GET', DB_KEY, token, null, null, { readVersion: true });
    if (!stored?.etag) throw new core.SantaError(503, 'База розыгрыша недоступна');
    const db = core.ensure(stored.post);
    if (db.raffle?.draw) return rafflePostWinners(db);
    const n0 = db.notifications.length;
    core.handle(db, { ...ctx, isAdmin: true }, 'POST', '/api/admin/raffle/draw', { count });
    queueOut(db, bot.pushNotifications(db, db.notifications.slice(n0), null));
    if (await s3('PUT', DB_KEY, token, JSON.stringify(db), null, { headers: { 'If-Match': stored.etag } })) {
      return rafflePostWinners(db);
    }
  }
  throw new core.SantaError(503, 'База обновляется');
}

async function claimRafflePost(token, ctx, bot) {
  const current = await readRafflePost(token);
  if (current?.post.status !== 'pending') return null;
  if (current.post.plannedAt && ctx.now() < current.post.plannedAt) return null;
  const next = { ...current.post, status: 'sending', startedAt: Date.now() };
  if (!await writeRafflePost(token, current, next)) return null;
  if (current.post.kind === 'results' || current.post.plannedAt) {
    try {
      const { kind, plannedAt, drawCount } = current.post;
      const winners = plannedAt
        ? await finalizeScheduledRaffle(token, ctx, bot, drawCount)
        : rafflePostWinners(await loadDb(token));
      if (kind === 'results') {
        if (winners?.length !== drawCount) throw new core.SantaError(400, 'Число победителей изменилось. Проверьте итоги перед публикацией');
        Object.assign(next, raffleResultsCaption(current.post, winners));
        if (next.text.length > 1024) throw new core.SantaError(400, 'Список победителей не помещается в подпись к картинке');
      }
    } catch (e) {
      if (e instanceof core.SantaError && e.status === 400) {
        await finishRafflePost(token, next.id, { status: 'failed', error: e.message });
      } else {
        const claimed = await readRafflePost(token);
        if (claimed?.post.id === next.id && claimed.post.status === 'sending' && claimed.post.startedAt === next.startedAt) {
          await writeRafflePost(token, claimed, current.post);
        }
        throw e;
      }
      return null;
    }
  }
  return next;
}

async function finishRafflePost(token, id, result) {
  const current = await readRafflePost(token);
  if (current?.post.id !== id || current.post.status !== 'sending') return;
  if (!['published', 'failed', 'unknown'].includes(result.status)) throw new core.SantaError(400, 'Неизвестный статус публикации');
  const { channel, plannedAt, drawCount } = current.post;
  const next = { id, channel, status: result.status, plannedAt, drawCount };
  if (result.status === 'published') {
    if (!/^https:\/\/t\.me\/(?:[a-z\d_]+|c\/\d+)\/\d+$/i.test(result.url || '')) throw new core.SantaError(400, 'Некорректная ссылка на публикацию');
    next.url = result.url;
  } else {
    next.error = String(result.error || 'Ошибка Telegram').slice(0, 400);
  }
  await writeRafflePost(token, current, next);
}

// Секреты (ключ подписи сессий и пароль админки, если не задан) живут в бакете и
// кешируются на время жизни экземпляра функции.
let secrets = null;
async function getSecrets(token) {
  if (secrets) return secrets;
  let s = null;
  const raw = await s3('GET', 'data/secrets.json', token);
  if (raw) s = JSON.parse(raw);
  if (!s) {
    s = { secret: crypto.randomBytes(32).toString('base64url'), adminPassword: crypto.randomBytes(9).toString('base64url') };
    await s3('PUT', 'data/secrets.json', token, JSON.stringify(s));
  }
  secrets = { secret: s.secret, adminPassword: process.env.ADMIN_PASSWORD || s.adminPassword };
  return secrets;
}

async function loadDb(token) {
  const raw = await s3('GET', DB_KEY, token);
  return raw ? core.ensure(JSON.parse(raw)) : core.emptyDb();
}

// ---------- crypto ----------
function hash(password) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('base64url')}$${h.toString('base64url')}`;
}
function verify(password, stored) {
  const [alg, salt, h] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !h) return false;
  const a = crypto.scryptSync(password, Buffer.from(salt, 'base64url'), 32);
  const b = Buffer.from(h, 'base64url');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function makeAuth(secret, adminPassword) {
  const sign = (s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');
  return {
    issueToken(payload) {
      const body = Buffer.from(JSON.stringify(Object.assign({ exp: Date.now() + TOKEN_TTL }, payload))).toString('base64url');
      return body + '.' + sign(body);
    },
    readToken(token) {
      const [body, sig] = String(token || '').split('.');
      if (!body || !sig) return null;
      const expected = sign(body);
      if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
      try {
        const p = JSON.parse(Buffer.from(body, 'base64url').toString());
        return p.exp > Date.now() ? p : null;
      } catch (e) { return null; }
    },
    checkAdmin(pw) {
      return crypto.timingSafeEqual(Buffer.from(sign('admin:' + pw)), Buffer.from(sign('admin:' + adminPassword)));
    },
  };
}

// ---------- rate limit (на экземпляр функции) ----------
const attempts = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const rec = attempts.get(ip) || { n: 0, t: now };
  if (now - rec.t > 10 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n++;
  attempts.set(ip, rec);
  return rec.n > 30;
}

// ---------- Telegram ----------
async function tgSend(list, cloudToken, ctx, bot) {
  if (!TG_TOKEN) return;
  for (const item of list) {
    const { method = 'sendMessage', pin, ...payload } = item;
    if (method === 'raffleCheck') continue;
    if (method === 'sendMessage') Object.assign(payload, { parse_mode: 'HTML', disable_web_page_preview: true });
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) console.error('telegram', method, payload.chat_id, j.description);
      else if (pin && method === 'sendMessage' && j.result && j.result.message_id) {
        const pinned = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/pinChatMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: payload.chat_id, message_id: j.result.message_id, disable_notification: true }),
        }).then((response) => response.json());
        if (!pinned.ok) console.error('telegram pinChatMessage', pinned.description);
      }
    } catch (e) { console.error('telegram', method, e.message); }
  }
}
const botFor = (sec) => ((TG_TOKEN || TG_RELAY_SECRET) && TG_USERNAME ? createBot({ core, secret: sec.secret, siteUrl: SITE_URL, username: TG_USERNAME }) : null);
// Доставка исходящих сообщений: напрямую (если есть связь) или в очередь для ретранслятора.
// В режиме ретранслятора вызывать ДО сохранения базы.
function queueOut(db, out) {
  if (!TG_RELAY_SECRET || !out.length) return false;
  db.tgOutbox = (db.tgOutbox || []).concat(out);
  return true;
}

async function applyRaffleSync(token, ctx, bot, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const stored = await s3('GET', DB_KEY, token, null, null, { readVersion: true });
    if (!stored?.etag) throw new core.SantaError(503, 'База розыгрыша недоступна');
    const db = core.ensure(stored.post);
    const candidates = core.raffleReconcileCandidates(db);
    const sample = typeof body.sampleKey === 'string' && db.users.find((u) =>
      crypto.createHash('sha256').update(String(u.tg)).digest('hex') === body.sampleKey);
    if (body.mode === 'candidates') return { candidates, ...core.raffleAudit(db, sample?.tg) };
    const backfill = body.mode === 'apply';
    const items = new Map((backfill && Array.isArray(body.items) ? body.items : []).map((item) => [item?.uid, item]));
    const byId = new Map(db.users.map((user) => [user.id, user]));
    const selected = backfill ? candidates.filter((item) => items.has(item.uid))
      : candidates.filter((item) => item.chatId === body.chatId && item.missing.length);
    const summary = {};
    const out = [];
    const deliveries = [];
    let updated = false;
    for (const candidate of selected) {
      const input = backfill ? items.get(candidate.uid) : body;
      if (input?.chatId !== candidate.chatId) continue;
      const n = db.notifications.length;
      const result = core.reconcileRaffleUser(db, ctx, byId.get(candidate.uid), backfill, candidate.missing);
      summary[result.kind] = (summary[result.kind] || 0) + 1;
      if (result.tickets?.length) summary.tickets = (summary.tickets || 0) + result.tickets.length;
      if (!['skip', 'unknown'].includes(result.kind)) updated = true;
      const messages = bot.pushNotifications(db, db.notifications.slice(n), null);
      if (backfill) for (const message of messages) deliveries.push({ kind: result.kind, message });
      else out.push(...messages);
    }
    if (!updated || await s3('PUT', DB_KEY, token, JSON.stringify(db), null, { headers: { 'If-Match': stored.etag } })) {
      return { summary, out, deliveries, ...core.raffleAudit(db, sample?.tg) };
    }
  }
  throw new core.SantaError(409, 'База обновляется. Повторите проверку розыгрыша.');
}

async function relayQueuedBotAction(token, ctx, bot, update) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const stored = await s3('GET', DB_KEY, token, null, null, { readVersion: true });
    if (!stored?.etag) throw new core.SantaError(503, 'База розыгрыша недоступна');
    const db = core.ensure(stored.post);
    const n0 = db.notifications.length;
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
    const state = db.tgState[chatId];
    const codexEnabled = db.codexRequests?.enabled;
    const result = bot.handleUpdate(db, ctx, update);
    if (db.notifications.length === n0 && db.tgState[chatId] === state && db.codexRequests?.enabled === codexEnabled) return { out: result.out };
    queueOut(db, bot.pushNotifications(db, db.notifications.slice(n0), result.actingUid));
    if (await s3('PUT', DB_KEY, token, JSON.stringify(db), null, { headers: { 'If-Match': stored.etag } })) return { out: result.out };
  }
  throw new core.SantaError(503, 'База обновляется');
}

async function handleCodexRequest(token, ctx, bot, action, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const stored = await s3('GET', DB_KEY, token, null, null, { readVersion: true });
    if (!stored?.etag) throw new core.SantaError(503, 'Очередь запросов недоступна');
    const db = core.ensure(stored.post);
    const chatId = codexRequests.owner(db);
    let result;
    let notice;
    if (action === 'status') return { enabled: !!chatId && codexRequests.view(db).enabled };
    if (action === 'claim') {
      result = codexRequests.claim(db, ctx);
      if (result.state !== 'claimed') return result;
    } else if (action === 'finish') {
      const finished = codexRequests.finish(db, ctx, body);
      if (!finished) throw new core.SantaError(409, 'Запрос уже обрабатывается другим запуском или недоступен');
      if (finished.state === 'already') return { ok: true, already: true };
      const { id, status, result: text } = finished.request;
      notice = { chat_id: finished.chatId, text: `💬 <b>ChatGPT · запрос №${id}</b>\n\n${status === 'done' ? 'Готово.' : 'Нужна проверка.'}\n${esc(text)}\n\nМожно прислать новый запрос через кнопку ChatGPT.`,
        reply_markup: { inline_keyboard: [[{ text: 'ChatGPT', callback_data: 'codex:open' }]] } };
      result = { ok: true };
    } else if (action === 'website') {
      if (!chatId) throw new core.SantaError(409, 'Нужен единственный подтверждённый владелец Telegram-бота');
      if (typeof body.enabled === 'boolean') codexRequests.toggle(db, chatId, body.enabled);
      else {
        const request = codexRequests.add(db, ctx, chatId, body.text, 'website');
        if (!request) throw new core.SantaError(400, 'Введите текст запроса или дождитесь обработки очереди');
        notice = { chat_id: chatId, text: `💬 Запрос №${request.id} принят с сайта и сохранён в очереди ChatGPT.`,
          reply_markup: { inline_keyboard: [[{ text: 'ChatGPT', callback_data: 'codex:open' }]] } };
      }
      result = codexRequests.view(db);
    }
    const queued = notice && queueOut(db, [notice]);
    if (!await s3('PUT', DB_KEY, token, JSON.stringify(db), null, { headers: { 'If-Match': stored.etag } })) continue;
    if (notice && !queued && bot) await tgSend([notice], token, ctx, bot);
    return result;
  }
  throw new core.SantaError(503, 'Очередь обновляется. Попробуйте ещё раз');
}

const esc = (x) => String(x == null ? '' : x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
// ---------- личный аккаунт организатора (логика очереди; сам Telegram — в ретрансляторе) ----------
const USER_DAILY_CAP = Number(process.env.USER_DAILY_CAP) || 40; // не больше стольких сообщений в сутки: бережём аккаунт от спам-блока
const USER_FOOTER = () => (TG_USERNAME ? `\n\n🤖 Все уведомления Тайного Санты приходят в бот @${TG_USERNAME} — подключите его, чтобы не пропустить сроки.` : '');
function userPoll(db, body, now) {
  const a = db.userAcc = db.userAcc || { status: 'off' };
  const q = db.userOutbox = db.userOutbox || [];
  let changed = false;
  const touch = (patch) => { Object.assign(a, patch, { updatedAt: now }); changed = true; };
  const r = body.report;
  if (r && r.status) {
    const patch = { status: r.status, error: r.error || null };
    if (r.me) patch.me = r.me;
    if (r.session) patch.session = r.session;
    if (r.clearSession) { delete a.session; delete a.me; }
    if (r.pauseSec) patch.pausedUntil = now + r.pauseSec * 1000;
    touch(patch);
    if (r.status === 'limited' || (r.status === 'off' && r.error)) {
      const text = '👤 Аккаунт организатора: ' + (r.error || r.status);
      db.notifications.push({ id: 'ua' + now, userId: '@admins', text, kind: 'admin-log', action: 'admin', createdAt: now, read: false });
      db.tgOutbox = (db.tgOutbox || []).concat((db.tgAdmins || []).map((chat_id) => ({ chat_id, text: '📋 ' + esc(text) })));
    }
  }
  for (const res of body.results || []) {
    const it = q.find((x) => x.id === res.id);
    if (!it || it.status !== 'sending') continue;
    const b = (db.broadcasts || []).find((x) => x.id === it.broadcastId);
    if (res.retry) { it.status = 'queued'; delete it.givenAt; }
    else if (res.ok) {
      it.status = 'sent'; it.sentAt = now;
      if (b) b.uSent = (b.uSent || 0) + 1;
      const day = new Date(now + 3 * 3600e3).toISOString().slice(0, 10);
      a.sent = a.sent && a.sent.day === day ? { day, n: a.sent.n + 1 } : { day, n: 1 };
    } else {
      it.status = 'failed'; it.error = String(res.error || 'ошибка').slice(0, 200);
      if (b) b.uFailed = (b.uFailed || 0) + 1;
    }
    changed = true;
  }
  // зависшие (ретранслятор перезапустился) — обратно в очередь
  q.forEach((x) => { if (x.status === 'sending' && now - (x.givenAt || 0) > 30 * 60e3) { x.status = 'queued'; delete x.givenAt; changed = true; } });
  // шаг входа для ретранслятора; код и пароль из базы сразу удаляем
  let task = null;
  if (a.status === 'code_requested') { task = { type: 'send_code', phone: a.phone }; touch({ status: 'code_sending' }); }
  else if (a.status === 'code_entered') { task = { type: 'sign_in', phone: a.phone, code: a.code }; delete a.code; touch({ status: 'signing_in' }); }
  else if (a.status === 'password_entered') { task = { type: 'password', password: a.password }; delete a.password; touch({ status: 'signing_in' }); }
  else if (a.status === 'logout_requested') { task = { type: 'logout' }; delete a.session; delete a.me; delete a.phone; touch({ status: 'off' }); }
  // сообщения — только когда аккаунт готов, не на паузе и не исчерпан суточный лимит
  const items = [];
  const day = new Date(now + 3 * 3600e3).toISOString().slice(0, 10);
  const sentToday = a.sent && a.sent.day === day ? a.sent.n : 0;
  const want = Math.min(Number(body.want) || 0, 5, USER_DAILY_CAP - sentToday - q.filter((x) => x.status === 'sending').length);
  if (a.status === 'ready' && a.session && !(a.pausedUntil > now) && want > 0 && (db.settings || {}).userTg !== false) {
    for (const it of q.filter((x) => x.status === 'queued').slice(0, want)) {
      it.status = 'sending'; it.givenAt = now; changed = true;
      items.push({ id: it.id, tg: it.tg, text: it.text + USER_FOOTER() });
    }
  }
  // старые записи очереди не копим
  if (q.length > 2000) { db.userOutbox = q.filter((x) => x.status === 'queued' || x.status === 'sending' || now - x.at < 30 * 86400e3); changed = true; }
  return { changed, task, items, session: a.session || null, status: a.status };
}

function makeCtx(auth, t) {
  return {
    now: () => Date.now(),
    id: () => crypto.randomBytes(8).toString('hex'),
    random: () => crypto.randomInt(0, 2 ** 32) / 2 ** 32,
    hash, verify, issueToken: auth.issueToken, checkAdmin: auth.checkAdmin,
    storage: () => ({ mode: 'yandex-object-storage', repo: BUCKET, lastSave: null, lastError: null }),
    userId: t && t.uid ? t.uid : null,
    isAdmin: !!(t && t.admin),
    botUsername: TG_USERNAME || null,
  };
}

// ---------- Telegram: опрос вместо вебхука ----------
// Серверы Telegram не всегда могут достучаться до российского облака (вебхук ловит «Connection timed out»),
// поэтому функция сама раз в минуту забирает обновления. Если идёт диалог — остаётся на связи
// (long polling) и отвечает сразу; в тишине выходит за доли секунды, чтобы укладываться в бесплатный лимит.
async function pollTelegram(token, sec, bot) {
  const started = Date.now();
  const auth = makeAuth(sec.secret, sec.adminPassword);
  let lastActivity = 0;
  let handled = 0;
  while (Date.now() - started < 48000) {
    const db = await loadDb(token);
    const wait = lastActivity && Date.now() - lastActivity < 25000 ? 10 : 0;
    let r;
    try {
      r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ offset: db.tgOffset || 0, timeout: wait, allowed_updates: ['message', 'callback_query'] }),
      }).then((x) => x.json());
    } catch (e) { console.error('getUpdates', e.message); break; }
    if (!r.ok) { console.error('getUpdates', r.error_code, r.description); break; } // 409 — уже опрашивает другой экземпляр
    if (!r.result.length) { if (!wait) break; continue; }
    let out = [];
    for (const update of r.result) {
      db.tgOffset = update.update_id + 1;
      try {
        const n0 = db.notifications.length;
        const res = bot.handleUpdate(db, makeCtx(auth, null), update);
        out.push(...res.out, ...bot.pushNotifications(db, db.notifications.slice(n0), res.actingUid));
      } catch (e) { console.error('tg update', e); }
      handled++;
    }
    await s3('PUT', DB_KEY, token, JSON.stringify(db));
    await tgSend(out, token, makeCtx(auth, null), bot);
    out = [];
    lastActivity = Date.now();
  }
  return { ok: true, handled };
}

// ---------- HTTP ----------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const reply = (statusCode, data) => ({
  statusCode,
  headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS),
  body: JSON.stringify(data),
});

function header(event, name) {
  const h = event.headers || {};
  const k = Object.keys(h).find((x) => x.toLowerCase() === name);
  return k ? String(h[k]) : '';
}

// Путь запроса: API Gateway кладёт фактический URL в event.url, шаблон — в event.path.
function routeOf(event) {
  let p = event.url || event.path || '/';
  p = String(p).split('?')[0];
  if (p.includes('{')) {
    const proxy = (event.pathParams || event.params || {}).proxy || '';
    p = '/api/' + proxy;
  }
  if (!p.startsWith('/api/')) p = '/api/' + p.replace(/^\/+/, '');
  return p.replace(/\/+$/, '') || '/';
}

module.exports.handler = async function handler(event, context) {
  // Активные таймеры — обработка плановых задач и опрос Telegram.
  if (Array.isArray(event.messages) && !event.httpMethod) {
    const payload = ((event.messages[0] || {}).details || {}).payload || '';
    if (payload !== 'tick' && payload !== 'poll') return { ok: true, skipped: 'legacy reminders disabled' };
    const token = context && context.token && context.token.access_token;
    const sec = await getSecrets(token);
    const bot = botFor(sec);
    // раз в минуту: автожеребьёвка в назначенное время (черновик пар — до подтверждения организатором)
    if (payload === 'tick') {
      const ctx = makeCtx(makeAuth(sec.secret, sec.adminPassword), null);
      for (let attempt = 0; attempt < 4; attempt++) {
        const stored = await s3('GET', DB_KEY, token, null, null, { readVersion: true });
        if (!stored?.etag) return { ok: true, tick: 'nothing' };
        const db = core.ensure(stored.post);
        const n0 = db.notifications.length;
        const drawn = core.tick(db, ctx);
        const tracking = core.trackShipmentFollowups(db, ctx);
        const report = bot ? bot.runDailyReport(db, ctx) : [];
        if (!drawn && !tracking && !report.length) return { ok: true, tick: 'nothing' };
        const out = bot ? report.concat(bot.pushNotifications(db, db.notifications.slice(n0), null)) : [];
        const queued = queueOut(db, out);
        if (!await s3('PUT', DB_KEY, token, JSON.stringify(db), null, { headers: { 'If-Match': stored.etag } })) continue;
        if (!queued && out.length) await tgSend(out, token, ctx, bot);
        return { ok: true, tick: drawn ? 'drawn' : 'nothing', report: !!report.length };
      }
      throw new Error('Could not commit the timer update');
    }
    if (!bot) return { ok: true, skipped: 'bot not configured' };
    return pollTelegram(token, sec, bot);
  }
  const method = (event.httpMethod || 'GET').toUpperCase();
  if (method === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  try {
    if (!BUCKET) throw new Error('Не задан BUCKET');
    const token = context && context.token && context.token.access_token;
    if (!token) throw new Error('У функции нет сервисного аккаунта (нет IAM-токена)');
    const path = routeOf(event);

    if (path === '/api/health') {
      const db = await loadDb(token);
      return reply(200, { ok: true, storage: { mode: 'yandex-object-storage', bucket: BUCKET, error: null }, users: db.users.length, tgAdmins: (db.tgAdmins || []).length });
    }

    const ip = header(event, 'x-forwarded-for').split(',')[0].trim() || ((event.requestContext || {}).identity || {}).sourceIp || '';
    if (/login$|register$/.test(path) && rateLimited(ip)) throw new core.SantaError(429, 'Слишком много попыток, попробуйте через 10 минут');

    let body = {};
    if (method === 'POST' && event.body) {
      const text = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
      try { body = JSON.parse(text); } catch (e) { throw new core.SantaError(400, 'Некорректный JSON'); }
    }

    const sec = await getSecrets(token);
    const auth = makeAuth(sec.secret, sec.adminPassword);
    const bot = botFor(sec);
    const codexAction = /^\/api\/codex-requests\/(status|claim|finish)$/.exec(path);
    if (codexAction) {
      if (method !== 'POST' || !codexRequests.matches(CODEX_BRIDGE_SECRET, header(event, 'x-codex-bridge-secret'))) {
        return reply(403, { error: 'forbidden' });
      }
      return reply(200, await handleCodexRequest(token, makeCtx(auth, null), bot, codexAction[1], body));
    }

    // Картинка по подписанной ссылке — для Telegram (бот отправляет фото штрихкода/QR, загруженное на сайте)
    if (path === '/api/img' && method === 'GET') {
      const q = event.queryStringParameters || {};
      const id = String(q.id || '').replace(/[^a-f0-9]/g, '');
      if (!id || String(q.s || '') !== imgSig(sec.secret, id)) return reply(403, { error: 'forbidden' });
      const raw = await s3('GET', `data/photos/${id}.json`, token);
      if (!raw) return reply(404, { error: 'not found' });
      const img = JSON.parse(raw);
      return { statusCode: 200, headers: { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=86400' }, body: img.data, isBase64Encoded: true };
    }

    // Вебхук Telegram
    if (path === '/api/tg/webhook') {
      if (!bot || !TG_HOOK_SECRET || header(event, 'x-telegram-bot-api-secret-token') !== TG_HOOK_SECRET) return reply(403, { error: 'forbidden' });
      try {
        const db = await loadDb(token);
        const n0 = db.notifications.length;
        const { out, actingUid } = bot.handleUpdate(db, makeCtx(auth, null), body);
        out.push(...bot.pushNotifications(db, db.notifications.slice(n0), actingUid));
        await s3('PUT', DB_KEY, token, JSON.stringify(db));
        await tgSend(out, token, makeCtx(auth, null), bot);
      } catch (e) { console.error('tg update', e); }
      return reply(200, { ok: true }); // всегда 200, иначе Telegram будет повторять апдейт
    }

    // Ретранслятор (GitHub Actions): апдейт от Telegram → ответы; плюс очередь исходящих
    // Слежение за страницами (например, появление адвент-календаря): ретранслятор сообщает код ответа,
    // функция один раз уведомляет админов бота. Флаг «уже отправлено» — в базе, переживает перезапуски.
    if (path === '/api/tg/watch') {
      if (!bot || !TG_RELAY_SECRET || header(event, 'x-relay-secret') !== TG_RELAY_SECRET) return reply(403, { error: 'forbidden' });
      const db = await loadDb(token);
      const admins = db.tgAdmins || [];
      if (body.test) {
        const out = admins.map((chat_id) => ({ chat_id, text: `🧪 Пробное сообщение от Санта-бота.\nСлежу за страницей «${esc(body.title)}»: как только она появится, напишу сюда.\n${esc(body.url)}` }));
        return reply(200, { out, admins: admins.length });
      }
      db.tgWatch = db.tgWatch || {};
      const key = String(body.key || '').slice(0, 80);
      if (!key) throw new core.SantaError(400, 'key');
      if (body.reset) { delete db.tgWatch[key]; await s3('PUT', DB_KEY, token, JSON.stringify(db)); return reply(200, { reset: true }); }
      if (db.tgWatch[key] && !body.dry) return reply(200, { out: [], done: true, admins: admins.length });
      // Страницу проверяем отсюда (из России): зарубежные серверы GitHub до российских магазинов не достают.
      // Проверяем только адреса из списка WATCH — чтобы эндпоинт нельзя было использовать как прокси.
      const w = WATCH.find((x) => x.key === key);
      if (!w) throw new core.SantaError(404, 'unknown watch');
      Object.assign(body, w);
      let status = 0, finalUrl = '', title = '', found = false, product = null;
      try {
        const r = await fetch(w.url, { headers: { 'User-Agent': WATCH_UA, Accept: 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(10000) });
        status = r.status;
        finalUrl = r.url || '';
        const html = await r.text().catch(() => '');
        title = ((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '').trim().slice(0, 150);
        // «Появился» = код 200, адрес не увёл на другую страницу, и в заголовке/шапке есть признаки товара
        found = status === 200 && finalUrl.includes(w.slug) && w.mustContain.some((rx) => rx.test(title) || rx.test(html.slice(0, 200000).replace(/<script[\s\S]*?<\/script>/gi, '')));
        if (found && w.onSale) {
          product = shopProduct(html, w.slug);
          found = !!product && !product.archived && product.price > 0 && !/узнать о старте продаж/i.test(html);
        }
      } catch (e) { return reply(200, { out: [], done: false, status: 0, error: String(e.cause && e.cause.code || e.message), admins: admins.length }); }
      if (body.dry) return reply(200, { dry: true, status, finalUrl, title, found, product, alreadyNotified: !!db.tgWatch[key], admins: admins.length });
      if (!found) return reply(200, { out: [], done: false, status, admins: admins.length });
      db.tgWatch[key] = { at: Date.now(), url: body.url };
      // Сообщение кладём в очередь в базе (вместе с отметкой) — оно не потеряется, даже если ретранслятор упадёт.
      const head = w.onSale ? `🛒 <b>${esc(body.title)} — старт продаж!</b>${product && product.price ? `\nЦена: ${product.price} ₽` : ''}` : `🎄 <b>${esc(body.title)} появился!</b>`;
      const out = admins.map((chat_id) => ({ chat_id, text: `${head}\n${esc(body.url)}` }));
      db.tgOutbox = (db.tgOutbox || []).concat(out);
      await s3('PUT', DB_KEY, token, JSON.stringify(db));
      return reply(200, { out: [], queued: out.length, done: true, admins: admins.length });
    }

    // Личный аккаунт организатора: ретранслятор забирает шаги входа и сообщения для тех, у кого нет бота,
    // и возвращает результаты. Сессия хранится зашифрованной (ключ знает только ретранслятор и функция).
    if (path === '/api/tg/user-poll') {
      if (!TG_RELAY_SECRET || header(event, 'x-relay-secret') !== TG_RELAY_SECRET) return reply(403, { error: 'forbidden' });
      const db = await loadDb(token);
      const res = userPoll(db, body, Date.now());
      if (res.changed) await s3('PUT', DB_KEY, token, JSON.stringify(db));
      delete res.changed;
      return reply(200, res);
    }

    // Фото из бота: ретранслятор скачивает их из Telegram и кладёт сюда — чтобы они были видны и на сайте
    if (path === '/api/tg/photos-need' || path === '/api/tg/photo-store') {
      if (!TG_RELAY_SECRET || header(event, 'x-relay-secret') !== TG_RELAY_SECRET) return reply(403, { error: 'forbidden' });
      const db = await loadDb(token);
      if (path === '/api/tg/photos-need') return reply(200, { fileIds: core.tgPhotosNeeded(db, 5) });
      const fileId = String(body.fileId || '').slice(0, 300);
      if (!fileId) return reply(400, { error: 'нет fileId' });
      if (body.failed) core.tgPhotoFailed(db, fileId);
      else {
        const img = core.parsePhoto(body.image);
        const id = crypto.randomBytes(12).toString('hex');
        await s3('PUT', `data/photos/${id}.json`, token, JSON.stringify(img));
        core.storeTgPhoto(db, fileId, id);
      }
      await s3('PUT', DB_KEY, token, JSON.stringify(db));
      return reply(200, { ok: true });
    }

    if (path === '/api/tg/raffle-post' && method === 'POST') {
      if (!bot || !TG_RELAY_SECRET || header(event, 'x-relay-secret') !== TG_RELAY_SECRET) return reply(403, { error: 'forbidden' });
      if (body.id) {
        await finishRafflePost(token, body.id, body);
        return reply(200, { ok: true });
      }
      return reply(200, { post: await claimRafflePost(token, makeCtx(auth, null), bot) });
    }

    if (path === '/api/tg/raffle-sync' && method === 'POST') {
      if (!bot || !TG_RELAY_SECRET || header(event, 'x-relay-secret') !== TG_RELAY_SECRET) return reply(403, { error: 'forbidden' });
      if (!['auto', 'candidates', 'apply'].includes(body.mode)) return reply(400, { error: 'invalid mode' });
      if (body.mode === 'auto' && (!Number.isSafeInteger(body.chatId) || body.chatId < 1)) return reply(400, { error: 'invalid chat' });
      return reply(200, await applyRaffleSync(token, makeCtx(auth, null), bot, body));
    }

    if (path === '/api/tg/relay' || path === '/api/tg/outbox') {
      if (!bot || !TG_RELAY_SECRET || header(event, 'x-relay-secret') !== TG_RELAY_SECRET) return reply(403, { error: 'forbidden' });
      if (path === '/api/tg/relay' && (body.update?.callback_query?.data === 'raffle:prize' || isFollowupSend(body.update))) {
        return reply(200, await relayQueuedBotAction(token, makeCtx(auth, null), bot, body.update));
      }
      const db = await loadDb(token);
      if (path === '/api/tg/relay' && (isFollowupReply(db, body.update) || isCodexRequestUpdate(db, body.update))) {
        return reply(200, await relayQueuedBotAction(token, makeCtx(auth, null), bot, body.update));
      }
      if (path === '/api/tg/relay' && (isReportUpdate(body.update) || isDossierChatUpdate(body.update)
          || /^\/start(?:@\w+)?\s+raffle_results\s*$/.test(body.update?.message?.text?.trim() || ''))) {
        return reply(200, { out: bot.handleUpdate(db, makeCtx(auth, null), body.update).out });
      }
      let out = [];
      if (path === '/api/tg/relay' && body.update) {
        const n0 = db.notifications.length;
        const r = bot.handleUpdate(db, makeCtx(auth, null), body.update);
        out = r.out.concat(bot.pushNotifications(db, db.notifications.slice(n0), r.actingUid));
      }
      const queue = db.tgOutbox || [];
      if (path === '/api/tg/relay' || queue.length) {
        db.tgOutbox = queue.slice(100);
        await s3('PUT', DB_KEY, token, JSON.stringify(db));
      }
      return reply(200, { out: out.concat(queue.slice(0, 100)) });
    }

    const t = auth.readToken(header(event, 'authorization').replace(/^Bearer\s+/i, ''));
    const ctx = makeCtx(auth, t);

    if (path === '/api/admin/codex-requests') {
      if (!ctx.isAdmin) throw new core.SantaError(401, 'Нужен вход в админку');
      if (method === 'GET') return reply(200, codexRequests.view(await loadDb(token)));
      if (method === 'POST') return reply(200, await handleCodexRequest(token, ctx, bot, 'website', body));
      return reply(405, { error: 'Метод не поддерживается' });
    }

    if (path === '/api/admin/tg-daily-report') {
      if (!ctx.isAdmin) throw new core.SantaError(401, 'Нужен вход в админку');
      if (method !== 'GET' && method !== 'POST') return reply(405, { error: 'Метод не поддерживается' });
      if (!bot) throw new core.SantaError(503, 'Telegram-бот не настроен');
      const now = ctx.now();
      const { at } = dailyReportSlot(now);
      const nextAt = at > now ? at : at + core.DAY;
      const status = (db) => {
        const enabled = !!db.tgDailyReport?.enabled && (db.tgAdmins || []).includes(db.tgDailyReport.chatId);
        return { enabled, at: '17:00', timezone: 'Europe/Moscow', ...(enabled ? { nextAt: Math.max(nextAt, db.tgDailyReport.startsAt) } : {}) };
      };
      if (method === 'GET') return reply(200, status(await loadDb(token)));
      if (typeof body.enabled !== 'boolean') throw new core.SantaError(400, 'Укажите, нужно ли присылать отчёт');
      for (let attempt = 0; attempt < 4; attempt++) {
        const stored = await s3('GET', DB_KEY, token, null, null, { readVersion: true });
        if (!stored?.etag) throw new core.SantaError(503, 'База недоступна');
        const db = core.ensure(stored.post);
        if (body.enabled) {
          const admins = db.tgAdmins || [];
          if (admins.length !== 1 || admins[0] !== body.chatId) {
            throw new core.SantaError(409, 'Проверьте личный чат организатора');
          }
          if (db.tgDailyReport?.enabled && db.tgDailyReport.chatId === admins[0]) return reply(200, status(db));
          db.tgDailyReport = { enabled: true, chatId: admins[0], startsAt: nextAt };
        } else {
          if (db.tgDailyReport?.enabled) db.tgDailyReport.enabled = false;
          else return reply(200, status(db));
        }
        if (await s3('PUT', DB_KEY, token, JSON.stringify(db), null, { headers: { 'If-Match': stored.etag } })) return reply(200, status(db));
      }
      throw new core.SantaError(503, 'База обновляется');
    }

    if (path === '/api/admin/raffle/channel-post') {
      if (!ctx.isAdmin) throw new core.SantaError(401, 'Нужен вход в админку');
      const current = await readRafflePost(token);
      if (method === 'GET') return reply(200, { post: rafflePostStatus(current?.post) });
      if (method !== 'POST') return reply(405, { error: 'Метод не поддерживается' });
      if (!bot) throw new core.SantaError(503, 'Telegram-бот не настроен');
      if (['reschedule', 'edit-caption'].includes(body.action)) {
        const post = current?.post;
        const now = ctx.now();
        if (!post || post.id !== body.id || post.plannedAt !== body.previousPlannedAt
            || post.status !== 'pending' || !post.plannedAt || post.plannedAt <= now) {
          throw new core.SantaError(409, 'Публикация уже взята в работу или заменена. Обновите настройки');
        }
        const next = { ...post };
        if (body.action === 'edit-caption') {
          if (post.kind !== 'results' || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 1024) {
            throw new core.SantaError(400, 'Введите текст итогов до 1024 символов');
          }
          next.text = body.text;
          validateRaffleResultsCaption(core, next, next.drawCount);
        } else {
          const raffle = core.handle(await loadDb(token), ctx, 'GET', '/api/admin/raffle').data;
          next.plannedAt = raffleScheduleTime(body.plannedAt, raffle.deadline + 1, ctx.now());
        }
        if (!await writeRafflePost(token, current, next)) throw new core.SantaError(409, 'Расписание изменилось. Обновите настройки');
        if (body.action === 'edit-caption') {
          const saved = (await readRafflePost(token))?.post;
          if (saved?.id !== next.id || saved.text !== next.text) throw new core.SantaError(409, 'Не удалось подтвердить сохранение текста');
        }
        return reply(200, { post: rafflePostStatus(next) });
      }
      if (['pending', 'sending'].includes(rafflePostStatus(current?.post)?.status)) {
        throw new core.SantaError(409, 'Дождитесь статуса предыдущей публикации');
      }
      const scheduled = body.kind === 'results' && body.schedule === true;
      const post = { ...rafflePostInput(core, body, TG_USERNAME), id: crypto.randomUUID(), status: 'pending' };
      if (body.kind === 'results') {
        const raffle = core.handle(await loadDb(token), ctx, 'GET', '/api/admin/raffle').data;
        if (!scheduled && !raffle.draw) throw new core.SantaError(409, 'Сначала проведите розыгрыш или запланируйте подведение итогов');
        if (scheduled && !TG_RELAY_SECRET) throw new core.SantaError(503, 'Публикация по расписанию требует ретранслятор Telegram');
        const count = Number(body.drawCount);
        if (scheduled && !raffle.draw && (!Number.isSafeInteger(count) || count < 1 || count > raffle.eligible)) {
          throw new core.SantaError(400, 'Укажите число победителей в пределах числа участников с номерками');
        }
        if (scheduled && raffle.draw && count && count !== raffle.draw.winners.length) {
          throw new core.SantaError(400, 'Число победителей в готовых итогах отличается от указанного');
        }
        post.drawCount = raffle.draw ? raffle.draw.winners.length : count;
        validateRaffleResultsCaption(core, post, post.drawCount);
        if (scheduled) post.plannedAt = raffleScheduleTime(body.plannedAt, raffle.deadline + 1, ctx.now());
      }
      if (!await writeRafflePost(token, current, post)) throw new core.SantaError(409, 'Дождитесь статуса предыдущей публикации');
      if (!TG_RELAY_SECRET) {
        const claimed = await claimRafflePost(token, ctx, bot);
        if (claimed) await finishRafflePost(token, claimed.id, await publishRafflePost(fetch, TG_TOKEN, claimed));
        return reply(200, { post: rafflePostStatus((await readRafflePost(token))?.post) });
      }
      return reply(202, { post: rafflePostStatus(post) });
    }

    // Ссылка «Подписаться на уведомления» для личного кабинета
    if (path === '/api/tg/link') {
      if (!bot) throw new core.SantaError(404, 'Бот пока не подключён');
      if (!ctx.userId) throw new core.SantaError(401, 'Войдите в личный кабинет');
      return reply(200, { url: bot.linkUrl(ctx.userId), helpUrl: bot.linkUrl(ctx.userId, true), username: TG_USERNAME });
    }

    const db = await loadDb(token); // каждый раз свежая база: экземпляров функции может быть несколько

    // Диагностика: видит ли функция Telegram (вызывается из деплоя)
    if (path === '/api/admin/tg-check') {
      if (!ctx.isAdmin) throw new core.SantaError(401, 'Нужен вход в админку');
      const t0 = Date.now();
      try {
        const me = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getMe`).then((x) => x.json());
        const hook = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getWebhookInfo`).then((x) => x.json());
        return reply(200, { reachable: true, ms: Date.now() - t0, bot: me.result && me.result.username, webhook: hook.result });
      } catch (e) {
        // повторяем строго через IPv4 — вдруг мешает IPv6
        const v4 = await new Promise((resolve) => {
          const t1 = Date.now();
          const req = require('node:https').get(`https://api.telegram.org/bot${TG_TOKEN}/getMe`, { family: 4, timeout: 10000 }, (res) => {
            let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ ok: true, ms: Date.now() - t1, status: res.statusCode, body: b.slice(0, 120) }));
          });
          req.on('timeout', () => { req.destroy(new Error('timeout')); });
          req.on('error', (er) => resolve({ ok: false, ms: Date.now() - t1, error: er.code || er.message }));
        });
        return reply(200, { reachable: false, ms: Date.now() - t0, error: String(e.cause && e.cause.code || e.message), node: process.version, ipv4: v4 });
      }
    }

    // Старые версии админки могут ещё показывать кнопку.
    if (path === '/api/admin/run-reminders' && method === 'POST') {
      if (!ctx.isAdmin) throw new core.SantaError(401, 'Нужен вход в админку');
      throw new core.SantaError(410, 'Старые напоминания отключены. Используйте «Задержки отправки» в Telegram.');
    }

    // «Будете участвовать?» всем без анкеты — сейчас (а не через сутки после регистрации)
    if (path === '/api/admin/ask-noform' && method === 'POST') {
      if (!ctx.isAdmin) throw new core.SantaError(401, 'Нужен вход в админку');
      if (!bot) throw new core.SantaError(404, 'Бот пока не подключён');
      const r = bot.askNoForm(db, ctx);
      if (r.sent) {
        db.broadcasts = (db.broadcasts || []).concat({
          id: crypto.randomBytes(8).toString('hex'), text: '❓ «Будете участвовать?» — тем, кто без анкеты (с кнопками в боте)',
          at: ctx.now(), site: false, tg: true, count: r.sent, to: r.users.slice(0, 40).map((u) => '@' + u.tg),
        }).slice(-100);
      }
      const queued = queueOut(db, r.out);
      await s3('PUT', DB_KEY, token, JSON.stringify(db));
      if (!queued) await tgSend(r.out);
      return reply(200, { sent: r.sent, total: r.total });
    }

    // Картинка штрихкода / QR к коду получения: сначала загружается, потом прикрепляется через /api/pickup (или /api/admin/pickup)
    if (path === '/api/upload-photo' && method === 'POST') {
      if (!ctx.userId && !ctx.isAdmin) throw new core.SantaError(401, 'Войдите в аккаунт');
      const img = core.parsePhoto(body.image);
      const id = crypto.randomBytes(12).toString('hex');
      await s3('PUT', `data/photos/${id}.json`, token, JSON.stringify(img));
      return reply(200, { photoId: id });
    }
    // Фото к посылке (QR-код и т. п.): отдельный файл в бакете; смотреть могут Санта, получатель и организаторы
    if (path === '/api/track-photo' && method === 'POST') {
      const img = core.parsePhoto(body.image);
      const id = crypto.randomBytes(12).toString('hex');
      const n0p = db.notifications.length;
      const { data } = core.handle(db, ctx, 'POST', '/api/track-photo', { round: body.round, photoId: id });
      await s3('PUT', `data/photos/${id}.json`, token, JSON.stringify(img));
      if (data.oldPhotoId) await s3('DELETE', `data/photos/${data.oldPhotoId}.json`, token).catch(() => {});
      const out = bot ? bot.pushNotifications(db, db.notifications.slice(n0p), null) : [];
      const queued = queueOut(db, out);
      await s3('PUT', DB_KEY, token, JSON.stringify(db));
      if (out.length && !queued) await tgSend(out);
      return reply(200, core.handle(db, ctx, 'GET', '/api/me').data);
    }
    if (path === '/api/photo' && method === 'POST') {
      const id = String(body.id || '').replace(/[^a-f0-9]/g, '');
      if (!core.photoAccess(db, ctx.userId, ctx.isAdmin, id)) throw new core.SantaError(404, 'Фото не найдено');
      const raw = await s3('GET', `data/photos/${id}.json`, token);
      if (!raw) throw new core.SantaError(404, 'Фото не найдено');
      const img = JSON.parse(raw);
      return reply(200, { image: `data:${img.type};base64,${img.data}` });
    }

    const n0 = db.notifications.length;
    const { data, mutated } = core.handle(db, ctx, method, path, body);
    if (mutated) {
      const out = bot ? bot.pushNotifications(db, db.notifications.slice(n0), null) : [];
      const queued = queueOut(db, out);
      await s3('PUT', DB_KEY, token, JSON.stringify(db));
      if (out.length && !queued) await tgSend(out, token, ctx, bot);
    }
    return reply(200, data);
  } catch (e) {
    if (e instanceof core.SantaError) return reply(e.status, { error: e.message, code: e.code });
    console.error(e);
    return reply(500, { error: 'Что-то пошло не так. Кофе пролился 😢' });
  }
};

// для тестов
module.exports._internal = { routeOf, makeAuth, userPoll };
