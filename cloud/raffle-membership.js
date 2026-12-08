'use strict';

const CHANNELS = [
  { username: 'speccof', label: 'Specialty Кофеёк' },
];
const CHECK_ACTIONS = new Set(['raffle:check', 'raffle:claim', 'raffle:continue']);
const channelMember = (telegram, channel, userId) => telegram('getChatMember', { chat_id: '@' + channel.username, user_id: userId });
const isSubscriber = (member) => ['creator', 'administrator', 'member'].includes(member?.status)
  || (member?.status === 'restricted' && member.is_member === true);

async function raffleChannelAccess(telegram, botId) {
  return Promise.all(CHANNELS.map(async (channel) => {
    const member = await channelMember(telegram, channel, botId);
    return { channel: '@' + channel.username, administrator: ['administrator', 'creator'].includes(member?.status) };
  }));
}

async function raffleMembership(update, telegram, botId) {
  const callback = update?.callback_query;
  const chat = callback?.message?.chat;
  if (!CHECK_ACTIONS.has(callback?.data) || chat?.type !== 'private' || chat.id !== callback.from?.id) return undefined;
  return raffleSubscriptionFor(telegram, botId, chat.id);
}

async function raffleSubscriptionFor(telegram, botId, userId, knownAccess) {
  if (!Number.isSafeInteger(botId) || botId <= 0) return 'unavailable';
  const access = knownAccess || await raffleChannelAccess(telegram, botId);
  if (access.some((channel) => !channel.administrator)) return 'unavailable';
  const memberships = await Promise.all(CHANNELS.map((channel) => channelMember(telegram, channel, userId)));
  if (memberships.some((member) => !member?.status)) return 'unavailable';
  return memberships.every(isSubscriber) ? 'verified' : 'missing';
}

function raffleJoinedUser(update) {
  const event = update?.chat_member;
  const user = event?.new_chat_member?.user;
  if (event?.chat?.type !== 'channel' || !CHANNELS.some(({ username }) => username === event.chat.username?.toLowerCase())
    || !user || user.is_bot || isSubscriber(event.old_chat_member) || !isSubscriber(event.new_chat_member)) return undefined;
  return user.id;
}

module.exports = { CHANNELS, raffleMembership, raffleChannelAccess, raffleSubscriptionFor, raffleJoinedUser };
