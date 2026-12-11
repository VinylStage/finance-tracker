'use strict';

const express = require('express');

const router = express.Router();
const db = require('../db/init');
const { serverError } = require('../utils/errors');
const { setAuditLabel, getAuditContext } = require('../utils/auditContext');
const { isRealDate } = require('../utils/period');
const {
  listUncategorized, planCategorize, describePlan, applyCategorize,
} = require('../services/merchantCategorize');

// 미분류 거래를 가맹점 단위로 분류하기(#746). 프리뷰 → 확인 → 실행(ADR 0008).
//
// 계산은 `services/merchantCategorize.js` 한 곳에만 있고 라우트는 쓰기 여부만 가른다.
// 프리뷰는 본문(지시 목록)을 받아야 해서 POST 지만 DB 를 바꾸지 않는다.

function badRequest(res, e) {
  return res.status(e.status || 400).json({ error: e.message });
}

// GET /api/merchant-categories/uncategorized?from=&to=&limit= — 미분류 거래를 가맹점별로
router.get('/uncategorized', (req, res) => {
  try {
    const { from, to, limit } = req.query;
    for (const d of [from, to]) {
      if (d && !isRealDate(String(d))) return res.status(400).json({ error: 'from/to 는 YYYY-MM-DD 형식이에요.' });
    }
    res.json(listUncategorized(db, { from, to, limit }));
  } catch (e) {
    serverError(res, e, 'merchantCategories');
  }
});

// POST /api/merchant-categories/preview — 무엇이 바뀌는지. DB 를 바꾸지 않는다.
router.post('/preview', (req, res) => {
  try {
    const plan = planCategorize(db, (req.body || {}).assignments);
    res.json({ ...describePlan(plan), preview_token: plan.fingerprint, undoable: true });
  } catch (e) {
    if (e.status) return badRequest(res, e);
    return serverError(res, e, 'merchantCategories');
  }
});

// POST /api/merchant-categories/apply — 프리뷰와 같은 지시와 그 토큰으로만 쓴다.
router.post('/apply', (req, res) => {
  try {
    const { assignments, preview_token } = req.body || {};
    const plan = planCategorize(db, assignments);
    if (!preview_token) {
      return res.status(428).json({
        error: '무엇이 바뀌는지 먼저 확인해 주세요. 미리보기를 거쳐야 분류할 수 있어요.',
        preview_required: true,
      });
    }
    if (preview_token !== plan.fingerprint) {
      return res.status(409).json({
        error: '미리보기를 본 뒤 대상이 달라졌어요. 다시 확인하고 분류해 주세요.',
        preview_stale: true,
      });
    }
    setAuditLabel(`가맹점 분류 ${plan.items.length}곳 · 거래 ${plan.count}건`);
    const result = applyCategorize(db, plan);
    return res.json({
      ok: true,
      ...result,
      skipped: plan.conflicts.map((c) => ({ merchant: c.merchant, reason: c.reason })),
      // 한 요청 = 한 작업. 실행취소 한 번에 전부 돌아간다.
      action_id: result.updated + result.remembered > 0 ? getAuditContext().actionId : null,
    });
  } catch (e) {
    if (e.status) return badRequest(res, e);
    return serverError(res, e, 'merchantCategories');
  }
});

module.exports = router;
