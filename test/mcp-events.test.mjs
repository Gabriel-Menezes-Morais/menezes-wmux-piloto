// POC local de MCP Events contra um ChatGPT SIMULADO. Nenhuma requisição sai
// da máquina: o endpoint MCP escuta em 127.0.0.1 e o webhook vai para um
// receptor em memória. Cada teste usa a própria pasta temporária.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ALERT_EVENT, createMcpEvents, EVENT_NAME, loadOrCreateToken, TOOL_NAME } from '../src/mcp-events.mjs';
import { isPublicAddress, makeValidatedSend, parseSecret, sign, validateCallbackUrl, verify } from '../src/webhook.mjs';
import { createChatGptSim } from './chatgpt-sim.mjs';

const PROJECT = 'projeto-teste';
let counter = 0;
const wire = (overrides = {}) => ({
  event_id: `evt_sintetico_${(counter += 1)}`, type: 'finished', at: new Date().toISOString(), project: PROJECT, session: 'ses_0123456789abcdef', ...overrides,
});

async function setup(t, simOptions = {}, serviceOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'menezes-mcp-events-'));
  const sim = createChatGptSim(simOptions);
  const token = loadOrCreateToken(dir);
  const service = createMcpEvents({ stateDir: dir, token, project: PROJECT, send: sim.send, backoffBaseMs: 5, ...serviceOptions });
  await new Promise((done) => service.server.listen(0, '127.0.0.1', done));
  t.after(() => service.server.close());
  const endpoint = `http://127.0.0.1:${service.server.address().port}/mcp`;
  const call = sim.client(endpoint, token);
  const subscribe = (overrides = {}) => call('events/subscribe', { name: EVENT_NAME, arguments: { project: PROJECT }, delivery: sim.delivery(), cursor: null, ...overrides });
  return { dir, sim, token, service, endpoint, call, subscribe };
}
const errorOf = (reply) => reply.body.error;

test('assinatura Standard Webhooks: vetor público conhecido e segredo fora da faixa', () => {
  // Vetor de exemplo da documentação do Standard Webhooks.
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const signature = sign(secret, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}');
  assert.equal(signature, 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  assert.ok(verify(secret, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}', signature));
  assert.ok(!verify(secret, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265331, '{"test": 2432232314}', signature));

  assert.equal(parseSecret(`whsec_${Buffer.alloc(24).toString('base64')}`).length, 24);
  for (const bad of ['sem-prefixo', `whsec_${Buffer.alloc(23).toString('base64')}`, `whsec_${Buffer.alloc(65).toString('base64')}`, 'whsec_não é base64!', undefined]) {
    assert.throws(() => parseSecret(bad), { code: 'INVALID_SECRET' });
  }
});

test('destino do callback: só HTTPS, sem credencial, e só endereço público', async () => {
  for (const bad of ['http://exemplo.com/cb', 'https://usuario:senha@exemplo.com/cb', 'https://exemplo.com/cb#trecho', 'ftp://exemplo.com', 'isto não é url']) {
    assert.throws(() => validateCallbackUrl(bad), { code: 'INVALID_CALLBACK_URL' });
  }
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '2001:db8::1', '224.0.0.1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address);

  // O transporte real recusa ANTES de conectar: nome que resolve para rede interna e IP local literal.
  const rebinding = makeValidatedSend({ resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] });
  await assert.rejects(rebinding('https://parece-publico.example/cb', '{}', {}), { code: 'NOT_PUBLIC' });
  await assert.rejects(makeValidatedSend()('https://127.0.0.1/cb', '{}', {}), { code: 'NOT_PUBLIC' });
  await assert.rejects(makeValidatedSend()('https://[::1]/cb', '{}', {}), { code: 'NOT_PUBLIC' });
});

test('endpoint MCP exige o token e anuncia `events` no initialize', async (t) => {
  const { sim, endpoint, call } = await setup(t);
  assert.equal((await sim.client(endpoint, null)('initialize', {})).status, 401);
  assert.equal((await sim.client(endpoint, 'token-errado-token-errado-token-errado')('events/list', {})).status, 401);
  const { body } = await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'simulado', version: '0' } });
  assert.deepEqual(body.result.capabilities, { tools: {}, events: {} });
  assert.equal(errorOf(await call('events/poll', {})).code, -32601);
});

test('events/list descreve um evento, entrega por webhook, filtro por projeto e payload mínimo', async (t) => {
  const { call } = await setup(t);
  const { events } = (await call('events/list', {})).body.result;
  assert.equal(events.length, 2);
  assert.equal(events[1].name, 'wmux.alert');
  assert.deepEqual(Object.keys(events[1].payloadSchema.properties), ['project', 'session', 'kind']);
  assert.deepEqual(events[1].payloadSchema.properties.kind.enum, ['finished', 'blocked', 'unblocked']);
  assert.equal(events[0].name, 'wmux.agent_finished');
  assert.deepEqual(events[0].delivery, ['webhook']);
  assert.deepEqual(events[0].inputSchema.required, ['project']);
  assert.deepEqual(Object.keys(events[0].payloadSchema.properties), ['project', 'session']);
  assert.equal(events[0].payloadSchema.additionalProperties, false);
});

test('assinar: verifica o callback, guarda, é idempotente e não vaza o segredo', async (t) => {
  const { dir, sim, token, service, subscribe } = await setup(t);
  const first = (await subscribe()).body.result;
  assert.match(first.id, /^sub_[0-9a-f]{24}$/);
  assert.equal(first.cursor, null);
  assert.equal(first.truncated, false);
  assert.ok(Date.parse(first.refreshBefore) > Date.now());
  assert.equal(sim.state.verifications, 1);
  assert.match(sim.state.lastHeaders['webhook-id'], /^msg_verification_/);

  const again = (await subscribe()).body.result;
  assert.equal(again.id, first.id); // mesma identidade → mesma assinatura
  assert.equal(sim.state.verifications, 1); // verificação em cache: sem novo desafio
  assert.equal(service.subscriptions().length, 1);

  const visible = JSON.stringify(service.subscriptions()) + readFileSync(join(dir, 'mcp-events.log'), 'utf8');
  for (const secretText of [sim.secret, sim.secret.slice(6), token, new URL(sim.url).pathname]) assert.ok(!visible.includes(secretText));
  assert.ok(readFileSync(join(dir, 'subscriptions.json'), 'utf8').includes(sim.secret)); // só no arquivo de estado
});

test('assinar recusa: evento desconhecido, outro projeto, modo, URL, segredo e argumentos', async (t) => {
  const { sim, subscribe, service } = await setup(t);
  const code = async (overrides) => errorOf(await subscribe(overrides)).code;
  assert.equal(await code({ name: 'outro.evento' }), -32023);
  assert.equal(await code({ arguments: { project: 'projeto-de-cliente' } }), -32024);
  assert.equal(await code({ arguments: { project: PROJECT, extra: 1 } }), -32602);
  assert.equal(await code({ arguments: {} }), -32602);
  assert.equal(await code({ delivery: sim.delivery({ mode: 'poll' }) }), -32026);
  assert.equal(await code({ delivery: sim.delivery({ url: 'http://retorno.example/cb' }) }), -32602);
  assert.equal(await code({ delivery: sim.delivery({ secret: 'whsec_curto' }) }), -32602);
  assert.equal(await code({ ttlMs: -5 }), -32602);
  assert.equal(sim.state.verifications, 0);
  assert.equal(service.subscriptions().length, 0);
});

test('verificação do callback falha → -32015 com motivo categorizado, nada é guardado', async (t) => {
  const cases = [
    [{ wrongChallenge: true }, {}, 'challenge_failed'],
    [{ verificationStatus: 500 }, {}, 'http_5xx'],
    [{ verificationStatus: 403 }, {}, 'http_4xx'],
    [{}, { send: async () => { throw Object.assign(new Error('TIMEOUT'), { reason: 'timeout' }); } }, 'timeout'],
    [{}, { send: makeValidatedSend() }, 'connection_refused'], // transporte real + IP local: recusado antes de conectar
  ];
  for (const [simOptions, serviceOptions, reason] of cases) {
    const { sim, subscribe, service } = await setup(t, simOptions, serviceOptions);
    const delivery = reason === 'connection_refused' ? sim.delivery({ url: 'https://127.0.0.1/cb' }) : sim.delivery();
    const error = errorOf(await subscribe({ delivery }));
    assert.equal(error.code, -32015, reason);
    assert.equal(error.message, 'CallbackEndpointError');
    assert.deepEqual(error.data, { reason });
    assert.equal(service.subscriptions().length, 0);
  }
});

test('entrega: corpo e cabeçalhos do contrato, assinatura válida, filtro por projeto e por tipo', async (t) => {
  const { sim, service, subscribe } = await setup(t);
  const { id } = (await subscribe()).body.result;
  const event = wire();
  const [outcome] = await service.publish(event);
  assert.equal(outcome.status, 'acked');
  assert.equal(outcome.attempts, 1);

  assert.deepEqual(sim.state.accepted, [{ eventId: event.event_id, name: EVENT_NAME, timestamp: event.at, data: { project: PROJECT, session: event.session }, cursor: null }]);
  assert.equal(sim.state.lastHeaders['webhook-id'], event.event_id);
  assert.equal(sim.state.lastHeaders['x-mcp-subscription-id'], id);
  assert.equal(sim.state.lastHeaders['content-type'], 'application/json');
  assert.deepEqual(sim.state.rejected, []);

  assert.deepEqual(await service.publish(wire({ project: 'outro-projeto' })), []); // não casa com o filtro
  assert.deepEqual(await service.publish(wire({ type: 'blocked' })), []); // este POC só tem `finished`
  assert.equal(sim.state.accepted.length, 1);
});

test('dedup: o mesmo evento publicado duas vezes chega uma vez', async (t) => {
  const { sim, service, subscribe } = await setup(t);
  await subscribe();
  const event = wire();
  assert.equal((await service.publish(event))[0].status, 'acked');
  assert.equal((await service.publish(event))[0].status, 'duplicate');
  assert.equal(sim.state.eventAttempts, 1);
});

test('retry: mesmo eventId em toda tentativa, limite de tentativas, 410/413/redirecionamento não se repetem', async (t) => {
  const retried = await setup(t, { failFirst: 2 });
  await retried.subscribe();
  const event = wire();
  const [ok] = await retried.service.publish(event);
  assert.deepEqual([ok.status, ok.attempts], ['acked', 3]);
  assert.equal(retried.sim.state.accepted[0].eventId, event.event_id);
  assert.equal(retried.sim.state.duplicates, 0);

  const down = await setup(t, { failFirst: 99 });
  await down.subscribe();
  const [gaveUp] = await down.service.publish(wire());
  assert.deepEqual([gaveUp.status, gaveUp.attempts, gaveUp.httpStatus], ['failed', 4, 503]);

  for (const status of [410, 413, 302]) {
    const stopped = await setup(t, { eventStatus: status });
    await stopped.subscribe();
    const [dropped] = await stopped.service.publish(wire());
    assert.deepEqual([dropped.status, dropped.attempts, dropped.httpStatus], ['dropped', 1, status]);
  }
});

test('cancelar a assinatura para a entrega e é idempotente', async (t) => {
  const { sim, service, subscribe, call } = await setup(t);
  await subscribe();
  const params = { name: EVENT_NAME, arguments: { project: PROJECT }, delivery: { mode: 'webhook', url: sim.url } };
  assert.deepEqual((await call('events/unsubscribe', params)).body.result, {});
  assert.deepEqual((await call('events/unsubscribe', params)).body.result, {});
  assert.deepEqual(await service.publish(wire()), []);
  assert.equal(sim.state.eventAttempts, 0);
});

test('prazo: concede no máximo o pedido (com piso), nunca sem prazo, e para de entregar ao vencer', async (t) => {
  let clock = Date.now();
  const { sim, service, subscribe } = await setup(t, { now: () => clock }, { now: () => clock });
  const short = (await subscribe({ ttlMs: 1000 })).body.result;
  assert.equal(Date.parse(short.refreshBefore) - clock, 5 * 60 * 1000); // piso de 5 min
  const forever = (await subscribe({ ttlMs: null })).body.result;
  assert.equal(Date.parse(forever.refreshBefore) - clock, 24 * 60 * 60 * 1000); // sem prazo não é concedido

  clock += 24 * 60 * 60 * 1000 + 1;
  assert.deepEqual(await service.publish(wire({ at: new Date(clock).toISOString() })), []);
  assert.equal(sim.state.eventAttempts, 0);
});

test('reinício do serviço: a assinatura continua valendo', async (t) => {
  const { dir, sim, token, subscribe } = await setup(t);
  await subscribe();
  const restarted = createMcpEvents({ stateDir: dir, token, project: PROJECT, send: sim.send, backoffBaseMs: 5 });
  assert.equal((await restarted.publish(wire()))[0].status, 'acked');
});

test('troca de segredo na renovação: assina com o novo e o antigo durante a janela', async (t) => {
  const { sim, service, subscribe } = await setup(t);
  await subscribe();
  const replacement = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
  await subscribe({ delivery: sim.delivery({ secret: replacement }) });
  await service.publish(wire());
  assert.equal(sim.state.lastHeaders['webhook-signature'].split(' ').length, 2);
  assert.equal(sim.state.accepted.length, 1); // o receptor ainda confere com o segredo antigo
  sim.state.secret = replacement;
  await service.publish(wire());
  assert.equal(sim.state.accepted.length, 2); // e com o novo
});

test('recibo: a leitura do evento pela ferramenta registra ID e latência; 2xx sozinho não gera recibo', async (t) => {
  const { service, subscribe, call } = await setup(t);
  await subscribe();
  const event = wire();
  await service.publish(event);
  assert.deepEqual(service.receipts(), []); // entregue e aceito, mas ninguém leu ainda

  const { tools } = (await call('tools/list', {})).body.result;
  assert.deepEqual(tools.map((tool) => [tool.name, tool.annotations.readOnlyHint]), [[TOOL_NAME, true]]);
  const result = (await call('tools/call', { name: TOOL_NAME, arguments: { eventId: event.event_id } })).body.result;
  assert.match(result.structuredContent.receipt, /^rcpt_[0-9a-f]{16}$/);
  assert.deepEqual(Object.keys(result.structuredContent), ['receipt', 'eventId', 'name', 'kind', 'timestamp', 'project', 'session']);

  const [receipt] = service.receipts();
  assert.equal(receipt.eventId, event.event_id);
  assert.equal(receipt.receipt, result.structuredContent.receipt);
  assert.ok(receipt.latencyMs >= 0 && receipt.latencyMs < 5000);
  assert.equal((await call('tools/call', { name: TOOL_NAME, arguments: { eventId: 'evt_nao_existe' } })).body.result.isError, true);
  assert.equal((await call('tools/call', { name: TOOL_NAME, arguments: { eventId: '../subscriptions' } })).body.result.isError, true);
});

test('wmux.alert: recebe término, bloqueio e desbloqueio com kind; wmux.agent_finished segue só com término', async (t) => {
  const { sim, service, subscribe } = await setup(t);
  const alertSub = (await subscribe({ name: ALERT_EVENT })).body.result;
  const finishedSub = (await subscribe()).body.result;
  assert.notEqual(alertSub.id, finishedSub.id);
  const results = {};
  for (const type of ['finished', 'blocked', 'unblocked', 'session_ended']) {
    results[type] = (await service.publish(wire({ type }))).map((r) => [r.subscriptionId, r.status]).sort();
  }
  // As duas assinaturas usam o mesmo callback simulado, que deduplica por eventId: a segunda entrega do término é aceita (2xx) e contada como repetida.
  assert.deepEqual(results.finished, [[alertSub.id, 'acked'], [finishedSub.id, 'acked']].sort());
  assert.deepEqual(results.blocked, [[alertSub.id, 'acked']]);
  assert.deepEqual(results.unblocked, [[alertSub.id, 'acked']]);
  assert.deepEqual(results.session_ended, []); // fora da lista: não sai
  const got = sim.state.accepted.map((m) => [m.name, m.data.kind ?? null]);
  assert.deepEqual(got.filter(([n]) => n === 'wmux.alert'), [['wmux.alert', 'finished'], ['wmux.alert', 'blocked'], ['wmux.alert', 'unblocked']]);
  for (const m of sim.state.accepted) assert.deepEqual(Object.keys(m.data), m.name === 'wmux.alert' ? ['project', 'session', 'kind'] : ['project', 'session']);
});

test('o estado em disco do serviço só tem os arquivos esperados', async (t) => {
  const { dir, service, subscribe } = await setup(t);
  await subscribe();
  await service.publish(wire());
  assert.deepEqual(readdirSync(dir).sort(), ['deliveries', 'endpoint-authorization', 'endpoint-token', 'events', 'mcp-events.log', 'subscriptions.json']);
});

test('arquivo de cabeçalho para o tunnel-client autentica no endpoint', async (t) => {
  const { dir, endpoint } = await setup(t);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: readFileSync(join(dir, 'endpoint-authorization'), 'utf8') },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(response.status, 200);
});
