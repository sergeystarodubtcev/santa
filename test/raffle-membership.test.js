'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { raffleMembership } = require('../cloud/raffle-membership.js');

test('Telegram проверяет пользователя и права бота в обоих каналах перед выдачей', async () => {
  const callback = { data: 'raffle:claim', from: { id: 901 }, message: { chat: { id: 901, type: 'private' } } };
  const update = { callback_query: callback };
  const requested = [];
  let botIsAdmin = true;
  let statuses = ['member', 'left'];
  const telegram = async (method, body) => {
    assert.equal(method, 'getChatMember');
    requested.push(body);
    if (body.user_id === 11) return { status: botIsAdmin || body.chat_id === '@speccof' ? 'administrator' : 'member' };
    return { status: statuses[Number(body.chat_id === '@speccof')] };
  };
  assert.equal(await raffleMembership(update, telegram, 11), 'missing');
  assert.deepEqual(requested.filter((body) => body.user_id === 901).map((body) => body.chat_id), ['@coffeemaniacs_channel', '@speccof']);
  statuses = ['member', 'administrator'];
  assert.equal(await raffleMembership(update, telegram, 11), 'verified');
  statuses = ['member', undefined];
  assert.equal(await raffleMembership(update, telegram, 11), 'unavailable');
  botIsAdmin = false;
  requested.length = 0;
  assert.equal(await raffleMembership(update, telegram, 11), 'unavailable');
  assert.ok(requested.every((body) => body.user_id === 11));
  assert.equal(await raffleMembership({ callback_query: { ...callback, from: { id: 902 } } }, telegram, 11), undefined);
});
