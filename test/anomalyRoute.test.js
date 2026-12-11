'use strict';

// 평소와 다른 결제 목록과 «아니다» 판정(#749).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { startTestServer } = require('./helpers/testServer');

const PORT = 21903;
const BASE = `http://127.0.0.1:${PORT}`;
let server;

async function api(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

function query(sql, ...params) {
  const db = new Database(server.dbPath, { readonly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

async function addTx(date, amount, merchant, categoryId) {
  const r = await api('POST', '/api/transactions', { date, amount, merchant, category_id: categoryId });
  assert.equal(r.status, 201, r.text);
  return r.body.id;
}

let dupIds;

before(async () => {
  server = await startTestServer({ port: PORT });
  const cats = (await api('GET', '/api/categories')).body;
  const food = cats.find((c) => c.name === '식비').id;
  const salary = cats.find((c) => c.name === '급여').id;
  for (const d of ['2026-01-05', '2026-01-12', '2026-01-19', '2026-01-26']) await addTx(d, 9000, '테스트국밥', food);
  await addTx('2026-02-03', 45000, '테스트국밥', food);
  dupIds = [await addTx('2026-02-10', 12000, '테스트분식', food), await addTx('2026-02-10', 12000, '테스트분식', food)];
  await addTx('2026-02-11', 300000, '테스트가전', food);
  // 수입은 결제가 아니라 큰 금액이어도 뜨지 않는다.
  await addTx('2026-02-25', 3000000, '테스트회사', salary);
});

after(() => {
  if (server) server.stop();
});

test('마이그레이션 036 이 판정 표를 만든다', () => {
  const cols = query('PRAGMA table_info(anomaly_dismissals)').map((c) => c.name);
  assert.deepStrictEqual(cols, ['id', 'kind', 'key', 'reason', 'dismissed_at']);
});

test('기간 안 이상 결제를 돌려주고, 기간 앞 이력은 비교에만 쓴다', async () => {
  const r = await api('GET', '/api/anomalies?from=2026-02-01&to=2026-02-28');
  assert.equal(r.status, 200, r.text);
  const kinds = r.body.data.map((a) => a.kind).sort();
  assert.deepStrictEqual(kinds, ['amount_spike', 'new_merchant_large', 'same_day_duplicate']);
  const dup = r.body.data.find((a) => a.kind === 'same_day_duplicate');
  assert.deepStrictEqual([...dup.transactionIds].sort((a, b) => a - b), [...dupIds].sort((a, b) => a - b));
  assert.ok(!r.body.data.some((a) => a.merchant === '테스트회사'), '수입은 제외');
  assert.equal(r.body.dismissedCount, 0);

  const jan = await api('GET', '/api/anomalies?from=2026-01-01&to=2026-01-31');
  assert.equal(jan.body.data.length, 0);
});

test('kinds 로 좁히고, 모르는 kind·잘못된 날짜는 400', async () => {
  const r = await api('GET', '/api/anomalies?from=2026-02-01&kinds=same_day_duplicate');
  assert.equal(r.status, 200);
  assert.deepStrictEqual(r.body.data.map((a) => a.kind), ['same_day_duplicate']);
  assert.equal((await api('GET', '/api/anomalies?kinds=fraud')).status, 400);
  assert.equal((await api('GET', '/api/anomalies?from=2026-02-30')).status, 400);
});

test('«아니다» 판정은 목록에서 빼고, 되돌리면 다시 나온다', async () => {
  const list = (await api('GET', '/api/anomalies?from=2026-02-01')).body.data;
  const target = list.find((a) => a.kind === 'new_merchant_large');

  assert.equal((await api('POST', '/api/anomalies/dismiss', { kind: 'fraud', key: target.key })).status, 400);
  assert.equal((await api('POST', '/api/anomalies/dismiss', { kind: target.kind, key: '' })).status, 400);

  const d = await api('POST', '/api/anomalies/dismiss', { kind: target.kind, key: target.key, reason: '테스트 정상' });
  assert.equal(d.status, 200, d.text);
  assert.equal(d.body.created, 1);
  const again = await api('POST', '/api/anomalies/dismiss', { kind: target.kind, key: target.key });
  assert.equal(again.body.created, 0, '같은 판정은 한 번만 남는다');

  const after1 = await api('GET', '/api/anomalies?from=2026-02-01');
  assert.ok(!after1.body.data.some((a) => a.key === target.key && a.kind === target.kind));
  assert.equal(after1.body.dismissedCount, 1);
  const all = await api('GET', '/api/anomalies?from=2026-02-01&include_dismissed=1');
  assert.equal(all.body.data.find((a) => a.key === target.key && a.kind === target.kind).dismissed, true);

  const rs = await api('POST', '/api/anomalies/restore', { kind: target.kind, key: target.key });
  assert.equal(rs.body.restored, 1);
  const after2 = await api('GET', '/api/anomalies?from=2026-02-01');
  assert.ok(after2.body.data.some((a) => a.key === target.key && a.kind === target.kind));
});

test('판정 기록은 감사 로그에 남아 되돌릴 수 있다', () => {
  const rows = query("SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'anomaly_dismissals'");
  assert.ok(rows[0].n >= 2, '판정 추가와 삭제가 감사 로그에 남는다');
});
