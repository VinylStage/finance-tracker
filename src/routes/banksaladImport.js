'use strict';

const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../db/init');
const { serverError, errMsg, UserInputError, isUserInputError } = require('../utils/errors');
const { runAs } = require('../utils/auditContext');
const { parseBanksalad, planImport, applyPlan } = require('../services/banksaladImport');

// 뱅크샐러드 「가계부 내역」 엑셀 가져오기(#816). ?preview=true 면 DB 를 바꾸지 않는다.
// ?since=YYYY-MM-DD 면 그 이전 행은 넣지 않는다(#818).

// 1년치 내보내기가 1MB 안팎이다. 카드 임포트와 같은 10MB 상한을 둔다.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext !== '.xlsx' && ext !== '.xls') {
      return cb(new UserInputError('.xlsx 또는 .xls 파일만 업로드할 수 있습니다.'));
    }
    cb(null, true);
  },
});

// 결제수단·분류 매핑 덮어쓰기. 개인 카드 이름이 들어가므로 저장소가 아니라
// DB 옆(data/, gitignore 대상)에 둔다. 테스트는 임시 DB 를 쓰므로 실제 파일을 읽지 않는다.
function mappingPath() {
  return process.env.BANKSALAD_MAPPING_PATH || path.join(path.dirname(db.name), 'banksalad-mapping.json');
}

function loadOverrides() {
  const file = mappingPath();
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new UserInputError('banksalad-mapping.json 을 읽을 수 없습니다. JSON 형식을 확인해 주세요.');
  }
}

router.post('/', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: '파일 크기가 너무 큽니다 (최대 10MB)' });
    }
    return res.status(400).json({ error: isUserInputError(err) ? errMsg(err) : '파일을 업로드할 수 없습니다.' });
  });
}, (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: '업로드할 파일을 선택해 주세요.' });
    const isPreview = req.query.preview === 'true';
    const since = req.query.since || null;
    if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
      return res.status(400).json({ error: 'since 는 YYYY-MM-DD 형식이어야 합니다.' });
    }
    const parsed = parseBanksalad(req.file.buffer);
    const plan = planImport(parsed, loadOverrides(), { since });
    if (isPreview) return res.json({ preview: true, ...plan.summary });
    const imported = runAs('import', () => applyPlan(plan));
    res.json({ preview: false, imported, ...plan.summary });
  } catch (e) {
    if (isUserInputError(e)) return res.status(400).json({ error: errMsg(e) });
    serverError(res, e, 'banksaladImport');
  }
});

module.exports = router;
