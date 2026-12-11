'use strict';

// 뱅크샐러드 「가계부 내역」 엑셀 가져오기(#816).
//
// 뱅크샐러드 내보내기는 연결된 카드·계좌 전체를 파일 하나로 준다. 카드사마다
// 파일을 따로 받는 것보다 입력이 끊기지 않는다. 대신 카드사 명세서와 다른 점이
// 있어 그대로 넣으면 틀린다:
//
// - 승인번호가 없다 → 중복은 (날짜, 금액, 결제수단) **개수**로 본다. 같은 날 같은
//   금액을 두 번 결제한 것이 실제로 있으므로 "있으면 건너뜀" 이 아니라 기존 건수만큼만
//   건너뛴다.
// - 할부 정보가 없다. 할부 구매가 구매일에 전체 금액으로 한 번 나온다. 할부의 정본은
//   installments 행이고(#269 B안) 거래에는 청구 회차만 파생된다. 그래서 등록된 할부와
//   (결제수단, 구매일, 총액)이 맞는 행은 넣지 않는다. 등록 안 된 새 할부는 구별할 수
//   없다 — 카드사 청구서로 확인해 할부로 등록하는 것은 사용자 몫이다(GUIDE).
// - 환불이 별도 행(지출인데 양수 금액)으로 나온다. 같은 파일의 앞선 결제와 짝이 맞으면
//   둘 다 넣지 않고, 짝이 없으면(원 결제가 이미 앱에 있는 경우 등) 음수로 넣는다.
// - 반복 규칙이 만든 거래(origin='recurring')는 예상 청구일에 찍혀 실제 결제일과
//   며칠 어긋난다. 같은 결제수단·금액이고 ±RECURRING_WINDOW_DAYS 안이면 이미 있는
//   것으로 본다.
//
// 이 서비스는 계획만 세우고(planImport) 쓰기는 applyPlan 한 곳에서 한다.
// 미리보기와 실행이 같은 계획을 쓰므로 건수가 어긋나지 않는다.

const XLSX = require('xlsx');
const db = require('../db/init');
const { UserInputError } = require('../utils/errors');

const SHEET_NAME = '가계부 내역';
const REQUIRED_HEADERS = ['날짜', '타입', '금액', '결제수단'];
const HEADER_SCAN_ROWS = 20;
const EXPENSE_TYPE = '지출';
const RECURRING_WINDOW_DAYS = 3;
// 이 이름의 결제수단은 카드사가 아니라 분류용 기본값이다(init.js 시드). 키워드
// 자동 매핑에서 빼지 않으면 "체크카드" 가 들어간 모든 결제수단이 여기에 붙는다.
const GENERIC_CARD_KEYS = new Set(['신용', '체크']);

const SKIP_REASONS = ['before_cutoff', 'refund_pair', 'installment', 'recurring', 'duplicate'];

function cellText(v) {
  return v == null ? '' : String(v).trim();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// 엑셀 날짜(serial), Date, 'YYYY-MM-DD' · 'YYYY.MM.DD' · 'YYYY/MM/DD' 를 받는다.
function toIsoDate(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = XLSX.SSF.parse_date_code(v);
    if (d && d.y) return `${d.y}-${pad2(d.m)}-${pad2(d.d)}`;
    return null;
  }
  const m = cellText(v).match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  return m ? `${m[1]}-${pad2(m[2])}-${pad2(m[3])}` : null;
}

function toAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  const s = cellText(v).replace(/[,\s원]/g, '');
  if (!/^[-+]?\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(Number(s));
}

function findHeaderRow(data) {
  for (let r = 0; r < Math.min(data.length, HEADER_SCAN_ROWS); r++) {
    const vals = (data[r] || []).map(cellText);
    if (REQUIRED_HEADERS.every((h) => vals.includes(h))) {
      const index = {};
      vals.forEach((h, i) => { if (h && !(h in index)) index[h] = i; });
      return { row: r, index };
    }
  }
  throw new UserInputError('뱅크샐러드 「가계부 내역」 열 제목(날짜·타입·금액·결제수단)을 찾지 못했습니다. 뱅크샐러드에서 내려받은 원본 엑셀인지 확인해 주세요.');
}

/**
 * 엑셀 버퍼 → 지출 행 목록. 지출이 아닌 행(수입·이체)은 개수만 센다.
 * 읽을 수 없는 지출 행은 invalid 로 따로 돌려준다(가맹점명이 들어 있어 로그로 남기지 않는다).
 */
function parseBanksalad(buffer) {
  let workbook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer' });
  } catch {
    throw new UserInputError('엑셀 파일을 해석할 수 없습니다. 파일이 손상됐거나 지원하지 않는 형식입니다.');
  }
  const sheet = workbook.Sheets[SHEET_NAME];
  if (!sheet) {
    throw new UserInputError(`「${SHEET_NAME}」 시트가 없습니다. 뱅크샐러드 가계부 내보내기 파일인지 확인해 주세요.`);
  }
  const data = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
  const { row: headerRow, index } = findHeaderRow(data);
  const col = (cells, name) => (index[name] === undefined ? null : cells[index[name]]);

  const expenses = [];
  const invalid = [];
  let otherTypes = 0;
  let zeroAmount = 0;
  for (let r = headerRow + 1; r < data.length; r++) {
    const cells = data[r] || [];
    if (cells.every((c) => cellText(c) === '')) continue;
    if (cellText(col(cells, '타입')) !== EXPENSE_TYPE) { otherTypes++; continue; }
    const date = toIsoDate(col(cells, '날짜'));
    const amount = toAmount(col(cells, '금액'));
    const method = cellText(col(cells, '결제수단'));
    // 금액 0 행은 실제 파일에 섞여 나온다(결제 없는 기록). 넣을 것이 없으니 개수만 센다.
    if (amount === 0) { zeroAmount++; continue; }
    if (!date || amount === null || !method) {
      invalid.push({ line: r + 1, reason: !date ? '날짜' : amount === null ? '금액' : '결제수단' });
      continue;
    }
    expenses.push({
      line: r + 1,
      date,
      time: cellText(col(cells, '시간')),
      major: cellText(col(cells, '대분류')),
      minor: cellText(col(cells, '소분류')),
      merchant: cellText(col(cells, '내용')),
      // 뱅크샐러드는 지출을 음수로, 환불을 양수로 적는다.
      rawAmount: amount,
      currency: cellText(col(cells, '화폐')) || 'KRW',
      method,
      memo: cellText(col(cells, '메모')),
    });
  }
  return { expenses, invalid, otherTypes, zeroAmount };
}

function cardKey(paymentMethodName) {
  const m = /^(.+?)\s*카드$/.exec(paymentMethodName);
  if (!m) return null;
  const key = m[1].trim();
  return key && !GENERIC_CARD_KEYS.has(key) ? key : null;
}

/**
 * 뱅크샐러드 결제수단 이름 → payment_methods 행.
 * overrides[method] 가 문자열이면 그 이름의 결제수단, null 이면 가져오지 않음.
 * 없으면 카드사 키워드(「신한카드」 → 「신한」)가 **하나만** 들어 있을 때 붙인다.
 */
function resolveMethod(method, paymentMethods, overrides) {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, method)) {
    const target = overrides[method];
    if (target === null) return { pm: null, reason: 'excluded' };
    const pm = paymentMethods.find((p) => p.name === target);
    return pm ? { pm, reason: 'override' } : { pm: null, reason: 'override_not_found' };
  }
  if (!method.includes('카드')) return { pm: null, reason: 'not_card' };
  const hits = paymentMethods.filter((p) => {
    const key = cardKey(p.name);
    return key && method.includes(key);
  });
  if (hits.length === 1) return { pm: hits[0], reason: 'keyword' };
  return { pm: null, reason: hits.length === 0 ? 'no_match' : 'ambiguous' };
}

function resolveCategory(row, categories, overrides) {
  const keys = [`${row.major}/${row.minor}`, row.major];
  for (const k of keys) {
    if (overrides && overrides[k]) {
      const { major_type, name } = overrides[k];
      const c = categories.find((x) => x.major_type === major_type && x.name === name);
      if (c) return c.id;
    }
  }
  for (const name of [row.minor, row.major]) {
    if (!name) continue;
    const hits = categories.filter((c) => c.name === name);
    if (hits.length === 1) return hits[0].id;
  }
  return null;
}

function daysBetween(a, b) {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;
}

function shiftDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function buildMemo(row) {
  const cat = [row.major, row.minor].filter(Boolean).join('>');
  const parts = [`뱅크샐러드${cat ? `: ${cat}` : ''}`];
  if (row.currency && row.currency !== 'KRW') parts.push(row.currency);
  if (row.memo) parts.push(row.memo);
  return parts.join(' · ');
}

// 같은 파일 안의 환불(양수)을 그 앞의 같은 결제수단·같은 금액 결제와 짝짓는다.
// 가장 가까운 앞선 결제를 고른다. 짝지어진 두 행은 넣지 않는다.
function pairRefunds(rows) {
  const paired = new Set();
  const refunds = rows.filter((r) => r.rawAmount > 0);
  for (const refund of refunds) {
    let best = null;
    for (const r of rows) {
      if (r.rawAmount !== -refund.rawAmount || r.pmId !== refund.pmId) continue;
      if (paired.has(r) || r.date > refund.date) continue;
      if (!best || r.date > best.date) best = r;
    }
    if (best) { paired.add(best); paired.add(refund); }
  }
  return paired;
}

function emptyMethodSummary(method, resolution) {
  const skipped = {};
  for (const k of SKIP_REASONS) skipped[k] = 0;
  return {
    method,
    paymentMethod: resolution.pm ? resolution.pm.name : null,
    paymentMethodId: resolution.pm ? resolution.pm.id : null,
    mapping: resolution.reason,
    cutoff: null,
    rows: 0,
    new: 0,
    newAmount: 0,
    refunds: 0,
    skipped,
  };
}

function loadReference() {
  return {
    paymentMethods: db.prepare('SELECT id, name, type FROM payment_methods').all(),
    categories: db.prepare('SELECT id, major_type, name FROM categories').all(),
    cutoffStmt: db.prepare(
      "SELECT MAX(date) AS d FROM transactions WHERE payment_method_id = ? AND COALESCE(origin, 'manual') = 'manual'"
    ),
    existingCountStmt: db.prepare(
      'SELECT COUNT(*) AS c FROM transactions WHERE payment_method_id = ? AND date = ? AND amount = ?'
    ),
    installmentsStmt: db.prepare(
      'SELECT id, purchase_date, total_amount FROM installments WHERE payment_method_id = ?'
    ),
    recurringStmt: db.prepare(
      "SELECT id, date, amount FROM transactions WHERE payment_method_id = ? AND origin = 'recurring' AND date >= ?"
    ),
  };
}

/**
 * 파싱된 지출 행 → 넣을 행과 결제수단별 요약. DB 를 바꾸지 않는다.
 * @param {{expenses: object[]}} parsed
 * @param {{paymentMethods?: object, categories?: object}} overrides 로컬 매핑 파일 내용
 */
function planImport(parsed, overrides = {}) {
  const ref = loadReference();
  const byMethod = new Map();
  const toInsert = [];

  for (const row of parsed.expenses) {
    if (!byMethod.has(row.method)) {
      const resolution = resolveMethod(row.method, ref.paymentMethods, overrides.paymentMethods);
      const summary = emptyMethodSummary(row.method, resolution);
      if (resolution.pm) summary.cutoff = ref.cutoffStmt.get(resolution.pm.id).d || null;
      byMethod.set(row.method, { summary, rows: [] });
    }
    const entry = byMethod.get(row.method);
    entry.summary.rows++;
    entry.rows.push({ ...row, pmId: entry.summary.paymentMethodId });
  }

  // 판정은 **앱 결제수단 단위**로 한다. 뱅크샐러드 결제수단 여러 개(같은 카드사의 카드
  // 두 장)가 한 결제수단으로 모이면, 기준일·할부·반복 거래·기존 건수를 같이 나눠 써야
  // 한 거래를 두 번 건너뛰거나 두 번 넣지 않는다. 건수는 원래 뱅크샐러드 결제수단에 센다.
  const byPm = new Map();
  for (const { summary, rows } of byMethod.values()) {
    if (!summary.paymentMethodId) continue;
    if (!byPm.has(summary.paymentMethodId)) byPm.set(summary.paymentMethodId, []);
    byPm.get(summary.paymentMethodId).push(...rows);
  }
  const summaryOf = (r) => byMethod.get(r.method).summary;

  for (const [pmId, rows] of byPm) {
    const cutoff = ref.cutoffStmt.get(pmId).d || null;

    // 기준일 **이전** 은 이미 앱에 있는 기간이다. 기준일 당일은 일부만 들어 있을 수
    // 있어 아래 개수 기준 중복 판정에 맡긴다.
    const live = [];
    for (const r of rows) {
      if (cutoff && r.date < cutoff) summaryOf(r).skipped.before_cutoff++;
      else live.push(r);
    }

    const paired = pairRefunds(live);
    for (const r of paired) summaryOf(r).skipped.refund_pair++;

    const installments = ref.installmentsStmt.all(pmId);
    const usedInstallments = new Set();
    const minDate = live.reduce((m, r) => (m && m < r.date ? m : r.date), null);
    // 반복 거래가 실제 결제보다 며칠 앞설 수 있어 창 크기만큼 앞에서부터 읽는다.
    const recurring = minDate ? ref.recurringStmt.all(pmId, shiftDays(minDate, -RECURRING_WINDOW_DAYS)) : [];
    const usedRecurring = new Set();
    const seenKeys = new Map();

    const ordered = live.filter((r) => !paired.has(r)).sort((a, b) =>
      a.date === b.date ? a.line - b.line : (a.date < b.date ? -1 : 1));

    for (const r of ordered) {
      const summary = summaryOf(r);
      const amount = -r.rawAmount; // 지출 → 양수, 환불 → 음수
      if (amount > 0) {
        const inst = installments.find((i) =>
          !usedInstallments.has(i.id) && i.purchase_date === r.date && i.total_amount === amount);
        if (inst) { usedInstallments.add(inst.id); summary.skipped.installment++; continue; }

        const rec = recurring.find((t) =>
          !usedRecurring.has(t.id) && t.amount === amount && daysBetween(t.date, r.date) <= RECURRING_WINDOW_DAYS);
        if (rec) { usedRecurring.add(rec.id); summary.skipped.recurring++; continue; }
      }

      const key = `${r.date}|${amount}`;
      const seen = (seenKeys.get(key) || 0) + 1;
      seenKeys.set(key, seen);
      if (seen <= ref.existingCountStmt.get(pmId, r.date, amount).c) {
        summary.skipped.duplicate++;
        continue;
      }

      summary.new++;
      summary.newAmount += amount;
      if (amount < 0) summary.refunds++;
      toInsert.push({
        date: r.date,
        amount,
        payment_method_id: pmId,
        merchant: r.merchant || null,
        memo: buildMemo(r),
        category_id: resolveCategory(r, ref.categories, overrides.categories),
      });
    }
  }

  const methods = [...byMethod.values()].map((e) => e.summary);
  const unmapped = methods.filter((m) => !m.paymentMethodId).map((m) => ({ method: m.method, rows: m.rows, reason: m.mapping }));
  const totals = { new: 0, newAmount: 0, categorized: 0 };
  for (const t of toInsert) {
    totals.new++;
    totals.newAmount += t.amount;
    if (t.category_id) totals.categorized++;
  }
  return {
    toInsert,
    summary: {
      expenseRows: parsed.expenses.length,
      otherTypeRows: parsed.otherTypes || 0,
      zeroAmountRows: parsed.zeroAmount || 0,
      invalid: parsed.invalid || [],
      methods: methods.filter((m) => m.paymentMethodId),
      unmapped,
      totals,
    },
  };
}

function getOrCreateUncategorized() {
  const existing = db.prepare("SELECT id FROM categories WHERE major_type = '미분류' AND name = '미분류'").get();
  if (existing) return existing.id;
  return db.prepare("INSERT INTO categories (major_type, name) VALUES ('미분류', '미분류')").run().lastInsertRowid;
}

// 계획대로 넣는다. 한 트랜잭션이라 중간에 실패하면 아무것도 남지 않는다.
function applyPlan(plan) {
  const insert = db.prepare(`
    INSERT INTO transactions (date, category_id, amount, payment_method_id, payment_style, merchant, memo)
    VALUES (?, ?, ?, ?, '일시불', ?, ?)
  `);
  let imported = 0;
  db.transaction(() => {
    const uncategorized = plan.toInsert.some((t) => !t.category_id) ? getOrCreateUncategorized() : null;
    for (const t of plan.toInsert) {
      insert.run(t.date, t.category_id || uncategorized, t.amount, t.payment_method_id, t.merchant, t.memo);
      imported++;
    }
  })();
  return imported;
}

module.exports = {
  parseBanksalad, planImport, applyPlan,
  resolveMethod, cardKey, toIsoDate, toAmount, pairRefunds,
  SHEET_NAME, RECURRING_WINDOW_DAYS,
};
