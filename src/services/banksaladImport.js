'use strict';

// 뱅크샐러드 「가계부 내역」 엑셀 가져오기(#816).
//
// 뱅크샐러드 내보내기는 연결된 카드·계좌 전체를 파일 하나로 준다. 카드사마다
// 파일을 따로 받는 것보다 입력이 끊기지 않는다. 대신 카드사 명세서와 다른 점이
// 있어 그대로 넣으면 틀린다:
//
// - 승인번호가 없다 → 기존 거래와는 (결제수단, 금액, 날짜 ±1일)로 맞춘다. 앱에 손으로
//   넣은 날짜가 매입일·승인일 차이로 하루 어긋나는 경우가 실데이터에 있다. 기존 거래
//   하나는 파일 행 하나에만 쓰인다 — 같은 날 같은 금액을 두 번 결제한 것을 지우지 않는다.
//   반복 규칙이 만든 거래(origin='recurring')는 예상일에 찍혀 ±RECURRING_WINDOW_DAYS 로 본다.
//   「마지막 입력일 이후만」 같은 기준일은 두지 않는다. 앱 기록이 띄엄띄엄이라 기준일이
//   있으면 그 앞의 빈 기간이 끝내 채워지지 않는다(#818).
// - 할부 정보가 없다. 할부 구매가 구매일에 총액으로 한 번 나오기도 하고, 간편결제 할부는
//   매달 청구액으로 나오기도 한다. 할부의 정본은 installments 행이고(#269 B안) 거래에는
//   청구 회차만 파생된다. 그래서 등록된 할부와 (결제수단, 구매일, 총액)이 맞거나,
//   (결제수단, 월 청구액)이 맞고 날짜가 그 할부의 구매월~마지막 청구월 안이면 넣지 않는다.
//   등록 안 된 새 할부는 구별할 수 없다 — 청구서로 확인해 등록하는 것은 사용자 몫이다(GUIDE).
// - 환불이 별도 행(지출인데 양수 금액)으로 나온다. 같은 파일의 앞선 결제(같은 결제수단 우선,
//   없으면 다른 결제수단)와 짝이 맞으면 둘 다 넣지 않는다. 짝이 없으면 앱에 이미 있는 같은
//   결제수단·금액의 결제(90일 안)를 찾아 있으면 음수로 넣고, 그것도 없으면 넣지 않고
//   목록(unpairedRefunds)으로 돌려준다. 캐시백·부분 취소를 지출 감소로 넣으면 그 달 지출이
//   음수까지 내려간다.
// - 간편결제는 연결된 카드 결제와 같은 돈이 두 줄로 나온다. 카드가 아닌 결제수단(유형이
//   신용·체크가 아닌 것)으로 매핑된 행은 같은 날·같은 금액의 카드 결제가 파일이나 앱에
//   있으면 넣지 않는다(paid_by_card).
// - 간편결제로 산 카드 할부는 회차가 간편결제 쪽 행으로 찍힌다. 카드가 아닌 결제수단의 행은
//   자기 결제수단의 할부에 더해 카드 결제수단에 등록된 할부도 같은 규칙으로 본다(#820).
//   할부 한 건의 달별 회차는 결제수단과 상관없이 한 번만 쓴다.
// - 부분 취소된 할부·할부 전환처럼 규칙으로 맞출 수 없는 행은 로컬 매핑 파일의 exclude
//   목록(날짜, 파일 금액 그대로, 선택: 결제수단·내용)으로 하나씩 뺀다(#820). 환불 짝짓기보다
//   먼저 적용하고, 어떤 행에도 안 맞은 항목은 excludeUnmatched 로 돌려준다.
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

const REFUND_LOOKBACK_DAYS = 90;
const CARD_TYPES = new Set(['신용', '체크']);

const SKIP_REASONS = ['before_since', 'excluded', 'refund_pair', 'refund_unpaired', 'installment', 'recurring', 'duplicate', 'paid_by_card'];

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

function monthOf(isoDate) {
  return isoDate.slice(0, 7);
}

function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${pad2((t % 12) + 1)}`;
}

function byDateLine(a, b) {
  return a.date === b.date ? a.line - b.line : (a.date < b.date ? -1 : 1);
}

// 같은 파일 안의 환불(양수)을 앞선 같은 금액 결제와 짝짓는다. 같은 결제수단을 먼저,
// 없으면 다른 결제수단에서 가장 가까운 앞선 결제를 고른다(간편결제로 사고 카드로
// 환불되는 경우). 짝지어진 두 행은 넣지 않는다.
function pairRefunds(rows) {
  const paired = new Set();
  const refunds = rows.filter((r) => r.rawAmount > 0).sort(byDateLine);
  for (const refund of refunds) {
    let best = null;
    for (const samePmOnly of [true, false]) {
      for (const r of rows) {
        if (r.rawAmount !== -refund.rawAmount || paired.has(r) || r.date > refund.date) continue;
        if (samePmOnly && r.pmId !== refund.pmId) continue;
        if (!best || r.date > best.date) best = r;
      }
      if (best) break;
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
    paymentMethodType: resolution.pm ? resolution.pm.type : null,
    mapping: resolution.reason,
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
    existingStmt: db.prepare(
      "SELECT id, date, amount, COALESCE(origin, 'manual') AS origin FROM transactions WHERE payment_method_id = ? AND date BETWEEN ? AND ?"
    ),
    installments: db.prepare(`
      SELECT i.id, i.purchase_date, i.total_amount, i.months, i.monthly_amount, i.fee_per_month, i.start_billing_month,
             i.payment_method_id, p.type AS pm_type
      FROM installments i LEFT JOIN payment_methods p ON p.id = i.payment_method_id`).all(),
    cardTxCountStmt: db.prepare(`
      SELECT COUNT(*) AS c FROM transactions t JOIN payment_methods p ON p.id = t.payment_method_id
      WHERE t.date = ? AND t.amount = ? AND p.type IN ('신용', '체크')`),
  };
}

// 기존 거래 중 이 행과 같은 결제로 볼 것을 하나 고른다. 날짜가 가까운 것을 먼저 쓴다.
function takeExisting(existing, used, r, amount) {
  let best = null;
  let bestDays = Infinity;
  for (const t of existing) {
    if (used.has(t.id) || t.amount !== amount) continue;
    const days = daysBetween(t.date, r.date);
    const window = t.origin === 'recurring' ? RECURRING_WINDOW_DAYS : 1;
    if (days <= window && days < bestDays) { best = t; bestDays = days; }
  }
  if (best) used.add(best.id);
  return best;
}

function takeInstallment(installments, used, r, amount) {
  const month = monthOf(r.date);
  for (const i of installments) {
    if (used.has(`t${i.id}`) || i.purchase_date !== r.date || i.total_amount !== amount) continue;
    used.add(`t${i.id}`);
    return i;
  }
  // 월 청구액은 매달 같은 금액이 나오므로 할부 하나가 여러 행을 덮는다(달마다 한 번).
  for (const i of installments) {
    const monthly = [i.monthly_amount, i.monthly_amount + (i.fee_per_month || 0)];
    if (!monthly.includes(amount)) continue;
    const first = monthOf(i.purchase_date);
    const last = addMonths(i.start_billing_month, i.months - 1);
    const key = `m${i.id}:${month}`;
    if (month < first || month > last || used.has(key)) continue;
    used.add(key);
    return i;
  }
  return null;
}

// 매핑 파일의 exclude 목록을 검사한다. 틀린 항목을 조용히 무시하면 빼려던 행이 들어간다.
function normalizeExclude(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new UserInputError('banksalad-mapping.json 의 exclude 는 배열이어야 합니다.');
  return list.map((e, index) => {
    const ok = e && typeof e === 'object' && toIsoDate(e.date) === e.date && Number.isInteger(e.amount)
      && (e.method === undefined || typeof e.method === 'string')
      && (e.merchant === undefined || typeof e.merchant === 'string');
    if (!ok) {
      throw new UserInputError(`banksalad-mapping.json 의 exclude ${index + 1}번째 항목이 잘못됐습니다. {"date": "YYYY-MM-DD", "amount": 파일 금액(정수, 부호 포함)} 형식이어야 합니다.`);
    }
    return { index, date: e.date, amount: e.amount, method: e.method, merchant: e.merchant };
  });
}

// exclude 항목 하나가 행 하나를 뺀다. 파일 순서대로 앞선 행부터 쓴다.
function applyExclude(rows, entries) {
  const excluded = new Set();
  const unmatched = [];
  for (const e of entries) {
    const hit = rows.find((r) => !excluded.has(r) && r.date === e.date && r.rawAmount === e.amount
      && (e.method === undefined || r.method === e.method)
      && (e.merchant === undefined || r.merchant === e.merchant));
    if (hit) excluded.add(hit);
    else unmatched.push(e);
  }
  return { excluded, unmatched };
}

/**
 * 파싱된 지출 행 → 넣을 행과 결제수단별 요약. DB 를 바꾸지 않는다.
 * @param {{expenses: object[]}} parsed
 * @param {{paymentMethods?: object, categories?: object, exclude?: object[]}} overrides 로컬 매핑 파일 내용
 * @param {{since?: string}} options since(YYYY-MM-DD) 이전 행은 넣지 않는다
 */
function planImport(parsed, overrides = {}, options = {}) {
  const exclude = normalizeExclude(overrides.exclude);
  const ref = loadReference();
  const since = options.since || null;
  const byMethod = new Map();
  const toInsert = [];
  const unpairedRefunds = [];

  for (const row of parsed.expenses) {
    if (!byMethod.has(row.method)) {
      const resolution = resolveMethod(row.method, ref.paymentMethods, overrides.paymentMethods);
      byMethod.set(row.method, { summary: emptyMethodSummary(row.method, resolution), rows: [] });
    }
    const entry = byMethod.get(row.method);
    entry.summary.rows++;
    entry.rows.push({ ...row, pmId: entry.summary.paymentMethodId, pmType: entry.summary.paymentMethodType });
  }
  const summaryOf = (r) => byMethod.get(r.method).summary;

  const live = [];
  for (const { summary, rows } of byMethod.values()) {
    if (!summary.paymentMethodId) continue;
    for (const r of rows) {
      if (since && r.date < since) summary.skipped.before_since++;
      else live.push(r);
    }
  }

  const { excluded, unmatched: excludeUnmatched } = applyExclude(live, exclude);
  for (const r of excluded) summaryOf(r).skipped.excluded++;
  const remaining = live.filter((r) => !excluded.has(r));

  const paired = pairRefunds(remaining);
  for (const r of paired) summaryOf(r).skipped.refund_pair++;

  // 간편결제 대조용: 파일 안 카드 결제의 (날짜, 금액)별 개수.
  const fileCardCount = new Map();
  for (const r of remaining) {
    if (r.rawAmount < 0 && CARD_TYPES.has(r.pmType)) {
      const k = `${r.date}|${-r.rawAmount}`;
      fileCardCount.set(k, (fileCardCount.get(k) || 0) + 1);
    }
  }
  const crossUsed = new Map();
  // 할부 회차는 결제수단을 가리지 않고 한 번만 쓴다(카드 행·간편결제 행이 같은 회차를 두 번 지우지 않게).
  const usedInstallments = new Set();

  // 카드 결제수단을 먼저 판정한다. 간편결제 행이 카드 결제와 겹치는지 볼 때 카드 쪽은
  // 이미 정해져 있어야 한다.
  const byPm = new Map();
  for (const r of remaining) {
    if (paired.has(r)) continue;
    if (!byPm.has(r.pmId)) byPm.set(r.pmId, []);
    byPm.get(r.pmId).push(r);
  }
  const pmOrder = [...byPm.keys()].sort((a, b) => {
    const ca = CARD_TYPES.has(byPm.get(a)[0].pmType) ? 0 : 1;
    const cb = CARD_TYPES.has(byPm.get(b)[0].pmType) ? 0 : 1;
    return ca - cb || a - b;
  });

  for (const pmId of pmOrder) {
    const rows = byPm.get(pmId).sort(byDateLine);
    const isCard = CARD_TYPES.has(rows[0].pmType);
    const minDate = shiftDays(rows[0].date, -REFUND_LOOKBACK_DAYS);
    const maxDate = shiftDays(rows[rows.length - 1].date, RECURRING_WINDOW_DAYS);
    const existing = ref.existingStmt.all(pmId, minDate, maxDate);
    const usedExisting = new Set();
    // 카드가 아닌 결제수단(간편결제)은 카드에 등록된 할부도 본다. 자기 결제수단 할부를 먼저.
    const installments = [
      ...ref.installments.filter((i) => i.payment_method_id === pmId),
      ...(isCard ? [] : ref.installments.filter((i) => i.payment_method_id !== pmId && CARD_TYPES.has(i.pm_type))),
    ];

    for (const r of rows) {
      const summary = summaryOf(r);
      const amount = -r.rawAmount; // 지출 → 양수, 환불 → 음수

      if (amount < 0) {
        // 짝 없는 환불: 앱에 원 결제가 있으면 음수로 넣고, 없으면 사용자에게 넘긴다.
        const original = existing.find((t) => !usedExisting.has(t.id) && t.amount === -amount
          && t.date <= r.date && daysBetween(t.date, r.date) <= REFUND_LOOKBACK_DAYS);
        if (!original) {
          summary.skipped.refund_unpaired++;
          unpairedRefunds.push({ method: r.method, date: r.date, amount, merchant: r.merchant });
          continue;
        }
        usedExisting.add(original.id);
      } else {
        if (takeInstallment(installments, usedInstallments, r, amount)) { summary.skipped.installment++; continue; }
        const hit = takeExisting(existing, usedExisting, r, amount);
        if (hit) { summary.skipped[hit.origin === 'recurring' ? 'recurring' : 'duplicate']++; continue; }
        if (!isCard) {
          const k = `${r.date}|${amount}`;
          const available = Math.max(fileCardCount.get(k) || 0, ref.cardTxCountStmt.get(r.date, amount).c);
          const usedCount = crossUsed.get(k) || 0;
          if (usedCount < available) {
            crossUsed.set(k, usedCount + 1);
            summary.skipped.paid_by_card++;
            continue;
          }
        }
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
  const totals = { new: 0, newAmount: 0, categorized: 0, byMonth: {} };
  for (const t of toInsert) {
    totals.new++;
    totals.newAmount += t.amount;
    if (t.category_id) totals.categorized++;
    const m = monthOf(t.date);
    if (!totals.byMonth[m]) totals.byMonth[m] = { count: 0, amount: 0 };
    totals.byMonth[m].count++;
    totals.byMonth[m].amount += t.amount;
  }
  return {
    toInsert,
    summary: {
      since,
      expenseRows: parsed.expenses.length,
      otherTypeRows: parsed.otherTypes || 0,
      zeroAmountRows: parsed.zeroAmount || 0,
      invalid: parsed.invalid || [],
      methods: methods.filter((m) => m.paymentMethodId),
      unmapped,
      unpairedRefunds,
      excludeUnmatched,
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
  resolveMethod, cardKey, toIsoDate, toAmount, pairRefunds, normalizeExclude,
  SHEET_NAME, RECURRING_WINDOW_DAYS,
};
