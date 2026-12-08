'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { raffleMembership, raffleJoinedUser } = require('../cloud/raffle-membership.js');

test('Telegram проверяет пользователя и права бота только в @speccof', async () => {
  const callback = { data: 'raffle:claim', from: { id: 901 }, message: { chat: { id: 901, type: 'private' } } };
  const update = { callback_query: callback };
  const requested = [];
  let botIsAdmin = true;
  let status = 'left';
  const telegram = async (method, body) => {
    assert.equal(method, 'getChatMember');
    requested.push(body);
    if (body.user_id === 11) return { status: botIsAdmin ? 'administrator' : 'member' };
    return { status };
  };
  assert.equal(await raffleMembership(update, telegram, 11), 'missing');
  assert.deepEqual(requested.map((body) => body.chat_id), ['@speccof', '@speccof']);
  status = 'member';
  assert.equal(await raffleMembership(update, telegram, 11), 'verified');
  status = undefined;
  assert.equal(await raffleMembership(update, telegram, 11), 'unavailable');
  botIsAdmin = false;
  requested.length = 0;
  assert.equal(await raffleMembership(update, telegram, 11), 'unavailable');
  assert.ok(requested.every((body) => body.user_id === 11));
  assert.equal(await raffleMembership({ callback_query: { ...callback, from: { id: 902 } } }, telegram, 11), undefined);
});

test('автоматическая проверка запускается только при подписке на Specialty Кофеёк', () => {
  const member = (status) => ({ status, user: { id: 901, is_bot: false } });
  const event = (username, before, after) => ({ chat_member: {
    chat: { username, type: 'channel' }, old_chat_member: member(before), new_chat_member: member(after),
  } });
  assert.equal(raffleJoinedUser(event('speccof', 'left', 'member')), 901);
  assert.equal(raffleJoinedUser(event('speccof', 'member', 'administrator')), undefined);
  assert.equal(raffleJoinedUser(event('speccof', 'member', 'left')), undefined);
  assert.equal(raffleJoinedUser(event('coffeemaniacs', 'left', 'member')), undefined);
});
