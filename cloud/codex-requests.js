'use strict';

const crypto = require('node:crypto');
const hour = 3600000;
const maxPending = 40;
const trim = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const fingerprint = (value) => crypto.createHash('sha256').update(String(value)).digest();
const matches = (a, b) => !!a && !!b && crypto.timingSafeEqual(fingerprint(a), fingerprint(b));

const owner = (db) => {
  const admins = db.tgAdmins || [];
  if (db.codexRequests?.owner) return admins.includes(db.codexRequests.owner) ? db.codexRequests.owner : null;
  return admins.length === 1 ? admins[0] : null;
};
const view = (db) => {
  const state = db.codexRequests;
  return { available: !!owner(db), enabled: state?.enabled !== false, requests: (state?.requests || []).slice(-12).reverse()
    .map(({ id, text, at, status, result }) => ({ id, text, at, status, result })) };
};

function stateFor(db, chatId) {
  if (!chatId || owner(db) !== chatId) return null;
  return db.codexRequests ||= { owner: chatId, enabled: true, requests: [] };
}

function add(db, ctx, chatId, raw, source, messageId) {
  const text = trim(raw, 3500);
  const state = text && stateFor(db, chatId);
  if (!state) return null;
  const previous = Number.isSafeInteger(messageId) && state.requests.find((r) => r.source === source && r.messageId === messageId);
  if (previous) return previous;
  if (state.requests.filter((r) => ['queued', 'working'].includes(r.status)).length >= maxPending) return null;
  const request = { id: crypto.randomBytes(6).toString('hex'), text, source, at: ctx.now(), status: 'queued' };
  if (Number.isSafeInteger(messageId)) request.messageId = messageId;
  state.requests.push(request);
  return request;
}

function toggle(db, chatId, enabled) {
  const state = stateFor(db, chatId);
  if (!state) return false;
  state.enabled = enabled === true;
  return true;
}

function claim(db, ctx) {
  const state = db.codexRequests;
  if (!owner(db) || state?.enabled === false) return { state: 'disabled' };
  const moscowHour = new Date(ctx.now() + 3 * hour).getUTCHours();
  if (moscowHour >= 2 && moscowHour < 10) return { state: 'sleep' };
  if (!state) return { state: 'empty' };
  if (state.requests.some((r) => r.status === 'working' && r.until > ctx.now())) return { state: 'busy' };
  const request = state.requests.find((r) => r.status === 'queued' || (r.status === 'working' && r.until <= ctx.now()));
  if (!request) return { state: 'empty' };
  const resumed = request.status === 'working';
  request.status = 'working';
  request.until = ctx.now() + 4 * hour;
  request.lease = crypto.randomBytes(18).toString('hex');
  const { id, text, source, at, lease } = request;
  return { state: 'claimed', request: { id, text, source, at, lease, resumed } };
}

function finish(db, ctx, body) {
  const state = db.codexRequests;
  const chatId = owner(db);
  const request = state?.requests.find((r) => r.id === body.id);
  const result = trim(body.text, 2500);
  if (!chatId || !request || !result) return null;
  if (request.status !== 'working') {
    return ['done', 'blocked'].includes(request.status) && matches(request.completedBy, fingerprint(body.lease).toString('hex'))
      ? { state: 'already' } : null;
  }
  if (!matches(request.lease, body.lease)) return null;
  request.status = body.ok === true ? 'done' : 'blocked';
  request.result = result;
  request.finishedAt = ctx.now();
  request.completedBy = fingerprint(request.lease).toString('hex');
  delete request.until;
  delete request.lease;
  return { state: 'saved', chatId, request };
}

module.exports = { owner, view, add, toggle, claim, finish, matches };
