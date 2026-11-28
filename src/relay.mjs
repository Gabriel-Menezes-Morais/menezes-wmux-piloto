// Relay de TESTE, só em 127.0.0.1. Faz o papel do destino para provar entrega,
// dedup e retry sem sair da máquina. Não é o relay da Menezes.
//
// Trata o corpo como dado: só aceita o contrato exato de cinco campos e nunca
// interpreta o conteúdo.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { assertWireEvent } from './normalize.mjs';

const MAX_BODY = 4096;

/** `failFirst`: responde 503 às N primeiras requisições (prova de retry). */
export function createRelay({ failFirst = 0, receivedFile = '' } = {}) {
  const seen = new Set();
  const stats = { requests: 0, accepted: 0, duplicates: 0, rejected: 0, failed: 0 };
  const server = createServer((req, res) => {
    const reply = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/events') return reply(404, { status: 'not-found' });
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { if (body.length <= MAX_BODY) body += chunk; });
    req.on('end', () => {
      stats.requests += 1;
      if (stats.requests <= failFirst) {
        stats.failed += 1;
        return reply(503, { status: 'unavailable' });
      }
      let event;
      try {
        if (body.length > MAX_BODY) throw new Error('grande demais');
        event = JSON.parse(body);
        assertWireEvent(event);
      } catch {
        stats.rejected += 1;
        return reply(400, { status: 'rejected' });
      }
      if (seen.has(event.event_id)) {
        stats.duplicates += 1;
        return reply(200, { status: 'duplicate' });
      }
      seen.add(event.event_id);
      stats.accepted += 1;
      if (receivedFile) appendFileSync(receivedFile, JSON.stringify(event) + '\n');
      return reply(200, { status: 'accepted' });
    });
  });
  return { server, stats, seen };
}

export function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}
