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

test('falha em um Reel seguida de envio bem-sucedido é parcial e não duplica', async () => {
  const vm = require('node:vm');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'john-hulk-fallback-'));
  process.env.DATA_DIR = dir;
  process.env.JOHN_HULK_EMAIL_FROM = 'FMTeam <roteiros@example.com>';
  process.env.JOHN_HULK_EMAIL_TO = 'dono@example.com';
  process.env.JOHN_HULK_EMAIL_API_KEY = 'test';
  const date = '2026-12-08';
  const now = Date.now();
  const reels = ['first', 'second'].map((shortCode, i) => ({
    shortCode, url: shortCode, status: 'novo', fetchedAt: now, timestampMs: now - i,
  }));
  const batches = [];
  const tries = [];
  let posts = 0;
  let rendered = 0;
  const db = {
    getJohnHulkSettings: () => ({ johnHulkEnabled: false }),
    getJohnHulkReels: () => reels,
    getJohnHulkSeen: () => [],
    addJohnHulkSeen: () => {},
    getJohnHulkTranscript: () => null,
    saveJohnHulkTranscript: () => {},
    saveJohnHulkBatch: (b) => batches.push(b),
    updateJohnHulkBatch: (id, patch) => Object.assign(batches.find((b) => b.id === id), patch),
  };
  class Anthropic {
    messages = { create: async ({ max_tokens }) => ({ content: [{ type: 'text', text:
      max_tokens === 220 ? '{"topic":"Treino progressivo"}' :
        Array.from({length: 7}, (_, i) => 'SLIDE ' + (i + 1) + ' | Texto').join('\n'),
    }] }) };
  }
  const injected = {
    '../db/database': db,
    './johnHulkScriptMail': {
      ...service, enabled: () => true, today: () => date,
      deliver: (day) => service.deliver(day, async () => {
        posts++;
        return { ok: true, json: async () => ({ id: 'sent-1' }) };
      }),
    },
    './carouselService': { generateCarousel: () => { rendered++; throw new Error('Render inesperado'); } },
    './reelsAnalyzerService': {
      extractReelContent: async (url) => {
        tries.push(url);
        if (url === 'first') throw new Error('Transcrição indisponível');
        return { transcription: 'Exemplo de treino progressivo com mais de trinta caracteres.' };
      },
    },
    '@anthropic-ai/sdk': Anthropic,
    axios: {},
  };
  const moduleStub = { exports: {} };
  try {
    vm.runInNewContext(fs.readFileSync(require.resolve('./johnHulkService'), 'utf8'), {
      require: (id) => Object.hasOwn(injected, id) ? injected[id] : require(id),
      module: moduleStub, process, setTimeout, clearTimeout,
      console: { log() {}, warn() {}, error() {} },
    });
    const { generateDailyCarousel } = moduleStub.exports;
    const result = await generateDailyCarousel({ trigger: 'cron' });
    assert.equal(result.status, 'partial');
    assert.equal(result.emailSent, true);
    assert.match(result.errors.join(' '), /Transcrição indisponível/);
    assert.deepEqual(tries, ['first', 'second']);
    assert.equal((await generateDailyCarousel({ trigger: 'cron' })).emailSent, true);
    assert.equal(posts, 1);
    assert.equal(rendered, 0);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
