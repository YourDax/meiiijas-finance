// Действия мини-приложения: те же операции, что у бота, но с данными вместо текста.
// runAction мутирует копию данных и возвращает { data, changed, result }; ввод-вывод — в appserver.js.
import { newId, normalize, emptyData, applyTopup, applyWithdraw, undoTopup, depositToGoal, handleMessage, popLastSpend } from './bot.js';
import { CATS, categorize, validCat } from './cats.js';
import { amountOverride, amountSlot, billSkipped, computePlan, daysInMonth, everyText, goalStatus, round2, spreadTarget, ymOf } from './budget.js';
import { anchorDay, canMarkBillInBalance, computePeriod, cycleBounds, dn, fromDn, isReserveBill, isTransportItem, cardBalance, occurrences, spreadBaseAmount, transportDays } from './period.js';
import { findRec, applyEdit } from './edit.js';
import { logEvent, buildPrompt } from './prompt.js';
import { parseAny } from './nlp.js';
import { parseBatch } from './batch.js';
import { depositReserve, formatReserve, setTransportFormula } from './reserve.js';
import { extractPdfText, parseStatementText, prepareImport, previewText } from './statement.js';
import { formatPlanFull } from './planview.js';
import { formatForecast } from './forecast.js';
import { formatChart } from './charts.js';
import { formatGuide } from './guide.js';
import { formatDigest } from './digest.js';
import { findGoal, formatGoals } from './goals.js';
import { formatHelp, formatList, money } from './format.js';
import { dashText as dash } from './dash.js';
import { sizeReport } from './size.js';
import { historyToCsv, spendsToCsv } from './csv.js';
import { confirmedHistory, editConfirmedAmount, editTopup } from './history.js';
import { addGoal, applyImport, confirmOcc, makeImportPending, paySpread, removeRecord, setCategory, setLink, toggleReserve, unconfirmOcc } from './ops.js';
import { RIDE_NAME, RIDE_PRICE, paidItems, spreadPayments, transportRide, unpaySpread } from './paid.js';
import { zonedTs } from './statement.js';
import { formatMonth } from './report.js';
import { addAccount, addCustomCat, addDebt, catLimitsView, deleteAccount, deleteCustomCat, deleteDebt, editAccount, editGoal, limitWarning, payDebt, setCatLimit, transfer, undoDebtPay, withdrawGoal } from './extras.js';

export class AppError extends Error {}

const stripTags = (s) => String(s).replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function amountOf(v, { allowZero = false } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0) || n > 1e9) throw new AppError('Некорректная сумма');
  return round2(n);
}

function textOf(v, max, { required = true } = {}) {
  const s = String(v ?? '').trim().slice(0, max);
  if (required && !s) throw new AppError('Пустое название');
  return s;
}

const YM = /^(20\d\d)-(0[1-9]|1[0-2])$/;

const must = (r) => { if (r?.error) throw new AppError(r.error); return r; };
const optAmount = (v) => (v === undefined || v === null || v === '' ? null : amountOf(v));

// Время траты по дате «ГГГГ-ММ-ДД»: без даты или сегодня — сейчас, иначе полдень того дня
function spendTs(date, today, tz = 'Europe/Moscow') {
  if (!date) return today.ts;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date));
  if (!m) throw new AppError('Некорректная дата');
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y === today.y && mo === today.m + 1 && d === today.d) return today.ts;
  const ts = zonedTs(y, mo, d, 12, 0, tz);
  if (ts > today.ts) throw new AppError('Дата не может быть в будущем');
  if (ts < today.ts - 400 * 86400000) throw new AppError('Слишком старая дата');
  return ts;
}

function isoDate(day) {
  const t = fromDn(day);
  return `${t.y}-${String(t.m + 1).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`;
}

// Как событие выглядит для интерфейса
export function occView(o) {
  return {
    key: o.key, id: o.item?.id ?? null, type: o.type, name: o.name, amount: o.amount, dn: o.dn,
    date: isoDate(o.dn),
    fromReserve: !!o.item && isReserveBill(o.item),
  };
}

// Из чего складывается лимит на день: строки по каждому разделу расчёта. Сумма со знаком: минус уменьшает лимит
const SHARE_NAME = 'Доля трат «в течение месяца»';
function periodRows(x) {
  const row = (o, sign) => ({ name: o.name, date: occView(o).date, amount: sign * o.amount });
  return [
    ...x.inc.map((o) => row(o, 1)),
    ...x.dues.map((o) => row(o, -1)),
    ...(x.share >= 1 ? [{ name: SHARE_NAME, amount: -x.share }] : []),
    ...(x.toReserve >= 1 ? [{ name: 'Отложить в копилку на аренду', amount: -x.toReserve }] : []),
  ];
}
export function limitBreakdown(p) {
  const spreadNote = (s) => (s.formula ? 'проездной и оставшиеся дни поездок' : s.spent > 0 ? `остаток из ${money(s.amount)}` : 'вся сумма статьи');
  const next = p.nextPeriod;
  const todaySpends = p.spread.filter((s) => s.overToday > 0).map((s) => ({ name: s.name, note: 'сверх плана', amount: -s.overToday }));
  const otherToday = round2(todaySpends.reduce((total, row) => total + row.amount, p.freeToday));
  if (todaySpends.length && otherToday > 0) todaySpends.push({ name: 'Остальные траты', amount: -otherToday });
  return {
    due: p.dueList.map((o) => ({ name: o.name, date: occView(o).date, amount: -o.amount })),
    spread: [
      ...p.spread.filter((s) => s.reserve > 0).map((s) => ({ name: s.name, note: spreadNote(s), amount: -s.reserve })),
      ...(p.nextReserve > 0 ? [{ name: 'Дни следующего цикла', amount: -p.nextReserve }] : []),
    ],
    todaySpends,
    transfer: [
      ...(p.rplan?.deadlines ?? []).filter((d) => d.now > 0).map((d) => ({ name: d.bills.map((o) => o.name).join(', '), date: occView(d.bills[0]).date, amount: -d.now })),
      ...(p.rplan && p.rplan.transferNow > p.rplan.shortageNow ? [{ name: 'Округление перевода', amount: -round2(p.rplan.transferNow - p.rplan.shortageNow) }] : []),
    ],
    future: p.inCycle.flatMap(periodRows),
    next: next && next.need > 0 ? [...periodRows(next), ...(next.needNext > 0 ? [{ name: 'Нужно для периода после него', amount: -next.needNext }] : [])] : [],
  };
}

// Полное состояние для интерфейса
export function buildState(raw, today, { tz, currency, planMonth } = {}) {
  const data = normalize(raw);
  const p = computePeriod(data, today);
  const plan = computePlan(data, today);
  const spends = [...data.spends].sort((a, b) => b.ts - a.ts);
  const topupItems = new Set(data.topups.map((t) => t.itemId).filter(Boolean));
  return {
    now: today.ts, tz, currency,
    today: { y: today.y, m: today.m, d: today.d },
    cats: { ...Object.fromEntries(Object.entries(CATS).map(([k, v]) => [k, { name: v.name, group: v.group }])), ...Object.fromEntries(data.customCats.map((k) => [k, { name: k.slice(2), group: 'daily', custom: true }])) },
    accounts: data.accounts, debts: data.debts, catLimits: catLimitsView(data, today),
    items: data.items.map((it) => ({ ...it, everyLabel: everyText(it) ?? undefined, fromReserve: it.type === 'bill' && !it.spread ? isReserveBill(it) : undefined,
      topup: topupItems.has(it.id) || undefined, transport: isTransportItem(it) || undefined })),
    spends: spends.map(({ id, amount, name, cat, ts, by, src, linkId, merchant, catManual }) => ({ id, amount, name, cat, ts, by, src, linkId, merchant, catManual })),
    spendsTotal: spends.length,
    balance: data.balance, cardBalance: cardBalance(data),
    goals: data.goals.map((g) => ({ ...g, status: goalStatus(g, today) })),
    reserve: data.reserve ? { amount: data.reserve.amount, ts: data.reserve.ts, contract: data.reserve.contract ?? null, history: (data.reserve.history ?? []).slice(-20) } : null,
    settings: data.settings,
    usage: (({ bytes, percent, warn }) => ({ bytes, percent, warn }))(sizeReport(data)),
    topups: [...data.topups].reverse(),
    confirmedHistory: confirmedHistory(data),
    log: data.log.slice(-80).reverse(),
    period: {
      now: p.now, hasBalance: p.hasBalance, days: p.days, periodEnd: p.periodEnd,
      perDay: p.perDay, perWeek: p.perWeek, dayBudget: p.dayBudget, leftToday: p.leftToday, spentToday: p.spentToday, freeToday: p.freeToday,
      afterOverspend: p.afterOverspend,
      pool: p.pool, shortfall: p.shortfall, dueSum: p.dueSum, spentPeriod: p.spentPeriod,
      reserveOn: p.reserveOn, transferNow: p.transferNow, noIncome: p.noIncome,
      reserveTotal: p.reserveTotal, reserveNextPeriod: p.reserveNextPeriod, cycleDays: p.cycleDays, cycleTotal: p.cycleTotal,
      budgetThrough: isoDate(p.budgetThrough),
      nextIncome: p.nextIncome ? occView(p.nextIncome) : null,
      pending: p.pending.map((o) => ({ ...occView(o), canMarkInBalance: canMarkBillInBalance(data, today, o) })), dueList: p.dueList.map(occView),
      gaps: p.gaps.map((g) => ({ ...occView(g.occ), short: g.short })),
      byCatPeriod: p.byCatPeriod, byUserPeriod: p.byUserPeriod,
      breakdown: limitBreakdown(p),
    },
    plan: { totalIncome: plan.totalIncome, totalBills: plan.totalBills, free: plan.free },
    monthPlan: monthPlanView(data, today, p, planMonth, topupItems, tz ?? 'Europe/Moscow'),
    // Ближайшие и недавние платежи и доходы с отметками: status = open | done | skipped | auto
    payments: paidItems(data, today).map(({ occ, status, past }) => ({ ...occView(occ), status, past, canMarkInBalance: canMarkBillInBalance(data, today, occ) })),
    spreadPayments: spreadPayments(data, today),
    transportRide: transportRide(data, today),
  };
}

function monthPlanView(data, today, period, selected, topupItems, tz) {
  const ym = YM.test(String(selected ?? '')) ? String(selected) : ymOf(today);
  const [y, month] = ym.split('-').map(Number);
  const m = month - 1;
  const start = dn(y, m, 1);
  const end = dn(y, m + 1, 1);
  const active = new Set(period.occs.map((o) => o.key));
  const events = occurrences(data.items, start, end - 1, { includeSkipped: true, done: data.done }).filter((o) => !topupItems.has(o.item.id)).map((o) => ({
    ...occView(o), status: o.skippedMonth ? 'skipped' : period.statusOf(o), monthSkipped: !!o.skippedMonth, canConfirm: active.has(o.key),
    canMarkInBalance: canMarkBillInBalance(data, today, o),
    baseAmount: o.item.amount, customAmount: amountOverride(o.item, ym, fromDn(o.dn).d) != null,
    actualAmount: data.done[o.key]?.amount, once: !!o.item.once, weekly: o.item.every === 'week',
  }));
  const anchor = data.settings?.cycleAnchor ?? anchorDay(data.items);
  const cycle = cycleBounds(start + Math.min(anchor || 1, daysInMonth(y, m)) - 1, anchor);
  const spreads = data.items.filter((i) => i.spread && (!i.once || i.once === ym)).map((i) => {
    const baseAmount = spreadBaseAmount(i, cycle);
    const amount = amountOverride(i, ym);
    const skipped = billSkipped(i, ym);
    return { id: i.id, name: i.name, cat: i.cat, amount: amount ?? baseAmount, baseAmount, customAmount: amount != null,
      once: !!i.once, status: skipped ? 'skipped' : 'open', monthSkipped: skipped, spent: 0,
      transport: isTransportItem(i), travelDays: i.formula ? transportDays(i.formula, cycle.start, cycle.end) : null };
  });
  if (spreads.length) {
    const timeAt = (n) => { const t = fromDn(n); return zonedTs(t.y, t.m + 1, t.d, 0, 0, tz); };
    const from = timeAt(cycle.start);
    const until = timeAt(cycle.end);
    const activeSpreads = spreads.filter((i) => !i.monthSkipped);
    for (const s of data.spends) {
      if (s.ts < from || s.ts >= until || s.ts > today.ts) continue;
      const target = activeSpreads[spreadTarget(s, activeSpreads)] ?? spreads[spreadTarget(s, spreads)];
      if (target) target.spent = round2(target.spent + s.amount);
    }
  }
  const incomes = events.filter((o) => o.type === 'income');
  const bills = events.filter((o) => o.type === 'bill');
  const sum = (rows) => round2(rows.reduce((n, o) => n + (o.status === 'skipped' ? 0 : o.amount), 0));
  const totalIncome = sum(incomes);
  const totalBills = sum([...bills, ...spreads]);
  return { ym, incomes, bills, spreads, totalIncome, totalBills, free: round2(totalIncome - totalBills), activeCycle: period.cycleStart === cycle.start };
}

// Тексты (HTML Telegram) тех же экранов, что показывает бот
export function buildView(raw, today, name, p = {}, tz = 'Europe/Moscow') {
  const data = normalize(raw);
  switch (name) {
    case 'plan': return formatPlanFull(data, today);
    case 'forecast': return formatForecast(data, today, Math.min(6, Math.max(1, Number(p.k) || 1)));
    case 'chart': return formatChart(data, today);
    case 'guide': return formatGuide(data, today);
    case 'reserve': return formatReserve(data, today);
    case 'digest': return formatDigest(data, today) ?? 'Дайджест появится, когда в бюджете будут доходы и платежи.';
    case 'goals': return formatGoals(data, today, computePlan(data, today).free);
    case 'list': return formatList(data, today);
    case 'help': return formatHelp();
    case 'month': return formatMonth(data, today, Math.min(12, Math.max(0, Number(p.k) || 0)), tz);
    case 'dash': return dash(data, today);
    case 'ai': return buildPrompt(data, today, { question: textOf(p.question, 500, { required: false }), tz }).text;
    default: throw new AppError('Неизвестный экран');
  }
}

// Команда бота как есть («/reserve off», «/cycle 5»): ответ — текст бота
function viaCommand(data, today, ctx, text) {
  const r = handleMessage(text, data, today, { by: ctx.by });
  if (!r.changed) throw new AppError(stripTags(r.reply ?? 'Не получилось'));
  return { data: r.data, changed: true, result: { reply: r.reply } };
}

// p — результат validItem: once уже строка «ГГГГ-ММ»
function makeItem(p, by, data) {
  return {
    id: newId(), type: p.kind, amount: p.amount, name: p.name, by,
    ...(p.spread ? { spread: true, day: null, cat: p.cat && validCat(data, p.cat) ? p.cat : categorize(p.name) } : { day: p.day }),
    ...(p.every ? { every: p.every, ...(p.every === 'week' ? { weekday: p.weekday } : { month: p.month }) } : {}),
    ...(p.once ? { once: p.once } : {}),
  };
}

function validItem(p, today) {
  const type = p.type;
  if (type !== 'income' && type !== 'bill') throw new AppError('Тип: доход или платёж');
  const amount = amountOf(p.amount);
  const name = textOf(p.name, 60);
  if (p.spread) {
    if (type !== 'bill') throw new AppError('Доходу нужна дата');
    if (p.once && !YM.test(String(p.once))) throw new AppError('Месяц в формате ГГГГ-ММ');
    return { kind: type, amount, name, spread: true, cat: p.cat, once: p.once ? String(p.once) : undefined };
  }
  if (p.every === 'week') {
    const weekday = Number(p.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new AppError('Выбери день недели');
    return { kind: type, amount, name, day: 1, every: 'week', weekday };
  }
  const day = Number(p.day);
  if (!Number.isInteger(day) || day < 1 || day > 31) throw new AppError('Число месяца 1–31');
  if (p.every === 'quarter' || p.every === 'year') {
    const month = Number(p.month);
    if (!Number.isInteger(month) || month < 0 || month > 11) throw new AppError('Выбери месяц');
    return { kind: type, amount, name, day, every: p.every, month };
  }
  const out = { kind: type, amount, name, day };
  if (p.once) {
    if (!YM.test(String(p.once))) throw new AppError('Месяц в формате ГГГГ-ММ');
    out.once = String(p.once);
  }
  return out;
}

export function runAction(raw, today, ctx, action, p = {}) {
  const data = normalize(structuredClone(raw ?? {}));
  const by = ctx.by;
  const ok = (result = {}) => ({ data, changed: true, result });

  switch (action) {
    case 'item_add': {
      const v = validItem(p, today);
      data.items.push(makeItem(v, by, data));
      logEvent(data, today.ts, `добавлен ${v.kind === 'income' ? 'доход' : 'платёж'} «${v.name}» ${money(v.amount)}${v.spread ? ', в течение месяца' : `, ${v.day}-го`}`);
      return ok();
    }
    case 'item_month_amount': {
      const ym = String(p.month ?? '');
      if (!YM.test(ym)) throw new AppError('Выбери месяц');
      const item = data.items.find((it) => it.id === String(p.id ?? ''));
      if (!item || (item.once && item.once !== ym) || data.topups.some((t) => t.itemId === item.id)) {
        throw new AppError('В этом месяце такого пункта нет');
      }
      const [y, m] = ym.split('-').map(Number);
      const target = String(p.key ?? '');
      const event = item.spread ? null : occurrences([item], dn(y, m - 1, 1), dn(y, m, 1) - 1, { includeSkipped: true }).find((o) => o.key === target);
      if (!item.spread && !event) throw new AppError('В этом месяце такого события нет');
      const slot = amountSlot(item, ym, event ? fromDn(event.dn).d : undefined);
      const amount = p.reset === true ? null : amountOf(p.amount);
      if (amount === 0) throw new AppError('Некорректная сумма');
      const mark = event && data.done[event.key];
      // В старых отметках фактическая сумма могла совпадать с планом и не храниться отдельно.
      if (mark && !mark.skipped && mark.amount == null) mark.amount = mark.applied ? Math.abs(mark.applied.delta) : event.amount;
      const overrides = { ...item.amountOverrides };
      if (amount == null) delete overrides[slot];
      else overrides[slot] = amount;
      if (Object.keys(overrides).length) item.amountOverrides = overrides;
      else delete item.amountOverrides;
      logEvent(data, today.ts, amount == null
        ? `«${item.name}» (${slot}): возвращена обычная сумма`
        : `«${item.name}» (${slot}): сумма по плану ${money(amount)}`);
      return ok();
    }
    case 'item_month_skip': {
      const ym = String(p.month ?? '');
      if (!YM.test(ym)) throw new AppError('Выбери месяц');
      const item = data.items.find((it) => it.id === String(p.id ?? ''));
      if (!item || item.type !== 'bill' || (item.once && item.once !== ym) || data.topups.some((t) => t.itemId === item.id)) {
        throw new AppError('В этом месяце такого платежа нет');
      }
      const [y, m] = ym.split('-').map(Number);
      if (!item.spread) {
        const events = occurrences([item], dn(y, m - 1, 1), dn(y, m, 1) - 1, { includeSkipped: true });
        if (!events.length) throw new AppError('В этом месяце такого платежа нет');
        if (p.skip === true && events.every((o) => data.done[o.key] && !data.done[o.key].skipped)) {
          throw new AppError('Сначала сними отметку об оплате');
        }
      }
      const months = { ...item.skippedMonths };
      if (p.skip === true) months[ym] = true;
      else delete months[ym];
      if (Object.keys(months).length) item.skippedMonths = months;
      else delete item.skippedMonths;
      logEvent(data, today.ts, `«${item.name}» (${ym}): ${p.skip === true ? 'не платить в этом месяце' : 'возвращён в план'}`);
      return ok();
    }
    case 'spend_add': {
      const amount = amountOf(p.amount);
      const name = textOf(p.name, 60, { required: false });
      const cat = p.cat && validCat(data, p.cat) ? p.cat : categorize(name);
      const s = { id: newId(), amount, name, cat, ts: spendTs(p.date, today, ctx.tz), by };
      data.spends.push(s);
      return ok({ id: s.id, cat, limit: limitWarning(data, today, cat), beforeBalance: !!data.balance && s.ts < data.balance.ts });
    }
    case 'spend_edit': {
      const id = String(p.id ?? '');
      const found = findRec(data, id);
      if (found?.kind !== 'spend') throw new AppError('Трата не найдена');
      const s = found.rec;
      const amount = amountOf(p.amount);
      if (!amount) throw new AppError('Некорректная сумма');
      const name = textOf(p.name, 60, { required: false });
      const ts = p.date ? spendTs(p.date, today, ctx.tz) : s.ts;
      let changed = amount !== s.amount || name !== s.name || ts !== s.ts;
      if (p.cat && p.cat !== s.cat) {
        if (!setCategory(data, today, id, p.cat)) throw new AppError('Категория не найдена');
        changed = true;
      }
      if (p.link && p.link !== (s.linkId ?? 'auto')) {
        if (!setLink(data, today, id, p.link)) throw new AppError('Статья не найдена');
        changed = true;
      }
      if (!changed) return { data, changed: false, result: {} };
      Object.assign(s, { amount, name, ts });
      logEvent(data, today.ts, `обновлена трата «${name}»: ${money(amount)}`);
      return ok({ beforeBalance: !!data.balance && s.ts < data.balance.ts });
    }
    case 'spend_restore': {
      // «Отменить» после свайп-удаления: возвращаем трату с прежним временем, а не «сейчас»
      const ts = Number(p.ts);
      if (!Number.isFinite(ts) || ts <= 0 || ts > today.ts + 86_400_000) throw new AppError('Некорректная дата траты');
      const cat = p.cat && validCat(data, p.cat) ? p.cat : categorize(String(p.name ?? ''));
      const s = { id: newId(), amount: amountOf(p.amount), name: textOf(p.name, 60, { required: false }), cat, ts, by: p.by ? textOf(p.by, 40) : by };
      for (const k of ['src', 'merchant', 'linkId']) if (typeof p[k] === 'string') s[k] = p[k].slice(0, 80);
      if (p.catManual === true) s.catManual = true;
      data.spends.push(s);
      return ok({ id: s.id });
    }
    case 'spend_undo': {
      const s = popLastSpend(data, by);
      if (!s) throw new AppError('Нечего отменять');
      return ok({ undone: { amount: s.amount, name: s.name } });
    }
    case 'delete': {
      if (!removeRecord(data, today, String(p.id ?? ''))) throw new AppError('Уже удалено');
      return ok();
    }
    case 'edit': {
      const field = String(p.field);
      if (!['amount', 'name', 'when'].includes(field)) throw new AppError('Это поле нельзя изменить');
      const r = applyEdit(data, { id: String(p.id), field }, String(p.value ?? ''), today);
      if (r.error) throw new AppError(r.error);
      return ok();
    }
    case 'edit_cat': {
      if (!setCategory(data, today, String(p.id), p.cat)) throw new AppError('Запись не найдена');
      return ok();
    }
    case 'edit_date': {
      const f = findRec(data, String(p.id));
      if (f?.kind !== 'spend') throw new AppError('Запись не найдена');
      f.rec.ts = spendTs(p.date, today, ctx.tz);
      logEvent(data, today.ts, `трата «${f.rec.name}»: дата изменена`);
      return ok({ beforeBalance: !!data.balance && f.rec.ts < data.balance.ts });
    }
    case 'account_add': return ok(must(addAccount(data, today, textOf(p.name, 40), amountOf(p.amount, { allowZero: true }))));
    case 'account_edit': return ok(must(editAccount(data, today, String(p.id), textOf(p.name, 40), amountOf(p.amount, { allowZero: true }))));
    case 'account_delete': return ok(must(deleteAccount(data, today, String(p.id))));
    case 'transfer': return ok(must(transfer(data, today, String(p.from), String(p.to), amountOf(p.amount))));
    case 'debt_add': {
      if (p.kind !== 'owe' && p.kind !== 'lent') throw new AppError('Укажи, кто кому должен');
      return ok(must(addDebt(data, today, { name: textOf(p.name, 40), kind: p.kind, amount: amountOf(p.amount), withMoney: !!p.withMoney, by })));
    }
    case 'debt_pay': return ok(must(payDebt(data, today, String(p.id), amountOf(p.amount), by)));
    case 'debt_pay_undo': return ok(must(undoDebtPay(data, today, String(p.id), String(p.topupId))));
    case 'debt_delete': return ok(must(deleteDebt(data, today, String(p.id))));
    case 'goal_withdraw': return ok(must(withdrawGoal(data, today, String(p.id), amountOf(p.amount))));
    case 'goal_edit': {
      if (!YM.test(String(p.deadline))) throw new AppError('Срок в формате ГГГГ-ММ');
      return ok(must(editGoal(data, today, String(p.id), { name: textOf(p.name, 40), target: amountOf(p.target), deadline: String(p.deadline) })));
    }
    case 'cat_limit': return ok(must(setCatLimit(data, today, String(p.cat), amountOf(p.amount, { allowZero: true }))));
    case 'cat_add': return ok(must(addCustomCat(data, today, textOf(p.name, 30))));
    case 'cat_delete': return ok(must(deleteCustomCat(data, today, String(p.key))));
    case 'edit_link': {
      const id = String(p.id);
      if (findRec(data, id)?.kind !== 'spend') throw new AppError('Запись не найдена');
      if (!setLink(data, today, id, String(p.link ?? 'auto'))) throw new AppError('Такой статьи нет');
      return ok();
    }
    case 'toggle_reserve': {
      if (!toggleReserve(data, today, String(p.id))) throw new AppError('Запись не найдена');
      return ok();
    }
    case 'balance_set': {
      const amount = amountOf(p.amount, { allowZero: true });
      data.balance = { amount, ts: today.ts };
      logEvent(data, today.ts, `остаток на руках обновлён: ${money(amount)}`);
      return ok();
    }
    case 'topup': {
      const rec = applyTopup(data, today, amountOf(p.amount), textOf(p.name, 40, { required: false }) || 'Пополнение', by);
      return ok({ id: rec.id, mode: rec.mode });
    }
    case 'withdraw': {
      const rec = applyWithdraw(data, today, amountOf(p.amount), textOf(p.name, 40, { required: false }), by);
      return ok({ id: rec.id, mode: rec.mode });
    }
    case 'spread_unpay': {
      const r = unpaySpread(data, today, String(p.id ?? ''));
      if (!r) throw new AppError('Платежей за этот месяц нет');
      return ok(r);
    }
    case 'transport_ride': {
      const ride = transportRide(data, today);
      if (!ride) throw new AppError('Транспорта нет в плане');
      const r = paySpread(data, today, ride.id, by, RIDE_PRICE, RIDE_NAME);
      if (r.error) throw new AppError('Статья не найдена');
      return ok({ spendId: r.spend.id, amount: r.spend.amount });
    }
    case 'spread_pay': {
      const r = paySpread(data, today, String(p.id ?? ''), by, optAmount(p.amount));
      if (r.error) throw new AppError(r.error === 'paid' ? 'Уже оплачено' : 'Статья не найдена');
      return ok({ spendId: r.spend.id, amount: r.spend.amount });
    }
    case 'occ_undo': {
      const r = unconfirmOcc(data, today, String(p.key ?? ''));
      if (!r) throw new AppError('Отметки уже нет');
      return ok({ name: r.name, skipped: r.skipped });
    }
    case 'occ_edit_amount': {
      const row = confirmedHistory(data).find((o) => o.key === String(p.key));
      if (!row?.editable) throw new AppError('У этой отметки нельзя изменить сумму');
      const amount = amountOf(p.amount);
      if (!amount) throw new AppError('Некорректная сумма');
      if (amount === row.amount) return { data, changed: false, result: {} };
      editConfirmedAmount(data, today, row, amount);
      return ok();
    }
    case 'topup_undo': {
      const current = data.topups.find((t) => t.id === String(p.id));
      if (current?.debtNew) {
        const debt = data.debts.find((d) => d.id === current.debtNew);
        if (debt && (debt.left !== debt.total || data.topups.some((t) => t.debtId === debt.id))) {
          throw new AppError('Сначала отмени платежи по этому долгу');
        }
      }
      const rec = undoTopup(data, String(p.id));
      if (!rec) throw new AppError('Уже отменено');
      logEvent(data, today.ts, `отменена операция «${rec.name}»`);
      return ok();
    }
    case 'topup_edit': {
      const rec = data.topups.find((t) => t.id === String(p.id));
      if (!rec) throw new AppError('Операция не найдена');
      if (rec.debtId || rec.debtNew) throw new AppError('Операция связана с долгом. Измени её через отмену и повторную запись.');
      const amount = amountOf(p.amount);
      if (!amount) throw new AppError('Некорректная сумма');
      const name = textOf(p.name, 40, { required: false }) || (rec.amount < 0 ? 'Снятие' : 'Пополнение');
      if (Math.abs(rec.amount) === amount && rec.name === name) return { data, changed: false, result: {} };
      editTopup(data, today, rec, amount, name);
      return ok();
    }
    case 'occ': {
      const key = String(p.key ?? '');
      if (data.done?.[key]) throw new AppError('Уже учтено');
      const skipped = !!p.skip;
      const done = confirmOcc(data, today, key, skipped, skipped ? null : optAmount(p.amount), p.alreadyInBalance === true);
      if (!done) throw new AppError('Не нашёл это событие');
      const { occ, leftover } = done;
      const result = { occ: occView(occ) };
      if (!skipped && occ.type === 'income') {
        const after = done.after;
        if (after.reserveOn && after.transferNow > 0) {
          const d1 = after.rplan.deadlines.find((d) => d.now > 0) ?? after.rplan.deadlines[0];
          result.transfer = {
            amount: after.transferNow, name: occ.name, need: d1.cum, have: after.rplan.have, deadline: occView({ dn: d1.dn, key: '', type: 'bill', name: '', amount: 0 }).date,
            later: d1.fundedBy.map((x) => ({ date: occView({ dn: x.dn, key: '', type: 'income', name: '', amount: 0 }).date, amount: x.amount })),
          };
        }
        if (leftover > 0 && data.balance) {
          const goals = data.goals.filter((g) => goalStatus(g, today).remaining > 0).slice(0, 3).map((g) => ({ id: g.id, name: g.name }));
          if (goals.length) result.leftover = { amount: leftover, goals };
        }
      }
      return ok(result);
    }
    case 'goal_add': {
      const name = textOf(p.name, 40);
      if (!YM.test(String(p.deadline))) throw new AppError('Срок в формате ГГГГ-ММ');
      const target = amountOf(p.target);
      addGoal(data, today, { name, amount: target, deadline: String(p.deadline), by });
      return ok();
    }
    case 'goal_delete': {
      const i = data.goals.findIndex((x) => x.id === String(p.id));
      if (i < 0) throw new AppError('Уже удалено');
      const [g] = data.goals.splice(i, 1);
      logEvent(data, today.ts, `удалена цель «${g.name}»`);
      return ok();
    }
    case 'goal_save': {
      const g = data.goals.find((x) => x.id === String(p.id));
      if (!g) throw new AppError('Цель не найдена');
      depositToGoal(data, today, g, amountOf(p.amount));
      return ok({ saved: g.saved, target: g.target });
    }
    case 'reserve_set': {
      const amount = amountOf(p.amount, { allowZero: true });
      const first = !data.reserve;
      data.reserve = { ...(data.reserve ?? {}), amount, ts: today.ts, history: [] };
      logEvent(data, today.ts, `остаток резерва на аренду: ${money(amount)}`);
      return ok({ askSubtract: first && !!data.balance && data.balance.amount >= amount && amount > 0 });
    }
    case 'reserve_subtract': {
      const amount = amountOf(p.amount);
      if (!data.balance) throw new AppError('Сначала задай остаток на руках');
      data.balance.amount = round2(data.balance.amount - amount);
      return ok();
    }
    case 'reserve_deposit': {
      depositReserve(data, today, amountOf(p.amount), 'manual');
      return ok({ total: data.reserve.amount });
    }
    case 'reserve_plan': {
      const it = data.items.find((i) => i.id === String(p.id) && i.type === 'income');
      if (!it) throw new AppError('Доход не найден');
      const amount = amountOf(p.amount, { allowZero: true });
      if (amount === 0) delete it.toReserve; else it.toReserve = amount;
      logEvent(data, today.ts, `взнос в резерв с «${it.name}»: ${amount ? money(amount) : 'авто'}`);
      return ok();
    }
    case 'reserve_off': return viaCommand(data, today, ctx, '/reserve off');
    case 'reserve_contract': return viaCommand(data, today, ctx, `/reserve contract ${String(p.number ?? '').replace(/\D/g, '')}`);
    case 'reserve_step': return viaCommand(data, today, ctx, `/reserve step ${amountOf(p.amount)}`);
    case 'transport': {
      const base = amountOf(p.base, { allowZero: true });
      const daily = amountOf(p.daily, { allowZero: true });
      if (!base && !daily) throw new AppError('Укажи стоимость проездного или сумму в день');
      const item = p.id ? data.items.find((it) => it.id === String(p.id)) : undefined;
      if (p.id && (!item || !isTransportItem(item))) throw new AppError('Статья транспорта не найдена');
      const days = p.days === 'all' ? 'all' : 'work';
      return ok({ id: setTransportFormula(data, today, base, daily, newId, { item, days }).it.id });
    }
    case 'cycle': {
      const v = String(p.day ?? 'auto');
      return viaCommand(data, today, ctx, `/cycle ${v === 'auto' ? 'auto' : Number(v)}`);
    }
    case 'digest': return viaCommand(data, today, ctx, `/digest ${p.on ? 'on' : 'off'}`);
    case 'reset': {
      if (p.confirm !== true) throw new AppError('Нужно подтверждение');
      Object.assign(data, emptyData());
      return ok();
    }
    case 'export_csv': {
      // Файл уходит в личный чат пользователя с ботом: здесь только готовим содержимое
      const month = /^\d{4}-\d{2}$/.test(String(p.month ?? '')) ? String(p.month) : null;
      const inMonth = (ts) => new Date(ts).toLocaleDateString('en-CA', { timeZone: ctx.tz ?? 'Europe/Moscow' }).startsWith(month);
      const rows = data.spends.filter((s) => !month || inMonth(s.ts));
      if (p.history === true) {
        const operations = [
          ...rows.map((s) => ({ ...s, kind: 'spend' })),
          ...data.topups.filter((t) => !month || inMonth(t.ts)).map((t) => ({
            ...t, kind: t.amount < 0 ? 'withdraw' : 'topup', amount: Math.abs(t.amount),
          })),
          ...confirmedHistory(data).filter((o) => !month || inMonth(o.ts)).map((o) => ({ ...o, src: 'plan' })),
        ].filter((o) => !p.kind || o.kind === p.kind);
        if (!operations.length) throw new AppError('Операций для выгрузки нет');
        return { data, changed: false, result: { csv: historyToCsv(operations, { tz: ctx.tz }), rows: operations.length, history: true } };
      }
      if (!rows.length) throw new AppError('Трат для выгрузки нет');
      return { data, changed: false, result: { csv: spendsToCsv(rows, { tz: ctx.tz }), rows: rows.length } };
    }
    case 'command': {
      const text = String(p.text ?? '').slice(0, 2000);
      const r = handleMessage(text, data, today, { by });
      let reply = r.reply;
      if (r.dashboard) reply = dash(r.data, today);
      if (r.ai) reply = buildPrompt(r.data, today, { question: r.ai.question }).text;
      if (reply && r.markup) reply += '\n\n<i>Кнопки к этому ответу есть только в чате с ботом.</i>';
      if (!reply) throw new AppError('Команда не распознана. Список: /help');
      return { data: r.data, changed: r.changed, result: { reply, ai: !!r.ai } };
    }
    case 'nl': {
      // Свободный текст как в чате: траты и пополнения записываем сразу, остальное — на подтверждение
      const text = String(p.text ?? '').trim().slice(0, 2000);
      if (!text) throw new AppError('Пустой текст');
      if (text.includes('\n')) {
        const batch = parseBatch(text, today);
        if (!batch || !batch.items.length) throw new AppError(`Не смог разобрать строки:\n${(batch?.skipped ?? []).join('\n')}`);
        return { data, changed: false, result: { confirm: { kind: 'batch', items: batch.items, skipped: batch.skipped } } };
      }
      const r = parseAny(text, today);
      if (!r) throw new AppError('Не понял. Пример: «кофе 450» или «аванс 80к 5 числа»');
      if (r.kind === 'hint') return { data, changed: false, result: { reply: r.text } };
      if (r.kind === 'spend') {
        const s = { id: newId(), amount: r.amount, name: r.name, cat: r.cat, ts: today.ts, by };
        data.spends.push(s);
        return ok({ done: `🧾 ${money(r.amount)} · ${r.name}` });
      }
      if (r.kind === 'topup') {
        applyTopup(data, today, r.amount, r.name, by);
        return ok({ done: `💵 Баланс пополнен на ${money(r.amount)}` });
      }
      if (r.kind === 'withdraw') {
        applyWithdraw(data, today, r.amount, r.name, by);
        return ok({ done: `➖ С баланса снято ${money(r.amount)}` });
      }
      if (r.kind === 'rdeposit') {
        depositReserve(data, today, r.amount, 'manual');
        return ok({ done: `🏠 В резерв +${money(r.amount)}` });
      }
      if (r.kind === 'transport') return viaCommand(data, today, ctx, `/transport ${r.base} ${r.daily}`);
      if (r.kind === 'save') {
        const g = findGoal(data, r.name);
        if (!g) throw new AppError('Не понял, в какую цель откладывать');
        depositToGoal(data, today, g, r.amount);
        return ok({ done: `🐷 В «${g.name}» +${money(r.amount)}` });
      }
      return { data, changed: false, result: { confirm: r } };
    }
    case 'nl_commit': {
      const c = p.confirm ?? {};
      if (c.kind === 'goal') {
        if (!YM.test(String(c.deadline))) throw new AppError('Срок в формате ГГГГ-ММ');
        addGoal(data, today, { name: textOf(c.name, 40), amount: amountOf(c.amount), deadline: String(c.deadline), by });
        return ok();
      }
      const lines = c.kind === 'batch' ? (Array.isArray(c.items) ? c.items.slice(0, 50) : []) : [c];
      if (!lines.length) throw new AppError('Нечего записывать');
      for (const it of lines) {
        if (it.kind === 'spend') {
          data.spends.push({ id: newId(), amount: amountOf(it.amount), name: textOf(it.name, 60, { required: false }), cat: it.cat && CATS[it.cat] ? it.cat : categorize(it.name), ts: today.ts, by });
        } else {
          const v = validItem({ type: it.kind, amount: it.amount, name: it.name, day: it.day, spread: !!it.spread, cat: it.cat, once: it.once ? (it.onceYm ?? `${today.y}-${String(today.m + 1).padStart(2, '0')}`) : null }, today);
          data.items.push(makeItem(v, by, data));
        }
      }
      logEvent(data, today.ts, `ввод из текста: ${lines.map((it) => `${it.name} ${money(it.amount)}`).join(', ')}`);
      return ok({ count: lines.length });
    }
    case 'import_cancel': {
      data.pending = data.pending.filter((x) => x.id !== String(p.id));
      return ok();
    }
    case 'import_apply': {
      const pend = data.pending.find((x) => x.id === String(p.id) && x.kind === 'import');
      if (!pend) throw new AppError('Эта выписка уже обработана');
      const { rows, total } = applyImport(data, today, pend, { withBalance: !!p.withBalance, by, tz: ctx.tz ?? 'Europe/Moscow' });
      return ok({ rows, total });
    }
    default:
      throw new AppError('Неизвестное действие');
  }
}

// Разбор PDF-выписки: сохраняет карточку импорта в данных и возвращает предпросмотр
export async function importParse(raw, today, ctx, buffer, { pdfText = extractPdfText } = {}) {
  const data = normalize(structuredClone(raw ?? {}));
  let parsed;
  try {
    parsed = parseStatementText(await pdfText(buffer), ctx.tz);
  } catch {
    throw new AppError('Не получилось прочитать PDF. Нужна «Справка о движении средств» Т-Банка без пароля.');
  }
  if (!parsed.rows.length) throw new AppError('Не нашёл операций. Это должна быть «Справка о движении средств» Т-Банка.');
  const prep = prepareImport(data, parsed, ctx.tz);
  const pend = makeImportPending(prep, parsed, ctx.by);
  data.pending = [...data.pending.filter((x) => x.kind !== 'import'), pend].slice(-10);
  return {
    data, changed: true,
    result: {
      id: pend.id, rows: pend.rows.length, deposits: pend.deposits.length, balance: parsed.balance ?? null,
      total: pend.rows.reduce((s, r) => s + Math.abs(r.amount), 0),
      sample: pend.rows.slice(0, 30).map(({ ts, amount, name, cat }) => ({ ts, amount, name, cat })),
      preview: previewText(prep, parsed, ctx.tz),
    },
  };
}
