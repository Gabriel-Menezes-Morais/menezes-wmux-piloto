// Configuração do piloto. Tudo local a esta pasta; nada é lido de fora dela
// além das variáveis MENEZES_PILOT_* (usadas pelos testes para isolar dados).
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULTS = {
  // 'dry-run' (padrão): só grava em disco, não abre socket.
  // 'loopback': POST para um receptor em 127.0.0.1.
  transport: 'dry-run',
  loopbackUrl: 'http://127.0.0.1:47811/events',
  maxAttempts: 5,
  backoffBaseMs: 1000,
  dedupWindowMs: 2000,
  // POC de MCP Events: serviço local isolado, só eventos sintéticos.
  mcpEvents: { port: 47815, project: 'piloto-teste' },
};

export function loadConfig(env = process.env) {
  const file = env.MENEZES_PILOT_CONFIG || join(ROOT, 'pilot.config.json');
  let fromFile = {};
  try {
    fromFile = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return {
    ...DEFAULTS,
    ...fromFile,
    mcpEvents: { ...DEFAULTS.mcpEvents, ...fromFile.mcpEvents },
    dataDir: resolve(env.MENEZES_PILOT_DATA || join(ROOT, 'data')),
  };
}
