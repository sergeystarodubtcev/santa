'use strict';
/*
 * Telegram-бот Тайного Санты Кофеманьяков.
 *
 * Работает внутри облачной функции: Telegram шлёт обновления на /api/tg/webhook,
 * а таймер раз в день вызывает напоминания. Бот ничего не отправляет сам — он складывает
 * исходящие сообщения в массив `out`; функция сначала сохраняет базу, потом отправляет их.
 *
 * Всё про участников (регистрация, анкета, отправка) идёт через core.handle — те же проверки, что на сайте.
 */
const crypto = require('node:crypto');
const codexRequests = require('./codex-requests.js');
let Cities = null;
try { Cities = require('./cities.js'); } catch (e) { try { Cities = require('../public/js/cities.js'); } catch (e2) { /* без проверки города */ } }

const DAY = 24 * 60 * 60 * 1000;
const MSK = 3 * 60 * 60 * 1000;
const fmtDay = (iso) => new Date(Date.parse(iso)).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });
const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const plural = (n, a, b, c) => { const x = Math.abs(n) % 100, y = x % 10; return x > 10 && x < 20 ? c : y > 1 && y < 5 ? b : y === 1 ? a : c; };

const BTN = {
  whom: '🎅 Кому я дарю',
  sent: '📦 Я отправил подарок',
  form: '📝 Моя анкета',
  got: '🎉 Я получил подарок',
  help: '🆘 Помощь администратора',
  wave: '🌊 Следующие волны',
  chat: '💬 Переписка',
  raffle: '🎁 Розыгрыш',
  done: '✅ Готово',
};
const MAIN_KB = { keyboard: [[{ text: BTN.whom }, { text: BTN.sent }], [{ text: BTN.form }, { text: BTN.got }], [{ text: BTN.chat }, { text: BTN.wave }], [{ text: BTN.help }], [{ text: BTN.raffle }]], resize_keyboard: true };
const ADM = { menu: '⚙️ Админка', status: '📊 Статус', send: '📣 Рассылка', who: '🔎 Досье', inbox: '✍️ Обращения' };
const ADM_NAV = new Set(['alerts', 'alert', 'manage', 'user', 'useralerts', 'useralert', 'chain', 'exclude', 'replace',
  'picknew', 'moderation', 'search', 'st', 'pk', 'send', 'l', 'r', 'o']);
const ADMIN_KB = { keyboard: MAIN_KB.keyboard.concat([[{ text: ADM.menu }, { text: ADM.inbox }]]), resize_keyboard: true };
const ib = (rows) => ({ inline_keyboard: rows.map((r) => r.map(([text, data]) => (/^https?:/.test(data) ? { text, url: data } : { text, callback_data: data }))) });
const WHOM_BTN = ib([[['🎁 Узнать кому', 'whom']]]);
const WHOM_WAVE_BTN = ib([[['🎁 Узнать кому', 'whom']], [['🌊 Следующие волны', 'wave']]]);
const WAVEJOIN_BTN = ib([[['🌊 Записаться в новую волну', 'wave']]]);
const PREFS_BTN = ib([[['☕ Кофейное', 'prefs:coffee'], ['🧸 Некофейное', 'prefs:noncoffee']], [['🎲 Удивите меня', 'prefs:any']]]);
const SKIP_BTN = ib([[['Пропустить →', 'skip']]]);
const W2_BTN = ib([[['✅ Да, участвую в новой волне', 'w2:yes']], [['🙅 Нет, не буду', 'w2:no']]]);
const REPORT_COMMAND = /^\/report(?:@\w+)?$/i;
const REPORT_PAGE = /^report:\d+$/;
const REPORT_REMINDER = /^report:(remind|send):(\d+)$/;
const REPORT_TITLE = '📋 Отчёт Тайного Санты';
const REPORT_REMINDER_TITLE = '📣 Напоминания Тайного Санты';
const isReportUpdate = (update) => REPORT_COMMAND.test(update?.message?.text?.trim() || '')
  || /^(?:report:\d+|report:(?:remind|send):\d+)$/.test(update?.callback_query?.data || '');
const isDossierChatUpdate = (update) => /^dossier-chat:/.test(update?.callback_query?.data || '');
const isFollowupSend = (update) => /^fu:(apply|thanks-send):[a-f0-9]+$/.test(update?.callback_query?.data || '');
const isFollowupReply = (db, update) => {
  const message = update?.message;
  const text = message?.text?.trim() || '';
  return message?.chat?.type === 'private' && message.from?.id === message.chat.id
    && db.tgState?.[message.chat.id]?.flow === 'shipment-reply'
    && !text.startsWith('/') && !Object.values(BTN).includes(text);
};
const isCodexRequestUpdate = (db, update) => {
  const message = update?.message;
  const text = message?.text?.trim() || '';
  if (!text || message.chat?.type !== 'private' || message.from?.id !== message.chat.id || codexRequests.owner(db) !== message.chat.id) return false;
  return ['отключить проверку', 'включить проверку'].includes(text.toLowerCase())
    || (db.tgState?.[message.chat.id]?.flow === 'codex-request'
      && !text.startsWith('/') && !Object.values(BTN).includes(text) && !Object.values(ADM).includes(text));
};
const dailyReportSlot = (now) => {
  const day = new Date(now + 3 * 3600000).toISOString().slice(0, 10);
  return { day, at: Date.parse(day + 'T17:00:00+03:00') };
};

function createBot({ core, secret, siteUrl, username }) {
  const sign = (s) => crypto.createHmac('sha256', secret).update('tg:' + s).digest('base64url').slice(0, 16);

  // Ссылка для кнопки «Подписаться» в личном кабинете: t.me/bot?start=<uid>_<подпись>
  function linkUrl(uid, help) {
    return `https://t.me/${username}?start=${help ? 'help-' : ''}${uid}_${sign(uid)}`;
  }
  function verifyStart(param) {
    param = String(param || '').replace(/^help-/, '');
    const i = String(param || '').indexOf('_');
    if (i < 1) return null;
    const uid = param.slice(0, i);
    return param.slice(i + 1) === sign(uid) ? uid : null;
  }

  const userByChat = (db, chatId) => db.users.find((u) => u.tgChatId === chatId);
  const isAdmin = (db, chatId) => (db.tgAdmins || []).includes(chatId);

  function call(db, ctx, method, path, body, as) {
    return core.handle(db, Object.assign({}, ctx, as), method, path, body).data;
  }

  function statusLine(db, u) {
    const p = db.participations[u.id];
    if (!p) return 'Анкета ещё не заполнена — без неё в жеребьёвку не попасть.';
    const m = core.modStatus(p);
    if (m === 'approved') return 'Анкета одобрена ✅ Вы в жеребьёвке.';
    if (m === 'rejected') return 'Анкета не прошла модерацию 🚫' + (p.moderationNote ? ' Причина: ' + esc(p.moderationNote) : '') + ' Исправьте её.';
    return 'Анкета на модерации ⏳ Организаторы проверят её перед жеребьёвкой.';
  }

  // ---------- панель организатора: статус по волнам, списки, напоминания, рассылка ----------
  const ADM_CATS = {
    noack: { label: '🤷 Не подтвердили, что собирают', text: '{имя}, жеребьёвка прошла! 🎅 Подтвердите, пожалуйста, что участвуете и собираете посылку: «Кому я дарю» → «✅ Участвую, собираю посылку» (здесь в боте или в личном кабинете на santa.speccof.ru).' },
    notsent: { label: '📦 Не отправили', text: '{имя}, напоминаем: подарок нужно отправить до {срок} ({осталось}). Когда отправите — нажмите «📦 Я отправил подарок» и добавьте трек или фото QR-кода 🎁' },
    notgot: { label: '🎁 Не отметили получение', text: '{имя}, ваш Тайный Санта уже отправил подарок 🎁 Когда получите посылку — отметьте «🎉 Я получил подарок». Спасибо!' },
    invited: { label: '⏳ Не подтвердили участие в волне', text: '{имя}, подтвердите, пожалуйста, участие в новой волне Тайного Санты — кнопка «🌊 Следующие волны» здесь в боте или карточка в личном кабинете на santa.speccof.ru.' },
    noform: { label: '📝 Без анкеты', text: '{имя}, вы зарегистрировались в Тайном Санте Кофеманьяков, но не заполнили анкету — без неё в жеребьёвку не попасть 🎅 Заполните её здесь в боте («📝 Моя анкета») или на santa.speccof.ru.' },
    nobot: { label: '🔕 Без бота', text: '{имя}, подключите, пожалуйста, бота Тайного Санты — он напомнит о сроках и подскажет, кому дарить: личный кабинет на santa.speccof.ru → «🔔 Подписаться на уведомления».' },
    all: { label: '👥 Все участники', text: '' },
  };
  const admState = (db, ctx) => call(db, ctx, 'GET', '/api/admin/state', null, { isAdmin: true });
  // кто попадает в категорию (n — номер волны; для nobot/noform/all волна не важна)
  function admPeople(st, cat, n) {
    const pr = (p) => (p.round > 1 ? p.round : 1);
    const wave = (st.waves || []).find((w) => w.n === n) || {};
    const live = wave.confirmedAt ? st.pairs.filter((p) => pr(p) === n && !p.failed) : [];
    const ids = cat === 'noack' ? live.filter((p) => p.status === 'assigned' && !p.ackAt).map((p) => p.santaId)
      : cat === 'notsent' ? live.filter((p) => p.status === 'assigned').map((p) => p.santaId)
      : cat === 'notgot' ? live.filter((p) => p.status === 'sent').map((p) => p.recipientId)
      : cat === 'invited' ? (st.wave2 || []).filter((w) => w.round === n && w.status === 'invited').map((w) => w.userId)
      : cat === 'noform' ? st.users.filter((u) => !u.participation && !u.banned).map((u) => u.id)
      : cat === 'nobot' ? st.users.filter((u) => u.participation && !u.banned && !u.tgLinked).map((u) => u.id)
      : st.users.filter((u) => u.participation && !u.banned).map((u) => u.id);
    return [...new Set(ids)].map((id) => st.users.find((u) => u.id === id)).filter(Boolean);
  }
  // ---------- «🔎 Досье»: организатор присылает @ник (или телефон / имя) — бот отвечает всем, что знает о человеке ----------
  const fmtDT = (ms) => (ms ? new Date(ms).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }) : '');
  function findUsers(db, q) {
    const raw = String(q || '').trim();
    const t = raw.replace(/^@/, '').replace(/^https?:\/\/t\.me\//i, '').toLowerCase();
    if (!t) return [];
    const exact = db.users.filter((u) => (u.tg || '').toLowerCase() === t);
    if (exact.length) return exact;
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 6) {
      const byPhone = db.users.filter((u) => (u.phone || '').replace(/\D/g, '').endsWith(digits.slice(-10)));
      if (byPhone.length) return byPhone;
    }
    return db.users.filter((u) => {
      const p = db.participations[u.id] || {};
      return [(u.tg || ''), (u.name || ''), (p.fullName || '')].some((x) => x.toLowerCase().includes(t));
    });
  }
  function dossier(db, uid) {
    const u = db.users.find((x) => x.id === uid);
    if (!u) return 'Не нашёл такого участника.';
    const who = (id) => { const x = db.users.find((y) => y.id === id); if (!x) return '(аккаунт удалён)'; const pp = db.participations[x.id]; return `${esc(x.name)} @${esc(x.tg)}` + (pp && pp.fullName ? ` (${esc(pp.fullName)})` : ''); };
    const p = db.participations[uid];
    const L = [`🔎 <b>Досье: ${esc(u.name)}</b> @${esc(u.tg)}`,
      `📱 ${esc(u.phone || '—')} · ${u.tgChatId ? '✈️ бот подключён' : '🔕 бот не подключён'}` + (u.banned ? ' · 🛑 в чёрном списке' : ''),
      `🗓 Зарегистрирован: ${fmtDT(u.createdAt) || '—'}`];
    if (!p) L.push('', '📝 Анкета не заполнена.');
    else {
      const mod = core.modStatus(p);
      L.push('', `📝 <b>Анкета</b> (${mod === 'approved' ? '✅ одобрена' : mod === 'rejected' ? '🚫 отклонена' : '⏳ на модерации'}${p.round > 1 ? `, записался в ${p.round}-ю волну` : ''})`,
        `ФИО: ${esc(p.fullName || '—')}`, `ПВЗ: ${esc(p.address || '—')}`, `Тематика: ${esc(core.PREFS[p.prefs] || p.prefs || '—')}`,
        `Пожелания: ${esc(p.wishes || '—')}`, `Пометки: ${esc(p.notes || '—')}`);
      if (p.moderationNote) L.push(`Комментарий модерации: ${esc(p.moderationNote)}`);
      for (const [n, a] of Object.entries((db.waveAnketas || {})[uid] || {})) {
        if (!a || (a.wishes === p.wishes && a.address === p.address && a.notes === p.notes)) continue;
        L.push(`↳ анкета ${n === 'next' ? 'следующей' : n + '-й'} волны: ПВЗ ${esc(a.address || '—')}; пожелания: ${esc(a.wishes || '—')}` + (a.notes ? `; пометки: ${esc(a.notes)}` : ''));
      }
    }
    const w2 = (db.wave2 || {})[uid];
    if (w2) L.push('', `🌊 Следующая волна: ${{ waiting: 'в листе ожидания', invited: 'приглашён, не подтвердил', confirmed: 'подтвердил участие', declined: 'отказался' }[w2.status] || w2.status}` + (w2.round ? ` (${w2.round}-я)` : '') + (w2.reason === 'victim' ? ' · ⭐ приоритет: Санта не отправил ему подарок' : ''));
    const wst = (n) => { const w = (db.waves || []).find((x) => x.n === n); return w && w.status === 'drawing' ? ' · 🎲 черновик, не подтверждён' : ''; };
    const pst = (x) => x.failed ? '❌ не отправлено, пара снята'
      : x.status === 'received' ? `🥳 получено ${fmtDT(x.receivedAt)}`
      : x.status === 'sent' ? `🚚 отправлено ${fmtDT(x.sentAt)}` + (x.track ? `, трек ${esc(x.track)}` : '') + (x.photoId || x.tgPhoto ? ', 📷 есть фото' : '')
        + (x.pickupCode || x.pickupTgPhoto || (x.pickupTgPhotos || []).length || (x.pickupPhotos || []).length ? `\n   📬 приехал, код: ${x.pickupCode ? '<code>' + esc(x.pickupCode) + '</code>' : '—'}${(x.pickupPhotos || []).length + (x.pickupTgPhotos || []).length ? `, 📷 фото штрихкода/QR: ${(x.pickupPhotos || []).length + (x.pickupTgPhotos || []).length}` : ''} (${x.pickupBy === 'admin' ? 'передал организатор' : 'передал Санта'}, ${fmtDT(x.arrivedAt)})` : '')
      : x.ackAt ? `✅ подтвердил сборы ${fmtDT(x.ackAt)}, ещё не отправил` : '⏳ не подтвердил сборы, не отправил';
    const outs = db.pairs.filter((x) => x.santaId === uid), ins = db.pairs.filter((x) => x.recipientId === uid);
    const rn = (x) => core.pairRound(x);
    if (!outs.length && !ins.length) L.push('', '🎲 Пар пока нет.');
    for (const x of outs) {
      const rp = db.participations[x.recipientId] || {};
      L.push('', `🎅 <b>Дарит</b> (${rn(x)}-я волна${wst(rn(x))}): ${who(x.recipientId)}`, `   ПВЗ: ${esc(rp.address || '—')} · 📱 ${esc((db.users.find((y) => y.id === x.recipientId) || {}).phone || '—')}`,
        `   Пожелания: ${esc(rp.wishes || '—')}`, `   Статус: ${pst(x)}`);
    }
    for (const x of ins) L.push('', `🎁 <b>Ему дарит</b> (${rn(x)}-я волна${wst(rn(x))}): ${who(x.santaId)}`, `   Статус: ${pst(x)}`);
    const msgs = dossierMessages(db, uid);
    if (msgs.length) L.push('', `💬 Анонимная переписка: ${msgs.length} ${core.plural(msgs.length, 'сообщение', 'сообщения', 'сообщений')}`);
    const t = L.join('\n');
    return t.length > 4000 ? t.slice(0, 3990) + '…' : t;
  }
  function admWho(db, out, chatId, q) {
    const list = findUsers(db, q);
    if (!list.length) { out.push({ chat_id: chatId, text: `Никого не нашёл по «${esc(q)}». Пришлите @ник, телефон или имя. /cancel — выход.` }); return; }
    if (list.length > 1) {
      out.push({ chat_id: chatId, text: `Нашёл ${list.length}. Кого показать?`, reply_markup: ib(list.slice(0, 10).map((u) => [[`${u.name} @${u.tg}`, 'adm:who:' + u.id]])) });
      return;
    }
    out.push(dossierMsg(db, chatId, list[0].id));
  }
  function dossierMessages(db, uid) {
    return (db.messages || []).filter((m) => m.santaId === uid || m.recipientId === uid);
  }

  function dossierMsg(db, chatId, uid) {
    const ins = db.pairs.filter((x) => x.recipientId === uid && !x.failed && x.status !== 'received' && ['drawn', 'closed'].includes(((db.waves || []).find((w) => w.n === core.pairRound(x)) || {}).status));
    const rows = ins.map((x) => [[`📬 Прикрепить ему код получения${ins.length > 1 ? ` (${core.pairRound(x)}-я волна)` : ''}`, `adm:pk:${uid}:${core.pairRound(x)}`]]);
    if (db.users.some((u) => u.id === uid)) rows.push([['💬 Посмотреть переписку', `dossier-chat:open:${uid}`]]);
    rows.push([['Закрыть досье', 'adm:inboxclose']]);
    return { chat_id: chatId, text: dossier(db, uid), reply_markup: ib(rows) };
  }

  const DOSSIER_CHAT_TITLE = '💬 Анонимная переписка';
  function dossierChat(db, out, chatId, cb) {
    const [, action, id, offset] = cb.data.split(':');
    const source = supportPanelOf(cb.message);
    if (action === 'close') return removeSupportPanel(out, chatId, source);
    if (action === 'photo') {
      const photo = (db.messages || []).find((m) => m.id === id)?.tgPhoto;
      if (!photo) { out[0].text = 'Фото больше недоступно.'; return; }
      out.push({ method: 'sendPhoto', chat_id: chatId, photo,
        reply_markup: ib([[['← К переписке', 'dossier-chat:close']]]) });
      return;
    }
    if (action !== 'open' && action !== 'page') return;
    const user = db.users.find((u) => u.id === id);
    if (!user) { out[0].text = 'Участник больше недоступен.'; return; }

    const perPage = 3;
    const messages = dossierMessages(db, id);
    const lastPage = Math.max(0, Math.ceil(messages.length / perPage) - 1);
    const page = Math.max(0, Math.min(lastPage, Number.parseInt(offset, 10) || 0));
    const end = messages.length - page * perPage;
    const start = Math.max(0, end - perPage);
    const name = (uid) => {
      const account = db.users.find((u) => u.id === uid);
      if (!account) return 'Аккаунт удалён';
      return esc([account.name, account.tg && '@' + account.tg].filter(Boolean).join(' · ') || 'Участник');
    };
    const lines = [DOSSIER_CHAT_TITLE + ' · ' + name(id)];
    const rows = [];
    if (!messages.length) lines.push('', 'Сохранённых сообщений пока нет.');
    else lines.push(`Сообщения ${start + 1}–${end} из ${messages.length} · время московское`);
    messages.slice(start, end).forEach((m, i) => {
      const number = start + i + 1;
      const santa = name(m.santaId);
      const recipient = name(m.recipientId);
      const direction = m.from === 'santa' ? `${santa} (Санта) → ${recipient}` : `${recipient} (получатель) → ${santa}`;
      lines.push('', `<b>№${number} · Волна ${core.pairRound(m)} · ${fmtDT(m.at) || 'время неизвестно'}</b>`, direction);
      if (m.text) lines.push(esc(m.text));
      if (m.tgPhoto) rows.push([[`📷 Фото к сообщению №${number}`, `dossier-chat:photo:${m.id}`]]);
    });
    const pages = [];
    if (page < lastPage) pages.push(['← Раньше', `dossier-chat:page:${id}:${page + 1}`]);
    if (page > 0) pages.push(['Новее →', `dossier-chat:page:${id}:${page - 1}`]);
    if (pages.length) rows.push(pages);
    rows.push([['← К досье', 'dossier-chat:close']]);
    const panel = action === 'page' && cb.message.text?.startsWith(DOSSIER_CHAT_TITLE) ? source : null;
    showSupportPanel(out, chatId, panel, lines.join('\n'), ib(rows));
  }

  const WST = { open: '📝 идёт запись', drawing: '🎲 ждёт вашего подтверждения', drawn: '✅ пары у участников', closed: '⏹ остановлена' };
  function admStatus(db, ctx, out, chatId, n) {
    const st = admState(db, ctx);
    const waves = st.waves || [];
    const w = waves.find((x) => x.n === n) || waves.filter((x) => x.status !== 'closed').pop() || waves[waves.length - 1];
    const cnt = (cat) => admPeople(st, cat, w.n).length;
    const lines = [
      `📊 <b>Волна ${w.n}</b> · ${WST[w.status] || w.status}`,
      `Отправка: ${fmtDay(w.start)} — ${fmtDay(w.end)}`,
      `Участников: ${w.members}` + (w.pending ? ` · на модерации: ${w.pending}` : '') + (w.invited ? ` · ждут подтверждения: ${w.invited}` : ''),
    ];
    if (w.confirmedAt) lines.push(`Пар: ${w.pairs} · 🤷 не подтвердили: ${w.noAck} · 📦 не отправили: ${w.notSent} · 🚚 отправили: ${w.sent} · ✅ получили: ${w.received}` + (w.failed ? ` · 😢 ${w.failed}` : ''));
    else if (w.status === 'drawing') lines.push('🎲 Пары готовы — проверьте и подтвердите в админке на сайте.');
    lines.push('', `Всего аккаунтов: ${st.stats.users} · без анкеты: ${cnt('noform')} · без бота: ${cnt('nobot')}` + (st.waitlist ? ` · лист ожидания: ${st.waitlist}` : ''));
    const rows = [];
    const add = (cat) => { const c = cnt(cat); if (c) rows.push([[`${ADM_CATS[cat].label} (${c})`, `adm:l:${cat}:${w.n}`]]); };
    if (w.confirmedAt) ['noack', 'notsent', 'notgot'].forEach(add);
    if (w.n > 1) add('invited');
    add('noform'); add('nobot');
    if (waves.length > 1) rows.push(waves.map((x) => [(x.n === w.n ? '• ' : '') + `Волна ${x.n}`, `adm:st:${x.n}`]));
    rows.push([['🔄 Обновить', `adm:st:${w.n}`], ['📣 Рассылка', 'adm:send']]);
    out.push({ chat_id: chatId, text: lines.join('\n'), reply_markup: ib(rows) });
  }

  function admReport(db, out, chatId, page = 0, messageId) {
    const { totals, pending, participants } = core.giftProgress(db);
    const users = new Map(db.users.map((user) => [user.id, user]));
    const rows = pending.map(({ uid, round, noAck }) => {
      const user = users.get(uid);
      const label = user?.tg && !/^tg\d+$/i.test(user.tg) ? '@' + user.tg : user?.name || 'Участник без ника';
      return { label, round, noAck };
    }).sort((a, b) => a.round - b.round || a.label.localeCompare(b.label, 'ru'));
    const summary = [
      '📋 <b>Отчёт Тайного Санты</b>',
      `Всего участников: ${participants}`,
      `Участий в жеребьёвках: ${totals.drawn}`,
      `Должны отправить: ${totals.notSent}`,
      `Отправили: ${totals.sent} · Получили: ${totals.received}`,
      `Не подтвердили участие: ${totals.noAck}`,
      'Считаем отдельно по каждой волне.',
    ].join('\n');
    const pages = [summary];
    const formatRows = (entries) => entries.map(({ label, round }) => `${esc(label)} · волна ${round}`);
    const followups = core.shipmentFollowupRows(db);
    const gift = (row) => ({ assigned: 'ждёт отправки', sent: 'в пути', received: 'получен', removed: 'пара снята' })[row.progress] || '—';
    const formatFollowups = (entries) => entries.map((row) => {
      const status = [core.FOLLOWUP_LABELS[row.status] || (row.replyAt ? null : 'нужен статус'),
        row.date, row.replyAt ? 'ответ получен' : null].filter(Boolean).join(', ');
      return `<b>${esc(row.sender)} → ${esc(row.recipient)}</b> · волна ${row.round}\nСтатус: ${esc(status)} · Подарок: ${gift(row)}`;
    });
    for (const [label, entries] of [
      ['Не подтвердили участие', formatRows(rows.filter((entry) => entry.noAck))],
      ['Не отправили', formatRows(rows)],
      ['Задержки · отправитель → получатель', formatFollowups(followups.filter(core.activeShipmentFollowup))],
      ['Архив задержек · отправитель → получатель', formatFollowups(followups.filter((row) => !core.activeShipmentFollowup(row)))],
    ]) {
      const title = `<b>${label} (${entries.length})</b>\n`;
      const lines = entries.length ? entries : ['Список пуст'];
      let section = [];
      let sectionLength = 0;
      const block = () => '\n\n' + title + '<blockquote expandable>' + section.join('\n') + '</blockquote>';
      for (const line of lines) {
        if (pages.at(-1).length + title.length + sectionLength + line.length + 55 > 3900) {
          if (section.length) pages[pages.length - 1] += block();
          pages.push(summary);
          section = [];
          sectionLength = 0;
        }
        section.push(line);
        sectionLength += line.length + 1;
      }
      pages[pages.length - 1] += block();
    }
    const index = Math.min(Math.max(0, page), pages.length - 1);
    const nav = [];
    if (index > 0) nav.push(['← Назад', 'report:' + (index - 1)]);
    if (index < pages.length - 1) nav.push(['Далее →', 'report:' + (index + 1)]);
    const buttons = nav.length ? [nav] : [];
    buttons.push([['🎁 Задержки отправки', 'fu:list:0']]);
    out.push({ chat_id: chatId, text: pages[index],
      ...(buttons.length || messageId ? { reply_markup: ib(buttons) } : {}),
      ...(messageId ? { method: 'editMessageText', message_id: messageId, parse_mode: 'HTML' } : {}),
    });
  }

  function runDailyReport(db, ctx) {
    const subscription = db.tgDailyReport;
    const now = ctx.now();
    if (!subscription?.enabled || now < subscription.startsAt || !isAdmin(db, subscription.chatId)) return [];
    const { day, at } = dailyReportSlot(now);
    if (now < at || subscription.lastDay === day) return [];
    const out = [];
    admReport(db, out, subscription.chatId);
    subscription.lastDay = day;
    return out;
  }
  function admList(db, ctx, out, chatId, cat, n) {
    const st = admState(db, ctx);
    const people = admPeople(st, cat, n);
    const C = ADM_CATS[cat];
    if (!people.length) { out.push({ chat_id: chatId, text: `${C.label}: никого 🎉` }); return; }
    const shown = people.slice(0, 60).map((u) => `@${esc(u.tg)} — ${esc(u.name)}${u.tgLinked ? '' : ' 🔕'}`);
    const withBot = people.filter((u) => u.tgLinked).length;
    out.push({
      chat_id: chatId,
      text: `<b>${C.label}</b>${['all', 'noform', 'nobot'].includes(cat) ? '' : ` · волна ${n}`} — ${people.length}:\n` + shown.join('\n') + (people.length > 60 ? `\n…и ещё ${people.length - 60}` : '') + (withBot < people.length ? '\n\n🔕 — бот не подключён (увидит только на сайте)' : ''),
      reply_markup: ib(cat === 'notsent' ? [[['🎁 Разобрать по парам', 'fu:list:0']], [['⬅️ К статусу', `adm:st:${n}`]]] : [
        [[`📣 Напомнить (${people.length})`, `adm:r:${cat}:${n}`], ['✏️ Свой текст', `adm:o:${cat}:${n}`]],
        [['📋 Текст для общего чата', `adm:c:${cat}:${n}`]],
        [['⬅️ К статусу', `adm:st:${n}`]],
      ]),
    });
  }
  // подтверждение рассылки: показываем текст и кому, отправка — только по кнопке
  function admConfirm(db, ctx, out, chatId, cat, n, text) {
    const st = admState(db, ctx);
    const people = admPeople(st, cat, n);
    if (!people.length) { out.push({ chat_id: chatId, text: 'Отправлять некому 🎉' }); return; }
    db.tgState[chatId] = { flow: 'admsend', cat, n, text, ids: people.map((u) => u.id) };
    const acc = st.userAcc || {};
    const canUser = acc.enabled !== false && ['ready', 'limited'].includes(acc.status) && people.some((u) => !u.tgLinked);
    const rows = [[['✅ Отправить: сайт + бот', 'adm:go']]];
    if (canUser) rows.push([['✅ Отправить + 👤 с аккаунта тем, у кого нет бота', 'adm:gou']]);
    rows.push([['✏️ Изменить текст', `adm:o:${cat}:${n}`], ['✖️ Отмена', 'adm:x']]);
    out.push({
      chat_id: chatId,
      text: `📣 <b>Проверьте рассылку</b>\nКому: ${ADM_CATS[cat].label}${['all', 'noform', 'nobot'].includes(cat) ? '' : ` · волна ${n}`} — ${people.length} чел. (с ботом — ${people.filter((u) => u.tgLinked).length})\n\n<i>${esc(text)}</i>\n\n{имя}, {срок}, {осталось} подставятся каждому свои.`,
      reply_markup: ib(rows),
    });
  }
  function admSendMenu(out, chatId) {
    out.push({
      chat_id: chatId,
      text: '📣 <b>Рассылка</b> — кому написать? Дальше можно взять готовый текст или написать свой.\nПо отдельной волне — через «📊 Статус».',
      reply_markup: ib([[[ADM_CATS.all.label, 'adm:o:all:0']], [[ADM_CATS.noform.label, 'adm:l:noform:0']], [[ADM_CATS.nobot.label, 'adm:l:nobot:0']], [['📊 По волнам — через статус', 'adm:st']]]),
    });
  }
  const ADMIN_NOTICE = { forms: 'Новые анкеты', log: 'Журнал изменений', deadline: 'Сроки отправки', help: 'Обращения участников' };
  const USER_NOTICE = { reminders: 'Вопрос об участии', broadcasts: 'Рассылки в Telegram' };
  const noticeOn = (prefs, kind) => !prefs || prefs[kind] !== false;
  const adminsFor = (db, kind) => (db.tgAdmins || []).filter((id) => noticeOn((db.tgAdminPrefs || {})[id], kind));
  const userNotices = (db, uid) => (db.tgUserPrefs || {})[uid];
  const noticeButtons = (options, prefs, key) => Object.entries(options).map(([kind, label]) => [
    [`${noticeOn(prefs, kind) ? '✅' : '🔕'} ${label}`, key(kind, noticeOn(prefs, kind) ? 'off' : 'on')],
  ]);

  function adminNoticeMenu(db, out, chatId) {
    out.push({ chat_id: chatId, text: '🔔 Уведомления в ваш админский чат', reply_markup: ib(
      noticeButtons(ADMIN_NOTICE, (db.tgAdminPrefs || {})[chatId], (kind, mode) => `adm:alert:${kind}:${mode}`)
    ) });
  }

  const followupBack = [['← К списку', 'fu:list:0']];
  const followupToken = () => crypto.randomBytes(6).toString('hex');
  const FOLLOWUP_PHRASES = [
    ['Уточнить статус', 'Здравствуйте! Подскажите, пожалуйста, что сейчас с посылкой Тайного Санты? Если она уже в пути, отметьте отправку в боте.'],
    ['Согласовать завтра', 'Здравствуйте! Спасибо, что предупредили. Можно отправить подарок завтра. Когда посылка будет в пути, пожалуйста, отметьте отправку в боте.'],
    ['Уточнить дату', 'Здравствуйте! Подскажите, пожалуйста, когда сможете отправить подарок? Если что-то мешает, напишите нам, постараемся помочь.'],
    ['Предупредить об исключении', 'Здравствуйте! Подскажите, пожалуйста, что с посылкой. Если вы не отправите подарок или не выйдете на связь, мы будем вынуждены исключить вас из Тайного Санты.'],
  ];
  const followupList = (db, out, chatId, panel, page = 0, contacts = false) => {
    const pending = core.shipmentFollowupRows(db).filter(core.activeShipmentFollowup);
    const end = Math.max(0, Math.ceil(pending.length / 8) - 1);
    const index = Math.min(end, Math.max(0, page));
    const rows = pending.slice(index * 8, index * 8 + 8).map((r) =>
      [[`${r.sender} · волна ${r.round}${r.status ? ' ✓' : ''}`, `fu:${contacts ? 'contact' : 'case'}:${r.round}:${r.santaId}`]]);
    const nav = [];
    const section = contacts ? 'contacts' : 'list';
    if (index > 0) nav.push(['← Назад', `fu:${section}:${index - 1}`]);
    if (index < end) nav.push(['Далее →', `fu:${section}:${index + 1}`]);
    if (nav.length) rows.push(nav);
    if (contacts) rows.push(followupBack);
    else {
      if (pending.length) rows.push([['Связаться с отправителем', 'fu:contacts:0']]);
      rows.push([['Таблица отправок', siteUrl + '/admin.html#followups'], ['← Админка', 'adm:home']]);
      if (!db.seasonThanksAt) rows.push([['Итоги участникам', 'fu:thanks']]);
    }
    showSupportPanel(out, chatId, panel, `🎁 <b>Задержки отправки</b>\nПодарков ждут: ${pending.length}. Разобрано: ${pending.filter((r) => r.status).length}.\n\n`
      + (pending.length ? (contacts ? 'Выберите, кому хотите написать.' : 'Выберите отправителя и статус. Тексты можно проверить перед отправкой.') : 'Список пуст.'), ib(rows));
  };

  function showFollowupContact(db, out, chatId, panel, row) {
    const account = db.users.find((u) => u.id === row.santaId);
    const handle = telegramHandle(account);
    const buttons = ib([
      ...(handle ? [[['Открыть личный чат', `https://t.me/${handle}`]]] : []),
      ...(account ? [[['Написать через бота', `adm:usermsg:${row.santaId}`]]] : []),
      [['← К статусам', `fu:case:${row.round}:${row.santaId}`], ['← К отправителям', 'fu:contacts:0']],
    ]);
    buttons.inline_keyboard.unshift(...FOLLOWUP_PHRASES.map(([label, phrase]) => [{ text: '📋 ' + label, copy_text: { text: phrase } }]));
    const phrases = FOLLOWUP_PHRASES.map(([label, phrase]) => `<b>${label}</b>\n${esc(phrase)}`).join('\n\n');
    showSupportPanel(out, chatId, panel, `<b>Связаться с отправителем ${esc(row.sender)}</b> · волна ${row.round}\n\n${phrases}`, buttons);
  }

  function showFollowupDraft(db, ctx, out, chatId, st, status, date, panel) {
    const row = core.shipmentFollowupRows(db).find((r) => r.key === st.key && r.progress === 'assigned');
    if (!row) throw new core.SantaError(409, 'Пара изменилась или подарок уже в пути.');
    const content = core.shipmentFollowupText(ctx, status, date);
    const next = { flow: 'fu-preview', key: st.key, status, date, token: followupToken() };
    db.tgState[chatId] = next;
    const channel = (linked) => linked ? 'Telegram и личный кабинет' : 'личный кабинет';
    const messages = [content.sender && `<b>Отправителю ${esc(row.sender)}</b> · ${channel(row.senderLinked)}\n${esc(content.sender)}\nКнопка «Я отправил подарок»`,
      `<b>Получателю ${esc(row.recipient)}</b> · ${channel(row.recipientLinked)}\n${esc(content.recipient)}`].filter(Boolean);
    showSupportPanel(out, chatId, panel, `<b>Предпросмотр · волна ${row.round}</b>\n\n${messages.join('\n\n')}`,
      ib([[['Сохранить и отправить', 'fu:apply:' + next.token]], [[ '← К статусам', `fu:case:${row.round}:${row.santaId}` ]], followupBack]));
  }

  function followupAction(db, ctx, out, chatId, cb) {
    const [, action, arg, value] = cb.data.split(':');
    const panel = supportPanelOf(cb.message);
    const st = db.tgState[chatId];
    if (action === 'list' || action === 'contacts') {
      if (st?.flow?.startsWith('fu-')) delete db.tgState[chatId];
      return followupList(db, out, chatId, panel, Number(arg) || 0, action === 'contacts');
    }
    if (action === 'case' || action === 'contact') {
      const row = core.shipmentFollowupRows(db).find((r) => r.round === Number(arg) && r.santaId === value && r.progress === 'assigned');
      if (!row) { out[0].text = 'Подарок уже в пути или пара изменилась.'; return followupList(db, out, chatId, panel); }
      if (action === 'contact') return showFollowupContact(db, out, chatId, panel, row);
      const token = followupToken();
      db.tgState[chatId] = { flow: 'fu-case', key: row.key, token };
      return showSupportPanel(out, chatId, panel,
        `<b>Волна ${row.round}</b>\nОтправитель: ${esc(row.sender)}\nПолучатель: ${esc(row.recipient)}\n\n`
        + (row.status ? `Текущий статус: ${core.FOLLOWUP_LABELS[row.status]}${row.date ? ' · ' + row.date : ''}` : 'Статус ещё не задан.')
        + (row.replyAt ? '\nОтправитель уже ответил организатору.' : ''),
        ib([[['Задерживается доставка', `fu:pick:${token}:delivery`]], [['Отправит завтра', `fu:pick:${token}:tomorrow`], ['Указать дату', `fu:pick:${token}:date`]],
          [['Разбираемся', `fu:pick:${token}:investigating`]], [['Нет связи · заменим подарок', `fu:pick:${token}:replacement`]],
          [['Связаться с отправителем', `fu:contact:${row.round}:${row.santaId}`]], followupBack]));
    }
    if (action === 'thanks') {
      if (!core.seasonRecap(db, ctx.now()).closed) { out[0].text = 'Общий срок отправки ещё не истёк.'; return; }
      if (db.seasonThanksAt) { out[0].text = 'Итоги уже отправлены.'; return; }
      const token = followupToken();
      db.tgState[chatId] = { flow: 'fu-thanks', token };
      const targets = core.seasonThanksTargets(db);
      return showSupportPanel(out, chatId, panel, `<b>Предпросмотр итогов</b>\nПолучателей: ${targets.length}. Участники с открытыми задержками получат персональные сообщения.\n\n${esc(core.SEASON_THANKS)}`,
        ib([[['Отправить итоги', `fu:thanks-send:${token}`]], followupBack]));
    }
    if (!st || st.token !== arg || !st.flow?.startsWith('fu-')) { out[0].text = 'Откройте свежий список задержек.'; return; }
    try {
      if (action === 'pick' && st.flow === 'fu-case') {
        if (value === 'date') {
          db.tgState[chatId] = { ...st, flow: 'fu-date', panel };
          return showSupportPanel(out, chatId, panel, 'Введите дату отправки в формате ДД.ММ.ГГГГ.', ib([followupBack]));
        }
        const tomorrow = new Date(ctx.now() + DAY + MSK).toISOString().slice(0, 10);
        return showFollowupDraft(db, ctx, out, chatId, st, value === 'tomorrow' ? 'extension' : value,
          value === 'tomorrow' ? tomorrow : null, panel);
      }
      if (action === 'apply' && st.flow === 'fu-preview') {
        const saved = core.saveShipmentFollowup(db, ctx, st.key, st.status, st.date);
        delete db.tgState[chatId];
        out[0].text = saved ? 'Статус сохранён. Уведомления поставлены в очередь.' : 'Этот статус уже был отправлен.';
        return followupList(db, out, chatId, panel);
      }
      if (action === 'thanks-send' && st.flow === 'fu-thanks') {
        const count = core.queueSeasonThanks(db, ctx);
        delete db.tgState[chatId];
        out[0].text = count ? `Итоги поставлены в очередь для ${count} участников.` : 'Сейчас отправлять итоги некому или они уже отправлены.';
        return followupList(db, out, chatId, panel);
      }
    } catch (e) {
      if (!(e instanceof core.SantaError)) throw e;
      out[0].text = e.message;
    }
  }

  function manageParticipant(db, out, chatId, uid) {
    const u = db.users.find((user) => user.id === uid);
    if (!u) return out.push({ chat_id: chatId, text: 'Участник больше недоступен.' });
    const rounds = [...new Set(db.pairs.filter((p) => p.santaId === uid || p.recipientId === uid).map(core.pairRound))].sort((a, b) => a - b);
    const rows = rounds.map((round) => [[`Волна ${round} · Пары`, `adm:chain:${uid}:${round}`]]);
    rows.push([['🔔 Уведомления участника', `adm:useralerts:${uid}`], ['🔎 Досье', `adm:who:${uid}`]]);
    rows.push([['✉️ Отправить уведомление', `adm:usermsg:${uid}`]]);
    out.push({ chat_id: chatId, text: `Управление участником @${esc(u.tg)}`, reply_markup: ib(rows) });
  }

  function showChainPlan(db, ctx, out, chatId, body) {
    try {
      const plan = call(db, ctx, 'POST', '/api/admin/chain', body, { isAdmin: true });
      const key = crypto.randomBytes(5).toString('hex');
      db.tgState[chatId] = { flow: 'admchainconfirm', body: { ...body, revision: plan.revision }, key };
      const action = body.action === 'exclude' ? 'Исключение участника' : 'Замена получателя';
      out.push({ chat_id: chatId, text: `<b>${action} · Волна ${plan.round}</b>\n${esc(plan.summary)}`,
        reply_markup: ib([[['Подтвердить', `adm:chainok:${key}`], ['Отмена', 'adm:x']]]) });
    } catch (e) {
      if (!(e instanceof core.SantaError)) throw e;
      out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) });
    }
  }

  function admMenu(db, out, chatId, panel) {
    showSupportPanel(out, chatId, panel, '⚙️ <b>Админка Тайного Санты</b>', ib([
      [[ADM.status, 'adm:st'], [ADM.who, 'adm:search']],
      [[ADM.inbox, 'adm:inbox'], ['📋 Отчёт', 'report:0']],
      [['🎁 Задержки отправки', 'fu:list:0']],
      ...(codexRequests.owner(db) === chatId ? [[['ChatGPT', 'codex:open']]] : []),
      [[ADM.send, 'adm:send'], ['🛡 Модерация', 'adm:moderation']],
      [['Участник: пары и уведомления', 'adm:manage'], ['🔔 Мои уведомления', 'adm:alerts']],
      [['🎁 Розыгрыш', siteUrl + '/admin.html#raffle'], ['🏆 Итоги', 'raffle:results']],
      [['🌐 Пары, волны и настройки', siteUrl + '/admin.html']],
    ]));
  }

  function admCallback(db, ctx, out, chatId, d) {
    const [, act, cat, nRaw, value] = d.split(':');
    const n = Number(nRaw) || 0;
    const st0 = db.tgState[chatId];
    if (act === 'alerts' || act === 'alert') {
      if (act === 'alert' && Object.hasOwn(ADMIN_NOTICE, cat) && ['on', 'off'].includes(nRaw)) {
        db.tgAdminPrefs = db.tgAdminPrefs || {};
        db.tgAdminPrefs[chatId] = { ...db.tgAdminPrefs[chatId], [cat]: nRaw === 'on' };
      }
      return adminNoticeMenu(db, out, chatId);
    }
    if (act === 'manage') {
      db.tgState[chatId] = { flow: 'admmanage' };
      return out.push({ chat_id: chatId, text: 'Введите имя, телефон или @ник участника.' });
    }
    if (act === 'user') return manageParticipant(db, out, chatId, cat);
    if (act === 'useralerts' || act === 'useralert') {
      const u = db.users.find((user) => user.id === cat);
      if (!u) return out.push({ chat_id: chatId, text: 'Участник больше недоступен.' });
      if (act === 'useralert' && Object.hasOwn(USER_NOTICE, nRaw) && ['on', 'off'].includes(value)) {
        db.tgUserPrefs = db.tgUserPrefs || {};
        db.tgUserPrefs[cat] = { ...db.tgUserPrefs[cat], [nRaw]: value === 'on' };
      }
      return out.push({ chat_id: chatId, text: `Уведомления @${esc(u.tg)}`,
        reply_markup: ib(noticeButtons(USER_NOTICE, userNotices(db, cat), (kind, mode) => `adm:useralert:${cat}:${kind}:${mode}`)) });
    }
    if (act === 'usermsg') {
      if (!db.users.some((u) => u.id === cat)) return;
      db.tgState[chatId] = { flow: 'admusermsg', uid: cat };
      return out.push({ chat_id: chatId, text: 'Введите уведомление для личного кабинета участника и его Telegram. /cancel — отмена.' });
    }
    if (act === 'chain') {
      const rows = [[['Исключить из этой волны', `adm:exclude:${cat}:${n}`]]];
      if (db.pairs.some((p) => p.santaId === cat && core.pairRound(p) === n)) rows.unshift([['Заменить получателя', `adm:replace:${cat}:${n}`]]);
      return out.push({ chat_id: chatId, text: `Волна ${n} · действия с цепочкой`, reply_markup: ib(rows) });
    }
    if (act === 'exclude') return showChainPlan(db, ctx, out, chatId, { action: 'exclude', userId: cat, round: n });
    if (act === 'replace') {
      db.tgState[chatId] = { flow: 'admreplace', uid: cat, round: n };
      return out.push({ chat_id: chatId, text: 'Введите имя или @ник нового получателя этой волны.' });
    }
    if (act === 'picknew' && st0 && st0.flow === 'admreplace' && (st0.candidates || []).includes(cat)) {
      return showChainPlan(db, ctx, out, chatId, { action: 'replace', userId: st0.uid, recipientId: cat, round: st0.round });
    }
    if (act === 'chainok') {
      if (!st0 || st0.flow !== 'admchainconfirm' || st0.key !== cat) return out.push({ chat_id: chatId, text: 'Подтверждение устарело. Откройте действие заново.' });
      delete db.tgState[chatId];
      try {
        call(db, ctx, 'POST', '/api/admin/chain', st0.body, { isAdmin: true });
        out.push({ chat_id: chatId, text: `✅ Цепочка волны ${st0.body.round} обновлена.`, reply_markup: ADMIN_KB });
      } catch (e) {
        if (!(e instanceof core.SantaError)) throw e;
        out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) });
      }
      return;
    }
    if (act === 'moderation') return modPanel(db, out, chatId);
    if (act === 'search') {
      db.tgState[chatId] = { flow: 'admwho' };
      out.push({ chat_id: chatId, text: 'Напишите имя или @ник участника.' });
      return;
    }
    if (act === 'st') return admStatus(db, ctx, out, chatId, Number(cat) || 0);
    if (act === 'who') { out.push(dossierMsg(db, chatId, cat)); return; }
    if (act === 'pkdone') {
      if (!st0 || st0.flow !== 'admpick' || !(st0.tgPhotos || []).length) { out.push({ chat_id: chatId, text: 'Сначала пришлите фото или код.' }); return; }
      delete db.tgState[chatId];
      try {
        call(db, ctx, 'POST', '/api/admin/pickup', { recipientId: st0.uid, round: st0.n, code: st0.code || '', tgPhotos: st0.tgPhotos }, { isAdmin: true });
        const u = db.users.find((x) => x.id === st0.uid) || {};
        out.push({ chat_id: chatId, text: `✅ Прикреплено: @${esc(u.tg || '?')} получил «заказ приехал, забирайте» с фото.`, reply_markup: ADMIN_KB });
      } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message), reply_markup: ADMIN_KB }); }
      return;
    }
    if (act === 'pk') {
      db.tgState[chatId] = { flow: 'admpick', uid: cat, n };
      const u = db.users.find((x) => x.id === cat) || {};
      out.push({ chat_id: chatId, text: `📬 Пришлите код получения для @${esc(u.tg || '?')} (${n}-я волна) — текстом и/или фото штрихкода / QR (можно несколько). Ему придёт «заказ приехал, забирайте», Санте — что код передан. /cancel — отмена.` });
      return;
    }
    if (act === 'send') return admSendMenu(out, chatId);
    if (act === 'l') return admList(db, ctx, out, chatId, cat, n);
    if (['r', 'o', 'c'].includes(act) && cat === 'notsent') return followupList(db, out, chatId, null);
    if (act === 'r') return admConfirm(db, ctx, out, chatId, cat, n, ADM_CATS[cat].text);
    if (act === 'o') {
      db.tgState[chatId] = { flow: 'admtext', cat, n };
      out.push({ chat_id: chatId, text: `✏️ Напишите текст для «${ADM_CATS[cat].label}» одним сообщением. Можно использовать {имя}, {срок}, {осталось}. /cancel — отмена.` });
      return;
    }
    if (act === 'c') {
      const people = admPeople(admState(db, ctx), cat, n);
      const tail = ADM_CATS[cat].text.replace(/^\{имя\}, /, '').replace(/\{срок\}|\{осталось\}|\{имя\}/g, (m) => (m === '{срок}' ? 'конца отправки' : ''));
      const body = tail ? tail[0].toUpperCase() + tail.slice(1) : 'Ваш текст';
      out.push({ chat_id: chatId, text: people.length ? `Ребята! 👋\n${people.map((u) => '@' + u.tg).join('\n')}\n\n${body}` : 'Никого 🎉' });
      out.push({ chat_id: chatId, text: '☝️ Перешлите или скопируйте это сообщение в общий чат.' });
      return;
    }
    if (act === 'x') { delete db.tgState[chatId]; out.push({ chat_id: chatId, text: 'Отменил.', reply_markup: ADMIN_KB }); return; }
    if ((act === 'go' || act === 'gou') && st0 && st0.flow === 'admsend') {
      delete db.tgState[chatId];
      if (st0.cat === 'notsent') return followupList(db, out, chatId, null);
      try {
        const BTN_FOR = { noack: 'whom', notsent: 'sent', notgot: 'received', invited: 'wave', noform: 'form', nobot: 'site' };
        const r = call(db, ctx, 'POST', '/api/admin/broadcast', { text: st0.text, userIds: st0.ids, site: true, tg: true, userTg: act === 'gou',
          buttons: BTN_FOR[st0.cat] ? [{ kind: BTN_FOR[st0.cat] }] : [] }, { isAdmin: true });
        out.push({ chat_id: chatId, text: `✅ Отправлено: ${r.sent} чел.` + (r.viaUser ? ` С аккаунта организатора в очереди: ${r.viaUser}.` : '') + ' Рассылка видна в админке в «Отправленных».', reply_markup: ADMIN_KB });
      } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) }); }
      return;
    }
    out.push({ chat_id: chatId, text: 'Эта кнопка устарела — откройте «📊 Статус» заново.' });
  }

  function modPanel(db, out, chatId) {
    const on = !!db.settings.moderation;
    const pending = db.users.filter((u) => !u.banned && db.participations[u.id] && core.modStatus(db.participations[u.id]) === 'pending').length;
    out.push({
      chat_id: chatId,
      text: `🛡 <b>Модерация анкет: ${on ? 'ВКЛЮЧЕНА' : 'ВЫКЛЮЧЕНА'}</b>\n` + (on
        ? `Новые анкеты ждут вашего решения — я пришлю их с кнопками «Одобрить / Отклонить».${pending ? `\nСейчас ждут: ${pending}.` : ''}`
        : 'Все анкеты сразу попадают в игру. О каждой новой я всё равно напишу — с кнопкой «Отклонить», если что-то не так.'),
      reply_markup: ib([[on ? ['🔓 Выключить модерацию', 'modset:off'] : ['🔒 Включить модерацию', 'modset:on']]]),
    });
  }

  function greet(out, db, chatId, u) {
    const p = db.participations[u.id];
    out.push({
      chat_id: chatId,
      text: `Привет, <b>${esc(u.name)}</b>! ☕\nЯ бот Тайного Санты Кофеманьяков. Напомню, когда начнётся жеребьёвка, подскажу, кому дарить, и не дам пропустить сроки отправки.\n\n${statusLine(db, u)}`,
      reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB,
    });
    if (!p) out.push({ chat_id: chatId, text: 'Заполним анкету прямо здесь?', reply_markup: ib([[['🎁 Заполнить анкету', 'form']]]) });
  }

  function link(db, out, chatId, u) {
    db.users.forEach((x) => { if (x.tgChatId === chatId && x.id !== u.id) delete x.tgChatId; });
    u.tgChatId = chatId;
    greet(out, db, chatId, u);
  }

  // ---------- поддержка в Telegram ----------
  function helpKey(u, from) { return u ? u.tg : String(from.username || 'id' + from.id).toLowerCase(); }

  function helpState(db, chatId, key, round) {
    db.tgHelpChats = db.tgHelpChats || {};
    db.tgHelpChats[key] = chatId;
    return db.tgState[chatId] = { flow: 'help', round };
  }

  function supportPair(db, user, round) {
    if (!user || user.banned || !core.waveOf(db, round)?.confirmedAt) return null;
    return db.pairs.find((p) => p.santaId === user.id && core.pairRound(p) === round && !p.failed);
  }

  function helpAdminButton(label, action, target, round = 0, pair, recordId) {
    const data = `ha:${action}:${target}:${round}${recordId ? ':' + recordId : ''}`;
    return [label, `${data}:${sign(data + ':' + (pair ? pair.santaId + ':' + pair.recipientId : ''))}`];
  }

  const supportPanelOf = (message) => message?.message_id
    ? { id: message.message_id, caption: !!message.photo } : null;
  const supportInboxRow = () => [[ADM.inbox, 'adm:inbox']];

  function showSupportPanel(out, chatId, panel, text, replyMarkup) {
    const item = { chat_id: chatId, reply_markup: replyMarkup || ib([]) };
    if (!panel) return out.push({ ...item, text });
    const body = panel.caption ? { method: 'editMessageCaption', caption: text } : { method: 'editMessageText', text };
    return out.push({ ...item, ...body, message_id: panel.id, parse_mode: 'HTML' });
  }

  function removeSupportPanel(out, chatId, panel) {
    if (panel) out.push({ method: 'deleteMessage', chat_id: chatId, message_id: panel.id });
  }

  function navigatePanel(out, chatId, panel, text, replyMarkup) {
    if (panel?.caption && text.length > 1024) {
      showSupportPanel(out, chatId, null, text, replyMarkup);
      removeSupportPanel(out, chatId, panel);
    } else showSupportPanel(out, chatId, panel, text, replyMarkup);
  }

  function discardHelpDraft(db, out, chatId, keepPanel) {
    const draft = db.tgState[chatId];
    if (draft?.flow !== 'helpreply') return;
    delete db.tgState[chatId];
    if (draft.panel?.id !== keepPanel?.id) removeSupportPanel(out, chatId, draft.panel);
  }

  function helpHistory(db) {
    if (db.tgHelpHistory) return db.tgHelpHistory;
    const history = [];
    for (const old of db.tgHelpRecent || []) {
      const request = db.tgState[old.chatId]?.request;
      history.push({ id: crypto.randomBytes(8).toString('hex'), chatId: old.chatId, key: old.key,
        status: old.waiting ? 'waiting' : 'legacy', text: request?.text || '' });
    }
    for (const [key, chatId] of Object.entries(db.tgHelpChats || {})) {
      const request = db.tgState[chatId]?.request;
      if (request?.text && !history.some((record) => record.chatId === chatId)) {
        history.push({ id: crypto.randomBytes(8).toString('hex'), chatId, key, status: 'legacy', text: request.text });
      }
    }
    for (const report of db.tgHelpReportPages || []) {
      if (!report.pages?.length) continue;
      const old = history.find((item) => item.chatId === report.chatId);
      history.push({ id: crypto.randomBytes(8).toString('hex'), chatId: report.chatId, key: old?.key,
        status: 'legacy', pages: report.pages, text: report.pages[0].split('<b>Участник</b>\n').at(-1).replace(/<[^>]+>/g, '') });
    }
    return db.tgHelpHistory = history;
  }

  const HELP_STATUS = { waiting: 'Ждёт ответа', auto: 'Ответил бот', answered: 'Отвечено', closed: 'Закрыто', legacy: 'Старое обращение' };
  const helpRecordActions = (record) => record && record.status !== 'closed'
    ? [[['✍️ Ответить', 'hh:reply:' + record.id], ['⚡ Быстрый ответ', 'hh:quick:' + record.id]],
      [['Закрыть обращение', 'hh:close:' + record.id]]] : [];
  const helpAfterReply = (record) => [
    ...(record ? [[['Исходное обращение', 'hh:view:' + record.id + ':0']],
      [['Закрыть обращение', 'hh:close:' + record.id]]] : []),
    supportInboxRow(),
  ];
  const helpLabel = (record) => record.key && !/^id\d+$/i.test(record.key) ? '@' + record.key
    : record.name || `Участник №${record.chatId}`;
  const helpExcerpt = (record) => (record.text || (record.attachment ? 'Вложение' : 'Текст не сохранился'))
    .replace(/\s+/g, ' ').trim().slice(0, 100);

  const supportArchiveRow = () => [['Архив', 'hh:archive:0']];

  function helpInbox(db, out, chatId, panel, page = 0, archived = false) {
    const draft = db.tgState[chatId];
    if (!panel && draft?.flow === 'helpreply') panel = draft.panel;
    discardHelpDraft(db, out, chatId, panel);
    const all = helpHistory(db).filter((entry) => entry.chatId !== chatId && (entry.status === 'closed') === archived)
      .sort((a, b) => Number(b.status === 'waiting') - Number(a.status === 'waiting'));
    page = Math.max(0, Math.min(page, Math.ceil(all.length / 7) - 1));
    const entries = all.slice(page * 7, page * 7 + 7);
    const rows = entries.map((entry, index) => [[`${index + 1}. ${helpLabel(entry).slice(0, 45)}`, 'hh:view:' + entry.id + ':0']]);
    const title = archived ? 'Архив обращений' : 'Обращения';
    const text = entries.length ? `<b>${title}</b>\n\n` + entries.map((entry, index) =>
      `${index + 1}. <b>${esc(helpLabel(entry))}</b> · ${HELP_STATUS[entry.status]}\n${esc(helpExcerpt(entry))}`).join('\n\n')
      : archived ? 'В архиве пока нет закрытых обращений.' : 'Активных обращений пока нет.';
    const list = archived ? 'hh:archive:' : 'hh:list:';
    const nav = [];
    if (page > 0) nav.push(['← Назад', list + (page - 1)]);
    if ((page + 1) * 7 < all.length) nav.push(['Далее →', list + (page + 1)]);
    if (nav.length) rows.push(nav);
    rows.push(archived ? [['← К активным', 'hh:list:0']] : supportArchiveRow(), [['Закрыть', 'adm:inboxclose']]);
    navigatePanel(out, chatId, panel, text, ib(rows));
  }

  function viewHelpRecord(out, chatId, panel, record, page) {
    const header = `<b>${esc(helpLabel(record))}</b> · ${HELP_STATUS[record.status]}`;
    const pages = record.pages ? [...record.pages] : [];
    function addSection(title, text) {
      const chars = Array.from(text);
      let firstPage = pages.length;
      for (let offset = 0; offset < chars.length; offset += 1000) {
        const content = esc(chars.slice(offset, offset + 1000).join(''));
        const section = `<b>${title}${offset ? ' · продолжение' : ''}</b>\n${content}`;
        const last = pages.at(-1);
        if (!offset && last && last.length + section.length < 3400) {
          firstPage = pages.length - 1;
          pages[firstPage] = last + '\n\n' + section;
        } else pages.push(section);
      }
      return firstPage;
    }
    if (!record.pages?.length) addSection('Исходное сообщение',
      record.text || (record.attachment ? 'Участник прислал вложение.' : 'Текст этого обращения не сохранился.'));
    let answerPage;
    for (const [i, reply] of (record.replies || []).entries()) {
      const added = addSection(i ? 'Ответ организатора ' + (i + 1) : 'Ответ организатора', reply);
      if (answerPage === undefined) answerPage = added;
    }
    if (answerPage === undefined && record.status === 'answered') {
      answerPage = addSection('Ответ организатора', 'Текст старого ответа не сохранился.');
    }
    for (const followup of record.followups || []) addSection('Ответ участника', followup);
    const count = pages.length;
    if (page < 0 || page >= count) return;
    const rows = helpRecordActions(record);
    if (record.attachment) rows.push([helpAdminButton('📎 Открыть вложение', 'file', record.chatId, record.attachment)]);
    if (page > 0) rows.push([['← Назад', `hh:view:${record.id}:${page - 1}`]]);
    if (page + 1 < count) rows.push([['Далее →', `hh:view:${record.id}:${page + 1}`]]);
    if (answerPage > page + 1) rows.push([['К ответу', `hh:view:${record.id}:${answerPage}`]]);
    rows.push(record.status === 'closed' ? [['← К архиву', 'hh:archive:0']] : supportInboxRow());
    navigatePanel(out, chatId, panel, header + '\n\n' + pages[page], ib(rows));
  }

  function helpReportPage(out, chatId, report, index, messageId) {
    const choices = [...report.choices];
    if (report.pages.length > 1) {
      const nav = [];
      if (index > 0) nav.push(['← Назад', `hr:${report.id}:${index - 1}`]);
      if (index + 1 < report.pages.length) nav.push(['Далее →', `hr:${report.id}:${index + 1}`]);
      choices.push(nav);
    }
    out.push({ chat_id: chatId, text: report.pages[index], reply_markup: ib(choices),
      ...(messageId ? { method: 'editMessageText', message_id: messageId, parse_mode: 'HTML' } : {}) });
  }

  function mirrorHelp(db, out, chatId, user, key, replies, { message, request, forwarded, at } = {}) {
    const admins = adminsFor(db, 'help').filter((admin) => admin !== chatId);
    const history = helpHistory(db);
    const textOriginal = message?.text ?? message?.caption ?? request?.text ?? '';
    let record = request?.historyId && history.find((entry) => entry.id === request.historyId);
    if (!record) {
      record = { id: crypto.randomBytes(8).toString('hex'), chatId, key, uid: user?.id,
        name: user?.name || message?.from?.first_name, text: textOriginal, at,
        attachment: !message?.text ? message?.message_id : undefined, status: 'auto' };
      history.unshift(record);
      if (request) request.historyId = record.id;
    }
    if (forwarded) record.status = 'waiting';
    const recent = db.tgHelpRecent || [];
    db.tgHelpRecent = [{ chatId, key, waiting: !!forwarded || !!recent.find((entry) => entry.chatId === chatId)?.waiting },
      ...recent.filter((entry) => entry.chatId !== chatId)].slice(0, 40);
    if (!admins.length) return;
    const choices = helpRecordActions(record);
    if (user) choices.push([helpAdminButton('🔎 Досье участника', 'who', chatId)]);
    if (forwarded) {
      choices.push([helpAdminButton('✅ Взял в работу', 'take', chatId, 0, null, record.id),
        helpAdminButton('❓ Уточнить вопрос', 'detail', chatId, 0, null, record.id)]);
      for (const [round, recipientId] of Object.entries(request?.pending || {})) {
        const pair = supportPair(db, user, Number(round));
        if (pair?.status === 'assigned' && pair.recipientId === recipientId) {
          choices.push([helpAdminButton(`📦 Отметить отправку · Волна ${round}`, 'sent', chatId, round, pair, record.id)]);
        }
      }
    }
    const heading = forwarded ? '🆘 <b>Нужен ответ организатора</b>' : '🤖 <b>Диалог поддержки</b>';
    const header = `${heading}\nУчастник: ${esc(helpLabel(record))}${user && helpLabel(record) !== user.name ? ' · ' + esc(user.name) : ''}${request?.round ? '\nВолна: ' + request.round : ''}`;
    const question = record.text;
    const photo = message?.photo?.at(-1)?.file_id;
    const response = replies.map((reply) => reply.text).filter(Boolean).join('\n\n');
    const hasAttachment = message?.message_id && !message.text;
    const text = header + '\n\n<b>Участник</b>\n' + (esc(question) || (hasAttachment ? '📎 Вложение' : 'Запросил помощь'))
      + (response ? '\n\n<b>Бот</b>\n' + response : '');
    if (photo && text.length <= 1024) {
      for (const admin of admins) out.push({ method: 'sendPhoto', chat_id: admin, photo, caption: text, parse_mode: 'HTML', reply_markup: ib(choices) });
      return;
    }
    if (hasAttachment) choices.push([helpAdminButton('📎 Открыть вложение', 'file', chatId, message.message_id)]);
    const report = { chatId, choices, pages: [text] };
    if (text.length > 3900) {
      const plain = response.replace(/<\/?(?:b|code|tg-spoiler)>/g, '')
        .replace(/&(amp|lt|gt);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>' })[name]);
      const lines = (question || '📎 Вложение') + (response ? '\n\nБот\n' + plain : '');
      const chars = Array.from(lines);
      report.id = crypto.randomBytes(8).toString('hex');
      report.pages = [];
      for (let i = 0; i < chars.length; i += 1600) report.pages.push(esc(chars.slice(i, i + 1600).join('')));
      report.pages = report.pages.map((page, i) => `${header}\n\nЧасть ${i + 1} из ${report.pages.length}\n\n${i ? '' : '<b>Участник</b>\n'}${page}`);
      db.tgHelpReportPages = (db.tgHelpReportPages || []).slice(-29).concat(report);
    }
    for (const admin of admins) {
      helpReportPage(out, admin, report, 0);
    }
  }

  function supportAnswer(out, chatId, text, rows = []) {
    out.push({ chat_id: chatId, text: text + '\n\nЕсли остались вопросы, нажми «Остались вопросы».',
      reply_markup: ib([...rows, [['Остались вопросы', 'support:more']]]) });
  }

  function helpForward(db, out, chatId, st, rows = []) {
    if (!adminsFor(db, 'help').some((admin) => admin !== chatId)) {
      supportAnswer(out, chatId, 'Тут лучше уточнить у организаторов. Попробуй написать им в чате проекта.', rows);
      return;
    }
    st.forwarded = true;
    st.awaitingOrganizer = true;
    delete st.request;
    supportAnswer(out, chatId, 'Передал твой вопрос организаторам. Они ответят здесь, в этом чате.', rows);
    return true;
  }

  function recordHelpReply(db, chatId, { recordId, text, close = true, at }) {
    const history = helpHistory(db);
    const record = recordId ? history.find((item) => item.id === recordId && item.chatId === chatId)
      : history.find((item) => item.chatId === chatId && item.status === 'waiting')
        || history.find((item) => item.chatId === chatId && item.status !== 'closed');
    if (record) {
      if (text) { (record.replies ||= []).push(text); record.lastReplyAt = at; }
      if (close && record.status !== 'closed') record.status = 'answered';
    }
    if (close) syncHelpWaiting(db, chatId);
    return record;
  }

  function syncHelpWaiting(db, chatId) {
    const waiting = helpHistory(db).some((item) => item.chatId === chatId && item.status === 'waiting');
    const entry = (db.tgHelpRecent || []).find((item) => item.chatId === chatId);
    if (entry) entry.waiting = waiting;
    const state = db.tgState[chatId];
    if (!waiting && state?.flow === 'help') {
      delete state.awaitingOrganizer;
      delete state.forwarded;
    }
  }

  function noteHelpThanks(db, out, chatId, text) {
    const normalized = text.toLowerCase().replace(/ё/g, 'е').replace(/[!.,…😊🙏❤️❤\s]+/g, ' ').trim();
    if (!/^(?:спасибо(?: (?:большое|огромное|вам|все понятно|за помощь|за ответ|разобрался|разобралась))*|большое спасибо|огромное спасибо|благодарю)$/.test(normalized)) return false;
    const record = helpHistory(db).filter((item) => item.chatId === chatId && (item.replies?.length || item.status === 'answered'))
      .sort((a, b) => (b.lastReplyAt || 0) - (a.lastReplyAt || 0))[0];
    if (!record) return false;
    if (record.status === 'closed') return true;
    (record.followups ||= []).push(text);
    for (const admin of adminsFor(db, 'help')) {
      if (admin !== chatId) out.push({ chat_id: admin, text: `<b>${esc(helpLabel(record))} ответил(а)</b>\n\n${esc(text)}`,
        reply_markup: ib(helpAfterReply(record)) });
    }
    return true;
  }

  function santaProblem(db, out, chatId, user, st, request) {
    const hasRecipient = user && !user.banned && db.pairs.some((p) => p.santaId === user.id && !p.failed
      && core.waveOf(db, core.pairRound(p))?.confirmedAt);
    const rows = hasRecipient ? [[['🎁 Открыть актуальные данные получателя', 'whom']]] : [];
    return { forwarded: helpForward(db, out, chatId, st, rows), request };
  }

  function incomingSupport(user, from, gifts, request, answer) {
    const name = user?.name || from.first_name;
    const greeting = name ? `${esc(name)}, привет!` : 'Привет!';
    if (!user || user.banned) return answer(greeting + '\n\nЧтобы посмотреть статус подарка, привяжи Telegram в личном кабинете.',
      [[['🌐 Личный кабинет', siteUrl + '/cabinet.html']]]);
    const statuses = gifts.map((gift) => {
      const state = gift.failed ? 'нужна помощь организатора'
        : gift.status === 'received' ? 'подарок получен'
        : (gift.arrivedAt || gift.pickupCode || gift.pickupPhotos?.length || gift.pickupTgCount) ? 'подарок уже в пункте выдачи'
        : gift.status === 'sent' ? 'Санта отметил отправку'
        : gift.status === 'assigned' ? 'Санта ещё не отметил отправку' : 'статус пока неизвестен';
      return `Волна ${gift.round} · ${state}${gift.track ? '\nТрек: <code>' + esc(gift.track) + '</code>' : ''}${gift.pickupCode ? '\nКод получения: <tg-spoiler>' + esc(gift.pickupCode) + '</tg-spoiler>' : ''}`;
    });
    const active = gifts.filter((gift) => !gift.failed);
    const pickup = /код|qr|штрихкод/i.test(request.text)
      && gifts.some((gift) => gift.pickupCode || gift.pickupPhotos?.length || gift.pickupTgCount);
    const rows = pickup ? [[['📬 Код и QR для получения', siteUrl + '/cabinet.html#gift']]]
      : active.length ? [[['💬 Написать своему Санте', active.length === 1 ? 'msg:s:' + active[0].round : 'chat:s']]] : [];
    return answer(greeting + '\n\n' + (statuses.join('\n\n') || 'Пока не вижу входящего подарка для этой волны.')
      + (active.some((gift) => gift.status === 'assigned') ? '\nОбщий срок отправки подарков — 15 декабря.' : '')
      + (pickup ? '\n\nКод и фото доступны по кнопке ниже.'
        : active.length ? '\n\nХочешь уточнить статус заказа? Анонимно напиши своему Санте по кнопке ниже.' : '')
      + '\n\nЕсли что-то не так именно с Сантой, напиши здесь «Санта».', rows);
  }

  const isSantaProblem = (text) => /^\s*санта[!?.\s]*$/i.test(text);
  const isIncomingQuestion = (text) =>
    /(?:где|статус|трек|код|когда).{0,35}(?:заказ|посыл|подар|получен|получить)|что с (?:моим )?заказом|мой заказ.{0,15}отправлен|отправил[аи]?\s+ли|(?:мне|санта)\s+(?:уже\s+)?отправил|(?:отправил[аи]?|отправлен\S*)\s+мне|трек|код получения/i.test(text);

  function helpMessage(db, ctx, out, chatId, msg, from, st, updateId) {
    const user = userByChat(db, chatId);
    const previous = st.request;
    const request = { key: helpKey(user, from), text: (msg.text || msg.caption || '').slice(0, 1000),
      token: sign(`help:${chatId}:${updateId}`) };
    const q = request.text.toLowerCase().replace(/ё/g, 'е');
    const wave = q.match(/(?:^|\D)([1-3])(?:-?[яюой]{1,2})?\s*(?:-\s*)?волн/)?.[1]
      || q.match(/волн\S*\s*(?:№\s*)?([1-3])(?:\D|$)/)?.[1];
    if (wave || st.round) request.round = Number(wave || st.round);
    st.request = request;
    const forward = () => {
      if (st.awaitingOrganizer && previous?.pending) request.pending = previous.pending;
      return { forwarded: helpForward(db, out, chatId, st), request };
    };
    const answer = (text, rows) => supportAnswer(out, chatId, text, rows);

    if (isSantaProblem(q)) return santaProblem(db, out, chatId, user, st, request);
    if (/^(?:🆘\s*)?позов(?:и|ать)\s+организатора[.!]?$/i.test(msg.text || '')) {
      if (previous?.text) return { forwarded: helpForward(db, out, chatId, st), request: previous, usePrevious: true };
      st.awaitingOrganizer = true;
      delete st.request;
      answer('Расскажи, что случилось. Передам вопрос организаторам.');
      return { prompt: true };
    }
    if (st.awaitingOrganizer || !msg.text || /(?:позов|передай|соедини|хочу\s+(?:поговорить|написать)).{0,30}организатор|не\s+помог|(?:неверн|неправильн|сменил|старый).{0,25}(?:адрес|телефон|пвз)|(?:адрес|телефон|пвз).{0,25}(?:неверн|неправильн|изменил|не работает)|отказаться|заменить получателя|сбросить пароль|забыл\S* пароль/.test(q)) {
      return forward();
    }
    if (/розыгрыш|номер(?:ок|к[аиоу])|билет.*розыгрыш/.test(q)) {
      const raffle = user ? call(db, ctx, 'GET', '/api/raffle', null, { userId: user.id }) : null;
      const numbers = raffle?.tickets.map((t) => `Волна ${t.round} — №${t.number}`).join('\n');
      return answer(`Розыгрыш пройдёт 10 декабря в 23:59 по Москве. За каждую волну с отмеченной отправкой бот начисляет номерок.${raffle ? '\n\n' + (numbers || 'У тебя пока нет номерков.') : ''}`,
        [[['Розыгрыш', 'raffle:menu']]]);
    }
    if (/логин|войти|вход|парол/.test(q)) {
      return answer(user && !user.banned ? `Твой логин на сайте — <code>@${esc(user.tg)}</code>. Если регистрировался здесь, пароль остался в сообщении о создании аккаунта.`
        : 'Если у тебя уже есть аккаунт, зайди в личный кабинет и привяжи Telegram.', [[['Личный кабинет', siteUrl + '/cabinet.html']]]);
    }

    const photo = /фото|фотк|фотогр|скрин|штрих.?код|qr|куар|кьюар/.test(q);
    const lookingForPickup = photo && /(?:где|как).{0,15}(?:найти|посмотреть|получить).{0,35}(?:код|qr|фото)|(?:мой|для меня)\s+(?:qr|код получения)/.test(q);
    const sendPhoto = photo && /куда|как|где|хочу|можно|(?:при|за|до)креп|(?:при|ото)слат|отправ|загруз|передат/.test(q);
    const chatPhoto = photo && /(?:в|через)\s+(?:аноним\S*\s+)?(?:чат|переписк)|фото\s+с\s+подписью/.test(q);
    const howToSend = /(?:как|куда|через что).{0,26}(?:отправить|отправлять|высылать).{0,20}(?:посылку|подарок|заказ)|(?:какой службой|через озон|ozon).{0,30}отправ/.test(q);
    const howToReceive = /(?:как|где).{0,25}(?:забрать|получить).{0,22}(?:заказ|подарок|посылку)|как\s+отметить.{0,15}получение/.test(q);
    if (chatPhoto) {
      return answer('Открой переписку и выбери, кому хочешь написать. Затем прикрепи фото в Telegram. Подпись можно добавить прямо к фото.',
        [[['Открыть переписку', 'chat']]]);
    }
    if (sendPhoto && !lookingForPickup) {
      return answer('Открой «Кому я дарю» и выбери нужную посылку. Когда заказ приедет, нажми «Заказ приехал — передать код» и пришли фото QR-кода или штрихкода. Получатель увидит его здесь, в боте.',
        [[['Кому я дарю', 'whom']]]);
    }
    if (howToSend) {
      return answer('В «Кому я дарю» есть адрес пункта выдачи Ozon, телефон и пожелания получателя. После отправки нажми «Я отправил подарок», чтобы получатель увидел статус.',
        [[['Кому я дарю', 'whom']]]);
    }
    if (howToReceive && /отметить|подтвердить/.test(q)) {
      return answer('Если подарок уже у тебя, нажми «Я получил подарок» и подтверди нужную волну.',
        [[['Я получил подарок', 'gotmenu']]]);
    }

    const shipment = !/никогда|(?:еще\s+)?не\s+отправил|не\s+могу\s+отправить|как\s+отправить/.test(q)
      && !/(?:мне|санта)\s+(?:уже\s+)?отправил|(?:отправил[аи]?|отправлен\S*)\s+мне/.test(q)
      && /(?:подтверд|отмет|зафиксир)\S*.{0,30}(?:отправ|посыл|подар)|(?:отправ|посыл|подар)\S*.{0,35}(?:подтверд|отмет)|(?:уже\s+|я\s+)отправил|отправил[аи]?\s+(?:посылку|подарок)/.test(q);
    const incoming = lookingForPickup || isIncomingQuestion(q);
    const recipient = /данные|адрес|пвз|телефон|кому\s+(?:дар|отправ)|получател|пожелан/.test(q);
    const schedule = /срок|дедлайн|до какого|до скольки|когда.*отправ|когда.*жереб/.test(q);
    const form = /анкет|модерац/.test(q);
    const ownAddress = /(?:мой|свой)\s+(?:адрес|пвз)|адрес.{0,20}(?:я указал|моей анкеты)/.test(q);
    const ownPhone = /(?:мой|свой)\s+(?:номер\s+)?телефон|телефон.{0,20}(?:я указал|моего аккаунта)/.test(q);
    const conversation = /(?:как|где|хочу).{0,15}(?:напис|связ).{0,25}(?:санте|получател)|переписк/.test(q);
    if (!(shipment || incoming || recipient || schedule || form || conversation || howToReceive)) return forward();
    if ((incoming || howToReceive) && !recipient && !conversation && !schedule) {
      const gifts = user && !user.banned ? call(db, ctx, 'GET', '/api/me', null, { userId: user.id }).incomings : [];
      return incomingSupport(user, from, gifts.filter((gift) => !request.round || gift.round === request.round), request, answer);
    }
    if (!user || user.banned) {
      return answer('Для данных участника нужен привязанный аккаунт. Открой личный кабинет и подключи Telegram. Если не получится, позови организатора.', [[['🌐 Личный кабинет', siteUrl + '/cabinet.html']]]);
    }

    if (ownPhone && !ownAddress) {
      return answer(`Телефон твоего аккаунта: <tg-spoiler>${esc(user.phone)}</tg-spoiler>.`);
    }
    if (conversation) {
      return answer('Открой переписку и выбери нужную волну. Сообщение уйдёт анонимно.',
        [[['Открыть переписку', /санте/.test(q) ? 'chat:s' : /получател/.test(q) ? 'chat:r' : 'chat']]]);
    }
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: user.id });
    const inScope = (item) => !request.round || item.round === request.round;
    const assignments = me.assignments.filter(inScope);
    if (ownAddress) {
      const addresses = me.ownAnketas.filter((a) => inScope(a) && a.address).map((a) =>
        `${a.round ? 'Волна ' + a.round : 'Анкета'} · <tg-spoiler>${esc(a.address)}</tg-spoiler>`);
      return answer(addresses.join('\n') || 'Не нашёл адрес в твоей анкете для этой волны.');
    }
    if (shipment) {
      const pending = assignments.filter((a) => a.status === 'assigned' && supportPair(db, user, a.round));
      if (!pending.length) return answer(assignments.some((a) => ['sent', 'received'].includes(a.status))
        ? 'Отправка уже отмечена. Если какой-то статус указан неверно, позови организатора.'
        : 'Не нашёл посылку, которую можно отметить отправленной. Позови организатора, если считаешь, что это ошибка.');
      request.pending = Object.fromEntries(pending.map((a) => [a.round, supportPair(db, user, a.round).recipientId]));
      return answer('Если посылка уже в пути, подтверди отправку нужной волны. Получателю придёт уведомление.',
        pending.map((a) => [[`Отправил(а) · Волна ${a.round}`, `help:sent:${request.token}:${a.round}`]]));
    }
    if (schedule) {
      const waves = me.settings.waves.filter((w) => request.round ? w.n === request.round : assignments.some((a) => a.round === w.n) || me.round === w.n);
      const scheduleLines = waves.map((w) => `Волна ${w.n} · отправка до ${fmtDay(w.end)}${w.drawAt && !w.confirmed ? ', жеребьёвка ' + fmtDT(Date.parse(w.drawAt)) : ''}`);
      return answer(scheduleLines.join('\n') || 'Сроки всех волн можно посмотреть на сайте.', [[['🌐 Расписание', siteUrl]]]);
    }
    if (form && !recipient) {
      return answer(statusLine(db, user), [[['📝 Мои анкеты', 'form:show']]]);
    }
    const details = assignments.filter((a) => supportPair(db, user, a.round)).map((a) =>
      `🌊 <b>Волна ${a.round}</b>\nПВЗ Ozon: <tg-spoiler>${esc(a.recipient.address || 'не указан')}</tg-spoiler>\nТелефон: <tg-spoiler>${esc(a.recipient.phone || 'не указан')}</tg-spoiler>\nПожелания: ${esc(a.recipient.wishes || 'не указаны')}`);
    return answer(details.join('\n\n') || 'Для этой волны пока нет опубликованных данных получателя.',
      details.length ? [[['🎁 Кому я дарю', 'whom']]] : []);
  }

  function helpParticipantAction(db, ctx, out, chatId, user, st, data, source) {
    const [, action, token, round] = data.split(':');
    const gift = action === 'sent' ? supportPair(db, user, Number(round)) : null;
    if (isCompleteGift('s', gift)) { shortGiftStatus(out, chatId, 's'); return; }
    const request = st?.flow === 'help' && st.request;
    if (!request || request.token !== token) {
      out[0].text = 'Этот вопрос уже закрыт. Можно написать новый.';
      return;
    }
    if (action === 'human') return helpForward(db, out, chatId, st);
    if (action === 'santa') return santaProblem(db, out, chatId, user, st, request).forwarded;
    if (action === 'cancel') {
      delete st.request;
      supportAnswer(out, chatId, 'Хорошо, статус посылки остаётся прежним.');
      return;
    }
    const pair = supportPair(db, user, Number(round));
    if (action !== 'sent' || !pair || pair.status !== 'assigned' || request.pending?.[round] !== pair.recipientId) {
      supportAnswer(out, chatId, 'Статус или получатель этой волны уже изменился. Проверь «Кому я дарю».', [[['Кому я дарю', 'whom']]]);
      return;
    }
    call(db, ctx, 'POST', '/api/sent', { round: Number(round), track: pair.track || '' }, { userId: user.id });
    updateGiftButton(out, chatId, source, 's', { round: Number(round) }, data);
    delete st.request;
    supportAnswer(out, chatId, `Отправка в волне ${round} подтверждена. Получатель получит уведомление.`,
      [[['Заказ приехал — передать код', 'pick:' + round]]]);
  }

  const HELP_QUICK_REPLIES = {
    recipient: ['Связался с получателем', 'Связался с вашим получателем, жду ответа. Как только будет информация, напишу сюда.'],
    sender: ['Связался с Сантой', 'Написал твоему Санте, жду ответа. Как только он ответит, сообщу здесь.'],
    checking: ['Проверю и вернусь', 'Проверю, что случилось, и напишу сюда, когда разберусь.'],
    wave: ['Уточнить волну', 'Подскажи, пожалуйста, о какой волне и посылке речь? Так быстрее найду нужную информацию.'],
    parcel: ['Уточню статус посылки', 'Уточню статус отправки и напишу сюда, как только будет информация.'],
    ready: ['Вопрос решён', 'Готово, вопрос решён. Если что-то ещё понадобится, напиши сюда.'],
    thanks: ['Спасибо за уточнение', 'Спасибо, что уточнили! Если понадобится ещё помощь, напишите сюда.'],
  };

  function beginHelpReply(db, out, chatId, panel, target, record, text) {
    discardHelpDraft(db, out, chatId, panel);
    const user = userByChat(db, target);
    const recent = (db.tgHelpRecent || []).find((entry) => entry.chatId === target);
    const targetLabel = helpLabel(record || { key: user?.tg || recent?.key, name: user?.name, chatId: target });
    const draft = db.tgState[chatId] = { flow: 'helpreply', target, targetLabel, panel, recordId: record?.id, buttons: [] };
    if (text) {
      draft.text = text;
      draft.token = crypto.randomBytes(6).toString('hex');
      helpDraftPanel(out, chatId, draft, false);
      return;
    }
    const rows = record ? [[['Исходное обращение', 'hh:view:' + record.id + ':0']], supportInboxRow()] : [supportInboxRow()];
    showSupportPanel(out, chatId, panel, `Напиши ответ ${esc(targetLabel)}. Перед отправкой можно добавить кнопки.`, ib(rows));
  }

  function helpOrganizerAction(db, ctx, out, chatId, callback) {
    if (!isAdmin(db, chatId)) return;
    const data = callback.data;
    const panel = supportPanelOf(callback.message);
    const parts = data.split(':');
    const [, action, rawTarget, round] = parts;
    const token = parts.at(-1);
    const recordId = parts.length === 6 ? parts[4] : undefined;
    const target = Number(rawTarget);
    const user = userByChat(db, target);
    const record = recordId && helpHistory(db).find((item) => item.id === recordId && item.chatId === target);
    const pair = action === 'sent' ? supportPair(db, user, Number(round)) : null;
    const signed = data.slice(0, data.lastIndexOf(':')) + ':' + (pair ? pair.santaId + ':' + pair.recipientId : '');
    if (!Number.isSafeInteger(target) || token !== sign(signed) || (action === 'sent' && pair?.status !== 'assigned')) {
      out[0].text = 'Действие больше недоступно: статус или получатель изменился.';
      return;
    }
    if (record?.status === 'closed') { out[0].text = 'Обращение уже закрыто.'; return; }
    if (action === 'reply') {
      beginHelpReply(db, out, chatId, panel, target);
      return;
    }
    if (action === 'who' && user) {
      out.push(dossierMsg(db, chatId, user.id));
      return;
    }
    if (action === 'file' && Number.isSafeInteger(Number(round)) && Number(round) > 0) {
      out.push({ method: 'forwardMessage', chat_id: chatId, from_chat_id: target, message_id: Number(round) });
      return;
    }
    if (action === 'sent') {
      call(db, ctx, 'POST', '/api/sent', { round: Number(round), track: pair.track || '' }, { userId: user.id });
      const text = `📦 Организатор подтвердил отправку в волне ${round}. Получатель получит уведомление.`;
      const saved = recordHelpReply(db, target, { recordId, text, at: ctx.now() });
      if (target !== chatId) out.push({ chat_id: target, text });
      showSupportPanel(out, chatId, panel, `✅ Волна ${round}: отправка подтверждена.`, ib(helpAfterReply(saved)));
      return;
    }
    const replies = { take: 'Я взял твой вопрос в работу. Напишу сюда, когда разберусь.',
      detail: 'Расскажи, пожалуйста, чуть подробнее, что не получилось. Если вопрос про посылку, укажи волну.' };
    if (!Object.hasOwn(replies, action)) return;
    if (action === 'detail') {
      db.tgState[target] = { ...db.tgState[target], flow: 'help', awaitingOrganizer: true };
    }
    const saved = recordHelpReply(db, target, { recordId, text: replies[action], close: false, at: ctx.now() });
    if (target !== chatId) out.push({ chat_id: target, text: '💬 <b>Ответ организатора:</b>\n' + replies[action] });
    showSupportPanel(out, chatId, panel, '✅ Ответ отправлен.' + (target === chatId ? '\n\n' + replies[action] : ''), ib(helpAfterReply(saved)));
  }

  const HELP_REPLY_BUTTONS = { chatSanta: '💬 Написать отправителю', chatRecipient: '💬 Написать получателю',
    whom: core.BUTTON_KINDS.whom, qr: '📷 Передать QR-код получателю', pickup: '📬 Мой код и QR для получения',
    ...Object.fromEntries(Object.entries(core.BUTTON_KINDS).filter(([kind]) => !['chatSanta', 'chatRecipient', 'whom'].includes(kind))) };

  function helpDraftPanel(out, chatId, draft, picking) {
    const data = (action, kind) => `hd:${draft.token}:${action}${kind ? ':' + kind : ''}`;
    const rows = picking ? Object.entries(HELP_REPLY_BUTTONS).map(([kind, label]) =>
      [[(draft.buttons.includes(kind) ? '✓ ' : '+ ') + label, data('toggle', kind)]]) : [];
    rows.push(picking ? [['Готово', data('preview')]] : [['＋ Добавить кнопки', data('pick')], ['✏️ Изменить текст', data('edit')]]);
    rows.push([['📨 Отправить', data('send')], ['Отмена', data('cancel')]]);
    const labels = draft.buttons.map((kind) => HELP_REPLY_BUTTONS[kind]);
    const selected = labels.length ? '\n\n<b>Кнопки:</b> ' + labels.map(esc).join(', ') : '';
    const previewLimit = draft.panel?.caption ? 900 - labels.join(', ').length : Infinity;
    const draftText = draft.text.length > previewLimit ? draft.text.slice(0, previewLimit - 1) + '…' : draft.text;
    const preview = `<b>Ответ ${esc(draft.targetLabel || 'участнику')}</b>\n\n` + esc(draftText) + selected;
    showSupportPanel(out, chatId, draft.panel, picking ? '<b>Выбери кнопки для ответа</b>' + selected : preview, ib(rows));
  }

  function helpDraftAction(db, ctx, out, chatId, callback, draft) {
    if (!isAdmin(db, chatId)) return;
    const [, token, action, kind] = callback.data.split(':');
    if (draft?.flow !== 'helpreply' || !draft.text || draft.token !== token) {
      out[0].text = 'Этот черновик уже закрыт или изменён.';
      return;
    }
    draft.panel = supportPanelOf(callback.message) || draft.panel;
    if (action === 'cancel') {
      delete db.tgState[chatId];
      showSupportPanel(out, chatId, draft.panel, 'Черновик отменён.', ib([supportInboxRow()]));
      return;
    }
    if (action === 'edit') {
      draft.token = null;
      showSupportPanel(out, chatId, draft.panel, 'Пришли новую версию текста. Выбранные кнопки сохраню.', ib([supportInboxRow()]));
      return;
    }
    if (action === 'send') {
      if (draft.recordId && helpHistory(db).some((item) => item.id === draft.recordId && item.status === 'closed')) {
        delete db.tgState[chatId];
        out[0].text = 'Обращение уже закрыто.';
        return;
      }
      const buttons = draft.buttons.flatMap((id) => {
        const text = HELP_REPLY_BUTTONS[id];
        if (id === 'qr') return [[{ text, callback_data: 'pick:choose' }]];
        if (id === 'pickup') return [[{ text, url: siteUrl + '/cabinet.html#gift' }]];
        return notifButtons([{ kind: id, text }])?.inline_keyboard || [];
      });
      delete db.tgState[chatId];
      const saved = recordHelpReply(db, draft.target, { recordId: draft.recordId, text: draft.text, at: ctx.now() });
      const afterReply = helpAfterReply(saved);
      if (draft.target === chatId) {
        const replyMarkup = { inline_keyboard: [...buttons, ...ib(afterReply).inline_keyboard] };
        navigatePanel(out, chatId, draft.panel, '✅ Ответ отправлен.\n\n' + esc(draft.text), replyMarkup);
        return;
      }
      out.push({ chat_id: draft.target, text: '💬 <b>Ответ организатора:</b>\n' + esc(draft.text),
        ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}) });
      showSupportPanel(out, chatId, draft.panel, '✅ Ответ отправлен.', ib(afterReply));
      return;
    }
    if (action === 'toggle' && Object.hasOwn(HELP_REPLY_BUTTONS, kind)) {
      if (draft.buttons.includes(kind)) draft.buttons = draft.buttons.filter((id) => id !== kind);
      else if (draft.buttons.length < core.BROADCAST_BUTTON_LIMIT) draft.buttons.push(kind);
      else {
        out[0].text = `Можно добавить до ${core.BROADCAST_BUTTON_LIMIT} кнопок.`;
        return;
      }
    }
    helpDraftPanel(out, chatId, draft, action === 'pick' || action === 'toggle');
  }

  // ---------- сценарии ----------
  const FORM_STEPS = {
    fullName: '<b>ФИО получателя</b> — как в паспорте, для выдачи в ПВЗ:',
    address: '<b>Адрес ближайшего пункта выдачи Ozon.</b>\n🔒 Только адрес ПВЗ — не домашний адрес. Например: «ПВЗ Ozon, Москва, Тверская 7»',
    wishes: '<b>Что хочется получить?</b> Зерно, дрипы, свечи, подставки… Или нажмите «Пропустить».',
    prefs: '<b>Тематика подарка:</b>',
    notes: '<b>Особые пометки</b> (например: «аллергия на инфьюзы»). Или «Пропустить».',
    agree: 'Подтверждаете участие и дальнейшую отправку подарка? Ваше имя попадёт в случайное распределение.',
  };
  const FORM_ORDER = ['fullName', 'address', 'wishes', 'prefs', 'notes', 'agree'];

  function askForm(out, chatId, step, db) {
    const st0 = db && db.tgState && db.tgState[chatId];
    if (st0 && st0.waveJoin) return askWaveForm(out, chatId, step, st0);
    const wave2 = step === 'agree' && db && db.drawnAt && !db.participations[(userByChat(db, chatId) || {}).id];
    const ow = wave2 ? core.openWave(db) : null;
    const markup = step === 'prefs' ? PREFS_BTN
      : step === 'agree' ? ib([[[wave2 ? (ow ? `✅ Участвую в ${ow.n}-й волне` : '✅ Участвую в следующей волне') : '✅ Подтверждаю участие', 'agree']]])
      : step === 'wishes' || step === 'notes' ? SKIP_BTN : { remove_keyboard: true };
    const d = ow ? core.datesFor(db, ow.n) : null;
    const text = !wave2 ? FORM_STEPS[step]
      : ow ? `Первая жеребьёвка уже прошла — вы записываетесь в <b>${ow.n}-ю волну</b> 🎄\nОтправка подарков: ${fmtDay(d.start)} — ${fmtDay(d.end)}.\n\nПодтверждаете участие в ${ow.n}-й волне и дальнейшую отправку подарка?`
      : 'Первая жеребьёвка уже прошла — вы попадёте в <b>лист ожидания следующей волны</b> 🎄 Когда организаторы её откроют, я пришлю даты и попрошу подтвердить участие.\n\nПодтверждаете участие и дальнейшую отправку подарка?';
    out.push({ chat_id: chatId, text, reply_markup: markup });
  }

  // Анкета для следующей волны: каждый шаг показывает прошлое значение и кнопку «Оставить как есть»
  function askWaveForm(out, chatId, step, st) {
    const pre = st.prefill || {};
    const KEEP = [['✅ Оставить как есть', 'keep']];
    if (step === 'agree') {
      out.push({
        chat_id: chatId,
        text: (st.waveN ? `Записываю вас в <b>${st.waveN}-ю волну</b> 🌊` : 'Записываю вас в <b>лист ожидания следующей волны</b> 🌊')
          + '\nВы дарите ещё один подарок новому получателю и получаете ещё один.\n\nПодтверждаете участие?',
        reply_markup: ib([[[st.waveN ? `✅ Участвую в ${st.waveN}-й волне` : '✅ Записаться в лист ожидания', 'agree']]]),
      });
      return;
    }
    const cur = step === 'prefs' ? core.PREFS[pre.prefs] : pre[step];
    const markup = step === 'prefs' ? { inline_keyboard: PREFS_BTN.inline_keyboard.concat(pre.prefs ? [KEEP.map(([t, d]) => ({ text: t, callback_data: d }))] : []) }
      : cur ? ib([KEEP].concat(step === 'wishes' || step === 'notes' ? [[['Очистить', 'skip']]] : []))
      : step === 'wishes' || step === 'notes' ? SKIP_BTN : { remove_keyboard: true };
    out.push({ chat_id: chatId, text: FORM_STEPS[step] + (cur ? `\n\nСейчас: «${esc(cur)}»` : ''), reply_markup: markup });
  }

  function startWaveForm(db, out, chatId, nw, edit) {
    db.tgState[chatId] = { flow: 'form', step: edit ? 'fullName' : 'agree', data: Object.assign({}, nw.anketa), prefill: nw.anketa, waveJoin: true, waveN: nw.n || null };
    if (edit) out.push({ chat_id: chatId, text: '✏️ Анкета для новой волны. На каждом шаге можно оставить прошлое значение. /cancel — отменить.' });
    askWaveForm(out, chatId, edit ? 'fullName' : 'agree', db.tgState[chatId]);
  }

  // «💬 Переписка»: анонимно написать своему получателю или своему Санте (по каждой волне)
  function chatButton(side, round) {
    return [`Волна ${round} · ${side === 'r' ? 'Я отправляю посылку' : 'Мне отправляют посылку'}`, `msg:${side}:${round}`];
  }

  function chatMenu(db, ctx, out, chatId, direction) {
    const u = userByChat(db, chatId);
    if (!u) return notLinked(out, chatId);
    delete db.tgState[chatId];
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: u.id });
    const outs = direction === 's' ? [] : me.assignments || [];
    const ins = direction === 'r' ? [] : (me.incomings || []).filter((x) => !x.failed);
    if (!outs.length && !ins.length) {
      out.push({ chat_id: chatId, text: direction === 's' ? '💬 Сейчас нет доступной переписки с вашим Сантой.'
        : direction === 'r' ? '💬 Сейчас нет доступной переписки с вашим получателем.'
          : '💬 Переписка откроется после жеребьёвки: здесь можно анонимно написать получателю или Санте.' });
      return;
    }
    const rows = outs.map((a) => [chatButton('r', a.round)])
      .concat(ins.map((a) => [chatButton('s', a.round)]))
      .sort((a, b) => Number(a[0][1].split(':')[2]) - Number(b[0][1].split(':')[2]));
    out.push({ chat_id: chatId, text: '💬 <b>Анонимная переписка</b>\nВыберите волну и направление посылки.', reply_markup: ib(rows) });
  }

  // «🌊 Следующие волны»: записаться (анкета из прошлой волны), лист ожидания, статус
  function waveMenu(db, ctx, out, chatId) {
    const u = userByChat(db, chatId);
    if (!u) return notLinked(out, chatId);
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: u.id });
    const nw = me.nextWave;
    const w = me.wave2;
    if (!me.participation) {
      out.push({ chat_id: chatId, text: 'Сначала заполните анкету участника 🎁', reply_markup: ib([[['🎁 Заполнить анкету', 'form']]]) });
      return;
    }
    if (!nw) {
      const waves = me.settings.waves || [];
      const w1 = waves[0] || {};
      const final = waves.find((wave) => wave.n === core.FINAL_WAVE);
      out.push({ chat_id: chatId, text: final && final.status !== 'open'
        ? '🌊 Запись в третью, финальную волну закрыта.'
        : w1.status === 'open'
        ? '🌊 Сейчас идёт запись в первую волну — вы уже в ней! Следующие волны откроются после жеребьёвки.'
        : '🌊 Запись в следующие волны сейчас закрыта. Я напишу, когда она откроется.' });
      return;
    }
    const a = nw.anketa || {};
    const summary = `\n\n📋 <b>Анкета</b> (как в прошлый раз):\nФИО: ${esc(a.fullName)}\nПВЗ: ${esc(a.address)}\nПожелания: ${esc(a.wishes) || '—'}\nТематика: ${esc(core.PREFS[a.prefs] || '—')}`;
    if (nw.joined) {
      out.push({
        chat_id: chatId,
        text: (nw.n ? `✅ Вы участвуете в <b>${nw.n}-й волне</b> (отправка ${fmtDay(nw.start)} — ${fmtDay(nw.end)}). Я напишу, когда пройдёт её жеребьёвка.`
          : '✅ Вы в листе ожидания следующей волны. Как только организаторы её откроют, я пришлю даты.') + summary,
        reply_markup: ib([[['✏️ Изменить анкету для волны', 'wj:edit']], [['🙅 Отказаться', 'wj:no']]]),
      });
      return;
    }
    out.push({
      chat_id: chatId,
      text: (nw.n ? `🌊 Открыта запись в <b>${nw.n}-ю волну</b>! Отправка подарков ${fmtDay(nw.start)} — ${fmtDay(nw.end)}.`
        : '🌊 Следующая волна ещё не открыта, но можно записаться в лист ожидания — я напишу, когда она начнётся.')
        + '\nВы дарите ещё один подарок и получаете ещё один (новая жеребьёвка).' + summary,
      reply_markup: ib([[[nw.n ? '✅ Записаться с этими данными' : '✅ В лист ожидания с этими данными', 'wj:yes']], [['✏️ Изменить данные и записаться', 'wj:edit']]]),
    });
  }

  function startForm(db, out, chatId) {
    db.tgState[chatId] = { flow: 'form', step: 'fullName', data: {} };
    out.push({ chat_id: chatId, text: '📝 Заполняем анкету. В любой момент можно написать /cancel.' });
    askForm(out, chatId, 'fullName', db);
  }

  function myForms(db, ctx, out, chatId, user) {
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: user.id });
    const part = me.participation;
    if (!part) {
      out.push({ chat_id: chatId, text: 'Анкета ещё не заполнена.', reply_markup: ib([[['🎁 Заполнить анкету', 'form']]]) });
      return;
    }
    const forms = me.ownAnketas.length ? me.ownAnketas : [{ ...part, round: null }];
    for (const a of forms) {
      const heading = a.round > 0 ? `Ваша анкета · Волна ${a.round}` : 'Ваша основная анкета';
      out.push({
        chat_id: chatId,
        text: `📝 <b>${heading}</b>\n\nФИО: ${esc(a.fullName)}\nТелефон: ${esc(user.phone)}\nПВЗ: ${esc(a.address)}\nТематика: ${esc(core.PREFS[a.prefs])}\nПожелания: ${esc(a.wishes) || '—'}\nПометки: ${esc(a.notes) || '—'}`,
      });
    }
    out.push({ chat_id: chatId, text: statusLine(db, user), reply_markup: ib([
      [['✏️ Изменить основную анкету', 'form']],
      [['➕ Дополнить пожелания во всех волнах', 'addwish']],
    ]) });
  }

  function formInput(db, ctx, out, chatId, st, value) {
    if (st.step === 'address' && Cities && !Cities.hasLocality(value) && !st.addrConfirmed) {
      st.pendingAddress = value;
      out.push({
        chat_id: chatId,
        text: `🏙️ <b>Вы точно указали город?</b>\nНе нашёл название города в адресе: «${esc(value)}».\nБез города Санта не сможет отправить посылку. Например: «ПВЗ Ozon, Казань, ул. Баумана 1».`,
        reply_markup: ib([[['✏️ Добавить город', 'addr_fix'], ['✅ Всё верно', 'addr_ok']]]),
      });
      return;
    }
    st.addrConfirmed = false;
    st.data[st.step] = value;
    const next = FORM_ORDER[FORM_ORDER.indexOf(st.step) + 1];
    if (next) { st.step = next; askForm(out, chatId, next, db); return; }
    const u = userByChat(db, chatId);
    if (st.waveJoin) {
      try {
        call(db, ctx, 'POST', '/api/wave-join', Object.assign({}, st.data, { agree: true }), { userId: u.id });
        delete db.tgState[chatId];
        out.push({ chat_id: chatId, text: st.waveN ? `🌊 Готово! Вы в ${st.waveN}-й волне. Я напишу, когда пройдёт её жеребьёвка.` : '🌊 Готово! Вы в листе ожидания следующей волны — я напишу, когда она откроется.', reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
      } catch (e) {
        if (!(e instanceof core.SantaError)) throw e;
        const back = /ПВЗ|адрес|пункта/i.test(e.message) ? 'address' : /ФИО/i.test(e.message) ? 'fullName' : null;
        out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) });
        if (back) { st.step = back; askWaveForm(out, chatId, back, st); } else delete db.tgState[chatId];
      }
      return;
    }
    try {
      call(db, ctx, 'POST', '/api/participate', Object.assign({ phone: u.phone }, st.data, { agree: true, wave2: !!db.drawnAt }), { userId: u.id });
      delete db.tgState[chatId];
      out.push({ chat_id: chatId, text: '🎉 Анкета сохранена!\n\n' + statusLine(db, u), reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
    } catch (e) {
      if (!(e instanceof core.SantaError)) throw e;
      // вернуться к шагу, где ошибка
      const back = /ПВЗ|адрес|пункта/i.test(e.message) ? 'address' : /ФИО/i.test(e.message) ? 'fullName' : null;
      out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) });
      if (back) { st.step = back; askForm(out, chatId, back, db); } else delete db.tgState[chatId];
    }
  }

  function raffleMessage(db, ctx, out, chatId, user) {
    if (db.raffle?.draw) return raffleResultsMessage(db, out, chatId, user);
    let raffle = call(db, ctx, 'GET', '/api/raffle', null, { userId: user.id });
    if (raffle.canClaim && !user.banned) {
      raffle = call(db, ctx, 'POST', '/api/raffle/join', null, { userId: user.id });
    }
    const tickets = raffle.tickets.map((t) => `Волна ${t.round} — №${t.number}`);
    const status = tickets.length ? 'Ваши номерки:\n' + tickets.join('\n') : 'У вас пока нет номерков.';
    const explanation = tickets.length ? '' : '\nДля участия отметьте отправку до розыгрыша.';
    out.push({ chat_id: chatId, text: '🎁 <b>Розыгрыш Тайного Санты Кофеманьяков</b>\nОдин номерок за каждую волну с отмеченной отправкой. Розыгрыш — 10 декабря в 23:59 по Москве.\n\n'
      + status + explanation });
  }

  function telegramHandle(account) {
    const handle = String(account?.tg || '').trim().replace(/^@/, '');
    return /^[a-z0-9_]{4,32}$/i.test(handle) && !/^tg\d+$/i.test(handle) ? handle : null;
  }

  function raffleContactButton(db, winner, admin) {
    const account = db.users.find((u) => u.id === winner.uid);
    if (!account) return null;
    const handle = telegramHandle(account);
    if (handle) {
      return [`Написать @${handle} · №${winner.number}`, `https://t.me/${handle}`];
    }
    return admin ? [`Написать победителю №${winner.number}`, `adm:usermsg:${winner.uid}`] : null;
  }

  function raffleResultsMessage(db, out, chatId, user) {
    const results = core.rafflePublicResults(db, user?.id);
    if (!results) {
      out.push({ chat_id: chatId, text: 'Итоги розыгрыша ещё не готовы. Загляни сюда после розыгрыша.' });
      return;
    }
    const title = '🏆 <b>Розыгрыш уже проведён</b>';
    let text = title;
    let rows = [];
    for (const [i, { number, name }] of results.winners.entries()) {
      const line = `\n№${number} — ${esc(name)}`;
      if (text.length + line.length > 3900 || rows.length === 20) {
        out.push({ chat_id: chatId, text, ...(rows.length ? { reply_markup: ib(rows) } : {}) });
        text = title;
        rows = [];
      }
      text += line;
      const contact = raffleContactButton(db, db.raffle.draw.winners[i], isAdmin(db, chatId));
      if (contact) rows.push([contact]);
    }
    rows.push([['Связаться с организаторами', 'support:more']]);
    out.push({ chat_id: chatId, text, reply_markup: ib(rows) });
    if (results.own) {
      const requested = results.own.prizeRequestedAt != null;
      out.push({ chat_id: chatId,
        text: `🎉 Поздравляю! Твой номерок №${results.own.number} выиграл. ${requested ? 'Заявка уже у организаторов. Они свяжутся с тобой.' : 'Нажми «Получить приз», и организаторы свяжутся с тобой.'}`,
        ...(requested ? {} : { reply_markup: ib([[['Получить приз', 'raffle:prize']]]) }),
      });
    }
  }

  function raffleIntro(out, chatId) {
    out.push({ chat_id: chatId, text: '🎁 Розыгрыш Тайного Санты Кофеманьяков. За каждую волну с отмеченной отправкой начисляется номерок.',
      reply_markup: ib([[['Зарегистрироваться', 'raffle:reg']], [['Войти на сайте', siteUrl + '/cabinet.html']]]) });
  }

  function regInput(db, ctx, out, chatId, st, value, from) {
    if (st.step === 'name') {
      st.data.name = value;
      st.step = 'phone';
      out.push({ chat_id: chatId, text: 'Ваш номер телефона? Нажмите кнопку ниже или напишите номер.', reply_markup: { keyboard: [[{ text: '📱 Отправить мой номер', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
      return;
    }
    if (st.step === 'phone') {
      st.data.phone = value;
      st.step = 'consent';
      out.push({
        chat_id: chatId,
        text: `Последний шаг: согласие на обработку персональных данных (имя, телефон, Telegram, ФИО и адрес ПВЗ) для участия в Тайном Санте.\n<a href="${siteUrl}/privacy.html">Политика обработки данных</a>`,
        reply_markup: ib([[['✅ Даю согласие', 'consent']]]),
      });
      return;
    }
    if (st.step === 'consent') {
      const password = crypto.randomBytes(6).toString('base64url');
      try {
        const r = call(db, ctx, 'POST', '/api/register', {
          name: st.data.name, phone: st.data.phone, tg: from.username || 'tg' + from.id, password, pdConsent: true,
        });
        const u = db.users.find((x) => x.id === r.user.id);
        u.tgChatId = chatId;
        delete db.tgState[chatId];
        out.push({ chat_id: chatId, ...(st.raffle ? { pin: true } : {}), text: `✅ Готово, ${esc(u.name)}! Аккаунт создан.\nДля входа на сайт (${siteUrl}/cabinet.html): логин <code>@${esc(u.tg)}</code>, пароль <code>${esc(password)}</code>`, reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
        if (st.raffle) raffleMessage(db, ctx, out, chatId, u);
        startForm(db, out, chatId);
      } catch (e) {
        if (!(e instanceof core.SantaError)) throw e;
        out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) + (/телефон/i.test(e.message) ? '\nНапишите другой номер:' : '') });
        if (/телефон/i.test(e.message)) st.step = 'phone';
        else if (/Как вас зовут/i.test(e.message)) { st.step = 'name'; out.push({ chat_id: chatId, text: 'Как вас зовут?' }); } else delete db.tgState[chatId];
      }
    }
  }

  function whom(db, ctx, out, chatId) {
    const u = userByChat(db, chatId);
    if (!u) return notLinked(out, chatId);
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: u.id });
    const list = me.assignments && me.assignments.length ? me.assignments : me.assignment ? [me.assignment] : [];
    if (!list.length) {
      out.push({ chat_id: chatId, text: me.drawing ? '🎲 Идёт жеребьёвка — организаторы проверяют пары. Я напишу, как только всё будет готово!'
        : me.drawn ? 'Вас нет в жеребьёвке этого года.' : '🔒 Жеребьёвки ещё не было. Я напишу, как только организаторы раскидают участников!\n\n' + statusLine(db, u) });
      return;
    }
    for (const a of list) {
    const r = a.recipient;
    const st = { assigned: '⏳ ждёт отправки', sent: '🚚 отправлено', received: '✅ получено' }[a.status];
    out.push({
      chat_id: chatId,
      // сначала пожелания, данные для отправки — под спойлером (нажать, чтобы показать)
      text: `🌊 <b>${a.round}-я волна</b>\n🎅 <b>Вы — Тайный Санта</b> (${st})\n\n` +
        `🎁 <b>Что хочет получить:</b>\n${esc(r.wishes) || 'не написал(а) — сюрприз на ваш вкус!'}\n🎯 Тематика: ${esc(core.PREFS[r.prefs] || '—')}` +
        (r.notes ? `\n⚠️ <b>Важно: ${esc(r.notes)}</b>` : '') +
        `\n\n📦 <b>Данные для отправки</b> (нажмите, чтобы показать):\n` +
        `📍 ПВЗ Ozon: <tg-spoiler>${esc(r.address)}</tg-spoiler>\n📱 Телефон: <tg-spoiler>${esc(r.phone)}</tg-spoiler>` +
        (a.priority ? '\n\n⭐ <b>Получатель в приоритете:</b> в прошлой волне он остался без подарка. Пожалуйста, отправьте посылку в первую очередь!' : '') +
        (a.pickupCode ? `\n\n📬 Код получения передан: <code>${esc(a.pickupCode)}</code>` : '') +
        `\n\n📅 Отправка: до ${fmtDay((a.dates && a.dates.end) || (me.dates && me.dates.end) || me.settings.sendEnd)}`,
      reply_markup: a.status === 'assigned' ? ib((a.ackAt ? [] : [[['✅ Участвую, собираю посылку', 'ack:' + a.round]]]).concat([[['📦 Я отправил подарок', 'sentw:' + a.round]], [['💬 Написать получателю', 'msg:r:' + a.round]], [['❓ Уточнить данные у организатора', 'ask:' + a.round]]]))
        : ib([[giftStatusButton('s', a)], ...(a.status === 'sent' ? [[[a.pickupCode ? '📬 Изменить код получения' : '📬 Заказ приехал — передать код', 'pick:' + a.round]]] : []), [['💬 Написать получателю', 'msg:r:' + a.round]]]),
    });
    }
    if (me.nextWave && !me.nextWave.joined) out.push({ chat_id: chatId, text: me.nextWave.n ? `🌊 Кстати, открыта запись в ${me.nextWave.n}-ю волну — можно подарить ещё один подарок.` : '🌊 Хотите участвовать и в следующей волне? Можно записаться в лист ожидания.', reply_markup: WAVEJOIN_BTN });
  }

  // «Я отправил»: если ждут отправки подарки из нескольких волн — спросить, какой
  const giftStatusButton = (side, gift) =>
    [side === 's' ? '✅ Отправлено' : '✅ Получено', `giftstatus:${side}:${gift.round}`];
  const isCompleteGift = (side, gift) => side === 's' ? ['sent', 'received'].includes(gift?.status) : gift?.status === 'received';
  const giftStatusText = (side) => side === 's' ? 'Твой подарок уже отправлен.' : 'Подарок уже получен.';

  function updateGiftButton(out, chatId, source, side, gift, old) {
    if (!source?.message_id || !source.reply_markup?.inline_keyboard) return;
    const [text, callback_data] = giftStatusButton(side, gift);
    if (!source.reply_markup.inline_keyboard.flat().some((button) => button.callback_data === old)) return;
    const inline_keyboard = source.reply_markup.inline_keyboard.map((row) =>
      row.map((button) => button.callback_data === old ? { text, callback_data } : button));
    out.push({ method: 'editMessageReplyMarkup', chat_id: chatId, message_id: source.message_id, reply_markup: { inline_keyboard } });
  }

  function shortGiftStatus(out, chatId, side) {
    const text = giftStatusText(side);
    if (out[0]?.method === 'answerCallbackQuery') out[0].text = text;
    else out.push({ chat_id: chatId, text });
  }

  function askSent(db, ctx, out, chatId, u, round, source, old) {
    if (!u || u.banned) return notLinked(out, chatId);
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: u.id });
    const gifts = me.assignments.filter((a) => (!round || a.round === round) && supportPair(db, u, a.round));
    if (gifts.length > 1) {
      out.push({ chat_id: chatId, text: 'Выбери волну подарка.', reply_markup: ib(gifts.map((a) => [
        isCompleteGift('s', a) ? [`✅ Отправлено · Волна ${a.round}`, giftStatusButton('s', a)[1]]
          : [`📦 Отправить · Волна ${a.round}`, 'sentw:' + a.round]])) });
      return;
    }
    const gift = gifts[0];
    if (!gift) { out.push({ chat_id: chatId, text: 'В этой волне нет подарка для отправки.' }); return; }
    if (isCompleteGift('s', gift)) { shortGiftStatus(out, chatId, 's'); return; }
    db.tgState[chatId] = { flow: 'sent', round: gift.round, source, old, recipientId: supportPair(db, u, gift.round).recipientId };
    out.push({ chat_id: chatId, text: 'Пришлите трек-номер посылки или фото (например, QR-код) — или нажмите «Пропустить»:',
      reply_markup: ib([[['Пропустить →', 'sentconfirm:' + gift.round]]]) });
  }

  function notLinked(out, chatId) {
    out.push({
      chat_id: chatId,
      text: 'Я пока не знаю, кто вы 🙂 Зарегистрируйтесь здесь или привяжите аккаунт сайта (кнопка «Подписаться на уведомления» в личном кабинете).',
      reply_markup: ib([[['📝 Зарегистрироваться', 'reg']], [['🌐 Открыть сайт', siteUrl + '/cabinet.html']]]),
    });
  }

  const receiptWaveName = (round) => ({ 1: 'Первая волна', 2: 'Вторая волна', 3: 'Третья волна' })[round] || `Волна ${round}`;
  const receiptStatus = (gift) => !gift ? 'пара ещё не назначена'
    : gift.failed ? 'нужна помощь организатора'
    : gift.status === 'received' ? 'получено'
    : gift.status === 'sent' ? (gift.arrivedAt ? 'в пункте выдачи' : 'отправлено') : 'Санта собирает подарок';
  const receiptBack = (target) => [['← Назад', 'giftreceipt:' + target]];

  function askReceived(db, ctx, out, chatId, user, panel) {
    if (!user || user.banned) {
      showSupportPanel(out, chatId, panel, 'Чтобы посмотреть подарки, привяжи Telegram в личном кабинете.',
        ib([[['Личный кабинет', siteUrl + '/cabinet.html']], receiptBack('close')]));
      return;
    }
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: user.id });
    const gifts = new Map(me.incomings.map((gift) => [gift.round, gift]));
    const rounds = [...new Set([...me.ownAnketas.map((form) => form.round), ...gifts.keys()])].sort((a, b) => a - b);
    const rows = rounds.map((round) => [[`${receiptWaveName(round)} — ${receiptStatus(gifts.get(round))}`, 'giftreceipt:view:' + round]]);
    rows.push(receiptBack('close'));
    showSupportPanel(out, chatId, panel, rounds.length ? 'Какой подарок ты получил? Выбери волну.'
      : 'Пока у тебя нет волн с подарками.', ib(rows));
  }

  function viewReceiptWave(db, ctx, out, chatId, user, round, panel) {
    if (!user || user.banned) return askReceived(db, ctx, out, chatId, user, panel);
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: user.id });
    const gift = me.incomings.find((item) => item.round === round);
    if (!gift && !me.ownAnketas.some((form) => form.round === round)) return askReceived(db, ctx, out, chatId, user, panel);
    const rows = [];
    if (gift?.status === 'sent' && !gift.failed) rows.push([['Подтвердить получение', 'giftreceipt:confirm:' + round]]);
    if (isCompleteGift('r', gift)) rows.push([giftStatusButton('r', gift)]);
    rows.push(receiptBack('list'));
    showSupportPanel(out, chatId, panel, `<b>${receiptWaveName(round)}</b> · ${receiptStatus(gift)}`
      + (gift?.status === 'sent' && !gift.failed ? '\n\nПодтверди, если подарок уже у тебя.' : ''), ib(rows));
  }

  function confirmGiftReceipt(db, ctx, out, chatId, user, round, source, old) {
    if (!user || user.banned) return notLinked(out, chatId);
    const me = call(db, ctx, 'GET', '/api/me', null, { userId: user.id });
    const gifts = me.incomings.filter((gift) => !gift.failed);
    if (!round && gifts.length > 1) { askReceived(db, ctx, out, chatId, user); return; }
    const gift = gifts.find((item) => !round || item.round === round);
    if (isCompleteGift('r', gift)) { shortGiftStatus(out, chatId, 'r'); return; }
    if (gift?.status !== 'sent') { out[0].text = 'Получение пока нельзя подтвердить.'; return; }
    call(db, ctx, 'POST', '/api/received', { round: gift.round }, { userId: user.id });
    if (old.startsWith('giftreceipt:confirm:')) {
      showSupportPanel(out, chatId, supportPanelOf(source), `Готово! ${receiptWaveName(gift.round)} — подарок получен.`,
        ib([[giftStatusButton('r', gift)], receiptBack('list')]));
      return;
    }
    updateGiftButton(out, chatId, source, 'r', gift, old);
    out.push({ chat_id: chatId, text: 'Готово, подарок отмечен как полученный.', reply_markup: ib([[giftStatusButton('r', gift)], receiptBack('list')]) });
  }

  function markSent(db, ctx, out, chatId, track, round, tgPhoto, source, old, expectedRecipient) {
    const u = userByChat(db, chatId);
    try {
      if (!u || u.banned) return notLinked(out, chatId);
      const current = supportPair(db, u, round);
      if (current && isCompleteGift('s', current)) { shortGiftStatus(out, chatId, 's'); return; }
      if (!current || (expectedRecipient && expectedRecipient !== current.recipientId)) {
        out.push({ chat_id: chatId, text: 'Эта отправка больше недоступна. Открой «Кому я дарю» заново.' });
        return;
      }
      const p = call(db, ctx, 'POST', '/api/sent', { track: track || '', round: round || undefined, tgPhoto: tgPhoto || undefined }, { userId: u.id });
      const a = (p.assignments || []).filter((x) => x.status === 'sent' && (!round || x.round === round)).pop();
      updateGiftButton(out, chatId, source, 's', a, old);
      out.push({ chat_id: chatId, text: '🎉 Подарок отправлен. Получатель увидит, что посылка в пути.', reply_markup: ib([[giftStatusButton('s', a)]]) });
      out.push({ chat_id: chatId, text: '📬 Когда заказ приедет в пункт выдачи — нажмите кнопку ниже и пришлите код получения (или фото QR-кода). Получатель сразу узнает, что можно забирать.',
        reply_markup: ib([[['📬 Заказ приехал — передать код', 'pick:' + ((a && a.round) || round || 1)]]]) });
      return true;
    } catch (e) {
      if (!(e instanceof core.SantaError)) throw e;
      out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message), reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
    }
  }

  // ---------- обработка обновления ----------
  function handleUpdate(db, ctx, update) {
    const out = [];
    db.tgState = db.tgState || {};
    if (!db.tgHelpHistory && (db.tgHelpRecent?.length || db.tgHelpReportPages?.length)) helpHistory(db);
    db.tgAdmins = db.tgAdmins || [];
    const cb = update.callback_query;
    const msg = update.message || (cb && cb.message);
    if (!msg || !msg.chat || msg.chat.type !== 'private') return { out, actingUid: null };
    const chatId = msg.chat.id;
    const from = (cb ? cb.from : update.message.from) || {};
    if (cb) out.push({ method: 'answerCallbackQuery', callback_query_id: cb.id });
    const u0 = userByChat(db, chatId);
    const actingUid = u0 ? u0.id : null;
    const st = db.tgState[chatId];
    const text = update.message && typeof update.message.text === 'string' ? update.message.text.trim() : '';

    if (text === BTN.raffle && db.raffle?.draw) {
      raffleResultsMessage(db, out, chatId, u0);
      return { out, actingUid };
    }

    // ----- кнопки под сообщениями -----
    if (cb) {
      const d = cb.data || '';
      if (d === 'codex:open' || d === 'codex:enable') {
        if (from.id !== chatId || codexRequests.owner(db) !== chatId) {
          out[0].text = 'Доступно владельцу бота.';
          return { out, actingUid };
        }
        if (d === 'codex:enable') codexRequests.toggle(db, chatId, true);
        db.tgState[chatId] = { flow: 'codex-request' };
        const active = codexRequests.view(db).enabled;
        showSupportPanel(out, chatId, supportPanelOf(msg),
          '💬 <b>ChatGPT</b>\nНапишите, что нужно поменять в боте или на сайте. Можно отправить несколько запросов подряд.\n\n'
          + (active ? 'Проверка каждые два часа. Пауза с 02:00 до 10:00 по Москве.' : 'Проверка выключена. Запросы сохранятся в очереди.'),
          ib([...(active ? [] : [[['Включить проверку', 'codex:enable']]]), [['← Админка', 'adm:home']]]));
      } else if (d.startsWith('fu-reply:')) {
        const [, wave, recipientId] = d.split(':');
        const row = from.id === chatId && u0 && core.shipmentFollowupRows(db)
          .find((r) => r.santaId === u0.id && r.round === Number(wave)
            && r.recipientId === recipientId && r.status && core.activeShipmentFollowup(r));
        if (!row) out[0].text = 'Ответ уже передан или эта задержка закрыта.';
        else {
          db.tgState[chatId] = { flow: 'shipment-reply', round: row.round, recipientId };
          out.push({ chat_id: chatId, text: `Напишите организатору, что с подарком в волне ${row.round}. Можно приложить фото. /cancel — отмена.` });
        }
      } else if (d.startsWith('fu:')) {
        if (from.id === chatId && isAdmin(db, chatId)) followupAction(db, ctx, out, chatId, cb);
        else out[0].text = 'Раздел доступен только организаторам.';
      } else if (d === 'raffle:prize') {
        const status = from.id === chatId ? core.requestRafflePrize(db, ctx, u0?.id) : 'unavailable';
        out[0].text = status === 'sent' ? 'Заявка отправлена. Организаторы свяжутся с тобой.'
          : status === 'already' ? 'Организаторы уже получили твою заявку.' : 'Эта кнопка доступна победителям.';
        if (status !== 'unavailable' && Number.isSafeInteger(msg.message_id)) {
          out.push({ method: 'editMessageReplyMarkup', chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } });
        }
      } else if (['raffle:start', 'raffle:continue', 'raffle:check', 'raffle:claim'].includes(d)) {
        if (msg.message_id && ['raffle:check', 'raffle:claim'].includes(d)) {
          out.push({ method: 'editMessageReplyMarkup', chat_id: chatId, message_id: msg.message_id, reply_markup: ib([]) });
        }
        if (db.raffle?.draw || (u0 && !u0.banned)) {
          raffleMessage(db, ctx, out, chatId, u0);
        } else if (u0) {
          out.push({ chat_id: chatId, text: 'Для участия обратитесь к организаторам.' });
        } else {
          out.push({ chat_id: chatId, text: 'Зарегистрируйтесь в боте или войдите на сайте и привяжите Telegram в личном кабинете. Затем снова откройте розыгрыш.',
            reply_markup: ib([[['Зарегистрироваться', 'raffle:reg']], [['Войти на сайте', siteUrl + '/cabinet.html']]]) });
        }
      } else if (d === 'reg' || d === 'raffle:reg') {
        if (u0) { greet(out, db, chatId, u0); return { out, actingUid }; }
        db.tgState[chatId] = { flow: 'reg', step: 'name', data: {}, raffle: d === 'raffle:reg' };
        out.push({ chat_id: chatId, text: 'Отлично! Как вас зовут? (Только имя, например «Сергей»)', reply_markup: { remove_keyboard: true } });
      } else if (d === 'support') {
        helpState(db, chatId, helpKey(u0, from));
      } else if (d === 'support:more') {
        const state = st?.flow === 'help' ? st : helpState(db, chatId, helpKey(u0, from));
        state.awaitingOrganizer = true;
        out[0].text = 'Напиши, что ещё нужно уточнить.';
      } else if (d.startsWith('help:')) {
        const request = st?.request;
        const forwarded = helpParticipantAction(db, ctx, out, chatId, u0, st, d, msg);
        if (forwarded) mirrorHelp(db, out, chatId, u0, helpKey(u0, from), out, { request, forwarded, at: ctx.now() });
      } else if (d.startsWith('ha:')) {
        helpOrganizerAction(db, ctx, out, chatId, cb);
      } else if (d.startsWith('hr:') && isAdmin(db, chatId)) {
        const [, id, page] = d.split(':');
        const report = (db.tgHelpReportPages || []).find((item) => item.id === id);
        if (report?.pages[Number(page)] && msg.message_id) helpReportPage(out, chatId, report, Number(page), msg.message_id);
      } else if (d.startsWith('hd:')) {
        helpDraftAction(db, ctx, out, chatId, cb, st);
      } else if (d.startsWith('hh:') && isAdmin(db, chatId)) {
        const [, action, id, index] = d.split(':');
        const panel = supportPanelOf(msg);
        const page = Number(index) || 0;
        if (action === 'list' || action === 'archive') helpInbox(db, out, chatId, panel, Number(id) || 0, action === 'archive');
        else {
          const record = helpHistory(db).find((item) => item.id === id);
          if (!record) out[0].text = 'Обращение не найдено.';
          else if (action === 'view') viewHelpRecord(out, chatId, panel, record, page);
          else if (record.status === 'closed') out[0].text = 'Обращение уже закрыто.';
          else if (action === 'close') {
            record.status = 'closed';
            if (st?.flow === 'helpreply' && st.recordId === record.id) discardHelpDraft(db, out, chatId, panel);
            const state = db.tgState[record.chatId];
            if (state?.request?.historyId === record.id) delete state.request;
            syncHelpWaiting(db, record.chatId);
            showSupportPanel(out, chatId, panel, '✅ Обращение закрыто.',
              ib([[['Исходное обращение', 'hh:view:' + record.id + ':0']], supportInboxRow(), supportArchiveRow()]));
          } else if (action === 'quick') {
            const rows = Object.entries(HELP_QUICK_REPLIES).map(([key, [title]]) => [[title, 'hh:phrase:' + id + ':' + key]]);
            rows.push([['← К обращению', 'hh:view:' + id + ':0']]);
            showSupportPanel(out, chatId, panel, 'Выбери готовую фразу. Перед отправкой можно её изменить.', ib(rows));
          } else if (action === 'phrase' && Object.hasOwn(HELP_QUICK_REPLIES, index)) {
            beginHelpReply(db, out, chatId, panel, record.chatId, record, HELP_QUICK_REPLIES[index][1]);
          } else if (action === 'reply') beginHelpReply(db, out, chatId, panel, record.chatId, record);
        }
      } else if (d === 'adm:inbox' && isAdmin(db, chatId)) {
        helpInbox(db, out, chatId, supportPanelOf(msg));
      } else if (d === 'adm:inboxclose' && isAdmin(db, chatId)) {
        if (st?.flow === 'helpreply' && st.panel?.id === msg.message_id) delete db.tgState[chatId];
        removeSupportPanel(out, chatId, supportPanelOf(msg));
      } else if (d === 'adm:home' && isAdmin(db, chatId)) {
        const panel = supportPanelOf(msg);
        discardHelpDraft(db, out, chatId, panel);
        delete db.tgState[chatId];
        admMenu(db, out, chatId, panel);
      } else if (['chat', 'chat:s', 'chat:r'].includes(d)) {
        chatMenu(db, ctx, out, chatId, d.split(':')[1]);
      } else if (d === 'raffle:results') {
        raffleResultsMessage(db, out, chatId, u0);
      } else if (d === 'raffle:menu') {
        if (u0 || db.raffle?.draw) raffleMessage(db, ctx, out, chatId, u0);
        else notLinked(out, chatId);
      } else if (d === 'form:show') {
        if (!u0) notLinked(out, chatId); else myForms(db, ctx, out, chatId, u0);
      } else if (d === 'form') {
        if (!u0) notLinked(out, chatId); else startForm(db, out, chatId);
      } else if (d === 'whom') {
        whom(db, ctx, out, chatId);
      } else if (d === 'wave') {
        waveMenu(db, ctx, out, chatId);
      } else if (d === 'wj:yes' || d === 'wj:edit') {
        if (!u0) notLinked(out, chatId);
        else {
          const me = call(db, ctx, 'GET', '/api/me', null, { userId: u0.id });
          if (!me.nextWave) out.push({ chat_id: chatId, text: 'Запись в следующие волны сейчас закрыта.' });
          else startWaveForm(db, out, chatId, me.nextWave, d === 'wj:edit');
        }
      } else if (d === 'wj:no') {
        if (!u0) notLinked(out, chatId);
        else {
          try { call(db, ctx, 'POST', '/api/wave2', { join: false }, { userId: u0.id }); out.push({ chat_id: chatId, text: 'Понял, в этой волне вас не будет. Если передумаете — «🌊 Следующие волны».' }); }
          catch (e) {
            if (!(e instanceof core.SantaError)) throw e;
            // лист ожидания: просто убираем запись
            const w = (db.wave2 || {})[u0.id];
            if (w && w.status === 'waiting') { w.status = 'declined'; out.push({ chat_id: chatId, text: 'Убрал вас из листа ожидания.' }); }
            else out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) });
          }
        }
      } else if (d === 'keep' && st && st.flow === 'form' && st.waveJoin) {
        if (st.step === 'address') st.addrConfirmed = true;
        formInput(db, ctx, out, chatId, st, (st.prefill || {})[st.step] || '');
      } else if (d.startsWith('msg:')) {
        // написать получателю (r) или своему Санте (s) — следующее сообщение уйдёт анонимно
        if (!u0) notLinked(out, chatId);
        else {
          const [, who, n] = d.split(':');
          const round = Number(n);
          const me = call(db, ctx, 'GET', '/api/me', null, { userId: u0.id });
          const pair = (who === 's' ? me.incomings : me.assignments).find((p) => p.round === round && !p.failed);
          if (!pair || !['s', 'r'].includes(who)) {
            out.push({ chat_id: chatId, text: 'Этот диалог больше недоступен. Откройте «Переписку», чтобы выбрать другой.' });
          } else {
            const active = db.pairs.find((p) => core.pairRound(p) === round && (who === 's' ? p.recipientId : p.santaId) === u0.id && !p.failed);
            const expectedPeer = who === 's' ? active.santaId : active.recipientId;
            db.tgState[chatId] = { flow: 'msg', to: who === 's' ? 'santa' : 'recipient', round, expectedPeer };
            const history = (pair.messages || []).slice(-3).map((m) => {
              const mine = m.from === (who === 's' ? 'recipient' : 'santa');
              return `${mine ? 'Вы' : 'Собеседник'}: ${m.hasPhoto ? '📷 ' : ''}${esc(m.text)}`;
            });
            out.push({ chat_id: chatId, text: `💬 <b>${chatButton(who, round)[0]}</b>\n`
              + (history.length ? history.join('\n') + '\n\n' : '')
              + 'Следующее сообщение отправится анонимно. Можно прислать текст или фото с подписью. /cancel — отмена.' });
          }
        }
      } else if (d === 'pickdone') {
        const s0 = db.tgState[chatId];
        if (!u0 || !s0 || s0.flow !== 'pick' || !(s0.tgPhotos || []).length) out.push({ chat_id: chatId, text: 'Сначала пришлите фото штрихкода / QR или код получения.' });
        else {
          delete db.tgState[chatId];
          try {
            call(db, ctx, 'POST', '/api/pickup', { round: s0.round || undefined, code: s0.code || '', tgPhotos: s0.tgPhotos }, { userId: u0.id });
            out.push({ chat_id: chatId, text: '✅ Передал получателю: «заказ приехал, забирайте» 📬 Спасибо, Санта!', reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
          } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message), reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB }); }
        }
      } else if (d === 'pick:choose') {
        if (!u0 || u0.banned) notLinked(out, chatId);
        else {
          const eligible = call(db, ctx, 'GET', '/api/me', null, { userId: u0.id }).assignments
            .filter((gift) => gift.status !== 'received' && supportPair(db, u0, gift.round));
          if (eligible.length) out.push({ chat_id: chatId, text: 'Выбери посылку, для которой хочешь передать код или QR получателю.',
            reply_markup: ib(eligible.map((gift) => [[`📬 Посылка · Волна ${gift.round}`, 'pick:' + gift.round]])) });
          else out.push({ chat_id: chatId, text: 'Сейчас нет посылок, для которых можно передать код или QR.',
            reply_markup: ib([[['🎁 Кому я дарю', 'whom']], [['🆘 Нужна помощь', 'support']]]) });
        }
      } else if (d.startsWith('pick:')) {
        if (!u0) notLinked(out, chatId);
        else {
          db.tgState[chatId] = { flow: 'pick', round: Number(d.slice(5)) || null };
          out.push({ chat_id: chatId, text: '📬 Пришлите код получения из Ozon и/или фото (скриншот) штрихкода или QR-кода — можно несколько. Получатель сразу получит уведомление «заказ приехал, забирайте». /cancel — отмена.' });
        }
      } else if (d === 'addwish') {
        if (!u0) notLinked(out, chatId);
        else {
          db.tgState[chatId] = { flow: 'addwish' };
          out.push({ chat_id: chatId, text: '➕ Что добавить к пожеланиям? Напишите одним сообщением — ваш Санта сразу увидит. /cancel — отмена.' });
        }
      } else if (d.startsWith('ask:')) {
        if (!u0) notLinked(out, chatId);
        else helpState(db, chatId, helpKey(u0, from), Number(d.slice(4)) || undefined);
      } else if (d.startsWith('sentw:')) {
        if (Number(d.slice(6)) > 0) askSent(db, ctx, out, chatId, u0, Number(d.slice(6)), msg, d);
      } else if (d.startsWith('giftstatus:')) {
        const [, side, wave] = d.split(':');
        const me = u0 && !u0.banned ? call(db, ctx, 'GET', '/api/me', null, { userId: u0.id }) : null;
        const gift = (side === 's' ? me?.assignments : side === 'r' ? me?.incomings : null)?.find((item) => item.round === Number(wave) && !item.failed);
        if (isCompleteGift(side, gift)) shortGiftStatus(out, chatId, side);
        else out[0].text = 'Статус изменился. Открой список подарков заново.';
      } else if (d.startsWith('received:')) {
        if (Number(d.slice(9)) > 0) confirmGiftReceipt(db, ctx, out, chatId, u0, Number(d.slice(9)), msg, d);
      } else if (d.startsWith('ack:')) {
        if (!u0) notLinked(out, chatId);
        else {
          const [kind, n] = d.split(':');
          try {
            call(db, ctx, 'POST', kind === 'ack' ? '/api/ack' : '/api/received', { round: Number(n) || undefined }, { userId: u0.id });
            out.push({ chat_id: chatId, text: kind === 'ack' ? '👍 Отлично! Отметил, что вы собираете посылку. Когда отправите — нажмите «📦 Я отправил подарок».' : '🥳 Ура! Отметил, что подарок получен. С наступающим!' });
          } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) }); }
        }
      } else if (d === 'consent' && st && st.flow === 'reg') {
        regInput(db, ctx, out, chatId, st, true, from);
      } else if (d === 'addr_ok' && st && st.flow === 'form' && st.step === 'address' && st.pendingAddress) {
        st.addrConfirmed = true;
        formInput(db, ctx, out, chatId, st, st.pendingAddress);
      } else if (d === 'addr_fix' && st && st.flow === 'form' && st.step === 'address') {
        out.push({ chat_id: chatId, text: 'Пришлите адрес ПВЗ ещё раз — вместе с городом:' });
      } else if (d === 'skip' && st && st.flow === 'form' && !/пришлите трек-номер посылки/i.test(msg.text || '')) {
        formInput(db, ctx, out, chatId, st, '');
      } else if (d.startsWith('prefs:') && st && st.flow === 'form' && st.step === 'prefs') {
        formInput(db, ctx, out, chatId, st, d.slice(6));
      } else if (d === 'agree' && st && st.flow === 'form' && st.step === 'agree') {
        formInput(db, ctx, out, chatId, st, true);
      } else if (d === 'sent') {
        askSent(db, ctx, out, chatId, u0, undefined, msg, d);
      } else if (d.startsWith('sentconfirm:') || (d === 'skip' && st?.flow === 'sent')) {
        const round = d === 'skip' ? st.round : Number(d.slice(12));
        if (isCompleteGift('s', supportPair(db, u0, round))) shortGiftStatus(out, chatId, 's');
        else if (st?.flow === 'sent' && st.round === round) {
          delete db.tgState[chatId];
          const sent = markSent(db, ctx, out, chatId, '', round, undefined, st.source || msg, st.old || d, st.recipientId);
          if (sent && st.source?.message_id && st.source.message_id !== msg.message_id) updateGiftButton(out, chatId, msg, 's', { round }, d);
        } else out[0].text = 'Кнопка устарела. Открой «Кому я дарю» заново.';
      } else if (d === 'skip' && /пришлите трек-номер посылки/i.test(msg.text || '')) {
        const gifts = u0 ? call(db, ctx, 'GET', '/api/me', null, { userId: u0.id }).assignments : [];
        if (gifts.length && gifts.every((gift) => isCompleteGift('s', gift))) shortGiftStatus(out, chatId, 's');
        else out[0].text = 'Кнопка устарела. Открой «Кому я дарю» заново.';
      } else if (d === 'ack') {
        if (!u0) notLinked(out, chatId);
        else {
          try { call(db, ctx, 'POST', '/api/ack', {}, { userId: u0.id }); out.push({ chat_id: chatId, text: '👍 Отлично! Отметил, что вы собираете посылку. Когда отправите — нажмите «📦 Я отправил подарок».' }); }
          catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) }); }
        }
      } else if (d === 'w2:yes' || d === 'w2:no') {
        if (!u0) notLinked(out, chatId);
        else {
          try {
            call(db, ctx, 'POST', '/api/wave2', { join: d === 'w2:yes' }, { userId: u0.id });
            out.push({ chat_id: chatId, text: d === 'w2:yes'
              ? `🎄 Отлично, вы в ${((db.wave2 || {})[u0.id] || {}).round || 'новой'}-й волне! Я напишу, когда пройдёт её жеребьёвка.`.replace('новой-й', 'новой')
              : 'Понял, в этой волне вас не будет. Спасибо, что были с нами ☕' });
          } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) }); }
        }
      } else if (d === 'noform_del') {
        if (!u0) notLinked(out, chatId);
        else if (db.participations[u0.id]) out.push({ chat_id: chatId, text: 'У вас уже есть анкета — вы в игре 🎅 Удалить аккаунт можно в личном кабинете на сайте.' });
        else out.push({
          chat_id: chatId,
          text: '⚠️ <b>Точно удалить аккаунт?</b>\nИмя, телефон и ник будут стёрты навсегда. Вернуться можно в любой момент — просто зарегистрируйтесь заново.',
          reply_markup: ib([[['🗑 Да, удалить и стереть данные', 'noform_del_yes']], [['🎁 Нет, заполню анкету', 'form']]]),
        });
      } else if (d === 'noform_del_yes') {
        if (!u0) notLinked(out, chatId);
        else if (db.participations[u0.id]) out.push({ chat_id: chatId, text: 'У вас уже есть анкета — удалить аккаунт можно в личном кабинете на сайте.' });
        else {
          call(db, ctx, 'POST', '/api/account/delete', { reason: 'noform' }, { userId: u0.id });
          delete db.tgState[chatId];
          out.push({ chat_id: chatId, text: '🗑 Готово: аккаунт удалён, данные стёрты. Спасибо, что заглянули к Кофеманьякам ☕ Если передумаете — нажмите /start.', reply_markup: { remove_keyboard: true } });
        }
      } else if (d === 'gotmenu') {
        askReceived(db, ctx, out, chatId, u0);
      } else if (d.startsWith('giftreceipt:')) {
        const [, action, wave] = d.split(':');
        const round = Number(wave);
        const panel = supportPanelOf(msg);
        if (action === 'close') removeSupportPanel(out, chatId, panel);
        else if (action === 'list') askReceived(db, ctx, out, chatId, u0, panel);
        else if (action === 'view' && round > 0) viewReceiptWave(db, ctx, out, chatId, u0, round, panel);
        else if (action === 'confirm' && round > 0) confirmGiftReceipt(db, ctx, out, chatId, u0, round, msg, d);
      } else if (d === 'received') {
        const mentioned = /(?:\b([1-9]\d*)-я волна|волна\s+([1-9]\d*))/i.exec(msg.text || '');
        confirmGiftReceipt(db, ctx, out, chatId, u0, Number(mentioned?.[1] || mentioned?.[2]) || undefined, msg, d);
      } else if (REPORT_PAGE.test(d) && isAdmin(db, chatId) && from.id === chatId) {
        const page = Number(d.split(':')[1]);
        const fromReport = msg.text?.startsWith(REPORT_TITLE) || msg.text?.startsWith(REPORT_REMINDER_TITLE);
        admReport(db, out, chatId, page, fromReport ? msg.message_id : undefined);
      } else if (REPORT_REMINDER.test(d) && isAdmin(db, chatId) && from.id === chatId) {
        out[0].text = 'Старые напоминания отключены. Выберите пару в разделе «Задержки отправки».';
        admReport(db, out, chatId, 0, msg.message_id);
      } else if (isDossierChatUpdate(update)) {
        if (from.id === chatId && isAdmin(db, chatId)) dossierChat(db, out, chatId, cb);
        else out[0].text = 'Переписка доступна только организаторам.';
      } else if (d.startsWith('adm:') && isAdmin(db, chatId)) {
        const panel = supportPanelOf(msg);
        const navigating = panel && ADM_NAV.has(d.split(':')[1]);
        if (navigating) discardHelpDraft(db, out, chatId, panel);
        const start = out.length;
        admCallback(db, ctx, out, chatId, d);
        const item = out[start];
        if (navigating && out.length === start + 1 && item.chat_id === chatId
          && !item.method && item.text && !item.reply_markup?.keyboard) {
          out.pop();
          const back = msg.reply_markup?.inline_keyboard?.flat().some((button) => button.callback_data === 'adm:inbox')
            ? supportInboxRow() : [['← Админка', 'adm:home']];
          const replyMarkup = { inline_keyboard: [...(item.reply_markup?.inline_keyboard || []), ...ib([back]).inline_keyboard] };
          navigatePanel(out, chatId, panel, item.text, replyMarkup);
        }
      } else if (d.startsWith('modset:') && isAdmin(db, chatId)) {
        call(db, ctx, 'POST', '/api/admin/moderation', { enabled: d === 'modset:on' }, { isAdmin: true });
        modPanel(db, out, chatId);
      } else if (d.startsWith('mod:') && isAdmin(db, chatId)) {
        const [, status, uid] = d.split(':');
        try {
          call(db, ctx, 'POST', '/api/admin/moderate', { userId: uid, status }, { isAdmin: true });
          const t = db.users.find((x) => x.id === uid);
          out.push({ chat_id: chatId, text: `${status === 'approved' ? '✅ Одобрено' : '🚫 Отклонено'}: @${esc(t && t.tg)}` });
        } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) }); }
      }
      return { out, actingUid };
    }

    // ----- команды -----
    if (REPORT_COMMAND.test(text)) {
      if (isAdmin(db, chatId) && from.id === chatId) admReport(db, out, chatId);
      else out.push({ chat_id: chatId, text: 'Отчёт доступен организаторам.' });
      return { out, actingUid };
    }
    if (codexRequests.owner(db) === chatId && from.id === chatId
        && ['отключить проверку', 'включить проверку'].includes(text.toLowerCase())) {
      const enabled = text.toLowerCase() === 'включить проверку';
      codexRequests.toggle(db, chatId, enabled);
      out.push({ chat_id: chatId, text: enabled ? 'Проверка запросов ChatGPT включена.' : 'Проверка запросов ChatGPT отключена. Запросы сохранены.',
        reply_markup: ib([[['ChatGPT', 'codex:open']]]) });
      return { out, actingUid };
    }
    if (st?.flow === 'codex-request' && codexRequests.owner(db) === chatId && from.id === chatId && text
        && !text.startsWith('/') && !Object.values(BTN).includes(text) && !Object.values(ADM).includes(text)) {
      const request = codexRequests.add(db, ctx, chatId, text, 'telegram', msg.message_id);
      db.tgState[chatId] = { flow: 'codex-request' };
      out.push({ chat_id: chatId, text: request ? `Сохранил запрос №${request.id}. Можно сразу прислать следующий.` : 'Очередь заполнена. Дождитесь ответа по предыдущим запросам.' });
      return { out, actingUid };
    }
    if (u0 && isFollowupReply(db, update)) {
      try {
        const photo = update.message.photo?.at(-1)?.file_id;
        const sent = core.replyToShipmentFollowup(db, ctx, u0.id, st.round, st.recipientId, photo ? update.message.caption : text, photo);
        delete db.tgState[chatId];
        out.push({ chat_id: chatId, text: sent ? 'Спасибо, ответ передан организатору.' : 'Организатор уже получил ваш ответ.' });
      } catch (e) {
        if (!(e instanceof core.SantaError)) throw e;
        if (e.status === 409) delete db.tgState[chatId];
        out.push({ chat_id: chatId, text: esc(e.message) });
      }
      return { out, actingUid };
    }
    if (/^\/start(?:@\w+)?\s+followups$/.test(text)) {
      if (isAdmin(db, chatId) && from.id === chatId) followupList(db, out, chatId, null);
      return { out, actingUid };
    }
    if (st?.flow === 'fu-date' && !text.startsWith('/') && isAdmin(db, chatId) && from.id === chatId) {
      const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text);
      try {
        if (!match) throw new core.SantaError(400, 'Введите дату в формате ДД.ММ.ГГГГ, например 17.12.2026.');
        showFollowupDraft(db, ctx, out, chatId, st, 'extension', `${match[3]}-${match[2]}-${match[1]}`, st.panel);
      } catch (e) {
        if (!(e instanceof core.SantaError)) throw e;
        out.push({ chat_id: chatId, text: esc(e.message), reply_markup: ib([followupBack]) });
      }
      return { out, actingUid };
    }
    if (text.startsWith('/start')) {
      const startParam = text.split(/\s+/)[1] || '';
      if (startParam === 'raffle_results') {
        raffleResultsMessage(db, out, chatId, u0);
        return { out, actingUid };
      }
      delete db.tgState[chatId];
      const uid = verifyStart(startParam);
      const byLink = uid && db.users.find((x) => x.id === uid);
      const uname = String(from.username || '').toLowerCase();
      const byName = !byLink && uname && db.users.find((x) => x.tg === uname);
      const u = byLink || byName || u0;
      if (startParam === 'raffle') {
        if (u && (!u.tgChatId || u.tgChatId === chatId)) u.tgChatId = chatId;
        if (u?.tgChatId === chatId || db.raffle?.draw) raffleMessage(db, ctx, out, chatId, u?.tgChatId === chatId ? u : u0);
        else raffleIntro(out, chatId);
      } else if (startParam === 'help' || (byLink && startParam.startsWith('help-'))) {
        if (byLink) {
          db.users.forEach((x) => { if (x.tgChatId === chatId && x.id !== byLink.id) delete x.tgChatId; });
          byLink.tgChatId = chatId;
        }
        helpState(db, chatId, helpKey(u, from));
      } else if (u) link(db, out, chatId, u);
      else {
        out.push({
          chat_id: chatId,
          text: `Привет! ☕ Я бот Тайного Санты Кофеманьяков.\n\nНе нашёл на сайте аккаунт${uname ? ' с ником @' + esc(uname) : ''}. Зарегистрируйтесь прямо здесь — это займёт минуту. Если аккаунт уже есть с другим ником, нажмите «Подписаться на уведомления» в личном кабинете на сайте.`,
          reply_markup: ib([[['📝 Зарегистрироваться', 'reg']], [['🌐 Открыть сайт', siteUrl]]]),
        });
      }
      return { out, actingUid: (u && u.id) || null };
    }
    if (text.startsWith('/admin')) {
      const pw = text.split(/\s+/).slice(1).join(' ');
      if (ctx.checkAdmin(pw)) {
        if (!db.tgAdmins.includes(chatId)) db.tgAdmins.push(chatId);
        out.push({ chat_id: chatId, reply_markup: ADMIN_KB, text: '🔐 Готово, вы админ. Сюда приходят новые анкеты, обращения и обновления по задержкам.\nОтветить человеку: /reply @ник текст' });
        admMenu(db, out, chatId);
      } else out.push({ chat_id: chatId, text: 'Неверный пароль администратора.' });
      return { out, actingUid };
    }
    if (text.startsWith('/reply') && isAdmin(db, chatId)) {
      const m = text.match(/^\/reply\s+@?(\S+)\s+([\s\S]+)/);
      if (!m) { out.push({ chat_id: chatId, text: 'Формат: /reply @ник текст ответа' }); return { out, actingUid }; }
      const key = m[1].toLowerCase();
      const target = (db.users.find((x) => x.tg === key) || {}).tgChatId || (Object.hasOwn(db.tgHelpChats || {}, key) && db.tgHelpChats[key]);
      if (!target) { out.push({ chat_id: chatId, text: `Не знаю чат @${esc(key)}: человек не писал в бот.` }); return { out, actingUid }; }
      if (target !== chatId) out.push({ chat_id: target, text: '💬 <b>Ответ организатора:</b>\n' + esc(m[2]) });
      const panel = st?.flow === 'helpreply' ? st.panel : null;
      if (st?.flow === 'helpreply') delete db.tgState[chatId];
      const saved = recordHelpReply(db, target, { recordId: st?.flow === 'helpreply' && st.target === target ? st.recordId : undefined, text: m[2], at: ctx.now() });
      showSupportPanel(out, chatId, panel, `✅ Отправил @${esc(key)}.`, ib(helpAfterReply(saved)));
      return { out, actingUid };
    }
    if ((text === '🛡 Модерация' || text === '/moderation') && isAdmin(db, chatId)) { modPanel(db, out, chatId); return { out, actingUid }; }
    if (text === ADM.menu && isAdmin(db, chatId)) {
      discardHelpDraft(db, out, chatId);
      delete db.tgState[chatId];
      admMenu(db, out, chatId);
      return { out, actingUid };
    }
    if ((text === ADM.inbox || text === '/supportinbox') && isAdmin(db, chatId)) {
      helpInbox(db, out, chatId);
      return { out, actingUid };
    }
    if ((text === ADM.status || text === '/status') && isAdmin(db, chatId)) { delete db.tgState[chatId]; admStatus(db, ctx, out, chatId, 0); return { out, actingUid }; }
    if ((text === ADM.who || /^\/who(\s|$)/.test(text)) && isAdmin(db, chatId)) {
      const q = text.startsWith('/who') ? text.slice(4).trim() : '';
      if (q) { delete db.tgState[chatId]; admWho(db, out, chatId, q); return { out, actingUid }; }
      db.tgState[chatId] = { flow: 'admwho' };
      out.push({ chat_id: chatId, text: '🔎 Пришлите @ник участника (можно телефон или имя) — покажу всё досье: анкету, кому дарит, кто дарит ему, статусы отправки. Можно присылать по одному нику подряд. /cancel — выход.' });
      return { out, actingUid };
    }
    if (st && st.flow === 'admpick' && isAdmin(db, chatId) && update.message && update.message.photo && update.message.photo.length) {
      st.tgPhotos = (st.tgPhotos || []).concat(update.message.photo[update.message.photo.length - 1].file_id).slice(-10);
      if (update.message.caption) st.code = update.message.caption.trim();
      out.push({ chat_id: chatId, text: `📷 Фото добавлено (${st.tgPhotos.length}). Пришлите ещё, код текстом — или нажмите «✅ Готово».`, reply_markup: ib([[['✅ Готово — отправить получателю', 'adm:pkdone']]]) });
      return { out, actingUid };
    }
    if (st && st.flow === 'admpick' && isAdmin(db, chatId) && text && !text.startsWith('/') && !Object.values(BTN).includes(text) && !Object.values(ADM).includes(text)) {
      delete db.tgState[chatId];
      try {
        call(db, ctx, 'POST', '/api/admin/pickup', { recipientId: st.uid, round: st.n, code: text, tgPhotos: st.tgPhotos || [] }, { isAdmin: true });
        const u = db.users.find((x) => x.id === st.uid) || {};
        out.push({ chat_id: chatId, text: `✅ Код прикреплён: @${esc(u.tg || '?')} получил уведомление «заказ приехал, забирайте», код виден у него в личном кабинете.`, reply_markup: ADMIN_KB });
      } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message), reply_markup: ADMIN_KB }); }
      return { out, actingUid };
    }
    if (st && isAdmin(db, chatId) && text && !text.startsWith('/') && !Object.values(BTN).includes(text)
        && !Object.values(ADM).includes(text) && ['admmanage', 'admreplace', 'admusermsg'].includes(st.flow)) {
      if (st.flow === 'admusermsg') {
        delete db.tgState[chatId];
        try {
          call(db, ctx, 'POST', '/api/admin/broadcast', { userIds: [st.uid], text, personal: true }, { isAdmin: true });
          out.push({ chat_id: chatId, text: '✅ Уведомление сохранено в личном кабинете. Если бот подключён, оно также поставлено в доставку Telegram.' });
        } catch (e) {
          if (!(e instanceof core.SantaError)) throw e;
          out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message) });
        }
      } else {
        const replace = st.flow === 'admreplace';
        const list = findUsers(db, text).filter((u) => {
          if (!replace) return true;
          const part = db.participations[u.id];
          const enrollment = (db.wave2 || {})[u.id];
          return u.id !== st.uid && part && !u.banned && ((st.round === 1 && core.roundOf(part) === 1)
            || (enrollment && enrollment.round === st.round && enrollment.status === 'confirmed')
            || db.pairs.some((p) => core.pairRound(p) === st.round && (p.santaId === u.id || p.recipientId === u.id)));
        }).slice(0, 10);
        if (replace) st.candidates = list.map((u) => u.id);
        if (list.length) out.push({ chat_id: chatId, text: 'Выберите участника:', reply_markup: ib(list.map((u) =>
          [[`${u.name} · @${u.tg}`, `adm:${replace ? 'picknew' : 'user'}:${u.id}`]])) });
        else out.push({ chat_id: chatId, text: 'Никого не найдено. Уточните поиск.' });
      }
      return { out, actingUid };
    }
    if (st && st.flow === 'admwho' && isAdmin(db, chatId) && text && text !== '/cancel' && !Object.values(BTN).includes(text) && !Object.values(ADM).includes(text) && !text.startsWith('/')) {
      admWho(db, out, chatId, text);
      return { out, actingUid };
    }
    if ((text === ADM.send || text === '/send') && isAdmin(db, chatId)) { delete db.tgState[chatId]; admSendMenu(out, chatId); return { out, actingUid }; }
    if (st && st.flow === 'admtext' && isAdmin(db, chatId) && text && text !== '/cancel') {
      if (st.cat === 'notsent') {
        delete db.tgState[chatId];
        followupList(db, out, chatId, null);
      } else admConfirm(db, ctx, out, chatId, st.cat, st.n, text.slice(0, 1000));
      return { out, actingUid };
    }
    if (text === '/help' || text === BTN.help) { helpState(db, chatId, helpKey(u0, from)); return { out, actingUid }; }
    if (st?.flow === 'helpreply' && isAdmin(db, chatId) && (text === '/cancel' || text.toLowerCase() === 'отмена')) {
      delete db.tgState[chatId];
      showSupportPanel(out, chatId, st.panel, 'Черновик отменён.', ib([supportInboxRow()]));
      return { out, actingUid };
    }
    if (st?.flow === 'helpreply' && isAdmin(db, chatId) && text && !text.startsWith('/')) {
      if (text.length > 1800) {
        showSupportPanel(out, chatId, st.panel, 'Сократи ответ до 1800 символов и пришли его ещё раз.', ib([supportInboxRow()]));
        return { out, actingUid };
      }
      st.text = text;
      st.buttons = st.buttons || [];
      st.token = crypto.randomBytes(6).toString('hex');
      helpDraftPanel(out, chatId, st, false);
      return { out, actingUid };
    }
    const opensHelp = (!st || st.flow === 'msgAlbum') && text && !text.startsWith('/')
      && (isSantaProblem(text) || isIncomingQuestion(text));
    if (text && (!st || st.flow === 'help') && noteHelpThanks(db, out, chatId, text)) return { out, actingUid };
    const usesMainMenu = st?.flow === 'help' && text !== BTN.done && Object.values(BTN).includes(text);
    if (usesMainMenu) delete db.tgState[chatId];
    if ((st?.flow === 'help' && !usesMainMenu) || opensHelp) {
      if (text === BTN.done || text === '/cancel') {
        delete db.tgState[chatId];
        out.push({ chat_id: chatId, text: st.forwarded ? 'Спасибо! Организаторы ответят здесь.' : 'Если появится ещё вопрос, снова открой поддержку.' });
        return { out, actingUid };
      }
      const state = opensHelp ? helpState(db, chatId, helpKey(u0, from)) : st;
      const { forwarded, prompt, usePrevious, request = state.request } = helpMessage(db, ctx, out, chatId, update.message, from, state, update.update_id) || {};
      if (!prompt) mirrorHelp(db, out, chatId, u0, helpKey(u0, from), out, { message: usePrevious ? undefined : update.message, forwarded, request, at: ctx.now() });
      return { out, actingUid };
    }
    if (text === '/cancel' || text.toLowerCase() === 'отмена') {
      delete db.tgState[chatId];
      out.push({ chat_id: chatId, text: 'Ок, отменил.', reply_markup: u0 ? (isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB) : { remove_keyboard: true } });
      return { out, actingUid };
    }

    // ----- ввод внутри сценария -----
    if (st) {
      if (st.flow === 'reg' && st.step === 'consent') {
        out.push({ chat_id: chatId, text: 'Чтобы продолжить, нажмите кнопку «✅ Даю согласие» выше 👆 (или /cancel).' });
        return { out, actingUid };
      }
      if (st.flow === 'reg') {
        const value = update.message.contact ? update.message.contact.phone_number : text;
        if (!value) { out.push({ chat_id: chatId, text: 'Напишите ответ текстом 🙂' }); return { out, actingUid }; }
        regInput(db, ctx, out, chatId, st, value, from);
        return { out, actingUid };
      }
      if (st.flow === 'form' && text && !['prefs', 'agree'].includes(st.step) && !Object.values(BTN).includes(text)) {
        formInput(db, ctx, out, chatId, st, text);
        return { out, actingUid };
      }
      const photo = update.message.photo?.at(-1)?.file_id;
      const album = update.message.media_group_id;
      const continuingAlbum = st.flow === 'msgAlbum' && photo && album === st.album && ctx.now() < st.expiresAt;
      if (u0 && (continuingAlbum || (st.flow === 'msg' && (photo || (text && !Object.values(BTN).includes(text)))))) {
        try {
          call(db, ctx, 'POST', '/api/msg', { to: st.to, round: st.round, expectedPeer: st.expectedPeer,
            text: photo ? update.message.caption : text, tgPhoto: photo }, { userId: u0.id, telegram: true });
          if (photo && album) db.tgState[chatId] = { ...st, flow: 'msgAlbum', album, expiresAt: ctx.now() + 120000 };
          else delete db.tgState[chatId];
          if (!continuingAlbum) out.push({ chat_id: chatId, text: st.to === 'santa' ? '✅ Отправлено вашему Санте — анонимно. Ответ придёт сюда.' : '✅ Отправлено вашему получателю — анонимно. Ответ придёт сюда.', reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
        } catch (e) {
          if (!(e instanceof core.SantaError)) throw e;
          if (e.status === 404 || e.status === 409) delete db.tgState[chatId];
          out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message), reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
        }
        return { out, actingUid };
      }
      if (st.flow === 'pick' && update.message.photo && update.message.photo.length) {
        // фото копим (можно несколько: штрихкод, QR…), отправляем по «✅ Готово» или вместе с кодом
        st.tgPhotos = (st.tgPhotos || []).concat(update.message.photo[update.message.photo.length - 1].file_id).slice(-10);
        if (update.message.caption) st.code = update.message.caption.trim();
        out.push({ chat_id: chatId, text: `📷 Фото добавлено (${st.tgPhotos.length}). Пришлите ещё фото, код получения текстом — или нажмите «✅ Готово».`, reply_markup: ib([[['✅ Готово — отправить получателю', 'pickdone']]]) });
        return { out, actingUid };
      }
      if (st.flow === 'pick' && text && !Object.values(BTN).includes(text) && !text.startsWith('/')) {
        delete db.tgState[chatId];
        try {
          call(db, ctx, 'POST', '/api/pickup', { round: st.round || undefined, code: text, tgPhotos: st.tgPhotos || [] }, { userId: u0.id });
          out.push({ chat_id: chatId, text: '✅ Передал получателю: «заказ приехал, забирайте» 📬 Спасибо, Санта!', reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
        } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message), reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB }); }
        return { out, actingUid };
      }
      if (st.flow === 'addwish' && text && !Object.values(BTN).includes(text)) {
        delete db.tgState[chatId];
        try {
          call(db, ctx, 'POST', '/api/wishes-add', { text }, { userId: u0.id });
          out.push({ chat_id: chatId, text: '✅ Добавил к вашим пожеланиям. Ваш Санта уже получил уведомление.', reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB });
        } catch (e) { if (!(e instanceof core.SantaError)) throw e; out.push({ chat_id: chatId, text: '⚠️ ' + esc(e.message), reply_markup: isAdmin(db, chatId) ? ADMIN_KB : MAIN_KB }); }
        return { out, actingUid };
      }
      // фото (например, QR-код) вместо трек-номера: подпись к фото — трек
      if (st.flow === 'sent' && update.message.photo && update.message.photo.length) {
        delete db.tgState[chatId];
        const ph = update.message.photo[update.message.photo.length - 1];
        markSent(db, ctx, out, chatId, update.message.caption || '', st.round, ph.file_id, st.source, st.old, st.recipientId);
        return { out, actingUid };
      }
      if (st.flow === 'sent' && text && !Object.values(BTN).includes(text)) {
        delete db.tgState[chatId];
        markSent(db, ctx, out, chatId, text, st.round, undefined, st.source, st.old, st.recipientId);
        return { out, actingUid };
      }
    }

    // ----- кнопки меню -----
    if (!u0) { notLinked(out, chatId); return { out, actingUid }; }
    if (text === BTN.whom) whom(db, ctx, out, chatId);
    else if (text === BTN.form) myForms(db, ctx, out, chatId, u0);
    else if (text === BTN.sent) {
      askSent(db, ctx, out, chatId, u0);
    } else if (text === BTN.wave) {
      waveMenu(db, ctx, out, chatId);
    } else if (text === BTN.raffle) {
      raffleMessage(db, ctx, out, chatId, u0);
    } else if (text === BTN.chat) {
      chatMenu(db, ctx, out, chatId);
    } else if (text === BTN.got) askReceived(db, ctx, out, chatId, u0);
    else greet(out, db, chatId, u0);
    return { out, actingUid };
  }

  // кнопки рассылки → кнопки Telegram (действия бота или ссылки)
  function notifButtons(list) {
    const callbacks = { whom: 'whom', sent: 'sent', received: 'gotmenu', wave: 'wave', form: 'form:show',
      help: 'support', chat: 'chat', chatSanta: 'chat:s', chatRecipient: 'chat:r', wishes: 'addwish', raffle: 'raffle:menu' };
    const pages = { site: '/cabinet.html', profile: '/cabinet.html#profile', track: '/cabinet.html#gift', rules: '/#rules' };
    const rows = list.flatMap((b) => {
      const url = b.url || (Object.hasOwn(pages, b.kind) ? siteUrl + pages[b.kind] : '');
      if (url) return [[{ text: b.text, url }]];
      return Object.hasOwn(callbacks, b.kind) ? [[{ text: b.text, callback_data: callbacks[b.kind] }]] : [];
    });
    return rows.length ? { inline_keyboard: rows } : undefined;
  }

  // ---------- уведомления с сайта → Telegram ----------
  function pushNotifications(db, list, exceptUid) {
    const out = [];
    for (const n of list) {
      if (n.noTg) continue;
      const photosOf = (x) => (x.tgPhotos && x.tgPhotos.length ? x.tgPhotos : x.tgPhoto ? [x.tgPhoto] : [])
        .concat((x.sitePhotos || []).map((id) => `${siteUrl}/api/img?id=${id}&s=${imgSig(secret, id)}`));
      if (n.userId === '@admins') {
        const prizeRequest = n.action === 'raffle-prize-request';
        const followupEvent = n.action === 'followup-event';
        const admins = prizeRequest || followupEvent ? db.tgAdmins || [] : adminsFor(db, 'log');
        const winner = prizeRequest && db.raffle?.draw?.winners.find((ticket) => ticket.uid === n.rafflePrizeUid);
        const contact = winner && raffleContactButton(db, winner, true);
        admins.forEach((a) => {
          const buttons = followupEvent && n.followup
            ? [[['Карточка пары', `fu:case:${n.followup.round}:${n.followup.santaId}`], ['📋 Отчёт', 'report:0']]]
            : contact ? [[contact]] : null;
          out.push({ chat_id: a, text: '📋 ' + esc(n.text), ...(buttons ? { reply_markup: ib(buttons) } : {}) });
          photosOf(n).forEach((ph, i) => out.push({ method: 'sendPhoto', chat_id: a, photo: ph, caption: i ? undefined : n.tgCaption || '📷 Фото' }));
        });
        continue;
      }
      const u = db.users.find((x) => x.id === n.userId);
      if (!u) continue;
      if (['raffle-invite', 'raffle-subscribe', 'raffle-check', 'raffle-unlinked'].includes(n.action)) continue;
      const personalFollowup = n.action === 'followup-sender' || n.action === 'followup-recipient';
      if (u.tgChatId && (u.id !== exceptUid || personalFollowup || n.action === 'raffle-awarded') && (!n.broadcastId || n.direct || noticeOn(userNotices(db, u.id), 'broadcasts'))) {
        const gift = n.giftRound && n.action === 'gift' && db.pairs.find((pair) => pair.recipientId === u.id && core.pairRound(pair) === n.giftRound);
        const giftButton = gift && ib([[gift.status === 'received' ? giftStatusButton('r', { round: n.giftRound })
          : ['🎉 Подтвердить получение', 'received:' + n.giftRound]]]);
        const replyButton = n.action === 'msg' && n.msg && ib([[[n.msg.reply === 'santa' ? '↩️ Ответить Санте' : '↩️ Ответить получателю',
          `msg:${n.msg.reply === 'santa' ? 's' : 'r'}:${n.msg.round}`]]]);
        if (replyButton && n.msg.tgPhoto) {
          const caption = [n.msg.heading, n.msg.caption].filter(Boolean).join('\n\n');
          if (caption.length > 1024) out.push({ chat_id: u.tgChatId, text: esc(n.msg.heading) });
          out.push({ method: 'sendPhoto', chat_id: u.tgChatId, photo: n.msg.tgPhoto,
            caption: caption.length <= 1024 ? caption : n.msg.caption, reply_markup: replyButton });
          continue;
        }
        out.push({
          chat_id: u.tgChatId,
          text: (n.action === 'msg' ? '' : '🔔 ') + esc(n.text),
          reply_markup: replyButton || (n.action === 'followup-sender' ? ib([[['📦 Я отправил подарок', `sentw:${n.followupRound}`]],
              ...(n.followupRecipientId ? [[['Ответить организатору', `fu-reply:${n.followupRound}:${n.followupRecipientId}`]]] : [])])
            : n.action === 'season-thanks' ? ib([[['🎉 Я получил подарок', 'gotmenu']]])
            : n.action === 'account-restored' ? ib([[['Личный кабинет', siteUrl + '/cabinet.html']]])
            : n.action === 'raffle-reminder' ? ib([[['Я отправил подарок', 'sent']]])
            : giftButton || (n.buttons && n.buttons.length ? notifButtons(n.buttons) : n.action === 'whom' ? WHOM_WAVE_BTN : n.action === 'gift' ? ib([[['🎉 Я получил подарок', 'gotmenu']]]) : n.action === 'wave2' ? W2_BTN : n.action === 'wavejoin' ? WAVEJOIN_BTN : undefined)),
        });
        photosOf(n).forEach((ph, i) => out.push({ method: 'sendPhoto', chat_id: u.tgChatId, photo: ph, caption: i ? undefined : n.tgCaption || '📷 Фото от вашего Тайного Санты' }));
      }
      if (n.action === 'new-anketa') {
        const p = db.participations[u.id] || {};
        for (const a of adminsFor(db, 'forms')) {
          out.push({
            chat_id: a,
            text: `📝 <b>Новая анкета</b> (модерация выключена — уже в игре)\n${esc(u.name)} · @${esc(u.tg)} · ${esc(u.phone)}\nФИО: ${esc(p.fullName)}\nПВЗ: ${esc(p.address)}${p.city ? '' : '\n⚠️ город не распознан'}`,
            reply_markup: ib([[['🚫 Отклонить', `mod:rejected:${u.id}`]]]),
          });
        }
      }
      if (n.action === 'moderation') {
        const p = db.participations[u.id] || {};
        for (const a of adminsFor(db, 'forms')) {
          out.push({
            chat_id: a,
            text: `📝 <b>Новая анкета на модерации</b>\n${esc(u.name)} · @${esc(u.tg)} · ${esc(u.phone)}\nФИО: ${esc(p.fullName)}\nПВЗ: ${esc(p.address)}`,
            reply_markup: ib([[['✅ Одобрить', `mod:approved:${u.id}`], ['🚫 Отклонить', `mod:rejected:${u.id}`]]]),
          });
        }
      }
    }
    return out;
  }

  // Вопрос «Будете участвовать?» тем, кто создал аккаунт, но не заполнил анкету
  function noFormMsg(u) {
    return {
      chat_id: u.tgChatId,
      text: `Привет, ${esc(u.name)}! 🎅 Вы создали аккаунт в Тайном Санте Кофеманьяков, но не заполнили анкету — без неё в жеребьёвку не попасть.\n\n<b>Будете участвовать?</b>`,
      reply_markup: ib([[['🎁 Да, заполнить анкету', 'form']], [['🙅 Не буду — удалить аккаунт', 'noform_del']]]),
    };
  }
  // Кнопка в админке: спросить всех без анкеты прямо сейчас, не дожидаясь суток.
  function askNoForm(db, ctx) {
    db.tgReminders = db.tgReminders || {};
    const noForm = db.users.filter((u) => !db.participations[u.id]);
    const withBot = noForm.filter((u) => u.tgChatId && noticeOn(userNotices(db, u.id), 'reminders'));
    withBot.forEach((u) => { db.tgReminders[`${u.id}:noform`] = ctx.now(); });
    return { out: withBot.map(noFormMsg), total: noForm.length, sent: withBot.length, users: withBot };
  }

  return { handleUpdate, pushNotifications, runDailyReport, askNoForm, linkUrl, verifyStart };
}

// подпись ссылки на картинку для Telegram (Telegram сам скачивает фото по ссылке)
const imgSig = (secret, id) => crypto.createHmac('sha256', String(secret)).update('img:' + id).digest('hex').slice(0, 32);
module.exports = { createBot, isReportUpdate, isDossierChatUpdate, isFollowupSend, isFollowupReply, isCodexRequestUpdate, dailyReportSlot, MAIN_KB, imgSig };
