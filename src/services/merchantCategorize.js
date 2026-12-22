'use strict';
const crypto = require('node:crypto');

// 미분류 거래를 가맹점 단위로 분류하기(#746). 프리뷰 → 확인 → 실행(ADR 0008).
//
// 누가 분류를 정하는지는 이 모듈이 모른다. MCP 로 붙은 AI 가 가맹점 이름을 보고 고르든
// 사람이 고르든, 여기는 «이 가맹점의 거래를 이 분류로» 라는 지시를 받아 무엇이 바뀌는지
// 보여 주고, 확인된 그대로만 쓴다.
//
// ─────────────────────────────────────────────────────────────────────────
// merchant_category_map.source 등급
//
// 022 는 manual / kakao / history 세 값을 두고, manual 은 무엇도 덮지 못한다고 정했다.
// #746 이 llm_confirmed 를 더한다(오너 결정 2026-12-11): AI 가 제안하고 사용자가 확인한 매핑.
//
//   manual         4  사용자가 손으로 지정. 다른 출처가 덮지 못한다
//   llm_confirmed  3  AI 제안을 사용자가 확인. manual 만 이것을 덮는다
//   kakao          2  외부 API 결과
//   history        1  과거 거래에서 추론
//
// llm_confirmed 를 manual 로 적지 않는 이유: manual 은 아무것도 덮지 못하는 등급이라
// AI 가 잘못 고른 분류가 굳는다. 사람이 나중에 고치면 그건 manual 로 올라간다.
const SOURCE_RANK = Object.freeze({ manual: 4, llm_confirmed: 3, kakao: 2, history: 1 });

// 새 출처가 기존 매핑을 덮을 수 있는가. 같은 등급은 덮는다(최신 확인이 이긴다).
// 모르는 출처(장래 값)는 가장 낮게 본다.
function canOverwrite(existingSource, newSource) {
  if (!existingSource) return true;
  if (existingSource === 'manual' && newSource !== 'manual') return false;
  return (SOURCE_RANK[newSource] || 0) >= (SOURCE_RANK[existingSource] || 0);
}

const APPLY_TO = new Set(['uncategorized', 'all_past']);
const MAX_ASSIGNMENTS = 200;
const SAMPLE_DATES = 3;

// 미분류 판정. category_id 는 NOT NULL 이라, 카드 임포트가 넣는 «미분류» 대분류가 그 자리다.
const UNCATEGORIZED_SQL = `c.major_type = '미분류'`;
// 파생 거래(할부 회차·이자 등)는 원천 화면이 분류를 정한다. 여기서 건드리지 않는다.
const MANUAL_SQL = `COALESCE(t.origin, 'manual') = 'manual'`;

/**
 * 미분류 거래를 가맹점별로 묶는다. 거래 한 건씩 넘기면 같은 가맹점이 다르게 분류된다.
 * 금액 합이 큰 순서. 가맹점 이름이 없는 거래는 묶을 수 없어 따로 건수만 센다.
 */
function listUncategorized(db, { from, to, limit = 50 } = {}) {
  const where = [UNCATEGORIZED_SQL, MANUAL_SQL];
  const params = {};
  if (from) { where.push('t.date >= @from'); params.from = from; }
  if (to) { where.push('t.date <= @to'); params.to = to; }
  const cond = where.join(' AND ');

  const groups = db.prepare(`
    SELECT t.merchant AS merchant, COUNT(*) AS count, COALESCE(SUM(t.amount), 0) AS total,
      MIN(t.date) AS firstDate, MAX(t.date) AS lastDate
    FROM transactions t JOIN categories c ON c.id = t.category_id
    WHERE ${cond} AND t.merchant IS NOT NULL AND TRIM(t.merchant) <> ''
    GROUP BY t.merchant
    ORDER BY total DESC, merchant
  `).all(params);

  const blank = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(t.amount), 0) AS total
    FROM transactions t JOIN categories c ON c.id = t.category_id
    WHERE ${cond} AND (t.merchant IS NULL OR TRIM(t.merchant) = '')
  `).get(params);

  const dates = db.prepare(`
    SELECT DISTINCT t.date FROM transactions t JOIN categories c ON c.id = t.category_id
    WHERE ${cond} AND t.merchant = @merchant ORDER BY t.date DESC LIMIT ${SAMPLE_DATES}
  `);
  const mapped = db.prepare(`
    SELECT m.category_id, m.source, m.kakao_category_group, c.name AS category_name
    FROM merchant_category_map m LEFT JOIN categories c ON c.id = m.category_id
    WHERE m.merchant = ?
  `);

  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const merchants = groups.slice(0, cap).map((g) => {
    const m = mapped.get(g.merchant);
    return {
      merchant: g.merchant,
      count: g.count,
      total: g.total,
      firstDate: g.firstDate,
      lastDate: g.lastDate,
      sampleDates: dates.all({ ...params, merchant: g.merchant }).map((r) => r.date),
      mapping: m ? {
        categoryId: m.category_id, category: m.category_name, source: m.source,
        kakaoCategoryGroup: m.kakao_category_group,
      } : null,
    };
  });

  return {
    merchantCount: groups.length,
    transactionCount: groups.reduce((s, g) => s + g.count, 0) + blank.count,
    total: groups.reduce((s, g) => s + g.total, 0) + blank.total,
    truncated: groups.length > merchants.length,
    withoutMerchant: { count: blank.count, total: blank.total },
    merchants,
  };
}

function bad(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

// 입력을 검사하고 정규화한다. 틀린 지시는 일부만 쓰지 않고 전부 거부한다.
function normalizeAssignments(db, assignments) {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    throw bad('assignments 가 비었어요. 가맹점과 분류를 하나 이상 주세요.');
  }
  if (assignments.length > MAX_ASSIGNMENTS) {
    throw bad(`한 번에 ${MAX_ASSIGNMENTS}개 가맹점까지 처리해요.`);
  }
  const category = db.prepare('SELECT id, name, major_type, is_active FROM categories WHERE id = ?');
  const seen = new Set();
  return assignments.map((a, i) => {
    const merchant = typeof (a && a.merchant) === 'string' ? a.merchant : '';
    if (!merchant.trim()) throw bad(`${i + 1}번째 지시에 가맹점이 없어요.`);
    if (seen.has(merchant)) throw bad(`가맹점 «${merchant}» 가 두 번 들어 있어요.`);
    seen.add(merchant);
    const categoryId = Number(a.categoryId);
    const c = Number.isInteger(categoryId) ? category.get(categoryId) : null;
    if (!c || !c.is_active) throw bad(`«${merchant}» 의 분류(${a.categoryId})가 없거나 삭제된 분류예요.`);
    if (c.major_type === '미분류') throw bad(`«${merchant}» 를 미분류로 옮길 수는 없어요.`);
    const applyTo = a.applyTo === undefined ? 'uncategorized' : a.applyTo;
    if (!APPLY_TO.has(applyTo)) throw bad(`applyTo 는 uncategorized 또는 all_past 예요.`);
    return { merchant, categoryId: c.id, category: c.name, applyTo, remember: a.remember === true };
  });
}

function fingerprint(items) {
  const material = JSON.stringify(items.map((it) => ({
    m: it.merchant, c: it.categoryId, a: it.applyTo, r: it.remember,
    ids: it.targets.map((t) => [t.id, t.category_id]),
    map: it.existing ? [it.existing.category_id, it.existing.source] : null,
  })));
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

/**
 * 무엇이 바뀌는지 계산한다. **DB 를 바꾸지 않는다.**
 *
 * 사용자가 손으로 지정한 매핑(source=manual)이 있는 가맹점은 conflicts 로 빼고 손대지 않는다.
 * 사람이 고른 분류를 AI 제안이 이기지 않는다(022 원칙).
 */
function planCategorize(db, assignments) {
  const list = normalizeAssignments(db, assignments);
  const mapRow = db.prepare('SELECT merchant, category_id, source FROM merchant_category_map WHERE merchant = ?');
  const targetsSql = {
    uncategorized: db.prepare(`
      SELECT t.id, t.amount, t.category_id, c.name AS category_name
      FROM transactions t JOIN categories c ON c.id = t.category_id
      WHERE t.merchant = ? AND ${MANUAL_SQL} AND ${UNCATEGORIZED_SQL}
      ORDER BY t.id
    `),
    all_past: db.prepare(`
      SELECT t.id, t.amount, t.category_id, c.name AS category_name
      FROM transactions t JOIN categories c ON c.id = t.category_id
      WHERE t.merchant = ? AND ${MANUAL_SQL} AND t.category_id <> ?
      ORDER BY t.id
    `),
  };

  const items = [];
  const conflicts = [];
  for (const a of list) {
    const existing = mapRow.get(a.merchant) || null;
    if (existing && existing.source === 'manual') {
      const c = existing.category_id
        ? db.prepare('SELECT name FROM categories WHERE id = ?').get(existing.category_id)
        : null;
      conflicts.push({
        merchant: a.merchant,
        reason: 'manual_mapping',
        message: '사용자가 직접 지정한 분류가 있어 건너뜁니다.',
        mappedCategoryId: existing.category_id,
        mappedCategory: c ? c.name : null,
        proposedCategoryId: a.categoryId,
      });
      continue;
    }
    const targets = a.applyTo === 'all_past'
      ? targetsSql.all_past.all(a.merchant, a.categoryId)
      : targetsSql.uncategorized.all(a.merchant);
    const byFrom = new Map();
    for (const t of targets) {
      const f = byFrom.get(t.category_id) || { categoryId: t.category_id, category: t.category_name, count: 0, total: 0 };
      f.count += 1;
      f.total += Number(t.amount) || 0;
      byFrom.set(t.category_id, f);
    }
    let rememberAction = 'none';
    if (a.remember) {
      if (!existing) rememberAction = 'insert';
      else if (existing.category_id === a.categoryId && existing.source === 'llm_confirmed') rememberAction = 'none';
      else if (canOverwrite(existing.source, 'llm_confirmed')) rememberAction = 'update';
    }
    items.push({ ...a, existing, targets, from: [...byFrom.values()], rememberAction });
  }

  return {
    items,
    conflicts,
    count: items.reduce((s, it) => s + it.targets.length, 0),
    amount: items.reduce((s, it) => s + it.targets.reduce((x, t) => x + (Number(t.amount) || 0), 0), 0),
    fingerprint: fingerprint(items),
  };
}

// 화면·MCP 로 내보낼 모양. 거래 id 목록과 메모는 싣지 않는다.
function describePlan(plan) {
  return {
    count: plan.count,
    amount: plan.amount,
    affected: plan.items.map((it) => ({
      merchant: it.merchant,
      categoryId: it.categoryId,
      category: it.category,
      applyTo: it.applyTo,
      count: it.targets.length,
      total: it.targets.reduce((s, t) => s + (Number(t.amount) || 0), 0),
      from: it.from,
      remember: it.remember,
      rememberAction: it.rememberAction,
      previousMapping: it.existing ? { categoryId: it.existing.category_id, source: it.existing.source } : null,
    })),
    conflicts: plan.conflicts,
  };
}

/**
 * 계획대로 쓴다. 호출부가 지문을 확인한 뒤에만 부른다. 한 트랜잭션, 한 요청이라
 * 감사 로그의 action_id 하나로 묶이고 실행취소 한 번에 전부 돌아간다.
 */
function applyCategorize(db, plan) {
  let updated = 0;
  let remembered = 0;
  db.transaction(() => {
    const setCat = db.prepare('UPDATE transactions SET category_id = ? WHERE id = ?');
    const insertMap = db.prepare(`
      INSERT INTO merchant_category_map (merchant, category_id, source, looked_up_at)
      VALUES (?, ?, 'llm_confirmed', datetime('now','localtime'))
    `);
    const updateMap = db.prepare(`
      UPDATE merchant_category_map SET category_id = ?, source = 'llm_confirmed', looked_up_at = datetime('now','localtime')
      WHERE merchant = ?
    `);
    for (const it of plan.items) {
      for (const t of it.targets) updated += setCat.run(it.categoryId, t.id).changes;
      if (it.rememberAction === 'insert') remembered += insertMap.run(it.merchant, it.categoryId).changes;
      if (it.rememberAction === 'update') remembered += updateMap.run(it.categoryId, it.merchant).changes;
    }
  })();
  return { updated, remembered };
}

module.exports = {
  SOURCE_RANK, canOverwrite, listUncategorized, planCategorize, describePlan, applyCategorize, MAX_ASSIGNMENTS,
};
