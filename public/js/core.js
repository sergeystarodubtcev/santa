/*
 * Ядро тайного Санты Кофеманьяков.
 * Один и тот же код работает и на сервере (Node.js), и в браузере (демо-режим без бэкенда).
 * Вся бизнес-логика + маршрутизатор API: хост (сервер или демо) отвечает только за
 * хранение базы, хеширование паролей и подпись токенов.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SantaCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DAY = 24 * 60 * 60 * 1000;

  const DEFAULT_SETTINGS = {
    regOpen: true,
    sendStart: '2026-12-01T00:00:00+03:00',
    sendEnd: '2026-12-10T23:59:59+03:00',
    budgetMin: null,
    budgetMax: null,
    announcement: '',
    chatUrl: 'https://t.me/coffeemaniacs_channel/10490',
    // модерация анкет: выключена — все анкеты сразу в игре; включена — ждут решения организаторов
    moderation: false,
    // второй круг: запись после первой жеребьёвки и свои даты отправки
    round2Open: true,
    round2SendStart: '2026-12-11T00:00:00+03:00',
    round2SendEnd: '2026-12-20T23:59:59+03:00',
    // рассылка с личного аккаунта организатора тем, у кого нет бота (можно выключить в админке)
    userTg: true,
  };

  // Распознавание города в адресе (cities.js): в Node — require, в браузере — глобальный SantaCities
  const Cities = (function () {
    try { if (typeof require === 'function') return require('./cities.js'); } catch (e) { /* нет файла */ }
    return typeof self !== 'undefined' && self.SantaCities ? self.SantaCities : null;
  })();
  const detectCity = (address) => (Cities ? Cities.detect(address) : '');

  const PREFS = { coffee: 'Кофейное', noncoffee: 'Некофейное', any: 'Удивите меня' };

  class SantaError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }
  const fail = (status, message) => { throw new SantaError(status, message); };

  function emptyDb() {
    return {
      version: 1,
      users: [],
      participations: {},
      pairs: [],
      drawnAt: null,
      drawn2At: null,
      // Волны: { n, start, end, status: open (запись) | drawn (пары розданы) | closed (остановлена), drawnAt, closedAt }
      waves: [{ n: 1, start: DEFAULT_SETTINGS.sendStart, end: DEFAULT_SETTINGS.sendEnd, status: 'open', drawnAt: null }],
      wavesV2: true, // у волн есть подтверждение жеребьёвки (confirmedAt)
      // Участники волн 2+ — «подтаблица»: { [userId]: { round, status, reason, priority, addedAt, confirmedAt } }
      // status: waiting (лист ожидания следующей волны) | invited (ждём подтверждения) | confirmed | declined
      wave2: {},
      // Анкеты для конкретных волн (если человек записался в следующую волну и поправил данные): { [userId]: { [n | 'next']: анкета } }
      waveAnketas: {},
      // Анонимная переписка Санты и получателя: [{ id, round, santaId, recipientId, from: 'santa'|'recipient', text, at }]
      messages: [],
      // Личный Telegram-аккаунт организатора: пишет тем, у кого не подключён бот (через ретранслятор)
      userAcc: { status: 'off' },
      userOutbox: [],
      notifications: [],
      shipmentFollowups: {},
      broadcasts: [],
      settings: Object.assign({}, DEFAULT_SETTINGS),
      // Telegram-бот: состояние диалогов, чаты админов, отправленные напоминания
      tgState: {},
      tgAdmins: [],
      tgReminders: {},
    };
  }

  function ensure(db) {
    const hadWaves = Array.isArray(db.waves) && db.waves.length > 0;
    const base = emptyDb();
    for (const k of Object.keys(base)) if (db[k] === undefined) db[k] = base[k];
    db.settings = Object.assign({}, DEFAULT_SETTINGS, db.settings || {});
    if (db.settings.chatUrl === 'https://t.me/c/1641902727/156432') db.settings.chatUrl = DEFAULT_SETTINGS.chatUrl;
    // волны из старого формата (первый и второй круг)
    if (!hadWaves) {
      const st = db.settings;
      db.waves = [{ n: 1, start: st.sendStart, end: st.sendEnd, status: db.drawnAt ? 'drawn' : 'open', drawnAt: db.drawnAt || null }];
      const has2 = db.drawn2At || Object.keys(db.wave2 || {}).length || db.pairs.some((x) => x.round === 2)
        || Object.values(db.participations).some((x) => x && x.round === 2);
      if (has2) db.waves.push({ n: 2, start: st.round2SendStart, end: st.round2SendEnd, status: db.drawn2At ? 'drawn' : 'open', drawnAt: db.drawn2At || null });
    }
    // те, кто записался во вторую волну до появления подтверждения, — ждут подтверждения
    for (const uid of Object.keys(db.participations)) {
      const p = db.participations[uid];
      if (p && p.round === 2 && !db.wave2[uid] && !((db.serviceWaves || {})[uid] || {})[2] && !((db.waveWithdrawals || {})[uid] || {})[2]) db.wave2[uid] = { round: 2, status: 'invited', reason: 'new', priority: 0, addedAt: p.joinedAt || 0 };
    }
    for (const w of Object.values(db.wave2)) if (w && w.round === undefined) w.round = w.status === 'waiting' ? null : 2;
    if (!Array.isArray(db.messages)) db.messages = [];
    // раньше жеребьёвка публиковалась сразу — такие волны считаем подтверждёнными
    if (!db.wavesV2) {
      db.waves.forEach((w) => { if (w.drawnAt && !w.confirmedAt) w.confirmedAt = w.drawnAt; });
      db.wavesV2 = true;
    }
    return db;
  }

  // ---------- helpers ----------
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max || 500);
  const fmtDay = (iso) => { try { return new Date(Date.parse(iso)).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' }); } catch (e) { return String(iso).slice(0, 10); } };

  function normPhone(v) {
    let d = String(v || '').replace(/\D/g, '');
    if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
    if (d.length === 10) d = '7' + d;
    if (d.length < 10 || d.length > 15) fail(400, 'Проверьте номер телефона');
    return '+' + d;
  }

  function normTg(v) {
    let t = String(v || '').trim()
      .replace(/^https?:\/\/(www\.)?(t\.me|telegram\.me)\//i, '')
      .replace(/^@/, '')
      .toLowerCase();
    if (!/^[a-z0-9_]{4,32}$/.test(t)) fail(400, 'Ник в Telegram: 4–32 символа, латиница, цифры и _');
    return t;
  }

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100, b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  function newId(ctx) { return ctx.id ? ctx.id() : Math.random().toString(36).slice(2, 12) + Date.now().toString(36); }

  function getUser(db, id) {
    const u = db.users.find((x) => x.id === id);
    if (!u) fail(401, 'Пользователь не найден, войдите заново');
    return u;
  }

  function publicUser(u) {
    return { id: u.id, name: u.name, phone: u.phone, tg: u.tg, createdAt: u.createdAt, banned: !!u.banned, tgLinked: !!u.tgChatId };
  }

  // Статус модерации анкеты: pending — ждёт проверки, approved — допущена к жеребьёвке, rejected — отклонена.
  const modStatus = (p) => (p && p.moderation) || 'pending';
  // Все анкеты в игре (для счётчика): не забаненные и не отклонённые.
  // ---------- волны ----------
  // Волна участника: 1 — по умолчанию, n — записался в волну n, 0 — лист ожидания следующей волны.
  const roundOf = (p) => (p && p.round != null ? p.round : 1);
  const pairRound = (pair) => (pair && pair.round > 1 ? pair.round : 1);
  const waveOf = (db, n) => (db.waves || []).find((w) => w.n === n) || null;
  const lastWave = (db) => (db.waves || [])[(db.waves || []).length - 1] || null;
  const FINAL_WAVE = 3;
  const finalEnrollmentClosed = (db) => (lastWave(db) || {}).n >= FINAL_WAVE && !openWave(db);
  const openWave = (db) => (db.waves || []).find((w) => w.status === 'open') || null; // куда сейчас записываются
  const drawnFor = (db, n) => { const w = waveOf(db, n); return w ? w.drawnAt || null : null; };
  function setDrawn(db, n, at) {
    const w = waveOf(db, n);
    if (!w) return;
    w.drawnAt = at || null;
    w.confirmedAt = null; // новые пары участники увидят только после подтверждения организатором
    if (w.status !== 'closed') w.status = at ? 'drawing' : 'open';
    if (n === 1) db.drawnAt = at || null; // совместимость: «первая жеребьёвка прошла»
    if (n === 2) db.drawn2At = at || null;
  }
  // Пары волны видны участникам только после подтверждения организатором
  const published = (db, n) => { const w = waveOf(db, n); return !!(w && w.confirmedAt); };
  function datesFor(db, n) {
    const w = waveOf(db, n) || waveOf(db, 1) || { start: db.settings.sendStart, end: db.settings.sendEnd };
    return { start: w.start, end: w.end };
  }
  const waveName = (n) => `${n}-я волна`;
  const waveIn = (n) => `${n}-й волне`; // «во 2-й волне»
  const waveTo = (n) => `${n}-ю волну`; // «во 2-ю волну»
  // С учётом переключателя: при выключенной модерации «ожидающие» считаются одобренными
  const modEff = (db, p) => { const m = modStatus(p); return m === 'pending' && !db.settings.moderation ? 'approved' : m; };
  function activeParticipants(db) {
    return db.users.filter((u) => !u.banned && db.participations[u.id] && modStatus(db.participations[u.id]) !== 'rejected');
  }
  // Второй круг — подтаблица db.wave2. status: invited (ждём подтверждения) | confirmed (участвует) | declined (отказался).
  // reason: new (записался после 1-й жеребьёвки) | victim (его Санта не отправил подарок) | admin (пригласил организатор).
  // priority: чем выше, тем раньше ему подбирают надёжного Санту (пострадавшим — максимальный).
  const W2_PRIORITY = 100;
  const wave2Of = (db, uid) => (db.wave2 || {})[uid] || null;
  const serviceWaves = (db, uid) => (db.serviceWaves || {})[uid] || {};
  const inWave = (db, uid, n) => { const w = wave2Of(db, uid); return !!serviceWaves(db, uid)[n] || (!!w && w.status === 'confirmed' && w.round === n); };
  const myLaterWave = (db, uid) => { const w = wave2Of(db, uid); return w && w.status === 'confirmed' && w.round > 1 ? w.round : null; };
  const withdrawn = (db, uid, n) => !!((db.waveWithdrawals || {})[uid] || {})[n];
  const w2prio = (db, uid) => (wave2Of(db, uid) || {}).priority || 0;
  const hadPairIn = (db, uid, n) => !!drawnFor(db, n) && db.pairs.some((p) => pairRound(p) === n && (p.santaId === uid || p.recipientId === uid));
  function approvedParticipants(db, round) {
    return db.users.filter((u) => {
      const part = db.participations[u.id];
      if (!part || u.banned || modEff(db, part) !== 'approved') return false;
      if (!round) return true;
      if (withdrawn(db, u.id, round)) return false;
      return inWave(db, u.id, round) || (round === 1 ? roundOf(part) === 1 : hadPairIn(db, u.id, round));
    });
  }
  // Анкета получателя для конкретной волны (своя анкета волны или основная)
  function anketaFor(db, uid, n) {
    const wa = db.waveAnketas && db.waveAnketas[uid] && db.waveAnketas[uid][n];
    return wa || db.participations[uid] || {};
  }
  function ownAnketas(db, uid, part, w2) {
    if (!part) return [];
    const rounds = new Set(Object.keys(serviceWaves(db, uid)).map(Number));
    const baseRound = Number(roundOf(part));
    if (baseRound > 0 && (baseRound === 1 || !w2 || w2.round !== baseRound || w2.status === 'confirmed')) rounds.add(baseRound);
    if (w2 && w2.status === 'confirmed' && w2.round > 0) rounds.add(Number(w2.round));
    for (const p of db.pairs) {
      if (p.santaId === uid || p.recipientId === uid) rounds.add(Number(pairRound(p)));
    }
    return [...rounds].filter((round) => !withdrawn(db, uid, round)).sort((a, b) => a - b).map((round) => {
      const a = anketaFor(db, uid, round);
      return { round, usesBase: a === part, fullName: a.fullName, address: a.address, wishes: a.wishes, notes: a.notes, prefs: a.prefs };
    });
  }
  // У «пострадавшего» пары могут быть в обоих кругах — берём актуальную.
  const byRoundDesc = (a, b) => pairRound(b) - pairRound(a);
  function outPair(db, uid) {
    const list = db.pairs.filter((p) => p.santaId === uid && published(db, pairRound(p))).sort(byRoundDesc);
    return list.find((p) => p.status === 'assigned') || list[0] || null;
  }
  function inPair(db, uid) {
    const list = db.pairs.filter((p) => p.recipientId === uid && published(db, pairRound(p))).sort(byRoundDesc);
    return list.find((p) => !p.failed) || list[0] || null;
  }

  // Подстановки в рассылке: {имя}, {срок} — до какого числа отправить подарок, {осталось} — сколько дней осталось
  function fillText(db, ctx, u, text) {
    const pair = outPair(db, u.id);
    const part = db.participations[u.id];
    const round = pair ? pairRound(pair) : myLaterWave(db, u.id) || roundOf(part) || 1;
    const end = Date.parse(datesFor(db, round).end);
    const days = Math.ceil((end - ctx.now()) / DAY);
    const left = days > 0 ? `осталось ${days} ${plural(days, 'день', 'дня', 'дней')}` : 'срок уже прошёл';
    return String(text)
      .replace(/\{имя\}/gi, firstName(u.name) || u.name)
      .replace(/\{срок\}/gi, fmtDay(datesFor(db, round).end))
      .replace(/\{осталось\}/gi, left)
      .replace(/\{начало\}/gi, fmtDay(datesFor(db, round).start));
  }

  // Фото к посылке (QR-код, чек): data:URL картинки, до ~1,5 МБ
  function parsePhoto(dataUrl) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) fail(400, 'Прикрепите картинку: JPG, PNG или WEBP');
    if (m[2].length > 2100000) fail(413, 'Картинка слишком большая — до 1,5 МБ');
    return { type: m[1], data: m[2] };
  }
  // Фото видят только Санта и получатель этой пары (после подтверждения жеребьёвки) и организаторы
  // Фото, присланные в бот (file_id Telegram), ретранслятор скачивает и кладёт в хранилище: db.tgPhotoMap[file_id] = id картинки.
  // Так фото из Telegram видны и на сайте, а фото с сайта уходят в Telegram.
  const tgMapOf = (db) => db.tgPhotoMap || {};
  const pickupTgAll = (p) => (p.pickupTgPhotos || []).concat(p.pickupTgPhoto ? [p.pickupTgPhoto] : []);
  const sitePickupPhotos = (db, p) => [...new Set((p.pickupPhotos || []).concat(pickupTgAll(p).map((f) => tgMapOf(db)[f]).filter(Boolean)))];
  const tgOnlyPickup = (db, p) => pickupTgAll(p).filter((f) => !tgMapOf(db)[f]);
  const trackPhotoOf = (db, p) => p.photoId || (p.tgPhoto && tgMapOf(db)[p.tgPhoto]) || null;
  // какие фото из бота ещё не скачаны (для ретранслятора)
  function tgPhotosNeeded(db, limit) {
    const map = tgMapOf(db), bad = db.tgPhotoFail || {};
    const all = new Set();
    const add = (file) => { if (file && !map[file] && (bad[file] || 0) < 3) all.add(file); };
    for (const p of db.pairs) [p.tgPhoto, ...pickupTgAll(p)].forEach(add);
    for (const msg of db.messages || []) add(msg.tgPhoto);
    return [...all].slice(0, limit || 5);
  }
  function storeTgPhoto(db, fileId, photoId) {
    db.tgPhotoMap = Object.assign({}, db.tgPhotoMap, { [fileId]: photoId });
  }
  function tgPhotoFailed(db, fileId) {
    db.tgPhotoFail = db.tgPhotoFail || {};
    db.tgPhotoFail[fileId] = (db.tgPhotoFail[fileId] || 0) + 1;
  }
  function photoAccess(db, uid, isAdmin, id) {
    if (!id) return false;
    if (db.pairs.some((p) => (trackPhotoOf(db, p) === id || sitePickupPhotos(db, p).includes(id))
      && (isAdmin || (!!uid && published(db, pairRound(p)) && (p.santaId === uid || (p.recipientId === uid && p.status !== 'assigned')))))) return true;
    const map = tgMapOf(db);
    return (db.messages || []).some((msg) => msg.tgPhoto && map[msg.tgPhoto] === id
      && (uid === msg.santaId || uid === msg.recipientId) && published(db, msg.round)
      && db.pairs.some((p) => p.santaId === msg.santaId && p.recipientId === msg.recipientId && pairRound(p) === msg.round));
  }

  // ---------- анонимная переписка: Санта ↔ получатель (по паре конкретной волны) ----------
  // to: 'recipient' — Санта пишет своему получателю; 'santa' — получатель пишет своему Санте
  function sendMessage(db, ctx, uid, body) {
    const to = body.to === 'santa' ? 'santa' : 'recipient';
    const n = Number(body.round) || null;
    const side = to === 'recipient' ? 'santaId' : 'recipientId';
    const pair = n ? pairOfWave(db, uid, side, n) : (to === 'recipient' ? outPair(db, uid) : inPair(db, uid));
    if (!pair || !published(db, pairRound(pair))) fail(404, to === 'recipient' ? 'У вас пока нет получателя' : 'У вас пока нет Тайного Санты');
    const peer = to === 'recipient' ? pair.recipientId : pair.santaId;
    if (pair.failed || (body.expectedPeer && peer !== body.expectedPeer)) fail(409, 'Пара изменилась. Откройте переписку заново.');
    const tgPhoto = ctx.telegram ? str(body.tgPhoto, 512) : '';
    const text = str(body.text, tgPhoto ? 1024 : 1000);
    if (!text && !tgPhoto) fail(400, 'Напишите сообщение');
    const r = pairRound(pair);
    db.messages = db.messages || [];
    const from = to === 'recipient' ? 'santa' : 'recipient';
    const today = db.messages.filter((m) => m.santaId === pair.santaId && m.recipientId === pair.recipientId && m.round === r && m.from === from && ctx.now() - m.at < DAY);
    if (today.length >= 30) fail(429, 'Слишком много сообщений за сутки — продолжите завтра');
    const msg = { id: newId(ctx), round: r, santaId: pair.santaId, recipientId: pair.recipientId, from, text, at: ctx.now() };
    if (tgPhoto) msg.tgPhoto = tgPhoto;
    db.messages.push(msg);
    if (db.messages.length > 5000) db.messages = db.messages.slice(-5000);
    const target = to === 'recipient' ? pair.recipientId : pair.santaId;
    const wtag = r > 1 ? ` (${r}-я волна)` : '';
    const heading = to === 'recipient' ? `💬 Ваш Тайный Санта пишет${wtag}` : `💬 Ваш получатель пишет${wtag}`;
    notify(db, ctx, target, `${heading}: ${text ? '«' + text + '»' : '📷 Фото'}`, 'msg', 'msg');
    db.notifications[db.notifications.length - 1].msg = { round: r, reply: to === 'recipient' ? 'santa' : 'recipient',
      ...(tgPhoto ? { tgPhoto, heading, caption: text } : {}) };
    return msg;
  }
  const threadOf = (db, p) => (db.messages || []).filter((m) => m.santaId === p.santaId && m.recipientId === p.recipientId && m.round === pairRound(p)).slice(-40)
    .map((m) => ({ from: m.from, text: m.text, at: m.at,
      ...(m.tgPhoto ? { photoId: tgMapOf(db)[m.tgPhoto] || null, hasPhoto: true } : {}) }));

  // «➕ Дополнить пожелания»: дописывается к анкете (и к анкетам волн); Санты — сразу в курсе
  function addWishes(db, ctx, uid, body) {
    const part = db.participations[uid];
    if (!part) fail(400, 'Сначала заполните анкету');
    const text = str(body.text, 500);
    if (!text) fail(400, 'Напишите, что добавить');
    const add = (a) => { a.wishes = str(((a.wishes || '') + (a.wishes ? '\n' : '') + '➕ ' + text), 1500); a.updatedAt = ctx.now(); };
    add(part);
    Object.values((db.waveAnketas || {})[uid] || {}).forEach(add);
    const u = db.users.find((x) => x.id === uid);
    if (u) notifyAdmins(db, ctx, `➕ ${who(u)} дополнил пожелания: «${text}»`);
    tellSantas(db, ctx, uid, `➕ Ваш получатель дополнил пожелания: «${text}». Загляните в «Кому я дарю».`);
    return part;
  }
  // Сантам этого человека (по всем подтверждённым волнам, где посылка ещё не отправлена) — уведомление
  function tellSantas(db, ctx, uid, text) {
    db.pairs.filter((p) => p.recipientId === uid && published(db, pairRound(p)) && p.status === 'assigned')
      .forEach((p) => notify(db, ctx, p.santaId, text + (pairRound(p) > 1 ? ` (${pairRound(p)}-я волна)` : ''), 'info', 'whom'));
  }

  // Кнопки под рассылкой: действия бота/кабинета или своя ссылка (до 10 штук)
  const BUTTON_KINDS = { whom: '🎁 Кому я дарю', sent: '📦 Я отправил подарок', received: '🎉 Я получил подарок', wave: '🌊 Следующие волны', form: '📝 Моя анкета', site: '🌐 Открыть сайт',
    help: '🆘 Написать организаторам', chat: '💬 Мои переписки', chatSanta: '🎅 Написать моему Санте',
    chatRecipient: '🎁 Написать моему получателю', wishes: '➕ Дополнить пожелания', track: '📬 Проверить доставку',
    raffle: '🎟 Розыгрыш и номерки', profile: '👤 Мой профиль', rules: '📖 Правила игры',
  };
  const BROADCAST_BUTTON_LIMIT = 10;
  function cleanButtons(list) {
    if (!Array.isArray(list)) return [];
    const outB = [];
    for (const b of list) {
      if (b && Object.hasOwn(BUTTON_KINDS, b.kind)) { if (!outB.some((x) => x.kind === b.kind)) outB.push({ kind: b.kind, text: BUTTON_KINDS[b.kind] }); }
      else if (b && b.url) {
        const url = str(b.url, 300);
        if (!/^https:\/\/[^\s<>"]+$/i.test(url)) fail(400, 'Ссылка для кнопки должна начинаться с https://');
        outB.push({ text: str(b.text, 40) || 'Открыть', url });
      }
    }
    if (outB.length > BROADCAST_BUTTON_LIMIT) fail(400, `Выберите до ${BROADCAST_BUTTON_LIMIT} кнопок`);
    return outB;
  }

  // Состояние аккаунта организатора для админки — без сессии, кода и пароля
  function userAccView(db) {
    const a = db.userAcc || { status: 'off' };
    const q = db.userOutbox || [];
    return {
      enabled: db.settings.userTg !== false,
      status: a.status || 'off', error: a.error || null, me: a.me || null, updatedAt: a.updatedAt || null,
      phone: a.phone ? a.phone.replace(/^(\+?\d{2})\d+(\d{2})$/, '$1•••••$2') : null,
      pausedUntil: a.pausedUntil || null,
      queued: q.filter((x) => x.status === 'queued' || x.status === 'sending').length,
    };
  }

  // action — подсказка для Telegram-бота, какую кнопку приложить (whom, gift, moderation, …)
  function notify(db, ctx, userId, text, kind, action) {
    db.notifications.push({ id: newId(ctx), userId, text, kind: kind || 'info', action: action || null, createdAt: ctx.now(), read: false });
  }

  // Журнал для организаторов: попадает в админку и (через бота) в Telegram админам.
  const ADMINS = '@admins';
  function notifyAdmins(db, ctx, text) {
    notify(db, ctx, ADMINS, text, 'admin-log', 'admin');
  }
  // что поменялось в анкете — строками «поле: «было» → «стало»» (для уведомления организаторам)
  const ANKETA_FIELDS = [['fullName', 'ФИО'], ['address', 'ПВЗ'], ['prefs', 'тематика'], ['wishes', 'пожелания'], ['notes', 'пометки']];
  function anketaDiff(a, b) {
    const show = (k, v) => { const t = k === 'prefs' ? (PREFS[v] || v || '—') : (v || '—'); return t.length > 300 ? t.slice(0, 300) + '…' : t; };
    return ANKETA_FIELDS.filter(([k]) => (a[k] || '') !== (b[k] || '')).map(([k, l]) => `${l}: «${show(k, a[k])}» → «${show(k, b[k])}»`);
  }
  const nick = (db, id) => { const u = db.users.find((x) => x.id === id); return u ? '@' + u.tg : '(удалён)'; };
  const who = (u) => `${u.name} @${u.tg} ${u.phone}`;

  // Можно ли уйти самому: ни своя посылка, ни посылка для тебя ещё не отправлены.
  function selfRemovalBlock(db, uid) {
    if (db.pairs.some((p) => p.santaId === uid && p.status !== 'assigned')) return 'Вы уже отправили свой подарок';
    if (db.pairs.some((p) => p.recipientId === uid && p.status !== 'assigned')) return 'Ваш Тайный Санта уже отправил вам посылку';
    return null;
  }

  // Убрать участника из жеребьёвки с перестройкой цепочки: его Санта начинает дарить его получателю.
  // Возвращает текстовый отчёт для админов.
  function notifyNewRecipient(db, ctx, santaId, recipientId, round, withdrew) {
    const form = anketaFor(db, recipientId, round);
    const intro = withdrew
      ? 'Человек, которому ты должен был дарить, отказался от участия. Извини, что так вышло. Твой новый подопечный:'
      : 'Организаторы сменили получателя. Твой новый подопечный:';
    const wishes = form.wishes ? 'Пожелания: ' + form.wishes : 'Пожелания не указаны — подарок на твой вкус.';
    notify(db, ctx, santaId, `🎁 Волна ${round}. ${intro}\n\n${wishes}\n\nНовый адрес ПВЗ и данные для отправки — в разделе «Кому я дарю».`, 'warn', 'whom');
  }

  function removeFromDraw(db, ctx, uid, onlyRound, withdrew = !!onlyRound) {
    const lines = [];
    for (const round of onlyRound ? [onlyRound] : [...new Set(db.pairs.map(pairRound))]) {
    const same = (p) => pairRound(p) === round;
    const out = db.pairs.find((p) => same(p) && p.santaId === uid);
    const inc = db.pairs.find((p) => same(p) && p.recipientId === uid);
    db.pairs = db.pairs.filter((p) => !(same(p) && p.santaId === uid));
    if (inc) {
      const santaId = inc.santaId;
      const newRecipient = out ? out.recipientId : null;
      if (newRecipient && newRecipient !== santaId) {
        const wasSent = inc.status !== 'assigned';
        const replacement = { santaId, recipientId: newRecipient, status: 'assigned', track: '', sentAt: null, receivedAt: null };
        if (inc.round != null) replacement.round = inc.round;
        if (out.priority) replacement.priority = true;
        db.pairs[db.pairs.indexOf(inc)] = replacement;
        if (!onlyRound || published(db, round)) notifyNewRecipient(db, ctx, santaId, newRecipient, round, withdrew);
        lines.push(`↪️ ${nick(db, santaId)} теперь дарит ${nick(db, newRecipient)} (новый адрес отправлен ему)` + (wasSent ? ' ⚠️ его прошлая посылка уже была отправлена!' : ''));
      } else {
        db.pairs = db.pairs.filter((p) => p !== inc);
        lines.push(`⚠️ ${nick(db, santaId)} остался без получателя` + (newRecipient === santaId ? ' и без Санты (их было двое в паре)' : '') + ' — назначьте вручную в админке.');
        if (!onlyRound || published(db, round)) notify(db, ctx, santaId, 'Ваш получатель вышел из игры. Организаторы скоро назначат вам нового — мы напишем.', 'warn');
      }
    }
    }
    if (db.wave2 && db.wave2[uid] && (!onlyRound || db.wave2[uid].round === onlyRound)) delete db.wave2[uid];
    return lines;
  }

  function chainPlan(db, body) {
    const round = Number(body.round);
    if (!waveOf(db, round)) fail(404, 'Такой волны нет');
    const uid = getUser(db, body.userId).id;
    const pairs = db.pairs.filter((p) => pairRound(p) === round);
    const outgoing = pairs.find((p) => p.santaId === uid);
    let links, changes, summary;
    if (body.action === 'exclude') {
      const incoming = pairs.filter((p) => p.recipientId === uid);
      if (!outgoing && !incoming.length) fail(404, 'У участника нет пары в этой волне');
      if (incoming.length > 1) fail(409, 'У участника несколько Сант. Сначала исправьте дубли в парах.');
      links = [outgoing, ...incoming].filter(Boolean);
      const prev = incoming[0];
      const next = outgoing && outgoing.recipientId;
      changes = prev && next && prev.santaId !== next ? [[prev.santaId, next]] : [];
      summary = changes.length ? `${nick(db, prev.santaId)} → ${nick(db, next)}`
        : 'Связанные пары будут сняты. Понадобится ручное назначение оставшихся участников.';
    } else if (body.action === 'replace') {
      const next = getUser(db, body.recipientId).id;
      if (!outgoing || next === outgoing.recipientId || next === uid) fail(400, 'Выберите другого получателя');
      if (!approvedParticipants(db, round).some((u) => u.id === next)) fail(400, 'Получатель должен участвовать в этой волне');
      const holders = pairs.filter((p) => p.recipientId === next);
      if (holders.length > 1) fail(409, 'У нового получателя несколько Сант. Сначала исправьте дубли.');
      const holder = holders[0];
      if (holder && holder.santaId === outgoing.recipientId) fail(409, 'После обмена Санта будет дарить самому себе');
      links = [outgoing, ...holders];
      changes = [[uid, next]];
      if (holder) changes.push([holder.santaId, outgoing.recipientId]);
      summary = changes.map(([from, to]) => `${nick(db, from)} → ${nick(db, to)}`).join(' · ');
      if (!holder) summary += `. ${nick(db, outgoing.recipientId)} останется без Санты.`;
    } else fail(400, 'Неизвестное действие');
    if (links.some((p) => p.status !== 'assigned' || p.sentAt)) fail(409, 'В затронутой паре посылка уже была отправлена');
    return { links, changes, round, summary, revision: JSON.stringify(links.map((p) => [p.santaId, p.recipientId, p.status, !!p.ackAt, !!p.failed])) };
  }

  function deleteUser(db, uid) {
    const chatId = db.users.find((u) => u.id === uid)?.tgChatId;
    if (db.tgHelpHistory) db.tgHelpHistory = db.tgHelpHistory.filter((record) => record.uid !== uid && (chatId == null || record.chatId !== chatId));
    if (chatId != null) {
      if (db.tgHelpRecent) db.tgHelpRecent = db.tgHelpRecent.filter((entry) => entry.chatId !== chatId);
      if (db.tgHelpReportPages) db.tgHelpReportPages = db.tgHelpReportPages.filter((report) => report.chatId !== chatId);
    }
    db.users = db.users.filter((u) => u.id !== uid);
    delete db.participations[uid];
    if (db.serviceWaves) delete db.serviceWaves[uid];
    if (db.anketaArchive) delete db.anketaArchive[uid];
    if (db.tgUserPrefs) delete db.tgUserPrefs[uid];
    if (db.waveWithdrawals) delete db.waveWithdrawals[uid];
    if (db.raffle) delete db.raffle.entries[uid];
    if (db.wave2) delete db.wave2[uid];
    if (db.waveAnketas) delete db.waveAnketas[uid];
    if (db.messages) db.messages = db.messages.filter((m) => m.santaId !== uid && m.recipientId !== uid);
    if (db.userOutbox) db.userOutbox = db.userOutbox.filter((x) => x.userId !== uid || (x.status !== 'queued' && x.status !== 'sending'));
    db.notifications = db.notifications.filter((n) => n.userId !== uid);
    if (db.tgState) Object.keys(db.tgState).forEach((k) => { if (db.tgState[k] && db.tgState[k].uid === uid) delete db.tgState[k]; });
  }

  // Проблемы распределения после ручных правок
  function pairsCheck(db) {
    const res = { noRecipient: [], noSanta: [], doubleSanta: [] };
    for (const w of db.waves || []) {
      const round = w.n;
      if (!w.drawnAt) continue;
      const tag = round > 1 ? ` (${waveName(round)})` : '';
      const pairs = db.pairs.filter((p) => pairRound(p) === round);
      const players = approvedParticipants(db, round).map((u) => u.id);
      const giving = new Set(pairs.map((p) => p.santaId));
      const recvCount = {};
      pairs.forEach((p) => { recvCount[p.recipientId] = (recvCount[p.recipientId] || 0) + 1; });
      players.filter((id) => !giving.has(id)).forEach((id) => res.noRecipient.push(nick(db, id) + tag));
      players.filter((id) => !recvCount[id]).forEach((id) => res.noSanta.push(nick(db, id) + tag));
      Object.keys(recvCount).filter((id) => recvCount[id] > 1).forEach((id) => res.doubleSanta.push(nick(db, id) + tag));
    }
    return res;
  }

  function firstName(name) {
    return String(name || '').trim().split(/\s+/)[0].slice(0, 20) || 'Кофеманьяк';
  }

  // ---------- users ----------
  function register(db, ctx, body, welcome = true) {
    const name = str(body.name, 60);
    if (name.length < 2) fail(400, 'Как вас зовут?');
    const phone = normPhone(body.phone);
    const tg = normTg(body.tg);
    const password = String(body.password || '');
    if (password.length < 6) fail(400, 'Пароль — минимум 6 символов');
    if (!body.pdConsent) fail(400, 'Нужно согласие на обработку персональных данных');
    if (db.users.some((u) => u.phone === phone)) fail(409, 'Этот телефон уже зарегистрирован — войдите в кабинет');
    if (db.users.some((u) => u.tg === tg)) fail(409, 'Этот Telegram уже зарегистрирован — войдите в кабинет');
    const user = { id: newId(ctx), name, phone, tg, passHash: ctx.hash(password), createdAt: ctx.now(), banned: false, pdConsentAt: ctx.now() };
    db.users.push(user);
    if (welcome) notify(db, ctx, user.id, 'Добро пожаловать к Кофеманьякам! Заполните анкету, чтобы попасть в жеребьёвку ☕', 'info');
    return user;
  }

  function login(db, ctx, body) {
    const raw = String(body.login || '').trim();
    let user = null;
    if (raw) {
      const tg = raw.replace(/^@/, '').toLowerCase();
      user = db.users.find((u) => u.tg === tg);
      if (!user) {
        try { const p = normPhone(raw); user = db.users.find((u) => u.phone === p); } catch (e) { /* not a phone */ }
      }
    }
    if (!user || !ctx.verify(String(body.password || ''), user.passHash)) fail(401, 'Неверный логин или пароль');
    return user;
  }

  // ---------- participation ----------
  function readAnketa(db, user, body) {
    const fullName = str(body.fullName, 120);
    if (fullName.length < 3) fail(400, 'Укажите ФИО получателя посылки');
    if (body.phone != null && String(body.phone).trim()) {
      const phone = normPhone(body.phone);
      if (phone !== user.phone) {
        if (db.users.some((u) => u.id !== user.id && u.phone === phone)) fail(409, 'Этот телефон уже указан у другого участника');
        user.phone = phone;
      }
    }
    const address = str(body.address, 400);
    if (address.length < 5) fail(400, 'Укажите адрес ближайшего пункта выдачи Ozon');
    if (/(^|[\s,.])(кв|квартира|кв-ра|апарт)(\.|\s|\d|$)|подъезд|домофон|этаж/i.test(address)) {
      fail(400, 'Укажите только адрес пункта выдачи Ozon — без квартиры, подъезда и домашнего адреса');
    }
    return { fullName, address, city: detectCity(address), wishes: str(body.wishes, 1000), notes: str(body.notes, 500), prefs: PREFS[body.prefs] ? body.prefs : 'any' };
  }

  // Участник уже играет и хочет ещё и в следующую волну: анкета копируется из прошлой, её можно поправить.
  // Открыта волна n>1 — сразу участвует в ней; волны ещё нет — лист ожидания (приглашение придёт при создании волны).
  function waveJoin(db, ctx, userId, body) {
    const user = getUser(db, userId);
    if (user.banned) fail(403, 'Вы в чёрном списке. Напишите организаторам.');
    if (!db.participations[userId]) fail(400, 'Сначала заполните анкету участника');
    if ((waveOf(db, 1) || {}).status === 'open') fail(409, 'Сейчас идёт запись в первую волну — вы уже в ней');
    if (!db.settings.round2Open) fail(409, 'Запись в следующие волны сейчас закрыта');
    if (finalEnrollmentClosed(db)) fail(409, 'Запись в финальную волну закрыта');
    const ow = openWave(db);
    const target = ow && ow.n > 1 ? ow.n : null;
    if (target && withdrawn(db, userId, target)) fail(409, 'Организаторы сняли вас с участия в этой волне');
    const a = readAnketa(db, user, body);
    if (!body.agree) fail(400, target ? `Подтвердите участие в ${waveIn(target)}` : 'Подтвердите участие в следующей волне');
    db.waveAnketas = db.waveAnketas || {};
    db.waveAnketas[userId] = db.waveAnketas[userId] || {};
    const before = db.waveAnketas[userId][target || 'next'];
    db.waveAnketas[userId][target || 'next'] = Object.assign(a, { updatedAt: ctx.now() });
    if (before) {
      const diff = anketaDiff(before, a);
      if (diff.length) notifyAdmins(db, ctx, [`✏️ ${who(user)} изменил анкету ${target ? `для ${target}-й волны` : "для следующей волны"}:`].concat(diff).join('\n'));
    }
    const prev = wave2Of(db, userId);
    const already = prev && prev.round === target && prev.status === 'confirmed';
    db.wave2[userId] = Object.assign({ reason: 'self', priority: 0, addedAt: ctx.now() }, prev && (prev.round === target || prev.status === 'waiting') ? prev : {}, {
      round: target, status: target ? 'confirmed' : 'waiting', confirmedAt: target ? (already ? prev.confirmedAt : ctx.now()) : null,
    });
    if (!already) {
      notify(db, ctx, userId, target
        ? `Вы записались в ${waveTo(target)} 🌊 Отправка подарков ${fmtDay(datesFor(db, target).start)} — ${fmtDay(datesFor(db, target).end)}. Мы напишем, когда пройдёт её жеребьёвка.`
        : 'Вы в листе ожидания следующей волны 🌊 Как только организаторы её откроют, мы напишем — останется подтвердить участие.', 'success');
      notifyAdmins(db, ctx, `🌊 ${who(user)} ` + (target ? `записался в ${waveTo(target)}` : 'записался в лист ожидания следующей волны') + ' (повторное участие).');
    }
    return db.wave2[userId];
  }

  function participate(db, ctx, userId, body) {
    const user = getUser(db, userId);
    if (user.banned) fail(403, 'Вы в чёрном списке. Напишите организаторам.');
    const existing = db.participations[userId];
    if (!existing && !db.settings.regOpen) fail(409, 'Регистрация закрыта');
    // после первой жеребьёвки новые участники записываются в открытую волну или в лист ожидания следующей
    let round = existing ? roundOf(existing) : 1;
    if (!existing && (waveOf(db, 1) || {}).status !== 'open') {
      if (finalEnrollmentClosed(db)) fail(409, 'Запись в финальную волну закрыта');
      if (!db.settings.round2Open) fail(409, 'Первая жеребьёвка уже прошла, а запись в следующую волну пока закрыта');
      const ow = openWave(db);
      round = ow ? ow.n : 0;
    }
    const fullName = str(body.fullName, 120);
    if (fullName.length < 3) fail(400, 'Укажите ФИО получателя посылки');
    if (body.phone != null && String(body.phone).trim()) {
      const phone = normPhone(body.phone);
      if (phone !== user.phone) {
        if (db.users.some((u) => u.id !== userId && u.phone === phone)) fail(409, 'Этот телефон уже указан у другого участника');
        user.phone = phone;
      }
    }
    const address = str(body.address, 400);
    if (address.length < 5) fail(400, 'Укажите адрес ближайшего пункта выдачи Ozon');
    // Только ПВЗ, никаких личных адресов — защищаем участников.
    if (/(^|[\s,.])(кв|квартира|кв-ра|апарт)(\.|\s|\d|$)|подъезд|домофон|этаж/i.test(address)) {
      fail(400, 'Укажите только адрес пункта выдачи Ozon — без квартиры, подъезда и домашнего адреса');
    }
    if (!body.agree) fail(400, 'Подтвердите участие и дальнейшую отправку подарка');
    if (round !== 1 && !existing && !body.wave2) fail(400, round ? `Первая жеребьёвка уже прошла — подтвердите участие в ${waveIn(round)}` : 'Первая жеребьёвка уже прошла — подтвердите участие в следующей волне');
    const prefs = PREFS[body.prefs] ? body.prefs : 'any';
    // Новая анкета (и отклонённая после правок) уходит на модерацию; одобренная остаётся одобренной.
    const auto = !db.settings.moderation;
    const moderation = (existing && modStatus(existing) === 'approved') || auto ? 'approved' : 'pending';
    const changedFields = existing ? [['wishes', 'пожелания'], ['notes', 'особые пометки'], ['address', 'адрес ПВЗ'], ['prefs', 'тематику'], ['fullName', 'ФИО']]
      .filter(([k]) => k === 'wishes' ? (existing.wishes || '') !== str(body.wishes, 1000) : k === 'notes' ? (existing.notes || '') !== str(body.notes, 500)
        : k === 'address' ? existing.address !== address : k === 'prefs' ? existing.prefs !== prefs : existing.fullName !== fullName).map(([, l]) => l) : [];
    db.participations[userId] = {
      round,
      city: detectCity(address),
      moderation,
      moderatedAt: existing && moderation === 'approved' ? existing.moderatedAt : null,
      fullName,
      address,
      wishes: str(body.wishes, 1000),
      notes: str(body.notes, 500),
      prefs,
      joinedAt: existing ? existing.joinedAt : ctx.now(),
      updatedAt: ctx.now(),
    };
    if (existing) {
      const diff = anketaDiff(existing, db.participations[userId]);
      if (diff.length) notifyAdmins(db, ctx, [`✏️ ${who(getUser(db, userId))} изменил анкету:`].concat(diff).join('\n'));
    }
    if (changedFields.length) tellSantas(db, ctx, userId, `📝 Ваш получатель обновил анкету: ${changedFields.join(', ')}. Загляните в «Кому я дарю».`);
    if (round > 1 && body.wave2 && !inWave(db, userId, round)) {
      db.wave2[userId] = Object.assign({ reason: 'new', priority: 0, addedAt: ctx.now() }, wave2Of(db, userId) || {}, { round, status: 'confirmed', confirmedAt: ctx.now() });
    }
    if (round === 0 && !wave2Of(db, userId)) db.wave2[userId] = { round: null, status: 'waiting', reason: 'new', priority: 0, addedAt: ctx.now() };
    if (!existing && round === 0) notify(db, ctx, userId, 'Вы в листе ожидания следующей волны Тайного Санты 🎅 Как только организаторы её откроют, мы напишем — останется подтвердить участие.', 'success', auto ? 'new-anketa' : 'moderation');
    else if (!existing && round > 1) notify(db, ctx, userId, `Вы записались в ${waveTo(round)} Тайного Санты! 🎅 ` + (auto ? 'Анкета принята — ждём жеребьёвку этой волны.' : 'Анкета на модерации.'), 'success', auto ? 'new-anketa' : 'moderation');
    else if (!existing && auto) notify(db, ctx, userId, 'Анкета принята! 🎅 Вы участвуете в жеребьёвке — мы сообщим, кому дарить.', 'success', 'new-anketa');
    else if (!existing) notify(db, ctx, userId, 'Анкета отправлена на модерацию. Как только организаторы её проверят, вы попадёте в жеребьёвку 🎅', 'info', 'moderation');
    else if (modStatus(existing) === 'rejected') notify(db, ctx, userId, 'Анкета исправлена и снова отправлена на модерацию', 'info');
    return db.participations[userId];
  }

  function leave(db, ctx, userId) {
    if (db.drawnAt && db.pairs.some((p) => p.santaId === userId || p.recipientId === userId)) {
      fail(409, 'Жеребьёвка уже проведена — выйти нельзя, напишите организаторам');
    }
    delete db.participations[userId];
    if (db.serviceWaves) delete db.serviceWaves[userId];
  }

  function anketaFields(form) {
    return { fullName: form.fullName, address: form.address, wishes: form.wishes, notes: form.notes, prefs: form.prefs };
  }

  function archiveAnketa(db, ctx, user) {
    const part = db.participations[user.id];
    if (!part) fail(404, 'У участника нет анкеты');
    if (db.pairs.some((p) => p.santaId === user.id || p.recipientId === user.id)) fail(409, 'Сначала снимите участника с пар его волн');
    db.anketaArchive = db.anketaArchive || {};
    const copies = [{ round: Number(roundOf(part)), ...anketaFields(part) }];
    for (const [round, form] of Object.entries((db.waveAnketas || {})[user.id] || {})) {
      if (form) copies.push({ round: round === 'next' ? 0 : Number(round), ...anketaFields(form) });
    }
    const records = db.anketaArchive[user.id] || (db.anketaArchive[user.id] = []);
    for (const form of copies) records.push({ id: newId(ctx), archivedAt: ctx.now(), ...form });
    delete db.participations[user.id];
    if (db.wave2) delete db.wave2[user.id];
    if (db.waveAnketas) delete db.waveAnketas[user.id];
    if (db.serviceWaves) delete db.serviceWaves[user.id];
    notifyAdmins(db, ctx, `📁 Анкеты @${user.tg} перемещены в архив. Аккаунт сохранён.`);
  }

  function restoreAnketa(db, ctx, user, body) {
    if (!user.pdConsentAt) fail(409, 'У аккаунта нет подтверждённого согласия на обработку данных');
    const part = db.participations[user.id];
    const records = (db.anketaArchive || {})[user.id] || [];
    let form = records.find((item) => item.id === body.archiveId);
    if (!body.archiveId && body.backup && (body.backup.userId === user.id
        || (normTg(body.backup.tg) === user.tg && normPhone(body.backup.phone) === user.phone))) form = body.backup.form;
    if (!form) fail(404, 'Архивная анкета не найдена или не совпадают данные аккаунта');
    if (part) {
      if (!body.backup || !body.expected) fail(409, 'У аккаунта уже есть действующая анкета');
      const round = Number(body.round) || 0;
      const current = anketaFields(round ? anketaFor(db, user.id, round) : part);
      if (Object.keys(current).some((key) => (current[key] || '') !== (body.expected[key] || ''))) {
        fail(409, 'Анкета изменилась после сравнения. Обновите данные перед восстановлением.');
      }
      saveServiceAnketa(db, ctx, user, { round, form });
      return;
    }
    if (body.expected) fail(409, 'Анкета изменилась после сравнения. Обновите данные перед восстановлением.');
    db.participations[user.id] = { ...readAnketa(db, user, anketaFields(form)), round: 0, moderation: 'pending',
      joinedAt: ctx.now(), updatedAt: ctx.now() };
    notifyAdmins(db, ctx, `📂 Анкета @${user.tg} восстановлена. Выберите волну в сервисном меню.`);
  }

  function serviceSourceRounds(db, user, part, forms = ownAnketas(db, user.id, part, wave2Of(db, user.id))) {
    if (!part) return [];
    if (!user.banned && modEff(db, part) === 'approved') return forms.map((form) => form.round);
    return [...new Set(db.pairs.filter((pair) => pair.santaId === user.id || pair.recipientId === user.id).map(pairRound))].sort((a, b) => a - b);
  }

  function recreateBackupAccount(db, ctx, body) {
    const backup = body.backup;
    if (!backup || body.pdConsent !== true) fail(400, 'Подтвердите, что участник согласился на восстановление аккаунта и обработку данных');
    if (typeof body.password !== 'string' || body.password.length < 12 || body.password.length > 128) {
      fail(400, 'Задайте новый пароль от 12 до 128 символов');
    }
    if (backup.userId && db.users.some((user) => user.id === backup.userId)) fail(409, 'Этот аккаунт уже существует. Обновите сравнение.');
    const form = readAnketa(db, null, anketaFields(backup.form || {}));
    const user = register(db, ctx, { name: backup.name, tg: backup.tg, phone: backup.phone, password: body.password, pdConsent: true }, false);
    const chat = Number(backup.tgChatId);
    const linked = Number.isSafeInteger(chat) && chat > 0 && !db.users.some((other) => Number(other.tgChatId) === chat);
    if (linked) user.tgChatId = chat;
    db.participations[user.id] = { ...form, round: 0, moderation: 'pending', joinedAt: ctx.now(), updatedAt: ctx.now() };
    notify(db, ctx, user.id, 'Твой аккаунт Тайного Санты восстановлен 🎁 Анкета снова доступна в личном кабинете. Для входа используй новый пароль, который передаст организатор.', 'success', 'account-restored');
    notifyAdmins(db, ctx, `📂 Аккаунт @${user.tg} создан заново из резервной копии. Анкета восстановлена без волны.`);
    return linked;
  }

  function serviceBackupSnapshot(data) {
    if (!data || !Array.isArray(data.users) || !data.participations
        || typeof data.participations !== 'object' || Array.isArray(data.participations)) fail(400, 'Нужна резервная копия базы Santa в JSON.');
    const db = ensure(data);
    return db.users.flatMap((user) => {
      if (!user || typeof user.id !== 'string' || typeof user.tg !== 'string' || typeof user.phone !== 'string') return [];
      const part = db.participations[user.id];
      if (!part) return [];
      const rounds = serviceSourceRounds(db, user, part);
      const forms = new Map([[Number(roundOf(part)), part]]);
      for (const [round, form] of Object.entries(db.waveAnketas?.[user.id] || {})) forms.set(round === 'next' ? 0 : Number(round), form);
      return [...forms].filter(([round, form]) => Number.isInteger(round) && form
        && typeof form.fullName === 'string' && typeof form.address === 'string')
        .map(([round, form]) => ({ userId: user.id, tg: user.tg, phone: user.phone, name: user.name,
          fullName: form.fullName, tgChatId: user.tgChatId || null, round, rounds, moderation: modEff(db, part), banned: !!user.banned, form: anketaFields(form),
          recipientId: db.pairs.find((pair) => pair.santaId === user.id && pairRound(pair) === round)?.recipientId || null }));
    });
  }

  function saveServiceAnketa(db, ctx, user, body) {
    if (!user.pdConsentAt) fail(409, 'У аккаунта нет подтверждённого согласия на обработку данных');
    const uid = user.id;
    const part = db.participations[uid];
    const round = Number(body.round) || 0;
    const current = serviceSourceRounds(db, user, part);
    if (round ? !current.includes(round) : current.length) fail(409, 'Выберите текущую волну анкеты');
    if (db.pairs.some((p) => p.recipientId === uid && pairRound(p) === round && (p.sentAt || p.status !== 'assigned'))) {
      fail(409, 'На эту анкету уже отправлена посылка');
    }
    const form = { ...readAnketa(db, user, anketaFields(body.form || {})), updatedAt: ctx.now() };
    if (!part) db.participations[uid] = { ...form, round: 0, moderation: 'pending', joinedAt: ctx.now() };
    else if (!round || (Number(roundOf(part)) === round && current.length === 1 && anketaFor(db, uid, round) === part)) {
      Object.assign(part, form);
    } else {
      db.waveAnketas[uid] = { ...db.waveAnketas[uid], [round]: form };
    }
    notifyAdmins(db, ctx, `🛠 Обновлена анкета @${user.tg}${round ? ' в волне ' + round : ' без волны'}.`);
  }

  function planServiceMove(db, user, body) {
    const uid = user.id;
    const part = db.participations[uid];
    const from = Number(body.from), to = Number(body.to);
    const target = waveOf(db, to);
    if (!part || user.banned) fail(409, 'Нужна действующая анкета участника');
    if (!target || target.status === 'closed' || from === to) fail(400, 'Выберите другую действующую волну');
    const enrolled = serviceSourceRounds(db, user, part);
    if (!(from ? enrolled.includes(from) : body.from != null && !enrolled.length)) fail(409, 'Участие в исходной волне изменилось');
    if (enrolled.includes(to)) fail(409, 'Участник уже в целевой волне');
    const forUser = (p) => p.santaId === uid || p.recipientId === uid;
    if (db.pairs.some((p) => pairRound(p) === to && forUser(p))) fail(409, 'У участника уже есть пара в целевой волне');
    const source = from ? db.pairs.filter((p) => pairRound(p) === from && forUser(p)) : [];
    const incoming = source.filter((p) => p.recipientId === uid);
    const outgoing = source.filter((p) => p.santaId === uid);
    if (incoming.length > 1 || outgoing.length > 1) fail(409, 'Сначала исправьте дубли в исходной волне');
    if (incoming[0] && outgoing[0] && incoming[0].santaId === outgoing[0].recipientId) fail(409, 'В исходной волне останется участник без пары. Сначала разберите эту пару вручную.');
    const recipient = body.recipientId ? getUser(db, body.recipientId) : null;
    if (recipient && (recipient.id === uid || !approvedParticipants(db, to).some((u) => u.id === recipient.id))) fail(409, 'Выберите другого допущенного участника целевой волны');
    const holders = recipient ? db.pairs.filter((p) => pairRound(p) === to && p.recipientId === recipient.id) : [];
    if (holders.length > 1 || holders[0]?.locked) fail(409, 'Выбранный получатель уже закреплён или у него несколько Сант');
    if (source.concat(holders).some((p) => p.sentAt || p.status !== 'assigned')) fail(409, 'Одна из затронутых посылок уже отправлена');
    const previous = incoming[0] && outgoing[0] ? ` Исходная цепочка: ${nick(db, incoming[0].santaId)} → ${nick(db, outgoing[0].recipientId)}.`
      : source.length ? ' В исходной волне одна связь будет снята, оставшегося участника можно назначить вручную.' : '';
    const assignment = recipient ? ` Назначение: @${user.tg} → @${recipient.tg}.` +
      (holders[0] ? ` ${nick(db, holders[0].santaId)} → @${user.tg}.` : target.status === 'open' ? ' Остальные пары определит жеребьёвка.' : ' Входящего Санту нужно назначить отдельно.')
      : target.status === 'open' ? ' Получателя определит жеребьёвка.' : ' Пары нужно назначить отдельно.';
    const form = anketaFields(from ? anketaFor(db, uid, from) : part);
    return { from, to, recipient, holder: holders[0], form,
      summary: `@${user.tg}: ${from ? 'из волны ' + from : 'из анкет без волны'} → волна ${to}.${previous}${assignment}`,
      revision: JSON.stringify([from, to, target.status, form, part.moderation, enrolled, recipient && recipient.id, source, holders]) };
  }

  function applyServiceMove(db, ctx, user, plan) {
    const uid = user.id;
    const { from, to, recipient, holder, form } = plan;
    if (from) {
      const source = db.pairs.some((p) => pairRound(p) === from && (p.santaId === uid || p.recipientId === uid));
      if (source) removeFromDraw(db, ctx, uid, from, false);
      if (db.wave2 && db.wave2[uid]?.round === from) delete db.wave2[uid];
      db.waveWithdrawals = db.waveWithdrawals || {};
      db.waveWithdrawals[uid] = { ...db.waveWithdrawals[uid], [from]: true };
      if (db.serviceWaves?.[uid]) delete db.serviceWaves[uid][from];
    }
    const enrollment = wave2Of(db, uid);
    if (enrollment?.round === to) Object.assign(enrollment, { status: 'confirmed', confirmedAt: ctx.now(), byAdmin: true });
    else if (!from && enrollment) delete db.wave2[uid];
    if (!from && db.serviceWaves) delete db.serviceWaves[uid];
    if (db.waveWithdrawals?.[uid]) delete db.waveWithdrawals[uid][to];
    db.serviceWaves = db.serviceWaves || {};
    db.serviceWaves[uid] = { ...db.serviceWaves[uid], [to]: true };
    const part = db.participations[uid];
    const baseMoves = !from || (Number(roundOf(part)) === from && anketaFor(db, uid, from) === part);
    if (baseMoves) {
      part.round = to;
      if (db.waveAnketas[uid]) delete db.waveAnketas[uid][to];
    } else {
      db.waveAnketas[uid] = { ...db.waveAnketas[uid], [to]: { ...form, updatedAt: ctx.now() } };
    }
    Object.assign(part, { moderation: 'approved', moderatedAt: ctx.now() });
    if (recipient) {
      if (holder) {
        db.pairs[db.pairs.indexOf(holder)] = { round: to, santaId: holder.santaId, recipientId: uid, status: 'assigned' };
        if (published(db, to)) notifyNewRecipient(db, ctx, holder.santaId, uid, to, false);
      }
      db.pairs.push({ round: to, santaId: uid, recipientId: recipient.id, status: 'assigned', locked: true });
    }
    notify(db, ctx, uid, `Организаторы перевели вас в волну ${to}.` +
      (recipient && published(db, to) ? ' Ваш получатель уже в разделе «Кому я дарю».' : ''), 'info', recipient && published(db, to) ? 'whom' : null);
    notifyAdmins(db, ctx, '🛠 ' + plan.summary);
  }

  // ---------- draw ----------
  function shuffle(db, ctx, body) {
    const round = Number(body && body.round) || 1;
    const wave = waveOf(db, round);
    if (!wave) fail(404, 'Такой волны нет');
    if (wave.status === 'closed') fail(409, 'Волна остановлена — сначала возобновите её');
    if (round > 1 && !published(db, round - 1) && (waveOf(db, round - 1) || {}).status !== 'closed') fail(400, 'Сначала проведите и подтвердите жеребьёвку предыдущей волны');
    const people = approvedParticipants(db, round);
    if (people.length < 2) fail(400, `Нужно минимум 2 участника${round > 1 ? ' в ' + waveIn(round) : ''}, одобренных модерацией`);
    if (db.pairs.some((p) => pairRound(p) === round && p.status !== 'assigned') && !(body && body.force)) {
      fail(409, 'Кто-то уже отправил подарок. Перемешать заново можно только принудительно.');
    }
    const ids = people.map((u) => u.id);
    const rnd = ctx.random || Math.random;
    const shuffled = (arr) => {
      const a = arr.slice();
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    };
    // Полностью случайная раздача: каждому — случайный получатель, никто не дарит сам себе.
    // Перемешиваем, пока не получится перестановка без «самому себе» (в среднем ~3 попытки).
    const fixed = db.pairs.filter((p) => pairRound(p) === round && p.locked);
    const pinned = new Map(fixed.map((p) => [p.santaId, p.recipientId]));
    const reserved = new Set(pinned.values());
    let recipients;
    if (!fixed.length) {
      do { recipients = shuffled(ids); } while (recipients.some((r, i) => r === ids[i]));
    } else {
      const members = new Set(ids);
      if (pinned.size !== fixed.length || reserved.size !== fixed.length
          || fixed.some((p) => !members.has(p.santaId) || !members.has(p.recipientId) || p.santaId === p.recipientId)) {
        fail(409, 'Проверьте закреплённые пары перед жеребьёвкой');
      }
      const available = shuffled(ids.filter((id) => !reserved.has(id)));
      recipients = ids.map((id) => pinned.has(id) ? pinned.get(id) : available.pop());
      const free = ids.map((_, i) => i).filter((i) => !pinned.has(ids[i]));
      for (const i of free) {
        if (ids[i] !== recipients[i]) continue;
        const j = free.find((k) => k !== i);
        if (j == null) fail(409, 'С закреплёнными парами оставшийся участник дарил бы себе');
        [recipients[i], recipients[j]] = [recipients[j], recipients[i]];
      }
    }
    if (round > 1) prioritize(db, ids, recipients, round, pinned);
    // Порядок пар тоже случайный — по списку нельзя восстановить, кто кому дарит «по цепочке».
    const order = shuffled(ids.map((_, i) => i));
    const fresh = order.map((i) => ({
      round,
      santaId: ids[i],
      recipientId: recipients[i],
      ...(pinned.has(ids[i]) ? { locked: true } : {}),
      priority: round > 1 && w2prio(db, recipients[i]) > 0 ? true : undefined,
      status: 'assigned',
      track: '',
      sentAt: null,
      receivedAt: null,
    }));
    db.pairs = db.pairs.filter((p) => pairRound(p) !== round).concat(fresh);
    setDrawn(db, round, ctx.now());
    // участникам пока ничего не показываем и не пишем — сначала организатор проверяет и подтверждает пары
    notifyAdmins(db, ctx, `🎲 Жеребьёвка ${round}-й волны готова: ${fresh.length} пар. Участники их пока не видят — проверьте пары в админке и нажмите «✅ Подтвердить жеребьёвку».`);
    return { pairs: fresh.length };
  }

  // Проверка пар волны: каждый участник ровно один раз дарит и ровно один раз получает, никто не дарит сам себе
  function checkWave(db, n) {
    const pairs = db.pairs.filter((p) => pairRound(p) === n);
    const members = new Set(approvedParticipants(db, n).map((u) => u.id));
    const errs = [];
    const out = {};
    const inc = {};
    for (const p of pairs) {
      if (p.santaId === p.recipientId) errs.push(`${nick(db, p.santaId)} дарит сам себе`);
      out[p.santaId] = (out[p.santaId] || 0) + 1;
      inc[p.recipientId] = (inc[p.recipientId] || 0) + 1;
    }
    Object.keys(out).filter((id) => out[id] > 1).forEach((id) => errs.push(`${nick(db, id)} дарит несколько раз`));
    Object.keys(inc).filter((id) => inc[id] > 1).forEach((id) => errs.push(`${nick(db, id)} получает от нескольких Сант`));
    members.forEach((id) => {
      if (!out[id]) errs.push(`${nick(db, id)} никому не дарит`);
      if (!inc[id]) errs.push(`${nick(db, id)} ни от кого не получает`);
    });
    return errs;
  }

  // Подтверждение жеребьёвки: только теперь участники видят получателей и получают уведомления
  function confirmDraw(db, ctx, n) {
    const w = waveOf(db, n);
    if (!w) fail(404, 'Такой волны нет');
    if (w.status !== 'drawing') fail(409, w.confirmedAt ? 'Жеребьёвка этой волны уже подтверждена' : 'Сначала проведите жеребьёвку');
    const errs = checkWave(db, n);
    if (errs.length) fail(409, 'Пары с ошибками — исправьте перед подтверждением: ' + errs.slice(0, 5).join('; '));
    w.status = 'drawn';
    w.confirmedAt = ctx.now();
    const fresh = db.pairs.filter((p) => pairRound(p) === n);
    for (const p of fresh) {
      notify(db, ctx, p.santaId, (n > 1 ? `Жеребьёвка ${n}-й волны проведена!` : 'Жеребьёвка проведена!') + ' Загляните в «Кому я дарю» — там пожелания и данные получателя 🎁'
        + (p.priority ? ' ⭐ Ваш получатель в приоритете: в прошлой волне он остался без подарка. Пожалуйста, отправьте посылку в первую очередь!' : ''), 'success', 'whom');
    }
    notifyAdmins(db, ctx, `✅ Жеребьёвка ${n}-й волны подтверждена: участники видят своих получателей (${fresh.length} пар).`);
    return { pairs: fresh.length };
  }

  // «Изменить пару» до подтверждения: человек меняется парой со случайной другой парой той же волны.
  // side = 'santa' — новый получатель у этого Санты; 'recipient' — новый Санта у этого получателя.
  // Обмен получателями между двумя парами сохраняет правило «каждый дарит один раз и получает один раз».
  function swapPair(db, ctx, body) {
    const n = Number(body.round) || 1;
    const w = waveOf(db, n);
    if (!w) fail(404, 'Такой волны нет');
    if (w.status !== 'drawing') fail(409, 'Менять пары кнопкой можно только до подтверждения жеребьёвки');
    const pairs = db.pairs.filter((p) => pairRound(p) === n);
    const P = pairs.find((p) => (body.side === 'recipient' ? p.recipientId : p.santaId) === body.userId);
    if (!P) fail(404, 'Пара не найдена');
    const rnd = ctx.random || Math.random;
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const others = pairs.filter((q) => q !== P);
    const before = pairs.map((p) => p.santaId + '>' + p.recipientId);
    const mutual = (a, b) => pairs.some((x) => x.santaId === b && x.recipientId === a);
    // 1) обмен с одной парой
    let swaps = others.filter((q) => q.recipientId !== P.santaId && P.recipientId !== q.santaId);
    const noMutual = swaps.filter((q) => !mutual(P.santaId, q.recipientId) && !mutual(q.santaId, P.recipientId));
    if (noMutual.length) swaps = noMutual;
    if (swaps.length) {
      const Q = pick(swaps);
      [P.recipientId, Q.recipientId] = [Q.recipientId, P.recipientId];
      [P, Q].forEach((x) => { x.swappedAt = ctx.now(); x.priority = n > 1 && w2prio(db, x.recipientId) > 0 ? true : undefined; });
    } else {
      // 2) мало людей (например, трое): поворачиваем получателей трёх пар
      const triples = [];
      for (const Q of others) for (const R of others) {
        if (Q === R) continue;
        if (P.santaId !== Q.recipientId && Q.santaId !== R.recipientId && R.santaId !== P.recipientId) triples.push([Q, R]);
      }
      if (!triples.length) fail(409, 'Поменять не с кем: в волне слишком мало участников');
      const [Q, R] = pick(triples);
      const [a, b, c] = [Q.recipientId, R.recipientId, P.recipientId];
      P.recipientId = a; Q.recipientId = b; R.recipientId = c;
      [P, Q, R].forEach((x) => { x.swappedAt = ctx.now(); x.priority = n > 1 && w2prio(db, x.recipientId) > 0 ? true : undefined; });
    }
    const errs = checkWave(db, n);
    if (errs.length) fail(500, 'Внутренняя ошибка обмена: ' + errs.join('; '));
    const after = pairs.map((p) => p.santaId + '>' + p.recipientId);
    const changed = pairs.filter((p, i) => before[i] !== after[i]);
    notifyAdmins(db, ctx, `🔄 Пары ${n}-й волны изменены (до подтверждения): ` + changed.map((p) => `${nick(db, p.santaId)} → ${nick(db, p.recipientId)}`).join(', '));
    return { changed: changed.map((p) => ({ santaId: p.santaId, recipientId: p.recipientId })) };
  }

  // Автожеребьёвка в назначенное время (wave.drawAt, например 00:00): создаёт черновик пар.
  // Лист ожидания не копится: если идёт запись в волну (n > 1) — все ожидающие сразу добавляются в неё, с уведомлением.
  function absorbWaitlist(db, ctx) {
    const ow = openWave(db);
    if (!ow || ow.n < 2) return 0;
    const n = ow.n;
    const d = datesFor(db, n);
    const added = [];
    for (const uid of Object.keys(db.wave2 || {})) {
      const w = db.wave2[uid];
      const u = db.users.find((x) => x.id === uid);
      if (!w || w.status !== 'waiting' || !u || u.banned || !db.participations[uid]) continue;
      Object.assign(w, { round: n, status: 'confirmed', confirmedAt: ctx.now() });
      if (roundOf(db.participations[uid]) === 0) db.participations[uid].round = n;
      const wa = db.waveAnketas && db.waveAnketas[uid];
      if (wa && wa.next) { wa[n] = wa.next; delete wa.next; }
      notify(db, ctx, uid, `🌊 Вы добавлены в ${waveTo(n)} Тайного Санты! Отправка подарков ${fmtDay(d.start)} — ${fmtDay(d.end)}.` + (w.priority ? ' Вам отправят подарок в первую очередь ⭐' : '') + ' Мы напишем, когда пройдёт жеребьёвка и можно будет узнать, кому дарить.', 'success', 'wave');
      added.push(u);
    }
    if (added.length) notifyAdmins(db, ctx, `🌊 Из листа ожидания в ${waveTo(n)} добавлены (${added.length}): ` + added.map((u) => '@' + u.tg).join(' '));
    return added.length;
  }

  function tick(db, ctx) {
    let changed = absorbWaitlist(db, ctx) > 0;
    for (const w of db.waves || []) {
      if (w.status !== 'open' || !w.drawAt || w.drawAtDone || ctx.now() < Date.parse(w.drawAt)) continue;
      w.drawAtDone = ctx.now();
      changed = true;
      try { shuffle(db, ctx, { round: w.n }); } catch (e) {
        if (!(e instanceof SantaError)) throw e;
        notifyAdmins(db, ctx, `⚠️ Автожеребьёвка ${w.n}-й волны не прошла: ${e.message}`);
      }
    }
    return changed;
  }

  // Второй круг: участникам с приоритетом (пострадавшим) — надёжных Сант, тех, кто уже отправил подарок в первом круге.
  // recipients[i] — получатель Санты ids[i]; меняем получателей местами, не допуская «самому себе».
  function prioritize(db, ids, recipients, round, pinned) {
    const reliable = (id) => db.pairs.some((p) => pairRound(p) < round && p.santaId === id && p.status !== 'assigned');
    const locked = new Set(ids.map((_, i) => i).filter((i) => pinned.has(ids[i])));
    const order = ids.filter((id) => w2prio(db, id) > 0).sort((a, b) => w2prio(db, b) - w2prio(db, a));
    for (const p of order) {
      const i = recipients.indexOf(p);
      if (locked.has(i)) continue;
      if (reliable(ids[i])) { locked.add(i); continue; }
      const free = (s, k) => k !== i && !locked.has(k) && reliable(s) && s !== p && w2prio(db, recipients[k]) === 0;
      let j = ids.findIndex((s, k) => free(s, k) && recipients[k] !== ids[i]);
      if (j >= 0) {
        [recipients[i], recipients[j]] = [recipients[j], recipients[i]];
        locked.add(j);
        continue;
      }
      // надёжный Санта дарит как раз тому, кто дарит пострадавшему (H→X→p): перестраиваем через третьего (Z→r):
      // H→p, X→r, Z→X
      j = ids.findIndex(free);
      if (j < 0) continue;
      const z = ids.findIndex((s, k) => k !== i && k !== j && !locked.has(k) && recipients[k] !== ids[i]);
      if (z < 0) continue;
      const x = ids[i];
      recipients[i] = recipients[z];
      recipients[z] = x;
      recipients[j] = p;
      locked.add(j);
    }
  }

  function resetDraw(db, body) {
    // сброс возвращает волну к записи; участники снова видят «конверт запечатан»
    const round = Number(body && body.round) || 1;
    const wave = waveOf(db, round);
    if (!wave) fail(404, 'Такой волны нет');
    if ((db.waves || []).some((w) => w.n > round)) fail(409, 'Уже создана следующая волна — пары этой волны сбросить нельзя');
    db.pairs = db.pairs.filter((p) => pairRound(p) !== round);
    setDrawn(db, round, null);
  }

  // Новая волна (N+1): только когда в последней уже прошла жеребьёвка или она остановлена.
  // Лист ожидания получает приглашение подтвердить участие.
  function createWave(db, ctx, body) {
    const last = lastWave(db);
    if (last && last.n >= FINAL_WAVE) fail(409, 'Третья волна — финальная');
    if (last && (last.status === 'open' || last.status === 'drawing')) fail(409, `Сначала проведите и подтвердите жеребьёвку или остановите ${waveTo(last.n)}`);
    const n = last ? last.n + 1 : 1;
    // даты задаёт организатор — сами ничего не придумываем
    if (!body.start || !body.end) fail(400, 'Укажите даты отправки подарков для новой волны');
    const startT = Date.parse(body.start);
    const endT = Date.parse(body.end);
    if (isNaN(startT) || isNaN(endT)) fail(400, 'Проверьте даты волны');
    if (endT <= startT) fail(400, 'Конец отправки раньше начала');
    if (body.drawAt && isNaN(Date.parse(body.drawAt))) fail(400, 'Неверное время жеребьёвки');
    const start = body.start;
    const end = body.end;
    db.waves.push({ n, start, end, status: 'open', drawnAt: null, createdAt: ctx.now(), drawAt: body.drawAt || null });
    // лист ожидания — сразу в новую волну (без лишних подтверждений), каждому уведомление «вы добавлены»
    const invited = absorbWaitlist(db, ctx);
    // остальным участникам — предложение записаться ещё и в новую волну
    let offered = 0;
    if (db.settings.round2Open) {
      for (const u of db.users) {
        const w = wave2Of(db, u.id);
        if (u.banned || !db.participations[u.id] || (w && w.round === n)) continue;
        notify(db, ctx, u.id, `Открылась запись в ${waveTo(n)} Тайного Санты 🌊 Отправка ${fmtDay(start)} — ${fmtDay(end)}. Хотите подарить ещё один подарок и получить ещё один? Анкета подставится из прошлой волны — её можно поправить.`, 'info', 'wavejoin');
        offered++;
      }
    }
    notifyAdmins(db, ctx, `🌊 Создана ${waveName(n)}: отправка ${fmtDay(start)} — ${fmtDay(end)}.` + (invited ? ` Из листа ожидания добавлено: ${invited}.` : '') + (offered ? ` Предложение записаться отправлено участникам: ${offered}.` : ''));
    return { n, invited };
  }

  const RAFFLE_DEADLINE = Date.parse('2026-12-10T23:59:00+03:00');
  const RAFFLE_RESULTS_DAY = '10 декабря в 23:59 по Москве';
  const raffleShipment = (db, pair) => published(db, pairRound(pair)) && pair.sentAt && pair.sentAt < RAFFLE_DEADLINE
    && pair.status !== 'assigned' && !pair.failed;

  function announceRaffle(db, ctx) {
    const raffle = db.raffle = db.raffle || { entries: {}, tickets: [], draw: null };
    if (raffle.draw) fail(409, 'Розыгрыш уже завершён');
    if (raffle.announcement) return false;
    const users = db.users.filter((u) => !u.banned);
    for (const u of users) {
      notify(db, ctx, u.id,
        `Розыгрыш Тайного Санты Кофеманьяков 🎁 Отметьте отправку подарка. За каждую волну с отправкой бот начислит номерок. Розыгрыш пройдёт ${RAFFLE_RESULTS_DAY}!`, 'info', 'raffle-start');
      db.notifications[db.notifications.length - 1].broadcastId = 'raffle-announcement';
    }
    raffle.announcement = { at: ctx.now(), users: users.length };
    return true;
  }

  function notifyRaffleResults(db, ctx, raffle) {
    const winners = raffle.draw.winners;
    const numbers = winners.slice(0, 70).map(({ number, round }) => `№${number} (волна ${round})`).join(', ');
    const overflow = winners.length > 70 ? ` и ещё ${winners.length - 70}. Полный список у организаторов.` : '.';
    const winnerByUser = new Map(winners.map((t) => [t.uid, t.number]));
    for (const u of db.users.filter((user) => raffle.entries[user.id])) {
      const number = winnerByUser.get(u.id);
      const outcome = number ? `🎉 Поздравляем! Ваш номерок №${number} выиграл. Организаторы свяжутся с вами.` : 'Спасибо, что участвовали!';
      notify(db, ctx, u.id, `🎁 Итоги розыгрыша Тайного Санты\nВыигравшие номерки: ${numbers}${overflow}\n\n${outcome}`, 'success');
    }
  }
  function raffleWinnerName(db, ticket) {
    const name = firstName(db.users.find((u) => u.id === ticket.uid)?.name);
    return /^\p{L}[\p{L}'’\u002D]*$/u.test(name) ? name : 'Участник';
  }

  function rafflePublicResults(db, uid) {
    const draw = db.raffle?.draw;
    if (!draw) return null;
    return {
      winners: draw.winners.map((winner) => ({ number: winner.number, name: winner.publicName || raffleWinnerName(db, winner) })),
      own: draw.winners.find((winner) => uid && winner.uid === uid) || null,
    };
  }

  function requestRafflePrize(db, ctx, uid) {
    const winner = db.raffle?.draw?.winners.find((ticket) => uid && ticket.uid === uid);
    if (!winner) return 'unavailable';
    if (winner.prizeRequestedAt != null) return 'already';
    winner.prizeRequestedAt = ctx.now();
    notify(db, ctx, ADMINS, `Победитель с номерком №${winner.number} хочет забрать приз. Свяжитесь с ним из списка победителей в админке.`, 'admin-log', 'raffle-prize-request');
    db.notifications.at(-1).rafflePrizeUid = uid;
    return 'sent';
  }

  function raffleShipments(db, uid) {
    const users = new Set(db.users.filter((u) => !u.banned && (uid == null || u.id === uid)).map((u) => u.id));
    return db.pairs.filter((p) => users.has(p.santaId) && raffleShipment(db, p));
  }

  function missingRaffleRounds(db, uid) {
    const assigned = new Set((db.raffle?.tickets || []).filter((t) => t.uid === uid).map((t) => Number(t.round)));
    return [...new Set(raffleShipments(db, uid).map(pairRound))].filter((round) => !assigned.has(round)).sort((a, b) => a - b);
  }

  function claimRaffleTickets(db, uid) {
    const rounds = missingRaffleRounds(db, uid);
    if (!rounds.length || db.raffle?.draw) return [];
    const raffle = db.raffle = db.raffle || { entries: {}, tickets: [], draw: null };
    let number = raffle.tickets.reduce((max, ticket) => Math.max(max, ticket.number), 0);
    const tickets = rounds.map((round) => ({ uid, round, number: ++number }));
    raffle.entries[uid] = true;
    raffle.tickets.push(...tickets);
    return tickets;
  }

  function raffleReconcileCandidates(db) {
    if (db.raffle?.draw) return [];
    const assigned = new Set(db.pairs.filter((p) => !p.failed && p.status === 'assigned' && published(db, pairRound(p))).map((p) => p.santaId));
    const sent = new Set(raffleShipments(db).map((p) => p.santaId));
    return db.users.filter((u) => !u.banned).flatMap((u) => {
      const missing = missingRaffleRounds(db, u.id);
      if (!missing.length && (!assigned.has(u.id) || sent.has(u.id))) return [];
      return [{ uid: u.id, chatId: u.tgChatId || null, missing }];
    });
  }

  function raffleAudit(db, userNick) {
    const sent = raffleShipments(db);
    const user = userNick && db.users.find((u) => u.tg === normTg(userNick));
    return { checkedSenders: new Set(sent.map((p) => p.santaId)).size, checkedShipments: sent.length,
      detail: user ? {
        rounds: sent.filter((p) => p.santaId === user.id).map(pairRound).sort((a, b) => a - b),
        issued: (db.raffle?.tickets || []).filter((t) => t.uid === user.id).map(({ round, number }) => ({ round, number })),
      } : undefined };
  }

  function reconcileRaffleUser(db, ctx, user, backfill, missing = missingRaffleRounds(db, user.id)) {
    if (user.banned || db.raffle?.draw) return { kind: 'skip' };
    const name = firstName(user.name);
    const greeting = name ? name + ', привет!' : 'Привет!';
    let kind;
    let text;
    let tickets = [];
    if (missing.length) {
      tickets = claimRaffleTickets(db, user.id);
      if (!tickets.length) return { kind: 'skip' };
      kind = 'awarded';
      const detail = tickets.map(({ number, round }) => `№${number} за ${round}-ю волну`).join(', ');
      const count = tickets.length === 1 ? (backfill ? 'тебе ещё один номерок' : 'тебе номерок') : 'тебе ' + tickets.length + ' номерка';
      text = `${greeting} ${backfill ? 'Мы забыли засчитать ' : 'Начислили '}${count} — ${detail}.${backfill ? ' Уже добавили в розыгрыш.' : ''}`;
    } else if (backfill) {
      kind = 'reminder';
      text = `${greeting} Розыгрыш пройдёт ${RAFFLE_RESULTS_DAY} среди тех, кто успел отправить подарок и отметил это в боте. Если посылка уже в пути, нажми «Я отправил подарок».`;
    } else return { kind: 'skip' };
    const action = 'raffle-' + kind;
    const batch = 'raffle-wave-reconcile-20261208';
    const key = backfill ? batch + ':' + kind : action + ':' + missing.join(',');
    if (kind !== 'awarded' && db.notifications.some((n) => n.userId === user.id && n.raffleKey === key)) return { kind: 'skip' };
    notify(db, ctx, user.id, text, 'info', action);
    db.notifications.at(-1).raffleKey = key;
    return { kind, tickets };
  }

  function inviteToRaffle(db, ctx, pair, firstShipment) {
    if (!firstShipment || db.raffle?.draw || !raffleShipment(db, pair)
      || !missingRaffleRounds(db, pair.santaId).includes(pairRound(pair))) return;
    const user = db.users.find((item) => item.id === pair.santaId);
    if (user) reconcileRaffleUser(db, ctx, user, false);
  }

  function raffleView(db, uid) {
    const raffle = db.raffle;
    return { joined: !!(raffle && raffle.entries[uid]), closed: !!(raffle && raffle.draw), canClaim: !raffle?.draw && missingRaffleRounds(db, uid).length > 0,
      tickets: raffle ? raffle.tickets.filter((t) => t.uid === uid).map(({ round, number }) => ({ round, number })) : [] };
  }

  function eligibleRaffleTickets(db) {
    const raffle = db.raffle;
    if (!raffle) return [];
    const users = new Set(db.users.map((user) => user.id));
    return raffle.tickets.filter((ticket) => users.has(ticket.uid));
  }

  function raffleAdminView(db) {
    const raffle = db.raffle;
    const tickets = eligibleRaffleTickets(db);
    const byRound = {};
    const byUser = new Map();
    for (const { uid, round, number } of tickets) {
      byRound[round] = (byRound[round] || 0) + 1;
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push({ round, number });
    }
    const participants = db.users.filter((u) => byUser.has(u.id) || raffle?.entries[u.id]).map((u) => ({
      name: u.name, nick: '@' + u.tg, tickets: byUser.get(u.id) || [],
    })).sort((a, b) => (a.tickets[0]?.number ?? Infinity) - (b.tickets[0]?.number ?? Infinity) || a.nick.localeCompare(b.nick));
    return { entries: raffle ? Object.keys(raffle.entries).length : 0,
      deadline: RAFFLE_DEADLINE - 1, resultsDay: RAFFLE_RESULTS_DAY, announcement: raffle?.announcement || null, byRound, participants,
      tickets: tickets.length,
      eligible: new Set(tickets.map((t) => t.uid)).size,
      draw: raffle && raffle.draw ? { at: raffle.draw.at, winners: raffle.draw.winners.map((t) => ({
        number: t.number, round: t.round, nick: nick(db, t.uid), prizeRequested: t.prizeRequestedAt != null,
      })) } : null };
  }

  const pairOfWave = (db, uid, side, n) => db.pairs.find((p) => p[side] === uid && pairRound(p) === n && published(db, n));
  function markSent(db, ctx, userId, body) {
    const pair = body && Number(body.round) ? pairOfWave(db, userId, 'santaId', Number(body.round)) : outPair(db, userId);
    if (!pair) fail(404, 'У вас пока нет получателя');
    const firstShipment = pair.status === 'assigned';
    const tracked = firstShipment && trackedShipment(db, pair);
    pair.status = pair.status === 'received' ? 'received' : 'sent';
    pair.track = str(body && body.track, 80);
    pair.sentAt = pair.sentAt || ctx.now();
    if (body && body.tgPhoto) pair.tgPhoto = str(body.tgPhoto, 300);
    notify(db, ctx, pair.recipientId, 'Вам подарок от Деда Мороза! 🎁 Посылка уже в пути' + (pair.track ? ' (трек: ' + pair.track + ')' : '')
      + (pair.photoId || pair.tgPhoto ? '. Санта прикрепил фото (например, QR-код) — оно в «Мой подарок» в личном кабинете.' : ''), 'gift', 'gift');
    db.notifications[db.notifications.length - 1].giftRound = pairRound(pair);
    if (pair.tgPhoto) db.notifications[db.notifications.length - 1].tgPhoto = pair.tgPhoto;
    inviteToRaffle(db, ctx, pair, firstShipment);
    if (tracked) notifyFollowupEvent(db, ctx, ensureShipmentFollowup(db, ctx, pair), 'отметил отправку подарка');
    return pair;
  }

  // «📬 Заказ приехал»: код получения (и/или фото QR) — получателю уведомление «забирайте». by: 'santa' | 'admin'
  function setPickup(db, ctx, pair, body, by) {
    if (!pair) fail(404, 'Пара не найдена');
    if (pair.failed) fail(409, 'Эта пара снята');
    if (pair.status === 'received') fail(409, 'Подарок уже получен');
    const code = str(body && body.code, 100);
    // фото штрихкода / QR: с сайта — id картинок в хранилище, из бота — file_id Telegram (можно несколько)
    const photoIds = [].concat((body && body.photoIds) || []).map(String).filter((x) => /^[a-f0-9]{16,40}$/.test(x)).slice(0, 10);
    const tgPhotos = [].concat((body && body.tgPhotos) || [], body && body.tgPhoto ? [body.tgPhoto] : []).map((x) => str(x, 300)).filter(Boolean).slice(0, 10);
    if (!code && !photoIds.length && !tgPhotos.length) fail(400, 'Напишите код получения или прикрепите фото штрихкода / QR');
    const firstShipment = pair.status === 'assigned';
    const tracked = firstShipment && trackedShipment(db, pair);
    if (firstShipment) { pair.status = 'sent'; pair.sentAt = pair.sentAt || ctx.now(); }
    if (code) pair.pickupCode = code;
    if (pair.pickupTgPhoto) { pair.pickupTgPhotos = [pair.pickupTgPhoto]; delete pair.pickupTgPhoto; }
    if (photoIds.length) pair.pickupPhotos = [...new Set((pair.pickupPhotos || []).concat(photoIds))].slice(-20);
    if (tgPhotos.length) pair.pickupTgPhotos = (pair.pickupTgPhotos || []).concat(tgPhotos).slice(-20);
    inviteToRaffle(db, ctx, pair, firstShipment);
    pair.arrivedAt = ctx.now();
    pair.pickupBy = by;
    const r = pairRound(pair);
    const nPh = photoIds.length + tgPhotos.length;
    notify(db, ctx, pair.recipientId, `📬 Ваш подарок${r > 1 ? ` (${r}-я волна)` : ''} приехал в пункт выдачи — можно забирать! 🎁`
      + (code ? `\nКод получения: ${code}` : '') + (nPh ? `\n📷 Штрихкод / QR — на фото${photoIds.length ? ' (и в «Мой подарок» в личном кабинете)' : ''}.` : '')
      + '\nКогда заберёте — нажмите «🎉 Я получил подарок».', 'gift', 'gift');
    const n = db.notifications[db.notifications.length - 1];
    n.giftRound = r;
    n.buttons = [{ kind: 'received' }];
    if (tgPhotos.length) { n.tgPhoto = tgPhotos[0]; n.tgPhotos = tgPhotos; n.tgCaption = '📬 Штрихкод / QR для получения'; }
    if (photoIds.length) { n.sitePhotos = photoIds; n.tgCaption = '📬 Штрихкод / QR для получения'; }
    if (tracked) notifyFollowupEvent(db, ctx, ensureShipmentFollowup(db, ctx, pair), 'отметил отправку подарка');
    if (by === 'admin') notify(db, ctx, pair.santaId, `📬 Организатор передал вашему получателю код получения${r > 1 ? ` (${r}-я волна)` : ''}. Спасибо, Санта!`, 'info');
    // организаторам — что передано, с теми же фото (в бот)
    notifyAdmins(db, ctx, `📬 ${by === 'admin' ? 'Организатор прикрепил' : nick(db, pair.santaId) + ' передал'} для ${nick(db, pair.recipientId)}${by === 'admin' ? ` (Санта ${nick(db, pair.santaId)})` : ''}${r > 1 ? ` (${r}-я волна)` : ''}: `
      + [code ? `код ${code}` : '', nPh ? `📷 фото: ${nPh}` : ''].filter(Boolean).join(', ') + '. Получатель уведомлён.');
    const an = db.notifications[db.notifications.length - 1];
    if (tgPhotos.length) an.tgPhotos = tgPhotos;
    if (photoIds.length) an.sitePhotos = photoIds;
    if (nPh) an.tgCaption = `📬 Штрихкод / QR для ${nick(db, pair.recipientId)}`;
    return pair;
  }

  function markReceived(db, ctx, userId, body) {
    const pair = body && Number(body.round) ? pairOfWave(db, userId, 'recipientId', Number(body.round))
      : db.pairs.filter((p) => p.recipientId === userId && published(db, pairRound(p))).sort(byRoundDesc).find((p) => p.status === 'sent') || inPair(db, userId);
    if (!pair) fail(404, 'Подарок не найден');
    if (pair.status === 'assigned') fail(409, 'Ваш Санта ещё не отметил отправку');
    if (pair.status === 'received') return pair;
    pair.status = 'received';
    pair.receivedAt = ctx.now();
    notify(db, ctx, pair.santaId, 'Ваш подарок получен! Спасибо, что вы настоящий Санта ☕✨', 'success');
    return pair;
  }

  // ---------- views ----------
  function deadlineNotice(db, now, pair) {
    if (!pair || pair.status !== 'assigned') return null;
    const dates = datesFor(db, pairRound(pair));
    const start = Date.parse(dates.start);
    const end = Date.parse(dates.end);
    if (now < start) {
      const d = Math.ceil((start - now) / DAY);
      return { kind: 'info', text: `Отправка подарков начнётся через ${d} ${plural(d, 'день', 'дня', 'дней')} — успейте собрать посылку!` };
    }
    if (now <= end) {
      const d = Math.max(1, Math.ceil((end - now) / DAY));
      return {
        kind: d <= 3 ? 'danger' : 'warn',
        text: `У ВАС ${d} ${plural(d, 'ДЕНЬ', 'ДНЯ', 'ДНЕЙ')}, ЧТОБЫ УСПЕТЬ ОТПРАВИТЬ ПОДАРОК`,
        daysLeft: d,
      };
    }
    return { kind: 'danger', text: 'Срок отправки прошёл! Срочно отправьте подарок и отметьте это в кабинете, иначе — чёрный список 🛑' };
  }

  function me(db, ctx, userId) {
    const user = getUser(db, userId);
    const now = ctx.now();
    const part = db.participations[userId];
    const w2 = wave2Of(db, userId);
    const ow = openWave(db);
    const ownForms = ownAnketas(db, userId, part, w2);
    const round = ownForms.at(-1)?.round || (part ? 0 : (db.drawnAt ? (ow ? ow.n : 0) : 1));
    const out = {
      user: publicUser(user),
      participation: part ? Object.assign({}, part, { moderation: modEff(db, part) }) : null,
      ownAnketas: ownForms,
      round,
      drawn: !!drawnFor(db, round),
      dates: datesFor(db, round || 1),
    };
    out.wave2 = w2 ? { status: w2.status, reason: w2.reason, priority: w2.priority || 0, round: w2.round || null,
      dates: w2.round ? datesFor(db, w2.round) : null, drawn: w2.round ? !!drawnFor(db, w2.round) : false,
      open: w2.round ? (waveOf(db, w2.round) || {}).status === 'open' : false } : null;
    const mine = outPair(db, userId);
    const recipientView = (p) => {
      const r = db.users.find((u) => u.id === p.recipientId) || {};
      const rp = anketaFor(db, p.recipientId, pairRound(p));
      return {
        // получатель анонимный: только телефон, адрес ПВЗ и пожелания (имя, ФИО и ник Санте не показываем)
        recipient: { phone: r.phone, address: rp.address, wishes: rp.wishes, notes: rp.notes, prefs: rp.prefs },
        status: p.status, track: p.track, sentAt: p.sentAt, receivedAt: p.receivedAt,
        round: pairRound(p), priority: !!p.priority, ackAt: p.ackAt || p.sentAt || null, dates: datesFor(db, pairRound(p)),
        photoId: trackPhotoOf(db, p), tgPhoto: !!p.tgPhoto && !trackPhotoOf(db, p),
        pickupCode: p.pickupCode || null, arrivedAt: p.arrivedAt || null, pickupPhotos: sitePickupPhotos(db, p), pickupTgCount: tgOnlyPickup(db, p).length,
        messages: threadOf(db, p),
      };
    };
    // все подтверждённые пары по волнам (у повторного участника их несколько)
    out.assignments = db.pairs.filter((p) => p.santaId === userId && published(db, pairRound(p))).sort((a, b) => pairRound(a) - pairRound(b)).map(recipientView);
    out.incomings = db.pairs.filter((p) => p.recipientId === userId && published(db, pairRound(p))).sort((a, b) => pairRound(a) - pairRound(b))
      .map((p) => ({ status: p.status, track: p.track, sentAt: p.sentAt, receivedAt: p.receivedAt, failed: !!p.failed && p.status === 'assigned', round: pairRound(p),
        photoId: p.status !== 'assigned' ? trackPhotoOf(db, p) : null, tgPhoto: p.status !== 'assigned' && !!p.tgPhoto && !trackPhotoOf(db, p), messages: threadOf(db, p),
        pickupCode: p.pickupCode || null, pickupPhotos: p.status !== 'assigned' ? sitePickupPhotos(db, p) : [], pickupTgCount: tgOnlyPickup(db, p).length, arrivedAt: p.arrivedAt || null }));
    // запись в следующую волну: открыта волна n>1 — «записаться», волны нет — «лист ожидания»
    const ow2 = openWave(db);
    const target = ow2 && ow2.n > 1 ? ow2 : null;
    const w1open = (waveOf(db, 1) || {}).status === 'open';
    const inTarget = target ? inWave(db, userId, target.n) : w2?.status === 'waiting';
    out.nextWave = !part || user.banned || w1open || !db.settings.round2Open || finalEnrollmentClosed(db) || (target && withdrawn(db, userId, target.n)) ? null : {
      n: target ? target.n : null, start: target ? target.start : null, end: target ? target.end : null,
      joined: !!inTarget, invited: !!(w2 && target && w2.round === target.n && w2.status === 'invited'),
      anketa: (() => { const wa = (db.waveAnketas || {})[userId] || {}; const a = target && inTarget ? anketaFor(db, userId, target.n)
        : wa[target ? target.n : 'next'] || wa.next || out.ownAnketas.filter((entry) => !target || entry.round < target.n).pop() || part;
        return { fullName: a.fullName, address: a.address, wishes: a.wishes, notes: a.notes, prefs: a.prefs }; })(),
    };
    if (mine) {
      const r = db.users.find((u) => u.id === mine.recipientId) || {};
      const rp = anketaFor(db, mine.recipientId, pairRound(mine));
      out.assignment = {
        // получатель анонимный: только телефон, адрес ПВЗ и пожелания (имя, ФИО и ник Санте не показываем)
        recipient: { phone: r.phone, address: rp.address, wishes: rp.wishes, notes: rp.notes, prefs: rp.prefs },
        status: mine.status, track: mine.track, sentAt: mine.sentAt, receivedAt: mine.receivedAt,
        round: pairRound(mine), priority: !!mine.priority, ackAt: mine.ackAt || mine.sentAt || null, photoId: trackPhotoOf(db, mine), tgPhoto: !!mine.tgPhoto && !trackPhotoOf(db, mine),
      };
      out.dates = datesFor(db, pairRound(mine));
    }
    const incoming = inPair(db, userId);
    if (incoming) out.incoming = { status: incoming.status, track: incoming.track, sentAt: incoming.sentAt, receivedAt: incoming.receivedAt, failed: !!incoming.failed && incoming.status === 'assigned', round: pairRound(incoming),
      photoId: incoming.status !== 'assigned' ? trackPhotoOf(db, incoming) : null, tgPhoto: incoming.status !== 'assigned' && !!incoming.tgPhoto && !trackPhotoOf(db, incoming) };
    out.deadline = deadlineNotice(db, now, mine);
    out.drawing = db.pairs.some((p) => (p.santaId === userId || p.recipientId === userId) && (waveOf(db, pairRound(p)) || {}).status === 'drawing');
    out.notifications = db.notifications.filter((n) => (n.userId === userId || n.userId === '*') && !n.hideOnSite
      && !['raffle-invite', 'raffle-subscribe', 'raffle-check', 'raffle-unlinked'].includes(n.action)).slice(-30).reverse()
      .map((n) => n.action === 'raffle-start' ? { ...n, text: `Розыгрыш Тайного Санты Кофеманьяков 🎁 За каждую волну с отмеченной отправкой начисляется номерок. Розыгрыш — ${RAFFLE_RESULTS_DAY}.` } : n)
      .map((n) => n.msg?.tgPhoto ? { ...n, msg: { round: n.msg.round, reply: n.msg.reply } } : n);
    out.settings = publicSettings(db);
    return out;
  }

  function publicSettings(db) {
    const s = db.settings;
    const w1 = datesFor(db, 1);
    const ow = openWave(db);
    return { regOpen: s.regOpen, sendStart: w1.start, sendEnd: w1.end, budgetMin: s.budgetMin, budgetMax: s.budgetMax, announcement: s.announcement, chatUrl: s.chatUrl, moderation: !!s.moderation,
      round2Open: !!s.round2Open && !finalEnrollmentClosed(db),
      waves: (db.waves || []).map((w) => ({ n: w.n, start: w.start, end: w.end, status: w.status, drawAt: w.drawAt || null, confirmed: !!w.confirmedAt })),
      openWave: ow ? ow.n : null };
  }

  // Включить/выключить модерацию. При выключении все ожидающие сразу одобряются.
  function setModeration(db, ctx, on) {
    on = !!on;
    if (!!db.settings.moderation === on) return 0;
    db.settings.moderation = on;
    let n = 0;
    if (!on) {
      db.users.forEach((u) => {
        const p = db.participations[u.id];
        if (!u.banned && p && modStatus(p) === 'pending') {
          Object.assign(p, { moderation: 'approved', moderatedAt: ctx.now() });
          notify(db, ctx, u.id, 'Анкета одобрена ✅ Вы участвуете в жеребьёвке!', 'success');
          n++;
        }
      });
    }
    notifyAdmins(db, ctx, on
      ? '🛡 Модерация ВКЛЮЧЕНА: новые анкеты ждут вашего решения.'
      : '🛡 Модерация ВЫКЛЮЧЕНА: все анкеты сразу в игре.' + (n ? ` Одобрено ожидавших: ${n}.` : ''));
    return n;
  }

  function publicStats(db, now) {
    const people = activeParticipants(db)
      .map((u, i) => ({ name: firstName(u.name), at: db.participations[u.id].joinedAt, i }))
      .sort((a, b) => b.at - a.at || b.i - a.i);
    return {
      count: people.length,
      recent: people.slice(0, 15).map((p) => p.name),
      drawn: !!db.drawnAt,
      drawn2: !!db.drawn2At,
      openWave: (openWave(db) || {}).n || null,
      drawing: ((db.waves || []).find((w) => w.status === 'drawing') || {}).n || null,
      confirmed: ((db.waves || []).filter((w) => w.confirmedAt).pop() || {}).n || null,
      sent: db.pairs.filter((p) => p.status !== 'assigned').length,
      season: seasonRecap(db, now),
      settings: publicSettings(db),
    };
  }

  function shipmentProgress(waves, pairs) {
    const empty = () => ({ drawn: 0, noAck: 0, notSent: 0, sent: 0, received: 0 });
    const totals = empty();
    const byWave = Object.fromEntries(waves.map((wave) => [wave.n, empty()]));
    const confirmedRounds = new Set(waves.filter((wave) => wave.confirmedAt).map((wave) => wave.n));
    const pending = [];
    for (const pair of pairs) {
      const round = pairRound(pair);
      if (!confirmedRounds.has(round)) continue;
      const notSent = pair.status === 'assigned';
      const noAck = notSent && !pair.ackAt;
      for (const counts of [totals, byWave[round]]) {
        counts.drawn++;
        if (notSent) counts.notSent++;
        else counts.sent++;
        if (noAck) counts.noAck++;
        if (pair.status === 'received') counts.received++;
      }
      if (notSent) pending.push({ uid: pair.santaId, round, noAck, failed: !!pair.failed });
    }
    return { totals, byWave, pending };
  }

  function giftProgress(db) {
    return { ...shipmentProgress(db.waves, db.pairs), participants: activeParticipants(db).length };
  }

  const FOLLOWUP_LABELS = {
    investigating: 'Разбираемся',
    delivery: 'Задерживается доставка',
    extension: 'Отправит позже',
    replacement: 'Организуем замену',
  };
  const followupKey = (p) => `${pairRound(p)}:${p.santaId}:${p.recipientId}`;
  const pendingShipment = (db, p) => p.status === 'assigned' && !p.failed
    && published(db, pairRound(p)) && waveOf(db, pairRound(p))?.status !== 'closed';
  const followupFor = (db, pair) => db.shipmentFollowups?.[followupKey(pair)];
  const trackedShipment = (db, pair) => pendingShipment(db, pair) && (followupFor(db, pair) || db.shipmentFollowupTrackingAt);
  const activeShipmentFollowup = (row) => row.progress === 'assigned' && !row.replyAt;
  const seasonPairs = (db) => db.pairs.filter((p) => !p.failed && published(db, pairRound(p)));
  const followupLabel = (u) => u?.tg && !/^tg\d+$/i.test(u.tg) ? '@' + u.tg : u?.name || 'Участник удалён';

  function ensureShipmentFollowup(db, ctx, pair) {
    const key = followupKey(pair);
    return (db.shipmentFollowups ||= {})[key] ||= {
      round: pairRound(pair), santaId: pair.santaId, recipientId: pair.recipientId, trackedAt: ctx.now(),
      sender: followupLabel(db.users.find((u) => u.id === pair.santaId)),
      recipient: followupLabel(db.users.find((u) => u.id === pair.recipientId)),
    };
  }

  function trackShipmentFollowups(db, ctx) {
    if (db.shipmentFollowupTrackingAt || !seasonRecap(db, ctx.now()).visible) return false;
    db.shipmentFollowupTrackingAt = ctx.now();
    for (const pair of db.pairs) if (pendingShipment(db, pair)) ensureShipmentFollowup(db, ctx, pair);
    return true;
  }

  function notifyFollowupEvent(db, ctx, record, heading, reply) {
    notify(db, ctx, ADMINS, `Волна ${record.round}. ${record.sender} ${heading}. Получатель — ${record.recipient}.`
      + (reply ? '\n\n' + reply : ''), 'admin-log', 'followup-event');
    db.notifications.at(-1).followup = { round: record.round, santaId: record.santaId };
  }

  function replyToShipmentFollowup(db, ctx, santaId, round, recipientId, text, photo) {
    const pair = pairOfWave(db, santaId, 'santaId', Number(round));
    if (!pair || pair.recipientId !== recipientId || !pendingShipment(db, pair) || !followupFor(db, pair)?.status) {
      fail(409, 'Задержка уже закрыта. Если нужна помощь, напишите в поддержку.');
    }
    const reply = str(text, 2000);
    const attachment = str(photo, 512);
    if (!reply && !attachment) fail(400, 'Напишите ответ или приложите фото.');
    const record = ensureShipmentFollowup(db, ctx, pair);
    if (record.replyAt) return false;
    record.replyAt = ctx.now();
    record.reply = reply;
    notifyFollowupEvent(db, ctx, record, 'ответил по задержке', reply);
    if (attachment) db.notifications.at(-1).tgPhoto = attachment;
    return true;
  }

  function seasonRecap(db, now) {
    const waves = db.waves.filter((w) => w.confirmedAt);
    const deadline = Math.max(...waves.map((w) => Date.parse(datesFor(db, w.n).end)));
    const pairs = seasonPairs(db);
    const sent = pairs.filter((p) => ['sent', 'received'].includes(p.status));
    const visible = waves.some((w) => w.n === FINAL_WAVE);
    const received = sent.filter((p) => p.status === 'received').length;
    return { visible, closed: visible && Number.isFinite(deadline) && now >= deadline, waves: waves.length,
      participants: activeParticipants(db).length, sent: sent.length, inTransit: sent.length - received };
  }

  function shipmentFollowupRows(db) {
    const users = new Map(db.users.map((u) => [u.id, u]));
    const rows = new Map();
    for (const pair of db.pairs) {
      if (!pendingShipment(db, pair) && !followupFor(db, pair)) continue;
      const { santaId, recipientId } = pair;
      const sender = users.get(santaId);
      const recipient = users.get(recipientId);
      const record = followupFor(db, pair);
      rows.set(followupKey(pair), { ...record, key: followupKey(pair), round: pairRound(pair), santaId, recipientId,
        sender: followupLabel(sender), recipient: followupLabel(recipient), senderLinked: !!sender?.tgChatId, recipientLinked: !!recipient?.tgChatId,
        progress: pair.failed ? 'removed' : pair.status, sentAt: pair.sentAt || null });
    }
    for (const [key, record] of Object.entries(db.shipmentFollowups || {})) {
      if (!rows.has(key)) rows.set(key, { ...record, key, progress: 'removed' });
    }
    return [...rows.values()].sort((a, b) => Number(activeShipmentFollowup(b)) - Number(activeShipmentFollowup(a))
      || a.round - b.round || a.sender.localeCompare(b.sender, 'ru'));
  }

  function shipmentFollowupText(ctx, status, date) {
    if (!Object.hasOwn(FOLLOWUP_LABELS, status)) fail(400, 'Выберите статус.');
    const suffix = ' Если посылка уже в пути, нажмите «Я отправил подарок».';
    const reassurance = 'Здравствуйте! Не переживайте, мы понимаем, что бывают задержки.';
    if (status === 'extension') {
      const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? new Date(date + 'T00:00:00Z') : new Date(NaN);
      const today = new Date(ctx.now() + 3 * 3600000).toISOString().slice(0, 10);
      if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date || date < today) fail(400, 'Укажите дату не раньше сегодняшней.');
      const when = fmtDay(date);
      return { sender: `${reassurance} Можно отправить подарок ${when}.${suffix}`,
        recipient: `Здравствуйте! Ваш Тайный Санта немного задержался и планирует отправить подарок ${when}. Если планы изменятся, мы свяжемся с вами и поможем с заменой.` };
    }
    if (status === 'delivery') return {
      sender: reassurance + ' Спасибо, что сообщили о задержке доставки.' + suffix,
      recipient: 'Здравствуйте! Доставка вашего подарка задерживается. Пожалуйста, дайте ей ещё пару дней. Если появятся новости, мы вам напишем.',
    };
    const question = 'Здравствуйте! Подскажите, пожалуйста, что сейчас с посылкой Тайного Санты?';
    if (status === 'replacement') return { sender: question + ' Ответьте нам или отметьте отправку в боте, если подарок уже в пути. Если вы не отправите подарок или не выйдете на связь, мы будем вынуждены исключить вас из Тайного Санты.',
      recipient: 'Здравствуйте! Нам пока не удалось связаться с вашим Тайным Сантой. Мы организуем подарок сами и напишем вам, как только всё будет готово.' };
    return { sender: question + ' Если возникла задержка, напишите, когда сможете отправить подарок. Если посылка уже в пути, нажмите «Я отправил подарок» в боте.',
      recipient: 'Здравствуйте! Мы уточняем, что с вашим подарком, и свяжемся с вами, как только появятся новости. Вашу ситуацию держим на контроле.' };
  }

  function saveShipmentFollowup(db, ctx, key, status, date) {
    const pair = db.pairs.find((p) => followupKey(p) === key);
    if (!pair || !pendingShipment(db, pair)) fail(409, 'Пара изменилась или подарок уже в пути. Откройте список заново.');
    const content = shipmentFollowupText(ctx, status, date);
    const old = followupFor(db, pair);
    const due = status === 'extension' ? date : null;
    if (old?.status === status && old.date === due) return false;
    const row = shipmentFollowupRows(db).find((r) => r.key === key);
    Object.assign(ensureShipmentFollowup(db, ctx, pair), { status, date: due, updatedAt: ctx.now() });
    for (const [text, id, action] of [[content.sender, pair.santaId, 'followup-sender'], [content.recipient, pair.recipientId, 'followup-recipient']]) {
      if (!text) continue;
      notify(db, ctx, id, text, 'info', action);
      db.notifications.at(-1).followupRound = row.round;
      if (action === 'followup-sender') db.notifications.at(-1).followupRecipientId = pair.recipientId;
    }
    return true;
  }

  const SEASON_THANKS = 'Здравствуйте! Спасибо, что сыграли в Тайного Санту Кофеманьяков 🎄 Если ваш подарок ещё в пути, пожалуйста, дождитесь доставки. Когда получите его, отметьте это в боте. Если нужна помощь, напишите организаторам.';
  function seasonThanksTargets(db) {
    const manual = new Set(shipmentFollowupRows(db).filter((r) => r.progress === 'assigned' || (r.progress === 'removed' && r.status))
      .flatMap((r) => [r.santaId, r.recipientId]));
    const participants = new Set(seasonPairs(db).flatMap((p) => [p.santaId, p.recipientId]));
    return db.users.filter((u) => !u.banned && participants.has(u.id) && !manual.has(u.id));
  }
  function queueSeasonThanks(db, ctx) {
    if (db.seasonThanksAt || !seasonRecap(db, ctx.now()).closed) return 0;
    const targets = seasonThanksTargets(db);
    if (!targets.length) return 0;
    for (const user of targets) notify(db, ctx, user.id, SEASON_THANKS, 'info', 'season-thanks');
    db.seasonThanksAt = ctx.now();
    return targets.length;
  }

  function adminStateRaw(db) {
    const progress = giftProgress(db);
    const byId = Object.fromEntries(db.users.map((u) => [u.id, u]));
    return {
      settings: db.settings,
      drawnAt: db.drawnAt,
      users: db.users.map((u) => {
        const part = db.participations[u.id];
        const forms = ownAnketas(db, u.id, part, wave2Of(db, u.id));
        return Object.assign(publicUser(u), { pdConsentAt: u.pdConsentAt || null, participation: part ? Object.assign({}, part, { moderation: modEff(db, part) }) : null,
          waveAnketas: (db.waveAnketas || {})[u.id] || null, enrolledWaves: forms.map((a) => a.round), serviceSourceRounds: serviceSourceRounds(db, u, part, forms), withdrawnWaves: Object.keys((db.waveWithdrawals || {})[u.id] || {}).map(Number) });
      }),
      pairs: db.pairs.map((p) => Object.assign({}, p, {
        santa: byId[p.santaId] ? '@' + byId[p.santaId].tg : '—',
        recipient: byId[p.recipientId] ? '@' + byId[p.recipientId].tg : '—',
        photoId: trackPhotoOf(db, p), tgPhoto: p.tgPhoto && !trackPhotoOf(db, p) ? p.tgPhoto : undefined,
        pickupPhotos: sitePickupPhotos(db, p), pickupTgPhotos: tgOnlyPickup(db, p),
      })),
      pairsCheck: pairsCheck(db),
      giftProgress: progress.totals,
      shipmentFollowups: shipmentFollowupRows(db),
      drawn2At: db.drawn2At,
      waves: (db.waves || []).map((w) => {
        const pairs = db.pairs.filter((p) => pairRound(p) === w.n);
        const live = pairs.filter((p) => !p.failed);
        return Object.assign({}, w, {
          members: approvedParticipants(db, w.n).length,
          invited: w.n > 1 ? Object.values(db.wave2 || {}).filter((x) => x.round === w.n && x.status === 'invited').length : 0,
          pending: w.n === 1 ? db.users.filter((u) => !u.banned && db.participations[u.id] && roundOf(db.participations[u.id]) === 1 && modEff(db, db.participations[u.id]) === 'pending').length : 0,
          pairs: pairs.length,
          noAck: live.filter((p) => p.status === 'assigned' && !p.ackAt).length,
          notSent: live.filter((p) => p.status === 'assigned').length,
          sent: pairs.filter((p) => p.status === 'sent').length,
          received: pairs.filter((p) => p.status === 'received').length,
          failed: pairs.filter((p) => p.failed).length,
          giftProgress: progress.byWave[w.n],
        });
      }),
      waitlist: Object.values(db.wave2 || {}).filter((x) => x.status === 'waiting').length,
      wave2: Object.keys(db.wave2 || {}).map((id) => {
        const u = byId[id];
        if (!u) return null;
        const part = db.participations[id];
        const wr = db.wave2[id].round;
        const give = wr && db.pairs.find((p) => pairRound(p) === wr && p.santaId === id);
        const get = wr && db.pairs.find((p) => pairRound(p) === wr && p.recipientId === id);
        return Object.assign({ userId: id, name: u.name, tg: u.tg, banned: !!u.banned, tgLinked: !!u.tgChatId, hasAnketa: !!part,
          moderation: part ? modEff(db, part) : null, giving: give ? give.status : null, receiving: get ? get.status : null }, db.wave2[id]);
      }).filter(Boolean).sort((a, b) => (b.priority || 0) - (a.priority || 0) || (a.addedAt || 0) - (b.addedAt || 0)),
      broadcasts: (db.broadcasts || []).slice().reverse().map((b) => (b.userTg ? Object.assign({}, b, {
        uErrors: (db.userOutbox || []).filter((x) => x.broadcastId === b.id && x.status === 'failed').slice(0, 30).map((x) => '@' + x.tg + ': ' + x.error),
        uQueued: (db.userOutbox || []).filter((x) => x.broadcastId === b.id && (x.status === 'queued' || x.status === 'sending')).length,
      }) : b)),
      userAcc: userAccView(db),
      adminLog: db.notifications.filter((n) => n.userId === ADMINS).slice(-60).reverse(),
      stats: {
        users: db.users.length,
        participants: activeParticipants(db).length,
        round1: approvedParticipants(db, 1).length,
        round2: approvedParticipants(db, 2).length,
        wave2Invited: Object.values(db.wave2 || {}).filter((w) => w.status === 'invited').length,
        waitlist: Object.values(db.wave2 || {}).filter((w) => w.status === 'waiting').length,
        approved: approvedParticipants(db).length,
        pending: db.users.filter((u) => !u.banned && db.participations[u.id] && modEff(db, db.participations[u.id]) === 'pending').length,
        banned: db.users.filter((u) => u.banned).length,
        sent: db.pairs.filter((p) => p.status !== 'assigned').length,
        received: db.pairs.filter((p) => p.status === 'received').length,
      },
    };
  }

  function updateSettings(db, body, ctx) {
    const s = db.settings;
    if ('moderation' in body && ctx) setModeration(db, ctx, body.moderation);
    if ('regOpen' in body) s.regOpen = !!body.regOpen;
    if ('round2Open' in body) s.round2Open = !!body.round2Open;
    if ('userTg' in body) s.userTg = !!body.userTg;
    const setDate = (n, key, val) => {
      if (!val) return;
      if (isNaN(Date.parse(val))) fail(400, 'Неверная дата');
      const w = waveOf(db, n);
      if (w) w[key] = val;
    };
    setDate(1, 'start', body.sendStart); setDate(1, 'end', body.sendEnd);
    setDate(2, 'start', body.round2SendStart); setDate(2, 'end', body.round2SendEnd);
    if (body.sendStart && !isNaN(Date.parse(body.sendStart))) s.sendStart = body.sendStart;
    if (body.sendEnd && !isNaN(Date.parse(body.sendEnd))) s.sendEnd = body.sendEnd;
    for (const k of ['budgetMin', 'budgetMax']) {
      if (k in body) s[k] = body[k] === '' || body[k] == null ? null : Math.max(0, Number(body[k]) || 0);
    }
    if ('announcement' in body) s.announcement = str(body.announcement, 500);
    if ('chatUrl' in body) s.chatUrl = str(body.chatUrl, 200);
    return s;
  }

  // ---------- router ----------
  /**
   * ctx: { now(), hash(pw), verify(pw, hash), issueToken(payload), userId, isAdmin, checkAdmin(pw), random(), id() }
   * Возвращает { data, mutated }.
   */
  function handle(db, ctx, method, path, body) {
    body = body || {};
    const adminState = (d) => Object.assign(adminStateRaw(d), { storage: ctx.storage ? ctx.storage() : null, bot: ctx.botUsername || null });
    const needUser = () => { if (!ctx.userId) fail(401, 'Войдите в личный кабинет'); return ctx.userId; };
    const needAdmin = () => { if (!ctx.isAdmin) fail(401, 'Нужен вход в админку'); };
    const ok = (data, mutated) => ({ data: data === undefined ? { ok: true } : data, mutated: !!mutated });

    switch (method + ' ' + path) {
      case 'GET /api/health': return ok({ ok: true });
      case 'GET /api/public': return ok(publicStats(db, ctx.now()));
      case 'POST /api/register': {
        const u = register(db, ctx, body);
        return ok({ token: ctx.issueToken({ uid: u.id }), user: publicUser(u) }, true);
      }
      case 'POST /api/login': {
        const u = login(db, ctx, body);
        return ok({ token: ctx.issueToken({ uid: u.id }), user: publicUser(u) });
      }
      case 'GET /api/raffle': return ok(raffleView(db, needUser()));
      case 'POST /api/raffle/join': {
        const uid = needUser();
        const user = getUser(db, uid);
        if (user.banned) fail(403, 'Участие недоступно. Напишите организаторам.');
        const tickets = claimRaffleTickets(db, uid);
        return ok(raffleView(db, uid), !!tickets.length);
      }
      case 'GET /api/admin/raffle': needAdmin(); return ok(raffleAdminView(db));
      case 'POST /api/admin/raffle/announce': {
        needAdmin();
        const changed = announceRaffle(db, ctx);
        return ok(raffleAdminView(db), changed);
      }
      case 'POST /api/admin/raffle/sync': {
        needAdmin();
        const added = db.users.reduce((total, user) => total + claimRaffleTickets(db, user.id).length, 0);
        return ok({ ...raffleAdminView(db), added }, !!added);
      }
      case 'POST /api/admin/raffle/draw': {
        needAdmin();
        const count = Number(body.count);
        if (db.raffle?.draw) fail(409, 'Розыгрыш уже проведён');
        if (!Number.isSafeInteger(count) || count < 1) fail(400, 'Укажите число победителей');
        for (const user of db.users) claimRaffleTickets(db, user.id);
        let pool = eligibleRaffleTickets(db);
        if (count > new Set(pool.map((ticket) => ticket.uid)).size) fail(400, 'Победителей больше, чем участников с номерками');
        const raffle = db.raffle;
        const winners = [];
        for (let i = 0; i < count; i++) {
          const ticket = pool[Math.floor(ctx.random() * pool.length)];
          winners.push({ ...ticket, publicName: raffleWinnerName(db, ticket) });
          pool = pool.filter((t) => t.uid !== ticket.uid);
        }
        raffle.draw = { at: ctx.now(), winners };
        notifyRaffleResults(db, ctx, raffle);
        return ok(raffleAdminView(db), true);
      }
      case 'GET /api/me': return ok(me(db, ctx, needUser()));
      case 'POST /api/profile': {
        // исправить имя, ник в Telegram или телефон (если ошиблись при регистрации)
        const u = getUser(db, needUser());
        const name = str(body.name, 60);
        if (name.length < 2) fail(400, 'Как вас зовут?');
        const tg = normTg(body.tg);
        const phone = normPhone(body.phone);
        if (db.users.some((x) => x.id !== u.id && x.tg === tg)) fail(409, 'Этот ник в Telegram уже занят другим участником');
        if (db.users.some((x) => x.id !== u.id && x.phone === phone)) fail(409, 'Этот телефон уже указан у другого участника');
        const changes = [];
        if (u.tg !== tg) changes.push(`ник @${u.tg} → @${tg}`);
        if (u.name !== name) changes.push(`имя «${u.name}» → «${name}»`);
        if (u.phone !== phone) changes.push(`телефон ${u.phone} → ${phone}`);
        Object.assign(u, { name, tg, phone });
        if (changes.length && db.pairs.some((p) => p.santaId === u.id || p.recipientId === u.id)) {
          notifyAdmins(db, ctx, `✏️ @${tg} исправил профиль после жеребьёвки: ${changes.join(', ')}.`);
        }
        return ok(me(db, ctx, u.id), changes.length > 0);
      }
      case 'POST /api/participate': participate(db, ctx, needUser(), body); return ok(me(db, ctx, ctx.userId), true);
      case 'POST /api/wave2': {
        // участник подтверждает (или отклоняет) участие во втором круге
        const uid = needUser();
        const u = getUser(db, uid);
        const w = wave2Of(db, uid);
        if (!w) fail(404, 'Вас не приглашали в следующую волну');
        if (!w.round) fail(409, 'Следующая волна ещё не открыта — мы напишем, когда она начнётся');
        if (drawnFor(db, w.round)) fail(409, `Жеребьёвка ${w.round}-й волны уже прошла`);
        if ((waveOf(db, w.round) || {}).status === 'closed') fail(409, 'Эта волна остановлена');
        if (body.join) {
          if (!db.participations[uid]) fail(400, 'Сначала заполните анкету');
          if (w.status !== 'confirmed') {
            Object.assign(w, { status: 'confirmed', confirmedAt: ctx.now() });
            notify(db, ctx, uid, `Вы участвуете в ${waveIn(w.round)} ✅ Мы напишем, когда пройдёт её жеребьёвка.`, 'success');
            notifyAdmins(db, ctx, `🌊 ${who(u)} подтвердил участие в ${waveIn(w.round)}` + (w.priority ? ' (⭐ приоритет)' : '') + '.');
          }
        } else if (w.status !== 'declined') {
          Object.assign(w, { status: 'declined', confirmedAt: null, declinedAt: ctx.now() });
          notifyAdmins(db, ctx, `🙅 ${who(u)} отказался от ${w.round}-й волны.`);
        }
        return ok(me(db, ctx, uid), true);
      }
      case 'POST /api/leave': leave(db, ctx, needUser()); return ok(me(db, ctx, ctx.userId), true);
      case 'POST /api/account/delete': {
        // отзыв согласия на обработку персональных данных — удаляем всё о пользователе
        const uid = needUser();
        const u = getUser(db, uid);
        const inDraw = db.pairs.some((p) => p.santaId === uid || p.recipientId === uid);
        if (inDraw) {
          const block = selfRemovalBlock(db, uid);
          if (block) {
            notifyAdmins(db, ctx, `🆘 ${who(u)} хотел удалить аккаунт, но не может: ${block.toLowerCase()}. Отправлен к администратору в бота.`);
            const e = new SantaError(409, block + ' — удалить аккаунт можно только через администратора. Напишите ему, он всё решит.');
            e.code = 'need_admin';
            throw e;
          }
          if (body.confirm !== 'УДАЛИТЬ') fail(400, 'Подтвердите удаление: введите слово УДАЛИТЬ');
          const lines = removeFromDraw(db, ctx, uid);
          deleteUser(db, uid);
          notifyAdmins(db, ctx, [`🗑 ${who(u)} удалил аккаунт ПОСЛЕ жеребьёвки.`].concat(lines).join('\n'));
        } else {
          deleteUser(db, uid);
          notifyAdmins(db, ctx, body.reason === 'noform'
            ? `🗑 ${who(u)} не создал анкету — удалился самостоятельно (ответил боту «не буду участвовать»).`
            : `🗑 ${who(u)} удалил аккаунт и данные (жеребьёвки для него не было).`);
        }
        return ok(undefined, true);
      }
      case 'POST /api/sent': markSent(db, ctx, needUser(), body); return ok(me(db, ctx, ctx.userId), true);
      case 'POST /api/pickup': {
        const uid = needUser();
        const pair = Number(body.round) ? pairOfWave(db, uid, 'santaId', Number(body.round)) : outPair(db, uid);
        setPickup(db, ctx, pair, body, 'santa');
        return ok(me(db, ctx, ctx.userId), true);
      }
      case 'POST /api/ack': {
        // Санта подтверждает, что участвует и собирает посылку
        const pair = Number(body.round) ? pairOfWave(db, needUser(), 'santaId', Number(body.round)) : outPair(db, needUser());
        if (!pair) fail(404, 'У вас пока нет получателя');
        if (!pair.ackAt) pair.ackAt = ctx.now();
        return ok(me(db, ctx, ctx.userId), true);
      }
      case 'POST /api/received': markReceived(db, ctx, needUser(), body); return ok(me(db, ctx, ctx.userId), true);
      case 'POST /api/wave-join': waveJoin(db, ctx, needUser(), body); return ok(me(db, ctx, ctx.userId), true);
      case 'POST /api/track-photo': {
        const uid = needUser();
        const pair = Number(body.round) ? pairOfWave(db, uid, 'santaId', Number(body.round)) : outPair(db, uid);
        if (!pair) fail(404, 'У вас пока нет получателя');
        if (!/^[a-f0-9]{16,40}$/.test(String(body.photoId || ''))) fail(400, 'Нет фото');
        const old = pair.photoId || null;
        pair.photoId = body.photoId;
        pair.photoAt = ctx.now();
        if (pair.status !== 'assigned') {
          notify(db, ctx, pair.recipientId, '📷 Ваш Тайный Санта прикрепил фото к посылке (например, QR-код) — посмотрите в «Мой подарок» в личном кабинете.', 'gift');
        }
        return ok({ oldPhotoId: old }, true);
      }
      case 'POST /api/ask-organizer': {
        // «Уточнить данные у организатора»: Санте не хватает данных для доставки — организатор видит, о каком получателе речь
        const uid = needUser();
        const u = getUser(db, uid);
        const pair = Number(body.round) ? pairOfWave(db, uid, 'santaId', Number(body.round)) : outPair(db, uid);
        if (!pair) fail(404, 'У вас пока нет получателя');
        const r = db.users.find((x) => x.id === pair.recipientId) || {};
        const rp = anketaFor(db, pair.recipientId, pairRound(pair));
        const q = str(body.text, 1000);
        pair.askedAt = ctx.now();
        notifyAdmins(db, ctx, `❓ ${who(u)} просит уточнить данные для доставки (${pairRound(pair)}-я волна).\n`
          + `Получатель: @${r.tg || '—'} · ${rp.fullName || r.name || '—'} · ${r.phone || '—'}\nПВЗ: ${rp.address || '—'}`
          + (q ? `\nВопрос: ${q}` : '') + `\nОтветить в бот: /reply @${u.tg} текст`);
        return ok({ ok: true }, true);
      }
      case 'POST /api/msg': sendMessage(db, ctx, needUser(), body); return ok(me(db, ctx, ctx.userId), true);
      case 'POST /api/wishes-add': addWishes(db, ctx, needUser(), body); return ok(me(db, ctx, ctx.userId), true);
      case 'POST /api/notifications/read': {
        const uid = needUser();
        db.notifications.forEach((n) => { if (n.userId === uid) n.read = true; });
        return ok(undefined, true);
      }

      case 'POST /api/admin/login':
        if (!ctx.checkAdmin(String(body.password || ''))) fail(401, 'Неверный пароль администратора');
        return ok({ token: ctx.issueToken({ admin: true }) });
      case 'GET /api/admin/state': needAdmin(); return ok(adminState(db));
      case 'POST /api/admin/shuffle': needAdmin(); shuffle(db, ctx, body); return ok(adminState(db), true);
      case 'POST /api/admin/reset': needAdmin(); resetDraw(db, body); return ok(adminState(db), true);
      case 'POST /api/admin/settings': needAdmin(); updateSettings(db, body, ctx); return ok(adminState(db), true);
      case 'POST /api/admin/moderation': needAdmin(); setModeration(db, ctx, body.enabled); return ok(adminState(db), true);
      case 'POST /api/admin/ban': {
        needAdmin();
        const u = getUser(db, body.userId);
        u.banned = !!body.banned;
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/moderate': {
        needAdmin();
        getUser(db, body.userId);
        const part = db.participations[body.userId];
        if (!part) fail(404, 'У пользователя нет анкеты');
        if (!['approved', 'rejected', 'pending'].includes(body.status)) fail(400, 'Неверный статус модерации');
        if (body.status !== 'approved' && db.pairs.some((p) => p.santaId === body.userId || p.recipientId === body.userId)) {
          fail(409, 'Участник уже в паре. Сначала сбросьте жеребьёвку.');
        }
        const prev = modStatus(part);
        part.moderation = body.status;
        part.moderatedAt = ctx.now();
        part.moderationNote = str(body.note, 300);
        if (prev !== body.status) {
          if (body.status === 'approved') notify(db, ctx, body.userId, 'Анкета одобрена модераторами ✅ Вы участвуете в жеребьёвке!', 'success');
          if (body.status === 'rejected') notify(db, ctx, body.userId, 'Анкета не прошла модерацию' + (part.moderationNote ? ': ' + part.moderationNote : '') + '. Исправьте её или напишите организаторам.', 'danger');
        }
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/approve-all': {
        needAdmin();
        let n = 0;
        db.users.forEach((u) => {
          const part = db.participations[u.id];
          if (!u.banned && part && modStatus(part) === 'pending') {
            part.moderation = 'approved';
            part.moderatedAt = ctx.now();
            notify(db, ctx, u.id, 'Анкета одобрена модераторами ✅ Вы участвуете в жеребьёвке!', 'success');
            n++;
          }
        });
        return ok(Object.assign(adminState(db), { approvedNow: n }), true);
      }
      case 'GET /api/admin/service/archive': {
        needAdmin();
        return ok(db.users.flatMap((u) => ((db.anketaArchive || {})[u.id] || []).map((item) =>
          ({ ...item, userId: u.id, tg: u.tg, name: u.name }))));
      }
      case 'POST /api/admin/service/recreate': {
        needAdmin();
        const telegramLinked = recreateBackupAccount(db, ctx, body);
        return ok({ ...adminState(db), telegramLinked }, true);
      }
      case 'POST /api/admin/service/archive':
      case 'POST /api/admin/service/restore':
      case 'POST /api/admin/service/form':
      case 'POST /api/admin/service/move': {
        needAdmin();
        const user = getUser(db, body.userId);
        if (path.endsWith('/archive')) archiveAnketa(db, ctx, user);
        if (path.endsWith('/restore')) restoreAnketa(db, ctx, user, body);
        if (path.endsWith('/form')) saveServiceAnketa(db, ctx, user, body);
        if (path.endsWith('/move')) {
          const plan = planServiceMove(db, user, body);
          if (body.revision == null) return ok({ summary: plan.summary, revision: plan.revision });
          if (body.revision !== plan.revision) fail(409, 'Пары или анкета изменились. Проверьте перевод заново.');
          applyServiceMove(db, ctx, user, plan);
        }
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/delete': {
        needAdmin();
        const u = getUser(db, body.userId);
        const lines = removeFromDraw(db, ctx, u.id); // пары перестраиваются, если участник был в жеребьёвке
        deleteUser(db, u.id);
        notifyAdmins(db, ctx, [`🗑 Организатор удалил ${who(u)}.`].concat(lines).join('\n'));
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/remove-from-draw': {
        needAdmin();
        const u = getUser(db, body.userId);
        const round = body.round == null ? null : Number(body.round);
        if (round !== null) {
          if (!waveOf(db, round)) fail(404, 'Такой волны нет');
          const pairs = db.pairs.filter((p) => pairRound(p) === round && (p.santaId === u.id || p.recipientId === u.id));
          if (!pairs.length && !ownAnketas(db, u.id, db.participations[u.id], wave2Of(db, u.id)).some((a) => a.round === round)) fail(400, 'Участник не в этой волне');
          if (pairs.filter((p) => p.recipientId === u.id).length > 1) fail(409, 'У участника несколько Сант. Сначала исправьте дубли в парах.');
          if (pairs.some((p) => p.status !== 'assigned' || p.sentAt)) fail(409, 'В этой волне посылка уже отправлена');
          db.waveWithdrawals = db.waveWithdrawals || {};
          db.waveWithdrawals[u.id] = Object.assign({}, db.waveWithdrawals[u.id], { [round]: true });
          const lines = removeFromDraw(db, ctx, u.id, round);
          notify(db, ctx, u.id, `Организаторы сняли вас с участия в ${waveIn(round)}.`, 'warn');
          notifyAdmins(db, ctx, [`✂️ Организатор снял ${who(u)} с участия в ${waveIn(round)}.`].concat(lines).join('\n'));
          return ok(adminState(db), true);
        }
        if (!db.pairs.some((p) => p.santaId === u.id || p.recipientId === u.id)) fail(400, 'Участник не в жеребьёвке');
        const lines = removeFromDraw(db, ctx, u.id);
        if (db.participations[u.id]) Object.assign(db.participations[u.id], { moderation: 'rejected', moderationNote: 'Исключён организатором из жеребьёвки', moderatedAt: ctx.now() });
        notify(db, ctx, u.id, 'Организаторы исключили вас из жеребьёвки этого года. Если это ошибка — напишите им.', 'warn');
        notifyAdmins(db, ctx, [`✂️ Организатор убрал из жеребьёвки ${who(u)} (аккаунт остался).`].concat(lines).join('\n'));
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/user-edit': {
        // организатор правит профиль и анкету любого участника (и при необходимости задаёт новый пароль)
        needAdmin();
        const u = getUser(db, body.userId);
        const changes = [];
        const set = (obj, key, val, label) => { if ((obj[key] || '') !== (val || '')) { changes.push(`${label}: «${obj[key] || '—'}» → «${val || '—'}»`); obj[key] = val; } };
        const name = str(body.name, 60);
        if (name.length < 2) fail(400, 'Имя слишком короткое');
        const tg = normTg(body.tg);
        const phone = normPhone(body.phone);
        if (db.users.some((x) => x.id !== u.id && x.tg === tg)) fail(409, 'Этот ник уже занят другим участником');
        if (db.users.some((x) => x.id !== u.id && x.phone === phone)) fail(409, 'Этот телефон уже указан у другого участника');
        const oldTg = u.tg;
        set(u, 'name', name, 'имя');
        set(u, 'tg', tg, 'ник');
        set(u, 'phone', phone, 'телефон');
        if (body.password) {
          if (String(body.password).length < 6) fail(400, 'Пароль — минимум 6 символов');
          u.passHash = ctx.hash(String(body.password));
          changes.push('пароль сброшен');
        }
        if (body.anketa) {
          const a = body.anketa;
          const fullName = str(a.fullName, 120);
          const address = str(a.address, 400);
          if (fullName.length < 3) fail(400, 'Укажите ФИО');
          if (address.length < 5) fail(400, 'Укажите адрес ПВЗ');
          let p = db.participations[u.id];
          if (!p) {
            p = db.participations[u.id] = { moderation: 'approved', moderatedAt: ctx.now(), joinedAt: ctx.now() };
            changes.push('анкета создана организатором');
          }
          set(p, 'fullName', fullName, 'ФИО');
          set(p, 'address', address, 'ПВЗ');
          p.city = detectCity(address);
          set(p, 'wishes', str(a.wishes, 1000), 'пожелания');
          set(p, 'notes', str(a.notes, 500), 'пометки');
          set(p, 'prefs', PREFS[a.prefs] ? a.prefs : 'any', 'тематика');
          p.updatedAt = ctx.now();
        }
        if (changes.length) {
          notify(db, ctx, u.id, 'Организаторы обновили ваши данные: ' + changes.map((c) => c.split(':')[0]).join(', ') + '. Проверьте профиль и анкету.', 'info');
          notifyAdmins(db, ctx, `✏️ Организатор поправил данные @${oldTg}${oldTg !== tg ? ' (теперь @' + tg + ')' : ''}:\n` + changes.join('\n'));
        }
        return ok(adminState(db), changes.length > 0);
      }
      case 'POST /api/admin/wave-create': needAdmin(); createWave(db, ctx, body); return ok(adminState(db), true);
      case 'POST /api/admin/wave-confirm': needAdmin(); confirmDraw(db, ctx, Number(body.n) || 1); return ok(adminState(db), true);
      case 'POST /api/admin/pair-swap': {
        needAdmin();
        const r = swapPair(db, ctx, body);
        return ok(Object.assign(adminState(db), { swapped: r.changed }), true);
      }
      case 'POST /api/admin/wave-set': {
        // даты волны и остановка/возобновление
        needAdmin();
        const w = waveOf(db, Number(body.n));
        if (!w) fail(404, 'Такой волны нет');
        for (const k of ['start', 'end']) {
          if (body[k]) { if (isNaN(Date.parse(body[k]))) fail(400, 'Неверная дата'); w[k] = body[k]; }
        }
        if (Date.parse(w.end) <= Date.parse(w.start)) fail(400, 'Конец отправки раньше начала');
        if ('drawAt' in body) {
          if (body.drawAt && isNaN(Date.parse(body.drawAt))) fail(400, 'Неверное время жеребьёвки');
          w.drawAt = body.drawAt || null;
          delete w.drawAtDone;
        }
        if (w.n === 1) { db.settings.sendStart = w.start; db.settings.sendEnd = w.end; }
        if (body.action === 'close' && w.status === 'drawing') fail(409, 'Сначала подтвердите или сбросьте жеребьёвку');
        if (body.action === 'close' && w.status !== 'closed') {
          w.status = 'closed'; w.closedAt = ctx.now();
          notifyAdmins(db, ctx, `⏹ ${waveName(w.n)} остановлена: напоминания этой волны больше не отправляются.`);
        } else if (body.action === 'reopen' && w.status === 'closed') {
          if (!w.drawnAt && (db.waves || []).some((x) => x.status === 'open' && x !== w)) fail(409, 'Уже есть открытая волна');
          w.status = w.drawnAt ? 'drawn' : 'open'; w.closedAt = null;
          notifyAdmins(db, ctx, `▶️ ${waveName(w.n)} возобновлена.`);
        }
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/wave2-rescue': {
        // Санта не отправил подарок → получатель («пострадавший») переходит в следующую волну с наивысшим приоритетом.
        // Если открытой волны ещё нет — в лист ожидания: приглашение придёт, когда волну создадут.
        needAdmin();
        const r = Number(body.round) || null;
        const pair = db.pairs.find((p) => p.santaId === body.santaId && (r ? pairRound(p) === r : true) && p.status === 'assigned');
        if (!pair) fail(404, 'Пара не найдена или Санта уже отметил отправку');
        if (!published(db, pairRound(pair))) fail(409, 'Жеребьёвка этой волны ещё не подтверждена');
        const ow = openWave(db);
        const target = ow && ow.n > pairRound(pair) && !ow.drawnAt ? ow.n : null;
        const victim = getUser(db, pair.recipientId);
        Object.assign(pair, { failed: true, failedAt: ctx.now() });
        if (!target && (lastWave(db) || {}).n >= FINAL_WAVE) {
          notify(db, ctx, victim.id, 'Ваш Тайный Санта не отправил подарок 😢 Нам очень жаль. Если нужна помощь, напишите организаторам.', 'warn');
          notifyAdmins(db, ctx, `😢 ${nick(db, pair.santaId)} не отправил подарок ${nick(db, victim.id)}.`);
          return ok(adminState(db), true);
        }
        const prev = wave2Of(db, victim.id);
        const keep = prev && prev.status === 'confirmed' && prev.round === target && target;
        db.wave2[victim.id] = Object.assign({ addedAt: ctx.now() }, prev || {}, {
          reason: 'victim', priority: W2_PRIORITY, round: target, status: keep ? 'confirmed' : target ? 'invited' : 'waiting',
        });
        if (target && !keep) {
          const d = datesFor(db, target);
          notify(db, ctx, victim.id, `Ваш Тайный Санта так и не отправил подарок 😢 Нам очень жаль! Приглашаем вас в ${waveTo(target)}: там вам отправят подарок в первую очередь ⭐ (вы тоже дарите подарок одному участнику, отправка ${fmtDay(d.start)} — ${fmtDay(d.end)}). Подтвердите участие.`, 'warn', 'wave2');
        } else if (!target) {
          notify(db, ctx, victim.id, 'Ваш Тайный Санта так и не отправил подарок 😢 Нам очень жаль! Мы записали вас в следующую волну с приоритетом ⭐ — там вам отправят подарок в первую очередь. Как только волна откроется, придёт приглашение.', 'warn');
        }
        notifyAdmins(db, ctx, `😢 ${nick(db, pair.santaId)} не отправил подарок ${nick(db, victim.id)}. Получатель ` + (target ? `переведён в ${waveTo(target)}` : 'записан в лист ожидания следующей волны') + ' с наивысшим приоритетом ⭐.');
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/wave2-set': {
        // организатор управляет подтаблицей второго круга
        needAdmin();
        const u = getUser(db, body.userId);
        let w = wave2Of(db, u.id);
        const ow = openWave(db);
        if (body.action === 'invite') {
          if (!ow || ow.n < 2) fail(400, 'Нет открытой волны: создайте следующую волну (после первой жеребьёвки)');
          if (withdrawn(db, u.id, ow.n)) fail(409, 'Участник снят с этой волны');
          if (w && w.status === 'confirmed' && w.round === ow.n) fail(409, `Участник уже в ${waveIn(ow.n)}`);
          const d = datesFor(db, ow.n);
          db.wave2[u.id] = w = Object.assign({ reason: 'admin', priority: 0, addedAt: ctx.now() }, w || {}, { round: ow.n, status: 'invited' });
          notify(db, ctx, u.id, `Организаторы приглашают вас в ${waveTo(ow.n)} Тайного Санты 🎄 Отправка подарков ${fmtDay(d.start)} — ${fmtDay(d.end)}. Подтвердите участие.`, 'info', 'wave2');
        } else {
          if (!w) fail(404, 'Участника нет в следующих волнах');
          if (body.action === 'confirm') {
            if (!db.participations[u.id]) fail(400, 'У участника нет анкеты');
            if (!w.round) fail(409, 'Следующая волна ещё не создана');
            Object.assign(w, { status: 'confirmed', confirmedAt: ctx.now(), byAdmin: true });
          } else if (body.action === 'decline') Object.assign(w, { status: 'declined', confirmedAt: null, declinedAt: ctx.now() });
          else if (body.action === 'priority') w.priority = w.priority ? 0 : W2_PRIORITY;
          else if (body.action === 'remove') {
            if (w.round && db.pairs.some((p) => pairRound(p) === w.round && (p.santaId === u.id || p.recipientId === u.id))) fail(409, 'Участник уже в парах этой волны — сначала уберите его из пар');
            delete db.wave2[u.id];
          } else fail(400, 'Неизвестное действие');
        }
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/chain': {
        needAdmin();
        const plan = chainPlan(db, body);
        if (body.revision == null) return ok({ summary: plan.summary, revision: plan.revision, round: plan.round, changedSantas: plan.changes.map(([id]) => id) });
        if (body.revision !== plan.revision) fail(409, 'Пары изменились. Откройте действие заново.');
        if (body.action === 'exclude') {
          return handle(db, ctx, 'POST', '/api/admin/remove-from-draw', { userId: body.userId, round: plan.round });
        }
        for (const [santaId, recipientId] of plan.changes) {
          const old = plan.links.find((p) => p.santaId === santaId);
          const pair = { santaId, recipientId, round: plan.round, status: 'assigned', track: '', sentAt: null, receivedAt: null };
          if (plan.round > 1 && w2prio(db, recipientId)) pair.priority = true;
          db.pairs[db.pairs.indexOf(old)] = pair;
          if (published(db, plan.round)) notifyNewRecipient(db, ctx, santaId, recipientId, plan.round, false);
        }
        notifyAdmins(db, ctx, `✏️ Волна ${plan.round}: ${plan.summary}`);
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/pair-set': {
        // ручная правка: кому дарит Санта
        needAdmin();
        const santa = getUser(db, body.santaId);
        const lw = myLaterWave(db, santa.id);
        const r = Number(body.round) || ((lw && drawnFor(db, lw) && !db.pairs.some((x) => x.santaId === santa.id && pairRound(x) === lw)) ? lw : null);
        const ofSanta = (x) => x.santaId === santa.id && (!r || pairRound(x) === r);
        if (!body.recipientId) {
          db.pairs = db.pairs.filter((p) => !ofSanta(p));
          notifyAdmins(db, ctx, `✏️ Вручную: у @${santa.tg} больше нет получателя.`);
          return ok(adminState(db), true);
        }
        const rec = getUser(db, body.recipientId);
        if (rec.id === santa.id) fail(400, 'Нельзя дарить самому себе');
        let p = db.pairs.find(ofSanta);
        const isReplacement = !!p;
        if (p && p.recipientId === rec.id) return ok(adminState(db));
        if (withdrawn(db, rec.id, r || pairRound(p)) || withdrawn(db, santa.id, r || pairRound(p))) fail(409, 'Участник снят с этой волны');
        if (p && p.status !== 'assigned') fail(409, 'Посылка уже отправлена');
        if (p) {
          const clean = { santaId: p.santaId };
          if (p.round != null) clean.round = p.round;
          db.pairs[db.pairs.indexOf(p)] = clean;
          p = clean;
        }
        if (!p) { p = r > 1 ? { round: r, santaId: santa.id } : { santaId: santa.id }; db.pairs.push(p); }
        Object.assign(p, { recipientId: rec.id, status: 'assigned', track: '', sentAt: null, receivedAt: null, failed: undefined, failedAt: undefined,
          priority: pairRound(p) > 1 && w2prio(db, rec.id) > 0 ? true : undefined });
        if (!db.drawnAt) db.drawnAt = ctx.now();
        if (isReplacement && published(db, pairRound(p))) notifyNewRecipient(db, ctx, santa.id, rec.id, pairRound(p), false);
        if (!isReplacement) notify(db, ctx, santa.id, 'Организаторы назначили вам получателя подарка 🎁 Загляните в «Кому я дарю».', 'warn', 'whom');
        notifyAdmins(db, ctx, `✏️ Вручную: @${santa.tg} теперь дарит @${rec.tg}.`);
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/pickup': {
        needAdmin();
        const r = Number(body.round) || null;
        const p = db.pairs.filter((x) => (body.santaId ? x.santaId === body.santaId : x.recipientId === body.recipientId) && (!r || pairRound(x) === r) && published(db, pairRound(x)))
          .sort(byRoundDesc).find((x) => x.status !== 'received') || null;
        setPickup(db, ctx, p, body, 'admin');
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/pair-status': {
        needAdmin();
        const r = Number(body.round) || null;
        const p = db.pairs.find((x) => x.santaId === body.santaId && (!r || pairRound(x) === r));
        if (!p) fail(404, 'Пара не найдена');
        if (!['assigned', 'sent', 'received'].includes(body.status)) fail(400, 'Неверный статус');
        const firstShipment = p.status === 'assigned';
        p.status = body.status;
        if (body.status !== 'assigned' && !p.sentAt) p.sentAt = ctx.now();
        if (body.status === 'received' && !p.receivedAt) p.receivedAt = ctx.now();
        inviteToRaffle(db, ctx, p, firstShipment);
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/broadcast': {
        needAdmin();
        const text = str(body.text, 1000);
        if (!text) fail(400, 'Пустое сообщение');
        const site = body.site !== false;
        const tg = body.tg !== false;
        const viaUser = !!body.userTg; // с аккаунта организатора — тем, у кого нет бота
        const buttons = cleanButtons(body.buttons);
        if (!site && !tg && !viaUser) fail(400, 'Выберите, куда отправить: на сайт и/или в Telegram');
        if (viaUser && db.settings.userTg === false) fail(400, 'Отправка с аккаунта организатора выключена — включите её в блоке «Аккаунт организатора»');
        if (viaUser && !['ready', 'limited'].includes((db.userAcc || {}).status)) fail(400, 'Аккаунт организатора не подключён — подключите его в блоке «Аккаунт организатора»');
        const targets = Array.isArray(body.userIds)
          ? db.users.filter((u) => body.userIds.includes(u.id))
          : (body.onlyParticipants ? activeParticipants(db) : db.users);
        if (!targets.length) fail(400, 'Никто не выбран');
        const id = newId(ctx);
        let uTotal = 0;
        targets.forEach((u) => {
          const personal = fillText(db, ctx, u, text);
          if (site || tg) {
            notify(db, ctx, u.id, personal, 'admin');
            const n = db.notifications[db.notifications.length - 1];
            n.broadcastId = id;
            if (body.personal === true && targets.length === 1) n.direct = true;
            if (buttons.length) n.buttons = buttons;
            if (!site) n.hideOnSite = true;
            if (!tg) n.noTg = true;
          }
          if (viaUser && !u.tgChatId) {
            // с личного аккаунта кнопок не бывает — ссылки дописываем текстом
            const links = buttons.filter((b) => b.url).map((b) => `${b.text}: ${b.url}`).join('\n');
            db.userOutbox = (db.userOutbox || []).concat({ id: newId(ctx), broadcastId: id, userId: u.id, tg: u.tg, text: personal + (links ? '\n\n' + links : ''), status: 'queued', at: ctx.now() });
            uTotal++;
          }
        });
        db.broadcasts = (db.broadcasts || []).concat({
          id, text, at: ctx.now(), site, tg, count: targets.length, to: targets.slice(0, 40).map((u) => '@' + u.tg),
          buttons: buttons.length ? buttons : undefined,
          userTg: viaUser || undefined, uTotal: viaUser ? uTotal : undefined, uSent: viaUser ? 0 : undefined, uFailed: viaUser ? 0 : undefined,
        }).slice(-100);
        return ok({ sent: targets.length, id, viaUser: uTotal }, true);
      }
      case 'POST /api/admin/useracc': {
        // подключение личного аккаунта организатора: телефон → код из Telegram → (облачный пароль) → готово.
        // Сам вход выполняет ретранслятор; код и пароль удаляются из базы сразу после передачи ему.
        needAdmin();
        const a = db.userAcc = db.userAcc || { status: 'off' };
        const set = (patch) => Object.assign(a, patch, { error: null, updatedAt: ctx.now() });
        if (body.action === 'phone') {
          const phone = normPhone(body.value);
          Object.keys(a).forEach((k) => delete a[k]);
          set({ status: 'code_requested', phone });
        } else if (body.action === 'code') {
          if (a.status !== 'code_sent') fail(409, 'Сначала запросите код');
          const code = String(body.value || '').replace(/\D/g, '');
          if (code.length < 4) fail(400, 'Введите код из Telegram');
          set({ status: 'code_entered', code });
        } else if (body.action === 'password') {
          if (a.status !== 'need_password') fail(409, 'Пароль сейчас не нужен');
          if (!body.value) fail(400, 'Введите облачный пароль');
          set({ status: 'password_entered', password: String(body.value).slice(0, 200) });
        } else if (body.action === 'logout') {
          set({ status: a.session ? 'logout_requested' : 'off' });
          if (!a.session) { delete a.phone; delete a.me; }
        } else if (body.action === 'cancel') {
          ['code', 'password', 'phone'].forEach((k) => delete a[k]);
          set({ status: a.session ? 'ready' : 'off' });
        } else if (body.action === 'resume') {
          // после спам-блока или паузы — попробовать снова
          if (!a.session) fail(409, 'Аккаунт не подключён');
          set({ status: 'ready', pausedUntil: null });
        } else if (body.action === 'clear-queue') {
          (db.userOutbox || []).forEach((x) => { if (x.status === 'queued') { x.status = 'failed'; x.error = 'отменено организатором'; } });
        } else fail(400, 'Неизвестное действие');
        return ok(adminState(db), true);
      }
      case 'POST /api/admin/broadcast-delete': {
        needAdmin();
        const b = (db.broadcasts || []).find((x) => x.id === body.id);
        if (!b) fail(404, 'Рассылка не найдена');
        db.notifications = db.notifications.filter((n) => n.broadcastId !== b.id);
        db.broadcasts = db.broadcasts.filter((x) => x.id !== b.id);
        return ok(adminState(db), true);
      }
      case 'GET /api/admin/export': {
        // бэкап без сессии аккаунта организатора
        needAdmin();
        const copy = JSON.parse(JSON.stringify(db));
        copy.messages = (copy.messages || []).length; // переписка участников приватна — в бэкап не выгружаем
        delete copy.tgHelpReportPages;
        delete copy.tgHelpHistory;
        delete copy.codexRequests;
        if (copy.userAcc) { delete copy.userAcc.session; delete copy.userAcc.code; delete copy.userAcc.password; }
        return ok(copy);
      }
      case 'POST /api/admin/import': {
        needAdmin();
        if (!body.db || !Array.isArray(body.db.users)) fail(400, 'Это не похоже на бэкап базы');
        const next = ensure(JSON.parse(JSON.stringify(body.db)));
        delete next.codexRequests;
        if (db.codexRequests) next.codexRequests = db.codexRequests;
        Object.keys(db).forEach((k) => delete db[k]);
        Object.assign(db, next);
        return ok(adminState(db), true);
      }
      default:
        fail(404, 'Нет такого метода: ' + method + ' ' + path);
    }
  }

  return { handle, giftProgress, shipmentProgress, seasonRecap, shipmentFollowupRows,
    activeShipmentFollowup, trackShipmentFollowups, replyToShipmentFollowup,
    followupFor, shipmentFollowupText, saveShipmentFollowup, FOLLOWUP_LABELS, SEASON_THANKS, seasonThanksTargets, queueSeasonThanks,
    raffleReconcileCandidates, raffleAudit, reconcileRaffleUser, rafflePublicResults, requestRafflePrize, serviceBackupSnapshot, BUTTON_KINDS, BROADCAST_BUTTON_LIMIT, parsePhoto, photoAccess, tgPhotosNeeded, storeTgPhoto, tgPhotoFailed, tick, checkWave, fillText, userAccView, modStatus, roundOf, pairRound, datesFor, waveOf, openWave, emptyDb, ensure, SantaError, PREFS, DEFAULT_SETTINGS, plural, normPhone, normTg, DAY, FINAL_WAVE };
});
