// Auxiliar de teste: um processo de hook com relógio fixo (argv[2] = epoch ms).
import { handleHook } from '../src/emit.mjs';

const payload = JSON.stringify({ hook_event_name: 'Stop', session_id: 'sessao-fronteira', cwd: 'C:/sintetico/x' });
const result = await handleHook(payload, { now: Number(process.argv[2]), drainBudgetMs: 2000 });
process.stdout.write(result.status);
