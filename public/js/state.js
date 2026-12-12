// Состояние приложения, запросы к серверу и действия, меняющие данные.
import { haptic, toast } from './util.js';

export const tgw = window.Telegram?.WebApp;
export const hooks = { render: () => {}, boot: () => {}, load: () => {} };
export const S = { state: null, chatId: null, chats: [], tab: 'home', accTab: 'accounts', confirm: null, filter: { month: 'cur', kind: 'all', q: '' }, historyLimit: 60 };
export const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* без хранилища работаем как обычно */ } },
};
const pendingActions = new Set();

// ---------- запросы ----------
export async function api(action, payload = {}, chatId = S.chatId, planMonth = S.planMonth) {
  const r = await fetch('/api/app', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ initData: tgw.initData, chatId: chatId ?? undefined, planMonth, action, payload }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Ошибка ${r.status}`);
  return j;
}

// Если за время чтения бюджет обновился, запрашиваем выбранный месяц заново.
export async function refreshState(planMonth, isCurrent) {
  const chatId = S.chatId;
  const current = () => chatId === S.chatId && isCurrent();
  while (current()) {
    const previous = S.state;
    const j = await api('state', {}, chatId, planMonth);
    if (pendingActions.size) await Promise.allSettled(pendingActions);
    if (!current()) return false;
    if (S.state !== previous || pendingActions.size) continue;
    S.state = j.state;
    S.planMonth = planMonth;
    return true;
  }
  return false;
}

// Действие, меняющее данные: обновляет состояние и экран. Возвращает result или null при ошибке
export async function act(action, payload = {}, { silent = false } = {}) {
  document.body.classList.add('spin');
  const chatId = S.chatId;
  const request = api(action, payload);
  pendingActions.add(request);
  try {
    const j = await request;
    if (chatId !== S.chatId) return null;
    S.state = j.state;
    hooks.render();
    if (!silent) haptic('success');
    return j.result ?? {};
  } catch (e) {
    toast(e.message, true); haptic('error');
    return null;
  } finally {
    pendingActions.delete(request);
    document.body.classList.remove('spin');
  }
}
