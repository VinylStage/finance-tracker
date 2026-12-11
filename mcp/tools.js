'use strict';
const { won } = require('./format');

// 툴 정의(ADR 0011).
//
// - 응답은 툴마다 필드를 골라 만든다. API 응답을 그대로 넘기지 않는다.
//   승인번호(approval_number) 같은 필드가 신뢰 경계 밖으로 새지 않게 하려는 것이다.
// - write: true 인 툴은 FT_MCP_WRITE=1 일 때만 목록에 오른다. 이 이슈에는 아직
//   쓰기 툴이 없지만, 게이트는 지금 만들어 둔다.

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function projectCategory(c) {
  return {
    id: c.id,
    name: c.name,
    majorType: c.major_type,
    monthlyBudget: won(c.monthly_budget),
    isActive: c.is_active === 1,
  };
}

function projectCardProduct(p) {
  return { id: p.id, issuer: p.issuer, productName: p.product_name };
}

function projectPaymentMethod(m, products) {
  return {
    id: m.id,
    name: m.name,
    type: m.type,
    cardProducts: products.filter((p) => p.payment_method_id === m.id).map(projectCardProduct),
  };
}

const TOOLS = [
  {
    name: 'ft_status',
    title: '가계부 앱 상태',
    description: '가계부 앱이 켜져 있는지, 쓰기가 열려 있는지, 서버 시각과 거래가 있는 연도를 알려 준다. 오늘(today) 이후 연도의 거래는 앞으로 청구될 할부 회차다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    write: false,
    async handler(client, _args, ctx) {
      const health = await client.get('/api/health');
      const years = await client.get('/api/transactions/years');
      const list = (years && years.data) || [];
      return {
        serverUp: Boolean(health && health.ok),
        asOf: health && health.ts,
        // 할부 회차는 미래 날짜 거래로 저장된다. dataYears.to 가 올해보다 크면 그 뒤는 예정분이다.
        // asOf 는 UTC 라 한국 시각 0~9시에 날짜가 하루 밀린다. 같은 기기의 로컬 날짜를 쓴다.
        today: new Date().toLocaleDateString('sv-SE'),
        writeEnabled: ctx.writeEnabled,
        dataYears: { from: list.length ? list[list.length - 1] : null, to: list.length ? list[0] : null },
      };
    },
  },
  {
    name: 'ft_list_categories',
    title: '카테고리 목록',
    description: '가계부 카테고리(대분류·이름·월 예산)를 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: { includeInactive: { type: 'boolean', description: '꺼 둔 카테고리도 포함' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const q = args && args.includeInactive ? '?include_inactive=1' : '';
      const rows = await client.get(`/api/categories${q}`);
      return { categories: (rows || []).map(projectCategory) };
    },
  },
  {
    name: 'ft_list_payment_methods',
    title: '결제수단 목록',
    description: '결제수단(카드·계좌 등)과 각 카드에 연결된 카드 상품(카드사·상품명)을 돌려준다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    write: false,
    async handler(client) {
      const methods = await client.get('/api/payment-methods');
      const products = await client.get('/api/card-products');
      const list = (products && products.data) || [];
      return { paymentMethods: (methods || []).map((m) => projectPaymentMethod(m, list)) };
    },
  },
];

function listTools({ writeEnabled }, tools = TOOLS) {
  return tools.filter((t) => writeEnabled || !t.write);
}

module.exports = { TOOLS, listTools, projectCategory, projectPaymentMethod };
