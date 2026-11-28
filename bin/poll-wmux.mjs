#!/usr/bin/env node
// FONTE DE POLLING — não é push.
//
// O wmux não oferece assinatura de eventos: `pane.agent_state` e
// `notification.list` só respondem a consulta. Este comando faz UMA consulta,
// compara com a foto anterior e emite a diferença. Não tem laço nem agendador:
// roda quando alguém o chama. Serve para o que os hooks não enxergam
// (`wmux notify`, painéis sem hook). Cobrir um painel que já tem o hook do
// piloto gera evento repetido — use um ou outro.
//
// Somente leitura no wmux. Do retorno só são lidos estado, IDs e horários;
// o texto das notificações nunca é lido nem guardado.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { submit } from '../src/emit.mjs';

const cfg = loadConfig();
const cli = process.env.WMUX_CLI || join(homedir(), 'wmux', 'app', 'resources', 'cli', 'wmux.js');
const wmux = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10_000 }));
const hash = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);

const snapshotFile = join(cfg.dataDir, 'poll-snapshot.json');
const previous = existsSync(snapshotFile) ? JSON.parse(readFileSync(snapshotFile, 'utf8')) : null;
const current = { surfaces: {}, notifications: [] };
const found = [];

for (const record of wmux('agent-state').states || []) {
  const blocked = record.state === 'blocked' || record.blockedSince != null;
  const key = hash(record.surfaceId);
  current.surfaces[key] = { state: record.state, blocked };
  const before = previous?.surfaces[key];
  if (!before) continue;
  let type = null;
  if (blocked !== before.blocked) type = blocked ? 'blocked' : 'unblocked';
  else if (before.state === 'working' && record.state === 'idle') type = 'finished';
  if (type) found.push({ type, sessionRaw: record.sessionId || record.surfaceId, cwdRaw: record.surfaceId, at: record.updatedAt });
}

const listed = wmux('list-notifications');
for (const item of Array.isArray(listed) ? listed : listed.notifications || []) {
  const key = hash(item.id);
  current.notifications.push(key);
  if (previous && !previous.notifications.includes(key)) {
    found.push({ type: 'alert', sessionRaw: item.surfaceId, cwdRaw: item.surfaceId, at: item.timestamp });
  }
}

const results = [];
for (const item of found) {
  const result = await submit({ cfg, ...item, source: 'poll', drainBudgetMs: 5000 });
  results.push({ event: result.event, status: result.status });
}
mkdirSync(cfg.dataDir, { recursive: true }); // primeira consulta sem eventos: a pasta ainda não existe
writeFileSync(snapshotFile, JSON.stringify(current));
console.log(JSON.stringify({ fonte: 'polling', primeiraFoto: !previous, eventos: results }, null, 2));
