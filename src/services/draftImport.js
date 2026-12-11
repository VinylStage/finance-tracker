'use strict';
const crypto = require('node:crypto');
const { isRealDate } = require('../utils/period');
const { merchantMatches, daysApart } = require('./installmentDuplicates');

// 영수증·명세서·문자에서 읽어 낸 거래 초안을 받아 검증 → 중복 판정 → 확인 → 저장(#748).
//
// 파싱은 클라이언트 쪽 LLM 이 한다. 이 앱은 구조화된 초안만 받는다. 이미지·원문은 오지 않는다.
//
// ─────────────────────────────────────────────────────────────────────────
// 카드번호·승인번호·계좌번호
//
// 초안 스키마에 그 필드가 없다. 받을 자리가 없으면 저장될 수 없다. 그래도 가맹점·메모 칸에
// 섞여 들어올 수 있어, 숫자(또는 마스킹 *)가 12자리 이상 이어지면 그 행을 **거부한다.**
// 잘라서 저장하지 않는다 — 조용히 고치면 사용자는 원문이 저장됐다고 믿는다.
//
// ─────────────────────────────────────────────────────────────────────────
// 할부
//
// 할부의 정본은 installments 행이고 거래내역에는 청구 회차만 파생된다(ADR 0001, #269).
// 할부 초안을 일반 거래로 넣으면 이중 계산이 된다. 할부 등록에는 첫 청구월·월 납입액·수수료가
// 필요한데 영수증만으로는 알 수 없으므로, 할부 초안은 저장하지 않고 «할부 화면에서 등록» 으로
// 돌려준다.

const SOURCES = ['receipt', 'statement', 'sms', 'other'];
const MAX_ROWS = 200;
const MAX_MERCHANT = 100;
const MAX_MEMO = 200;
// 숫자 또는 *, 사이에 공백·하이픈 하나까지. 12자 이상 이어지고 숫자가 4개 이상이면 카드·계좌번호형.
// 휴대폰 번호(11자리)는 걸리지 않는다.
const LONG_NUMBER = /[0-9*](?:[\s-]?[0-9*]){11,}/g;
// 중복 대조 범위. 승인일과 매입일이 하루 어긋나는 일이 흔하다.
const DUP_DAYS = 1;

function looksLikeAccountNumber(text) {
  if (typeof text !== 'string') return false;
  const hits = text.match(LONG_NUMBER) || [];
  return hits.some((h) => (h.match(/[0-9]/g) || []).length >= 4);
}

function bad(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

// 행 하나를 검사하고 정규화한다. 틀린 행은 errors 를 달고 valid=false 로 둔다(전체를 거부하지 않는다).
function normalizeRow(raw, idx) {
  const errors = [];
  const r = raw && typeof raw === 'object' ? raw : {};
  const date = typeof r.date === 'string' ? r.date : '';
  if (!isRealDate(date)) errors.push('date 는 YYYY-MM-DD 의 실제 날짜여야 해요.');
  const amount = Number(r.amount);
  if (!Number.isInteger(amount) || amount === 0) errors.push('amount 는 0 이 아닌 정수(원)여야 해요.');
  const merchant = typeof r.merchant === 'string' ? r.merchant.trim() : '';
  if (!merchant) errors.push('merchant 가 비었어요.');
  if (merchant.length > MAX_MERCHANT) errors.push(`merchant 는 ${MAX_MERCHANT}자까지예요.`);
  const memo = typeof r.memo === 'string' ? r.memo.trim() : '';
  if (memo.length > MAX_MEMO) errors.push(`memo 는 ${MAX_MEMO}자까지예요.`);
  if (looksLikeAccountNumber(merchant) || looksLikeAccountNumber(memo)) {
    errors.push('카드번호·계좌번호로 보이는 긴 숫자가 있어요. 그 부분을 빼고 다시 보내 주세요.');
  }
  const months = r.installmentMonths === undefined || r.installmentMonths === null ? 1 : Number(r.installmentMonths);
  if (!Number.isInteger(months) || months < 1 || months > 60) errors.push('installmentMonths 는 1~60 정수예요.');
  const categoryId = r.categoryId === undefined || r.categoryId === null ? null : Number(r.categoryId);
  if (categoryId !== null && !Number.isInteger(categoryId)) errors.push('categoryId 는 정수예요.');
  const paymentMethodId = r.paymentMethodId === undefined || r.paymentMethodId === null ? null : Number(r.paymentMethodId);
  if (paymentMethodId !== null && !Number.isInteger(paymentMethodId)) errors.push('paymentMethodId 는 정수예요.');
  const hint = typeof r.paymentMethodHint === 'string' ? r.paymentMethodHint.trim() : '';
  return {
    idx,
    errors,
    row: {
      date, amount, merchant, memo: memo || null, installmentMonths: months,
      categoryId, paymentMethodId, paymentMethodHint: hint || null,
    },
  };
}

function resolvePaymentMethod(db, row, warnings) {
  const active = db.prepare('SELECT id, name FROM payment_methods WHERE COALESCE(is_active, 1) = 1').all();
  if (row.paymentMethodId !== null) {
    const pm = active.find((p) => p.id === row.paymentMethodId);
    if (!pm) return { error: `결제수단(${row.paymentMethodId})이 없거나 삭제됐어요.` };
    return { id: pm.id, name: pm.name };
  }
  if (!row.paymentMethodHint) return { id: null, name: null };
  const hint = row.paymentMethodHint.toLowerCase();
  const hits = active.filter((p) => p.name.toLowerCase().includes(hint) || hint.includes(p.name.toLowerCase()));
  if (hits.length === 1) return { id: hits[0].id, name: hits[0].name };
  warnings.push(hits.length ? `결제수단 «${row.paymentMethodHint}» 에 맞는 것이 여럿이라 비워 둡니다.` : `결제수단 «${row.paymentMethodHint}» 을 찾지 못해 비워 둡니다.`);
  return { id: null, name: null };
}

// 분류: 지시한 것 > 가맹점 매핑(merchant_category_map) > 같은 가맹점의 최근 거래 분류. 없으면 미분류로 저장.
function resolveCategory(db, row) {
  const active = (id) => db.prepare('SELECT id, name, major_type FROM categories WHERE id = ? AND is_active = 1').get(id);
  if (row.categoryId !== null) {
    const c = active(row.categoryId);
    if (!c) return { error: `분류(${row.categoryId})가 없거나 삭제된 분류예요.` };
    return { id: c.id, name: c.name, basis: 'given' };
  }
  const mapped = db.prepare('SELECT category_id, source FROM merchant_category_map WHERE merchant = ? AND category_id IS NOT NULL').get(row.merchant);
  if (mapped) {
    const c = active(mapped.category_id);
    if (c && c.major_type !== '미분류') return { id: c.id, name: c.name, basis: `mapping:${mapped.source}` };
  }
  const recent = db.prepare(`
    SELECT c.id, c.name FROM transactions t JOIN categories c ON c.id = t.category_id
    WHERE t.merchant = ? AND c.is_active = 1 AND c.major_type <> '미분류' AND COALESCE(t.origin, 'manual') = 'manual'
    ORDER BY t.date DESC, t.id DESC LIMIT 1
  `).get(row.merchant);
  if (recent) return { id: recent.id, name: recent.name, basis: 'history' };
  return { id: null, name: null, basis: 'none' };
}

// 기존 거래 중 같은 금액, 날짜 ±1일, 가맹점이 같아 보이는 것.
function findDuplicates(db, row) {
  const near = db.prepare(`
    SELECT id, date, merchant FROM transactions
    WHERE amount = ? AND date BETWEEN date(?, '-${DUP_DAYS} day') AND date(?, '+${DUP_DAYS} day')
    ORDER BY date, id
  `).all(row.amount, row.date, row.date);
  return near.filter((t) => merchantMatches(t.merchant, row.merchant) && daysApart(t.date, row.date) <= DUP_DAYS).map((t) => t.id);
}

/**
 * 초안을 검사하고 무엇이 저장될지 계산한다. **DB 를 바꾸지 않는다.**
 */
function planDraft(db, { source, rows } = {}) {
  if (!SOURCES.includes(source)) throw bad(`source 는 ${SOURCES.join(', ')} 중 하나예요.`);
  if (!Array.isArray(rows) || rows.length === 0) throw bad('rows 가 비었어요.');
  if (rows.length > MAX_ROWS) throw bad(`한 번에 ${MAX_ROWS}행까지예요. 나눠서 보내 주세요.`);

  const out = rows.map((raw, idx) => {
    const n = normalizeRow(raw, idx);
    const warnings = [];
    let pm = { id: null, name: null };
    let cat = { id: null, name: null, basis: 'none' };
    let duplicateOf = [];
    if (n.errors.length === 0) {
      pm = resolvePaymentMethod(db, n.row, warnings);
      if (pm.error) n.errors.push(pm.error);
      cat = resolveCategory(db, n.row);
      if (cat.error) n.errors.push(cat.error);
      duplicateOf = findDuplicates(db, n.row);
    }
    const kind = n.row.installmentMonths >= 2 ? 'installment' : 'transaction';
    return {
      idx,
      valid: n.errors.length === 0,
      errors: n.errors,
      warnings,
      kind,
      normalized: {
        date: n.row.date,
        amount: n.row.amount,
        merchant: n.row.merchant,
        memo: n.row.memo,
        installmentMonths: n.row.installmentMonths,
        paymentMethodId: pm.id || null,
        paymentMethod: pm.name || null,
        categoryId: cat.id || null,
        category: cat.name || null,
        categoryBasis: cat.basis || 'none',
      },
      duplicateOf,
    };
  });

  // 초안 안에서 같은 날짜·금액·가맹점이 두 번 나오면 뒤쪽 행에 표시한다.
  for (let i = 0; i < out.length; i++) {
    const a = out[i];
    if (!a.valid) continue;
    const prev = out.slice(0, i).find((b) => b.valid
      && b.normalized.date === a.normalized.date && b.normalized.amount === a.normalized.amount
      && merchantMatches(b.normalized.merchant, a.normalized.merchant));
    a.duplicateInDraft = prev ? prev.idx : null;
  }

  const material = JSON.stringify({ source, rows: out.map((r) => [r.idx, r.valid, r.kind, r.normalized, r.duplicateOf]) });
  return {
    source,
    rows: out,
    fingerprint: crypto.createHash('sha256').update(material).digest('hex').slice(0, 32),
  };
}

function uncategorizedId(db) {
  const row = db.prepare("SELECT id FROM categories WHERE major_type = '미분류' AND name = '미분류'").get();
  if (row) return row.id;
  return Number(db.prepare("INSERT INTO categories (major_type, name) VALUES ('미분류', '미분류')").run().lastInsertRowid);
}

/**
 * 고른 행만 저장한다. 호출부가 지문을 확인한 뒤에만 부른다. 한 트랜잭션.
 * 저장할 수 없는 행(무효·할부)을 include 에 넣으면 전부 거부한다 — 일부만 저장하면
 * 사용자가 확인한 것과 저장된 것이 어긋난다.
 */
function commitDraft(db, plan, include) {
  if (!Array.isArray(include) || include.length === 0) throw bad('include 가 비었어요. 저장할 행 번호를 주세요.');
  const picked = [...new Set(include.map(Number))];
  for (const i of picked) {
    const r = plan.rows[i];
    if (!r) throw bad(`${i}번 행이 없어요.`);
    if (!r.valid) throw bad(`${i}번 행은 오류가 있어 저장할 수 없어요.`);
    if (r.kind === 'installment') throw bad(`${i}번 행은 할부라 거래로 저장하지 않아요. 할부 화면에서 등록해 주세요.`);
  }
  const ids = [];
  db.transaction(() => {
    const fallback = picked.some((i) => !plan.rows[i].normalized.categoryId) ? uncategorizedId(db) : null;
    const insert = db.prepare(`
      INSERT INTO transactions (date, category_id, amount, payment_method_id, payment_style, merchant, memo)
      VALUES (?, ?, ?, ?, '일시불', ?, ?)
    `);
    for (const i of picked) {
      const n = plan.rows[i].normalized;
      ids.push(Number(insert.run(n.date, n.categoryId || fallback, n.amount, n.paymentMethodId, n.merchant, n.memo).lastInsertRowid));
    }
  })();
  return { ids, skipped: plan.rows.filter((r) => !picked.includes(r.idx)).map((r) => ({ idx: r.idx, reason: !r.valid ? 'invalid' : r.kind === 'installment' ? 'installment' : 'not_included' })) };
}

module.exports = { SOURCES, MAX_ROWS, looksLikeAccountNumber, planDraft, commitDraft };
