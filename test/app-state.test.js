import test from 'node:test';
import assert from 'node:assert/strict';

test('выбранный месяц загружается заново, если во время чтения сохранилась трата', async (t) => {
  globalThis.window = { Telegram: { WebApp: { initData: 'test' } } };
  globalThis.document = { body: { classList: { add() {}, remove() {} } } };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });

  const { S, act, refreshState } = await import('../public/js/state.js');
  const requests = [];
  t.mock.method(globalThis, 'fetch', (_url, { body }) => {
    const request = deferred();
    requests.push({ ...JSON.parse(body), respond: (state) => request.resolve({ ok: true, json: async () => ({ state }) }) });
    return request.promise;
  });

  const month = '2027-01';
  const previous = { spends: [], monthPlan: { ym: '2026-12' } };
  const saved = { ...previous, spends: [{ amount: 42 }] };
  const selected = { ...saved, monthPlan: { ym: month } };
  S.chatId = 1;
  S.state = previous;
  const reading = refreshState(month, () => true);
  const recording = act('spend_add', { amount: 42 }, { silent: true });

  requests[0].respond({ ...previous, monthPlan: { ym: month } });
  await new Promise(setImmediate);
  assert.equal(S.state, previous);
  requests[1].respond(saved);
  await recording;
  assert.equal(S.state, saved);

  await new Promise(setImmediate);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].planMonth, month);
  requests[2].respond(selected);
  assert.equal(await reading, true);
  assert.equal(S.state, selected);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
