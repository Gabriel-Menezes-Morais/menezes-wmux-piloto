// Transportes. Os dois são locais: nada sai da máquina.
// Decisão de 26/11/2026: só ligação direta ao Dot; relays externos (Slack,
// Gmail, destino HTTP de terceiros) foram cancelados e não existem no código.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertWireEvent } from './normalize.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const fail = (code) => Object.assign(new Error(code), { code });

/** Devolve `deliver(event)`. Lança se a configuração não permitir o transporte. */
export function makeDeliver(cfg) {
  if (cfg.transport === 'dry-run') {
    mkdirSync(cfg.dataDir, { recursive: true });
    return async (event) => {
      assertWireEvent(event);
      appendFileSync(join(cfg.dataDir, 'dry-run-outbox.jsonl'), JSON.stringify(event) + '\n');
    };
  }
  if (cfg.transport === 'loopback') {
    const url = new URL(cfg.loopbackUrl);
    if (!LOOPBACK_HOSTS.has(url.hostname)) throw fail('LOOPBACK_ONLY');
    return async (event) => {
      assertWireEvent(event);
      let response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(event),
          redirect: 'error',
          signal: AbortSignal.timeout(3000),
        });
      } catch {
        throw fail('NETWORK');
      }
      if (!response.ok) throw fail(`HTTP_${response.status}`);
    };
  }
  throw fail('UNKNOWN_TRANSPORT');
}
