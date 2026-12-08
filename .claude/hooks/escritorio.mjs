#!/usr/bin/env node
// 🏢 Escritório dos agentes — aviso automático (Claude Code hook). Plano: docs/escritorio/PLANO.md.
// Inspirado no hook do vitormenoli/agent-office-3d (MIT, Copyright (c) 2026 Vitor Menoli): mesma blindagem
// (sempre sai com código 0, nunca escreve no stdout, tempo curto, erro engolido). Diferença por decisão do dono
// (08/12): só o Fabricio lê os dados, então mandamos pedido, ferramenta, entrada e resumo do resultado
// (cortados em ~2 mil caracteres) pra edge function agentes-evento na nuvem.
// A chave (header x-agente-key) NÃO está aqui: o proxy da sessão na nuvem injeta. Sem chave → 401, calado.
// Variáveis: ESCRITORIO_DESLIGADO=1 (não faz nada), ESCRITORIO_CONTA=fmteam (conta da Roberta),
//            ESCRITORIO_DEBUG=1 (diagnóstico no stderr), ESCRITORIO_URL (outra URL, p/ teste).
import path from 'node:path';

const URL_PADRAO = 'https://qhzifnyjyxdushxorzrk.supabase.co/functions/v1/agentes-evento';
const MAX_STDIN = 1024 * 1024;
const STDIN_MS = 3000;
const POST_MS = 4000;
const SAIDA_MS = 8000;
const MAX = 2000;

function debug(m) {
  if (process.env.ESCRITORIO_DEBUG === '1') { try { process.stderr.write(`[escritorio] ${m}\n`); } catch {} }
}
function corta(v, max = MAX) {
  if (v === undefined || v === null) return undefined;
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { return undefined; }
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
function lerStdin() {
  return new Promise((resolve) => {
    const partes = []; let tam = 0; let feito = false;
    const fim = (v) => { if (feito) return; feito = true; clearTimeout(t); try { process.stdin.destroy(); } catch {} resolve(v); };
    const t = setTimeout(() => fim(null), STDIN_MS);
    try {
      process.stdin.on('data', (c) => { tam += c.length; if (tam > MAX_STDIN) return fim(null); partes.push(c); });
      process.stdin.on('end', () => fim(Buffer.concat(partes).toString('utf8')));
      process.stdin.on('error', () => fim(null));
    } catch { fim(null); }
  });
}
// Entrada da ferramenta: tudo, menos campos enormes (conteúdo de arquivo), cortados.
function entrada(input) {
  if (!input || typeof input !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    out[k] = typeof v === 'string' ? corta(v, ['content', 'new_string', 'old_string', 'query'].includes(k) ? 300 : 800) : v;
  }
  const s = corta(out, 1500);
  try { return JSON.parse(s); } catch { return { resumo: s }; }
}

export function montar(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const evento = typeof raw.hook_event_name === 'string' ? raw.hook_event_name : '';
  if (!evento) return null;
  const localId = process.env.CLAUDE_CODE_SESSION_ID || raw.session_id;
  if (!localId) return null;
  const p = {
    evento,
    local_id: String(localId).slice(0, 128),
    remote_id: process.env.CLAUDE_CODE_REMOTE_SESSION_ID || undefined,
    conta: process.env.ESCRITORIO_CONTA === 'fmteam' ? 'fmteam' : 'fabricio',
    repo: raw.cwd ? path.basename(String(raw.cwd)) : undefined,
    filho: process.env.CLAUDE_CODE_CHILD_SESSION === '1' || undefined,
    agent_type: corta(raw.agent_type, 64),
    tool: typeof raw.tool_name === 'string' ? raw.tool_name.slice(0, 128) : undefined,
  };
  if (evento === 'UserPromptSubmit') p.prompt = corta(raw.prompt);
  if (evento === 'PreToolUse' || evento === 'PostToolUse' || evento === 'PostToolUseFailure') p.input = entrada(raw.tool_input);
  if (evento === 'PostToolUse') p.output = corta(raw.tool_response, 900);
  if (evento === 'PostToolUseFailure') p.error = corta(raw.error);
  if (evento === 'Notification') p.message = corta(raw.message, 300);
  if (evento === 'Stop') p.last_message = corta(raw.last_assistant_message);
  if (evento === 'SessionStart') p.source = raw.source;
  if (evento === 'SessionEnd') p.reason = raw.reason;
  return p;
}

async function main() {
  if (process.env.ESCRITORIO_DESLIGADO === '1') return debug('desligado');
  const txt = await lerStdin();
  if (!txt || !txt.trim()) return debug('stdin vazio');
  let raw; try { raw = JSON.parse(txt); } catch { return debug('stdin não é JSON'); }
  const p = montar(raw);
  if (!p) return debug('evento não reconhecido');
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), POST_MS);
  try {
    const r = await fetch(process.env.ESCRITORIO_URL || URL_PADRAO, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p), signal: ctl.signal,
    });
    debug(`POST -> ${r.status}`);
  } catch (e) { debug(`falhou (${e && (e.cause?.code || e.name)})`); }
  finally { clearTimeout(t); }
}

setTimeout(() => process.exit(0), SAIDA_MS).unref();
process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));
main().catch(() => {}).finally(() => process.exit(0));
