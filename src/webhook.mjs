// Standard Webhooks + destino validado, conforme "MCP Events" da OpenAI
// (https://developers.openai.com/plugins/build/mcp-events). Sem dependências.
//
// Regras do documento aplicadas aqui:
//  - segredo `whsec_` cujo base64 decodifica para 24–64 bytes;
//  - assinatura HMAC-SHA256 sobre `<id>.<timestamp>.<corpo exato>`;
//  - callback só HTTPS, sem credenciais nem fragmento;
//  - resolver o nome, recusar endereço não público, conectar no endereço
//    validado mantendo o nome original para o TLS; não seguir redirecionamento.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const fail = (code) => Object.assign(new Error(code), { code });

/** Devolve a chave (Buffer). Lança INVALID_SECRET sem nunca citar o valor. */
export function parseSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) throw fail('INVALID_SECRET');
  const encoded = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) throw fail('INVALID_SECRET');
  const key = Buffer.from(encoded, 'base64');
  if (key.length < 24 || key.length > 64) throw fail('INVALID_SECRET');
  return key;
}

/** `v1,<base64>` para cada segredo; vários segredos = assinaturas separadas por espaço (rotação). */
export function sign(secrets, id, timestampSec, body) {
  return [].concat(secrets).map((secret) => {
    const mac = createHmac('sha256', parseSecret(secret));
    mac.update(`${id}.${timestampSec}.`);
    mac.update(body);
    return `v1,${mac.digest('base64')}`;
  }).join(' ');
}

/** Confere uma assinatura recebida (usado pelo receptor simulado e pelos testes). */
export function verify(secret, id, timestampSec, body, header) {
  const [expected] = sign(secret, id, timestampSec, body).split(' ');
  return String(header || '').split(' ').some((candidate) => {
    const a = Buffer.from(candidate);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

export function validateCallbackUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail('INVALID_CALLBACK_URL');
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) throw fail('INVALID_CALLBACK_URL');
  return url;
}

// Mesma lista da implementação de referência da página (função publicAddress).
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) NOT_PUBLIC.addSubnet(net, bits, 'ipv6');
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address) {
  let ip = String(address);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) ip = mapped[1];
  const family = isIP(ip);
  if (family === 4) return !NOT_PUBLIC.check(ip, 'ipv4');
  if (family === 6) return GLOBAL_V6.check(ip, 'ipv6') && !NOT_PUBLIC.check(ip, 'ipv6');
  return false;
}

/** Resolve o nome e devolve só endereços públicos; um único não público recusa tudo. */
export async function resolvePublic(hostname, resolve = (host) => dnsLookup(host, { all: true })) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host);
  if (!addresses.length) throw fail('NO_ADDRESS');
  if (!addresses.every((entry) => isPublicAddress(entry.address))) throw fail('NOT_PUBLIC');
  return addresses;
}

const REASONS = { ECONNREFUSED: 'connection_refused', ETIMEDOUT: 'timeout', TIMEOUT: 'timeout' };

/**
 * `send(url, body, headers)` → `{ status, text }`. Lança erro com `reason`
 * (categoria fixa, nunca o corpo ou o cabeçalho do destino).
 * Conecta no endereço já validado; o TLS confere o nome original.
 */
// Node AutoSelectFamily requests an array; never allow fallback to another DNS answer.
export function pinnedLookup(address, family) {
  return (_host, options, callback) => options?.all
    ? callback(null, [{ address, family }])
    : callback(null, address, family);
}

export function makeValidatedSend({ resolve, timeoutMs = 10_000, maxResponseBytes = 4096 } = {}) {
  return async (target, body, headers) => {
    const url = validateCallbackUrl(target);
    const [{ address, family }] = await resolvePublic(url.hostname, resolve).catch((error) => {
      throw Object.assign(fail(error.code || 'DNS'), { reason: 'connection_refused' });
    });
    return new Promise((done, reject) => {
      const request = https.request(url, {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
        agent: false, // sem conexão reaproveitada, sem proxy
        lookup: pinnedLookup(address, family),
        servername: isIP(url.hostname) ? undefined : url.hostname,
        timeout: timeoutMs,
      }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { if (text.length < maxResponseBytes) text += chunk; });
        response.on('end', () => done({ status: response.statusCode, text: text.slice(0, maxResponseBytes) }));
      });
      request.on('timeout', () => request.destroy(fail('TIMEOUT')));
      request.on('error', (error) => {
        const code = String(error.code || 'ERROR');
        const reason = REASONS[code] || (/CERT|TLS|SSL|ALTNAME/.test(code) ? 'tls_error' : 'connection_refused');
        reject(Object.assign(fail(code), { reason }));
      });
      request.end(body);
    });
  };
}
