'use strict';
// Проверяем облачную функцию с имитацией Yandex Object Storage.
const test = require('node:test');
const assert = require('node:assert');
const { createHash } = require('node:crypto');

const store = new Map();
const etag = (body) => '"' + createHash('sha256').update(body).digest('hex') + '"';
global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  assert.equal(u.host, 'storage.yandexcloud.net');
  assert.equal(opts.headers['X-YaCloud-SubjectToken'], 'iam-token');
  const key = u.pathname;
  if (opts.method === 'PUT') {
    if ((opts.headers['If-None-Match'] && store.has(key))
      || (opts.headers['If-Match'] && (!store.has(key) || opts.headers['If-Match'] !== etag(store.get(key))))) {
      return { ok: false, status: 412 };
    }
    store.set(key, opts.body); return { ok: true, status: 200, text: async () => '' };
  }
  if (!store.has(key)) return { ok: false, status: 404, text: async () => 'NoSuchKey' };
  const body = store.get(key);
  return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body), headers: new Headers({ etag: etag(body) }) };
};
process.env.BUCKET = 'santa-test';
process.env.ADMIN_PASSWORD = 'adminpw';
const { handler, _internal } = require('../cloud/index.js');
const ctx = { token: { access_token: 'iam-token' } };
const call = async (method, url, body, token) => {
  const r = await handler({
    httpMethod: method, url, path: '/api/{proxy+}', pathParams: { proxy: url.replace(/^\/api\//, '') },
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? Buffer.from(JSON.stringify(body)).toString('base64') : '', isBase64Encoded: true,
  }, ctx);
  return { status: r.statusCode, data: JSON.parse(r.body) };
};

test('маршрут берётся из url или из шаблона', () => {
  assert.equal(_internal.routeOf({ url: '/api/me?x=1' }), '/api/me');
  assert.equal(_internal.routeOf({ path: '/api/{proxy+}', pathParams: { proxy: 'admin/state' } }), '/api/admin/state');
});

test('полный цикл в облачной функции: регистрация → модерация → жеребьёвка, база в бакете', async () => {
  assert.equal((await call('GET', '/api/health')).data.ok, true);
  const tokens = [];
  for (let i = 0; i < 3; i++) {
    const r = await call('POST', '/api/register', { name: 'Юзер' + i, phone: '+7922000000' + i, tg: 'cloud_user' + i, password: 'qwerty1', pdConsent: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    tokens.push(r.data.token);
    const p = await call('POST', '/api/participate', { fullName: 'Юзер Облачный ' + i, address: 'ПВЗ Ozon ' + i, agree: true }, r.data.token);
    assert.equal(p.status, 200, JSON.stringify(p.data));
  }
  assert.equal((await call('GET', '/api/public')).data.count, 3);
  assert.ok(store.has('/santa-test/data/db.json'));
  assert.equal((await call('POST', '/api/admin/login', { password: 'wrong' })).status, 401);
  const admin = (await call('POST', '/api/admin/login', { password: 'adminpw' })).data.token;
  const st = await call('GET', '/api/admin/state', null, admin);
  assert.equal(st.data.storage.mode, 'yandex-object-storage');
  await call('POST', '/api/admin/approve-all', {}, admin);
  const sh = await call('POST', '/api/admin/shuffle', {}, admin);
  await call('POST', '/api/admin/wave-confirm', { n: 1 }, admin);
  assert.equal(sh.data.pairs.length, 3);
  const me = await call('GET', '/api/me', null, tokens[0]);
  assert.ok(me.data.assignment.recipient.address.startsWith('ПВЗ Ozon'));
  assert.equal((await call('GET', '/api/me', null, 'bad.token')).status, 401);
  // логин работает и после «холодного старта» (новый экземпляр читает базу из бакета)
  assert.equal((await call('POST', '/api/login', { login: '@cloud_user1', password: 'qwerty1' })).status, 200);
});

test('бот в режиме опроса: забирает сообщения у Telegram, отвечает и запоминает offset', async () => {
  // отдельный экземпляр модуля с токеном бота
  delete require.cache[require.resolve('../cloud/index.js')];
  process.env.TG_BOT_TOKEN = '123:abc';
  process.env.TG_BOT_USERNAME = 'kofesanta_bot';
  process.env.SITE_URL = 'https://santa.example';
  const { handler: h } = require('../cloud/index.js');
  const sent = [];
  let served = false;
  const s3fetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if (String(url).startsWith('https://api.telegram.org/')) {
      const method = String(url).split('/').pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (method === 'getUpdates') {
        const res = served ? [] : [{ update_id: 500, message: { chat: { id: 77, type: 'private' }, from: { id: 77, username: 'cloud_user1' }, text: '/start' } }];
        served = true;
        return { json: async () => ({ ok: true, result: body.offset > 500 ? [] : res }) };
      }
      sent.push({ method, body });
      return { json: async () => ({ ok: true, result: {} }) };
    }
    return s3fetch(url, opts);
  };
  const r = await h({ messages: [{ details: { payload: 'poll' } }] }, ctx);
  global.fetch = s3fetch;
  assert.equal(r.handled, 1);
  const hello = sent.find((x) => x.method === 'sendMessage' && x.body.chat_id === 77);
  assert.match(hello.body.text, /Привет, <b>Юзер1<\/b>/);
  const db = JSON.parse(store.get('/santa-test/data/db.json'));
  assert.equal(db.tgOffset, 501);
  assert.equal(db.users.find((u) => u.tg === 'cloud_user1').tgChatId, 77);
  delete process.env.TG_BOT_TOKEN;
});

test('режим ретранслятора: апдейты через /api/tg/relay, уведомления копятся в очереди /api/tg/outbox', async () => {
  delete require.cache[require.resolve('../cloud/index.js')];
  delete process.env.TG_BOT_TOKEN;
  process.env.TG_BOT_USERNAME = 'kofesanta_bot';
  process.env.TG_RELAY_SECRET = 'relay-secret';
  const { handler: h } = require('../cloud/index.js');
  const s3fetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).includes('api.telegram.org')) throw new Error('из облака в Telegram ходить нельзя');
    return s3fetch(url, opts);
  };
  const post = async (url, body, headers = {}) => {
    const r = await h({ httpMethod: 'POST', url, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: JSON.stringify(body), isBase64Encoded: false }, ctx);
    return { status: r.statusCode, data: JSON.parse(r.body) };
  };
  // чужой секрет и пустой вебхук не пускаем
  assert.equal((await post('/api/tg/relay', { update: {} }, { 'X-Relay-Secret': 'nope' })).status, 403);
  assert.equal((await post('/api/tg/webhook', { update_id: 1 })).status, 403);
  // /start через ретранслятор → ответ в out
  const r = await post('/api/tg/relay', { update: { update_id: 1, message: { chat: { id: 88, type: 'private' }, from: { id: 88, username: 'cloud_user2' }, text: '/start' } } }, { 'X-Relay-Secret': 'relay-secret' });
  assert.equal(r.status, 200);
  assert.match(r.data.out.find((o) => o.chat_id === 88).text, /Привет, <b>Юзер2<\/b>/);
  // действие на сайте → уведомление в очередь, а не в сеть
  const admin = (await post('/api/admin/login', { password: 'adminpw' })).data.token;
  const editor = '/api/admin/raffle/channel-post';
  const worker = '/api/tg/raffle-post';
  const auth = { Authorization: 'Bearer ' + admin };
  const relay = { 'X-Relay-Secret': 'relay-secret' };
  const draft = { channel: 'https://t.me/coffeemaniacs_channel', text: 'Текст <с картинки>',
    image: 'data:image/png;base64,iVBORw==', buttons: [{ kind: 'start', label: 'Участвовать' }] };
  assert.equal((await post(editor, draft)).status, 401);
  assert.equal((await post(editor, { ...draft, buttons: [{ kind: 'link', label: 'Ссылка', url: 'javascript:alert(1)' }] }, auth)).status, 400);
  const submissions = await Promise.all([post(editor, draft, auth), post(editor, draft, auth)]);
  assert.deepEqual(submissions.map((r) => r.status).sort(), [202, 409]);
  assert.equal((await post(worker, {}, { 'X-Relay-Secret': 'nope' })).status, 403);
  const claims = await Promise.all([post(worker, {}, relay), post(worker, {}, relay)]);
  const [claimed] = claims.map((r) => r.data.post).filter(Boolean);
  assert.equal(claims.filter((r) => r.data.post).length, 1);
  assert.equal(claimed.image.type, 'image/png');
  assert.deepEqual(claimed.buttons, [{ text: 'Участвовать', url: 'https://t.me/kofesanta_bot?start=raffle' }]);
  const url = 'https://t.me/coffeemaniacs_channel/7';
  assert.equal((await post(worker, { id: claimed.id, status: 'published', url }, relay)).status, 200);
  const status = await h({ httpMethod: 'GET', url: editor, headers: auth }, ctx);
  assert.deepEqual(JSON.parse(status.body).post, { id: claimed.id, channel: '@coffeemaniacs_channel', status: 'published', url });
  await post('/api/admin/broadcast', { text: 'Жеребьёвка завтра!', onlyParticipants: true }, { Authorization: 'Bearer ' + admin });
  let q = await post('/api/tg/outbox', {}, { 'X-Relay-Secret': 'relay-secret' });
  assert.ok(q.data.out.some((o) => o.chat_id === 88 && /Жеребьёвка завтра/.test(o.text)));
  q = await post('/api/tg/outbox', {}, { 'X-Relay-Secret': 'relay-secret' });
  assert.equal(q.data.out.length, 0, 'очередь очищается после выдачи');
  // кнопка «Спросить сейчас»: «Будете участвовать?» тем, кто без анкеты — через очередь
  await post('/api/register', { name: 'Без Анкеты', phone: '+79990001122', tg: 'cloud_noform', password: 'secret1', pdConsent: true });
  await post('/api/tg/relay', { update: { update_id: 2, message: { chat: { id: 89, type: 'private' }, from: { id: 89, username: 'cloud_noform' }, text: '/start' } } }, { 'X-Relay-Secret': 'relay-secret' });
  assert.equal((await post('/api/admin/ask-noform', {})).status, 401, 'только админ');
  const ask = await post('/api/admin/ask-noform', {}, { Authorization: 'Bearer ' + admin });
  assert.equal(ask.status, 200);
  assert.ok(ask.data.sent >= 1);
  q = await post('/api/tg/outbox', {}, { 'X-Relay-Secret': 'relay-secret' });
  const askMsg = q.data.out.find((o) => o.chat_id === 89);
  assert.match(askMsg.text, /Будете участвовать/);
  assert.equal(askMsg.reply_markup.inline_keyboard[0][0].callback_data, 'form');
  const st = (await h({ httpMethod: 'GET', url: '/api/admin/state', headers: { Authorization: 'Bearer ' + admin }, body: '', isBase64Encoded: false }, ctx));
  assert.match(JSON.parse(st.body).broadcasts[0].text, /Будете участвовать/, 'рассылка видна в «Отправленных»');

  const dbKey = '/santa-test/data/db.json';
  const previousDb = store.get(dbKey);
  const clockBeforeDailyReport = Date.now;
  try {
    const data = JSON.parse(previousDb);
    data.tgAdmins = [4242];
    store.set(dbKey, JSON.stringify(data));
    Date.now = () => Date.parse('2026-12-08T21:00:00+03:00');
    const path = '/api/admin/tg-daily-report';
    const dailyAuth = { Authorization: 'Bearer ' + (await post('/api/admin/login', { password: 'adminpw' })).data.token };
    assert.equal((await post(path, { enabled: true, chatId: 4242 })).status, 401);
    assert.equal((await post(path, { enabled: true, chatId: 4243 }, dailyAuth)).status, 409);
    const firstAt = Date.parse('2026-12-09T17:00:00+03:00');
    assert.equal((await post(path, { enabled: true, chatId: 4242 }, dailyAuth)).data.nextAt, firstAt);
    const tick = () => h({ messages: [{ details: { payload: 'tick' } }] }, ctx);
    assert.ok(!(await tick()).report, 'no late report on the activation day');
    Date.now = () => firstAt - 1000;
    assert.ok(!(await tick()).report);
    Date.now = () => firstAt;
    assert.equal((await Promise.all([tick(), tick()])).filter((result) => result.report).length, 1);
    const first = (await post('/api/tg/outbox', {}, relay)).data.out.filter((item) => item.text?.includes('Отчёт Тайного Санты'));
    assert.deepEqual(first.map((item) => item.chat_id), [4242]);
    const next = JSON.parse(store.get(dbKey));
    next.tgAdmins.push(4243);
    store.set(dbKey, JSON.stringify(next));
    Date.now = () => firstAt + 86400000;
    assert.ok((await tick()).report);
    const second = (await post('/api/tg/outbox', {}, relay)).data.out.filter((item) => item.text?.includes('Отчёт Тайного Санты'));
    assert.deepEqual(second.map((item) => item.chat_id), [4242]);
  } finally {
    Date.now = clockBeforeDailyReport;
    store.set(dbKey, previousDb);
  }
  try {
    const data = JSON.parse(previousDb);
    const sender = data.users.find((u) => u.tgChatId === 88);
    Object.assign(data.waves.find((wave) => wave.n === 1), { status: 'drawn', confirmedAt: Date.now() });
    data.pairs = [{ santaId: sender.id, recipientId: 'recipient', round: 1, status: 'assigned' }];
    data.tgAdmins = [4242];
    store.set(dbKey, JSON.stringify(data));
    const confirmReminder = () => post('/api/tg/relay', { update: { callback_query: {
      id: 'report-confirmation', from: { id: 4242 }, data: 'report:send:0',
      message: { chat: { id: 4242, type: 'private' }, text: '📣 Напоминания Тайного Санты', message_id: 804 },
    } } }, relay);
    const choices = await Promise.all([confirmReminder(), confirmReminder()]);
    assert.equal(choices.filter((choice) => choice.data.out.some((item) => item.method === 'editMessageText')).length, 1);
    assert.equal(choices.filter((choice) => /уже поставлены/.test(choice.data.out[0].text)).length, 1);
    assert.ok(choices.every((choice) => choice.data.out.every((item) => item.chat_id == null || item.chat_id === 4242)));
    const telegram = (await post('/api/tg/outbox', {}, relay)).data.out.filter((item) => item.chat_id === 88);
    assert.equal(telegram.length, 1);
    assert.match(telegram[0].text, /не отправлен 1 подарок/);
  } finally { store.set(dbKey, previousDb); }

  const realNow = Date.now;
  const deadline = Date.parse('2026-12-10T23:59:00+03:00');
  try {
    Date.now = () => deadline - 60000;
    const data = JSON.parse(previousDb);
    const winner = data.users.find((u) => u.tgChatId === 88);
    const secondWinner = data.users.find((u) => u.tgChatId === 77);
    winner.name = 'Анна Фамилия';
    secondWinner.name = 'Иван Фамилия';
    Object.assign(data.waves.find((w) => w.n === 1), { confirmedAt: deadline - 120000 });
    data.pairs.push({ santaId: winner.id, recipientId: 'recipient', round: 1, status: 'sent', sentAt: deadline - 120000 });
    data.pairs.push({ santaId: secondWinner.id, recipientId: 'recipient2', round: 1, status: 'sent', sentAt: deadline - 120000 });
    data.raffle = { entries: { [winner.id]: true, [secondWinner.id]: true }, tickets: [
      { uid: winner.id, round: 1, number: 42 }, { uid: secondWinner.id, round: 1, number: 57 },
    ], draw: null };
    data.tgAdmins = [4242];
    store.set(dbKey, JSON.stringify(data));
    const plannedAuth = { Authorization: 'Bearer ' + (await post('/api/admin/login', { password: 'adminpw' })).data.token };
    const resultsDraft = { ...draft, kind: 'results', buttons: [], text: '🎄 Итоги с картинкой\n\nСпасибо за участие!' };
    const open = (id, text = '/start raffle_results') => post('/api/tg/relay', { update: { message: { chat: { id, type: 'private' }, from: { id }, text } } }, relay);
    assert.match((await open(88)).data.out[0].text, /ещё не готовы/);
    assert.equal((await post(editor, resultsDraft, plannedAuth)).status, 409);
    assert.equal((await post(editor, { ...resultsDraft, schedule: true, drawCount: 3 }, plannedAuth)).status, 400);
    assert.equal((await post(editor, { ...resultsDraft, text: 'а'.repeat(1000), schedule: true, drawCount: 2 }, plannedAuth)).status, 400);
    const planned = (await post(editor, { ...resultsDraft, schedule: true, drawCount: 2, plannedAt: deadline }, plannedAuth)).data.post;
    assert.equal(planned.plannedAt, deadline);
    const newCaption = '🎄 Итоги с картинкой\n\nВот победители:\n{winners}\n\nВсем спасибо за участие!';
    const edit = { action: 'edit-caption', id: planned.id, previousPlannedAt: deadline, text: newCaption };
    assert.equal((await post(editor, edit)).status, 401);
    assert.equal((await post(editor, { ...edit, text: '{winners}\nЗаголовок' }, plannedAuth)).status, 400);
    assert.deepEqual((await post(editor, edit, plannedAuth)).data.post, planned);
    const reschedule = { action: 'reschedule', id: planned.id, previousPlannedAt: deadline, plannedAt: deadline + 60000 };
    assert.equal((await post(editor, reschedule)).status, 401);
    assert.equal((await post(editor, { ...reschedule, plannedAt: deadline - 60000 }, plannedAuth)).status, 400);
    assert.equal((await post(editor, { ...reschedule, plannedAt: deadline + 1 }, plannedAuth)).status, 400);
    assert.equal((await post(editor, reschedule, plannedAuth)).status, 200);
    assert.equal((await post(editor, reschedule, plannedAuth)).status, 409);
    const saved = await h({ httpMethod: 'GET', url: editor, headers: plannedAuth }, ctx);
    assert.deepEqual(JSON.parse(saved.body).post, { id: planned.id, channel: planned.channel, status: 'pending', plannedAt: deadline + 60000, drawCount: 2 });
    assert.equal((await post(worker, {}, relay)).data.post, null);

    Date.now = () => deadline;
    assert.equal((await post(worker, {}, relay)).data.post, null);
    assert.match((await open(88)).data.out[0].text, /ещё не готовы/);
    Date.now = () => deadline + 60000;
    assert.equal((await post(editor, { ...reschedule, previousPlannedAt: deadline + 60000, plannedAt: deadline + 120000 }, plannedAuth)).status, 409);
    const due = await Promise.all([post(worker, {}, relay), post(worker, {}, relay)]);
    const scheduledPosts = due.map((r) => r.data.post).filter(Boolean);
    assert.equal(scheduledPosts.length, 1);
    assert.deepEqual(scheduledPosts[0].buttons, [{ text: 'Проверить результаты', url: 'https://t.me/kofesanta_bot?start=raffle_results' }]);
    assert.equal(scheduledPosts[0].image.type, 'image/png');
    const caption = scheduledPosts[0].text;
    assert.match(caption, /^🎄 Итоги с картинкой\n\nВот победители:\n1\. (?:Анна №42 — @cloud_user2\n2\. Иван №57 — @cloud_user1|Иван №57 — @cloud_user1\n2\. Анна №42 — @cloud_user2)\n\nВсем спасибо за участие!$/);
    const [bold, ...links] = scheduledPosts[0].captionEntities;
    assert.deepEqual(bold, { type: 'bold', offset: 0, length: '🎄 Итоги с картинкой'.length });
    assert.equal(links.length, 2);
    for (const link of links) {
      assert.equal(link.type, 'text_link');
      const handle = caption.slice(link.offset, link.offset + link.length);
      assert.equal(link.url, 'https://t.me/' + handle.slice(1));
    }
    const { publishRafflePost } = require('../cloud/raffle-post.js');
    let photoRequest;
    await publishRafflePost(async (requestUrl, request) => {
      if (requestUrl.endsWith('/getChat')) return { json: async () => ({ ok: true, result: { id: -1001, type: 'channel' } }) };
      assert.match(requestUrl, /\/sendPhoto$/);
      photoRequest = request.body;
      return { json: async () => ({ ok: true, result: { message_id: 7 } }) };
    }, 'test', scheduledPosts[0]);
    assert.equal(photoRequest.get('caption'), scheduledPosts[0].text);
    assert.deepEqual(JSON.parse(photoRequest.get('caption_entities')), scheduledPosts[0].captionEntities);
    await post(worker, { id: scheduledPosts[0].id, status: 'published', url }, relay);
    const published = await h({ httpMethod: 'GET', url: editor, headers: plannedAuth }, ctx);
    assert.deepEqual(JSON.parse(published.body).post, { id: planned.id, channel: planned.channel, status: 'published', url, plannedAt: deadline + 60000, drawCount: 2 });
    await post('/api/tg/outbox', {}, relay);
    const guest = (await open(90)).data.out;
    assert.equal(guest.length, 1);
    assert.match(guest[0].text, /Розыгрыш уже проведён/);
    assert.deepEqual(guest[0].text.split('\n').slice(1).sort(), ['№42 — Анна', '№57 — Иван']);
    assert.deepEqual(guest[0].reply_markup.inline_keyboard.flat().map((button) => button.url || button.callback_data).sort(),
      ['https://t.me/cloud_user1', 'https://t.me/cloud_user2', 'support:more']);
    const winnerMessages = (await open(88, '🎁 Розыгрыш')).data.out;
    assert.equal(winnerMessages[0].text, guest[0].text);
    assert.equal(winnerMessages[1].reply_markup.inline_keyboard[0][0].callback_data, 'raffle:prize');
    const prize = (id) => post('/api/tg/relay', { update: { callback_query: {
      id: 'prize', from: { id }, data: 'raffle:prize', message: { message_id: 515, chat: { id, type: 'private' } },
    } } }, relay);
    assert.match((await prize(90)).data.out[0].text, /доступна победителям/);
    const requests = await Promise.all([prize(88), prize(88)]);
    assert.ok(requests.some((r) => /Заявка отправлена/.test(r.data.out[0].text)));
    assert.ok(requests.some((r) => /уже получили/.test(r.data.out[0].text)));
    const queued = (await post('/api/tg/outbox', {}, relay)).data.out;
    assert.equal(queued.filter((message) => message.chat_id === 4242 && /№42/.test(message.text)).length, 1);
    assert.equal(queued.find((message) => message.chat_id === 4242 && /№42/.test(message.text))
      .reply_markup.inline_keyboard[0][0].url, 'https://t.me/cloud_user2');
    assert.equal((await open(88)).data.out[1].reply_markup, undefined);
    const afterDraw = JSON.parse(store.get(dbKey));
    afterDraw.users.find((u) => u.id === winner.id).tg = 'tg88';
    afterDraw.raffle.tickets = afterDraw.raffle.tickets.filter((t) => t.uid !== winner.id);
    store.set(dbKey, JSON.stringify(afterDraw));
    const adminButtons = (await open(4242, '🎁 Розыгрыш')).data.out[0].reply_markup.inline_keyboard.flat();
    assert.ok(adminButtons.some((button) => button.callback_data === `adm:usermsg:${winner.id}`));
    const staleClaim = await post('/api/tg/relay', { update: { callback_query: {
      id: 'old-claim', from: { id: 88 }, data: 'raffle:claim', message: { message_id: 515, chat: { id: 88, type: 'private' } },
    } } }, relay);
    assert.ok(staleClaim.data.out.some((message) => /Розыгрыш уже проведён/.test(message.text)));
    assert.deepEqual(JSON.parse(store.get(dbKey)).raffle.tickets, afterDraw.raffle.tickets);
  } finally {
    Date.now = realNow;
    store.set(dbKey, previousDb);
  }
  global.fetch = s3fetch;
  delete process.env.TG_RELAY_SECRET;
});

test('слежение за страницей: при 200 один раз пишем только админам; пробное — тоже админам', async () => {
  delete require.cache[require.resolve('../cloud/index.js')];
  process.env.TG_BOT_USERNAME = 'kofesanta_bot';
  process.env.TG_RELAY_SECRET = 'relay-secret';
  const { handler: h } = require('../cloud/index.js');
  const post = async (url, body, headers = { 'X-Relay-Secret': 'relay-secret' }) => {
    const r = await h({ httpMethod: 'POST', url, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: JSON.stringify(body), isBase64Encoded: false }, ctx);
    return { status: r.statusCode, data: JSON.parse(r.body) };
  };
  // делаем админа через бота
  await post('/api/tg/relay', { update: { update_id: 2, message: { chat: { id: 4242, type: 'private' }, from: { id: 4242 }, text: '/admin adminpw' } } });
  const w = { key: 'tastycoffee-advent-2027', title: 'Адвент-календарь Tasty Coffee 2027', url: 'https://shop.tastycoffee.ru/coffee/advent-music-calendar-2027' };
  let shopStatus = 404;
  let shopUrl = 'https://shop.tastycoffee.ru/coffee/advent-music-calendar-2027';
  let shopHtml = '<title>Страница не найдена</title>';
  const s3fetch = global.fetch;
  global.fetch = async (url, opts) => (String(url).startsWith('https://shop.tastycoffee.ru/')
    ? { status: shopStatus, url: shopUrl, text: async () => shopHtml } : s3fetch(url, opts));
  assert.equal((await post('/api/tg/watch', { key: 'evil', url: 'http://169.254.169.254/' })).status, 404, 'чужие адреса не проверяем');
  assert.equal((await post('/api/tg/watch', Object.assign({ status: 200 }, w), { 'X-Relay-Secret': 'nope' })).status, 403);
  const t = await post('/api/tg/watch', Object.assign({ test: true }, w));
  assert.equal(t.data.admins, 1);
  assert.deepEqual(t.data.out.map((o) => o.chat_id), [4242]);
  assert.match(t.data.out[0].text, /Пробное сообщение/);
  let r = await post('/api/tg/watch', { key: w.key });
  assert.equal(r.data.out.length, 0);
  assert.equal(r.data.done, false);
  assert.equal(r.data.status, 404);
  // «мягкий 404»: код 200, но это общая страница магазина — не считается
  shopStatus = 200; shopUrl = 'https://shop.tastycoffee.ru/'; shopHtml = '<title>Tasty Coffee — магазин</title>';
  r = await post('/api/tg/watch', { key: w.key });
  assert.equal(r.data.out.length, 0, 'редирект на главную — не появление товара');
  // пробная проверка ничего не отмечает
  shopUrl = 'https://shop.tastycoffee.ru/coffee/advent-music-calendar-2027'; shopHtml = '<title>Адвент-календарь Music 2027 — Tasty Coffee</title>';
  r = await post('/api/tg/watch', { key: w.key, dry: true });
  assert.equal(r.data.found, true);
  assert.equal(r.data.out, undefined);
  r = await post('/api/tg/watch', { key: w.key });
  assert.equal(r.data.queued, 1);
  const q = await post('/api/tg/outbox', {});
  const msgs = q.data.out.filter((o) => /появился/.test(o.text));
  assert.deepEqual(msgs.map((o) => o.chat_id), [4242], 'только админам, не участникам');
  assert.match(msgs[0].text, /Адвент-календарь Tasty Coffee 2027 появился/);
  r = await post('/api/tg/watch', { key: w.key });
  assert.equal(r.data.out.length, 0, 'второй раз не шлём');
  assert.equal(r.data.done, true);
  assert.equal((await post('/api/tg/watch', { key: w.key, reset: true })).data.reset, true);
  // второй адрес (секретный адвент) отслеживается отдельно
  // секретный адвент: ждём старта продаж, а не появления страницы
  const nuxt = (archived, price) => `<title>ADVENT SECRET CALENDAR 2027 — Tasty Coffee</title><script type="application/json" id="__NUXT_DATA__">${JSON.stringify(
    [{ id: 1, name: 2, slug: 3, price: 4, is_archive: 5 }, 2809, 'ADVENT SECRET CALENDAR 2027', '/coffee/advent-secret-calendar-2027', price, archived])}</script>`
    + (archived ? '<button>Узнать о старте продаж</button>' : '<button>В корзину</button>');
  const sk = 'tastycoffee-advent-secret-2027-sale';
  shopUrl = 'https://shop.tastycoffee.ru/coffee/advent-secret-calendar-2027'; shopHtml = nuxt(true, 10000);
  r = await post('/api/tg/watch', { key: sk });
  assert.equal(r.data.done, false, 'страница есть, но продаж ещё нет — молчим');
  shopHtml = '<title>ADVENT SECRET CALENDAR 2027</title>';
  r = await post('/api/tg/watch', { key: sk });
  assert.equal(r.data.done, false, 'нет данных о товаре — не считаем стартом продаж');
  shopHtml = nuxt(false, 2990);
  r = await post('/api/tg/watch', { key: sk, dry: true });
  assert.equal(r.data.found, true, 'в продаже');
  assert.equal(r.data.product.price, 2990);
  r = await post('/api/tg/watch', { key: sk });
  assert.equal(r.data.queued, 1);
  const q2 = await post('/api/tg/outbox', {});
  const sale = q2.data.out.filter((o) => /старт продаж/.test(o.text));
  assert.equal(sale.length, 1);
  assert.match(sale[0].text, /Цена: 2990 ₽/);
  global.fetch = s3fetch;
  delete process.env.TG_RELAY_SECRET;
});
