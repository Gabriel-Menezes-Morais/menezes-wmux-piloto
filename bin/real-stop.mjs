import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ROOT, loadConfig } from '../src/config.mjs';
import { loadSalt } from '../src/emit.mjs';
import { createMcpEvents, loadOrCreateToken } from '../src/mcp-events.mjs';
import { buildEvent } from '../src/normalize.mjs';

const PROJECT = 'piloto-teste';
const EVENT = 'wmux.agent_finished';
const SESSION = /^[a-z0-9_-]{12,128}$/i;
const workspace = join(ROOT, 'real-hook-lab');
const sameDirectory = (a,b) => realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase();

export async function triggerStop(raw, { lab, currentDir, sessionEnv, stateDir, salt, publish, now = Date.now }) {
  let payload;
  try { payload = JSON.parse(raw); } catch { return 'ignored'; }
  if (!payload || Array.isArray(payload) || payload.hook_event_name !== 'Stop' || payload.stop_hook_active === true
      || !SESSION.test(typeof payload.session_id === 'string' ? payload.session_id : '')
      || typeof payload.cwd !== 'string' || !sessionEnv || !existsSync(join(lab, '.menezes-real-hook-enabled'))) return 'ignored';
  try { if (!sameDirectory(payload.cwd, lab) || !sameDirectory(currentDir, lab)) return 'ignored'; }
  catch { return 'ignored'; }
  const { event } = buildEvent({ type:'finished', sessionRaw:payload.session_id, cwdRaw:'', at:now(),
    salt, projectName:PROJECT, dedupWindowMs:2000 });
  const markers=join(stateDir, 'real-stop-once');
  mkdirSync(markers, { recursive:true, mode:0o700 });
  const marker=join(markers,event.session);
  try { writeFileSync(marker, 'reserved\n', { flag:'wx', mode:0o600 }); }
  catch(error) { if(error.code==='EEXIST') return 'duplicate'; throw error; }
  try {
    const outcome=await publish(event);
    const candidate=Array.isArray(outcome) && outcome.length===1 ? outcome[0] : null;
    const status=candidate?.status==='acked' ? 'delivered' : candidate?.status==='duplicate' ? 'duplicate' : 'not_delivered';
    const statusCode=Number.isInteger(candidate?.httpStatus) && candidate.httpStatus>=100 && candidate.httpStatus<=599 ? candidate.httpStatus : null;
    writeFileSync(marker, JSON.stringify({ eventId:event.event_id, at:event.at, status, statusCode })+'\n');
    return status;
  } catch {
    writeFileSync(marker, JSON.stringify({ eventId:event.event_id, at:event.at, status:'uncertain', statusCode:null })+'\n');
    return 'uncertain';
  }
}

async function main() {
  const max=1024*1024;
  const chunks=[];
  let length=0;
  for await (const chunk of process.stdin) {
    length+=chunk.length;
    if (length>max) return;
    chunks.push(chunk);
  }
  if(!existsSync(join(workspace,'.menezes-real-hook-enabled'))) return;
  if (!process.env.WMUX_SURFACE_ID || resolve(process.cwd()).toLowerCase()!==resolve(workspace).toLowerCase()) return;
  const cfg=loadConfig({});
  if (cfg.mcpEvents.project!==PROJECT || cfg.mcpEvents.port!==47815) return;
  const stateDir=join(cfg.dataDir,'mcp-events');
  if(!existsSync(join(stateDir,'endpoint-token'))) return;
  const mcp=createMcpEvents({stateDir,token:loadOrCreateToken(stateDir),project:PROJECT});
  const active=mcp.subscriptions().filter(sub=>sub.expiresAt>Date.now());
  if(active.length!==1 || active[0].name!==EVENT || active[0].arguments?.project!==PROJECT) return;
  await triggerStop(Buffer.concat(chunks).toString('utf8'),{lab:workspace,currentDir:process.cwd(),
    sessionEnv:true,stateDir,salt:loadSalt(cfg.dataDir),publish:event=>mcp.publish(event)});
}
if (process.argv[1] && realpathSync(process.argv[1]).toLowerCase() === realpathSync(new URL(import.meta.url)).toLowerCase()) {
  main().catch(()=>{}).finally(()=>process.exit(0));
}
