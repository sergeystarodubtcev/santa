'use strict';

const base = 'https://santa.speccof.ru';
const channel = '@speccof';
const deadline = Date.parse('2026-12-10T23:59:00+03:00');
const drawCount = 2;
const path = '/api/admin/raffle/channel-post';
const giftDeadline = '2026-12-15T23:59:59+03:00';

async function json(url, body, bearer) {
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers.Authorization = 'Bearer ' + bearer;
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + new URL(url).hostname);
  return res.json();
}

async function telegram(method, body) {
  const data = await json('https://api.telegram.org/bot' + process.env.TG_BOT_TOKEN + '/' + method, body);
  if (!data.ok) throw new Error('Telegram rejected ' + method);
  return data.result;
}

async function main() {
  const parts = Array.from({ length: 8 }, (_, i) => process.env['IMAGE_' + (i + 1)]?.trim());
  const text = process.env.CAPTION?.trim();
  if (!text?.includes('ещё 5 дней') || !text.includes('15 декабря в 23:59') || parts.some((part) => !part)) {
    throw new Error('The updated approved caption or image parts are missing');
  }
  const image = parts.join('');
  const jpeg = Buffer.from(image, 'base64');
  if (jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg.at(-2) !== 255 || jpeg.at(-1) !== 217) throw new Error('Cover JPEG is incomplete');
  if (Date.now() >= deadline) throw new Error('The publication deadline has elapsed');

  const bot = await telegram('getMe', {});
  const chat = await telegram('getChat', { chat_id: channel });
  const rights = await telegram('getChatMember', { chat_id: chat.id, user_id: bot.id });
  if (bot.username !== 'coffeemaniacs_bot' || chat.type !== 'channel' || '@' + chat.username?.toLowerCase() !== channel
      || (rights.status !== 'creator' && !(rights.status === 'administrator' && rights.can_post_messages))) {
    throw new Error('The Santa bot cannot publish to the approved channel');
  }
  console.log('CHANNEL_POST_PERMISSION=verified');

  const { token } = await json(base + '/api/admin/login', { password: process.env.ADMIN_PASSWORD });
  const [raffle, queued] = await Promise.all([json(base + '/api/admin/raffle', undefined, token), json(base + path, undefined, token)]);
  if (raffle.deadline + 1 !== deadline || raffle.draw || raffle.eligible < drawCount) throw new Error('Raffle status or time differs from the approved plan');
  if (['pending', 'sending', 'unknown'].includes(queued.post?.status)) throw new Error('An existing publication must be checked before replacing it');
  const { settings } = await json(base + '/api/public');
  const waves = settings.waves.filter((wave) => wave.confirmed);
  if (waves.length !== 3 || waves.some((wave) => ![1, 2, 3].includes(wave.n)
      || ![Date.parse('2026-12-15T10:00:59+03:00'), Date.parse(giftDeadline)].includes(Date.parse(wave.end)))) {
    throw new Error('Current wave deadlines differ from the expected settings');
  }
  for (const wave of waves) {
    if (Date.parse(wave.end) !== Date.parse(giftDeadline)) {
      await json(base + '/api/admin/wave-set', { n: wave.n, end: giftDeadline }, token);
    }
  }
  const updated = (await json(base + '/api/public')).settings.waves.filter((wave) => wave.confirmed);
  if (updated.length !== 3 || updated.some((wave) => Date.parse(wave.end) !== Date.parse(giftDeadline))) {
    throw new Error('The public site does not confirm the gift deadline for all waves');
  }
  console.log('GIFT_DEADLINE=' + giftDeadline);
  const { post } = await json(base + path, { kind: 'results', schedule: true, drawCount, channel, text, buttons: [], image: 'data:image/jpeg;base64,' + image }, token);
  const { post: confirmed } = await json(base + path, undefined, token);
  if (!post?.id || confirmed?.id !== post.id || confirmed.status !== 'pending' || confirmed.plannedAt !== deadline || confirmed.channel !== channel) {
    throw new Error('The server did not confirm the scheduled post');
  }
  console.log('RAFFLE_SCHEDULE=' + JSON.stringify({ status: confirmed.status, channel, plannedAt: new Date(deadline).toISOString(), drawCount }));
}

main().catch((error) => {
  const message = error.message || '';
  console.error(/^[a-zA-Z0-9 .-]+$/.test(message) ? message : 'Unable to confirm the approved publication');
  process.exitCode = 1;
});
