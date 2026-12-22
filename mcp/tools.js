'use strict';
const { won } = require('./format');
const { summarizeBenefit } = require('./benefitSummary');
const { resolvePeriodText } = require('./period');
const { scoreCategories, scoreMerchants } = require('./resolve');
const rec = require('./recommend');
const budgetLib = require('./budget');

// 툴 정의(ADR 0011).
//
// - 응답은 툴마다 필드를 골라 만든다. API 응답을 그대로 넘기지 않는다.
//   승인번호(approval_number) 같은 필드가 신뢰 경계 밖으로 새지 않게 하려는 것이다.
// - write: true 인 툴은 FT_MCP_WRITE=1 일 때만 목록에 오른다. 쓰기 툴 목록은
//   test/mcpBridge.test.js B-4 가 고정한다.
// - 계산만 하는 POST(할부 청구 미리보기)는 쓰기가 아니다. DB 를 바꾸지 않으므로
//   write: false 로 두고 플래그 없이 허용한다(#743).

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

function projectBasis(b) {
  if (!b) return null;
  return {
    policyType: b.policy_type,
    annualRate: b.annual_rate,
    freeFromSequence: b.free_from_sequence,
    source: b.source,
    reason: b.reason,
  };
}

function projectInstallment(r) {
  return {
    id: r.id,
    merchant: r.merchant,
    purchaseDate: r.purchase_date,
    paymentMethod: r.payment_method_name || null,
    status: r.status,
    totalAmount: won(r.total_amount),
    months: r.months,
    billedMonths: r.billed_months,
    remainingMonths: r.remaining_months,
    monthlyAmount: won(r.monthly_amount),
    feePerMonth: won(r.fee_per_month),
    startBillingMonth: r.start_billing_month,
    billingEndsOn: r.billing_ends_on,
    paidOffOn: r.paid_off_on || null,
    basis: projectBasis(r.basis),
  };
}

function projectRevolving(r) {
  return {
    month: r.month,
    paymentMethod: r.payment_method_name || null,
    carriedBalance: won(r.carried_balance),
    newCharge: won(r.new_charge),
    paidAmount: won(r.paid_amount),
    interest: won(r.interest),
    nextCarriedBalance: won(r.next_carried_balance),
  };
}

// 메모(memo)는 내보내지 않는다. 계좌번호 같은 것을 적어 두는 칸이라 신뢰 경계 밖으로 내지 않는다.
function projectDebt(d) {
  const line = d.credit_line;
  return {
    id: d.id,
    name: d.name,
    type: d.type,
    loanType: d.loan_type,
    balance: won(d.balance),
    annualRate: d.annual_rate,
    monthlyInterestApprox: won(d.monthly_interest),
    interestDay: d.interest_day ?? null,
    creditLine: line ? {
      limit: won(line.credit_limit),
      used: won(line.used),
      available: won(line.available),
      overLimit: line.over_limit,
    } : null,
  };
}

function projectSavings(s) {
  return {
    id: s.id,
    name: s.name,
    status: s.status,
    monthlyContribution: won(s.monthly_contribution),
    startDate: s.start_date,
    maturityDate: s.maturity_date || null,
    expectedPayout: s.expected_payout === null || s.expected_payout === undefined ? null : won(s.expected_payout),
    category: s.category_name || null,
  };
}

// 반복 규칙 한 줄(#744). 메모는 싣지 않는다.
//
// 월 환산(monthlyEquivalent): monthly 는 금액 ÷ interval, yearly 는 금액 ÷ (12 × interval),
// daily 는 금액 × 365 ÷ 12 ÷ interval(한 달 평균 30.42일). 원 단위로 반올림한다.
function monthlyEquivalent(r) {
  const amount = Number(r.amount) || 0;
  const interval = Number(r.interval) > 0 ? Number(r.interval) : 1;
  if (r.freq === 'yearly') return Math.round(amount / (12 * interval));
  if (r.freq === 'daily') return Math.round((amount * 365) / 12 / interval);
  return Math.round(amount / interval);
}

// 반복 규칙 합계는 수입·저축을 지출과 나눈다. 한 숫자로 더하면 월급이 «고정비» 에 섞인다.
const NOT_SPENDING = ['수입', '저축'];

function splitTotals(rules, amountOf) {
  const byMajorType = {};
  for (const r of rules) {
    const k = r.majorType || '미분류';
    byMajorType[k] = (byMajorType[k] || 0) + amountOf(r);
  }
  const sum = (pred) => rules.filter(pred).reduce((s, r) => s + amountOf(r), 0);
  return {
    spending: won(sum((r) => !NOT_SPENDING.includes(r.majorType))),
    savings: won(sum((r) => r.majorType === '저축')),
    income: won(sum((r) => r.majorType === '수입')),
    byMajorType: Object.fromEntries(Object.entries(byMajorType).map(([k, v]) => [k, won(v)])),
  };
}

// 이름이 같거나 서로 포함 관계인 규칙. 앱의 후보 제외는 이름이 똑같을 때만 되므로(«영상» vs «영상 구독»)
// 이미 있는 규칙을 다시 등록하는 이중 계산을 여기서 알린다.
function compactName(s) {
  return String(s || '').toLowerCase().replace(/[\s()[\]{}.,·_\-]/g, '');
}

function similarRulesFor(merchant, rules) {
  const m = compactName(merchant);
  if (m.length < 2) return [];
  return rules
    .filter((r) => {
      const n = compactName(r.merchant);
      return n.length >= 2 && (n.includes(m) || m.includes(n));
    })
    .map((r) => ({ ruleId: r.id, merchant: r.merchant, isActive: r.is_active === undefined ? true : r.is_active === 1 }));
}

function projectRule(r) {
  return {
    id: r.id,
    merchant: r.merchant,
    amount: won(r.amount),
    freq: r.freq || 'monthly',
    interval: r.interval || 1,
    dayOfMonth: r.day_of_month,
    monthOfYear: r.month_of_year || null,
    startsOn: r.starts_on || null,
    endsOn: r.ends_on || null,
    isActive: r.is_active === undefined ? true : r.is_active === 1,
    category: r.category_name || null,
    categoryId: r.category_id,
    majorType: r.major_type || null,
    paymentMethod: r.payment_method_name || null,
    paymentMethodId: r.payment_method_id || null,
    monthlyEquivalent: won(monthlyEquivalent(r)),
  };
}

const YMD = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const YM = { type: 'string', pattern: '^\\d{4}-\\d{2}$' };
const ID = { type: 'integer', minimum: 1 };

// 집계 기준(#740). 카드 명세서 합계와 다른 이유를 LLM 이 설명할 수 있게 응답에 싣는다.
const EXPENSE_BASIS = '지출 = 수입이 아닌 카테고리의 거래 합. 결제방식이 할부·리볼빙인 거래와 부채 이자 파생 거래는 뺀다. '
  + '할부 회차 청구액은 ft_installments 의 thisMonthTotal 로 따로 본다. 그래서 카드 명세서 합계와 다를 수 있다. '
  + '수입 = 대분류가 수입인 카테고리의 거래 합.';
const BUDGET_BASIS = '사용액 = 그 달 그 카테고리 거래 전부의 합(할부 회차·부채 이자 파생 거래 포함). 대시보드 예산 막대와 같은 기준이다.';
const SEARCH_LIMIT_MAX = 100;

// period-comparison 의 period 는 «차트 단위» 다. 비교 구간은 한 단계 위다 —
// daily 는 이번 달 vs 지난달(일별 차트), monthly 는 올해 vs 작년(월별 차트).
// LLM 이 «이번 달 vs 지난달» 을 보려고 monthly 를 부르면 연간 비교를 받으므로,
// 툴은 비교 구간 이름으로 받고 여기서 바꾼다.
const COMPARE_SPANS = { week: 'weekly', month: 'daily', year: 'monthly', fiveYears: 'yearly' };

function generatedAt() {
  return new Date().toISOString();
}

function query(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    p.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  const q = p.toString();
  return q ? `?${q}` : '';
}

// 검색 필터 입력(카멜) → API 쿼리(스네이크).
function filterQuery(args = {}) {
  return {
    from: args.from,
    to: args.to,
    category_id: args.categoryIds,
    merchant: args.merchant,
    memo: args.memo,
    min_amount: args.minAmount,
    max_amount: args.maxAmount,
    payment_method_id: args.paymentMethodId,
  };
}

// 메모(memo)는 내보내지 않는다. 사람이 자유롭게 적는 칸이라 무엇이 들어 있는지 모른다.
function projectTransaction(t) {
  return {
    id: t.id,
    date: t.date,
    amount: won(t.amount),
    merchant: t.merchant,
    category: t.category_name || null,
    majorType: t.major_type || null,
    paymentMethod: t.payment_method_name || null,
    paymentStyle: t.payment_style,
    origin: t.origin || 'manual',
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

const FILTER_PROPS = {
  categoryIds: { type: 'array', items: ID, description: 'ft_list_categories 의 id 목록' },
  merchant: { type: 'string', description: '가맹점 이름 일부' },
  memo: { type: 'string', description: '메모 일부' },
  minAmount: { type: 'integer' },
  maxAmount: { type: 'integer' },
  paymentMethodId: ID,
};

// ── 카드 전략(#742) ──
// 전월실적은 달력월, 청구는 결제일·마감일 기준이다(#398). 섞으면 판정이 뒤집힌다.
const PERIOD_NOTE = '전월실적 기간은 전월 1일~말일(달력월)이다. 카드값이 청구되는 기간(결제일·마감일 기준)과 다르므로 섞지 않는다.';
const THRESHOLD_ASSUMPTION = '전월실적은 카드사가 실적에서 빼는 결제(세금·공과금·상품권 등)를 반영하지 못해 실제보다 크게 잡힐 수 있다.';
const CARD_TX_LIMIT = 100;
const MISSED_TOP = 20;
const COMPARISON_REASONS = {
  'single-card': '비교할 활성 카드가 2장 미만이다.',
  'no-eligible-transactions': '기간 안에 비교할 결제가 없다.',
  'card-product-unknown': '기간 안의 카드 결제가 어느 카드 상품인지 정해지지 않았다.',
};

function nextMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

function projectPeriod(p) {
  return p ? { from: p.start, to: p.end } : null;
}

function projectTier(t) {
  if (!t) return null;
  return {
    id: t.id ?? null,
    label: t.label ?? null,
    minSpend: won(t.min_spend),
    rate: t.rate ?? null,
    monthlyCap: t.monthly_cap === null || t.monthly_cap === undefined ? null : won(t.monthly_cap),
  };
}

function projectThreshold(r) {
  return {
    cardProductId: r.cardProductId,
    issuer: r.issuer,
    productName: r.productName,
    isActive: Boolean(r.isActive),
    spend: won(r.spend),
    countedTransactions: r.counted,
    excludedCounts: r.excluded || null,
    required: r.threshold === null || r.threshold === undefined ? null : won(r.threshold),
    met: Boolean(r.met),
    remainingToMeet: won(r.met ? 0 : r.shortfall),
    tier: projectTier(r.tier),
    nextTier: projectTier(r.nextTier),
    toNextTier: won(r.toNextTier),
    estimated: r.estimated !== false,
  };
}

// 카드 1장이면 «이게 최선» 이라고 말할 근거가 없다. 동률·0원도 고르지 않는다.
function recommendationOf(cards, comparable) {
  if (!comparable) {
    return { recommendation: null, recommendationNote: '비교할 활성 카드가 2장 미만이라 어느 카드가 낫다고 말할 수 없다.' };
  }
  const [first, second] = cards;
  if (!first || first.benefit.value <= 0) {
    return { recommendation: null, recommendationNote: '어느 카드도 이 결제에 혜택이 없다고 추정된다.' };
  }
  if (second && second.benefit.value === first.benefit.value) {
    return { recommendation: null, recommendationNote: '혜택이 가장 큰 카드가 둘 이상이라 하나를 고르지 않는다.' };
  }
  return {
    recommendation: { cardProductId: first.cardProductId, card: `${first.issuer} ${first.productName}`, benefit: first.benefit },
    recommendationNote: '추정 혜택이 가장 큰 카드다. 한도·실적 추정이 틀리면 순위가 바뀔 수 있다.',
  };
}

// ── 자연어 해석(#745) ──
// 오늘은 이 프로세스의 로컬 날짜다. 브리지는 루프백으로만 붙으므로 앱과 같은 기기다.
function localToday() {
  return new Date().toLocaleDateString('sv-SE');
}

const MERCHANT_POOL = 5000;
const MATCHED_MERCHANTS_MAX = 20;

async function resolveCategory(client, text) {
  const cats = ((await client.get('/api/categories')) || []);
  // 그 말이 들어간 가맹점의 거래가 어느 분류였나. 전 기간 지출 기준이다.
  let hits = [];
  if (String(text).trim().length >= 2) {
    const res = await client.get(`/api/transactions/summary/spending${query({
      from: '2000-01-01', to: localToday(), merchant: String(text).trim(), group_by: 'category',
    })}`);
    const byName = new Map(cats.map((c) => [c.name, c.id]));
    hits = ((res && res.groups) || [])
      .filter((g) => byName.has(g.key))
      .map((g) => ({ categoryId: byName.get(g.key), merchant: String(text).trim(), count: g.count }));
  }
  const r = scoreCategories(text, cats, hits);
  return {
    text,
    ambiguous: r.ambiguous,
    candidates: r.candidates.map((c) => ({ ...c, score: round2(c.score) })),
    note: r.ambiguous ? '하나로 정하지 않았다. 사용자에게 어느 분류인지 묻거나 후보를 보여 준다.' : '점수가 가장 높은 후보가 뚜렷하다. 그래도 답할 때 어느 분류로 봤는지 말한다.',
  };
}

async function resolveMerchant(client, text) {
  const res = await client.get(`/api/transactions/suggest/merchants?limit=${MERCHANT_POOL}`);
  const r = scoreMerchants(text, (res && res.data) || []);
  return { text, term: r.term, terms: r.terms, ambiguous: r.ambiguous, candidates: r.candidates };
}

// ── 대화형 카드 추천(#747) ──
const PAYMENT_STYLES = ['일시불', '할부', '리볼빙'];

// 가맹점 분류 지시(#746). preview 와 apply 가 같은 모양을 받는다.
const CATEGORIZE_ASSIGNMENTS = {
  type: 'array',
  minItems: 1,
  maxItems: 200,
  items: {
    type: 'object',
    properties: {
      merchant: { type: 'string', minLength: 1, description: 'ft_list_uncategorized 의 merchant 그대로' },
      categoryId: { ...ID, description: 'ft_list_categories 의 id(미분류 제외)' },
      applyTo: { type: 'string', enum: ['uncategorized', 'all_past'], description: '기본 uncategorized' },
      remember: { type: 'boolean', description: '다음부터 쓸 매핑으로 기억(llm_confirmed)' },
    },
    required: ['merchant', 'categoryId'],
    additionalProperties: false,
  },
};

// 영수증·명세서·문자 초안(#748). 카드번호·승인번호·계좌번호 필드는 일부러 없다.
const DRAFT_SOURCE = { type: 'string', enum: ['receipt', 'statement', 'sms', 'other'] };
const DRAFT_ROWS = {
  type: 'array',
  minItems: 1,
  maxItems: 200,
  items: {
    type: 'object',
    properties: {
      date: { ...YMD, description: '결제일' },
      amount: { type: 'integer', description: '원. 환불은 음수' },
      merchant: { type: 'string', minLength: 1, maxLength: 100, description: '가맹점 이름만. 카드번호·계좌번호는 넣지 않는다' },
      paymentMethodId: { ...ID, description: 'ft_list_payment_methods 의 id' },
      paymentMethodHint: { type: 'string', maxLength: 50, description: 'id 를 모를 때 결제수단 이름 일부(예: 카드사 이름)' },
      categoryId: { ...ID, description: '모르면 비운다 — 같은 가맹점의 지난 분류를 쓰거나 미분류로 저장' },
      installmentMonths: { type: 'integer', minimum: 1, maximum: 60, description: '2 이상이면 할부(거래로 저장하지 않음)' },
      memo: { type: 'string', maxLength: 200 },
    },
    required: ['date', 'amount', 'merchant'],
    additionalProperties: false,
  },
};

async function estimateRows(client, p) {
  const res = await client.get(`/api/card-strategy/estimate${query({
    amount: p.amount,
    category_id: p.categoryId === null ? undefined : p.categoryId,
    merchant: p.merchant || undefined,
    payment_style: p.paymentStyle,
    is_overseas: p.isOverseas ? '1' : '0',
    asOf: p.asOf,
  })}`);
  return { rows: (res && res.data) || [], comparable: Boolean(res && res.comparable), asOf: res && res.asOf };
}

function simpleThreshold(r) {
  if (!r) return null;
  return {
    spend: r.spend,
    required: r.threshold,
    met: Boolean(r.met),
    shortfall: r.met ? 0 : r.shortfall,
    period: r.period ? { from: r.period.start, to: r.period.end } : null,
    tier: r.tier || null,
    nextTier: r.nextTier || null,
    toNextTier: r.toNextTier ?? 0,
  };
}

// 적용된 혜택 줄만 문장으로 푼다. 카드마다 혜택 목록·구간을 한 번씩 읽는다.
async function ruleTexts(client, rows) {
  const out = new Map();
  const cards = [...new Set(rows.filter((r) => r.applied).map((r) => r.cardProductId))];
  for (const id of cards) {
    const [tiersRes, benefitsRes] = await Promise.all([
      client.get(`/api/card-strategy/tiers/${id}`),
      client.get(`/api/card-benefits${query({ card_product_id: id })}`),
    ]);
    const tiers = (tiersRes && tiersRes.data) || [];
    for (const b of (benefitsRes && benefitsRes.data) || []) out.set(b.id, summarizeBenefit(b, tiers).summary);
  }
  return out;
}

function rankingOf(rows, thresholdById, texts, benefitMonth) {
  return rows.map((r, i) => {
    const e = rec.explainCard(r, simpleThreshold(thresholdById.get(r.cardProductId)), texts, benefitMonth);
    return {
      rank: i + 1,
      cardProductId: r.cardProductId,
      card: `${r.issuer} ${r.productName}`,
      issuer: r.issuer,
      productName: r.productName,
      benefit: won(r.benefit),
      estimatedBenefit: won(r.benefit),
      appliedRule: e.appliedRule,
      thresholdStatus: e.thresholdStatus,
      reason: e.reason,
      caveats: e.caveats,
    };
  });
}

// 이상 결제(#749). 근거의 금액 필드만 won() 으로 바꾼다. 비율·횟수는 숫자 그대로 둔다.
const ANOMALY_KINDS = ['amount_spike', 'new_merchant_large', 'price_change', 'same_day_duplicate'];
const ANOMALY_MONEY = ['median', 'thisAmount', 'threshold', 'before', 'after', 'amount'];
const ANOMALY_DUPLICATES_MAX = 20;

function projectAnomaly(a) {
  const evidence = {};
  for (const [k, v] of Object.entries(a.evidence || {})) evidence[k] = ANOMALY_MONEY.includes(k) ? won(v) : v;
  return {
    kind: a.kind,
    key: a.key,
    transactionIds: a.transactionIds,
    merchant: a.merchant,
    date: a.date,
    severity: a.severity,
    explanation: a.explanation,
    evidence,
    dismissed: Boolean(a.dismissed),
  };
}

// 할부 중복 후보. 메모·승인번호는 내보내지 않는다.
function projectInstallmentDuplicate(c) {
  const t = c.transaction || {};
  return {
    transactionId: t.id,
    date: t.date,
    amount: won(t.amount),
    merchant: t.merchant,
    confidence: c.confidence,
    installmentId: c.installment_id,
    matchedOn: c.matched_on,
    daysApart: c.days_apart,
  };
}

// ── 거래·카테고리 쓰기(#741) ──
// 전부 기존 라우트를 거친다. 파생 거래 잠금·검증은 라우트가 하고, 여기서 다시 하지 않는다.
// 다만 지운(비활성) 카테고리·결제수단으로 새 거래가 만들어지는 구멍(#677)을 이 경로로
// 넓히지 않도록, 쓰기 전에 활성 목록에 있는지 확인한다.
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const UNDO_HINT = '되돌리려면 ft_undo 에 이 actionId 를 넣는다. 화면의 설정 > 변경 이력에서도 되돌릴 수 있다.';
const UNDOABLE_LIMIT = 20;

async function assertActiveRefs(client, { categoryId, paymentMethodId }) {
  if (categoryId !== undefined && categoryId !== null) {
    const cats = (await client.get('/api/categories')) || [];
    if (!cats.some((c) => c.id === Number(categoryId))) {
      throw new Error(`카테고리 ${categoryId} 는 없거나 지운 카테고리다. ft_list_categories 로 활성 카테고리를 고른다.`);
    }
  }
  if (paymentMethodId !== undefined && paymentMethodId !== null) {
    const pms = (await client.get('/api/payment-methods')) || [];
    if (!pms.some((p) => p.id === Number(paymentMethodId))) {
      throw new Error(`결제수단 ${paymentMethodId} 는 없거나 지운 결제수단이다. ft_list_payment_methods 로 활성 결제수단을 고른다.`);
    }
  }
}

// 방금 MCP 로 쓴 행의 작업 id. 감사 로그에서 그 표·행의 가장 최근 mcp 기록을 찾는다.
async function lastActionId(client, table, rowId) {
  const res = await client.get('/api/audit/log?actor=mcp&limit=50');
  const hit = ((res && res.data) || []).find((e) => e.table_name === table && Number(e.row_id) === Number(rowId));
  return hit ? hit.action_id : null;
}

// 메모·승인번호는 내보내지 않는다(ADR 0011).
function projectTxForWrite(t) {
  if (!t) return null;
  return {
    id: t.id,
    date: t.date,
    amount: won(t.amount),
    merchant: t.merchant || null,
    categoryId: t.category_id,
    category: t.category_name || null,
    paymentMethodId: t.payment_method_id ?? null,
    paymentMethod: t.payment_method_name || null,
    cardProductId: t.card_product_id ?? null,
    paymentStyle: t.payment_style || null,
    isOverseas: Boolean(t.is_overseas),
    origin: t.origin || null,
  };
}

function txBody(t) {
  return {
    date: t.date,
    category_id: t.category_id,
    amount: t.amount,
    payment_method_id: t.payment_method_id ?? null,
    card_product_id: t.card_product_id ?? null,
    payment_style: t.payment_style || '일시불',
    merchant: t.merchant ?? null,
    memo: t.memo ?? null,
    is_overseas: t.is_overseas ? 1 : 0,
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
  {
    name: 'ft_installments',
    title: '할부 목록',
    description: '카드 할부마다 남은 회차·월 청구액·수수료와 이번 달 청구될 할부 합계를 돌려준다. 진행/완료는 저장값이 아니라 오늘 날짜로 계산한 값이며, 조회는 데이터를 바꾸지 않는다.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['진행중', '완료'], description: '이 상태만' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const q = args && args.status ? `?status=${encodeURIComponent(args.status)}` : '';
      const res = await client.get(`/api/installments${q}`);
      return {
        thisMonthTotal: won(res && res.this_month_total),
        installments: ((res && res.data) || []).map(projectInstallment),
      };
    },
  },
  {
    name: 'ft_installment_billing_estimate',
    title: '할부 청구 미리보기',
    description: '저장하지 않은 할부의 회차별 청구액(원금·수수료)을 계산한다. 결제수단을 주면 그 카드의 할부 정책을 쓰고, 없으면 수수료 없이 나눈다. 데이터를 바꾸지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        totalAmount: { type: 'integer', minimum: 1, description: '할부 총액(원)' },
        months: { type: 'integer', minimum: 2, maximum: 120 },
        startBillingMonth: { ...YM, description: '첫 청구월 YYYY-MM' },
        paymentMethodId: { ...ID, description: 'ft_list_payment_methods 의 id' },
        purchaseDate: { ...YMD, description: '구매일. 정책을 고르는 기준. 없으면 오늘' },
        categoryId: ID,
      },
      required: ['totalAmount', 'months', 'startBillingMonth'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.post('/api/installments/billing-estimate', {
        total_amount: args.totalAmount,
        months: args.months,
        start_billing_month: args.startBillingMonth,
        payment_method_id: args.paymentMethodId,
        purchase_date: args.purchaseDate,
        category_id: args.categoryId,
      });
      const d = (res && res.data) || {};
      return {
        rows: (d.rows || []).map((r) => ({
          sequence: r.sequence,
          billingMonth: r.billing_month,
          principal: won(r.principal),
          interest: won(r.interest),
          total: won(r.total),
          remainingPrincipal: won(r.remaining_principal),
        })),
        totals: d.totals ? {
          principal: won(d.totals.principal),
          interest: won(d.totals.interest),
          total: won(d.totals.total),
        } : null,
        basis: projectBasis(d.basis),
      };
    },
  },
  {
    name: 'ft_revolving',
    title: '리볼빙 이력',
    description: '카드 리볼빙(일부결제금액이월)의 월별 이월 잔액·청구·결제·수수료와 현재 이월 잔액을 돌려준다. 수수료는 사용자가 청구서를 보고 적은 값이다.',
    inputSchema: {
      type: 'object',
      properties: {
        paymentMethodId: ID,
        from: { ...YM, description: '이 달부터 YYYY-MM' },
        to: { ...YM, description: '이 달까지 YYYY-MM' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const p = new URLSearchParams();
      if (args && args.paymentMethodId) p.set('payment_method_id', String(args.paymentMethodId));
      if (args && args.from) p.set('from', args.from);
      if (args && args.to) p.set('to', args.to);
      const q = p.toString() ? `?${p}` : '';
      const res = await client.get(`/api/revolving${q}`);
      return {
        currentCarriedBalance: won(res && res.current_carried_balance),
        history: ((res && res.data) || []).map(projectRevolving),
        assumption: '다음 달 이월 = 이월 + 새 청구 - 결제 + 수수료. 수수료가 이월 잔액에 얹힌다는 가정이다.',
      };
    },
  },
  {
    name: 'ft_debts',
    title: '부채 목록',
    description: '대출·마이너스통장 등 부채의 잔액·금리·한도 여유와 합계를 돌려준다. 월 이자는 잔액×연이율/12 어림값이다. 마이너스통장의 기간별 이자는 ft_debt_interest_projection 을 쓴다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    write: false,
    async handler(client) {
      const res = await client.get('/api/debts');
      return {
        totalBalance: won(res && res.total_balance),
        totalMonthlyInterestApprox: won(res && res.total_monthly_interest),
        debts: ((res && res.data) || []).map(projectDebt),
      };
    },
  },
  {
    name: 'ft_debt_interest_projection',
    title: '마이너스통장 이자 예측',
    description: '마이너스통장 하나에 [from, to) 기간 동안 붙을 이자를 이자 결제일별로 계산한다. 기록된 금리 이력을 쓰고, 그 뒤는 마지막 금리가 유지된다고 가정한다. 일반 대출은 지원하지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        debtId: { ...ID, description: 'ft_debts 의 id' },
        from: { ...YMD, description: '시작일(포함)' },
        to: { ...YMD, description: '종료일(제외)' },
      },
      required: ['debtId', 'from', 'to'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const p = new URLSearchParams({ from: args.from, to: args.to });
      const res = await client.get(`/api/debts/${Number(args.debtId)}/interest-projection?${p}`);
      const d = (res && res.data) || {};
      return {
        totalInterest: won(d.total_interest),
        accruedSinceLastPosting: won(d.accrued_since_last_posting),
        capitalized: won(d.capitalized),
        finalBalance: won(d.final_balance),
        postings: (d.postings || []).map((x) => ({
          date: x.date,
          interest: won(x.interest),
          balanceBefore: won(x.balance_before),
          balanceAfter: won(x.balance_after),
          overLimit: x.over_limit,
        })),
        assumptions: [
          '기록된 금리 이력 이후는 마지막 금리가 그대로 유지된다고 가정한다(변동금리의 미래값은 모른다).',
          '잔액은 기록된 잔액 이력을 따르고, 그 뒤 새 인출·상환은 없다고 가정한다.',
          '추정값이다. 실제 청구 이자는 은행 명세서가 기준이다.',
        ],
      };
    },
  },
  {
    name: 'ft_savings',
    title: '적금·저축 상품',
    description: '적금·저축 상품의 월 납입액·시작일·만기일·예상 수령액·상태를 돌려준다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    write: false,
    async handler(client) {
      const res = await client.get('/api/savings');
      return { savings: ((res && res.data) || []).map(projectSavings) };
    },
  },
  {
    name: 'ft_recurring_rules',
    title: '반복 거래 규칙(구독·고정비)',
    description: '등록된 반복 거래 규칙(월세·구독료 등)과 규칙마다의 월 환산액, 그 합을 돌려준다. 월 환산: monthly 는 금액÷간격, yearly 는 금액÷(12×간격), daily 는 금액×365÷12÷간격. 기본은 켜진 규칙만.',
    inputSchema: {
      type: 'object',
      properties: { includeInactive: { type: 'boolean', description: '꺼 둔 규칙도 포함' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const rows = await client.get(`/api/recurring-rules${args.includeInactive ? '?include_inactive=1' : ''}`);
      const today = localToday();
      // 켜져 있어도 기간이 끝났거나 아직 시작 안 한 규칙은 지금 나가는 돈이 아니다(#837).
      const rules = (rows || []).map(projectRule).map((r) => ({
        ...r,
        inEffect: r.isActive && (!r.startsOn || r.startsOn <= today) && (!r.endsOn || r.endsOn >= today),
      }));
      const active = rules.filter((r) => r.inEffect);
      return {
        generatedAt: generatedAt(),
        rules,
        activeCount: active.length,
        activeMonthly: splitTotals(active, (r) => r.monthlyEquivalent.value),
        note: '월 환산 합은 오늘 유효한 규칙(inEffect: 켜져 있고 시작일~종료일 안)만 더한다. spending 은 수입·저축 분류를 뺀 지출 규칙 합이다. 규칙에 없는 반복 결제(카드 자동결제 등)는 빠져 있을 수 있다 — ft_recurring_suggestions 로 찾는다.',
      };
    },
  },
  {
    name: 'ft_recurring_due',
    title: '이번 달 처리 안 된 반복 거래',
    description: '그 달(기본 이번 달)에 아직 확인·건너뛰기를 하지 않은 켜진 반복 규칙 목록.',
    inputSchema: {
      type: 'object',
      properties: { month: { ...YM, description: 'YYYY-MM. 없으면 이번 달' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const [res, cats] = await Promise.all([
        client.get(`/api/recurring-rules/due${query({ month: args.month })}`),
        client.get('/api/categories'),
      ]);
      const majorOf = new Map((cats || []).map((c) => [c.id, c.major_type]));
      const rules = (res.data || []).map((r) => projectRule({ ...r, major_type: majorOf.get(r.category_id) }));
      return { month: res.month, rules, totals: splitTotals(rules, (r) => r.amount.value) };
    },
  },
  {
    name: 'ft_recurring_suggestions',
    title: '반복 거래 후보',
    description: '서로 다른 3개월 이상 반복된 가맹점을 반복 규칙 후보로 돌려준다(이미 규칙이 있거나 거절한 가맹점 제외). amountVaries·dayVaries 가 true 인 후보는 금액·날짜가 흔들려 규칙 등록을 권하지 않는다. 후보를 자동으로 전부 등록하지 말고 사용자에게 하나씩 확인받는다.',
    inputSchema: {
      type: 'object',
      properties: { months: { type: 'integer', minimum: 1, maximum: 60, description: '살펴볼 기간(개월), 기본 12' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const [res, existing] = await Promise.all([
        client.get(`/api/recurring-rules/suggestions${query({ months: args.months })}`),
        client.get('/api/recurring-rules?include_inactive=1'),
      ]);
      return {
        scannedFrom: res.scanned_from,
        candidates: (res.data || []).map((c) => ({
          merchant: c.merchant,
          occurrences: c.occurrences,
          months: c.months,
          firstSeen: c.first_seen,
          lastSeen: c.last_seen,
          amount: won(c.amount),
          amountMin: won(c.amount_min),
          amountMax: won(c.amount_max),
          dayOfMonth: c.day_of_month,
          categoryId: c.category_id,
          paymentMethodId: c.payment_method_id,
          paymentStyle: c.payment_style,
          amountVaries: c.amount_varies,
          dayVaries: c.day_varies,
          similarRules: similarRulesFor(c.merchant, existing || []),
        })).map((c) => ({ ...c, recommended: !c.amountVaries && !c.dayVaries && c.similarRules.length === 0 })),
        note: '반복 규칙은 고정 금액을 전제한다. 금액이 달마다 다른 항목(통신비 등)은 규칙으로 등록하면 실제와 어긋난다. similarRules 가 있으면 이름이 비슷한 규칙이 이미 있다 — 같은 지출이면 등록하지 않는다(이중 계산).',
      };
    },
  },
  {
    name: 'ft_accept_recurring_suggestion',
    title: '반복 거래 규칙 등록',
    description: '반복 규칙을 만든다. dryRun 이 기본 true 라 먼저 «이 규칙이 따라잡기로 만들 과거 거래 수·기간» 만 돌려준다 — 시작일이 과거면 그 사이 거래가 한꺼번에 생기기 때문이다. 그 결과를 사용자에게 보여 주고 확인을 받은 뒤 dryRun=false 로 다시 부른다.',
    inputSchema: {
      type: 'object',
      properties: {
        merchant: { type: 'string', minLength: 1 },
        amount: { type: 'integer', minimum: 1 },
        dayOfMonth: { type: 'integer', minimum: 1, maximum: 31 },
        categoryId: { ...ID },
        paymentMethodId: { ...ID },
        startsOn: { ...YMD, description: '첫 발생 기준일. 과거면 그 사이 거래가 생긴다' },
        dryRun: { type: 'boolean', description: '기본 true' },
      },
      required: ['merchant', 'amount', 'dayOfMonth', 'categoryId', 'startsOn'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(client, args) {
      const body = {
        merchant: args.merchant,
        amount: args.amount,
        day_of_month: args.dayOfMonth,
        category_id: args.categoryId,
        payment_method_id: args.paymentMethodId ?? null,
        freq: 'monthly',
        interval: 1,
        starts_on: args.startsOn,
      };
      const [preview, existing] = await Promise.all([
        client.post('/api/recurring-rules/preview', body),
        client.get('/api/recurring-rules?include_inactive=1'),
      ]);
      const similarRules = similarRulesFor(args.merchant, existing || []);
      const willCreate = {
        count: preview.count,
        total: won(preview.totalAmount),
        from: preview.from,
        to: preview.to,
        dates: preview.dates,
      };
      if (args.dryRun !== false) {
        return {
          dryRun: true,
          willCreate,
          similarRules,
          next: similarRules.length
            ? '이름이 비슷한 규칙이 이미 있다. 같은 지출인지 사용자에게 먼저 묻고, 다르다고 하면 dryRun=false 로 다시 부른다.'
            : '사용자가 확인하면 같은 값에 dryRun=false 로 다시 부른다.',
        };
      }
      const created = await client.post('/api/recurring-rules', body);
      return {
        dryRun: false,
        ruleId: created.id,
        willCreate,
        note: willCreate.count > 0
          ? '과거 회차 거래는 앱의 다음 따라잡기(앱 시작 또는 반복 거래 화면)에서 만들어진다.'
          : '과거 회차는 없다. 다음 발생일부터 만들어진다.',
      };
    },
  },
  {
    name: 'ft_dismiss_recurring_suggestion',
    title: '반복 거래 후보 거절',
    description: '이 가맹점은 반복이 아니라고 기록한다. 이후 후보에 다시 나오지 않는다(화면에서 되돌릴 수 있다).',
    inputSchema: {
      type: 'object',
      properties: { merchant: { type: 'string', minLength: 1 } },
      required: ['merchant'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(client, args) {
      await client.post('/api/recurring-rules/suggestions/dismiss', { merchant: args.merchant });
      return { merchant: args.merchant, dismissed: true };
    },
  },
  {
    name: 'ft_search_transactions',
    title: '거래 검색',
    description: `거래를 기간·카테고리·가맹점·금액·결제수단으로 찾는다. 최신순, 한 번에 최대 ${SEARCH_LIMIT_MAX}건. truncated 가 true 면 더 있다(offset 으로 다음 쪽). 합계가 필요하면 집계 툴을 쓴다 — 목록을 직접 더하지 않는다.`,
    inputSchema: {
      type: 'object',
      properties: {
        from: { ...YMD, description: '시작일(포함)' },
        to: { ...YMD, description: '종료일(포함)' },
        ...FILTER_PROPS,
        limit: { type: 'integer', minimum: 1, maximum: SEARCH_LIMIT_MAX },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), SEARCH_LIMIT_MAX);
      const offset = Math.max(Number(args.offset) || 0, 0);
      const res = await client.get(`/api/transactions${query({ ...filterQuery(args), limit, offset })}`);
      const items = ((res && res.data) || []).map(projectTransaction);
      const total = (res && res.total) || 0;
      return {
        period: { from: args.from || null, to: args.to || null },
        generatedAt: generatedAt(),
        total,
        offset,
        truncated: offset + items.length < total,
        items,
      };
    },
  },
  {
    name: 'ft_import_draft_preview',
    title: '영수증·명세서·문자 초안 미리보기',
    description: '영수증·카드 명세서·승인 문자에서 읽은 거래 초안을 검사한다. 데이터는 바꾸지 않는다. 행마다 오류, 기존 거래와의 중복 후보(duplicateOf: 같은 금액·날짜 ±1일·같아 보이는 가맹점), 초안 안 중복(duplicateInDraft), 할부 여부(kind), 결제수단·분류 추정을 돌려준다. 카드번호·승인번호·계좌번호는 보내지 않는다 — 가맹점·메모에 12자리 이상 숫자(마스킹 포함)가 있으면 그 행은 거부된다. 결과를 사용자에게 보여 주고 저장할 행을 고르게 한다.',
    inputSchema: {
      type: 'object',
      properties: { source: DRAFT_SOURCE, rows: DRAFT_ROWS },
      required: ['source', 'rows'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.post('/api/draft-import/preview', { source: args.source, rows: args.rows });
      const rows = res.rows.map((r) => ({
        idx: r.idx,
        valid: r.valid,
        errors: r.errors,
        warnings: r.warnings,
        kind: r.kind,
        date: r.normalized.date,
        amount: won(r.normalized.amount),
        merchant: r.normalized.merchant,
        installmentMonths: r.normalized.installmentMonths,
        paymentMethod: r.normalized.paymentMethod,
        paymentMethodId: r.normalized.paymentMethodId,
        category: r.normalized.category,
        categoryId: r.normalized.categoryId,
        categoryBasis: r.normalized.categoryBasis,
        duplicateOf: r.duplicateOf,
        duplicateInDraft: r.duplicateInDraft,
      }));
      return {
        source: res.source,
        rows,
        saveable: rows.filter((r) => r.valid && r.kind === 'transaction').map((r) => r.idx),
        installments: rows.filter((r) => r.valid && r.kind === 'installment').map((r) => r.idx),
        previewToken: res.preview_token,
        next: '사용자가 저장할 행을 고르면 같은 source·rows 와 previewToken, include(행 번호)로 ft_import_draft_commit 을 부른다(쓰기 허용 시). 중복 후보는 기본으로 빼고 사용자에게 묻는다. 할부 행은 저장되지 않으니 앱의 할부 화면에서 등록하라고 안내한다.',
      };
    },
  },
  {
    name: 'ft_import_draft_commit',
    title: '초안 저장',
    description: 'ft_import_draft_preview 로 본 초안 중 include 에 적은 행만 거래로 저장한다. 사용자가 고른 뒤에만 부른다. 미리보기와 같은 source·rows·previewToken 이 필요하다. 오류 행·할부 행을 고르면 전부 거부된다. 한 번의 저장은 작업 하나라 실행취소 한 번에 전부 돌아간다.',
    inputSchema: {
      type: 'object',
      properties: {
        source: DRAFT_SOURCE,
        rows: DRAFT_ROWS,
        include: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 0 } },
        previewToken: { type: 'string', minLength: 1 },
      },
      required: ['source', 'rows', 'include', 'previewToken'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(client, args) {
      const res = await client.post('/api/draft-import/commit', {
        source: args.source, rows: args.rows, include: args.include, preview_token: args.previewToken,
      });
      return {
        imported: res.imported,
        transactionIds: res.transactionIds,
        skipped: res.skipped,
        actionId: res.action_id,
      };
    },
  },
  {
    name: 'ft_monthly_totals',
    title: '월별 수입·지출',
    description: '한 해의 월별 수입·지출·건수를 서버가 합산해 돌려준다. 검색과 같은 필터를 걸 수 있다.',
    inputSchema: {
      type: 'object',
      properties: { year: { type: 'integer', minimum: 2000, maximum: 2100 }, ...FILTER_PROPS },
      required: ['year'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.get(`/api/transactions/summary/by-month${query({ ...filterQuery(args), year: args.year })}`);
      return {
        period: { from: `${args.year}-01-01`, to: `${args.year}-12-31` },
        generatedAt: generatedAt(),
        basis: EXPENSE_BASIS,
        months: ((res && res.data) || []).map((r) => ({
          month: r.month, income: won(r.income), expense: won(r.expense), count: r.count,
        })),
      };
    },
  },
  {
    name: 'ft_category_breakdown',
    title: '카테고리별 지출',
    description: '기간 안의 카테고리별 지출 합계와 비중을 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: { from: { ...YMD, description: '시작일(포함)' }, to: { ...YMD, description: '종료일(포함)' } },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.get(`/api/transactions/summary/category-breakdown${query({ from: args.from, to: args.to })}`);
      const rows = (res && res.data) || [];
      const sum = rows.reduce((a, r) => a + r.total, 0);
      return {
        period: { from: args.from, to: args.to },
        generatedAt: generatedAt(),
        basis: EXPENSE_BASIS,
        total: won(sum),
        categories: rows.map((r) => ({
          category: r.category, total: won(r.total), share: sum ? round2(r.total / sum) : 0,
        })),
      };
    },
  },
  {
    name: 'ft_compare_periods',
    title: '기간 비교',
    description: '이번 주·달·해(또는 최근 5년)와 바로 앞 같은 길이 기간의 수입·지출·순수입과 차이를 돌려준다. date 를 주면 그 날이 든 기간이 기준이다. current/previous 에 실제 비교한 구간 이름이 나온다.',
    inputSchema: {
      type: 'object',
      properties: {
        span: { type: 'string', enum: Object.keys(COMPARE_SPANS), description: 'week=이번 주 vs 지난주, month=이번 달 vs 지난달, year=올해 vs 작년, fiveYears=최근 5년 vs 그 앞 5년' },
        date: { ...YMD, description: '기준일. 없으면 오늘' },
      },
      required: ['span'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const period = COMPARE_SPANS[args.span];
      if (!period) throw new Error(`span 은 ${Object.keys(COMPARE_SPANS).join(', ')} 중 하나여야 합니다.`);
      const res = await client.get(`/api/transactions/period-comparison${query({ period, date: args.date })}`);
      const s = (res && res.summary) || {};
      return {
        span: args.span,
        anchorDate: res && res.anchorDate,
        current: res && res.currentLabel,
        previous: res && res.previousLabel,
        generatedAt: generatedAt(),
        basis: EXPENSE_BASIS,
        income: { current: won(s.currentIncome), previous: won(s.previousIncome), diff: won(s.incomeDiff), diffPercent: s.incomeDiffPercent ?? null },
        expense: { current: won(s.currentExpense), previous: won(s.previousExpense), diff: won(s.expenseDiff), diffPercent: s.expenseDiffPercent ?? null },
        net: { current: won(s.currentNet), previous: won(s.previousNet), diff: won(s.netDiff), diffPercent: s.netDiffPercent ?? null },
      };
    },
  },
  {
    name: 'ft_cashflow',
    title: '현금흐름',
    description: '최근 기간별(일 30·주 12·월 12·연 5) 수입·지출과 그 구간 안의 누적 순수입을 돌려준다. 누적값은 계좌 잔액이 아니다.',
    inputSchema: {
      type: 'object',
      properties: { granularity: { type: 'string', enum: ['daily', 'weekly', 'monthly', 'yearly'] } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/cashflow${query({ granularity: args.granularity })}`);
      return {
        granularity: (res && res.granularity) || args.granularity || 'monthly',
        generatedAt: generatedAt(),
        basis: `${EXPENSE_BASIS} cumulativeNet 은 조회 구간 첫 기간부터 더한 순수입이다.`,
        periods: ((res && res.data) || []).map((r) => ({
          period: r.period, income: won(r.income), expense: won(r.expense), cumulativeNet: won(r.balance),
        })),
      };
    },
  },
  {
    name: 'ft_budget_vs_actual',
    title: '예산 대비 지출',
    description: '한 달 동안 예산이 있는 카테고리별 예산·사용액·비율을 돌려준다. month 가 없으면 이번 달.',
    inputSchema: {
      type: 'object',
      properties: { month: { ...YM, description: 'YYYY-MM' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/transactions/summary/budget-status${query({ month: args.month })}`);
      return {
        month: res && res.month,
        generatedAt: generatedAt(),
        basis: BUDGET_BASIS,
        categories: ((res && res.data) || []).map((r) => ({
          category: r.name,
          majorType: r.major_type,
          budget: won(r.monthly_budget),
          spent: won(r.spent),
          ratio: r.monthly_budget ? round2(r.spent / r.monthly_budget) : null,
        })),
      };
    },
  },
  {
    name: 'ft_budget_status',
    title: '예산 점검(월말 추정 포함)',
    description: '예산이 있는 카테고리마다 사용액·비율·판정(normal/caution/over, 화면과 같은 규칙: 80% 이상 caution, 100% 초과 over)과 월말 추정을 돌려준다. 월말 추정은 이미 정해진 지출(할부 회차·반복거래 예정분)과 지금 속도의 추세 추정을 나눠 싣는다. 푸시 알림이 아니다 — 물었을 때 답하는 점검이다. onlyAtRisk 면 주의·초과(지금 또는 추정)만.',
    inputSchema: {
      type: 'object',
      properties: {
        month: { ...YM, description: 'YYYY-MM. 없으면 이번 달' },
        onlyAtRisk: { type: 'boolean', description: '주의·초과(지금, 정해진 지출 포함, 월말 추정 중 하나라도)만' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/transactions/summary/budget-projection${query({ month: args.month })}`);
      const budgetStatus = await budgetLib.loadBudgetStatus();
      const meta = { state: res.state, daysInMonth: res.daysInMonth, elapsedDays: res.elapsedDays };
      let rows = ((res && res.data) || []).map((r) => budgetLib.projectCategory(r, meta, budgetStatus));
      if (args.onlyAtRisk) rows = rows.filter(budgetLib.atRisk);
      const w = (n) => (n === null || n === undefined ? null : won(n));
      return {
        month: res.month,
        today: res.today,
        monthState: res.state,
        daysInMonth: res.daysInMonth,
        remainingDays: Math.max(0, res.daysInMonth - res.elapsedDays),
        generatedAt: generatedAt(),
        basis: BUDGET_BASIS,
        categories: rows.map((c) => ({
          categoryId: c.categoryId,
          category: c.category,
          majorType: c.majorType,
          budget: won(c.budget),
          spent: won(c.spent),
          ratio: c.ratio,
          level: c.level,
          remaining: won(c.remaining),
          over: won(c.over),
          projection: {
            spentToDate: won(c.projection.spentToDate),
            scheduledAhead: {
              recordedAhead: won(c.projection.scheduledAhead.recordedAhead),
              recurring: won(c.projection.scheduledAhead.recurring),
            },
            trendAhead: w(c.projection.trendAhead),
            projectedMonthEnd: w(c.projection.projectedMonthEnd),
            projectedLevel: c.projection.projectedLevel,
            committedLevel: c.projection.committedLevel,
          },
          dailyAllowanceLeft: w(c.dailyAllowanceLeft),
        })),
        assumptions: [
          '판정 규칙은 화면과 같다: 80% 미만 normal, 80% 이상 100% 이하 caution, 100% 초과 over.',
          '예산 사용액(spent)은 그 분류에 그 달 날짜로 기록된 거래 전부다(대시보드와 같은 기준). 할부 회차는 항상 «할부회차금»(부채상환) 분류에 잡히므로, 할부로 산 물건의 원래 분류(식비 등) 예산에는 들어가지 않는다.',
          'scheduledAhead.recordedAhead 는 오늘 뒤 날짜로 이미 기록된 거래다. 추세(trendAhead)는 오늘까지 직접 입력·임포트한 지출의 하루 평균 × 남은 날이다. 할부·반복 거래는 추세에 넣지 않는다.',
          '반복거래 예정분은 앱에 등록된 활성 규칙 기준이다.',
          '이번 달이 아니면 추세는 없다(지난달은 0, 다음 달은 모름).',
        ],
      };
    },
  },
  {
    name: 'ft_top_merchants',
    title: '많이 쓴 가맹점',
    description: '기간 안에서 지출이 큰 가맹점을 합계·건수와 함께 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { ...YMD, description: '시작일(포함)' },
        to: { ...YMD, description: '종료일(포함)' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.get(`/api/transactions/summary/top-merchants${query({ from: args.from, to: args.to, limit: args.limit })}`);
      return {
        period: { from: args.from, to: args.to },
        generatedAt: generatedAt(),
        basis: EXPENSE_BASIS,
        merchants: ((res && res.data) || []).map((r) => ({ merchant: r.merchant, total: won(r.total), count: r.count })),
      };
    },
  },
  {
    name: 'ft_card_thresholds',
    title: '카드 전월실적 현황',
    description: '카드마다 전월실적 산정 기간(전월 1일~말일)의 실적 금액·조건·충족 여부·남은 금액·실적 구간을 돌려준다. 실적 기간은 달력월이고 청구(결제일) 기간과 다르다 — 청구월은 ft_card_billing. 더 안 쓰는 카드도 isActive=false 로 남는다.',
    inputSchema: {
      type: 'object',
      properties: { asOf: { ...YMD, description: '기준일. 없으면 오늘. 이 날이 든 달의 혜택 자격을 전월 실적으로 판정한다' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/card-strategy/thresholds${query({ asOf: args.asOf })}`);
      const rows = (res && res.data) || [];
      const asOf = (res && res.asOf) || args.asOf || null;
      return {
        asOf,
        benefitMonth: asOf ? asOf.slice(0, 7) : null,
        thresholdPeriod: rows.length ? projectPeriod(rows[0].period) : null,
        generatedAt: generatedAt(),
        cards: rows.map(projectThreshold),
        assumptions: [THRESHOLD_ASSUMPTION, PERIOD_NOTE],
      };
    },
  },
  {
    name: 'ft_card_threshold_transactions',
    title: '전월실적에 잡힌 거래',
    description: `전월실적 산정 기간에 카드별로 실적에 잡힌 거래와 사용자가 실적에서 뺀 거래(excluded)를 돌려준다. 수입·할부금 같은 파생 거래는 처음부터 빠져 있다. 카드마다 최대 ${CARD_TX_LIMIT}건.`,
    inputSchema: {
      type: 'object',
      properties: {
        cardProductId: { ...ID, description: '이 카드만. ft_card_thresholds 의 cardProductId' },
        asOf: { ...YMD, description: '기준일. 없으면 오늘' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/card-strategy/threshold-transactions${query({ asOf: args.asOf })}`);
      let rows = (res && res.data) || [];
      if (args.cardProductId) {
        rows = rows.filter((r) => r.cardProductId === args.cardProductId);
        if (!rows.length) throw new Error(`카드 상품을 찾을 수 없습니다: ${args.cardProductId}`);
      }
      return {
        asOf: (res && res.asOf) || args.asOf || null,
        thresholdPeriod: projectPeriod(res && res.period),
        generatedAt: generatedAt(),
        cards: rows.map((r) => {
          const txs = r.transactions || [];
          return {
            cardProductId: r.cardProductId,
            issuer: r.issuer,
            productName: r.productName,
            countedTotal: won(r.countedTotal),
            transactionCount: txs.length,
            excludedCount: txs.filter((t) => t.excluded).length,
            truncated: txs.length > CARD_TX_LIMIT,
            transactions: txs.slice(0, CARD_TX_LIMIT).map((t) => ({
              id: t.id, date: t.date, merchant: t.merchant, amount: won(t.amount), excluded: Boolean(t.excluded),
            })),
          };
        }),
        note: '실적에서 빼거나 다시 넣으려면 ft_toggle_threshold_exclusion(쓰기 허용 시)을 쓴다.',
      };
    },
  },
  {
    name: 'ft_card_benefits',
    title: '카드 혜택 목록',
    description: '카드 상품 하나의 혜택 줄(대상 분류·가맹점·요율/정액·조건)과 실적 구간을 돌려준다. 각 줄의 summary 는 규칙을 풀어 쓴 문장이고, 한도는 항목 한도와 카드 월 통합 한도 두 층으로 나눠 싣는다.',
    inputSchema: {
      type: 'object',
      properties: { cardProductId: { ...ID, description: 'ft_card_thresholds 또는 ft_list_payment_methods 의 카드 상품 id' } },
      required: ['cardProductId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const id = Number(args.cardProductId);
      const products = await client.get('/api/card-products?include_inactive=1');
      const card = ((products && products.data) || []).find((p) => p.id === id);
      if (!card) throw new Error(`카드 상품을 찾을 수 없습니다: ${id}`);
      const tiersRes = await client.get(`/api/card-strategy/tiers/${id}`);
      const tiers = (tiersRes && tiersRes.data) || [];
      const benefitsRes = await client.get(`/api/card-benefits${query({ card_product_id: id })}`);
      return {
        card: {
          id: card.id,
          issuer: card.issuer,
          productName: card.product_name,
          isActive: card.is_active === undefined ? true : card.is_active === 1,
          prevMonthThreshold: card.prev_month_threshold ? won(card.prev_month_threshold) : null,
        },
        thresholdTiers: tiers.map(projectTier),
        benefits: ((benefitsRes && benefitsRes.data) || []).map((b) => summarizeBenefit(b, tiers)),
        notes: [
          '실적 구간이 있으면 이번 달에 걸리는 구간은 전월 실적으로 정해진다(ft_card_thresholds 의 tier).',
          '이 목록은 카드사 약관을 사용자가 옮겨 적은 것이다. 약관이 바뀌었으면 다를 수 있다.',
        ],
      };
    },
  },
  {
    name: 'ft_estimate_card_benefit',
    title: '결제 전 카드별 혜택 추정',
    description: '지금 이 금액을 결제하면 카드마다 혜택이 얼마인지 추정해 큰 순서로 돌려준다. 이번 달 이미 받은 몫과 한도, 전월실적 충족 여부를 반영한다. 추정값이다. 비교할 활성 카드가 2장 미만이면 recommendation 은 null 이다.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'integer', minimum: 1, description: '결제 금액(원)' },
        categoryId: { ...ID, description: 'ft_list_categories 의 id' },
        merchant: { type: 'string', description: '가맹점 이름' },
        paymentStyle: { type: 'string', enum: ['일시불', '할부', '리볼빙'], description: '결제방식. 없으면 결제방식 조건이 붙은 혜택은 빠진다' },
        isOverseas: { type: 'boolean', description: '해외결제인가. 없으면 국내' },
        asOf: { ...YMD, description: '결제일. 없으면 오늘' },
      },
      required: ['amount'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.get(`/api/card-strategy/estimate${query({
        amount: args.amount,
        category_id: args.categoryId,
        merchant: args.merchant,
        payment_style: args.paymentStyle,
        is_overseas: args.isOverseas === undefined ? undefined : (args.isOverseas ? '1' : '0'),
        asOf: args.asOf,
      })}`);
      const rows = (res && res.data) || [];
      const comparable = Boolean(res && res.comparable);
      const cards = rows.map((r, i) => ({
        rank: i + 1,
        cardProductId: r.cardProductId,
        issuer: r.issuer,
        productName: r.productName,
        benefit: won(r.benefit),
        thresholdMet: Boolean(r.thresholdMet),
        thresholdUnmet: Boolean(r.thresholdUnmet),
        appliedBenefitId: r.applied ? r.applied.id : null,
        appliedRate: r.applied ? r.applied.rate : null,
        matchedBy: r.applied ? r.applied.matched || null : null,
        capped: Boolean(r.capped),
        cappedBy: r.cappedBy || null,
        unappliedCapWindows: r.unappliedCapWindows || [],
      }));
      const assumptions = [
        '추정값이다. 실제 혜택은 카드사 명세서가 기준이다.',
        THRESHOLD_ASSUMPTION,
        '한도 잔여는 앱에 기록된 이번 달 1일~결제일 거래로 다시 계산한 값이라 카드사 집계와 다를 수 있다.',
        '더 안 쓰는 카드는 후보에서 빠진다.',
        '월 정액형 혜택은 결제 건별 추정에 들어가지 않는다(ft_card_benefits 참고).',
      ];
      if (!args.paymentStyle) assumptions.push('결제방식을 주지 않아 결제방식 조건이 붙은 혜택은 빠졌다.');
      if (args.isOverseas === undefined) assumptions.push('해외 여부를 주지 않아 국내 결제로 계산했다.');
      if (rows.some((r) => r.undatedSkipped)) assumptions.push('날짜 조건이 붙은 혜택 일부를 계산에 넣지 못했다.');
      if (cards.some((c) => c.unappliedCapWindows.length)) assumptions.push('일부 한도는 누적을 몰라 적용하지 못했다 — 실제 혜택이 더 작을 수 있다.');
      return {
        estimated: true,
        asOf: (res && res.asOf) || args.asOf || null,
        comparable,
        ...recommendationOf(cards, comparable),
        cards,
        assumptions,
      };
    },
  },
  {
    name: 'ft_recommend_card',
    title: '이 결제 어느 카드로? (근거 포함 추천)',
    description: '«코스트코 장보기» «해외직구» 같은 말과 금액을 받아, 말을 내 가맹점·분류로 해석한 뒤 카드별 혜택을 추정해 순서대로 돌려준다. 카드마다 적용된 혜택 문장, 전월실적 상태, 0원이면 그 이유를 싣는다. 해석(interpreted)은 항상 싣고, 확신이 낮으면 대안 분류별 결과(alternatives)를 같이 준다. 결과는 추정이다 — 답할 때 «추정» 이라고 말하고, 어떻게 해석했는지 밝힌다. 활성 카드가 2장 미만이면 순위를 매기지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        purchaseText: { type: 'string', minLength: 1, description: '무엇을 어디서 사는지 사용자가 한 말. 예: 코스트코 장보기' },
        amount: { type: 'integer', minimum: 1, description: '결제 금액(원). 해외결제면 원화 환산액' },
        date: { ...YMD, description: '결제일. 없으면 오늘' },
        paymentStyle: { type: 'string', enum: PAYMENT_STYLES, description: '결제방식. 없으면 일시불로 본다' },
        installmentMonths: { type: 'integer', minimum: 2, maximum: 36, description: '할부 개월 수(할부일 때)' },
        isOverseas: { type: 'boolean', description: '해외결제인가. 없으면 말에서 짐작한다(해외·직구·아마존 등)' },
        categoryId: { ...ID, description: '분류를 이미 정했으면 그 id(ft_resolve_category). 주면 해석을 건너뛴다' },
      },
      required: ['purchaseText', 'amount'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const asOf = args.date || localToday();
      const paymentStyle = args.paymentStyle || (args.installmentMonths ? '할부' : '일시불');
      const cats = (await client.get('/api/categories')) || [];
      const tokens = rec.purchaseTokens(args.purchaseText);

      // 1. 가맹점: 저장된 이름이 있으면 그 이름으로 혜택 규칙을 맞춘다.
      const merchantsRes = await client.get(`/api/transactions/suggest/merchants?limit=${MERCHANT_POOL}`);
      const m = rec.pickMerchant(tokens, (merchantsRes && merchantsRes.data) || [], cats);
      const merchant = m.stored || m.token || null;

      // 2. 분류: 사용자 지정 > 그 가맹점의 지난 거래 분류 > 말.
      let history = null;
      if (m.stored && !m.ambiguous) {
        history = await client.get(`/api/transactions/suggest/category${query({ merchant: m.stored })}`);
      }
      const words = rec.scoreCategoryTokens(tokens, cats);
      const decided = rec.decideCategory({
        givenId: args.categoryId ?? null,
        history: history ? { categoryId: history.category_id ?? null, confidence: history.confidence } : null,
        words,
        categories: cats,
      });

      // 3. 해외 여부
      const overseasWord = args.isOverseas === undefined ? rec.detectOverseas(args.purchaseText) : null;
      const isOverseas = args.isOverseas === undefined ? Boolean(overseasWord) : Boolean(args.isOverseas);

      // 4. 추정 + 전월실적(이번 달 혜택) + 이번 달 실적(다음 달 혜택)
      const base = { amount: args.amount, merchant, paymentStyle, isOverseas, asOf };
      const main = await estimateRows(client, { ...base, categoryId: decided.categoryId });
      const nextFirst = `${nextMonth(asOf.slice(0, 7))}-01`;
      const [thNow, thNext] = await Promise.all([
        client.get(`/api/card-strategy/thresholds${query({ asOf })}`),
        client.get(`/api/card-strategy/thresholds${query({ asOf: nextFirst })}`),
      ]);
      const thresholdById = new Map(((thNow && thNow.data) || []).map((r) => [r.cardProductId, r]));
      const texts = await ruleTexts(client, main.rows);
      const benefitMonth = asOf.slice(0, 7);
      const ranking = rankingOf(main.rows, thresholdById, texts, benefitMonth);
      // 카드 1장이면 순위를 매기지 않는다. 비교 대상이 없는 것과 비교해서 이긴 것은 다르다.
      if (!main.comparable) for (const r of ranking) r.rank = null;

      // 5. 할부면 카드마다 그 개월 수의 무이자 정책
      if (paymentStyle === '할부' && args.installmentMonths) {
        const products = await client.get('/api/card-products?include_inactive=1');
        const pmOf = new Map(((products && products.data) || []).map((p) => [p.id, p.payment_method_id]));
        for (const r of ranking) {
          const pm = pmOf.get(r.cardProductId);
          const pol = pm ? await client.get(`/api/card-policies/effective${query({
            payment_method_id: pm, months: args.installmentMonths, on: asOf,
          })}`) : null;
          r.installment = rec.installmentText(pol && pol.data, args.installmentMonths);
        }
      }

      // 6. 확신이 낮으면 대안 분류로도 계산한다.
      const alternatives = [];
      if (decided.confidence === rec.CONFIDENCE.LOW) {
        for (const id of decided.alternativeIds) {
          const alt = await estimateRows(client, { ...base, categoryId: id });
          const top = alt.rows[0];
          alternatives.push({
            categoryId: id,
            category: (cats.find((c) => c.id === id) || {}).name || null,
            topCard: top && top.benefit > 0 ? `${top.issuer} ${top.productName}` : null,
            topBenefit: won(top ? top.benefit : 0),
            ranking: alt.rows.map((r) => ({ cardProductId: r.cardProductId, card: `${r.issuer} ${r.productName}`, benefit: won(r.benefit) })),
          });
        }
      }

      const caveats = [];
      if (isOverseas) {
        caveats.push('해외결제 수수료(브랜드·해외이용 수수료)와 환율 차이는 계산에 없다. 금액은 원화 환산액으로 본다.');
        if (overseasWord) caveats.push(`말에 «${overseasWord}» 가 있어 해외결제로 봤다. 원화로 결제하는 국내 사이트면 isOverseas=false 로 다시 묻는다.`);
      }
      if (!m.stored && merchant) caveats.push(`«${merchant}» 는 저장된 가맹점에 없어 이 말 그대로 혜택 규칙에 맞췄다.`);
      if (m.ambiguous) caveats.push('비슷한 가맹점이 여럿이라 지난 거래 분류를 쓰지 않았다.');
      if (paymentStyle === '할부') caveats.push('할부 수수료는 혜택에서 빼지 않았다. installment 를 같이 본다.');
      if (decided.confidence === rec.CONFIDENCE.NONE) caveats.push('분류를 정하지 못해 가맹점 규칙과 분류 무관 혜택만 계산했다.');

      const assumptions = [
        '추정값이다. 실제 혜택은 카드사 명세서가 기준이다.',
        THRESHOLD_ASSUMPTION,
        '한도 잔여는 앱에 기록된 이번 달 1일~결제일 거래로 다시 계산한 값이다.',
        '카드사는 가맹점 업종으로 혜택을 가른다. 앱 분류와 카드사 업종이 다르면 결과가 달라진다.',
        '더 안 쓰는 카드는 후보에서 빠진다.',
      ];
      if (!args.paymentStyle) assumptions.push(`결제방식을 주지 않아 ${paymentStyle}로 계산했다.`);

      return {
        estimated: true,
        asOf: main.asOf || asOf,
        interpreted: {
          text: args.purchaseText,
          tokens,
          merchant,
          merchantHow: m.stored ? `stored(${m.token})` : (merchant ? 'text' : 'none'),
          merchantCandidates: m.candidates.slice(0, 5).map((c) => c.merchant),
          categoryId: decided.categoryId,
          category: decided.category,
          how: decided.how,
          confidence: decided.confidence,
          isOverseas,
          overseasHow: args.isOverseas !== undefined ? 'given' : (overseasWord ? `text(${overseasWord})` : 'default-domestic'),
          paymentStyle,
        },
        comparable: main.comparable,
        ...recommendationOf(ranking, main.comparable),
        ranking,
        alternatives,
        alsoConsider: rec.alsoConsiderOf((thNext && thNext.data) || [], args.amount, `${nextFirst.slice(0, 7)}`),
        caveats,
        assumptions,
      };
    },
  },
  {
    name: 'ft_card_missed_benefit',
    title: '다른 카드였다면 받았을 차액',
    description: '기간 안의 지난 결제를 카드마다 다시 계산해, 가장 나은 카드로 결제했다면 더 받았을 금액(차액)을 돌려준다. 실적은 그 결제가 있던 달 기준으로 판정한다. 추정값이다. 기간이 없으면 최근 3개월.',
    inputSchema: {
      type: 'object',
      properties: { from: { ...YMD, description: '시작일(포함)' }, to: { ...YMD, description: '종료일(포함). 없으면 오늘' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/card-strategy/comparison${query({ from: args.from, to: args.to })}`);
      const products = await client.get('/api/card-products?include_inactive=1');
      const names = new Map(((products && products.data) || []).map((p) => [p.id, `${p.issuer} ${p.product_name}`]));
      const details = [...((res && res.details) || [])].sort((a, b) => b.gap - a.gap);
      const comparable = Boolean(res && res.comparable);
      const assumptions = [
        '추정값이다. 지난 결제를 지금 등록된 혜택 규칙으로 다시 계산한 값이다.',
        '실제 결제 카드의 혜택도 앱 계산값이다. 카드사가 실제로 준 금액과 다를 수 있다.',
      ];
      if (res && res.thresholdEstimated) assumptions.push(THRESHOLD_ASSUMPTION);
      if (res && res.unknownCard) assumptions.push(`어느 카드 상품인지 모르는 카드 결제 ${res.unknownCard}건은 계산에서 뺐다.`);
      return {
        estimated: true,
        period: (res && res.period) || null,
        generatedAt: generatedAt(),
        comparable,
        reason: comparable ? null : (COMPARISON_REASONS[res && res.reason] || (res && res.reason) || null),
        totalGap: won(res && res.totalGap),
        byCard: ((res && res.byCard) || []).map((c) => ({
          cardProductId: c.cardId, productName: c.productName, gapIfUsed: won(c.gapIfUsed),
        })),
        topTransactions: details.slice(0, MISSED_TOP).map((d) => ({
          transactionId: d.transactionId,
          merchant: d.merchant,
          amount: won(d.amount),
          actual: d.actual ? { cardProductId: d.actual.cardId, card: names.get(d.actual.cardId) || null, benefit: won(d.actual.benefit) } : null,
          best: { cardProductId: d.best.cardId, card: names.get(d.best.cardId) || d.best.productName, benefit: won(d.best.benefit) },
          gap: won(d.gap),
        })),
        transactionsTruncated: details.length > MISSED_TOP,
        assumptions,
      };
    },
  },
  {
    name: 'ft_card_billing',
    title: '결제가 청구되는 달',
    description: '구매일과 결제수단으로 그 결제가 청구될 달을 추정한다(결제일·마감일 기준). 같은 결제가 전월실적으로 잡히는 달(구매일의 달력월)은 thresholdMonth 로 따로 준다 — 두 기간은 다르다.',
    inputSchema: {
      type: 'object',
      properties: {
        purchaseDate: { ...YMD, description: '구매일' },
        paymentMethodId: { ...ID, description: 'ft_list_payment_methods 의 id. 없으면 구매일의 달로 본다' },
      },
      required: ['purchaseDate'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.get(`/api/card-products/billing-month${query({
        purchase_date: args.purchaseDate, payment_method_id: args.paymentMethodId,
      })}`);
      const d = (res && res.data) || {};
      const notes = [PERIOD_NOTE];
      if (!d.resolved) notes.push('카드의 결제일·마감일을 몰라 구매일의 달을 청구월로 봤다.');
      if (d.ambiguous) notes.push('이 결제수단에 청구 주기가 다른 카드 상품이 여럿이라 고를 수 없었다.');
      return {
        purchaseDate: args.purchaseDate,
        billingMonth: d.billing_month || null,
        resolved: Boolean(d.resolved),
        ambiguous: Boolean(d.ambiguous),
        cardProduct: d.card_product ? { id: d.card_product.id, productName: d.card_product.product_name } : null,
        thresholdMonth: args.purchaseDate.slice(0, 7),
        benefitMonthAffected: nextMonth(args.purchaseDate.slice(0, 7)),
        notes,
      };
    },
  },
  {
    name: 'ft_toggle_threshold_exclusion',
    title: '전월실적 제외 토글',
    description: '거래 하나를 카드 전월실적에서 빼거나(excluded=true) 다시 넣는다(excluded=false). 카드사가 실적에서 빼는 결제(세금·상품권 등)를 맞추는 데 쓴다. 감사 로그에 mcp 로 남고 화면에서 되돌릴 수 있다.',
    inputSchema: {
      type: 'object',
      properties: {
        transactionId: { ...ID, description: 'ft_card_threshold_transactions 의 거래 id' },
        excluded: { type: 'boolean' },
        reason: { type: 'string', maxLength: 200, description: '뺀 이유(뺄 때만)' },
      },
      required: ['transactionId', 'excluded'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(client, args) {
      const id = Number(args.transactionId);
      if (args.excluded) {
        await client.post('/api/card-strategy/exclusions', { transaction_id: id, reason: args.reason || null });
        return { transactionId: id, excluded: true };
      }
      const res = await client.del(`/api/card-strategy/exclusions/${id}`);
      return { transactionId: id, excluded: false, wasExcluded: Boolean(res && res.restored) };
    },
  },
  {
    name: 'ft_create_transaction',
    title: '거래 추가',
    description: '거래 한 건을 직접 입력 거래(manual)로 추가한다. 카테고리·결제수단은 활성인 것만 받는다. 할부 원본·부채·반복규칙은 만들지 않는다. 감사 로그에 mcp 로 남고 actionId 로 되돌릴 수 있다.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { ...YMD, description: '거래일' },
        amount: { type: 'integer', minimum: 1, description: '금액(원)' },
        merchant: { type: 'string', maxLength: 200, description: '가맹점' },
        categoryId: { ...ID, description: 'ft_list_categories 의 활성 카테고리 id' },
        paymentMethodId: { ...ID, description: 'ft_list_payment_methods 의 활성 결제수단 id' },
        cardProductId: { ...ID, description: '그 결제수단의 카드 상품 id' },
        paymentStyle: { type: 'string', enum: ['일시불', '할부', '리볼빙'] },
        isOverseas: { type: 'boolean', description: '해외결제' },
        memo: { type: 'string', maxLength: 500, description: '메모. 응답에는 다시 싣지 않는다' },
      },
      required: ['date', 'amount', 'categoryId'],
      additionalProperties: false,
    },
    annotations: WRITE,
    write: true,
    async handler(client, args) {
      await assertActiveRefs(client, args);
      const res = await client.post('/api/transactions', {
        date: args.date,
        amount: args.amount,
        merchant: args.merchant ?? null,
        category_id: args.categoryId,
        payment_method_id: args.paymentMethodId ?? null,
        card_product_id: args.cardProductId ?? null,
        payment_style: args.paymentStyle || '일시불',
        is_overseas: args.isOverseas ? 1 : 0,
        memo: args.memo ?? null,
      });
      const id = res && res.id;
      const created = await client.get(`/api/transactions/${id}`);
      return { id, actionId: await lastActionId(client, 'transactions', id), transaction: projectTxForWrite(created), undo: UNDO_HINT };
    },
  },
  {
    name: 'ft_update_transaction',
    title: '거래 고치기',
    description: '거래 한 건의 필드를 바꾼다. 준 필드만 바뀌고 나머지(메모 포함)는 그대로다. 할부·리볼빙·반복 원본에서 만들어진 파생 거래는 앱이 거부하고, 그 거부 문장을 그대로 돌려준다. before/after 와 actionId 를 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { ...ID, description: '거래 id(ft_search_transactions)' },
        date: { ...YMD, description: '거래일' },
        amount: { type: 'integer', minimum: 1, description: '금액(원)' },
        merchant: { type: 'string', maxLength: 200, description: '가맹점' },
        categoryId: { ...ID, description: 'ft_list_categories 의 활성 카테고리 id' },
        paymentMethodId: { ...ID, description: 'ft_list_payment_methods 의 활성 결제수단 id' },
        cardProductId: { ...ID, description: '그 결제수단의 카드 상품 id' },
        paymentStyle: { type: 'string', enum: ['일시불', '할부', '리볼빙'] },
        isOverseas: { type: 'boolean', description: '해외결제' },
        memo: { type: 'string', maxLength: 500, description: '새 메모. 빈 문자열이면 지운다. 응답에는 싣지 않는다' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { ...WRITE, idempotentHint: true },
    write: true,
    async handler(client, args) {
      const before = await client.get(`/api/transactions/${Number(args.id)}`);
      await assertActiveRefs(client, args);
      const body = txBody(before);
      const map = {
        date: 'date', amount: 'amount', merchant: 'merchant', categoryId: 'category_id',
        paymentMethodId: 'payment_method_id', cardProductId: 'card_product_id', paymentStyle: 'payment_style', memo: 'memo',
      };
      for (const [k, col] of Object.entries(map)) if (args[k] !== undefined) body[col] = args[k];
      if (args.isOverseas !== undefined) body.is_overseas = args.isOverseas ? 1 : 0;
      // 결제수단을 바꾸면 카드 상품도 다시 정해야 한다(라우트와 같은 규칙). 안 주면 비운다.
      if (args.paymentMethodId !== undefined && args.cardProductId === undefined
        && Number(args.paymentMethodId) !== Number(before.payment_method_id)) body.card_product_id = null;
      await client.put(`/api/transactions/${Number(args.id)}`, body);
      const after = await client.get(`/api/transactions/${Number(args.id)}`);
      return {
        id: Number(args.id),
        before: projectTxForWrite(before),
        after: projectTxForWrite(after),
        memoChanged: args.memo !== undefined,
        actionId: await lastActionId(client, 'transactions', args.id),
        undo: UNDO_HINT,
      };
    },
  },
  {
    name: 'ft_delete_transaction',
    title: '거래 지우기',
    description: '거래 한 건을 지운다. 파생 거래(할부·리볼빙 등)는 앱이 거부한다 — 원본을 고쳐야 한다. 지우기 전에 사용자에게 어느 거래인지 확인받는다. 지운 것은 actionId 로 되돌릴 수 있다. 여러 건·전체 삭제 툴은 없다.',
    inputSchema: {
      type: 'object',
      properties: { id: { ...ID, description: '거래 id' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
    write: true,
    async handler(client, args) {
      const before = await client.get(`/api/transactions/${Number(args.id)}`);
      await client.del(`/api/transactions/${Number(args.id)}`);
      return {
        deleted: true,
        transaction: projectTxForWrite(before),
        actionId: await lastActionId(client, 'transactions', args.id),
        undo: UNDO_HINT,
      };
    },
  },
  {
    name: 'ft_set_category_budget',
    title: '카테고리 월 예산 바꾸기',
    description: '활성 카테고리 하나의 월 예산을 바꾼다. 0 이면 예산 없음. 이름·대분류는 그대로다.',
    inputSchema: {
      type: 'object',
      properties: {
        categoryId: { ...ID, description: 'ft_list_categories 의 id' },
        monthlyBudget: { type: 'integer', minimum: 0, description: '월 예산(원)' },
      },
      required: ['categoryId', 'monthlyBudget'],
      additionalProperties: false,
    },
    annotations: { ...WRITE, idempotentHint: true },
    write: true,
    async handler(client, args) {
      const cats = (await client.get('/api/categories')) || [];
      const c = cats.find((x) => x.id === Number(args.categoryId));
      if (!c) throw new Error(`카테고리 ${args.categoryId} 는 없거나 지운 카테고리다.`);
      await client.put(`/api/categories/${c.id}`, {
        major_type: c.major_type, name: c.name, monthly_budget: args.monthlyBudget, is_active: c.is_active,
      });
      return {
        categoryId: c.id,
        category: c.name,
        before: won(c.monthly_budget),
        after: won(args.monthlyBudget),
        actionId: await lastActionId(client, 'categories', c.id),
        undo: UNDO_HINT,
      };
    },
  },
  {
    name: 'ft_list_undoable',
    title: 'AI 가 한 변경 목록(되돌리기 후보)',
    description: `MCP 로 한 변경 가운데 아직 되돌리지 않은 것을 최근 순으로 돌려준다(최대 ${UNDOABLE_LIMIT}개 작업). 작업마다 actionId, 시각, 바뀐 표와 건수. 값(변경 전후 내용)은 싣지 않는다.`,
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: UNDOABLE_LIMIT } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get('/api/audit/log?actor=mcp&limit=200');
      const groups = new Map();
      for (const e of (res && res.data) || []) {
        if (e.undone_at) continue;
        const g = groups.get(e.action_id) || { actionId: e.action_id, ts: e.ts, ops: new Set(), tables: new Set(), rows: 0 };
        g.ops.add(e.op);
        g.tables.add(e.table_name);
        g.rows += 1;
        groups.set(e.action_id, g);
      }
      const limit = Math.min(args.limit || 10, UNDOABLE_LIMIT);
      return {
        actions: [...groups.values()].slice(0, limit).map((g) => ({
          actionId: g.actionId, ts: g.ts, ops: [...g.ops], tables: [...g.tables], affectedRows: g.rows,
        })),
        note: '되돌리기는 그 뒤에 같은 행이 또 바뀌었으면 거부된다. 사람이 한 변경은 여기 없다(화면에서 되돌린다).',
      };
    },
  },
  {
    name: 'ft_undo',
    title: 'AI 가 한 변경 되돌리기',
    description: 'MCP 로 한 작업 하나(actionId)를 되돌린다. 사람이 화면에서 한 작업은 되돌리지 않는다. 그 사이에 값이 또 바뀌었으면 앱이 거부하고 이유를 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: { actionId: { type: 'string', minLength: 1, description: '쓰기 툴 응답이나 ft_list_undoable 의 actionId' } },
      required: ['actionId'],
      additionalProperties: false,
    },
    annotations: DESTRUCTIVE,
    write: true,
    async handler(client, args) {
      const res = await client.get('/api/audit/log?actor=all&limit=200');
      const rows = ((res && res.data) || []).filter((e) => e.action_id === args.actionId);
      if (!rows.length) throw new Error('그 actionId 를 최근 변경 이력에서 찾지 못했다. ft_list_undoable 로 확인한다.');
      if (rows.some((e) => e.actor !== 'mcp')) throw new Error('사람이 한 작업이라 MCP 로 되돌리지 않는다. 화면의 설정 > 변경 이력에서 되돌린다.');
      const r = await client.post('/api/audit/undo', { action_id: args.actionId });
      return { undone: true, actionId: args.actionId, reverted: r && r.reverted };
    },
  },
  {
    name: 'ft_list_uncategorized',
    title: '미분류 거래(가맹점별)',
    description: '분류가 «미분류» 인 거래를 가맹점별로 묶어 건수·합계·최근 날짜와 저장된 매핑을 돌려준다. 금액 합이 큰 순서. 가맹점마다 알맞은 카테고리를 골라 ft_categorize_preview 로 넘긴다. 카테고리 id 는 ft_list_categories 에서 고른다. 할부 회차 같은 파생 거래는 대상이 아니다.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { ...YMD, description: '시작일(포함)' },
        to: { ...YMD, description: '끝일(포함)' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '가맹점 수, 기본 50' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/merchant-categories/uncategorized${query({ from: args.from, to: args.to, limit: args.limit })}`);
      return {
        generatedAt: generatedAt(),
        merchantCount: res.merchantCount,
        transactionCount: res.transactionCount,
        total: won(res.total),
        truncated: res.truncated,
        withoutMerchant: { count: res.withoutMerchant.count, total: won(res.withoutMerchant.total) },
        merchants: res.merchants.map((m) => ({
          merchant: m.merchant,
          count: m.count,
          total: won(m.total),
          firstDate: m.firstDate,
          lastDate: m.lastDate,
          sampleDates: m.sampleDates,
          mapping: m.mapping,
        })),
        note: 'mapping.source 가 manual 인 가맹점은 사용자가 직접 정한 분류라 바꾸지 않는다. 가맹점 이름만으로 분류가 애매하면 추측하지 말고 사용자에게 묻는다.',
      };
    },
  },
  {
    name: 'ft_categorize_preview',
    title: '가맹점 분류 미리보기',
    description: '«이 가맹점의 거래를 이 카테고리로» 지시 목록을 받아 무엇이 몇 건 바뀌는지 계산한다. 데이터는 바꾸지 않는다. applyTo=uncategorized(기본)는 미분류 거래만, all_past 는 다른 분류로 된 그 가맹점의 과거 거래까지. remember=true 면 다음부터 쓸 매핑으로도 기억한다. 사용자가 직접 정한 매핑이 있는 가맹점은 conflicts 로 나오고 건너뛴다. 결과를 사용자에게 보여 주고 확인을 받은 뒤 같은 assignments 와 previewToken 으로 ft_categorize_apply 를 부른다.',
    inputSchema: {
      type: 'object',
      properties: { assignments: CATEGORIZE_ASSIGNMENTS },
      required: ['assignments'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.post('/api/merchant-categories/preview', { assignments: args.assignments });
      return {
        count: res.count,
        amount: won(res.amount),
        affected: res.affected.map((a) => ({
          ...a,
          total: won(a.total),
          from: a.from.map((f) => ({ ...f, total: won(f.total) })),
        })),
        conflicts: res.conflicts,
        previewToken: res.preview_token,
        next: '사용자가 확인하면 같은 assignments 와 previewToken 으로 ft_categorize_apply 를 부른다(쓰기 허용 시). 그 사이 데이터가 바뀌면 거부되니 다시 미리본다.',
      };
    },
  },
  {
    name: 'ft_categorize_apply',
    title: '가맹점 분류 적용',
    description: 'ft_categorize_preview 로 본 그대로 분류를 바꾼다. 사용자가 미리보기를 확인한 뒤에만 부른다. 미리보기와 같은 assignments 와 previewToken 이 필요하고, 그 사이 대상이 바뀌었으면 거부된다. 한 번의 적용은 작업 하나라 실행취소 한 번(ft_undo 또는 화면의 되돌리기)에 전부 돌아간다.',
    inputSchema: {
      type: 'object',
      properties: {
        assignments: CATEGORIZE_ASSIGNMENTS,
        previewToken: { type: 'string', minLength: 1 },
      },
      required: ['assignments', 'previewToken'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(client, args) {
      const res = await client.post('/api/merchant-categories/apply', {
        assignments: args.assignments, preview_token: args.previewToken,
      });
      return {
        updated: res.updated,
        remembered: res.remembered,
        skipped: res.skipped,
        actionId: res.action_id,
        undo: res.action_id ? '되돌리려면 화면의 되돌리기 또는 이 actionId 로 실행취소한다.' : null,
      };
    },
  },
  {
    name: 'ft_list_anomalies',
    title: '평소와 다른 결제',
    description: '평소와 다른 결제를 모아 보여준다: 같은 가맹점 이전 결제 중앙값의 3배 이상(amount_spike), 처음 보는 가맹점의 200,000원 이상 결제(new_merchant_large), 같은 금액 3회 뒤 금액 변경(price_change, 구독료 인상 등), 같은 날·금액·가맹점 2건 이상(same_day_duplicate). 할부 중복 후보와 데이터 무결성 문제 건수도 함께 준다. 사기 탐지가 아니라 이 기기에 기록된 거래 기준의 «평소와 다름» 이다. 판단은 사용자에게 맡기고, 정상이라고 하면 ft_dismiss_anomaly 로 기록한다.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { ...YMD, description: '이 날짜부터의 결제를 본다(비교 이력은 그 앞도 쓴다)' },
        to: YMD,
        kinds: { type: 'array', items: { type: 'string', enum: ANOMALY_KINDS }, uniqueItems: true, minItems: 1 },
        includeDismissed: { type: 'boolean', description: '«정상» 처리한 것도 보여줄지. 기본 false' },
        includeOtherChecks: { type: 'boolean', description: '할부 중복 후보·무결성 검사를 같이 볼지. 기본 true' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/anomalies${query({
        from: args.from, to: args.to, kinds: args.kinds, include_dismissed: args.includeDismissed ? 1 : undefined,
      })}`);
      const out = {
        generatedAt: generatedAt(),
        basis: '지출 거래 중 사용자가 직접 넣은 것만 본다(할부 회차·반복 생성·이자 파생 제외). 수입은 보지 않는다.',
        anomalies: (res.data || []).map(projectAnomaly),
        dismissedCount: res.dismissedCount || 0,
      };
      if (args.includeOtherChecks === false) return out;
      const [dup, integrity] = await Promise.all([
        client.get('/api/installments/duplicates'),
        client.get('/api/data-integrity'),
      ]);
      const dups = dup.data || [];
      out.installmentDuplicates = {
        count: dups.length,
        totalAmount: won(dup.total_amount),
        dayWindow: dup.day_window,
        items: dups.slice(0, ANOMALY_DUPLICATES_MAX).map(projectInstallmentDuplicate),
        truncated: dups.length > ANOMALY_DUPLICATES_MAX,
      };
      // 무결성 검사는 이름과 건수만 낸다. 표본에는 승인번호가 섞여 있다.
      out.integrityIssues = (integrity.checks || []).filter((c) => c.count > 0).map((c) => ({ name: c.name, count: c.count }));
      return out;
    },
  },
  {
    name: 'ft_dismiss_anomaly',
    title: '이상 결제 «정상» 처리',
    description: 'ft_list_anomalies 의 항목을 «정상» 으로 기록해 다음부터 목록에서 뺀다(restore=true 면 되돌린다). kind 와 key 는 목록에 나온 값을 그대로 준다. 거래 자체는 바꾸지 않는다. 감사 로그에 mcp 로 남는다.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ANOMALY_KINDS },
        key: { type: 'string', minLength: 1, maxLength: 500 },
        reason: { type: 'string', maxLength: 200, description: '정상이라고 본 이유(선택)' },
        restore: { type: 'boolean', description: 'true 면 «정상» 처리를 되돌린다' },
      },
      required: ['kind', 'key'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(client, args) {
      if (args.restore) {
        const r = await client.post('/api/anomalies/restore', { kind: args.kind, key: args.key });
        return { kind: args.kind, key: args.key, dismissed: false, changed: r.restored > 0 };
      }
      const r = await client.post('/api/anomalies/dismiss', { kind: args.kind, key: args.key, reason: args.reason || null });
      return { kind: args.kind, key: args.key, dismissed: true, changed: r.created > 0 };
    },
  },
  {
    name: 'ft_resolve_period',
    title: '기간 해석',
    description: '«이번 달» «지난주» «작년 3분기» «최근 3개월» 같은 말을 이 기기의 오늘 기준 from/to 로 바꾼다. 주는 월요일 시작, 진행 중인 기간은 오늘까지. 모호하면 ambiguous 와 candidates, 못 알아들으면 resolved=false. 날짜 계산을 직접 하지 말고 이 툴을 쓴다.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, description: '기간 표현' } },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(_client, args) {
      return resolvePeriodText(args.text, localToday());
    },
  },
  {
    name: 'ft_resolve_category',
    title: '카테고리 해석',
    description: '«외식» «술값» 같은 말에 맞는 이 사용자의 카테고리 후보를 점수·이유와 함께 돌려준다. 이름·별칭·그 말이 들어간 가맹점의 거래 분류를 본다. 확정하지 않는다 — ambiguous 면 사용자에게 고르게 한다.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1 } },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      return resolveCategory(client, args.text);
    },
  },
  {
    name: 'ft_resolve_merchant',
    title: '가맹점 해석',
    description: '«스벅» 같은 말에 맞는 실제 저장된 가맹점 이름 후보를 돌려준다. term 은 합계 필터에 쓸 말(가맹점 이름 일부)이고, 고를 수 없으면 null 이다.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1 } },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      return resolveMerchant(client, args.text);
    },
  },
  {
    name: 'ft_spending_query',
    title: '자연어 지출 질의',
    description: '분류·가맹점·기간을 말 그대로 받아 해석하고, 서버가 합산한 지출 합계를 돌려준다. 응답의 interpreted 에 무엇으로 해석했는지가 항상 있다 — 사용자에게 그 해석을 함께 말한다. 해석이 모호하면 합계 없이(answered=false) 후보를 준다. 기간을 안 주면 이번 달.',
    inputSchema: {
      type: 'object',
      properties: {
        categoryText: { type: 'string', description: '분류를 가리키는 말. 예: 외식' },
        categoryIds: { type: 'array', items: ID, description: '이미 고른 분류 id. 주면 categoryText 대신 쓴다' },
        merchantText: { type: 'string', description: '가맹점을 가리키는 말. 예: 스벅' },
        periodText: { type: 'string', description: '기간 표현. 예: 지난달' },
        from: { ...YMD, description: '시작일. to 와 함께 주면 periodText 대신 쓴다' },
        to: { ...YMD, description: '종료일(포함)' },
        groupBy: { type: 'string', enum: ['category', 'merchant', 'month'] },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const interpreted = {};
      const alternatives = [];
      const notes = [];

      // 기간
      if (args.from && args.to) {
        interpreted.period = { resolved: true, from: args.from, to: args.to, label: `${args.from}~${args.to}`, ambiguous: false, source: '직접 지정' };
      } else {
        const text = args.periodText || '이번 달';
        const p = resolvePeriodText(text, localToday());
        interpreted.period = { text, ...p, source: args.periodText ? '해석' : '기본값(이번 달)' };
        if (p.candidates.length > 1) alternatives.push(...p.candidates.slice(1).map((c) => ({ kind: 'period', ...c })));
      }
      if (!interpreted.period.resolved) notes.push(interpreted.period.note || '기간을 해석하지 못했다.');

      // 분류
      let categoryIds = null;
      if (args.categoryIds && args.categoryIds.length) {
        const cats = await client.get('/api/categories?include_inactive=1');
        const used = (cats || []).filter((c) => args.categoryIds.includes(c.id)).map((c) => ({ id: c.id, name: c.name }));
        interpreted.categories = { source: '직접 지정', used, ambiguous: false };
        categoryIds = args.categoryIds;
      } else if (args.categoryText) {
        const r = await resolveCategory(client, args.categoryText);
        const top = r.candidates[0];
        interpreted.categories = {
          text: args.categoryText,
          used: !r.ambiguous && top ? [{ id: top.id, name: top.name }] : [],
          ambiguous: r.ambiguous,
          candidates: r.candidates.slice(0, 5),
        };
        if (!r.ambiguous && top) {
          categoryIds = [top.id];
          alternatives.push(...r.candidates.slice(1, 4).map((c) => ({ kind: 'category', id: c.id, name: c.name, reason: c.reason })));
        } else {
          notes.push(r.candidates.length
            ? `'${args.categoryText}' 에 맞는 분류가 여럿이다. categoryIds 로 골라 다시 부른다.`
            : `'${args.categoryText}' 에 맞는 분류가 없다.`);
        }
      }

      // 가맹점
      let merchantTerms = null;
      if (args.merchantText) {
        const r = await resolveMerchant(client, args.merchantText);
        interpreted.merchant = { text: args.merchantText, terms: r.terms, ambiguous: r.ambiguous, candidates: r.candidates.slice(0, 5) };
        if (r.terms.length) merchantTerms = r.terms;
        else notes.push(`'${args.merchantText}' 에 맞는 가맹점을 하나로 정하지 못했다.`);
      }

      const answered = interpreted.period.resolved
        && (!args.categoryText || categoryIds !== null)
        && (!args.merchantText || merchantTerms !== null);
      const out = { interpreted, answered, generatedAt: generatedAt(), basis: EXPENSE_BASIS };
      if (!answered) return { ...out, total: null, count: null, groups: [], alternatives, notes };

      const spending = (groupBy) => {
        const q = query({
          from: interpreted.period.from,
          to: interpreted.period.to,
          category_id: categoryIds,
          group_by: groupBy,
        });
        const m = (merchantTerms || []).map((t) => `merchant=${encodeURIComponent(t)}`).join('&');
        return client.get(`/api/transactions/summary/spending${q}${m ? `${q ? '&' : '?'}${m}` : ''}`);
      };
      const res = await spending(args.groupBy);
      if (merchantTerms) {
        // 합계만 보면 무엇이 섞였는지 모른다. 실제로 합산된 가맹점 이름을 늘 싣는다.
        const byMerchant = args.groupBy === 'merchant' ? res : await spending('merchant');
        const names = ((byMerchant && byMerchant.groups) || []).map((g) => g.key);
        interpreted.merchant.matchedMerchants = names.slice(0, MATCHED_MERCHANTS_MAX);
        interpreted.merchant.matchedMerchantCount = names.length;
        notes.push(`가맹점 이름에 ${merchantTerms.map((t) => `'${t}'`).join(' 또는 ')} 이 든 결제만 셌다. 다른 이름(운영사 법인명 등)으로 저장된 결제는 빠졌을 수 있다.`);
      }
      return {
        ...out,
        total: won(res && res.total),
        count: (res && res.count) || 0,
        groupBy: args.groupBy || null,
        groups: ((res && res.groups) || []).map((g) => ({ key: g.key, total: won(g.total), count: g.count })),
        alternatives,
        notes,
      };
    },
  },
];

function listTools({ writeEnabled }, tools = TOOLS) {
  return tools.filter((t) => writeEnabled || !t.write);
}

module.exports = {
  TOOLS, listTools, projectCategory, projectPaymentMethod, projectDebt, projectSavings, projectInstallment,
};
