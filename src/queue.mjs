// Fila persistente em disco: um arquivo por evento.
//
//   queue/pending/<event_id>.json  aguardando entrega (com contador de tentativas)
//   queue/done/<event_id>.json     entregue; guardado 24 h para dedup
//   queue/dead/<event_id>.json     esgotou as tentativas
//
// Dedup: o arquivo é criado com a flag `wx` (falha se já existe), então dois
// processos de hook concorrentes com o mesmo ID nunca enfileiram duas vezes.
// Entrega: pelo menos uma vez. O relay deduplica pelo mesmo event_id.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertWireEvent } from './normalize.mjs';

const DONE_TTL_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 30_000;
const STATES = ['pending', 'done', 'dead'];

const pauseCell = new Int32Array(new SharedArrayBuffer(4));
const pause = (ms) => Atomics.wait(pauseCell, 0, 0, ms);

/**
 * Exclusão mútua curta entre processos, síncrona: a seção protegida dura
 * microssegundos. Trava com mais de 5 s é de processo morto e é removida. Se
 * não conseguir em 3 s, segue sem trava — pior caso, um evento duplicado, que
 * o destino deduplica pelo conteúdo; perder o evento seria pior.
 */
function exclusive(lockPath, run) {
  const deadline = Date.now() + 3000;
  let held = false;
  while (!held && Date.now() < deadline) {
    try {
      mkdirSync(lockPath);
      held = true;
    } catch (error) {
      // EPERM: no Windows, a pasta ainda está sendo removida por quem saiu.
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 5000) rmdirSync(lockPath);
      } catch { /* outro processo já removeu */ }
      pause(2);
    }
  }
  try {
    return run();
  } finally {
    if (held) try { rmdirSync(lockPath); } catch { /* já removida */ }
  }
}

export function openQueue(dataDir) {
  const dir = (state) => join(dataDir, 'queue', state);
  const file = (state, id) => join(dir(state), `${id}.json`);
  for (const state of STATES) mkdirSync(dir(state), { recursive: true });
  const lockDir = join(dataDir, 'queue', 'drain.lock');
  const known = (id) => STATES.some((state) => existsSync(file(state, id)));

  const move = (item, to) => {
    writeFileSync(file(to, item.event.event_id), JSON.stringify(item));
    rmSync(file('pending', item.event.event_id), { force: true });
  };

  // Um drenador por vez. Trava velha (processo morto) é removida.
  async function lock(deadline) {
    for (;;) {
      try {
        mkdirSync(lockDir);
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS) rmdirSync(lockDir);
      } catch { /* outro processo já removeu */ }
      if (Date.now() + 150 > deadline) return false;
      await sleep(150);
    }
  }

  function pruneDone(now) {
    for (const name of readdirSync(dir('done'))) {
      const path = join(dir('done'), name);
      try {
        if (now - statSync(path).mtimeMs > DONE_TTL_MS) rmSync(path, { force: true });
      } catch { /* sumiu no meio */ }
    }
  }

  return {
    /** 'queued' ou 'duplicate'. `alsoDuplicateOf`: IDs equivalentes (janela anterior). */
    enqueue(event, alsoDuplicateOf = []) {
      assertWireEvent(event);
      // Conferir e gravar precisam ser um passo só entre processos: sem isso,
      // dois hooks simultâneos em lados opostos da virada da janela (IDs
      // diferentes) não se enxergam e os dois enfileiram.
      return exclusive(join(dataDir, 'queue', 'enqueue.lock'), () => {
        if ([event.event_id, ...alsoDuplicateOf].some(known)) return 'duplicate';
        try {
          writeFileSync(file('pending', event.event_id), JSON.stringify({ event, attempts: 0, nextAttemptAt: 0 }), { flag: 'wx' });
        } catch (error) {
          if (error.code === 'EEXIST') return 'duplicate';
          throw error;
        }
        return 'queued';
      });
    },

    /**
     * Entrega o que está pendente. Tentativas limitadas por evento
     * (`maxAttempts`, com espera dobrando a cada falha) e tempo total limitado
     * (`budgetMs`). O que não couber no tempo fica em pending para o próximo
     * evento ou para `pilot drain`.
     */
    async drain(deliver, { maxAttempts, backoffBaseMs, budgetMs }) {
      const deadline = Date.now() + budgetMs;
      const result = { delivered: 0, failedAttempts: 0, dead: 0, locked: false };
      if (!(await lock(deadline))) return { ...result, locked: true };
      try {
        pruneDone(Date.now());
        for (;;) {
          let nextDue = Infinity;
          for (const name of readdirSync(dir('pending'))) {
            let item;
            try {
              item = JSON.parse(readFileSync(join(dir('pending'), name), 'utf8'));
              assertWireEvent(item.event);
            } catch {
              continue; // ainda sendo escrito, ou corrompido: não envia
            }
            if (item.nextAttemptAt > Date.now()) {
              nextDue = Math.min(nextDue, item.nextAttemptAt);
              continue;
            }
            item.attempts += 1;
            try {
              await deliver(item.event);
              item.deliveredAt = new Date().toISOString();
              move(item, 'done');
              result.delivered += 1;
            } catch (error) {
              item.lastError = String(error.code || 'ERROR').slice(0, 40);
              result.failedAttempts += 1;
              if (item.attempts >= maxAttempts) {
                move(item, 'dead');
                result.dead += 1;
              } else {
                item.nextAttemptAt = Date.now() + backoffBaseMs * 2 ** (item.attempts - 1);
                writeFileSync(file('pending', item.event.event_id), JSON.stringify(item));
                nextDue = Math.min(nextDue, item.nextAttemptAt);
              }
            }
          }
          if (nextDue === Infinity || nextDue > deadline) break;
          await sleep(Math.max(0, nextDue - Date.now()));
          utimesSync(lockDir, new Date(), new Date());
        }
        return result;
      } finally {
        try { rmdirSync(lockDir); } catch { /* já removida */ }
      }
    },

    stats() {
      return Object.fromEntries(STATES.map((state) => [state, readdirSync(dir(state)).length]));
    },

    read(state, id) {
      return JSON.parse(readFileSync(file(state, id), 'utf8'));
    },
  };
}
