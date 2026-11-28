// Fronteira de privacidade do piloto.
//
// Entra: o payload bruto de um hook (prompt, mensagem, caminhos, transcrição).
// Sai: um evento com exatamente cinco campos — event_id, type, at, project,
// session. Nenhum texto livre do payload é copiado, guardado ou interpretado:
// só nomes de evento e identificadores comparados com listas fixas. O payload
// é dado, nunca instrução.
import { createHash, createHmac } from 'node:crypto';

export const TYPES = ['finished', 'failed', 'blocked', 'unblocked', 'alert', 'session_ended'];

// Valores documentados de `notification_type` (hooks reference do Claude Code).
const BLOCKING_NOTIFICATIONS = new Set([
  'permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input',
]);
const UNBLOCKING_NOTIFICATIONS = new Set(['elicitation_complete', 'elicitation_response']);
// Ruído: o lembrete de ociosidade repete o que o Stop já avisou.
const IGNORED_NOTIFICATIONS = new Set(['idle_prompt', 'auth_success']);

const BLOCKING_EVENTS = new Set(['PermissionRequest', 'Elicitation']);
const UNBLOCKING_EVENTS = new Set([
  'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'PermissionDenied', 'ElicitationResult',
]);
const TERMINAL = { Stop: 'finished', 'agent-turn-complete': 'finished', StopFailure: 'failed', SessionEnd: 'session_ended' };

const text = (value) => (typeof value === 'string' ? value : '');

/**
 * O que um hook significa para a Menezes.
 * `blockedBefore`: se esta sessão já estava marcada como bloqueada.
 * Devolve o tipo a emitir (ou null) e o novo estado de bloqueio. Bloqueio e
 * desbloqueio só saem na transição, então repetição não gera evento.
 */
export function classify(payload, blockedBefore) {
  const name = text(payload.hook_event_name) || text(payload.type);
  const transition = (blocked) => ({
    type: blocked === blockedBefore ? null : blocked ? 'blocked' : 'unblocked',
    blocked,
  });

  if (TERMINAL[name]) return { type: TERMINAL[name], blocked: false };
  if (BLOCKING_EVENTS.has(name)) return transition(true);
  if (UNBLOCKING_EVENTS.has(name)) return transition(false);
  // Codex não tem evento de "turno falhou"; o mais próximo é a tentativa de
  // requisição ao modelo que falhou (pode haver nova tentativa em seguida).
  if (name === 'PostModelRequest') {
    return { type: text(payload.status) === 'failed' ? 'failed' : null, blocked: blockedBefore };
  }
  if (name === 'PreToolUse') {
    return text(payload.tool_name) === 'AskUserQuestion' ? transition(true) : { type: null, blocked: blockedBefore };
  }
  if (name === 'Notification') {
    const kind = text(payload.notification_type);
    if (BLOCKING_NOTIFICATIONS.has(kind)) return transition(true);
    if (UNBLOCKING_NOTIFICATIONS.has(kind)) return transition(false);
    if (IGNORED_NOTIFICATIONS.has(kind)) return { type: null, blocked: blockedBefore };
    return { type: 'alert', blocked: blockedBefore };
  }
  return { type: null, blocked: blockedBefore };
}

/** ID opaco: HMAC com sal local. Sem o sal, não volta ao valor original. */
export function opaque(prefix, salt, value) {
  return prefix + createHmac('sha256', salt).update(String(value)).digest('hex').slice(0, 16);
}

const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const EVENT_ID_RE = /^evt_[a-z0-9_-]{6,64}$/;
const PROJECT_RE = /^(prj_[0-9a-f]{16}|[a-z0-9][a-z0-9._-]{0,39})$/;
const SESSION_RE = /^ses_[0-9a-f]{16}$/;
const WIRE_KEYS = ['at', 'event_id', 'project', 'session', 'type'];

/**
 * Monta o evento. `projectName` é o nome técnico opcional, escolhido por quem
 * ativa o piloto (MENEZES_PILOT_PROJECT); nunca é derivado do nome da pasta,
 * que pode conter nome de cliente.
 *
 * O event_id é determinístico por sessão + tipo + janela de tempo: dois
 * disparos do mesmo hook dentro da janela produzem o mesmo ID, e a fila recusa
 * o segundo. `neighborIds` são os IDs das janelas vizinhas: cobrem o disparo
 * que cai na virada, venha ele antes ou depois. Consequência: dois eventos do
 * mesmo tipo e sessão a menos de 2 s sempre viram um; entre 2 s e 4 s podem virar.
 */
export function buildEvent({ type, sessionRaw, cwdRaw, at, salt, projectName, dedupWindowMs }) {
  const session = opaque('ses_', salt, sessionRaw);
  const project = PROJECT_NAME_RE.test(text(projectName))
    ? projectName
    : opaque('prj_', salt, text(cwdRaw).replace(/\\/g, '/').toLowerCase() || 'unknown');
  const bucket = Math.floor(at / dedupWindowMs);
  const idFor = (b) => 'evt_' + createHash('sha256').update(`${session}|${type}|${b}`).digest('hex').slice(0, 24);
  const event = {
    event_id: idFor(bucket),
    type,
    at: new Date(at).toISOString(),
    project,
    session,
  };
  assertWireEvent(event);
  return { event, neighborIds: [idFor(bucket - 1), idFor(bucket + 1)] };
}

/** Recusa qualquer coisa que não seja exatamente o contrato de cinco campos. */
export function assertWireEvent(event) {
  const ok = event && typeof event === 'object' && !Array.isArray(event)
    && Object.keys(event).sort().join() === WIRE_KEYS.join()
    && EVENT_ID_RE.test(text(event.event_id))
    && TYPES.includes(event.type)
    && PROJECT_RE.test(text(event.project))
    && SESSION_RE.test(text(event.session))
    && text(event.at) !== '' && new Date(event.at).toISOString() === event.at;
  if (!ok) throw Object.assign(new Error('evento fora do contrato'), { code: 'INVALID_EVENT' });
}
