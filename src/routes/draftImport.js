'use strict';

const express = require('express');

const router = express.Router();
const db = require('../db/init');
const { serverError } = require('../utils/errors');
const { setAuditLabel, getAuditContext } = require('../utils/auditContext');
const { planDraft, commitDraft } = require('../services/draftImport');

// 영수증·명세서·문자 초안 입력(#748). 미리보기 → 확인 → 저장(ADR 0008).
//
// 계산은 `services/draftImport.js` 에만 있다. 저장은 한 요청이라 감사 로그의 action_id
// 하나로 묶이고, MCP 브리지가 보낸 요청이면 actor=mcp 로 남아 되돌릴 수 있다(오너 결정 2026-12-11).

function fail(res, e, label) {
  if (e.status) return res.status(e.status).json({ error: e.message });
  return serverError(res, e, label);
}

// POST /api/draft-import/preview — 검사·중복·분류 제안. DB 를 바꾸지 않는다.
router.post('/preview', (req, res) => {
  try {
    const plan = planDraft(db, req.body || {});
    res.json({ source: plan.source, rows: plan.rows, preview_token: plan.fingerprint, undoable: true });
  } catch (e) {
    fail(res, e, 'draftImport');
  }
});

// POST /api/draft-import/commit — 같은 초안과 토큰, 저장할 행 번호(include)로만 쓴다.
router.post('/commit', (req, res) => {
  try {
    const { source, rows, include, preview_token } = req.body || {};
    const plan = planDraft(db, { source, rows });
    if (!preview_token) {
      return res.status(428).json({ error: '무엇이 저장되는지 먼저 확인해 주세요. 미리보기를 거쳐야 해요.', preview_required: true });
    }
    if (preview_token !== plan.fingerprint) {
      return res.status(409).json({ error: '미리보기를 본 뒤 대상이 달라졌어요. 다시 미리보고 저장해 주세요.', preview_stale: true });
    }
    setAuditLabel(`초안 입력(${plan.source}) ${Array.isArray(include) ? include.length : 0}건`);
    const result = commitDraft(db, plan, include);
    return res.status(201).json({
      ok: true,
      imported: result.ids.length,
      transactionIds: result.ids,
      skipped: result.skipped,
      action_id: result.ids.length ? getAuditContext().actionId : null,
    });
  } catch (e) {
    return fail(res, e, 'draftImport');
  }
});

module.exports = router;
