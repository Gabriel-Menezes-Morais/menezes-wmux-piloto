// Caminho completo de um hook: payload bruto -> evento mínimo -> fila -> entrega.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { loadConfig } from './config.mjs';
import { buildEvent, classify, opaque } from './normalize.mjs';
import { openQueue } from './queue.mjs';
import { makeDeliver } from './transport.mjs';

/** Sal local dos IDs opacos. Criado uma vez; apagar `data/` gera IDs novos. */
export function loadSalt(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, 'salt');
  try {
    writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return readFileSync(file, 'utf8');
}

/** Log local: só ID, tipo e resultado. Nunca conteúdo do payload. */
export function log(dataDir, line) {
  try {
    appendFileSync(join(dataDir, 'pilot.log'), `${new Date().toISOString()} ${line}\n`);
  } catch { /* log é melhor esforço */ }
}

/**
 * Enfileira um evento já classificado e tenta entregar.
 * Usado pelos hooks (push) e pela fonte de polling, que passa `source`
 * só para o log local — a origem não vai no evento.
 */
export async function submit({ cfg, type, sessionRaw, cwdRaw, at, projectName, source, drainBudgetMs }) {
  const salt = loadSalt(cfg.dataDir);
  const { event, neighborIds } = buildEvent({
    type, sessionRaw, cwdRaw, at, salt, projectName, dedupWindowMs: cfg.dedupWindowMs,
  });
  const queue = openQueue(cfg.dataDir);
  const status = queue.enqueue(event, neighborIds);
  log(cfg.dataDir, `${source} ${event.event_id} ${event.type} ${status}`);
  let drain = null;
  try {
    drain = await queue.drain(makeDeliver(cfg), {
      maxAttempts: cfg.maxAttempts, backoffBaseMs: cfg.backoffBaseMs, budgetMs: drainBudgetMs,
    });
  } catch (error) {
    // Transporte recusado pela configuração: o evento fica em pending.
    log(cfg.dataDir, `${source} drain-recusado ${String(error.code || 'ERROR')}`);
    drain = { refused: String(error.code || 'ERROR') };
  }
  return { status, event, drain };
}

/** Recebe o texto que o agente escreveu no stdin do hook. */
export async function handleHook(raw, { env = process.env, now = Date.now(), drainBudgetMs = 12_000 } = {}) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { status: 'ignored', why: 'not-json' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 'ignored', why: 'not-object' };
  const sessionRaw = typeof payload.session_id === 'string' ? payload.session_id
    : typeof payload['thread-id'] === 'string' ? payload['thread-id'] : '';
  if (!sessionRaw) return { status: 'ignored', why: 'no-session' };

  const cfg = loadConfig(env);
  const salt = loadSalt(cfg.dataDir);
  const blockedDir = join(cfg.dataDir, 'blocked');
  const marker = join(blockedDir, opaque('ses_', salt, sessionRaw));
  const blockedBefore = existsSync(marker);
  const { type, blocked } = classify(payload, blockedBefore);
  if (blocked && !blockedBefore) {
    mkdirSync(blockedDir, { recursive: true });
    writeFileSync(marker, '');
  } else if (!blocked && blockedBefore) {
    rmSync(marker, { force: true });
  }
  if (!type) return { status: 'ignored', why: 'no-signal' };

  return submit({
    cfg, type, sessionRaw, at: now, drainBudgetMs, source: 'hook',
    cwdRaw: typeof payload.cwd === 'string' ? payload.cwd : '',
    projectName: env.MENEZES_PILOT_PROJECT,
  });
}
