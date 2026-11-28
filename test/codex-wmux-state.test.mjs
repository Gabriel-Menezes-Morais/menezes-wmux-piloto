// Mapa do hook do Codex → `wmux report-agent`, e o hook como processo fora do wmux.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { plan } from '../bin/codex-wmux-state.mjs';

test('mapa: início, bloqueio só na transição, desbloqueio só se bloqueado, término', () => {
  assert.deepEqual(plan('UserPromptSubmit', false), { cmds: [['--run-depth', '1']], blocked: false });
  assert.deepEqual(plan('PermissionRequest', false), { cmds: [['--blocked']], blocked: true });
  assert.deepEqual(plan('PermissionRequest', true), { cmds: [], blocked: true });
  assert.deepEqual(plan('PostToolUse', true), { cmds: [['--unblocked']], blocked: false });
  assert.deepEqual(plan('PostToolUse', false), { cmds: [], blocked: false });
  assert.deepEqual(plan('Stop', true), { cmds: [['--unblocked'], ['--run-depth', '0']], blocked: false });
  assert.deepEqual(plan('SessionEnd', false), { cmds: [['--run-depth', '0']], blocked: false });
  assert.deepEqual(plan('PostModelRequest', false), { cmds: [], blocked: false });
});

test('fora de um painel do wmux: sai 0, sem saída e sem chamar o wmux', () => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('WMUX')) delete env[k];
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/codex-wmux-state.mjs', import.meta.url))], {
    input: JSON.stringify({ hook_event_name: 'Stop', prompt: 'ISCA' }), env, encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});
