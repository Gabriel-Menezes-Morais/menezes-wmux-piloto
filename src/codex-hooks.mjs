// Liga e desliga os hooks do piloto no `.codex/hooks.json` de UM projeto.
//
// Regra da reversão: sair só com o que o piloto pôs. Um hooks.json que já
// existia nunca é apagado nem perde entradas de outros; só as entradas cujo
// comando aponta para o emit.mjs deste piloto são retiradas. O arquivo só é
// apagado se foi o piloto que o criou e não sobrou mais nada nele.
// O hooks.json global do usuário (~/.codex) nunca é tocado.
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ROOT } from './config.mjs';

const EMIT = join(ROOT, 'bin', 'emit.mjs').replace(/\\/g, '/');
const MARKER = '.menezes-piloto-criou';
const isPilot = (handler) => typeof handler?.command === 'string' && handler.command.replace(/\\/g, '/').includes(EMIT);

function paths(projectDir) {
  const project = resolve(projectDir);
  if (project.toLowerCase() === resolve(homedir()).toLowerCase()) {
    throw new Error('recusado: isso alteraria o hooks.json global do usuário');
  }
  const dir = join(project, '.codex');
  return { dir, file: join(dir, 'hooks.json'), marker: join(dir, MARKER) };
}

/** Cópia do conteúdo sem as entradas do piloto. Tudo o que é de outros fica. */
function withoutPilot(content) {
  const hooks = {};
  for (const [event, groups] of Object.entries(content.hooks || {})) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = [];
    for (const group of groups) {
      if (!Array.isArray(group?.hooks) || !group.hooks.some(isPilot)) {
        kept.push(group);
        continue;
      }
      const others = group.hooks.filter((handler) => !isPilot(handler));
      if (others.length) kept.push({ ...group, hooks: others });
    }
    if (kept.length || groups.length === 0) hooks[event] = kept;
  }
  return { ...content, hooks };
}

const save = (file, content) => writeFileSync(file, JSON.stringify(content, null, 2) + '\n');

/** Idempotente: instalar duas vezes não duplica entradas. */
export function installCodexHooks(projectDir) {
  const { dir, file, marker } = paths(projectDir);
  const template = JSON.parse(readFileSync(join(ROOT, 'activation', 'codex-hooks.json'), 'utf8').replaceAll('__PILOT_EMIT__', EMIT));
  const existed = existsSync(file);
  // Arquivo existente e ilegível: o JSON.parse lança e nada é alterado.
  const content = withoutPilot(existed ? JSON.parse(readFileSync(file, 'utf8')) : { hooks: {} });
  for (const [event, groups] of Object.entries(template.hooks)) {
    content.hooks[event] = [...(content.hooks[event] || []), ...groups];
  }
  if (!existed) {
    const dirExisted = existsSync(dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(marker, dirExisted ? 'arquivo' : 'pasta+arquivo');
  }
  save(file, content);
  return existed ? 'trecho-adicionado' : 'arquivo-criado';
}

export function removeCodexHooks(projectDir) {
  const { dir, file, marker } = paths(projectDir);
  if (!existsSync(file)) return 'nada-a-remover';
  const content = withoutPilot(JSON.parse(readFileSync(file, 'utf8')));
  const created = existsSync(marker) ? readFileSync(marker, 'utf8') : '';
  const empty = Object.keys(content).length === 1 && Object.keys(content.hooks).length === 0;
  if (created && empty) {
    rmSync(file);
    rmSync(marker);
    if (created === 'pasta+arquivo') {
      try { rmdirSync(dir); } catch { /* a pasta ganhou outros arquivos: fica */ }
    }
    return 'arquivo-removido';
  }
  save(file, content);
  rmSync(marker, { force: true }); // o que sobrou no arquivo é de outros: ele passa a ser deles
  return 'trecho-removido';
}
