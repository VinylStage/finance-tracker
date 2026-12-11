'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { startTestServer } = require('./helpers/testServer');
const { buildServer, readConfig } = require('../mcp/server');
const { createClient, resolveBaseUrl, AppDownError } = require('../mcp/client');
const { TOOLS, listTools } = require('../mcp/tools');

// MCP 브리지(ADR 0011, #739). 인수 기준을 테스트로 잠근다.

const PORT = 21978;
const BASE = `http://127.0.0.1:${PORT}`;
const MCP_DIR = path.join(__dirname, '..', 'mcp');

async function connect(serverOpts) {
  const server = buildServer(serverOpts);
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: () => client.close() };
}

// 응답 안 어디에든 그 키가 있는지 본다.
function hasKeyDeep(value, key) {
  if (Array.isArray(value)) return value.some((v) => hasKeyDeep(v, key));
  if (value && typeof value === 'object') {
    return Object.keys(value).some((k) => k === key || hasKeyDeep(value[k], key));
  }
  return false;
}

describe('A. 브리지는 DB 를 열지 않는다', () => {
  test('A-1. mcp/ 코드에 better-sqlite3·src/db import 가 없다', () => {
    for (const f of fs.readdirSync(MCP_DIR).filter((n) => n.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(MCP_DIR, f), 'utf8');
      assert.doesNotMatch(src, /require\(['"]better-sqlite3['"]\)/, `${f} 가 better-sqlite3 를 연다`);
      assert.doesNotMatch(src, /require\(['"][./]*src\/db/, `${f} 가 src/db 를 연다`);
    }
  });

  test('A-2. 루프백이 아닌 주소는 거부한다', () => {
    assert.equal(resolveBaseUrl(BASE), BASE);
    assert.equal(resolveBaseUrl(`http://localhost:${PORT}`), `http://localhost:${PORT}`);
    assert.throws(() => resolveBaseUrl(`http://192.168.0.10:${PORT}`), /이 기기/);
    assert.throws(() => resolveBaseUrl(`https://127.0.0.1:${PORT}`), /http/);
    assert.throws(() => resolveBaseUrl('not a url'), /형식/);
  });

  test('A-3. 앱이 꺼져 있으면 켜는 법을 알려 주는 에러를 낸다', async () => {
    const down = createClient({
      baseUrl: 'http://127.0.0.1:1',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    await assert.rejects(() => down.get('/api/health'), (e) => e instanceof AppDownError && /npm start/.test(e.message));
  });

  test('A-4. 앱이 꺼져 있으면 툴 호출이 isError 로 돌아온다(브리지는 죽지 않는다)', async () => {
    const down = createClient({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    const { client, close } = await connect({ config: readConfig({}), client: down });
    try {
      const res = await client.callTool({ name: 'ft_status', arguments: {} });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /npm start/);
    } finally {
      await close();
    }
  });
});

describe('B. 쓰기 게이트', () => {
  const fake = [
    { name: 'r', write: false },
    { name: 'w', write: true },
  ];

  test('B-1. 플래그가 꺼져 있으면 쓰기 툴은 목록에 없다', () => {
    assert.deepEqual(listTools({ writeEnabled: false }, fake).map((t) => t.name), ['r']);
  });

  test('B-2. FT_MCP_WRITE=1 일 때만 쓰기 툴이 오른다', () => {
    assert.equal(readConfig({}).writeEnabled, false);
    assert.equal(readConfig({ FT_MCP_WRITE: 'true' }).writeEnabled, false);
    assert.equal(readConfig({ FT_MCP_WRITE: '1' }).writeEnabled, true);
    assert.deepEqual(listTools({ writeEnabled: true }, fake).map((t) => t.name), ['r', 'w']);
  });

  test('B-3. tools/list 에 숨긴 툴은 호출도 안 된다', async () => {
    const tools = [
      { ...TOOLS[0] },
      {
        name: 'ft_fake_write', description: 'x', write: true,
        inputSchema: { type: 'object', properties: {} }, annotations: {},
        handler: async () => ({ wrote: true }),
      },
    ];
    const noop = createClient({ fetchImpl: async () => { throw new Error('down'); } });
    const { client, close } = await connect({ config: { writeEnabled: false }, client: noop, tools });
    try {
      const list = await client.listTools();
      assert.ok(!list.tools.some((t) => t.name === 'ft_fake_write'));
      const res = await client.callTool({ name: 'ft_fake_write', arguments: {} });
      assert.equal(res.isError, true);
    } finally {
      await close();
    }
  });

  test('B-4. 모든 툴이 annotation 을 갖고, 지금 툴은 전부 읽기 전용이다', () => {
    for (const t of TOOLS) {
      assert.equal(typeof t.annotations.readOnlyHint, 'boolean', t.name);
      assert.equal(typeof t.annotations.destructiveHint, 'boolean', t.name);
      assert.equal(typeof t.annotations.idempotentHint, 'boolean', t.name);
      assert.equal(t.write, false, t.name);
    }
  });
});

describe('C. 실제 앱과 붙여서', () => {
  let server;
  let mcp;

  async function api(method, url, body, headers = {}) {
    const res = await fetch(`${BASE}${url}`, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  before(async () => {
    server = await startTestServer({ port: PORT });
    try {
      const pms = await api('GET', '/api/payment-methods');
      const pm = pms.body[0].id;
      const cats = await api('GET', '/api/categories');
      const created = await api('POST', '/api/transactions', {
        date: '2026-08-04', amount: 12345, merchant: 'MCP 테스트', approval_number: '12345678',
        category_id: cats.body[0].id, payment_method_id: pm,
      });
      assert.equal(created.status, 201, created.text);
      const product = await api('POST', '/api/card-products', {
        payment_method_id: pm, issuer: '테스트카드', product_name: '테스트 상품', card_type: '신용',
      });
      assert.ok([200, 201].includes(product.status), product.text);
      mcp = await connect({ config: { baseUrl: BASE, writeEnabled: false } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('C-1. 세 툴이 목록에 있다', async () => {
    const list = await mcp.client.listTools();
    assert.deepEqual(
      list.tools.map((t) => t.name).sort(),
      ['ft_list_categories', 'ft_list_payment_methods', 'ft_status'],
    );
  });

  test('C-2. ft_status 가 서버 상태와 데이터 연도를 낸다', async () => {
    const res = await mcp.client.callTool({ name: 'ft_status', arguments: {} });
    assert.ok(!res.isError, res.content[0].text);
    const s = res.structuredContent;
    assert.equal(s.serverUp, true);
    assert.equal(s.writeEnabled, false);
    assert.equal(s.dataYears.to, '2026');
    assert.match(s.today, /^\d{4}-\d{2}-\d{2}$/);
  });

  test('C-3. 카테고리 금액은 정수와 문자열을 같이 낸다', async () => {
    const res = await mcp.client.callTool({ name: 'ft_list_categories', arguments: {} });
    const c = res.structuredContent.categories[0];
    assert.equal(typeof c.monthlyBudget.value, 'number');
    assert.match(c.monthlyBudget.formatted, /원$/);
    assert.ok('majorType' in c);
  });

  test('C-4. 결제수단에 카드 상품이 붙어 나온다', async () => {
    const res = await mcp.client.callTool({ name: 'ft_list_payment_methods', arguments: {} });
    const all = res.structuredContent.paymentMethods.flatMap((m) => m.cardProducts);
    assert.ok(all.some((p) => p.productName === '테스트 상품' && p.issuer === '테스트카드'));
  });

  test('C-5. 어떤 툴 응답에도 approval_number 가 없다', async () => {
    for (const t of TOOLS) {
      const res = await mcp.client.callTool({ name: t.name, arguments: {} });
      assert.ok(!res.isError, `${t.name}: ${res.content[0].text}`);
      assert.equal(hasKeyDeep(res.structuredContent, 'approval_number'), false, t.name);
      assert.doesNotMatch(res.content[0].text, /approval_number|12345678/, t.name);
    }
  });

  test('C-6. X-FT-Actor: mcp 로 쓴 것은 감사 로그에 mcp 로 남고 화면에서 되돌릴 수 있다', async () => {
    const cats = await api('GET', '/api/categories');
    const pms = await api('GET', '/api/payment-methods');
    const created = await api('POST', '/api/transactions', {
      date: '2026-08-05', amount: 777, merchant: 'MCP 가 쓴 거래',
      category_id: cats.body[0].id, payment_method_id: pms.body[0].id,
    }, { 'X-FT-Actor': 'mcp' });
    assert.equal(created.status, 201, created.text);

    const log = await api('GET', '/api/audit/log?actor=mcp');
    assert.equal(log.status, 200, log.text);
    const rows = log.body.data;
    assert.ok(rows.some((r) => r.actor === 'mcp' && r.table_name === 'transactions'), JSON.stringify(log.body).slice(0, 300));

    const undo = await api('POST', '/api/audit/undo', {});
    assert.equal(undo.status, 200, undo.text);
    const after = await api('GET', `/api/transactions/${created.body.id}`);
    assert.equal(after.status, 404);
  });

  test('C-7. mcp 가 아닌 X-FT-Actor 값은 무시하고 user 로 남는다', async () => {
    const cats = await api('GET', '/api/categories');
    const pms = await api('GET', '/api/payment-methods');
    const created = await api('POST', '/api/transactions', {
      date: '2026-08-06', amount: 888, merchant: '헤더 위조',
      category_id: cats.body[0].id, payment_method_id: pms.body[0].id,
    }, { 'X-FT-Actor': 'system' });
    assert.equal(created.status, 201, created.text);
    // 행 id 는 C-6 이 되돌린 뒤 재사용될 수 있다. 그래서 id 가 아니라 이 INSERT 의 내용으로 찾는다.
    const log = await api('GET', '/api/audit/log?actor=all');
    const insert = log.body.data.find((r) => r.op === 'INSERT' && r.table_name === 'transactions'
      && String(r.after_json).includes('헤더 위조'));
    assert.ok(insert, '감사 로그에 INSERT 가 없다');
    assert.equal(insert.actor, 'user');
  });
});
