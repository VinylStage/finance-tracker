'use strict';

// 영수증·명세서·문자 초안 입력(#748). 미리보기 → 확인 → 저장.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { startTestServer } = require('./helpers/testServer');
const { looksLikeAccountNumber } = require('../src/services/draftImport');

const PORT = 21902;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
let food;
let pm;

async function api(method, url, body, headers = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

function query(sql, ...params) {
  const db = new Database(server.dbPath, { readonly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

const auditCount = () => query('SELECT COUNT(*) AS n FROM audit_log')[0].n;
const txCount = () => query('SELECT COUNT(*) AS n FROM transactions')[0].n;

before(async () => {
  server = await startTestServer({ port: PORT });
  food = (await api('GET', '/api/categories')).body.find((c) => c.name === '식비').id;
  const p = await api('POST', '/api/payment-methods', { name: '테스트초안카드', type: '신용' });
  assert.equal(p.status, 201, p.text);
  pm = p.body.id;
  const tx = await api('POST', '/api/transactions', {
    date: '2026-03-10', amount: 8800, merchant: '테스트분식 본점', category_id: food, payment_method_id: pm,
  });
  assert.equal(tx.status, 201, tx.text);
});

after(() => {
  if (server) server.stop();
});

test('카드·계좌번호형 숫자열을 알아본다(마스킹·구분자 포함), 휴대폰 번호는 아니다', () => {
  assert.equal(looksLikeAccountNumber('1234567890123456'), true);
  assert.equal(looksLikeAccountNumber('결제 1234-56**-****-7890'), true);
  assert.equal(looksLikeAccountNumber('계좌 110 123 456789'), true);
  assert.equal(looksLikeAccountNumber('010-1234-5678'), false);
  assert.equal(looksLikeAccountNumber('************'), false);
  assert.equal(looksLikeAccountNumber('테스트가게 2호점'), false);
});

test('잘못된 source·빈 rows·행 수 초과는 400', async () => {
  for (const body of [
    { source: 'email', rows: [{}] },
    { source: 'receipt', rows: [] },
    { source: 'receipt', rows: Array.from({ length: 201 }, () => ({})) },
  ]) {
    assert.equal((await api('POST', '/api/draft-import/preview', body)).status, 400);
  }
});

const DRAFT = {
  source: 'receipt',
  rows: [
    { date: '2026-03-11', amount: 8800, merchant: '테스트분식 본점', paymentMethodHint: '초안카드' },
    { date: '2026-03-12', amount: 300000, merchant: '테스트가전', installmentMonths: 6 },
    { date: '2026-03-12', amount: 5000, merchant: '테스트문구 1234-5678-****-9012' },
    { date: '2026-02-30', amount: 1000, merchant: '테스트잘못된날' },
    { date: '2026-03-13', amount: 4500, merchant: '테스트카페', memo: '아메리카노' },
    { date: '2026-03-13', amount: 4500, merchant: '테스트카페' },
    { date: '2026-03-09', amount: 8800, merchant: '(주)테스트분식본점' },
  ],
};

test('미리보기는 DB 를 바꾸지 않고, 중복·할부·거부를 표시한다', async () => {
  const a = auditCount();
  const t = txCount();
  const r = await api('POST', '/api/draft-import/preview', DRAFT);
  assert.equal(r.status, 200, r.text);
  assert.equal(auditCount(), a);
  assert.equal(txCount(), t);
  const [dup, inst, card, badDate, cafe, cafe2, fuzzy] = r.body.rows;
  assert.equal(fuzzy.duplicateOf.length, 1, '표기가 달라도 같은 가게·금액·하루 차이면 중복 후보');
  assert.equal(fuzzy.normalized.categoryId, null, '분류 추정은 같은 이름일 때만');
  assert.equal(dup.valid, true);
  assert.equal(dup.duplicateOf.length, 1);
  assert.equal(dup.normalized.paymentMethodId, pm);
  assert.equal(dup.normalized.categoryId, food, '같은 가맹점의 지난 분류');
  assert.equal(dup.normalized.categoryBasis, 'history');
  assert.equal(inst.kind, 'installment');
  assert.equal(card.valid, false);
  assert.match(card.errors.join(' '), /카드번호/);
  assert.equal(badDate.valid, false);
  assert.equal(cafe.duplicateInDraft, null);
  assert.equal(cafe2.duplicateInDraft, 4);
  assert.ok(r.body.preview_token);
});

test('토큰 없이·바뀐 뒤에는 저장하지 않는다. 할부·무효 행을 고르면 전부 거부', async () => {
  const p = await api('POST', '/api/draft-import/preview', DRAFT);
  const t = txCount();
  assert.equal((await api('POST', '/api/draft-import/commit', { ...DRAFT, include: [0] })).status, 428);
  for (const include of [[1], [2], [0, 3], [99]]) {
    const r = await api('POST', '/api/draft-import/commit', { ...DRAFT, include, preview_token: p.body.preview_token });
    assert.equal(r.status, 400, JSON.stringify(include));
  }
  assert.equal(txCount(), t);
  const changed = { ...DRAFT, rows: DRAFT.rows.map((x, i) => (i === 4 ? { ...x, amount: 4600 } : x)) };
  const stale = await api('POST', '/api/draft-import/commit', { ...changed, include: [4], preview_token: p.body.preview_token });
  assert.equal(stale.status, 409);
  assert.equal(txCount(), t);
});

test('MCP 로 저장하면 actor=mcp 작업 하나로 남고 되돌리기 한 번에 사라진다', async () => {
  const p = await api('POST', '/api/draft-import/preview', DRAFT);
  const t = txCount();
  const r = await api('POST', '/api/draft-import/commit', { ...DRAFT, include: [4, 5], preview_token: p.body.preview_token }, { 'X-FT-Actor': 'mcp' });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.imported, 2);
  assert.equal(txCount(), t + 2);
  const rows = query('SELECT DISTINCT actor, action_id FROM audit_log WHERE action_id = ?', r.body.action_id);
  assert.deepEqual(rows.map((x) => x.actor), ['mcp']);
  const saved = query('SELECT c.major_type FROM transactions t JOIN categories c ON c.id = t.category_id WHERE t.id = ?', r.body.transactionIds[0]);
  assert.equal(saved[0].major_type, '미분류', '분류를 모르면 미분류로');
  assert.ok(r.body.skipped.some((s) => s.idx === 1 && s.reason === 'installment'));
  const undo = await api('POST', '/api/audit/undo', { action_id: r.body.action_id });
  assert.equal(undo.status, 200, undo.text);
  assert.equal(txCount(), t);
});
