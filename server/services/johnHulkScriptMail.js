const fs = require('node:fs');
const path = require('node:path');

const enabled = () => process.env.JOHN_HULK_EMAIL_MODE === 'true';
const today = () => {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type) => parts.find((p) => p.type === type).value;
  return [part('year'), part('month'), part('day')].join('-');
};

function config() {
  const { JOHN_HULK_EMAIL_API_KEY: key, JOHN_HULK_EMAIL_FROM: from, JOHN_HULK_EMAIL_TO: to } = process.env;
  if (!(key && from && to) || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)) {
    throw new Error('Configure o remetente, destinatário e a chave de e-mail do John Hulk.');
  }
  return { key, from, to };
}

function file(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Data de roteiro inválida.');
  return path.join(process.env.DATA_DIR || path.join(__dirname, '../data'), 'john-hulk-mail', date + '.json');
}

function read(date) {
  try { return JSON.parse(fs.readFileSync(file(date), 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function write(date, record) {
  const p = file(date);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function saveDraft(date, { lines, topic, shortCode }) {
  const existing = read(date);
  if (existing) return existing;
  const slides = lines.trim().split(/\r?\n/).filter((line) => line.trim());
  if (slides.length !== 7 || slides.some((line, i) => !new RegExp('^SLIDE ' + (i + 1) + '\\s*\\|\\s*\\S', 'i').test(line))) {
    throw new Error('Roteiro fora do formato de 7 slides; não enviado.');
  }
  const { from, to } = config();
  const record = {
    topic, shortCode, payload: {
      from, to: [to], subject: 'Roteiro John Hulk | ' + date.split('-').reverse().join('/'),
      text: slides.join('\n\n'),
    },
  };
  write(date, record);
  return record;
}

async function deliver(date, request = fetch) {
  const record = read(date);
  if (!record) throw new Error('Roteiro ainda não salvo.');
  if (record.sentId) return record;
  const { key } = config();
  const response = await request('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'fmteam-john-hulk/' + date,
    },
    body: JSON.stringify(record.payload),
  });
  if (!response.ok) throw new Error('Provedor de e-mail respondeu HTTP ' + response.status + '.');
  const { id } = await response.json();
  if (!id) throw new Error('Provedor não confirmou o envio.');
  const sent = { ...record, sentId: id };
  write(date, sent);
  return sent;
}

module.exports = { enabled, today, config, read, saveDraft, deliver };
