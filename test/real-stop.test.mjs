import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { triggerStop } from '../bin/real-stop.mjs';

test('one local Stop per workspace session, minimal event only, no network',async()=>{
 const d=mkdtempSync(join(tmpdir(),'menezes-hook-'));
 const sent=[];
 try{
 writeFileSync(join(d,'.menezes-real-hook-enabled'),'ok');
 const options={lab:d,currentDir:d,sessionEnv:true,stateDir:d,salt:'fixture-salt',publish:async(e)=>{sent.push(e);return [{status:'acked',httpStatus:200}]}};
 const p={cwd:d,hook_event_name:'Stop',session_id:'session-123456789',last_assistant_message:'private line',transcript_path:'C:/private/a.jsonl'};
 assert.equal(await triggerStop(JSON.stringify({...p,hook_event_name:'PreToolUse'}),options),'ignored');
 assert.equal(await triggerStop(JSON.stringify({...p,cwd:tmpdir()}),options),'ignored');
 assert.equal(await triggerStop(JSON.stringify(p),{...options,sessionEnv:false}),'ignored');
 assert.equal(await triggerStop(JSON.stringify({...p,stop_hook_active:true}),options),'ignored');
 assert.equal(await triggerStop(JSON.stringify(p),options),'delivered');
 assert.equal(await triggerStop(JSON.stringify(p),options),'duplicate');
 assert.equal(sent.length,1);
 assert.deepEqual(Object.keys(sent[0]).sort(),['at','event_id','project','session','type']);
 assert.equal(sent[0].project,'piloto-teste');
 assert.equal(sent[0].type,'finished');
 assert.match(sent[0].event_id,/^evt_[0-9a-f]{24}$/);
 assert.match(sent[0].session,/^ses_[0-9a-f]{16}$/);
 assert.doesNotMatch(JSON.stringify(sent[0]),/private|session-123456789/);
 }finally{rmSync(d,{recursive:true,force:true})}
});
