// Instalação e remoção dos hooks do piloto no hooks.json de um projeto Codex.
// Cada teste cria a própria pasta temporária; nada é apagado à força.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installCodexHooks, removeCodexHooks } from '../src/codex-hooks.mjs';
import { classify } from '../src/normalize.mjs';

const tmp = (name) => mkdtempSync(join(tmpdir(), `menezes-piloto-${name}-`));
const OTHER = { type: 'command', command: 'node "C:/outro/aviso.mjs" --stdin', async: true };

test('codex: falha de requisição ao modelo vira failed; sucesso não vira nada', () => {
  assert.equal(classify({ hook_event_name: 'PostModelRequest', status: 'failed' }, false).type, 'failed');
  assert.equal(classify({ hook_event_name: 'PostModelRequest', status: 'completed' }, false).type, null);
});

test('hooks do codex: projeto sem hooks.json — instalar cria, remover apaga só o que criou', () => {
  const project = tmp('codex-novo');
  assert.equal(installCodexHooks(project), 'arquivo-criado');
  const file = join(project, '.codex', 'hooks.json');
  assert.ok(Object.keys(JSON.parse(readFileSync(file, 'utf8')).hooks).includes('Stop'));
  assert.equal(removeCodexHooks(project), 'arquivo-removido');
  assert.ok(!existsSync(join(project, '.codex')));
  assert.ok(existsSync(project));
  assert.equal(removeCodexHooks(project), 'nada-a-remover');
});

test('hooks do codex: hooks.json que já existia sai idêntico ao que era', () => {
  const project = tmp('codex-existente');
  mkdirSync(join(project, '.codex'));
  const file = join(project, '.codex', 'hooks.json');
  const original = { hooks: { Stop: [{ hooks: [OTHER] }], PreToolUse: [{ matcher: 'Bash', hooks: [OTHER] }] }, outraChave: true };
  writeFileSync(file, JSON.stringify(original, null, 2) + '\n');

  assert.equal(installCodexHooks(project), 'trecho-adicionado');
  assert.equal(installCodexHooks(project), 'trecho-adicionado'); // de novo: não duplica
  const installed = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(installed.hooks.Stop.length, 2);
  assert.deepEqual(installed.hooks.Stop[0], original.hooks.Stop[0]);

  assert.equal(removeCodexHooks(project), 'trecho-removido');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), original);
  assert.equal(removeCodexHooks(project), 'trecho-removido'); // repetir é inofensivo
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), original);
});

test('hooks do codex: arquivo criado pelo piloto que ganhou hook de outro não é apagado', () => {
  const project = tmp('codex-misto');
  installCodexHooks(project);
  const file = join(project, '.codex', 'hooks.json');
  const content = JSON.parse(readFileSync(file, 'utf8'));
  content.hooks.Stop[0].hooks.push(OTHER); // alguém pôs um hook no mesmo grupo
  writeFileSync(file, JSON.stringify(content));
  assert.equal(removeCodexHooks(project), 'trecho-removido');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { hooks: { Stop: [{ hooks: [OTHER] }] } });
});

test('hooks do codex: JSON ilegível não é alterado; o hooks.json global é recusado', () => {
  const project = tmp('codex-ilegivel');
  mkdirSync(join(project, '.codex'));
  const file = join(project, '.codex', 'hooks.json');
  writeFileSync(file, '{ isto não é json');
  assert.throws(() => installCodexHooks(project));
  assert.throws(() => removeCodexHooks(project));
  assert.equal(readFileSync(file, 'utf8'), '{ isto não é json');
  assert.throws(() => installCodexHooks(homedir()), /global/);
  assert.throws(() => removeCodexHooks(homedir()), /global/);
});
