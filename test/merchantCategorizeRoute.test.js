'use strict';

// 미분류 거래를 가맹점 단위로 분류하기(#746). 프리뷰 → 확인 → 실행(ADR 0008).
//
// 못박는 것: 프리뷰는 DB 를 안 바꾼다(감사 로그 행 수 불변), 프리뷰 뒤 대상이 바뀌면
// 실행을 거부한다, 사용자가 지정한 매핑(manual)은 건너뛴다, 실행 한 번 = 실행취소 한 번.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { startTestServer } = require('./helpers/testServer');
const { canOverwrite, SOURCE_RANK } = require('../src/services/merchantCategorize');

const PORT = 21901;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
let pmId;
let uncat;
let food;
let shopping;

async function api(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

async function spend(date, merchant, amount, category_id) {
  const res = await api('POST', '/api/transactions', {
    date, amount, merchant, category_id, payment_method_id: pmId, payment_style: '일시불', memo: '비밀 메모',
  });
  assert.equal(res.status, 201, res.text);
  return res.body.id;
}

function query(sql, ...params) {
  const db = new Database(server.dbPath, { readonly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function categoryOf(id) {
  return query('SELECT category_id FROM transactions WHERE id = ?', id)[0].category_id;
}

function auditCount() {
  return query('SELECT COUNT(*) AS n FROM audit_log')[0].n;
}

before(async () => {
  server = await startTestServer({ port: PORT });
  const pms = await api('GET', '/api/payment-methods');
  pmId = (Array.isArray(pms.body) ? pms.body : pms.body.data)[0].id;
  const created = await api('POST', '/api/categories', { major_type: '미분류', name: '미분류' });
  assert.ok([200, 201].includes(created.status), created.text);
  const cats = (await api('GET', '/api/categories')).body;
  uncat = cats.find((c) => c.major_type === '미분류').id;
  food = cats.find((c) => c.name === '식비').id;
  shopping = cats.find((c) => c.name === '생활용품').id;

  await spend('2026-01-03', '테스트배달앱', 12000, uncat);
  await spend('2026-01-09', '테스트배달앱', 18000, uncat);
  await spend('2026-01-05', '테스트배달앱', 9000, shopping);
  await spend('2026-01-06', '테스트잡화점', 30000, uncat);
  await spend('2026-01-07', '테스트수동가게', 5000, uncat);
  await spend('2026-01-08', '', 4000, uncat);

  // 사용자가 손으로 지정한 매핑. 이 앱에는 아직 그것을 쓰는 화면이 없어 DB 에 직접 넣는다.
  const db = new Database(server.dbPath);
  db.prepare(`INSERT INTO merchant_category_map (merchant, category_id, source) VALUES (?, ?, 'manual')`)
    .run('테스트수동가게', shopping);
  db.prepare(`INSERT INTO merchant_category_map (merchant, category_id, source) VALUES (?, NULL, 'kakao')`)
    .run('테스트잡화점');
  db.close();
});

after(() => {
  if (server) server.stop();
});

test('출처 등급: manual 은 무엇도 덮지 못하고, llm_confirmed 는 kakao·history 를 덮는다', () => {
  assert.ok(SOURCE_RANK.manual > SOURCE_RANK.llm_confirmed);
  assert.ok(SOURCE_RANK.llm_confirmed > SOURCE_RANK.kakao);
  assert.equal(canOverwrite('manual', 'llm_confirmed'), false);
  assert.equal(canOverwrite('llm_confirmed', 'manual'), true);
  assert.equal(canOverwrite('kakao', 'llm_confirmed'), true);
  assert.equal(canOverwrite('llm_confirmed', 'kakao'), false);
  assert.equal(canOverwrite(null, 'history'), true);
});

test('미분류 목록은 가맹점별로 묶고, 이름 없는 거래는 따로 센다', async () => {
  const r = await api('GET', '/api/merchant-categories/uncategorized');
  assert.equal(r.status, 200, r.text);
  const names = r.body.merchants.map((m) => m.merchant);
  assert.deepEqual(names, ['테스트배달앱', '테스트잡화점', '테스트수동가게']);
  const app = r.body.merchants[0];
  assert.equal(app.count, 2);
  assert.equal(app.total, 30000);
  assert.deepEqual(app.sampleDates, ['2026-01-09', '2026-01-03']);
  assert.equal(r.body.merchants[2].mapping.source, 'manual');
  assert.deepEqual(r.body.withoutMerchant, { count: 1, total: 4000 });
  assert.ok(!r.text.includes('비밀'));
  const bad = await api('GET', '/api/merchant-categories/uncategorized?from=2026-13-01');
  assert.equal(bad.status, 400);
});

test('잘못된 지시는 전부 거부한다', async () => {
  for (const assignments of [
    [],
    [{ merchant: '', categoryId: food }],
    [{ merchant: '테스트배달앱', categoryId: 999999 }],
    [{ merchant: '테스트배달앱', categoryId: uncat }],
    [{ merchant: '테스트배달앱', categoryId: food, applyTo: 'everything' }],
    [{ merchant: '테스트배달앱', categoryId: food }, { merchant: '테스트배달앱', categoryId: shopping }],
  ]) {
    const r = await api('POST', '/api/merchant-categories/preview', { assignments });
    assert.equal(r.status, 400, JSON.stringify(assignments));
  }
});

test('프리뷰는 DB 를 바꾸지 않고, manual 매핑은 conflicts 로 낸다', async () => {
  const before = auditCount();
  const r = await api('POST', '/api/merchant-categories/preview', {
    assignments: [
      { merchant: '테스트배달앱', categoryId: food, applyTo: 'all_past', remember: true },
      { merchant: '테스트잡화점', categoryId: shopping, remember: true },
      { merchant: '테스트수동가게', categoryId: food, remember: true },
    ],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(auditCount(), before);
  assert.equal(r.body.count, 4);
  const app = r.body.affected.find((a) => a.merchant === '테스트배달앱');
  assert.equal(app.count, 3);
  assert.deepEqual(app.from.map((f) => [f.categoryId, f.count]).sort(), [[uncat, 2], [shopping, 1]].sort());
  assert.equal(app.rememberAction, 'insert');
  const shop = r.body.affected.find((a) => a.merchant === '테스트잡화점');
  assert.equal(shop.rememberAction, 'update');
  assert.deepEqual(shop.previousMapping, { categoryId: null, source: 'kakao' });
  assert.deepEqual(r.body.conflicts.map((c) => [c.merchant, c.reason, c.mappedCategoryId]), [['테스트수동가게', 'manual_mapping', shopping]]);
  assert.ok(r.body.preview_token);
});

test('토큰 없이, 또는 프리뷰 뒤 대상이 바뀌면 실행을 거부한다', async () => {
  const assignments = [{ merchant: '테스트잡화점', categoryId: shopping }];
  const p = await api('POST', '/api/merchant-categories/preview', { assignments });
  const none = await api('POST', '/api/merchant-categories/apply', { assignments });
  assert.equal(none.status, 428);
  const id = await spend('2026-01-10', '테스트잡화점', 1000, uncat);
  const stale = await api('POST', '/api/merchant-categories/apply', { assignments, preview_token: p.body.preview_token });
  assert.equal(stale.status, 409);
  assert.equal(categoryOf(id), uncat);
  // 다른 지시에 같은 토큰을 쓰는 것도 막힌다.
  const p2 = await api('POST', '/api/merchant-categories/preview', { assignments });
  const other = await api('POST', '/api/merchant-categories/apply', {
    assignments: [{ merchant: '테스트잡화점', categoryId: food }], preview_token: p2.body.preview_token,
  });
  assert.equal(other.status, 409);
  assert.equal(none.body.preview_required, true);
});

test('실행 한 번은 작업 하나다: manual 은 건너뛰고, 한 번의 실행취소로 전부 돌아간다', async () => {
  const assignments = [
    { merchant: '테스트배달앱', categoryId: food, applyTo: 'all_past', remember: true },
    { merchant: '테스트잡화점', categoryId: shopping, remember: true },
    { merchant: '테스트수동가게', categoryId: food, remember: true },
  ];
  const ids = query("SELECT id, category_id FROM transactions WHERE merchant IN ('테스트배달앱','테스트잡화점','테스트수동가게') ORDER BY id");
  const p = await api('POST', '/api/merchant-categories/preview', { assignments });
  const r = await api('POST', '/api/merchant-categories/apply', { assignments, preview_token: p.body.preview_token });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.updated, 5);
  assert.equal(r.body.remembered, 2);
  assert.deepEqual(r.body.skipped, [{ merchant: '테스트수동가게', reason: 'manual_mapping' }]);
  assert.ok(r.body.action_id);

  const groups = query('SELECT DISTINCT action_id FROM audit_log WHERE action_id = ?', r.body.action_id);
  assert.equal(groups.length, 1);
  const maps = query("SELECT merchant, category_id, source FROM merchant_category_map ORDER BY merchant");
  assert.deepEqual(maps, [
    { merchant: '테스트배달앱', category_id: food, source: 'llm_confirmed' },
    { merchant: '테스트수동가게', category_id: shopping, source: 'manual' },
    { merchant: '테스트잡화점', category_id: shopping, source: 'llm_confirmed' },
  ]);
  const manualTx = ids.find((x) => categoryOf(x.id) === uncat);
  assert.ok(manualTx, 'manual 매핑 가맹점 거래는 미분류 그대로');

  const undo = await api('POST', '/api/audit/undo', { action_id: r.body.action_id });
  assert.equal(undo.status, 200, undo.text);
  for (const x of ids) assert.equal(categoryOf(x.id), x.category_id);
  assert.deepEqual(
    query("SELECT merchant, category_id, source FROM merchant_category_map ORDER BY merchant"),
    [
      { merchant: '테스트수동가게', category_id: shopping, source: 'manual' },
      { merchant: '테스트잡화점', category_id: null, source: 'kakao' },
    ],
  );
});

test('바꿀 것이 없으면 작업을 남기지 않는다', async () => {
  const assignments = [{ merchant: '테스트수동가게', categoryId: food }];
  const p = await api('POST', '/api/merchant-categories/preview', { assignments });
  const before = auditCount();
  const r = await api('POST', '/api/merchant-categories/apply', { assignments, preview_token: p.body.preview_token });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.updated, 0);
  assert.equal(r.body.action_id, null);
  assert.equal(auditCount(), before);
});
