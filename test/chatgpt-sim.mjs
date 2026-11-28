// ChatGPT SIMULADO para os testes do POC de MCP Events. Não é o ChatGPT nem
// prova nada sobre ele: só exerce o lado do servidor contra o contrato da página.
//
// Faz dois papéis:
//  - cliente MCP: chama o endpoint local com o token (initialize, events/*);
//  - receptor do webhook: é injetado como transporte no lugar do HTTPS real,
//    confere a assinatura Standard Webhooks, devolve o desafio e deduplica.
import { randomBytes } from 'node:crypto';
import { verify } from '../src/webhook.mjs';

const TOLERANCE_S = 5 * 60;

export function createChatGptSim({ failFirst = 0, eventStatus = 0, wrongChallenge = false, verificationStatus = 200, now = () => Date.now() } = {}) {
  const secret = `whsec_${randomBytes(32).toString('base64')}`;
  const url = `https://retorno.chatgpt-simulado.example/mcp-events/cb_${randomBytes(6).toString('hex')}`;
  const state = { verifications: 0, eventAttempts: 0, rejected: [], accepted: [], duplicates: 0, lastHeaders: null };
  const seen = new Set();

  /** Assinatura do transporte: `(url, corpo, cabeçalhos) → { status, text }`. */
  async function send(target, body, headers) {
    if (target !== url) return { status: 404, text: '' };
    state.lastHeaders = headers;
    const id = headers['webhook-id'];
    const timestamp = Number(headers['webhook-timestamp']);
    if (!id || Math.abs(now() / 1000 - timestamp) > TOLERANCE_S || !verify(state.secret || secret, id, timestamp, body, headers['webhook-signature'])) {
      state.rejected.push('assinatura');
      return { status: 401, text: '' };
    }
    const message = JSON.parse(body);
    if (message.type === 'verification') {
      state.verifications += 1;
      return { status: verificationStatus, text: JSON.stringify({ challenge: wrongChallenge ? 'outro-valor' : message.challenge }) };
    }
    state.eventAttempts += 1;
    if (state.eventAttempts <= failFirst) return { status: 503, text: '' };
    if (eventStatus) return { status: eventStatus, text: '' };
    if (id !== message.eventId || !headers['x-mcp-subscription-id']) {
      state.rejected.push('cabecalho');
      return { status: 400, text: '' };
    }
    if (seen.has(id)) state.duplicates += 1;
    else {
      seen.add(id);
      state.accepted.push(message);
    }
    return { status: 202, text: '' };
  }

  /** Cliente MCP contra o endpoint local. `token: null` chama sem autenticação. */
  function client(endpoint, token) {
    let nextId = 0;
    return async (method, params) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: (nextId += 1), method, params }),
      });
      return { status: response.status, body: response.status === 200 ? await response.json() : null };
    };
  }

  const delivery = (overrides = {}) => ({ mode: 'webhook', url, secret, ...overrides });
  return { send, client, delivery, state, url, secret };
}
