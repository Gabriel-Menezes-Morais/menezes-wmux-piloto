#!/usr/bin/env node
// Hook do Codex → estado nativo do wmux.
//
// O wmux 2.61.0 acompanha o estado de Claude, Qwen, Grok, pi, omp, agy e
// OpenCode, mas não do Codex: a integração dele só guarda o ID da sessão, e o
// painel fica "unknown". Este hook faz o Codex declarar o estado pelo protocolo
// documentado do wmux (`wmux report-agent`), no painel onde ele roda. A partir
// daí o wmux trata o Codex como qualquer agente: barra lateral, console remoto
// e, pela ponte do piloto, o Dot.
//
// Só lê o nome do evento. Prompt, mensagens, comandos e caminhos do payload
// não são lidos nem guardados. Sai sempre com 0 e não escreve em stdout: não
// consegue bloquear nem alterar o Codex. Fora de um painel do wmux, não faz nada.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX = 1024 * 1024;

/** Comandos `wmux report-agent` para um evento, dado se o painel já estava bloqueado. */
export function plan(event, blockedBefore) {
  const unblock = blockedBefore ? [['--unblocked']] : [];
  switch (event) {
    case 'UserPromptSubmit': return { cmds: [...unblock, ['--run-depth', '1']], blocked: false };
    case 'PermissionRequest': return { cmds: blockedBefore ? [] : [['--blocked']], blocked: true };
    case 'PostToolUse': return { cmds: unblock, blocked: false };
    case 'Stop':
    case 'SessionEnd': return { cmds: [...unblock, ['--run-depth', '0']], blocked: false };
    default: return { cmds: [], blocked: blockedBefore };
  }
}

async function main() {
  const env = process.env;
  const surface = env.WMUX_SURFACE_ID || '';
  const cli = env.WMUX_CLI || '';
  // Mesma regra do hook do próprio wmux: um painel deste wmux tem WMUX=1 e o pipe.
  if (!/^surf-[0-9a-f-]{36}$/.test(surface) || env.WMUX !== '1' || !env.WMUX_PIPE || !cli || !existsSync(cli)) return;
  let raw = '';
  for await (const chunk of process.stdin) { raw += chunk; if (raw.length > MAX) return; }
  let event = '';
  try { event = String(JSON.parse(raw)?.hook_event_name || ''); } catch { return; }
  const dir = join(tmpdir(), 'wmux-codex-state');
  const marker = join(dir, createHash('sha256').update(surface).digest('hex').slice(0, 24));
  const before = existsSync(marker);
  const { cmds, blocked } = plan(event, before);
  for (const args of cmds) {
    spawnSync(process.execPath, [cli, 'report-agent', ...args, '--surface', surface], { stdio: 'ignore', timeout: 5000, windowsHide: true });
  }
  if (blocked && !before) { mkdirSync(dir, { recursive: true }); writeFileSync(marker, ''); }
  if (!blocked && before) rmSync(marker, { force: true });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  main().catch(() => {}).finally(() => process.exit(0));
}
