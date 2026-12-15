'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../public/js/core.js');
const codex = require('../cloud/codex-requests.js');
const { createBot } = require('../cloud/bot.js');

test('ChatGPT requests: owner, repeat delivery, sleep, pause and private completion', () => {
  const db = core.emptyDb();
  db.tgAdmins = [90];
  let now = Date.parse('2026-12-16T02:00:00+03:00');
  const ctx = { now: () => now };
  const bot = createBot({ core, secret: 'test', siteUrl: 'https://santa.example', username: 'santa_bot' });
  const click = (id) => bot.handleUpdate(db, ctx, { callback_query: {
    id: 'q', data: 'codex:open', from: { id }, message: { chat: { id, type: 'private' } },
  } }).out;
  const write = (id, text, messageId) => bot.handleUpdate(db, ctx, {
    message: { chat: { id, type: 'private' }, from: { id }, text, message_id: messageId },
  }).out;
  assert.match(click(91)[0].text, /владельцу/);
  click(90);
  assert.match(write(90, 'Обновить заголовок', 42)[0].text, /Сохранил запрос/);
  const id = codex.view(db).requests[0].id;
  write(90, 'Обновить заголовок', 42);
  assert.equal(codex.view(db).requests.length, 1);
  assert.equal(codex.claim(db, ctx).state, 'sleep');
  now = Date.parse('2026-12-16T10:00:00+03:00');
  assert.match(write(90, 'отключить проверку', 43)[0].text, /отключена/);
  assert.equal(codex.claim(db, ctx).state, 'disabled');
  write(90, 'включить проверку', 44);
  const { request } = codex.claim(db, ctx);
  assert.equal(request.id, id);
  assert.equal(codex.claim(db, ctx).state, 'busy');
  assert.equal(codex.finish(db, ctx, { id, lease: 'fake', ok: true, text: 'Готово' }), null);
  const body = { id, lease: request.lease, ok: true, text: 'Готово' };
  assert.equal(codex.finish(db, ctx, body).chatId, 90);
  assert.deepEqual(codex.finish(db, ctx, body), { state: 'already' });
  assert.deepEqual(codex.view(db).requests[0], { id, text: 'Обновить заголовок', at: Date.parse('2026-12-16T02:00:00+03:00'),
    status: 'done', result: 'Готово' });
  assert.equal(codex.claim(db, ctx).state, 'empty');
});
