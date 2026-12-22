'use strict';

// #840: 시작일이 빈 규칙을 고칠 때, 본문에 시작일이 없으면 빈 채로 둔다.
// 예전에는 오늘로 채워져 «오늘 시작한 규칙» 이 됐다.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const { startTestServer } = require('./helpers/testServer');
const { localToday } = require('../src/services/recurringCatchup');

const PORT = 21840;
const API = `http://127.0.0.1:${PORT}/api`;
let server;
let cats;

async function put(id, body) {
  const res = await fetch(`${API}/recurring-rules/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function withDb(fn) {
  const db = new Database(server.dbPath);
  try { return fn(db); } finally { db.close(); }
}

function insertRule(o = {}) {
  const r = { freq: 'monthly', interval: 1, starts_on: null, ...o };
  return withDb((db) => db.prepare(`
    INSERT INTO recurring_rules (category_id, merchant, amount, day_of_month, freq, interval, starts_on, is_active)
    VALUES (?, '시작일없는규칙', 1000, 7, ?, ?, ?, 1)
  `).run(cats[0].id, r.freq, r.interval, r.starts_on).lastInsertRowid);
}

const read = (id) => withDb((db) => db.prepare('SELECT * FROM recurring_rules WHERE id=?').get(id));
const full = (o = {}) => ({ category_id: cats[0].id, merchant: '시작일없는규칙', amount: 1000, day_of_month: 7, ...o });

before(async () => {
  server = await startTestServer({ port: PORT });
  const body = await (await fetch(`${API}/categories`)).json();
  cats = Array.isArray(body) ? body : body.data;
});

after(() => { if (server) server.stop(); });

test('본문에 starts_on 이 없으면 빈 시작일을 그대로 둔다', async () => {
  const id = insertRule();
  const res = await put(id, full({ category_id: cats[1].id }));
  assert.strictEqual(res.status, 200);
  assert.strictEqual(read(id).category_id, cats[1].id);
  assert.strictEqual(read(id).starts_on, null);
});

test('starts_on: null 을 보내도 빈 시작일을 그대로 둔다', async () => {
  const id = insertRule();
  assert.strictEqual((await put(id, full({ starts_on: null, ends_on: '2030-12-31' }))).status, 200);
  assert.strictEqual(read(id).starts_on, null);
  assert.strictEqual(read(id).ends_on, '2030-12-31');
});

test('시작일을 보내면 그 값으로 정한다', async () => {
  const id = insertRule();
  const today = localToday();
  assert.strictEqual((await put(id, full({ starts_on: today }))).status, 200);
  assert.strictEqual(read(id).starts_on, today);
});

test('이미 정한 시작일은 null 을 보내도 지워지지 않는다', async () => {
  const id = insertRule({ starts_on: '2026-02-01' });
  assert.strictEqual((await put(id, full({ starts_on: null }))).status, 200);
  assert.strictEqual(read(id).starts_on, '2026-02-01');
});

test('빈 문자열은 여전히 400', async () => {
  const id = insertRule();
  const res = await put(id, full({ starts_on: '' }));
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error, 'starts_on must be YYYY-MM-DD');
});

test('매일로 바꾸면 기존 일자를 잇는다', async () => {
  const id = insertRule();
  assert.strictEqual((await put(id, full({ freq: 'daily', day_of_month: null }))).status, 200);
  assert.strictEqual(read(id).freq, 'daily');
  assert.strictEqual(read(id).day_of_month, 7);
  assert.strictEqual(read(id).starts_on, null);
});

test('간격을 2 이상으로 바꾸려면 시작일이 있어야 한다', async () => {
  const id = insertRule();
  const res = await put(id, full({ interval: 2 }));
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error, 'starts_on is required when interval is 2 or more');
  assert.strictEqual(read(id).interval, 1);
  assert.strictEqual((await put(id, full({ interval: 2, starts_on: localToday() }))).status, 200);
  assert.strictEqual(read(id).interval, 2);
});

test('이미 간격이 2 인 규칙의 금액만 고치는 것은 된다', async () => {
  const id = insertRule({ interval: 2 });
  assert.strictEqual((await put(id, full({ amount: 2000 }))).status, 200);
  assert.strictEqual(read(id).amount, 2000);
  assert.strictEqual(read(id).starts_on, null);
  assert.strictEqual((await put(id, full({ freq: 'daily' }))).status, 400);
});
