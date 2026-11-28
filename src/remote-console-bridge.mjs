// Ponte: console remoto do wmux → eventos do piloto.
//
// O console remoto do wmux já empurra, por WebSocket, avisos de agente a cada
// aparelho pareado: `{t:'notify', kind:'done'|'blocked'}` e a lista de agentes
// `{t:'agents'}` quando ela muda. Vale para todos os workspaces da instância,
// inclusive os criados depois, sem cadastro por projeto.
//
// Esta ponte se pareia como um aparelho de LEITURA (escopo viewer) em loopback
// e nunca manda nada além de `hello` e `ping`: não abre terminal, não digita,
// não responde agente. Do que chega só usa tipo e ID do painel; o rótulo e
// qualquer texto são descartados antes de sair daqui.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROTOCOL_VERSION = 1;
const SURFACE_RE = /^surf-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Só loopback: a ponte nunca fala com outro computador. */
export function loopbackBase(url) {
  const u = new URL(url);
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('SO_LOOPBACK');
  return `${u.protocol}//${u.host}`;
}

/**
 * Do link de pareamento (`<endereço>/#pair=<segredo>`) só o segredo importa.
 * O link pode apontar para a URL pública do console; a ponte ignora o endereço
 * dele e fala sempre com o loopback configurado.
 */
export function parsePairingLink(link) {
  const u = new URL(String(link).trim());
  const secret = new URLSearchParams(u.hash.replace(/^#/, '')).get('pair');
  if (!secret || secret.length > 256) throw new Error('LINK_SEM_SEGREDO');
  return { secret };
}

const credFile = (stateDir) => join(stateDir, 'device.json');

export function loadCredential(stateDir) {
  const f = credFile(stateDir);
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
}

function saveCredential(stateDir, cred) {
  mkdirSync(stateDir, { recursive: true });
  const f = credFile(stateDir);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cred), { mode: 0o600 });
  renameSync(tmp, f);
  try { chmodSync(f, 0o600); } catch { /* Windows: melhor esforço */ }
}

/**
 * Pareia uma vez. O link vem de um arquivo (nunca de argumento nem de log) e o
 * arquivo é apagado depois do uso, deu certo ou não: o segredo é de uso único.
 */
export async function pair({ linkFile, stateDir, base: baseUrl = 'http://127.0.0.1:9790', name = 'Menezes Dot (leitura)', fetchImpl = fetch }) {
  const base = loopbackBase(baseUrl);
  let parsed;
  try { parsed = parsePairingLink(readFileSync(linkFile, 'utf8')); } finally { rmSync(linkFile, { force: true }); }
  const { secret } = parsed;
  const res = await fetchImpl(`${base}/api/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ secret, name }),
    redirect: 'manual',
  });
  if (res.status !== 200) throw new Error(`PAREAMENTO_RECUSADO_${res.status}`);
  const body = await res.json();
  const cookie = /wmux_rc=([^;]+)/.exec(res.headers.get('set-cookie') || '')?.[1];
  if (!cookie || typeof body.key !== 'string') throw new Error('PAREAMENTO_INCOMPLETO');
  // O escopo é escolha de quem pareia (Configurações do wmux). A ponte guarda o
  // que veio; ela mesma continua mandando só hello/ping.
  const scope = body.device?.scope;
  if (!['viewer', 'operator'].includes(scope)) throw new Error('ESCOPO_DESCONHECIDO');
  const cred = { base, cookie, key: body.key, deviceId: body.device.id, scope, pairedAt: new Date().toISOString() };
  saveCredential(stateDir, cred);
  return { deviceId: cred.deviceId, scope: body.device.scope };
}

/**
 * Traduz o que o console empurra em eventos do piloto. Sem estado externo:
 * guarda só o último estado por painel para achar o desbloqueio.
 */
export function createTranslator() {
  const last = new Map();
  let seeded = false;
  return function translate(msg, now = Date.now()) {
    if (!msg || typeof msg !== 'object') return [];
    if (msg.t === 'notify') {
      if (!SURFACE_RE.test(msg.s)) return [];
      const type = msg.kind === 'done' ? 'finished' : msg.kind === 'blocked' ? 'blocked' : null;
      if (type === 'blocked') last.set(msg.s, 'blocked'); // o desbloqueio vem na próxima lista
      return type ? [{ type, surfaceId: msg.s, at: Number.isFinite(msg.at) ? msg.at : now }] : [];
    }
    if (msg.t === 'agents' && Array.isArray(msg.list)) {
      const out = [];
      for (const e of msg.list) {
        if (!e || !SURFACE_RE.test(e.s)) continue;
        const was = last.get(e.s);
        if (seeded && was === 'blocked' && e.state !== 'blocked') out.push({ type: 'unblocked', surfaceId: e.s, at: now });
        last.set(e.s, e.state);
      }
      seeded = true;
      return out;
    }
    return [];
  };
}

/**
 * Mantém a conexão aberta e chama `onEvent` a cada evento traduzido.
 * Reconecta com espera dobrando (teto 60 s). Para de vez em 4400 (protocolo),
 * 4401 (revogado: só o operador pode parear de novo) e 4409 (outra conexão do
 * mesmo aparelho já ocupa a vaga).
 */
export function connect({ cred, onEvent, onStatus = () => {}, WebSocketImpl = globalThis.WebSocket }) {
  let ws = null;
  let stopped = false;
  let wait = 1000;
  let pingTimer = null;
  const translate = createTranslator();

  const open = () => {
    if (stopped) return;
    ws = new WebSocketImpl(`${cred.base.replace(/^http/, 'ws')}/ws`, {
      protocols: ['wmux', `wmux-key.${cred.key}`],
      headers: { cookie: `wmux_rc=${cred.cookie}`, origin: cred.base },
    });
    ws.addEventListener('open', () => {
      wait = 1000;
      ws.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION }));
      pingTimer = setInterval(() => { try { ws.send(JSON.stringify({ t: 'ping' })); } catch { /* fecha abaixo */ } }, 25_000);
      onStatus('conectado');
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.t === 'revoked') { stopped = true; onStatus('revogado'); return; }
      for (const e of translate(msg)) Promise.resolve(onEvent(e)).catch(() => onStatus('falha-ao-publicar'));
    });
    ws.addEventListener('close', (ev) => {
      clearInterval(pingTimer);
      if ([4400, 4401, 4409].includes(ev.code)) stopped = true;
      onStatus(stopped ? `parado-${ev.code}` : `reconectando-${ev.code}`);
      if (!stopped) { setTimeout(open, wait); wait = Math.min(wait * 2, 60_000); }
    });
    ws.addEventListener('error', () => { /* o close vem em seguida */ });
  };
  open();
  return { stop() { stopped = true; clearInterval(pingTimer); try { ws?.close(1000); } catch { /* já fechado */ } } };
}
