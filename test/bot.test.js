'use strict';
// Сценарии Telegram-бота без настоящего Telegram: проверяем, что он отвечает и что меняется в базе.
const test = require('node:test');
const assert = require('node:assert');
const core = require('../public/js/core.js');
const { createBot } = require('../cloud/bot.js');

let clock = Date.parse('2026-11-20T12:00:00+03:00');
const ctx = {
  now: () => clock,
  hash: (p) => 'h:' + p,
  verify: (p, h) => h === 'h:' + p,
  issueToken: (p) => JSON.stringify(p),
  checkAdmin: (p) => p === 'adminpw',
};
const bot = createBot({ core, secret: 's3cret', siteUrl: 'https://santa.example', username: 'kofesanta_bot' });

let upd = 0;
const msg = (db, chatId, text, from = {}) => bot.handleUpdate(db, ctx, { update_id: ++upd, message: { chat: { id: chatId, type: 'private' }, from: Object.assign({ id: chatId }, from), text } });
const contact = (db, chatId, phone) => bot.handleUpdate(db, ctx, { update_id: ++upd, message: { chat: { id: chatId, type: 'private' }, from: { id: chatId }, contact: { phone_number: phone } } });
const press = (db, chatId, data, from = {}, message = {}) => bot.handleUpdate(db, ctx, { update_id: ++upd, callback_query: { id: 'cb' + upd, data, from: Object.assign({ id: chatId }, from), message: { ...message, chat: { id: chatId, type: 'private' } } } });
const texts = (r) => r.out.filter((o) => o.text).map((o) => o.text).join('\n---\n');
const site = (db, method, path, body, as) => core.handle(db, Object.assign({}, ctx, as), method, path, body).data;

test('задержки: предпросмотр, персональные сообщения и обновление нужной волны после отправки', () => {
  const db = core.emptyDb();
  const now = Date.parse('2026-12-16T00:01:00+03:00');
  const local = { ...ctx, now: () => now };
  db.tgAdmins = [900];
  db.users = [{ id: 'alice', name: 'Алиса', tg: 'alice', tgChatId: 901 }, { id: 'bob', name: 'Борис', tg: 'boris', tgChatId: 902 }];
  db.waves = [1, 3].map((n) => ({ n, status: 'drawn', confirmedAt: now - 7 * core.DAY, end: '2026-12-15T23:59:00+03:00' }));
  db.pairs = [1, 3].map((round) => ({ round, santaId: 'alice', recipientId: 'bob', status: 'assigned' }));
  const message = (id, text) => bot.handleUpdate(db, local, { message: { chat: { id, type: 'private' }, from: { id }, text } }).out;
  const click = (id, data) => bot.handleUpdate(db, local, { callback_query: { id: '1', from: { id }, data,
    message: { chat: { id, type: 'private' }, message_id: 50 } } }).out;
  const callback = (out, pattern) => out.flatMap((m) => (m.reply_markup?.inline_keyboard || []).flat())
    .find((button) => pattern.test(button.text)).callback_data;
  const first = bot.runSeasonReview(db, local);
  assert.equal(first[0].chat_id, 900);
  const contacts = click(900, callback(first, /Связаться с отправителем/));
  const contact = click(900, callback(contacts, /волна 3/));
  const contactButtons = contact.at(-1).reply_markup.inline_keyboard.flat();
  assert.ok(contactButtons.some((button) => button.url === 'https://t.me/alice'));
  assert.ok(contactButtons.some((button) => /исключить вас/.test(button.copy_text?.text || '')));
  assert.equal(db.notifications.length, 0);
  assert.equal(bot.runSeasonReview(db, local).length, 0);
  assert.match(click(901, 'fu:list:0')[0].text, /только организаторам/);
  const list = message(900, '/start followups');
  const open = callback(list, /волна 3/);
  const prompt = click(900, callback(click(900, open), /Указать дату/));
  assert.match(prompt.at(-1).text, /ДД.ММ.ГГГГ/);
  assert.match(message(900, '31.02.2027').at(-1).text, /не раньше|дату/);
  const preview = message(900, '17.12.2026');
  assert.match(preview.at(-1).text, /Отправителю.*@alice[\s\S]*Получателю.*@boris[\s\S]*17 декабря/);
  assert.equal(db.notifications.length, 0);
  const save = callback(preview, /Сохранить и отправить/);
  assert.match(click(900, save)[0].text, /Статус сохранён/);
  assert.equal(db.notifications.length, 2);
  assert.equal(bot.pushNotifications(db, db.notifications, null).find((m) => m.chat_id === 901).reply_markup.inline_keyboard[0][0].callback_data, 'sentw:3');
  click(900, save);
  assert.equal(db.notifications.length, 2);
  click(901, 'sentw:3');
  click(901, 'sentconfirm:3');
  const persisted = core.ensure(JSON.parse(JSON.stringify(db)));
  const reviewed = core.shipmentFollowupRows(persisted).find((row) => row.round === 3);
  assert.equal(reviewed.progress, 'sent');
  assert.equal(reviewed.date, '2026-12-17');
  assert.equal(persisted.pairs.find((p) => p.round === 1).status, 'assigned');
  assert.equal(core.seasonRecap(persisted, now).sent, 1);
  assert.equal(core.seasonRecap(persisted, now).inTransit, 1);
  assert.equal(core.seasonThanksTargets(persisted).length, 0);
  assert.match(core.shipmentFollowupText(local, 'investigating').sender, /Подскажите, пожалуйста, что сейчас с посылкой/);
  assert.match(core.shipmentFollowupText(local, 'replacement').sender, /не выйдете на связь.*исключить вас/);
  assert.throws(() => core.saveShipmentFollowup(persisted, local, reviewed.key, 'delivery'), /уже в пути/);
});

test('регистрация и анкета прямо в боте', () => {
  const db = core.emptyDb();
  let r = msg(db, 100, '/start', { username: 'New_Guy' });
  assert.match(texts(r), /Не нашёл на сайте аккаунт с ником @new_guy/);
  r = press(db, 100, 'reg', { username: 'New_Guy' });
  assert.match(texts(r), /Как вас зовут/);
  msg(db, 100, 'Петя');
  r = contact(db, 100, '+7 (911) 222-33-44');
  assert.match(texts(r), /согласие на обработку персональных данных/);
  r = msg(db, 100, 'да');
  assert.match(texts(r), /нажмите кнопку/);
  assert.equal(db.users.length, 0, 'без кнопки согласия аккаунт не создаётся');
  r = press(db, 100, 'consent', { username: 'New_Guy' });
  assert.match(texts(r), /Аккаунт создан[\s\S]*@new_guy[\s\S]*пароль/);
  const u = db.users[0];
  assert.equal(u.tg, 'new_guy');
  assert.equal(u.phone, '+79112223344');
  assert.equal(u.tgChatId, 100);
  assert.ok(u.pdConsentAt);
  // анкета
  assert.match(texts(r), /ФИО получателя/);
  r = msg(db, 100, 'Петров Пётр Петрович');
  assert.match(texts(r), /пункта выдачи Ozon/);
  msg(db, 100, 'Москва, Ленина 5, кв. 7');
  r = press(db, 100, 'skip');
  r = press(db, 100, 'prefs:coffee');
  r = press(db, 100, 'skip');
  r = press(db, 100, 'agree');
  assert.match(texts(r), /только адрес пункта выдачи/i);
  assert.match(texts(r), /пункта выдачи Ozon/); // вернулись к шагу адреса
  msg(db, 100, 'ПВЗ Ozon, Москва, Тверская 7');
  press(db, 100, 'skip');
  press(db, 100, 'prefs:noncoffee');
  msg(db, 100, 'аллергия на инфьюзы');
  r = press(db, 100, 'agree');
  assert.match(texts(r), /Анкета сохранена[\s\S]*одобрена/); // модерация по умолчанию выключена
  const p = db.participations[u.id];
  assert.equal(p.address, 'ПВЗ Ozon, Москва, Тверская 7');
  assert.equal(p.prefs, 'noncoffee');
  assert.equal(p.notes, 'аллергия на инфьюзы');
  assert.equal(p.moderation, 'approved');
});

test('привязка: по нику автоматически и по ссылке из личного кабинета; админ и модерация кнопками', () => {
  const db = core.emptyDb();
  db.settings.moderation = true;
  const a = site(db, 'POST', '/api/register', { name: 'Аня', phone: '+79000000001', tg: 'anya_v60', password: 'qwerty1', pdConsent: true });
  const b = site(db, 'POST', '/api/register', { name: 'Боря', phone: '+79000000002', tg: 'borya_site', password: 'qwerty1', pdConsent: true });
  // по нику
  let r = msg(db, 201, '/start', { username: 'Anya_V60' });
  assert.match(texts(r), /Привет, <b>Аня<\/b>! ☕[\s\S]*Напомню, когда начнётся жеребьёвка/);
  assert.equal(db.users.find((u) => u.id === a.user.id).tgChatId, 201);
  // по ссылке из ЛК (ник в телеге другой)
  const url = bot.linkUrl(b.user.id);
  assert.match(url, /^https:\/\/t\.me\/kofesanta_bot\?start=[A-Za-z0-9_-]+$/);
  assert.ok(url.split('start=')[1].length <= 64);
  r = msg(db, 202, '/start ' + url.split('start=')[1], { username: 'other_nick' });
  assert.match(texts(r), /Привет, <b>Боря<\/b>/);
  assert.equal(db.users.find((u) => u.id === b.user.id).tgChatId, 202);
  // поддельная ссылка не работает
  r = msg(db, 203, '/start ' + b.user.id + '_forged', { username: 'hacker' });
  assert.match(texts(r), /Не нашёл/);
  // админ
  assert.match(texts(msg(db, 999, '/admin wrong')), /Неверный/);
  assert.match(texts(msg(db, 999, '/admin adminpw')), /вы админ/);
  // новая анкета → админу с кнопками
  const n0 = db.notifications.length;
  site(db, 'POST', '/api/participate', { fullName: 'Анна Смирнова', address: 'ПВЗ Ozon 1', agree: true }, { userId: a.user.id });
  const pushed = bot.pushNotifications(db, db.notifications.slice(n0), null);
  const toAdmin = pushed.find((o) => o.chat_id === 999);
  assert.match(toAdmin.text, /Новая анкета на модерации[\s\S]*@anya_v60/);
  assert.equal(toAdmin.reply_markup.inline_keyboard[0][0].callback_data, `mod:approved:${a.user.id}`);
  assert.ok(pushed.find((o) => o.chat_id === 201), 'участнику тоже приходит уведомление');
  // не-админ не может модерировать
  press(db, 201, `mod:approved:${a.user.id}`);
  assert.equal(db.participations[a.user.id].moderation, 'pending');
  r = press(db, 999, `mod:approved:${a.user.id}`);
  assert.match(texts(r), /Одобрено: @anya_v60/);
  assert.equal(db.participations[a.user.id].moderation, 'approved');
});

function drawnDb() {
  const db = core.emptyDb();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const r = site(db, 'POST', '/api/register', { name: 'Юзер' + i, phone: '+7955000000' + i, tg: 'santa_user' + i, password: 'qwerty1', pdConsent: true });
    site(db, 'POST', '/api/participate', { fullName: 'Юзер Санта ' + i, address: 'ПВЗ Ozon ' + i, agree: true, wishes: 'дрипы' }, { userId: r.user.id });
    ids.push(r.user.id);
    msg(db, 300 + i, '/start', { username: 'santa_user' + i });
  }
  msg(db, 999, '/admin adminpw');
  site(db, 'POST', '/api/admin/approve-all', {}, { isAdmin: true });
  const n0 = db.notifications.length;
  site(db, 'POST', '/api/admin/shuffle', {}, { isAdmin: true });
  site(db, 'POST', '/api/admin/wave-confirm', { n: 1 }, { isAdmin: true });
  return { db, ids, n0 };
}

test('отчёт организатора считает подарки и долг отдельно по подтверждённым волнам', () => {
  const { db, ids } = drawnDb();
  const first = db.pairs.find((pair) => pair.santaId === ids[0]);
  db.pairs.find((pair) => pair.santaId === ids[1]).status = 'sent';
  db.pairs.find((pair) => pair.santaId === ids[2]).status = 'received';
  db.waves.push({ ...db.waves[0], n: 2 }, { ...db.waves[0], n: 3, confirmedAt: null, status: 'drawing' });
  db.pairs.push({ ...first, round: 2, failed: true }, { ...first, round: 3 });
  const state = site(db, 'GET', '/api/admin/state', null, { isAdmin: true });
  assert.deepEqual(state.giftProgress, { drawn: 4, noAck: 2, notSent: 2, sent: 2, received: 1 });
  assert.equal(state.stats.participants, 3);
  assert.equal(state.waves[2].giftProgress.drawn, 0);

  const report = msg(db, 999, '/report');
  assert.equal(report.out.length, 1);
  assert.match(texts(report), /Всего участников: 3\nУчастий в жеребьёвках: 4\nДолжны отправить: 2\nОтправили: 2 · Получили: 1/);
  const lists = [...texts(report).matchAll(/<blockquote expandable>([\s\S]*?)<\/blockquote>/g)].map((match) => match[1]);
  assert.deepEqual(lists, Array(2).fill('@santa_user0 · волна 1\n@santa_user0 · волна 2'));
  assert.match(texts(press(db, 999, 'report:0')), /Должны отправить: 2/);
  assert.match(texts(msg(db, 300, '/report')), /^Отчёт доступен организаторам\.$/);
  assert.doesNotMatch(texts(press(db, 300, 'report:0')), /santa_user0/);
});

test('длинный отчёт листается в одном сообщении и сохраняет строки', () => {
  const { db, ids } = drawnDb();
  for (let i = 0; i < 180; i++) {
    const uid = 'report-user-' + i;
    db.users.push({ id: uid, name: 'Участник', tg: 'example_long_username_' + i });
    db.pairs.push({ santaId: uid, recipientId: ids[0], round: 1, status: 'assigned' });
  }
  const report = msg(db, 999, '/report').out[0];
  assert.ok(report.text.length < 4096);
  const next = report.reply_markup.inline_keyboard[0].find((button) => button.text === 'Далее →');
  assert.equal(next.callback_data, 'report:1');
  const edited = press(db, 999, next.callback_data, {}, { message_id: 559, text: '📋 Отчёт Тайного Санты' })
    .out.find((item) => item.method === 'editMessageText');
  assert.equal(edited.message_id, 559);
  assert.ok(edited.text.length < 4096);
  assert.match(edited.text, /<blockquote expandable>/);
});

test('кнопка отчёта после подтверждения ставит одно напоминание на участника, а не на волну', () => {
  const { db, ids } = drawnDb();
  const first = db.pairs.find((pair) => pair.santaId === ids[0]);
  const third = db.pairs.find((pair) => pair.santaId === ids[2]);
  third.status = 'received';
  db.waves.push({ ...db.waves[0], n: 2 }, { ...db.waves[0], n: 3 });
  db.pairs.push({ ...first, round: 2 }, { ...first, round: 3 }, { ...third, round: 3, status: 'assigned', failed: true });
  db.users.find((user) => user.id === ids[1]).tgChatId = null;
  const message = { message_id: 560, text: '📋 Отчёт Тайного Санты' };
  const report = msg(db, 999, '/report').out[0];
  assert.ok(report.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === 'report:remind:0'));
  const before = db.notifications.length;
  const preview = press(db, 999, 'report:remind:0', {}, message);
  assert.match(texts(preview), /Участников: 2\. В Telegram: 1\. Только в личном кабинете: 1/);
  assert.equal(db.notifications.length, before);
  const confirmation = { ...message, text: '📣 Напоминания Тайного Санты' };
  press(db, 300, 'report:send:0', {}, confirmation);
  assert.equal(db.notifications.length, before);
  const sent = press(db, 999, 'report:send:0', {}, confirmation);
  assert.match(texts(sent), /Напоминания поставлены в очередь/);
  assert.equal(sent.out.find((item) => item.method === 'editMessageText').message_id, message.message_id);
  const notifications = db.notifications.slice(before);
  assert.equal(notifications.length, 2);
  assert.match(notifications.find((notice) => notice.userId === ids[0]).text, /не отправлено 3 подарка/);
  assert.match(notifications.find((notice) => notice.userId === ids[1]).text, /не отправлен 1 подарок/);
  const telegram = bot.pushNotifications(db, notifications, ids[0]);
  assert.equal(telegram.length, 1);
  assert.equal(telegram[0].chat_id, 300);
  assert.equal(telegram[0].reply_markup.inline_keyboard[0][0].callback_data, 'sent');
  press(db, 999, 'report:send:0', {}, confirmation);
  assert.equal(db.notifications.length, before + 2);
});

test('после жеребьёвки: уведомление с кнопкой «Узнать кому», отправка и «Вам подарок от Деда Мороза»', () => {
  const { db, ids, n0 } = drawnDb();
  const pushed = bot.pushNotifications(db, db.notifications.slice(n0), null);
  const m = pushed.find((o) => o.chat_id === 300);
  assert.match(m.text, /Жеребьёвка проведена/);
  assert.equal(m.reply_markup.inline_keyboard[0][0].callback_data, 'whom');
  let r = press(db, 300, 'whom');
  const pair = db.pairs.find((p) => p.santaId === ids[0]);
  const rec = db.users.find((u) => u.id === pair.recipientId);
  assert.match(texts(r), /Вы — Тайный Санта[\s\S]*ПВЗ Ozon/);
  assert.ok(!texts(r).includes('@' + rec.tg) && !texts(r).includes(rec.name + '</b>'), 'имя и ник получателя не показываем');
  // отправил с трек-номером
  press(db, 300, 'sentw:1', {}, { message_id: 71, reply_markup: r.out.find((o) => o.reply_markup?.inline_keyboard)?.reply_markup });
  const n1 = db.notifications.length;
  r = msg(db, 300, 'TRACK-777');
  assert.match(texts(r), /подарок отправлен/i);
  assert.equal(pair.status, 'sent');
  assert.equal(pair.track, 'TRACK-777');
  assert.ok(r.out.some((o) => o.method === 'editMessageReplyMarkup' && o.message_id === 71
    && o.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'giftstatus:s:1')));
  const toRec = bot.pushNotifications(db, db.notifications.slice(n1), r.actingUid).find((o) => o.chat_id === rec.tgChatId);
  assert.match(toRec.text, /Вам подарок от Деда Мороза/);
  assert.equal(toRec.reply_markup.inline_keyboard[0][0].callback_data, 'received:1');
  r = press(db, rec.tgChatId, 'received:1', {}, { message_id: 72, reply_markup: toRec.reply_markup });
  assert.match(texts(r), /подарок отмечен как полученный/);
  assert.ok(r.out.some((o) => o.method === 'editMessageReplyMarkup' && o.message_id === 72
    && o.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'giftstatus:r:1')));
  assert.equal(pair.status, 'received');
  const receivedMenu = msg(db, rec.tgChatId, '🎉 Я получил подарок').out[0];
  assert.deepEqual(receivedMenu.reply_markup.inline_keyboard.flat().map((button) => button.text), ['Первая волна — получено', '← Назад']);
});

test('напоминания: старт отправки, за 7/5/3/2 дня, последний день + админу, просрочка', () => {
  const { db, ids } = drawnDb();
  const at = (iso) => { clock = Date.parse(iso); return bot.runReminders(db, ctx); };
  assert.equal(at('2026-11-25T12:00:00+03:00').length, 0, 'до старта тишина');
  let out = at('2026-12-01T12:00:00+03:00');
  assert.equal(out.filter((o) => /Пора отправлять подарки/.test(o.text)).length, 3);
  assert.equal(at('2026-12-01T18:00:00+03:00').length, 0, 'одно и то же напоминание дважды не шлём');
  // один отправил — ему больше не напоминаем
  site(db, 'POST', '/api/sent', {}, { userId: ids[0] });
  out = at('2026-12-03T12:00:00+03:00');
  assert.equal(out.length, 2);
  assert.match(out[0].text, /неделя/);
  assert.match(at('2026-12-05T12:00:00+03:00')[0].text, /осталось <b>5 дней<\/b>/);
  assert.equal(at('2026-12-06T12:00:00+03:00').length, 0, 'за 4 дня не напоминаем');
  assert.match(at('2026-12-07T12:00:00+03:00')[0].text, /осталось <b>3 дня<\/b>/);
  assert.match(at('2026-12-08T12:00:00+03:00')[0].text, /осталось <b>2 дня<\/b>/);
  out = at('2026-12-10T12:00:00+03:00');
  const user = out.filter((o) => o.chat_id !== 999);
  const admin = out.filter((o) => o.chat_id === 999);
  assert.equal(user.length, 2);
  assert.match(user[0].text, /последний день[\s\S]*чёрный список/);
  assert.equal(admin.length, 2);
  assert.match(admin[0].text, /последний день[\s\S]*@santa_user/);
  out = at('2026-12-11T12:00:00+03:00');
  assert.equal(out.length, 2);
  assert.ok(out.every((o) => o.chat_id === 999 && /Срок отправки прошёл/.test(o.text)));
  clock = Date.parse('2026-11-20T12:00:00+03:00');
});

test('переключатель модерации: по умолчанию выключена, кнопка в боте у админа, при выключении ожидающие одобряются', () => {
  const db = core.emptyDb();
  msg(db, 999, '/admin adminpw');
  // выключена: анкета сразу в игре, админу — сообщение с кнопкой «Отклонить»
  const a = site(db, 'POST', '/api/register', { name: 'Ира', phone: '+79000000071', tg: 'ira_auto', password: 'qwerty1', pdConsent: true });
  let n0 = db.notifications.length;
  site(db, 'POST', '/api/participate', { fullName: 'Ира Авто', address: 'ПВЗ Ozon, Казань', agree: true }, { userId: a.user.id });
  assert.equal(db.participations[a.user.id].moderation, 'approved');
  let pushed = bot.pushNotifications(db, db.notifications.slice(n0), null);
  const info = pushed.find((o) => o.chat_id === 999);
  assert.match(info.text, /Новая анкета.*модерация выключена/);
  assert.equal(info.reply_markup.inline_keyboard[0][0].callback_data, `mod:rejected:${a.user.id}`);
  // кнопка «🛡 Модерация» у админа и включение
  let r = msg(db, 999, '🛡 Модерация');
  assert.match(texts(r), /Модерация анкет: ВЫКЛЮЧЕНА/);
  assert.match(texts(msg(db, 5, '🛡 Модерация')), /не знаю, кто вы|Привет|Зарегистр/i, 'не-админу панель не показываем');
  r = press(db, 999, 'modset:on');
  assert.match(texts(r), /ВКЛЮЧЕНА/);
  assert.equal(db.settings.moderation, true);
  const b = site(db, 'POST', '/api/register', { name: 'Олег', phone: '+79000000072', tg: 'oleg_mod', password: 'qwerty1', pdConsent: true });
  site(db, 'POST', '/api/participate', { fullName: 'Олег Мод', address: 'ПВЗ Ozon, Казань', agree: true }, { userId: b.user.id });
  assert.equal(db.participations[b.user.id].moderation, 'pending');
  // выключаем — ожидающий одобряется
  r = press(db, 999, 'modset:off');
  assert.match(texts(r), /ВЫКЛЮЧЕНА/);
  assert.equal(db.participations[b.user.id].moderation, 'approved');
  assert.ok(db.notifications.some((x) => x.userId === '@admins' && /Модерация ВЫКЛЮЧЕНА[\s\S]*Одобрено ожидавших: 1/.test(x.text)));
});

test('«Кому я дарю» в боте: сначала пожелания, ФИО/ПВЗ/телефон/ник — под спойлером', () => {
  const core = require('../public/js/core.js');
  const { createBot } = require('../cloud/bot.js');
  const bot = createBot({ core, secret: 's', siteUrl: 'https://x', username: 'b' });
  const ctx = { now: () => Date.now(), hash: (p) => 'h:' + p, verify: (p, h) => h === 'h:' + p, issueToken: (p) => JSON.stringify(p) };
  const call = (db, m, p, b, as) => core.handle(db, Object.assign({}, ctx, as), m, p, b).data;
  const db = core.emptyDb();
  const ids = [0, 1].map((i) => {
    const r = call(db, 'POST', '/api/register', { name: 'S' + i, phone: '+7955400000' + i, tg: 'spoil_' + i, password: 'qwerty1', pdConsent: true });
    call(db, 'POST', '/api/participate', { fullName: 'Секретов Секрет ' + i, address: 'ПВЗ Ozon, Казань ' + i, wishes: 'дрипы ' + i, agree: true }, { userId: r.user.id });
    return r.user.id;
  });
  core.handle(db, Object.assign({}, ctx, { isAdmin: true }), 'POST', '/api/admin/shuffle', {});
  core.handle(db, Object.assign({}, ctx, { isAdmin: true }), 'POST', '/api/admin/wave-confirm', { n: 1 });
  db.users[0].tgChatId = 901;
  const r = bot.handleUpdate(db, ctx, { update_id: 1, callback_query: { id: 'c', data: 'whom', from: { id: 901 }, message: { chat: { id: 901, type: 'private' } } } });
  const t = r.out.map((o) => o.text).join('\n');
  assert.ok(t.indexOf('дрипы 1') < t.indexOf('ПВЗ Ozon, Казань 1'), 'пожелания выше данных');
  assert.match(t, /<tg-spoiler>ПВЗ Ozon, Казань 1<\/tg-spoiler>/);
  assert.match(t, /<tg-spoiler>\+79554000001<\/tg-spoiler>/);
  assert.ok(!t.includes('Секретов') && !t.includes('@spoil_1'), 'ФИО и ник получателя скрыты');
  // Кнопка открывает поддержку по выбранной волне.
  db.tgAdmins = [990];
  const kb = r.out.find((o) => o.reply_markup && o.reply_markup.inline_keyboard).reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(kb.includes('ask:1'));
  const n0 = db.notifications.length;
  const a = bot.handleUpdate(db, ctx, { update_id: 2, callback_query: { id: 'c2', data: 'ask:1', from: { id: 901 }, message: { chat: { id: 901, type: 'private' } } } });
  assert.deepEqual(a.out.map((o) => o.method), ['answerCallbackQuery']);
  assert.equal(db.notifications.length, n0);
  const request = msg(db, 901, 'Пришли данные получателя');
  const [answer] = request.out;
  assert.match(answer.text, /ПВЗ Ozon, Казань 1/);
  const [report] = request.out.filter((o) => o.chat_id === 990);
  assert.equal(request.out.filter((o) => o.chat_id === 990).length, 1);
  assert.ok(report.text.includes('Пришли данные получателя') && report.text.includes(answer.text));
  assert.doesNotMatch(report.text, /Кнопки под ответом/);
  assert.deepEqual(answer.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['whom', 'support:more']);
  assert.equal(answer.reply_markup.keyboard, undefined);
  // сайт: тот же вопрос с текстом
  core.handle(db, Object.assign({}, ctx, { userId: db.users[0].id }), 'POST', '/api/ask-organizer', { round: 1, text: 'нет города' });
  assert.match(db.notifications.pop().text, /Вопрос: нет города/);
});


test('поддержка просит подтвердить отправку и пересылает нерешённый вопрос с действиями', () => {
  const db = core.emptyDb();
  db.tgAdmins = [990];
  const admin = { isAdmin: true };
  for (const i of [1, 2]) {
    const { user } = site(db, 'POST', '/api/register', { name: 'Санта ' + i,
      phone: '+7955400222' + i, tg: 'help_santa' + i, password: 'qwerty1', pdConsent: true });
    site(db, 'POST', '/api/participate', { fullName: 'Иванов Иван Иванович', address: 'ПВЗ Ozon, Москва, Тверская ' + i,
      prefs: 'coffee', agree: true }, { userId: user.id });
    db.users.at(-1).tgChatId = 900 + i;
  }
  site(db, 'POST', '/api/admin/shuffle', {}, admin);
  site(db, 'POST', '/api/admin/wave-confirm', { n: 1 }, admin);
  const button = (response, prefix) => response.out.flatMap((o) => o.reply_markup?.inline_keyboard?.flat() || [])
    .find((b) => b.callback_data?.startsWith(prefix)).callback_data;

  const incomingQuestion = 'А что с моим заказом? Отправил ли его человек или нет?';
  const incoming = msg(db, 901, incomingQuestion);
  const exactAnswer = incoming.out.find((o) => o.chat_id === 901).text;
  assert.match(exactAnswer, /^Санта 1, привет!/);
  assert.match(exactAnswer, /Санта ещё не отметил отправку/);
  assert.match(exactAnswer, /15 декабря/);
  assert.equal(button(incoming, 'msg:s:'), 'msg:s:1');
  const reports = incoming.out.filter((o) => o.chat_id === 990);
  assert.equal(reports.length, 1);
  assert.ok(reports[0].text.includes(exactAnswer) && reports[0].text.includes(incomingQuestion));
  assert.deepEqual(incoming.out[0].reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['msg:s:1', 'support:more']);
  const problem = msg(db, 901, 'Санта');
  assert.equal(button(problem, 'whom'), 'whom');
  assert.match(problem.out.find((o) => o.chat_id === 990).text, /Нужен ответ организатора/);
  assert.match(press(db, 901, 'msg:s:1').out.find((o) => o.chat_id === 901).text, /Следующее сообщение отправится анонимно/);
  msg(db, 901, '/help');
  const confirmation = msg(db, 901, 'Не получилось отметить отправку, посылку уже отправил');
  assert.ok(confirmation.out.some((o) => o.chat_id === 990 && o.text.includes(confirmation.out[0].text)));
  const ownPair = db.pairs.find((p) => p.santaId === db.users[0].id);
  assert.equal(ownPair.status, 'assigned');
  const confirm = button(confirmation, 'help:sent:');
  assert.match(texts(press(db, 901, confirm)), /Отправка в волне 1 подтверждена/);
  assert.equal(ownPair.status, 'sent');
  const n = db.notifications.length;
  assert.match(texts(press(db, 901, confirm)), /уже отправлен/);
  assert.equal(db.notifications.length, n);

  msg(db, 902, '/help');
  const second = msg(db, 902, 'Подтвердите отправку подарка');
  assert.deepEqual(press(db, 902, button(second, 'support:more')).out.map((item) => item.method), ['answerCallbackQuery']);
  const escalation = msg(db, 902, 'Не получается подтвердить, посылку точно отправил');
  assert.match(escalation.out.find((o) => o.chat_id === 902).text, /Передал твой вопрос/);
  assert.match(escalation.out.find((o) => o.chat_id === 990).text, /Нужен ответ организатора/);
  const approve = button(escalation, 'ha:sent:');
  assert.ok(approve.length <= 64);
  const otherPair = db.pairs.find((p) => p.santaId === db.users[1].id);
  press(db, 901, approve);
  assert.equal(otherPair.status, 'assigned');
  assert.match(texts(press(db, 990, approve)), /Организатор подтвердил отправку/);
  assert.equal(otherPair.status, 'sent');
  assert.match(msg(db, 902, '📦 Где мой заказ?').out[0].text, /Санта отметил отправку/);
  site(db, 'POST', '/api/pickup', { round: 1, code: '2468' }, { userId: db.users[0].id });
  assert.match(msg(db, 902, incomingQuestion).out[0].text, /подарок уже в пункте выдачи/);

  const unknown = msg(db, 902, 'Нужна помощь с таможенной декларацией');
  assert.match(texts(unknown), /Передал твой вопрос/);
  const adminInbox = msg(db, 990, '✍️ Обращения');
  assert.match(adminInbox.out[0].text, /@help_santa2<\/b> · Ждёт ответа[\s\S]*таможенной декларацией/);
  const panel = { message_id: 501 };
  const pressAdmin = (data) => press(db, 990, data, {}, panel);
  const record = pressAdmin(button(adminInbox, 'hh:view:'));
  const prompt = pressAdmin(button(record, 'hh:reply:'));
  assert.match(texts(prompt), /Напиши ответ @help_santa2/);
  assert.deepEqual(prompt.out.map((o) => o.method), ['answerCallbackQuery', 'editMessageText']);
  assert.equal(prompt.out[1].message_id, 501);
  const preview = msg(db, 990, 'Я уточню у службы доставки.');
  assert.deepEqual(preview.out.map((o) => [o.chat_id, o.method, o.message_id]), [[990, 'editMessageText', 501]]);
  const pickAction = preview.out[0].reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Добавить кнопки')).callback_data;
  const choices = pressAdmin(pickAction);
  assert.equal(choices.out[1].message_id, 501);
  const option = (kind) => choices.out.at(-1).reply_markup.inline_keyboard.flat().find((b) => b.callback_data.endsWith(':toggle:' + kind)).callback_data;
  pressAdmin(option('chatSanta'));
  pressAdmin(option('chatRecipient'));
  const configured = pressAdmin(option('qr'));
  const send = configured.out.at(-1).reply_markup.inline_keyboard.flat().find((b) => b.callback_data.endsWith(':send')).callback_data;
  assert.ok(press(db, 901, send).out.every((o) => o.chat_id !== 902));
  const submitted = pressAdmin(send);
  const organizerReply = submitted.out.find((o) => o.chat_id === 902);
  assert.match(organizerReply.text, /уточню у службы доставки/);
  assert.deepEqual(organizerReply.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['chat:s', 'chat:r', 'pick:choose']);
  const qrFlow = press(db, 902, 'pick:choose');
  assert.ok(qrFlow.out.some((o) => o.reply_markup?.inline_keyboard.flat().some((b) => b.callback_data === 'pick:1')));
  const confirmations = submitted.out.filter((o) => o.chat_id === 990);
  assert.equal(confirmations.length, 1);
  assert.ok(button(submitted, 'hh:close:'));
  assert.deepEqual([confirmations[0].method, confirmations[0].message_id, confirmations[0].text], ['editMessageText', 501, '✅ Ответ отправлен.']);
  const back = pressAdmin(button(submitted, 'adm:inbox'));
  assert.equal(back.out[1].method, 'editMessageText');
  assert.equal(back.out[1].message_id, 501);
  const close = pressAdmin(button(back, 'adm:inboxclose'));
  assert.deepEqual(close.out[1], { method: 'deleteMessage', chat_id: 990, message_id: 501 });
  const restarted = JSON.parse(JSON.stringify(db));
  const list = msg(restarted, 990, '✍️ Обращения');
  const stored = restarted.tgHelpHistory.find((record) => record.text === 'Нужна помощь с таможенной декларацией');
  assert.equal(stored.status, 'answered');
  assert.deepEqual(stored.replies, ['Я уточню у службы доставки.']);
  assert.match(list.out[0].text, /Отвечено\nНужна помощь с таможенной декларацией/);
  const reopened = press(restarted, 990, `hh:view:${stored.id}:0`, {}, { message_id: 502 });
  assert.match(reopened.out[1].text, /Исходное сообщение[\s\S]*Нужна помощь с таможенной декларацией/);
  assert.match(reopened.out[1].text, /Ответ организатора[\s\S]*Я уточню у службы доставки\./);
  assert.deepEqual(pressAdmin(send).out.map((o) => o.method), ['answerCallbackQuery']);
  const settings = pressAdmin('adm:alerts');
  assert.equal(settings.out[1].method, 'editMessageText');
  const home = pressAdmin(button(settings, 'adm:home'));
  assert.equal(home.out[1].message_id, 501);
  assert.match(home.out[1].text, /Админка Тайного Санты/);
});

test('поддержка подсказывает, как приложить QR, и показывает только подходящее действие и уточнение', () => {
  const db = core.emptyDb();
  db.tgAdmins = [990];
  assert.deepEqual(press(db, 901, 'support').out.map((o) => o.method), ['answerCallbackQuery']);
  const response = msg(db, 901, 'Как и куда отправить фотку?');
  const answers = response.out.filter((o) => o.chat_id === 901);
  assert.equal(answers.length, 1);
  assert.match(answers[0].text, /Кому я дарю[\s\S]*Заказ приехал — передать код[\s\S]*фото QR-кода[\s\S]*Остались вопросы/);
  assert.deepEqual(answers[0].reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['whom', 'support:more']);
  assert.equal(response.out.filter((o) => o.chat_id === 990).length, 1);
  const anonymousPhoto = msg(db, 901, 'Как отправить фото в анонимный чат?').out[0];
  assert.deepEqual(anonymousPhoto.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['chat', 'support:more']);
  const raffle = msg(db, 901, 'Когда розыгрыш?').out[0];
  assert.deepEqual(raffle.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['raffle:menu', 'support:more']);
});

test('поддержка открывается без сообщений, а длинное обращение листается в одном уведомлении', () => {
  const db = core.emptyDb();
  const adminKb = msg(db, 990, '/admin adminpw').out[0].reply_markup.keyboard.flat();
  assert.ok(adminKb.some((b) => b.text === '✍️ Обращения'));
  const from = { username: 'test_user' };
  assert.deepEqual(press(db, 901, 'support', from).out.map((o) => o.method), ['answerCallbackQuery']);
  assert.equal(db.tgHelpRecent, undefined);
  assert.ok(msg(db, 901, 'Позови организатора', from).out.every((o) => o.chat_id === 901));
  const submitted = msg(db, 901, 'Начало ' + 'ы'.repeat(4000) + ' конец', from).out;
  const reports = submitted.filter((o) => o.chat_id === 990);
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /Начало|Часть 1/);
  const data = reports[0].reply_markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith('hr:')).callback_data;
  const callback = (chatId) => bot.handleUpdate(db, ctx, { update_id: ++upd, callback_query: {
    id: 'page', data, from: { id: chatId }, message: { message_id: 555, chat: { id: chatId, type: 'private' } },
  } });
  assert.equal(callback(990).out[1].method, 'editMessageText');
  assert.equal(callback(990).out[1].message_id, 555);
  assert.equal(callback(901).out.length, 1);
  assert.match(db.tgHelpReportPages[0].pages.at(-1), /конец[\s\S]*Передал твой вопрос/);
});

test('старое обращение восстанавливается из сохранённого черновика и использует имя при отсутствии ника', () => {
  const db = core.emptyDb();
  db.tgAdmins = [990];
  db.tgHelpRecent = [{ chatId: 777, key: 'id777', waiting: true }];
  db.tgState[777] = { flow: 'help', request: { text: 'Сохранившийся вопрос' } };
  const old = msg(db, 990, '✍️ Обращения');
  assert.match(old.out[0].text, /Участник №777[\s\S]*Сохранившийся вопрос/);
  msg(db, 778, '/help', { first_name: 'Наташа' });
  msg(db, 778, 'Нужна помощь с таможней', { first_name: 'Наташа' });
  assert.match(msg(db, 990, '✍️ Обращения').out[0].text, /Наташа[\s\S]*Нужна помощь с таможней/);
});

test('быстрый ответ и команда /reply сохраняют текст в нужном обращении', () => {
  const db = core.emptyDb();
  db.tgAdmins = [990];
  const from = { username: 'test_user' };
  msg(db, 901, '/help', from);
  const first = msg(db, 901, 'Вопрос о таможне', from).out.find((item) => item.chat_id === 990);
  msg(db, 901, 'Новый вопрос по рекламации', from);
  const quick = first.reply_markup.inline_keyboard.flat().find((button) => button.callback_data.startsWith('ha:detail:'));
  press(db, 990, quick.callback_data);
  msg(db, 990, '/reply @test_user Уточню детали по рекламации');
  const [last, earlier] = db.tgHelpHistory;
  assert.deepEqual(last.replies, ['Уточню детали по рекламации']);
  assert.match(earlier.replies[0], /чуть подробнее/);
});

test('досье оставляет исходное обращение, быстрый ответ редактируется, а спасибо можно закрыть', () => {
  const { db } = drawnDb();
  const admin = 990;
  const participant = 901;
  db.tgAdmins = [admin];
  db.users[0].tgChatId = participant;
  msg(db, participant, '/help');
  const original = 'Нужна помощь с таможенной декларацией';
  const report = msg(db, participant, original).out.find((item) => item.chat_id === admin);
  const get = (response, prefix) => response.out.flatMap((item) => item.reply_markup?.inline_keyboard?.flat() || [])
    .find((button) => button.callback_data?.startsWith(prefix)).callback_data;
  const click = (data) => press(db, admin, data, {}, { message_id: 24 });
  const dossier = click(get({ out: [report] }, 'ha:who:'));
  assert.equal(dossier.out.length, 2);
  assert.equal(dossier.out[1].method, undefined);
  assert.match(dossier.out[1].text, /Досье/);
  const quick = click(get({ out: [report] }, 'hh:quick:'));
  const draft = click(get(quick, 'hh:phrase:'));
  assert.ok(draft.out.every((item) => item.chat_id !== participant));
  assert.match(draft.out[1].text, /Связался с вашим получателем, жду ответа/);
  const sent = click(draft.out[1].reply_markup.inline_keyboard.flat().find((button) => button.callback_data.endsWith(':send')).callback_data);
  assert.ok(sent.out.some((item) => item.chat_id === participant && /Связался/.test(item.text)));
  const record = db.tgHelpHistory.find((item) => item.text === original);
  assert.equal(get(sent, 'hh:close:'), 'hh:close:' + record.id);
  const thanks = msg(db, participant, 'Спасибо большое! 🙏');
  assert.equal(thanks.out.length, 1);
  assert.equal(thanks.out[0].chat_id, admin);
  assert.deepEqual(record.followups, ['Спасибо большое! 🙏']);
  const close = click(get(thanks, 'hh:close:'));
  assert.match(close.out[1].text, /Обращение закрыто/);
  assert.equal(record.status, 'closed');
  assert.equal(msg(db, participant, 'Спасибо!').out.length, 0);
  const active = msg(db, admin, '✍️ Обращения');
  assert.match(active.out[0].text, /Активных обращений пока нет/);
  assert.doesNotMatch(active.out[0].text, /таможенной декларацией/);
  const archive = click(get(active, 'hh:archive:'));
  assert.match(archive.out[1].text, /Архив обращений[\s\S]*таможенной декларацией/);
  assert.match(click(get(archive, 'hh:list:')).out[1].text, /Активных обращений пока нет/);
  const reopened = click('hh:view:' + record.id + ':0');
  assert.match(reopened.out[1].text, /Закрыто[\s\S]*таможенной декларацией[\s\S]*Связался[\s\S]*Спасибо большое/);
  assert.equal(get(reopened, 'hh:archive:'), 'hh:archive:0');
});
