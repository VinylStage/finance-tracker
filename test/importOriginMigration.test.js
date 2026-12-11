'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runMigrations } = require('../src/db/migrate');

// #841. 예전 임포트가 남긴 origin='import' 를 037 이 'manual' 로 바꾼다.
// 전체 체인을 세운 뒤 037 만 "아직 안 돌았다" 로 되돌려 다시 돌린다.

const NAME = '037-normalize-import-origin.js';
let dir, db;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-import-origin-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  delete require.cache[require.resolve('../src/db/init')];
  db = require('../src/db/init');

  const cat = db.prepare("INSERT INTO categories (name, major_type) VALUES ('테스트분류', '변동지출')").run().lastInsertRowid;
  const ins = db.prepare('INSERT INTO transactions (date, amount, merchant, category_id, origin) VALUES (?, ?, ?, ?, ?)');
  ins.run('2026-01-05', 1000, '테스트가게A', cat, 'import');
  ins.run('2026-01-06', 2000, '테스트가게B', cat, 'import');
  ins.run('2026-01-07', 3000, '테스트가게C', cat, 'manual');
  ins.run('2026-01-09', 5000, '테스트가게E', cat, 'recurring');

  db.prepare('DELETE FROM schema_migrations WHERE name = ?').run(NAME);
  runMigrations(db);
});

after(() => {
  try { db.close(); } catch {}
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const originOf = (merchant) => db.prepare('SELECT origin FROM transactions WHERE merchant = ?').get(merchant).origin;

describe('037 origin 통일', () => {
  test('import 행은 manual 이 된다', () => {
    assert.equal(originOf('테스트가게A'), 'manual');
    assert.equal(originOf('테스트가게B'), 'manual');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE origin = 'import'").get().n, 0);
  });

  test('다른 origin 은 그대로다', () => {
    assert.equal(originOf('테스트가게C'), 'manual');
    assert.equal(originOf('테스트가게E'), 'recurring');
  });

  test('적용 기록이 남고, 다시 돌려도 바뀌는 것이 없다', () => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE name = ?').get(NAME).n, 1);
    const before = db.prepare('SELECT id, origin FROM transactions ORDER BY id').all();
    runMigrations(db);
    assert.deepEqual(db.prepare('SELECT id, origin FROM transactions ORDER BY id').all(), before);
  });
});
