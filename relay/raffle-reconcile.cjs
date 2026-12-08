'use strict';
const { createHash } = require('node:crypto');
const { raffleChannelAccess, raffleSubscriptionFor } = require('../cloud/raffle-membership.js');

const TOKEN = process.env.TG_BOT_TOKEN || '';
const BOT = Number(TOKEN.split(':')[0]);
const SECRET = createHash('sha256').update(TOKEN).digest('hex').slice(0, 32);
const API = 'https://santa.speccof.ru/api/tg/raffle-sync';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function telegram(method, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(12000),
      });
      const data = await response.json();
      if (data.ok) return data.result;
      if (data.error_code !== 429) return null;
      await sleep((data.parameters?.retry_after || 1) * 1000);
    } catch {
      if (method === 'sendMessage') return null;
      await sleep(500);
    }
  }
  return null;
}

async function site(body) {
  const response = await fetch(API, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Relay-Secret': SECRET },
    body: JSON.stringify(body), signal: AbortSignal.timeout(55000),
  });
  if (!response.ok) throw Error('HTTP ' + response.status);
  return response.json();
}

async function main() {
  if (!Number.isSafeInteger(BOT) || BOT <= 0) throw Error('Bot token missing');
  const access = await raffleChannelAccess(telegram, BOT);
  if (access.some((channel) => !channel.administrator)) throw Error('Channel access denied');
  const sampleKey = process.env.RAFFLE_SAMPLE_KEY || undefined;
  const before = await site({ mode: 'candidates', sampleKey });
  console.log('RAFFLE_SCAN=' + JSON.stringify({
    senders: before.checkedSenders, shipments: before.checkedShipments, candidates: before.candidates.length,
    sample: before.detail && { shipped: before.detail.rounds, tickets: before.detail.issued.map((ticket) => ticket.round) },
  }));
  const items = [];
  for (let first = 0; first < before.candidates.length; first += 5) {
    items.push(...await Promise.all(before.candidates.slice(first, first + 5).map(async (candidate) => ({
      uid: candidate.uid, chatId: candidate.chatId,
      membership: candidate.chatId && candidate.missing.length ? await raffleSubscriptionFor(telegram, BOT, candidate.chatId, access) : undefined,
    }))));
    if (first + 5 < before.candidates.length) await sleep(400);
  }
  const counts = {};
  for (const item of items) if (item.membership) counts[item.membership] = (counts[item.membership] || 0) + 1;
  console.log('RAFFLE_MEMBERSHIP=' + JSON.stringify(counts));
  const result = await site({ mode: 'apply', sampleKey, items });
  console.log('RAFFLE_APPLIED=' + JSON.stringify({
    ...result.summary, sample: result.detail && { shipped: result.detail.rounds, tickets: result.detail.issued.map((ticket) => ticket.round) },
  }));
  const sent = {};
  const failed = {};
  for (const { kind, message } of result.deliveries) {
    const { method = 'sendMessage', ...payload } = message;
    const delivered = await telegram(method, { ...payload, parse_mode: 'HTML', disable_web_page_preview: true });
    const counter = delivered ? sent : failed;
    counter[kind] = (counter[kind] || 0) + 1;
    await sleep(100);
  }
  console.log('RAFFLE_DELIVERY=' + JSON.stringify({ sent, failed }));
}

main().catch((error) => { console.error(/^(?:HTTP \d+|Bot token missing|Channel access denied)$/.test(error.message) ? error.message : 'Raffle reconciliation failed'); process.exitCode = 1; });
