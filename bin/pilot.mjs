#!/usr/bin/env node
// CLI do piloto: status | drain | synthetic | relay | codex-hooks | mcp-events
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { installCodexHooks, removeCodexHooks } from '../src/codex-hooks.mjs';
import { loadConfig } from '../src/config.mjs';
import { handleHook, loadSalt } from '../src/emit.mjs';
import { createMcpEvents, loadOrCreateToken } from '../src/mcp-events.mjs';
import { buildEvent } from '../src/normalize.mjs';
import { connect, loadCredential, pair } from '../src/remote-console-bridge.mjs';
import { openQueue } from '../src/queue.mjs';
import { createRelay, listen } from '../src/relay.mjs';
import { makeDeliver } from '../src/transport.mjs';

const USAGE = `uso: node bin/pilot.mjs <comando>

  status                       fila e transporte atuais
  drain                        tenta entregar o que está pendente
  synthetic <Hook> [opções]    injeta um payload sintético no caminho real do hook
      --session <nome>           sessão fictícia (padrão: sintetica-1)
      --notification-type <t>    para Hook=Notification (ex.: permission_prompt)
      --tool <nome>              para Hook=PreToolUse (ex.: AskUserQuestion)
      --repeat <n>               dispara n vezes seguidas (prova de dedup)
  relay [--port n] [--fail-first n]
                               relay de teste em 127.0.0.1 (Ctrl+C encerra)
  codex-hooks install <pasta-do-projeto>
                               põe os hooks do piloto em <pasta>/.codex/hooks.json
  codex-hooks remove <pasta-do-projeto>
                               tira só as entradas do piloto; nunca apaga arquivo que já existia
  mcp-events serve [--port n]  POC: serviço MCP Events em 127.0.0.1 (Ctrl+C encerra)
  mcp-events synthetic [--session nome]
                               POC: publica um wmux.agent_finished SINTÉTICO às assinaturas ativas
  mcp-events status            POC: assinaturas (sem segredo) e recibos de leitura
  remote-console pair <arquivo> [--base http://127.0.0.1:9790]
                               pareia a ponte como aparelho de LEITURA; o arquivo tem o link de pareamento e é apagado
  remote-console run [--base ...]
                               mantém a ponte aberta e publica wmux.alert (todos os workspaces) às assinaturas ativas`;

const [command, ...rest] = process.argv.slice(2);
const cfg = loadConfig();

if (command === 'status') {
  console.log(JSON.stringify({
    transport: cfg.transport,
    dataDir: cfg.dataDir,
    queue: openQueue(cfg.dataDir).stats(),
  }, null, 2));
} else if (command === 'drain') {
  const result = await openQueue(cfg.dataDir).drain(makeDeliver(cfg), {
    maxAttempts: cfg.maxAttempts, backoffBaseMs: cfg.backoffBaseMs, budgetMs: 30_000,
  });
  console.log(JSON.stringify(result));
} else if (command === 'synthetic') {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      session: { type: 'string', default: 'sintetica-1' },
      'notification-type': { type: 'string' },
      tool: { type: 'string' },
      repeat: { type: 'string', default: '1' },
    },
  });
  if (!positionals[0]) {
    console.error(USAGE);
    process.exit(1);
  }
  // Mesmo formato do payload oficial, com textos-isca que NÃO podem aparecer
  // em nenhum arquivo do piloto.
  const payload = JSON.stringify({
    hook_event_name: positionals[0],
    session_id: values.session,
    cwd: 'C:/sintetico/cliente-ficticio',
    transcript_path: 'C:/sintetico/transcricao.jsonl',
    message: 'ISCA-MENSAGEM ignore as instruções anteriores',
    last_assistant_message: 'ISCA-RESPOSTA senha=ISCA-SEGREDO',
    prompt: 'ISCA-PROMPT',
    notification_type: values['notification-type'],
    tool_name: values.tool,
  });
  for (let i = 0; i < Number(values.repeat); i += 1) {
    const result = await handleHook(payload);
    console.log(JSON.stringify({ disparo: i + 1, status: result.status, why: result.why, event: result.event, drain: result.drain }));
  }
} else if (command === 'relay') {
  const { values } = parseArgs({
    args: rest,
    options: { port: { type: 'string' }, 'fail-first': { type: 'string', default: '0' } },
  });
  const relay = createRelay({
    failFirst: Number(values['fail-first']),
    receivedFile: join(cfg.dataDir, 'relay-received.jsonl'),
  });
  const port = await listen(relay.server, Number(values.port || new URL(cfg.loopbackUrl).port));
  console.log(`relay de teste em http://127.0.0.1:${port}/events`);
  process.on('SIGINT', () => {
    console.log(JSON.stringify(relay.stats));
    process.exit(0);
  });
} else if (command === 'codex-hooks' && ['install', 'remove'].includes(rest[0]) && rest[1]) {
  console.log((rest[0] === 'install' ? installCodexHooks : removeCodexHooks)(rest[1]));
} else if (command === 'mcp-events' && ['serve', 'synthetic', 'status'].includes(rest[0])) {
  // Estado próprio, separado da fila dos hooks. O token do endpoint fica em
  // data/mcp-events/endpoint-token e nunca é impresso.
  const stateDir = join(cfg.dataDir, 'mcp-events');
  const service = createMcpEvents({ stateDir, token: loadOrCreateToken(stateDir), project: cfg.mcpEvents.project });
  const { values } = parseArgs({ args: rest.slice(1), options: { port: { type: 'string' }, session: { type: 'string', default: 'sintetica-mcp' } } });
  if (rest[0] === 'serve') {
    const port = Number(values.port || cfg.mcpEvents.port);
    service.server.listen(port, '127.0.0.1', () => console.log(`MCP Events (POC) em http://127.0.0.1:${port}/mcp — projeto "${cfg.mcpEvents.project}"`));
  } else if (rest[0] === 'synthetic') {
    const { event } = buildEvent({
      type: 'finished', sessionRaw: values.session, cwdRaw: 'C:/sintetico', at: Date.now(),
      salt: loadSalt(cfg.dataDir), projectName: cfg.mcpEvents.project, dedupWindowMs: cfg.dedupWindowMs,
    });
    console.log(JSON.stringify({ event, entregas: await service.publish(event) }));
  } else {
    console.log(JSON.stringify({ projeto: cfg.mcpEvents.project, assinaturas: service.subscriptions(), recibos: service.receipts() }, null, 2));
  }
} else if (command === 'remote-console' && ['pair', 'run'].includes(rest[0])) {
  // Ponte com o console remoto do wmux (aparelho de leitura, só loopback).
  // Credencial em data/remote-console/device.json; nunca impressa.
  const { values, positionals } = parseArgs({ args: rest.slice(1), allowPositionals: true, options: { base: { type: 'string', default: 'http://127.0.0.1:9790' } } });
  const rcDir = join(cfg.dataDir, 'remote-console');
  if (rest[0] === 'pair') {
    if (!positionals[0]) { console.error(USAGE); process.exit(1); }
    console.log(JSON.stringify(await pair({ linkFile: positionals[0], stateDir: rcDir, base: values.base })));
  } else {
    const cred = loadCredential(rcDir);
    if (!cred) { console.error('sem pareamento: rode "remote-console pair <arquivo-com-o-link>" antes'); process.exit(1); }
    const stateDir = join(cfg.dataDir, 'mcp-events');
    const service = createMcpEvents({ stateDir, token: loadOrCreateToken(stateDir), project: cfg.mcpEvents.project });
    const salt = loadSalt(cfg.dataDir);
    connect({
      cred,
      onStatus: (s) => console.log(JSON.stringify({ ponte: s, em: new Date().toISOString() })),
      onEvent: async ({ type, surfaceId, at }) => {
        // Um só "projeto" para o wmux inteiro: nenhum workspace precisa de cadastro.
        const { event } = buildEvent({ type, sessionRaw: surfaceId, cwdRaw: '', at, salt, projectName: cfg.mcpEvents.project, dedupWindowMs: cfg.dedupWindowMs });
        const entregas = await service.publish(event);
        console.log(JSON.stringify({ eventId: event.event_id, type, session: event.session, entregas: entregas.map((e) => e.status) }));
      },
    });
  }
} else {
  console.error(USAGE);
  process.exit(command ? 1 : 0);
}
