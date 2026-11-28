#!/usr/bin/env node
// Entrada do hook (Claude Code / Codex). Lê o payload do stdin e chama o piloto.
//
// Inofensivo para o agente por construção: nunca escreve em stdout (um JSON ali
// poderia ser lido como decisão do hook) e sempre sai com código 0 (código 2
// num hook Stop faria o agente continuar o turno).
import { handleHook } from '../src/emit.mjs';

const MAX_STDIN = 10 * 1024 * 1024; // um payload cortado não é JSON válido e é ignorado

const quit = () => process.exit(0);
process.on('uncaughtException', quit);
process.on('unhandledRejection', quit);

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { if (raw.length < MAX_STDIN) raw += chunk; });
process.stdin.on('error', quit);
// Argumento opcional: tempo máximo (ms) gasto tentando entregar. Hooks
// síncronos passam um valor curto para não segurar o agente; o evento já está
// na fila antes da entrega, então o que não sair agora sai no próximo drain.
const budget = Number(process.argv[2]);
const options = budget > 0 ? { drainBudgetMs: budget } : {};
process.stdin.on('end', () => { handleHook(raw, options).then(quit, quit); });
