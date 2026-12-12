// Расчёт «до следующего поступления»: период, обязательные платежи в нём, лимит на день.
// Работает с календарными днями (номер дня = дни от 1970-01-01), поэтому легко переходит через границу месяцев.
import { amountOverride, billSkipped, daysInMonth, monthDays, round2, spreadTarget } from './budget.js';
import { isWorkday, workdaysBetween } from './calendar.js';

const pad = (n) => String(n).padStart(2, '0');
export const dn = (y, m, d) => Math.round(Date.UTC(y, m, d) / 86400000);
export const fromDn = (n) => {
  const t = new Date(n * 86400000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate() };
};
export const dateKey = (n) => {
  const t = fromDn(n);
  return `${t.y}${pad(t.m + 1)}${pad(t.d)}`;
};
const ymKey = (y, m) => `${y}-${pad(m + 1)}`;

export const LOOKBACK = 14;

// Сколько денег на карте сейчас: заданный остаток минус траты, записанные после его установки
export function cardBalance(data) {
  const b = data.balance;
  if (!b) return null;
  const spent = (data.spends ?? []).filter((s) => s.ts >= b.ts).reduce((sum, s) => sum + s.amount, 0);
  return round2(b.amount - spent);
}

// Для уже оплаченного платежа можно поставить отметку, если сумма вошла в заданный остаток.
export function canMarkBillInBalance(data, today, o) {
  if (!o || o.type !== 'bill' || !data.balance || (data.reserve && isReserveBill(o.item))) return false;
  const dayStart = today.dayStart ?? new Date(today.y, today.m, today.d).getTime();
  const balanceDay = dn(today.y, today.m, today.d) + Math.floor((data.balance.ts - dayStart) / 86400000);
  return o.dn <= balanceDay;
}

// Платежи, которые оплачиваются с отдельного счёта-резерва (аренда, коммуналка, интернет)
export function isReserveBill(it) {
  if (!it || it.type !== 'bill' || it.spread) return false;
  if (it.fromReserve !== undefined) return !!it.fromReserve;
  return /аренд|коммунал|жкх|интернет/i.test(it.name ?? '');
}

// Будние дни в [a, b) по номерам дней (1970-01-01 — четверг)
export const weekdaysBetween = (a, b) => {
  let c = 0;
  for (let n = a; n < b; n++) if ((n + 3) % 7 < 5) c++;
  return c;
};

// Статья «в течение месяца» для транспорта: по категории или по названию
export const isTransportItem = (it) => !!it.spread && (it.cat === 'transport' || /транспорт/i.test(it.name ?? ''));

export const transportDays = (formula, start, end) => formula.days === 'all' ? Math.max(0, end - start) : workdaysBetween(start, end);

// Сумма на цикл: фиксированная либо проездной и ставка за дни поездок.
export function spreadBaseAmount(it, c) {
  return it.formula ? round2(it.formula.base + it.formula.daily * transportDays(it.formula, c.start, c.end)) : it.amount;
}

export function spreadAmount(it, c) {
  const t = fromDn(c.start);
  return amountOverride(it, ymKey(t.y, t.m)) ?? spreadBaseAmount(it, c);
}

// Все наступления датированных пунктов в интервале [startDn, endDn]
export function occurrences(items, startDn, endDn, { includeSkipped = false, done = {} } = {}) {
  const out = [];
  const s = fromDn(startDn);
  const e = fromDn(endDn);
  let y = s.y;
  let m = s.m;
  while (y < e.y || (y === e.y && m <= e.m)) {
    const ym = ymKey(y, m);
    for (const it of items) {
      if (it.spread || it.day == null) continue;
      if (it.once && it.once !== ym) continue;
      for (const d of monthDays(it, y, m)) {
        const n = dn(y, m, d);
        if (n >= startDn && n <= endDn) {
          const key = `${it.id}:${dateKey(n)}`;
          const skippedMonth = billSkipped(it, ym) && (!done[key] || done[key].skipped);
          if (skippedMonth && !includeSkipped) continue;
          out.push({ item: it, dn: n, key, type: it.type, amount: amountOverride(it, ym, d) ?? it.amount, name: it.name, ...(skippedMonth ? { skippedMonth } : {}) });
        }
      }
    }
    m += 1;
    if (m > 11) { m = 0; y += 1; }
  }
  return out.sort((a, b) => a.dn - b.dn || (a.type === 'income' ? -1 : 1));
}

// «Месяц бюджета» (цикл) — от основного дохода до следующего такого же: например, с 5-го до 5-го.
// День начала цикла: настройка чата или самый ранний день регулярного дохода. Без доходов — календарный месяц.
export function anchorDay(items) {
  const days = items.filter((i) => i.type === 'income' && !i.spread && !i.once && !i.every && i.day != null).map((i) => i.day);
  return days.length ? Math.min(...days) : null;
}

export function cycleBounds(n, anchor) {
  const t = fromDn(n);
  if (!anchor) return { start: dn(t.y, t.m, 1), end: dn(t.y, t.m + 1, 1) };
  const at = (y, m) => {
    const x = fromDn(dn(y, m, 1));
    return dn(x.y, x.m, Math.min(anchor, daysInMonth(x.y, x.m)));
  };
  const cur = at(t.y, t.m);
  return n >= cur ? { start: cur, end: at(t.y, t.m + 1) } : { start: at(t.y, t.m - 1), end: cur };
}

// Доля обязательных трат «на цикл» на дни [startDn, endDn)
export function spreadShare(items, startDn, endDn, anchor = anchorDay(items)) {
  let sum = 0;
  for (let n = startDn; n < endDn; n++) {
    const c = cycleBounds(n, anchor);
    const t = fromDn(c.start);
    const ym = ymKey(t.y, t.m);
    for (const it of items) {
      if (!it.spread || (it.once && it.once !== ym) || billSkipped(it, ym)) continue;
      if (it.formula && amountOverride(it, ym) == null) sum += it.formula.daily * transportDays(it.formula, n, n + 1) + (n === c.start ? it.formula.base : 0);
      else sum += spreadAmount(it, c) / (c.end - c.start);
    }
  }
  return round2(sum);
}

// Резерв на аренду. Деньги должны лежать на отдельном счёте к дате платежа. Недостающее закрывают будущие доходы
// до этой даты — с самого позднего (аванс целиком), остальное переводится с ближайшего дохода или прямо сейчас с карты.
const NOW_HORIZON = 35; // «перевести сейчас» считаем только для платежей ближайшего месяца, а не на весь горизонт
export function planReserve(items, reserve, todayDn, horizonDn, done = {}, step = null, startDn = todayDn - LOOKBACK) {
  if (!reserve || typeof reserve.amount !== 'number') return null;
  const occ = occurrences(items, startDn, horizonDn, { done });
  const bills = occ.filter((o) => o.type === 'bill' && isReserveBill(o.item) && !done[o.key]);
  const cap = new Map();
  const fixed = new Map(); // фиксированный взнос в резерв с этого дохода (например, аванс → 16 000)
  for (const o of occ.filter((x) => x.type === 'income' && x.dn > todayDn && !done[x.key])) {
    cap.set(o.dn, (cap.get(o.dn) ?? 0) + o.amount);
    if (o.item.toReserve != null) fixed.set(o.dn, (fixed.get(o.dn) ?? 0) + o.item.toReserve);
  }
  // По умолчанию переводим ровно столько, сколько не хватает; вверх округляем, только если шаг задан вручную
  const up = (v) => (step > 1 ? Math.ceil(v / step) * step : v);
  const alloc = new Map();
  const deadlines = [];
  let cum = 0;
  let covered = 0;
  let shortageNow = 0;
  for (const d of [...new Set(bills.map((o) => o.dn))].sort((a, b) => a - b)) {
    const here = bills.filter((o) => o.dn === d);
    const total = round2(here.reduce((s, o) => s + o.amount, 0));
    cum = round2(cum + total);
    let need = Math.max(0, round2(cum - reserve.amount - covered));
    const fundedBy = [];
    for (const t of [...cap.keys()].filter((x) => x < d).sort((a, b) => b - a)) {
      if (need <= 0) break;
      const room = cap.get(t);
      // фиксированный взнос не больше нужного (с округлением вверх); без него — всё нужное, если доход покрывает, иначе весь доход
      const take = fixed.has(t) ? Math.min(room, fixed.get(t), up(need)) : room >= need ? Math.min(room, up(need)) : room;
      if (take <= 0) continue;
      alloc.set(t, round2((alloc.get(t) ?? 0) + take));
      cap.set(t, round2(cap.get(t) - take));
      fundedBy.push({ dn: t, amount: take });
      need = Math.max(0, round2(need - take));
      covered = round2(covered + take);
    }
    // фиксированных взносов не хватило — добираем остаток из свободной части тех же доходов (до даты платежа)
    for (const t of [...cap.keys()].filter((x) => x < d).sort((a, b) => b - a)) {
      if (need <= 0) break;
      const take = Math.min(cap.get(t), need);
      if (take <= 0) continue;
      alloc.set(t, round2((alloc.get(t) ?? 0) + take));
      cap.set(t, round2(cap.get(t) - take));
      const ex = fundedBy.find((f) => f.dn === t);
      if (ex) ex.amount = round2(ex.amount + take);
      else fundedBy.push({ dn: t, amount: take });
      need = Math.max(0, round2(need - take));
      covered = round2(covered + take);
    }
    const soon = d <= todayDn + NOW_HORIZON;
    if (soon) shortageNow = round2(shortageNow + need);
    covered = round2(covered + need);
    deadlines.push({ dn: d, bills: here, total, cum, required: Math.max(0, round2(cum - reserve.amount)), fundedBy, now: soon ? need : 0 });
  }
  const transferNow = shortageNow > 0 ? up(shortageNow) : 0;
  return { have: reserve.amount, deadlines, alloc, shortageNow, transferNow };
}

// Цепочка периодов «от поступления до поступления». Для каждого считаем остаток после своих обязательных
// трат (surplus) и сколько нужно привезти из ПРЕДЫДУЩЕГО периода (need): если в периоде не хватает дохода
// на платежи, недостающее откладывается заранее — а если и предыдущему не хватает, нехватка идёт ещё раньше.
// reservedUntil: дни до этой даты уже зарезервированы целиком (остаток обязательных трат текущего цикла),
// поэтому доли трат на них в периодах не вычитаются повторно
// done: уже отмеченные наступления (деньги по ним учтены в остатке), в будущих периодах их считать нельзя
export function buildPeriods(items, fromDn, toDn, anchor = anchorDay(items), rctx = null, reservedUntil = null, done = {}, { includePaid = false } = {}) {
  const occ = occurrences(items, fromDn, toDn + 45, { done }).filter((o) => !done[o.key] || (includePaid && !done[o.key].skipped));
  const starts = [...new Set(occ.filter((o) => o.type === 'income' && o.dn >= fromDn && o.dn <= toDn).map((o) => o.dn))];
  const periods = starts.map((start) => {
    const next = occ.find((o) => o.type === 'income' && o.dn > start);
    const end = next ? next.dn : start + 30;
    const inc = occ.filter((o) => o.type === 'income' && o.dn === start);
    const incomeSum = round2(inc.reduce((s, o) => s + o.amount, 0));
    const dues = occ.filter((o) => o.type === 'bill' && o.dn >= start && o.dn < end && !(rctx && isReserveBill(o.item)));
    const dueSum = round2(dues.reduce((s, o) => s + o.amount, 0));
    const share = spreadShare(items, reservedUntil == null ? start : Math.max(start, reservedUntil), end, anchor);
    const toReserve = rctx ? rctx.alloc.get(start) ?? 0 : 0; // сколько с этого дохода уйдёт в резерв на аренду
    const surplus = round2(incomeSum - dueSum - share - toReserve);
    return { start, end, days: Math.max(1, end - start), inc, incomeSum, dues, dueSum, share, toReserve, surplus };
  });
  let carry = 0; // сколько должно прийти в СЛЕДУЮЩИЙ период из этого
  for (let i = periods.length - 1; i >= 0; i--) {
    periods[i].needNext = carry;
    periods[i].free = round2(periods[i].surplus - carry);
    periods[i].need = Math.max(0, round2(carry - periods[i].surplus)); // нужно привезти из предыдущего периода
    carry = periods[i].need;
  }
  return periods;
}

// today: { y, m, d, ts, dayStart?, monthStart? }
export function computePeriod(data, today) {
  const todayDn = dn(today.y, today.m, today.d);
  const dayStart = today.dayStart ?? new Date(today.y, today.m, today.d).getTime();
  const monthStart = today.monthStart ?? dayStart - (today.d - 1) * 86400000;
  const done = data.done ?? {};
  const bal = data.balance;
  const balDn = bal ? todayDn + Math.floor((bal.ts - dayStart) / 86400000) : null;
  const sum = (arr) => round2(arr.reduce((s, x) => s + x.amount, 0));
  const spends = data.spends ?? [];
  const spendsAfter = (ts) => spends.filter((s) => s.ts >= ts);

  const items = data.items ?? [];
  const occs = occurrences(items, todayDn - 45, todayDn + 75, { done });
  // Остаток на карте позволяет предположить, что доход получен. Платёж требует отметки.
  const reserveOn = !!data.reserve && typeof data.reserve.amount === 'number';
  const settled = (o) => !!done[o.key] || (o.type === 'income' && balDn !== null && o.dn <= balDn);
  const anchor = data.settings?.cycleAnchor ?? anchorDay(items);
  const cyc = cycleBounds(todayDn, anchor);
  const recentStart = todayDn - LOOKBACK;
  const billStart = Math.min(cyc.start, recentStart);

  // Состояние наступления для интерфейса: done / skipped — отмечено, auto — уже учтено в остатке, open — ждёт отметки
  const statusOf = (o) => (done[o.key] ? (done[o.key].skipped ? 'skipped' : 'done') : settled(o) ? 'auto' : 'open');
  const pending = occs.filter((o) => o.dn <= todayDn && o.dn >= (o.type === 'bill' ? billStart : recentStart) && !settled(o));
  const futureIncome = occs.find((o) => o.type === 'income' && o.dn > todayDn && !done[o.key]) ?? null; // доход, отмеченный заранее, уже на карте
  const dim = daysInMonth(today.y, today.m);
  const firstNextDn = dn(today.y, today.m + 1, 1);
  const periodEnd = futureIncome ? futureIncome.dn : firstNextDn; // нет известного дохода — до конца месяца
  const days = Math.max(1, periodEnd - todayDn);

  // Деньги на руках
  let now;
  if (bal) {
    now = bal.amount - sum(spendsAfter(bal.ts));
  } else {
    // Считаем по моменту подтверждения (как и траты), а не по дате события:
    // зарплата 31-го, подтверждённая 3-го, должна попасть в баланс нового месяца
    const acc = occs
      .filter((o) => done[o.key] && !done[o.key].skipped && done[o.key].ts >= monthStart)
      .reduce((s, o) => { const a = done[o.key].amount ?? o.amount; return s + (o.type === 'income' ? a : -a); }, 0);
    now = acc - sum(spendsAfter(monthStart));
  }
  now = round2(now);

  // Обязательные платежи с датой, которые нужно оплатить до следующего поступления
  const dueList = occs.filter((o) => o.type === 'bill' && !settled(o) && o.dn >= billStart && o.dn < periodEnd && !(reserveOn && isReserveBill(o.item)));
  const dueSum = sum(dueList);
  let run = now;
  const gaps = [];
  for (const o of dueList) {
    run = round2(run - o.amount);
    if (run < 0) gaps.push({ occ: o, short: round2(-run) });
  }

  // Обязательные траты «на цикл» (транспорт и т.п.): сумма задана на период между основными доходами,
  // например с 5-го до 5-го — а не на календарный месяц. Резерв = остаток суммы на оставшиеся дни цикла.
  const cycStart = fromDn(cyc.start);
  const ymCyc = ymKey(cycStart.y, cycStart.m);
  const cycleSpends = spendsAfter(dayStart - (todayDn - cyc.start) * 86400000);
  const spreadCur = items.filter((i) => i.spread && (!i.once || i.once === ymCyc) && !billSkipped(i, ymCyc)).map((i) => ({
    ...i, amount: spreadAmount(i, cyc), formula: amountOverride(i, ymCyc) == null ? i.formula : undefined,
  }));
  const spentBy = spreadCur.map(() => 0);
  const spentTodayBy = spreadCur.map(() => 0);
  let freeToday = 0;
  let spentToday = 0;
  for (const s of cycleSpends) {
    const idx = spreadTarget(s, spreadCur);
    if (idx >= 0) spentBy[idx] = round2(spentBy[idx] + s.amount);
    if (s.ts < dayStart) continue;
    spentToday = round2(spentToday + s.amount);
    if (idx >= 0) spentTodayBy[idx] = round2(spentTodayBy[idx] + s.amount);
    else freeToday = round2(freeToday + s.amount);
  }
  const daysNext = Math.max(0, periodEnd - cyc.end); // период заходит в следующий цикл (бывает, если доходов нет)
  // Под такие траты резервируется весь остаток суммы на цикл, без деления на дни периода
  const spread = spreadCur.map((i, k) => {
    const remaining = Math.max(0, round2(i.amount - spentBy[k]));
    // В лимит дня попадает только новый перерасход. Перерасход прошлых дней уже уменьшил остаток на карте.
    const spentBeforeToday = round2(spentBy[k] - spentTodayBy[k]);
    const availableToday = Math.max(0, round2(i.amount - spentBeforeToday));
    const overToday = Math.max(0, round2(spentTodayBy[k] - availableToday));
    let reserveV = remaining;
    if (i.formula) {
      // Траты до сегодняшнего дня сначала погашают ставку прошедших дней. Остаток идёт в проездной.
      const todayCovered = round2(spentTodayBy[k] - overToday);
      const { base, daily } = i.formula;
      const todayRate = daily * transportDays(i.formula, todayDn, todayDn + 1);
      const earlierRate = daily * transportDays(i.formula, cyc.start, todayDn);
      const paidBase = Math.max(0, spentBeforeToday - earlierRate) + Math.max(0, todayCovered - todayRate);
      reserveV = round2(Math.max(0, base - paidBase) + daily * transportDays(i.formula, todayDn, cyc.end) - Math.min(todayCovered, todayRate));
      // Статья закрыта кнопкой оплаты: деньги уже списаны, повторно их не откладываем
      if (remaining <= 0 && cycleSpends.some((x) => x.src === 'plan' && x.linkId === i.id)) reserveV = 0;
    }
    return { ...i, spent: spentBy[k], remaining, reserve: reserveV, overToday };
  });
  const nextReserve = daysNext > 0 ? spreadShare(items, cyc.end, periodEnd, anchor) : 0;
  const reserveTotal = round2(spread.reduce((s, i) => s + i.reserve, 0) + nextReserve);

  freeToday = round2(freeToday + spread.reduce((total, i) => total + i.overToday, 0));
  // Если в следующем периоде дохода не хватает на платежи — недостающее откладываем из текущего
  const rplan = reserveOn ? planReserve(items, data.reserve, todayDn, todayDn + 130, done, data.settings?.reserveStep, billStart) : null;
  const ahead = futureIncome ? buildPeriods(items, futureIncome.dn, futureIncome.dn + 100, anchor, rplan, cyc.end, done) : [];
  const transferNow = rplan ? rplan.transferNow : 0; // перевести на резерв с карты прямо сейчас
  const pool0 = round2(now - dueSum - reserveTotal - transferNow); // деньги на карте после обязательного до ближайшего дохода

  // Деньги на жизнь делим ровно на ВСЕ дни цикла, включая периоды после ближайшего дохода, у которых
  // доход целиком уходит на резерв и обязательные платежи (на жизнь там остаётся только остаток зарплаты)
  // Если ближайший доход уже находится внутри следующего цикла (например, зарплату
  // на его границе подтвердили заранее), считаем и дни после промежуточного аванса.
  const budgetCycleEnd = anchor && futureIncome && periodEnd > cyc.end ? cycleBounds(periodEnd, anchor).end : cyc.end;
  const inCycle = ahead.filter((p) => p.start < budgetCycleEnd);
  const nextPeriod = ahead.find((p) => p.start >= budgetCycleEnd) ?? null;
  const reserveNextPeriod = nextPeriod ? nextPeriod.need : 0; // сколько нужно привезти в следующий цикл
  const futureSurplus = round2(inCycle.reduce((sum, p) => sum + p.surplus, 0));
  const totalDays = days + inCycle.reduce((sum, p) => sum + p.days, 0);
  const total = round2(pool0 + futureSurplus - reserveNextPeriod);
  const t = total / totalDays;
  const pool = total < 0 ? total : round2(Math.min(pool0, t * days));
  const perDay = Math.max(0, round2(t));
  const dayBudget = round2((total + freeToday) / totalDays);
  const leftToday = Math.max(0, round2(dayBudget - freeToday));
  const daysAfterToday = totalDays - 1;
  // После перерасхода остаток распределяется с завтрашнего дня: сегодняшние траты уже вычтены из total.
  const afterOverspend = freeToday > Math.max(0, dayBudget) ? {
    days: daysAfterToday,
    perDay: daysAfterToday > 0 ? Math.max(0, round2(total / daysAfterToday)) : null,
  } : null;

  // Траты текущего периода (с последнего поступления)
  const lastIncome = [...occs].reverse().find((o) => o.type === 'income' && o.dn <= todayDn);
  const periodStartDn = lastIncome ? lastIncome.dn : todayDn - (today.d - 1);
  const periodStartTs = dayStart - (todayDn - periodStartDn) * 86400000;
  const periodSpends = spendsAfter(periodStartTs);
  const byCatPeriod = {};
  const byUserPeriod = {};
  for (const s of periodSpends) {
    byCatPeriod[s.cat ?? 'other'] = round2((byCatPeriod[s.cat ?? 'other'] ?? 0) + s.amount);
    if (s.by) byUserPeriod[s.by] = round2((byUserPeriod[s.by] ?? 0) + s.amount);
  }

  return {
    todayDn, days, periodEnd, nextIncome: futureIncome, noIncome: !futureIncome, occs, statusOf,
    pending, pendingIncomes: pending.filter((o) => o.type === 'income'), pendingBills: pending.filter((o) => o.type === 'bill'),
    now, hasBalance: !!bal, dueList, dueSum, gaps, spread, reserveTotal,
    rplan, transferNow, reserveOn, cycleStart: cyc.start, cycleEnd: cyc.end, anchor, nextReserve, daysNext, curReserve: round2(spread.reduce((s, i) => s + i.reserve, 0)), nextPeriod, reserveNextPeriod, pool0, pool, perDay, perWeek: round2(perDay * 7), dayBudget, leftToday, spentToday, freeToday,
    cycleDays: totalDays, cycleTotal: total, budgetThrough: todayDn + totalDays - 1, inCycle, afterOverspend,
    shortfall: pool < 0 ? round2(-pool) : 0, shortfall0: pool0 < 0 ? round2(-pool0) : 0,
    periodStartDn, byCatPeriod, byUserPeriod, spentPeriod: sum(periodSpends),
  };
}

// Подтверждение «пришло/оплачено» (или пропуск). Возвращает наступление или null.
// amount — фактическая сумма, если она отличается от плановой (коммуналка каждый раз разная)
export function confirmOccurrence(data, key, today, skipped = false, amount = null, alreadyInBalance = false) {
  const todayDn = dn(today.y, today.m, today.d);
  const found = occurrences(data.items ?? [], todayDn - 45, todayDn + 75).find((o) => o.key === key);
  if (!found || (alreadyInBalance && (skipped || !canMarkBillInBalance(data, today, found)))) return null;
  const occ = amount != null && !skipped ? { ...found, amount } : found;
  data.done = { ...(data.done ?? {}), [key]: { ts: today.ts, ...(skipped ? { skipped: true } : { amount: occ.amount, applied: null }) } };
  // чистим старые отметки, чтобы данные не росли
  for (const k of Object.keys(data.done)) if (data.done[k].ts < today.ts - 120 * 86400000) delete data.done[k];
  const fromReserve = !!data.reserve && isReserveBill(occ.item);
  let applied = null; // куда ушли деньги — нужно, чтобы отметку можно было снять
  if (!skipped && fromReserve) {
    applied = { to: 'reserve', delta: -occ.amount };
    data.reserve.amount = round2(data.reserve.amount + applied.delta);
  } else if (!skipped && !alreadyInBalance && data.balance) {
    applied = { to: 'balance', delta: occ.type === 'income' ? occ.amount : -occ.amount };
    data.balance.amount = round2(data.balance.amount + applied.delta);
  }
  if (applied) data.done[key] = { ...data.done[key], applied };
  return occ;
}

// Новый фактический остаток уже учитывает операции, проведённые до его установки.
export function accountBeforeConfirmation(data, to, ts) {
  const account = data[to];
  if (!account) return null;
  const snapshot = account.ts ?? (to === 'reserve' ? 0 : Infinity);
  return snapshot <= ts ? account : null;
}

// Снимает отметку «пришло/оплачено/не было» и возвращает деньги туда, откуда они были списаны.
export function unconfirmOccurrence(data, key, today) {
  const rec = data.done?.[key];
  if (!rec) return null;
  const rest = { ...data.done };
  delete rest[key];
  data.done = rest;
  let a = rec.applied ?? null;
  if (!Object.hasOwn(rec, 'applied') && !rec.skipped && today) {
    // отметка поставлена до появления учёта «куда ушли деньги»: определяем так же, как при подтверждении
    const todayDn = dn(today.y, today.m, today.d);
    const occ = occurrences(data.items ?? [], todayDn - 45, todayDn + 75, { includeSkipped: true }).find((o) => o.key === key);
    if (occ) {
      if (data.reserve && isReserveBill(occ.item)) a = { to: 'reserve', delta: -occ.amount };
      else if (data.balance) a = { to: 'balance', delta: occ.type === 'income' ? occ.amount : -occ.amount };
    }
  }
  const account = a && accountBeforeConfirmation(data, a.to, rec.ts);
  if (account) account.amount = round2(account.amount - a.delta);
  return { key, skipped: !!rec.skipped, applied: a };
}
