// POC local de MCP Events (OpenAI): um serviço MCP isolado, autenticado, que
// oferece dois eventos — `wmux.agent_finished` e `wmux.alert` (término,
// bloqueio e desbloqueio, de todos os workspaces) — para UM projeto.
// Contrato: https://developers.openai.com/plugins/build/mcp-events
//
// Entram eventos sintéticos (CLI/testes) e os da ponte do console remoto
// (`remote-console run`). O caminho dos hooks reais
// não chama este módulo. Nada aqui abre porta fora de 127.0.0.1.
//
// Estado em disco (`stateDir`): assinaturas (com o segredo), registro de
// entregas (dedup) e um log que nunca recebe segredo, token nem o caminho da
// URL de retorno.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertWireEvent } from './normalize.mjs';
import { makeValidatedSend, parseSecret, sign, validateCallbackUrl } from './webhook.mjs';

export const EVENT_NAME = 'wmux.agent_finished';
// Evento único para todo aviso de agente que o wmux empurra (todos os workspaces).
export const ALERT_EVENT = 'wmux.alert';
export const ALERT_KINDS = ['finished', 'blocked', 'unblocked'];
const EVENT_NAMES = [EVENT_NAME, ALERT_EVENT];
export const TOOL_NAME = 'wmux_get_event';
export const MAX_BODY_BYTES = 256 * 1024;
const PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_MS = 5 * 60 * 1000;
const VERIFY_CACHE_MS = 10 * 60 * 1000;
const ROTATION_MS = 5 * 60 * 1000;
const MAX_SUBSCRIPTIONS = 20;

// Códigos: -32015 é o que a página da OpenAI pede para falha de callback; os
// demais seguem o rascunho da especificação citado por ela.
const rpcError = (code, message, data) => Object.assign(new Error(message), { rpc: { code, message, ...(data ? { data } : {}) } });
const invalid = (why) => rpcError(-32602, 'InvalidParams', { reason: why });

const canonical = (value) => (value && typeof value === 'object' && !Array.isArray(value)
  ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  : JSON.stringify(value));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const same = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

function eventDefinitions(project) {
  const finished = {
    name: EVENT_NAME,
    description: 'Um agente acompanhado pelo wmux terminou o turno no projeto indicado. Carrega só identificadores opacos.',
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'string', description: `Nome técnico do projeto a monitorar. Nesta prova só existe "${project}".` } },
      required: ['project'],
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: { project: { type: 'string' }, session: { type: 'string' } },
      required: ['project', 'session'],
      additionalProperties: false,
    },
  };
  const alert = {
    ...finished,
    name: ALERT_EVENT,
    description: 'Qualquer aviso de agente do wmux, em qualquer workspace: terminou (finished), precisa de você (blocked) ou destravou (unblocked). Carrega só identificadores opacos.',
    payloadSchema: {
      type: 'object',
      properties: { project: { type: 'string' }, session: { type: 'string' }, kind: { type: 'string', enum: ALERT_KINDS } },
      required: ['project', 'session', 'kind'],
      additionalProperties: false,
    },
  };
  return [finished, alert];
}

/**
 * @param {object} options
 * @param {string} options.stateDir  pasta exclusiva deste serviço
 * @param {string} options.token     token do endpoint MCP (Bearer)
 * @param {string} options.project   único projeto aceito nos filtros
 * @param {Function} [options.send]  transporte validado; os testes injetam um receptor simulado
 */
export function createMcpEvents({ stateDir, token, project, send = makeValidatedSend(), now = () => Date.now(), maxAttempts = 4, backoffBaseMs = 1000 }) {
  if (!token || token.length < 32) throw new Error('TOKEN_TOO_SHORT');
  for (const name of ['deliveries', 'events']) mkdirSync(join(stateDir, name), { recursive: true });
  const subsFile = join(stateDir, 'subscriptions.json');
  const principal = `local:${sha(token).slice(0, 16)}`; // quem está autenticado, sem guardar o token
  const verified = new Map(); // `${principal} ${url}` → validade

  const log = (line) => appendFileSync(join(stateDir, 'mcp-events.log'), `${new Date(now()).toISOString()} ${line}\n`);
  const load = () => (existsSync(subsFile) ? JSON.parse(readFileSync(subsFile, 'utf8')) : {});
  const save = (subs) => {
    const tmp = `${subsFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(subs), { mode: 0o600 });
    renameSync(tmp, subsFile);
  };
  const host = (url) => new URL(url).host;
  const subscriptionId = (url, name, args) => `sub_${sha([principal, url, name, canonical(args)].join('\n')).slice(0, 24)}`;

  function checkArguments(params) {
    if (!params || typeof params !== 'object') throw invalid('params');
    if (!EVENT_NAMES.includes(params.name)) throw rpcError(-32023, 'NotFound', { kind: 'event' });
    const args = params.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).join() !== 'project' || typeof args.project !== 'string') throw invalid('arguments');
    if (args.project !== project) throw rpcError(-32024, 'Forbidden');
    if (params.delivery?.mode !== 'webhook') throw rpcError(-32026, 'Unsupported', { feature: 'delivery.mode' });
    try {
      validateCallbackUrl(params.delivery.url);
    } catch {
      throw invalid('delivery.url');
    }
    return args;
  }

  /** Um POST assinado. Devolve `{ status, text }` ou lança erro com `reason`. */
  async function post(sub, id, body) {
    const timestamp = Math.floor(now() / 1000);
    const secrets = sub.previousSecret && sub.previousUntil > now() ? [sub.secret, sub.previousSecret] : [sub.secret];
    return send(sub.url, body, {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': sign(secrets, id, timestamp, body),
      'x-mcp-subscription-id': sub.id,
    });
  }

  async function verifyCallback(sub) {
    const key = `${principal} ${sub.url}`;
    if (verified.get(key) > now()) return;
    const challenge = randomBytes(32).toString('base64url');
    let reason = 'challenge_failed';
    try {
      const response = await post(sub, `msg_verification_${randomBytes(12).toString('hex')}`, JSON.stringify({ type: 'verification', challenge }));
      if (response.status >= 200 && response.status < 300) {
        let echoed;
        try { echoed = JSON.parse(response.text).challenge; } catch { /* corpo que não é JSON */ }
        if (typeof echoed === 'string' && same(echoed, challenge)) {
          verified.set(key, now() + VERIFY_CACHE_MS);
          return;
        }
      } else if (response.status >= 500) reason = 'http_5xx';
      else if (response.status >= 400) reason = 'http_4xx';
    } catch (error) {
      reason = error.reason || 'connection_refused';
    }
    log(`verificacao falhou host=${host(sub.url)} motivo=${reason}`);
    throw rpcError(-32015, 'CallbackEndpointError', { reason });
  }

  async function subscribe(params) {
    const args = checkArguments(params);
    try {
      parseSecret(params.delivery.secret);
    } catch {
      throw invalid('delivery.secret');
    }
    if (params.ttlMs !== undefined && params.ttlMs !== null && !(Number.isInteger(params.ttlMs) && params.ttlMs > 0)) throw invalid('ttlMs');

    const subs = load();
    const id = subscriptionId(params.delivery.url, params.name, args);
    const existing = subs[id];
    if (!existing && Object.keys(subs).length >= MAX_SUBSCRIPTIONS) throw rpcError(-32025, 'ResourceExhausted', { limit: 'subscriptions', max: MAX_SUBSCRIPTIONS });

    // `ttlMs` ausente ou nulo: prazo padrão (não concedemos assinatura sem prazo).
    const ttl = Math.max(MIN_TTL_MS, Math.min(params.ttlMs ?? DEFAULT_TTL_MS, DEFAULT_TTL_MS));
    const sub = { id, principal, name: params.name, arguments: args, url: params.delivery.url, secret: params.delivery.secret, expiresAt: now() + ttl };
    if (existing && existing.secret !== sub.secret) Object.assign(sub, { previousSecret: existing.secret, previousUntil: now() + ROTATION_MS });

    await verifyCallback(sub);
    subs[id] = sub;
    save(subs);
    log(`${existing ? 'renovada' : 'criada'} ${id} host=${host(sub.url)}`);
    return { id, refreshBefore: new Date(sub.expiresAt).toISOString(), cursor: null, truncated: false };
  }

  function unsubscribe(params) {
    const args = checkArguments(params);
    const subs = load();
    const id = subscriptionId(params.delivery.url, params.name, args);
    if (subs[id]) {
      delete subs[id];
      save(subs);
      log(`encerrada ${id}`);
    }
    return {};
  }

  /**
   * Entrega um evento do piloto (cinco campos) a cada assinatura que casa com o
   * projeto. `wmux.agent_finished` recebe só `finished`; `wmux.alert` recebe
   * finished, blocked e unblocked. Uma tentativa por vez, espera dobrando, limite fixo.
   */
  async function publish(wireEvent) {
    assertWireEvent(wireEvent);
    if (!ALERT_KINDS.includes(wireEvent.type)) return [];
    const bodies = {};
    const bodyFor = (name) => {
      if (bodies[name]) return bodies[name];
      const data = { project: wireEvent.project, session: wireEvent.session };
      if (name === ALERT_EVENT) data.kind = wireEvent.type;
      const body = JSON.stringify({ eventId: wireEvent.event_id, name, timestamp: wireEvent.at, data, cursor: null });
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('EVENT_TOO_LARGE');
      return (bodies[name] = body);
    };
    writeFileSync(join(stateDir, 'events', `${wireEvent.event_id}.json`), JSON.stringify(wireEvent));

    const results = [];
    for (const sub of Object.values(load())) {
      const name = sub.name || EVENT_NAME;
      if (name === EVENT_NAME && wireEvent.type !== 'finished') continue;
      if (sub.arguments.project !== wireEvent.project || sub.expiresAt <= now()) continue;
      const body = bodyFor(name);
      const record = join(stateDir, 'deliveries', `${sub.id}__${wireEvent.event_id}.json`);
      try {
        writeFileSync(record, JSON.stringify({ status: 'sending' }), { flag: 'wx' });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        results.push({ subscriptionId: sub.id, status: 'duplicate' });
        continue;
      }
      const started = now();
      const outcome = { subscriptionId: sub.id, status: 'failed', attempts: 0, httpStatus: 0 };
      while (outcome.attempts < maxAttempts) {
        outcome.attempts += 1;
        try {
          outcome.httpStatus = (await post(sub, wireEvent.event_id, body)).status;
        } catch {
          outcome.httpStatus = 0;
        }
        const { httpStatus } = outcome;
        if (httpStatus >= 200 && httpStatus < 300) outcome.status = 'acked';
        // 410 e 413 não se repetem (página); redirecionamento não é seguido nem repetido.
        else if (httpStatus === 410 || httpStatus === 413 || (httpStatus >= 300 && httpStatus < 400)) outcome.status = 'dropped';
        if (outcome.status !== 'failed' || outcome.attempts >= maxAttempts) break;
        await sleep(backoffBaseMs * 2 ** (outcome.attempts - 1));
      }
      outcome.latencyMs = now() - started;
      writeFileSync(record, JSON.stringify(outcome));
      log(`entrega ${sub.id} ${wireEvent.event_id} ${outcome.status} http=${outcome.httpStatus} tentativas=${outcome.attempts}`);
      results.push(outcome);
    }
    return results;
  }

  /**
   * Ferramenta de leitura que o assinante chama ao tratar o evento. É o recibo
   * do lado de cá: um 2xx só prova que o webhook chegou; esta chamada prova que
   * uma execução começou e leu o evento, e mede o tempo desde o fato.
   */
  function getEvent(params) {
    if (params?.name !== TOOL_NAME) throw rpcError(-32602, 'InvalidParams', { reason: 'tool' });
    const id = params.arguments?.eventId;
    const file = typeof id === 'string' && /^evt_[A-Za-z0-9_-]{1,80}$/.test(id) ? join(stateDir, 'events', `${id}.json`) : '';
    if (!file || !existsSync(file)) return { isError: true, content: [{ type: 'text', text: 'evento desconhecido' }] };
    const event = JSON.parse(readFileSync(file, 'utf8'));
    const record = { receipt: `rcpt_${randomBytes(8).toString('hex')}`, eventId: id, name: event.type === 'finished' ? EVENT_NAME : ALERT_EVENT, kind: event.type, timestamp: event.at, project: event.project, session: event.session };
    appendFileSync(join(stateDir, 'receipts.jsonl'), `${JSON.stringify({ receipt: record.receipt, eventId: id, readAt: new Date(now()).toISOString(), latencyMs: now() - Date.parse(event.at) })}\n`);
    log(`leitura ${id} ${record.receipt}`);
    return { content: [{ type: 'text', text: JSON.stringify(record) }], structuredContent: record };
  }

  const TOOL = {
    name: TOOL_NAME,
    description: 'Lê o registro mínimo de um evento wmux.agent_finished já entregue e devolve um recibo. Chame uma vez ao tratar o evento e cite o recibo na resposta.',
    inputSchema: { type: 'object', properties: { eventId: { type: 'string', description: 'O eventId recebido no evento.' } }, required: ['eventId'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };

  async function handleRpc(message) {
    switch (message.method) {
      case 'initialize':
        return { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {}, events: {} }, serverInfo: { name: 'menezes-wmux-piloto', version: '0.1.0' } };
      case 'ping': return {};
      case 'tools/list': return { tools: [TOOL] };
      case 'tools/call': return getEvent(message.params);
      case 'events/list': return { events: eventDefinitions(project) };
      case 'events/subscribe': return subscribe(message.params);
      case 'events/unsubscribe': return unsubscribe(message.params);
      default: throw rpcError(-32601, 'MethodNotFound');
    }
  }

  // Endpoint MCP: POST /mcp, um pedido JSON-RPC por requisição, resposta JSON.
  const server = createServer((request, response) => {
    const reply = (status, payload) => {
      response.writeHead(status, payload === undefined ? {} : { 'content-type': 'application/json' });
      response.end(payload === undefined ? undefined : JSON.stringify(payload));
    };
    if (request.url !== '/mcp') return reply(404);
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      return reply(405);
    }
    const [scheme, presented] = String(request.headers.authorization || '').split(' ');
    if (scheme !== 'Bearer' || !same(sha(presented || ''), sha(token))) {
      response.setHeader('www-authenticate', 'Bearer');
      return reply(401);
    }
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { if (raw.length <= 1024 * 1024) raw += chunk; });
    request.on('end', async () => {
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'ParseError' } });
      }
      if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'InvalidRequest' } });
      if (message.id === undefined) return reply(202); // notificação (ex.: notifications/initialized)
      try {
        reply(200, { jsonrpc: '2.0', id: message.id, result: await handleRpc(message) });
      } catch (error) {
        if (!error.rpc) log(`erro interno em ${message.method}`);
        reply(200, { jsonrpc: '2.0', id: message.id, error: error.rpc || { code: -32603, message: 'InternalError' } });
      }
    });
  });

  const receipts = () => (existsSync(join(stateDir, 'receipts.jsonl'))
    ? readFileSync(join(stateDir, 'receipts.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

  return { server, handleRpc, publish, receipts, subscriptions: () => Object.values(load()).map(({ secret, previousSecret, url, ...rest }) => ({ ...rest, host: host(url) })) };
}

/** Lê o token do serviço ou cria um novo. Nunca é impresso nem registrado. */
export function loadOrCreateToken(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, 'endpoint-token');
  try {
    writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const token = readFileSync(file, 'utf8').trim();
  // Valor pronto do cabeçalho Authorization, para o tunnel-client ler por
  // referência (`mcp.extra_headers` com `file:`), sem o token passar por
  // argumento, variável de ambiente ou log.
  writeFileSync(join(stateDir, 'endpoint-authorization'), `Bearer ${token}`, { mode: 0o600 });
  return token;
}
