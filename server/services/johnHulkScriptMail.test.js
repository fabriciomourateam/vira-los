const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const service = require('./johnHulkScriptMail');

test('rascunho persiste, reenvio usa a mesma chave e e-mail aceito não é repetido', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'john-hulk-test-'));
  process.env.DATA_DIR = dir;
  process.env.JOHN_HULK_EMAIL_API_KEY = 'test';
  process.env.JOHN_HULK_EMAIL_FROM = 'FMTeam <roteiros@example.com>';
  process.env.JOHN_HULK_EMAIL_TO = 'dono@example.com';
  const date = '2026-12-08';
  try {
    assert.equal(service.enabled(), false);
    assert.throws(() => service.saveDraft(date, {lines: 'SLIDE 1 | Incompleto'}), /7 slides/);
    const lines = Array.from({length: 7}, (_, i) => 'SLIDE ' + (i+1) + ' | Texto').join('\n');
    service.saveDraft(date, {lines, topic: 'Treino', shortCode: 'sample'});
    assert.equal(service.read(date).payload.to[0], 'dono@example.com');
    const requests = [];
    const request = async (_, options) => {
      requests.push([options.headers['Idempotency-Key'], options.body]);
      return requests.length === 1 ? {ok: false, status: 503} : {ok: true, json: async () => ({id: 'id-1'})};
    };
    await assert.rejects(service.deliver(date, request), /503/);
    assert.equal(service.read(date).sentId, undefined);
    await service.deliver(date, request);
    await service.deliver(date, request);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(service.read(date).sentId, 'id-1');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
