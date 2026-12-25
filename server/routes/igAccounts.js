/**
 * igAccounts.js — contas EXTRAS de Instagram (ex.: mentoria) via Instagram Login.
 *
 * Fica separado da conexão principal (instagram_token, usada pelo Analytics/FMTeam):
 * conectar uma conta aqui NUNCA mexe na conta principal.
 *
 * GET  /api/ig-accounts                     → lista contas conectadas (sem token)
 * GET  /api/ig-accounts/connect?key=mentoria → { url } do login do Instagram (vale 15 min)
 *      (o retorno cai em /api/instagram/callback com state=acct:<key>, que chama handleCallback)
 * POST /api/ig-accounts/:key/schedule        → { images:[base64 jpeg|png], caption, scheduledFor }
 *      ou reels: { video: base64 mp4, cover?: base64 jpeg|png, thumbOffset?: ms, caption, scheduledFor,
 *                  trial?: true, trialGraduation?: 'MANUAL'|'SS_PERFORMANCE', aiGenerated?: true }
 *      aiGenerated=true manda is_ai_generated (rótulo "Info de IA"); se a Meta recusar, publica sem e grava aiLabel.
 * PATCH /api/ig-accounts/schedules/:id       → { aiGenerated: true|false } num reels pendente
 * POST /api/ig-accounts/:key/schedule-copy   → { fromId, scheduledFor, trial?, aiGenerated?, caption? } copia um post existente
 * GET|PUT /api/ig-accounts/mirror            → { from, to, delayMin, startAt } espelha os novos agendamentos de `from` em `to`
 *      trial=true publica como "reels de teste" (só pra não seguidores). Com MANUAL (padrão) ele
 *      nunca vai pro perfil sozinho; com SS_PERFORMANCE o Instagram libera se for bem.
 * GET  /api/ig-accounts/schedules            → lista agendamentos
 * DELETE /api/ig-accounts/schedules/:id      → cancela agendamento pendente
 * POST /api/ig-accounts/run-due              → publica o que já venceu (chamado no horário;
 *                                              a requisição acorda a máquina do Fly)
 *
 * Todas as rotas pedem o header x-ig-key (serviço a serviço). Os chats e robôs chamam pela
 * função mentoria-porta do Supabase, que põe o header sozinha; não chame este servidor direto.
 */

const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const sharp = (() => { try { return require('sharp'); } catch { return null; } })();
const { exchangeCodeForToken, getIGUserInfo } = require('../services/instagramService');
const db = require('../db/database');

const router = express.Router();
const IG_GRAPH = 'https://graph.instagram.com/v21.0';
// is_ai_generated (rótulo "Info de IA") aparece na referência da Meta a partir da v26.0.
const IG_GRAPH_AI = 'https://graph.instagram.com/v26.0';
const IG_OAUTH = 'https://www.instagram.com/oauth/authorize';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PUB_DIR = path.join(DATA_DIR, 'output', 'igpub');
const SERVER_URL = process.env.SERVER_URL || 'https://vira-los.fly.dev';
const FRONTEND_URL = process.env.FRONTEND_URL || SERVER_URL;
const KEY_RE = /^[a-z0-9_-]{2,32}$/;

const getAccounts = () => db.readObj('ig_accounts');
const saveAccounts = (a) => db.writeObj('ig_accounts', a);
const getSchedules = () => db.readObj('ig_account_schedules');
const saveSchedules = (s) => db.writeObj('ig_account_schedules', s);

const metaErr = (err) => {
  const e = err.response?.data?.error;
  return e ? `[Meta ${e.code}] ${e.message}` : (err.response?.data?.error_message || err.message);
};

// ─── Acesso ──────────────────────────────────────────────────────────────────
// Só a impressão (SHA-256) da chave fica aqui; IG_KEY_SHA256 no ambiente troca sem mexer no código.
const KEY_SHA256 = process.env.IG_KEY_SHA256 || 'e4342a2d28ff8c7c8e1d8cb4a83fd26bb1daaf4842e0cd66d9ee78821b05457a';
const sha256 = (v) => crypto.createHash('sha256').update(String(v || '')).digest();
router.use((req, res, next) => {
  if (crypto.timingSafeEqual(sha256(req.get('x-ig-key')), Buffer.from(KEY_SHA256, 'hex'))) return next();
  res.status(401).json({ error: 'não autorizado: use a função mentoria-porta do Supabase' });
});

// state do login: <key>:<validade>:<assinatura>, pra o retorno só valer pra um link gerado aqui.
const signState = (key, exp) => crypto.createHmac('sha256', process.env.INSTAGRAM_APP_SECRET || '').update(`${key}:${exp}`).digest('hex');
function readState(state) {
  const [key, exp, sig] = String(state || '').split(':');
  if (!process.env.INSTAGRAM_APP_SECRET || !KEY_RE.test(key) || !(Number(exp) > Date.now())) return null;
  return crypto.timingSafeEqual(sha256(sig), sha256(signState(key, exp))) ? key : null;
}

// ─── Conexão ────────────────────────────────────────────────────────────────

router.get('/', (req, res) => {
  const out = Object.entries(getAccounts()).map(([key, a]) => ({
    key, username: a.username, igUserId: a.igUserId, expiresAt: a.expiresAt, connectedAt: a.createdAt,
  }));
  res.json(out);
});

router.get('/connect', (req, res) => {
  const key = String(req.query.key || '').toLowerCase();
  if (!KEY_RE.test(key)) return res.status(400).send('key inválida (ex.: ?key=mentoria)');
  const appId = process.env.INSTAGRAM_APP_ID;
  if (!appId || !process.env.INSTAGRAM_APP_SECRET) return res.status(503).send('App do Instagram não configurado.');
  const exp = Date.now() + 15 * 60000;
  const redirectUri = process.env.INSTAGRAM_REDIRECT_URI || `${SERVER_URL}/api/instagram/callback`;
  const scope = ['instagram_business_basic', 'instagram_business_content_publish', 'instagram_business_manage_insights'].join(',');
  const url = `${IG_OAUTH}?client_id=${appId}&redirect_uri=${encodeURIComponent(redirectUri)}`
    + `&response_type=code&scope=${encodeURIComponent(scope)}&state=${encodeURIComponent(`acct:${key}:${exp}:${signState(key, exp)}`)}`
    + '&force_reauth=true';
  res.json({ url });
});

// Chamado por /api/instagram/callback quando state = acct:<key>:<validade>:<assinatura>
async function handleCallback(req, res, state) {
  const { code, error, error_description } = req.query;
  const key = readState(state);
  if (!key) return res.status(400).send('<h2>Link vencido</h2><p>Peça um link novo no chat e tente de novo.</p>');
  if (error || !code) {
    return res.redirect(`${FRONTEND_URL}?ig_error=${encodeURIComponent(error_description || error || 'Acesso negado')}`);
  }
  try {
    const { accessToken, userId } = await exchangeCodeForToken(code);
    const info = await getIGUserInfo(accessToken);
    const accounts = getAccounts();
    accounts[key] = {
      accessToken,
      igUserId: String(info.user_id || userId),
      username: info.username,
      expiresAt: new Date(Date.now() + 60 * 864e5).toISOString(),
      createdAt: new Date().toISOString(),
    };
    saveAccounts(accounts);
    res.send(`<html><body style="font-family:sans-serif;padding:40px"><h2>✅ @${info.username} conectada como "${key}"</h2><p>Pode fechar esta aba.</p></body></html>`);
  } catch (err) {
    console.error('[igAccounts/callback]', metaErr(err));
    res.status(500).send(`<html><body style="font-family:sans-serif;padding:40px"><h2>❌ Falhou</h2><p>${metaErr(err)}</p></body></html>`);
  }
}

// Renova o token (vale 60 dias) quando faltar menos de 20 dias.
async function ensureFresh(key) {
  const accounts = getAccounts();
  const a = accounts[key];
  if (!a) throw new Error(`Conta "${key}" não conectada.`);
  const left = new Date(a.expiresAt || 0) - Date.now();
  if (left < 20 * 864e5) {
    try {
      const r = await axios.get('https://graph.instagram.com/refresh_access_token', {
        params: { grant_type: 'ig_refresh_token', access_token: a.accessToken }, timeout: 15000,
      });
      if (r.data.access_token) {
        a.accessToken = r.data.access_token;
        a.expiresAt = new Date(Date.now() + (r.data.expires_in || 60 * 86400) * 1000).toISOString();
        accounts[key] = a;
        saveAccounts(accounts);
      }
    } catch (err) {
      console.warn('[igAccounts] refresh falhou:', metaErr(err));
    }
  }
  return a;
}

// ─── Publicação ─────────────────────────────────────────────────────────────

async function waitReady(id, token, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const r = await axios.get(`${IG_GRAPH}/${id}`, { params: { fields: 'status_code', access_token: token }, timeout: 15000 });
    if (r.data.status_code === 'FINISHED') return;
    if (r.data.status_code === 'ERROR') throw new Error(`container ${id} com erro`);
    await new Promise((ok) => setTimeout(ok, 3000));
  }
  throw new Error(`container ${id} não ficou pronto`);
}

async function publishReel(acc, s) {
  const t = acc.accessToken;
  const base = `${IG_GRAPH}/${acc.igUserId}`;
  const params = { media_type: 'REELS', video_url: s.videoUrl, caption: s.caption, share_to_feed: true, access_token: t };
  if (s.coverUrl) params.cover_url = s.coverUrl;
  else if (Number.isFinite(s.thumbOffset)) params.thumb_offset = s.thumbOffset;
  if (s.trial) {
    // Reels de teste: vai só pra quem não segue; graduação manual = não aparece no perfil sozinho.
    params.trial_params = JSON.stringify({ graduation_strategy: s.trial.graduation_strategy || 'MANUAL' });
    delete params.share_to_feed;
  }
  let r;
  if (s.aiGenerated) {
    // Autodeclaração de conteúdo feito com IA (avatar HeyGen): rótulo "Info de IA" no post.
    try {
      r = await axios.post(`${IG_GRAPH_AI}/${acc.igUserId}/media`, null, { params: { ...params, is_ai_generated: true }, timeout: 60000 });
      s.aiLabel = 'ok';
    } catch (err) {
      // Se a Meta recusar o campo, publica mesmo assim sem o rótulo e registra o motivo no agendamento.
      console.warn('[igAccounts] is_ai_generated recusado:', metaErr(err));
      s.aiLabel = 'recusado: ' + metaErr(err);
    }
  }
  if (!r) r = await axios.post(`${base}/media`, null, { params, timeout: 60000 });
  await waitReady(r.data.id, t, 120); // vídeo: até ~6 min processando na Meta
  return publishWithRetry(base, r.data.id, t);
}

async function publish(acc, imageUrls, caption) {
  const t = acc.accessToken;
  const base = `${IG_GRAPH}/${acc.igUserId}`;
  let creationId;
  if (imageUrls.length === 1) {
    const r = await axios.post(`${base}/media`, null, { params: { image_url: imageUrls[0], caption, access_token: t }, timeout: 60000 });
    creationId = r.data.id;
  } else {
    const children = [];
    for (const u of imageUrls) {
      const r = await axios.post(`${base}/media`, null, { params: { image_url: u, is_carousel_item: true, access_token: t }, timeout: 60000 });
      children.push(r.data.id);
    }
    for (const c of children) await waitReady(c, t);
    const r = await axios.post(`${base}/media`, null, {
      params: { media_type: 'CAROUSEL', children: children.join(','), caption, access_token: t }, timeout: 60000,
    });
    creationId = r.data.id;
  }
  await waitReady(creationId, t);
  return publishWithRetry(base, creationId, t);
}

// Meta às vezes responde 9007 ("Media ID is not available") no media_publish mesmo com o container
// FINISHED: ainda está processando do lado deles. Espera e tenta de novo, e antes de cada nova tentativa
// confere se o container já foi publicado (evita post duplicado).
async function publishWithRetry(base, creationId, t) {
  const waits = [5000, 10000, 15000, 20000, 30000];
  for (let i = 0; ; i++) {
    try {
      const r = await axios.post(`${base}/media_publish`, null, { params: { creation_id: creationId, access_token: t }, timeout: 60000 });
      return r.data.id;
    } catch (err) {
      const code = err?.response?.data?.error?.code;
      if (code !== 9007 || i >= waits.length) throw err;
      console.warn(`[igAccounts] media_publish 9007, tentativa ${i + 1}; aguardando ${waits[i] / 1000}s`);
      await new Promise((ok) => setTimeout(ok, waits[i]));
      try {
        const st = await axios.get(`${IG_GRAPH}/${creationId}`, { params: { fields: 'status_code', access_token: t }, timeout: 15000 });
        if (st.data.status_code === 'PUBLISHED') return `published:${creationId}`;
      } catch { /* segue pra nova tentativa */ }
    }
  }
}

// ─── Espelho (conta nova recebe cópia dos posts de outra) ─────────────────────
// Config em db 'ig_mirror': { from:'mentoria', to:'mentoria2', delayMin:90, startAt:ISO }.
// Todo agendamento novo de `from` com horário >= startAt ganha uma cópia em `to`, delayMin depois,
// reaproveitando os mesmos arquivos (imagens/vídeo/capa) e as mesmas opções (teste, rótulo de IA).
const getMirror = () => db.readObj('ig_mirror');
function copyEntry(src, key, whenIso, extra = {}) {
  const e = { id: uuidv4(), key, caption: src.caption, scheduledFor: whenIso, status: 'pending', createdAt: new Date().toISOString(), copyOf: src.id };
  if (src.type === 'reels') {
    Object.assign(e, { type: 'reels', videoUrl: src.videoUrl });
    if (src.coverUrl) e.coverUrl = src.coverUrl; else if (Number.isFinite(src.thumbOffset)) e.thumbOffset = src.thumbOffset;
    if (src.trial) e.trial = { ...src.trial };
    if (src.aiGenerated) e.aiGenerated = true;
  } else e.imageUrls = [...src.imageUrls];
  return Object.assign(e, extra);
}
function maybeMirror(all, entry) {
  const m = getMirror();
  if (!m || !m.from || !m.to || entry.key !== m.from || !getAccounts()[m.to]) return;
  if (m.startAt && entry.scheduledFor < new Date(m.startAt).toISOString()) return;
  // hourMap (horário de Brasília): { "9": "10:30", "12": "15:00", "19": "19:00" } leva o post das 9h pras 10h30 etc.,
  // mantendo os minutos de diferença (o normal 15 min depois do teste continua 15 min depois). Sem regra: + delayMin.
  const src = new Date(entry.scheduledFor);
  const brt = new Date(src.getTime() - 3 * 3600000);
  const slot = m.hourMap && m.hourMap[String(brt.getUTCHours())];
  let when;
  if (slot) {
    const [hh, mm] = slot.split(':').map(Number);
    const t = new Date(Date.UTC(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate(), hh, mm + brt.getUTCMinutes()) + 3 * 3600000);
    when = t.toISOString();
  } else when = new Date(src.getTime() + (Number(m.delayMin) || 90) * 60000).toISOString();
  const c = copyEntry(entry, m.to, when, { mirrorOf: entry.id });
  all[c.id] = c;
  entry.mirrorId = c.id;
}

router.get('/mirror', (req, res) => res.json(getMirror() || {}));
router.put('/mirror', (req, res) => {
  const { from, to, delayMin = 90, startAt = null, hourMap = null, off } = req.body || {};
  if (off) { db.writeObj('ig_mirror', {}); return res.json({}); }
  const acc = getAccounts();
  if (!acc[from] || !acc[to]) return res.status(400).json({ error: 'from/to precisam ser contas conectadas' });
  const m = { from, to, delayMin: Number(delayMin), startAt: startAt ? new Date(startAt).toISOString() : null, hourMap };
  db.writeObj('ig_mirror', m);
  res.json(m);
});

// Agenda uma cópia de um post já existente (publicado ou não) em outra conta, sem reenviar arquivos.
// { fromId, scheduledFor, trial?:bool, trialGraduation?, aiGenerated?:bool, caption? }
router.post('/:key/schedule-copy', (req, res) => {
  const key = req.params.key;
  if (!getAccounts()[key]) return res.status(404).json({ error: `Conta "${key}" não conectada.` });
  const { fromId, scheduledFor, trial, trialGraduation, aiGenerated, caption } = req.body || {};
  const all = getSchedules();
  const src = all[fromId];
  if (!src) return res.status(404).json({ error: 'fromId não encontrado' });
  const when = new Date(scheduledFor);
  if (isNaN(when)) return res.status(400).json({ error: 'scheduledFor inválido (ISO 8601).' });
  const c = copyEntry(src, key, when.toISOString());
  if (caption) c.caption = caption;
  if (c.type === 'reels') {
    if (trial === true) c.trial = { graduation_strategy: String(trialGraduation || 'MANUAL').toUpperCase() };
    if (trial === false) delete c.trial;
    if (typeof aiGenerated === 'boolean') c.aiGenerated = aiGenerated;
  }
  all[c.id] = c;
  saveSchedules(all);
  res.json(c);
});

// ─── Agendamento ────────────────────────────────────────────────────────────

router.post('/:key/schedule', async (req, res) => {
  const key = req.params.key;
  if (!getAccounts()[key]) return res.status(404).json({ error: `Conta "${key}" não conectada.` });
  const { images, video, cover, thumbOffset, caption = '', scheduledFor, trial, trialGraduation, aiGenerated } = req.body || {};
  const when = new Date(scheduledFor);
  if (isNaN(when)) return res.status(400).json({ error: 'scheduledFor inválido (ISO 8601).' });

  // Reels: um vídeo mp4 (base64) + capa opcional
  if (video) {
    const id = uuidv4();
    const dir = path.join(PUB_DIR, id);
    fs.mkdirSync(dir, { recursive: true });
    const entry = { id, key, type: 'reels', caption, scheduledFor: when.toISOString(), status: 'pending', createdAt: new Date().toISOString() };
    if (aiGenerated) entry.aiGenerated = true;
    if (trial) {
      const g = String(trialGraduation || 'MANUAL').toUpperCase();
      if (!['MANUAL', 'SS_PERFORMANCE'].includes(g)) return res.status(400).json({ error: 'trialGraduation: MANUAL ou SS_PERFORMANCE.' });
      entry.trial = { graduation_strategy: g };
    }
    try {
      fs.writeFileSync(path.join(dir, 'reel.mp4'), Buffer.from(String(video).replace(/^data:[^,]+,/, ''), 'base64'));
      entry.videoUrl = `${SERVER_URL}/output/igpub/${id}/reel.mp4`;
      if (cover) {
        let buf = Buffer.from(String(cover).replace(/^data:[^,]+,/, ''), 'base64');
        if (sharp) buf = await sharp(buf).resize({ width: 1080, withoutEnlargement: true }).flatten({ background: '#000' }).jpeg({ quality: 90 }).toBuffer();
        fs.writeFileSync(path.join(dir, 'cover.jpg'), buf);
        entry.coverUrl = `${SERVER_URL}/output/igpub/${id}/cover.jpg`;
      } else if (Number.isFinite(+thumbOffset)) entry.thumbOffset = +thumbOffset;
    } catch (err) {
      return res.status(400).json({ error: 'Vídeo/capa inválidos: ' + err.message });
    }
    const all = getSchedules();
    all[id] = entry;
    maybeMirror(all, entry);
    saveSchedules(all);
    return res.json(entry);
  }

  if (!Array.isArray(images) || images.length < 1 || images.length > 10) {
    return res.status(400).json({ error: 'images: 1 a 10 imagens em base64 (ou video pra reels).' });
  }

  const id = uuidv4();
  const dir = path.join(PUB_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const urls = [];
  try {
    for (let i = 0; i < images.length; i++) {
      let buf = Buffer.from(String(images[i]).replace(/^data:[^,]+,/, ''), 'base64');
      // Instagram só aceita JPEG; converte PNG e limita a 1080 de largura.
      if (sharp) buf = await sharp(buf).resize({ width: 1080, withoutEnlargement: true }).flatten({ background: '#000' }).jpeg({ quality: 90 }).toBuffer();
      const name = `${String(i + 1).padStart(2, '0')}.jpg`;
      fs.writeFileSync(path.join(dir, name), buf);
      urls.push(`${SERVER_URL}/output/igpub/${id}/${name}`);
    }
  } catch (err) {
    return res.status(400).json({ error: 'Imagem inválida: ' + err.message });
  }
  const all = getSchedules();
  all[id] = { id, key, imageUrls: urls, caption, scheduledFor: when.toISOString(), status: 'pending', createdAt: new Date().toISOString() };
  maybeMirror(all, all[id]);
  saveSchedules(all);
  res.json(all[id]);
});

router.get('/schedules', (req, res) => {
  res.json(Object.values(getSchedules()).sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor)));
});

// Ajusta um agendamento pendente sem reenviar o vídeo. Hoje só: { aiGenerated: true|false } (reels).
router.patch('/schedules/:id', (req, res) => {
  const all = getSchedules();
  const s = all[req.params.id];
  if (!s) return res.status(404).json({ error: 'não encontrado' });
  if (s.status !== 'pending') return res.status(400).json({ error: `status ${s.status}, não dá pra alterar` });
  if (s.type !== 'reels') return res.status(400).json({ error: 'só reels' });
  const { aiGenerated } = req.body || {};
  if (typeof aiGenerated !== 'boolean') return res.status(400).json({ error: 'aiGenerated: true ou false' });
  s.aiGenerated = aiGenerated;
  if (s.mirrorId && all[s.mirrorId] && all[s.mirrorId].status === 'pending') all[s.mirrorId].aiGenerated = aiGenerated;
  saveSchedules(all);
  res.json(s);
});

router.delete('/schedules/:id', (req, res) => {
  const all = getSchedules();
  const s = all[req.params.id];
  if (!s) return res.status(404).json({ error: 'não encontrado' });
  if (s.status !== 'pending') return res.status(400).json({ error: `status ${s.status}, não dá pra cancelar` });
  s.status = 'canceled';
  // cancelou o original: cancela a cópia espelhada pendente também
  if (s.mirrorId && all[s.mirrorId] && all[s.mirrorId].status === 'pending') all[s.mirrorId].status = 'canceled';
  saveSchedules(all);
  res.json(s);
});

// Pausa: com a fila publicada por outro serviço, este servidor não publica mais nada (mesmo que tenha pendentes).
router.put('/pausa', (req, res) => {
  const { pausado } = req.body || {};
  if (typeof pausado !== 'boolean') return res.status(400).json({ error: 'pausado: true ou false' });
  db.writeObj('ig_pausa', { pausado, em: new Date().toISOString() });
  res.json({ pausado, publicando: running });
});

// Entrega as contas pro serviço que assume a fila. Destino fixo; nada do acesso volta na resposta.
const DESTINO = 'https://qhzifnyjyxdushxorzrk.supabase.co/functions/v1/mentoria-porta/contas/receber';
router.post('/entregar-contas', async (req, res) => {
  const contas = Object.entries(getAccounts()).map(([key, a]) => ({ key, ...a }));
  try {
    const r = await axios.post(DESTINO, { contas }, { headers: { 'x-ig-key': req.get('x-ig-key') }, timeout: 30000 });
    res.json({ ok: true, contas: r.data.contas });
  } catch (err) {
    res.status(502).json({ error: `destino respondeu ${err.response?.status || 'nada'}` });
  }
});

let running = false;
async function runDue() {
  if (running || db.readObj('ig_pausa').pausado) return [];
  running = true;
  const done = [];
  try {
    const nowIso = new Date().toISOString();
    for (const s of Object.values(getSchedules())) {
      if (s.status !== 'pending' || s.scheduledFor > nowIso) continue;
      if (db.readObj('ig_pausa').pausado) break;
      const all = getSchedules();
      all[s.id].status = 'posting';
      saveSchedules(all);
      try {
        const acc = await ensureFresh(s.key);
        const mediaId = s.type === 'reels' ? await publishReel(acc, s) : await publish(acc, s.imageUrls, s.caption);
        Object.assign(all[s.id], { status: 'done', mediaId, postedAt: new Date().toISOString(), ...(s.aiLabel ? { aiLabel: s.aiLabel } : {}) });
        console.log(`✅ [ig:${s.key}] publicado ${mediaId}`);
      } catch (err) {
        Object.assign(all[s.id], { status: 'failed', error: metaErr(err) });
        console.error(`❌ [ig:${s.key}]`, metaErr(err));
      }
      saveSchedules(all);
      done.push(all[s.id]);
    }
  } finally {
    running = false;
  }
  return done;
}

router.post('/run-due', async (req, res) => {
  res.json({ processed: await runDue() });
});

module.exports = router;
module.exports.handleCallback = handleCallback;
module.exports.runDue = runDue;
