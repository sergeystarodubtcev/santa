'use strict';

const CHANNELS = [
  { username: 'coffeemaniacs_channel', label: 'Кофеманьяки' },
  { username: 'speccof', label: 'Specialty Кофеёк' },
];
const CHECK_ACTIONS = new Set(['raffle:check', 'raffle:claim', 'raffle:continue']);
const channelMember = (telegram, channel, userId) => telegram('getChatMember', { chat_id: '@' + channel.username, user_id: userId });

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
  if (!Number.isSafeInteger(botId) || botId <= 0) return 'unavailable';
  const access = await raffleChannelAccess(telegram, botId);
  if (access.some((channel) => !channel.administrator)) return 'unavailable';
  const memberships = await Promise.all(CHANNELS.map((channel) => channelMember(telegram, channel, chat.id)));
  if (memberships.some((member) => !member?.status)) return 'unavailable';
  return memberships.every((member) => ['creator', 'administrator', 'member'].includes(member.status)
    || (member.status === 'restricted' && member.is_member === true)) ? 'verified' : 'missing';
}

module.exports = { CHANNELS, raffleMembership, raffleChannelAccess };
