'use strict';
// Анонимная переписка Санта ↔ получатель, «Дополнить пожелания», уведомление Санте о правке анкеты.
const test = require('node:test');
const assert = require('node:assert');
const core = require('../public/js/core.js');
const { createBot } = require('../cloud/bot.js');

const clock = Date.parse('2026-12-05T12:00:00+03:00');
const ctx = { now: () => clock, hash: (p) => 'h:' + p, verify: (p, h) => h === 'h:' + p, issueToken: (p) => JSON.stringify(p) };
const call = (db, m, p, b, as) => core.handle(db, Object.assign({}, ctx, as), m, p, b).data;
const admin = { isAdmin: true };
const bot = createBot({ core, secret: 's', siteUrl: 'https://santa.example', username: 'b' });

function seed(draw = true) {
  const db = core.emptyDb();
  const ids = [0, 1, 2].map((i) => {
    const r = call(db, 'POST', '/api/register', { name: 'Чат' + i, phone: '+795592000' + i, tg: 'chat_u' + i, password: 'qwerty1', pdConsent: true });
    call(db, 'POST', '/api/participate', { fullName: 'Чатов ' + i, address: 'ПВЗ Ozon, Казань ' + i, wishes: 'кофе', agree: true }, { userId: r.user.id });
    db.users.find((u) => u.id === r.user.id).tgChatId = 700 + i;
    return r.user.id;
  });
  if (draw) { call(db, 'POST', '/api/admin/shuffle', {}, admin); call(db, 'POST', '/api/admin/wave-confirm', { n: 1 }, admin); }
  return { db, ids };
}
const pairOf = (db, santaId) => db.pairs.find((p) => p.santaId === santaId);

test('до жеребьёвки писать некому', () => {
  const { db, ids } = seed(false);
  assert.throws(() => call(db, 'POST', '/api/msg', { to: 'recipient', text: 'привет' }, { userId: ids[0] }), /нет получателя/);
});

test('Санта пишет получателю, тот отвечает — анонимно, с кнопкой «Ответить»', () => {
  const { db, ids } = seed();
  const santa = ids[0];
  const rec = pairOf(db, santa).recipientId;
  const n0 = db.notifications.length;
  assert.throws(() => call(db, 'POST', '/api/msg', { to: 'recipient', text: '  ' }, { userId: santa }), /Напишите/);
  const meS = call(db, 'POST', '/api/msg', { to: 'recipient', round: 1, text: 'Какую обжарку любишь?' }, { userId: santa });
  assert.deepEqual(meS.assignments[0].messages.map((m) => [m.from, m.text]), [['santa', 'Какую обжарку любишь?']]);
  const nt = db.notifications.slice(n0).find((n) => n.userId === rec);
  assert.ok(nt && /Ваш Тайный Санта пишет/.test(nt.text) && !nt.text.includes('Чат0'), 'имя Санты не раскрыто');
  assert.deepEqual(nt.msg, { round: 1, reply: 'santa' });
  const out = bot.pushNotifications(db, [nt], null);
  const btn = out[0].reply_markup.inline_keyboard[0][0];
  assert.deepEqual([btn.text, btn.callback_data], ['↩️ Ответить Санте', 'msg:s:1']);
  // получатель отвечает через бот
  const chat = db.users.find((u) => u.id === rec).tgChatId;
  let n = 0;
  bot.handleUpdate(db, ctx, { update_id: ++n, callback_query: { id: 'c', data: 'msg:s:1', from: { id: chat }, message: { chat: { id: chat, type: 'private' } } } });
  const n1 = db.notifications.length;
  bot.handleUpdate(db, ctx, { update_id: ++n, message: { message_id: n, chat: { id: chat, type: 'private' }, from: { id: chat }, text: 'Светлую!' } });
  const back = db.notifications.slice(n1).find((x) => x.userId === santa);
  assert.ok(back && /Ваш получатель пишет: «Светлую!»/.test(back.text));
  assert.equal(bot.pushNotifications(db, [back], null)[0].reply_markup.inline_keyboard[0][0].callback_data, 'msg:r:1');
  const meR = call(db, 'GET', '/api/me', null, { userId: rec });
  assert.deepEqual(meR.incomings[0].messages.map((m) => m.from), ['santa', 'recipient']);
  // третий участник переписку не видит
  const other = ids.find((x) => x !== santa && x !== rec);
  const meO = call(db, 'GET', '/api/me', null, { userId: other });
  assert.ok(!JSON.stringify(meO).includes('Светлую'));
  // бэкап без текстов переписки
  assert.equal(typeof call(db, 'GET', '/api/admin/export', null, admin).messages, 'number');
});

test('лимит 30 сообщений в сутки', () => {
  const { db, ids } = seed();
  for (let i = 0; i < 30; i++) call(db, 'POST', '/api/msg', { to: 'recipient', text: 'm' + i }, { userId: ids[0] });
  assert.throws(() => call(db, 'POST', '/api/msg', { to: 'recipient', text: 'ещё' }, { userId: ids[0] }), /Слишком много/);
});

test('фото с подписью и альбом остаются анонимными и доступны только участникам пары', () => {
  const { db, ids } = seed();
  const santa = ids[0];
  const recipient = pairOf(db, santa).recipientId;
  const other = ids.find((id) => id !== santa && id !== recipient);
  const chat = { id: 700, type: 'private' };
  const targetChat = db.users.find((u) => u.id === recipient).tgChatId;
  const from = { id: 700 };
  bot.handleUpdate(db, ctx, { update_id: 1, callback_query: { id: 'm', data: 'msg:r:1', from, message: { chat } } });
  const start = db.notifications.length;
  const photo = (n, group, caption) => bot.handleUpdate(db, ctx, { update_id: n, message: {
    chat, from, message_id: n, photo: [{ file_id: 'photo-' + n }], media_group_id: group, caption,
  } });
  photo(2, 'album', 'Подойдёт <такая> упаковка?');
  photo(3, 'album');
  photo(4, 'different-album');
  const sent = bot.pushNotifications(db, db.notifications.slice(start), santa);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((m) => [m.method, m.chat_id, m.photo]), [['sendPhoto', targetChat, 'photo-2'], ['sendPhoto', targetChat, 'photo-3']]);
  assert.match(sent[0].caption, /Ваш Тайный Санта пишет\n\nПодойдёт <такая> упаковка\?/);
  assert.equal(sent[0].reply_markup.inline_keyboard[0][0].callback_data, 'msg:s:1');
  assert.ok(sent.every((m) => !JSON.stringify(m).includes('from_chat_id') && !JSON.stringify(m).includes('Чат0')));
  assert.deepEqual(core.tgPhotosNeeded(db), ['photo-2', 'photo-3']);
  const photoId = 'a'.repeat(24);
  core.storeTgPhoto(db, 'photo-2', photoId);
  assert.equal(core.photoAccess(db, santa, false, photoId), true);
  assert.equal(core.photoAccess(db, recipient, false, photoId), true);
  assert.equal(core.photoAccess(db, other, false, photoId), false);
  assert.equal(core.photoAccess(db, null, true, photoId), false);
  assert.throws(() => call(db, 'POST', '/api/msg', { to: 'recipient', tgPhoto: ' чужое-фото ' }, { userId: santa }), /Напишите сообщение/);
  const me = call(db, 'GET', '/api/me', null, { userId: recipient });
  assert.equal(me.incomings[0].messages[0].photoId, photoId);
  assert.equal(me.incomings[0].messages[1].hasPhoto, true);
  assert.ok(!JSON.stringify(me).includes('photo-2'));
});

test('«Дополнить пожелания» и правка анкеты — Санте уведомление', () => {
  const { db, ids } = seed();
  const rec = ids[1];
  const santa = db.pairs.find((p) => p.recipientId === rec).santaId;
  const n0 = db.notifications.length;
  call(db, 'POST', '/api/wishes-add', { text: 'без кружек' }, { userId: rec });
  assert.match(db.participations[rec].wishes, /кофе\n➕ без кружек/);
  assert.ok(db.notifications.slice(n0).some((n) => n.userId === santa && /дополнил пожелания: «без кружек»/.test(n.text)));
  const meS = call(db, 'GET', '/api/me', null, { userId: santa });
  assert.match(meS.assignments[0].recipient.wishes, /без кружек/);
  const n1 = db.notifications.length;
  call(db, 'POST', '/api/participate', { fullName: 'Чатов 1', address: 'ПВЗ Ozon, Казань 99', wishes: 'чай', agree: true }, { userId: rec });
  const upd = db.notifications.slice(n1).find((n) => n.userId === santa);
  assert.ok(upd && /обновил анкету: пожелания, адрес ПВЗ/.test(upd.text), upd && upd.text);
});

test('бот: кнопка «💬 Переписка» и «Написать получателю» под «Кому я дарю»', () => {
  const { db, ids } = seed();
  const chat = 700;
  let n = 0;
  const r1 = bot.handleUpdate(db, ctx, { update_id: ++n, message: { message_id: n, chat: { id: chat, type: 'private' }, from: { id: chat }, text: '💬 Переписка' } });
  const m = r1.out[0];
  assert.match(m.text, /Анонимная переписка/);
  assert.ok(m.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'msg:r:1'));
  assert.ok(m.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'msg:s:1'));
  assert.ok(ids.length);
});

test('бот организатора: «🔎 Досье» по @нику — кто кому дарит, анкета, статусы', () => {
  const { db, ids } = seed();
  const ctxA = Object.assign({}, ctx, { checkAdmin: (p) => p === 'pw' });
  let n = 100;
  const say = (text) => bot.handleUpdate(db, ctxA, { update_id: ++n, message: { message_id: n, chat: { id: 990, type: 'private' }, from: { id: 990 }, text } }).out;
  say('/admin pw');
  const pair = pairOf(db, ids[0]);
  call(db, 'POST', '/api/sent', { round: 1, track: 'TRK-77' }, { userId: ids[0] });
  assert.match(say('🔎 Досье')[0].text, /Пришлите @ник/);
  const t = say('@chat_u0')[0].text;
  assert.match(t, /Досье: Чат0/);
  assert.match(t, /ФИО: Чатов 0/);
  const rec = db.users.find((u) => u.id === pair.recipientId);
  assert.ok(t.includes('Дарит') && t.includes('@' + rec.tg), 'кому дарит');
  assert.match(t, /отправлено .*трек TRK-77/);
  assert.match(t, /Ему дарит/);
  // по телефону и несколько совпадений
  assert.match(say('+7955920001')[0].text, /Досье: Чат1/);
  const many = say('чат')[0];
  assert.match(many.text, /Нашёл 3/);
  const id = many.reply_markup.inline_keyboard[1][0].callback_data;
  const r = bot.handleUpdate(db, ctxA, { update_id: ++n, callback_query: { id: 'q', data: id, from: { id: 990 }, message: { chat: { id: 990, type: 'private' } } } }).out;
  assert.match(r.map((o) => o.text || '').join(' '), /Досье: Чат1/);
  assert.match(say('/who @nobody_here')[0].text, /Никого не нашёл/);
  // не админ досье не получает
  const stranger = bot.handleUpdate(db, ctx, { update_id: ++n, message: { message_id: n, chat: { id: 701, type: 'private' }, from: { id: 701 }, text: '/who @chat_u0' } }).out;
  assert.ok(!stranger.some((o) => /Досье/.test(o.text || '')));
});

test('переписка из досье: волны, обе роли, фото, перелистывание и проверка прав', () => {
  const { db, ids } = seed();
  const [uid] = ids;
  const outgoing = pairOf(db, uid);
  const incoming = db.pairs.find((p) => p.recipientId === uid);
  call(db, 'POST', '/api/msg', { to: 'recipient', round: 1, text: '<трек>' }, { userId: uid });
  call(db, 'POST', '/api/msg', { to: 'santa', round: 1, text: 'Фото с подписью', tgPhoto: 'telegram-photo' },
    { userId: outgoing.recipientId, telegram: true });
  db.messages.push(
    { id: 'wave2', round: 2, santaId: incoming.santaId, recipientId: uid, from: 'santa', text: 'Другая волна', at: clock + 1 },
    { id: 'last', round: 1, santaId: incoming.santaId, recipientId: uid, from: 'recipient', text: 'Спасибо', at: clock + 2 },
    { id: 'other', round: 1, santaId: outgoing.recipientId, recipientId: incoming.santaId, from: 'santa', text: 'Чужой чат', at: clock + 3 },
  );
  db.tgAdmins = [990];
  const chat = { id: 990, type: 'private' };
  const run = (update) => bot.handleUpdate(db, ctx, update).out;
  const click = (data, message = {}, from = 990) => run({ callback_query: {
    id: 'c', data, from: { id: from }, message: { chat, message_id: 50, ...message },
  } });
  const buttons = (item) => item.reply_markup.inline_keyboard.flat();
  const dossier = run({ message: { chat, from: { id: 990 }, text: '/who @chat_u0' } })[0];
  const openButton = buttons(dossier).find((button) => /Посмотреть переписку/.test(button.text));
  const latest = click(openButton.callback_data, { text: dossier.text });
  assert.equal(latest.length, 2, 'досье остаётся, история открывается отдельным сообщением');
  assert.equal(latest[1].method, undefined);
  assert.equal(latest[1].protect_content, undefined);
  assert.match(latest[1].text, /Сообщения 2–4 из 4/);
  assert.match(latest[1].text, /Волна 2[\s\S]*\(Санта\) → Чат0[\s\S]*Другая волна/);
  assert.match(latest[1].text, /\(получатель\) → Чат0[\s\S]*Фото с подписью/);
  assert.doesNotMatch(latest[1].text, /Чужой чат/);
  const older = click(buttons(latest[1]).find((button) => /Раньше/.test(button.text)).callback_data, { text: latest[1].text });
  assert.equal(older[1].method, 'editMessageText');
  assert.match(older[1].text, /&lt;трек&gt;/);
  const photoAction = buttons(latest[1]).find((button) => /Фото/.test(button.text)).callback_data;
  const photo = click(photoAction)[1];
  assert.equal(photo.photo, 'telegram-photo');
  assert.equal(photo.protect_content, undefined);
  assert.equal(click(buttons(latest[1]).at(-1).callback_data)[1].method, 'deleteMessage');
  for (const action of [openButton.callback_data, photoAction]) {
    const stranger = click(action, { chat: { id: 701, type: 'private' } }, 701);
    assert.equal(stranger.length, 1);
    assert.match(stranger[0].text, /только организаторам/);
    assert.equal(click(action, {}, 701).length, 1);
  }
});

test('организаторам приходит уведомление о правке анкеты и «дополнить пожелания» — что было и что стало', () => {
  const { db, ids } = seed();
  const n0 = db.notifications.length;
  call(db, 'POST', '/api/participate', { fullName: 'Чатов 1', address: 'ПВЗ Ozon, Казань 1', wishes: 'весы', agree: true }, { userId: ids[1] });
  const a = db.notifications.slice(n0).find((x) => x.userId === '@admins');
  assert.match(a.text, /Чат1 @chat_u1 .*изменил анкету:\nпожелания: «кофе» → «весы»/);
  // без изменений — тишина
  const n1 = db.notifications.length;
  call(db, 'POST', '/api/participate', { fullName: 'Чатов 1', address: 'ПВЗ Ozon, Казань 1', wishes: 'весы', agree: true }, { userId: ids[1] });
  assert.ok(!db.notifications.slice(n1).some((x) => x.userId === '@admins'));
  call(db, 'POST', '/api/wishes-add', { text: 'или дрип-пакеты' }, { userId: ids[1] });
  assert.ok(db.notifications.some((x) => x.userId === '@admins' && /дополнил пожелания: «или дрип-пакеты»/.test(x.text)));
  // в бот админам уходит
  db.tgAdmins = [990];
  const out = bot.pushNotifications(db, [a], null);
  assert.ok(out.some((o) => o.chat_id === 990 && /изменил анкету/.test(o.text)));
});
