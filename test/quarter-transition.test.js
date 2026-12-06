const test=require('node:test');
const assert=require('node:assert/strict');
const {buildQuarterDiscordPlan_}=require('../src/quarter-discord-policy');
const {fetchQuarterDiscordSnapshot,applyQuarterDiscordAction,assertQuarterActionStillMatches,processQuarterTransitionRuns}=require('../src/quarter-transition');
const {validateControlRequest}=require('../src/control-transport');
const {hasUnfinishedQuarterTransition,acquireSyncLease}=require('../src/sync-coordination');
const id=n=>String(100000000000000000n+BigInt(n));
const guildId=id(1),bot=id(2),owner=id(3);
const role=(n,name,position=1,permissions='0',managed=false)=>({id:id(n),name,position,permissions,managed});
const roles=[role(1,'@everyone',0),role(4,'Bot',20,'268435456'),role(5,'Board Members',5),role(6,'Clinical',4),role(7,'Finance',4),role(8,'New member'),role(9,'Active Member'),role(10,'Inactive Member'),role(11,'Status Flag'),role(12,'Other'),role(13,'Alumni <3'),role(14,'Managed',2,'0',true)];
const member=(n,held,extra={})=>({user:{id:id(n),username:'Member '+n,...extra},roles:held.map(id)});
const snapshot=(members)=>({guild:{id:guildId,owner_id:owner,name:'ACE'},bot:{id:bot},botMember:{roles:[id(4)]},roles:structuredClone(roles),members});
function api(members){const calls=[];return {calls,discord:async(path,method='get')=>{
  calls.push([path,method]);
  if(path==='/users/@me')return {id:bot,username:'ACE'};
  if(path===`/guilds/${guildId}`)return {id:guildId,owner_id:owner,name:'ACE'};
  if(path===`/guilds/${guildId}/roles`)return roles;
  if(path===`/guilds/${guildId}/members/${bot}`)return {user:{id:bot,bot:true},roles:[id(4)]};
  if(path.includes('members?'))return members;
  const match=path.match(/members\/(\d+)(?:\/roles\/(\d+))?$/);assert.ok(match,path);
  const found=members.find(m=>m.user.id===match[1]);assert.ok(found,'member exists');
  if(method==='put'&&!found.roles.includes(match[2]))found.roles.push(match[2]);
  if(method==='delete')found.roles=found.roles.filter(r=>r!==match[2]);
  return structuredClone(found);
}};}

test('quarter policy protects all board committees, removes every human New member role, and skips bots',()=>{
 const s=snapshot([member(20,[5,6,8]),member(21,[6,7,8,9]),member(22,[6,8],{bot:true}),member(23,[6,8])]);
 const plan=buildQuarterDiscordPlan_(s,{boardDiscordIds:[id(23)]});
 assert.deepEqual(plan.errors,[]);
 assert.deepEqual(plan.actions.find(a=>a.discordId===id(20)).remove,[id(8)]);
 assert.deepEqual(plan.actions.find(a=>a.discordId===id(21)).remove,[id(6),id(7),id(8)]);
 assert.deepEqual(plan.actions.find(a=>a.discordId===id(23)).remove,[id(8)],'portal board protection also applies');
 assert.equal(plan.actions.some(a=>a.discordId===id(22)),false);
});

test('newly inactive members lose Active Member and manageable roles while preserving flags and the existing alumni exception',()=>{
 const s=snapshot([member(20,[6,8,9,11,12,14]),member(21,[6,8,9,13])]);
 const plan=buildQuarterDiscordPlan_(s,{portalStatesByDiscordId:{[id(20)]:{uid:'001234567',status:'Inactive',flagSnapshot:'Yes'},[id(21)]:{status:'Inactive'}}});
 const inactive=plan.actions.find(a=>a.discordId===id(20));
 assert.deepEqual(inactive.remove,[id(6),id(8),id(9),id(12)]);assert.deepEqual(inactive.add,[id(10)]);
 assert.equal(inactive.remove.includes(id(11)),false);assert.equal(inactive.remove.includes(id(14)),false);
 const alumni=plan.actions.find(a=>a.discordId===id(21));assert.deepEqual(alumni.add,[]);assert.ok(!alumni.remove.includes(id(13)));
});

test('missing board protection, unmanageable targets and server-owner changes block the preview',()=>{
 const s=snapshot([member(20,[6,8])]);s.roles=s.roles.filter(r=>r.id!==id(5));assert.match(buildQuarterDiscordPlan_(s,{}).errors.join(' '),/Board Members/);
 const high=snapshot([member(20,[6])]);high.roles.find(r=>r.id===id(6)).position=21;assert.match(buildQuarterDiscordPlan_(high,{}).errors.join(' '),/cannot manage/);
 const own=snapshot([member(3,[8])]);assert.match(buildQuarterDiscordPlan_(own,{}).errors.join(' '),/server owner/);
});

test('role execution verifies the result and is idempotent after a partial change',async()=>{
 const people=[member(20,[6,8,9,11])],s=snapshot(people);
 const action=buildQuarterDiscordPlan_(s,{portalStatesByDiscordId:{[id(20)]:{status:'Inactive',flagSnapshot:'Yes'}}}).actions[0];
 const io=api(people);await applyQuarterDiscordAction(action,{guildId,discord:io.discord,roles,ownerId:owner});
 assert.deepEqual(people[0].roles.sort(),[id(10),id(11)].sort());const count=io.calls.filter(c=>c[1]!=='get').length;
 await applyQuarterDiscordAction(action,{guildId,discord:io.discord,roles,ownerId:owner});
 assert.equal(io.calls.filter(c=>c[1]!=='get').length,count,'no repeated role mutations');
});

test('unrelated role changes and bots are rejected before applying the saved plan',async()=>{
 const action=buildQuarterDiscordPlan_(snapshot([member(20,[6,8])]),{}).actions[0];
 assert.throws(()=>assertQuarterActionStillMatches(action,[id(6),id(8),id(12)]),/Roles changed/);
 const people=[member(20,[6,8],{bot:true})],io=api(people);
 await assert.rejects(applyQuarterDiscordAction(action,{guildId,discord:io.discord,roles,ownerId:owner}),/Bot accounts/);
 assert.equal(io.calls.filter(c=>c[1]!=='get').length,0);
});

test('quarter snapshots are read-only and exclude private user fields',async()=>{
 const people=[member(20,[6],{email:'secret@example.test',avatar:'private'})],io=api(people);
 const result=await fetchQuarterDiscordSnapshot({guildId,discord:io.discord});
 assert.equal(result.members[0].user.email,undefined);assert.equal(result.members[0].user.avatar,undefined);
 assert.equal(io.calls.every(c=>c[1]==='get'),true);
 const row=['preview-id',new Date().toISOString(),'001234567',guildId,'quarter_preview','/quarter-transition','','Pending'];
 assert.equal(validateControlRequest(row,guildId).guildId,guildId);
 assert.throws(()=>validateControlRequest({...row,5:'/arbitrary'},guildId));
});

const runHeaders=['Run ID','Quarter','Next Quarter','Guild ID','State','Requested By UID','Created At UTC','Updated At UTC','Portal Committed','Expected Members','Completed Members','Failed Members','Backup File ID','Error'];
const personHeaders=['Run ID','Discord User ID','Portal UID','Name','Board Protected','Desired Status','Flag Snapshot','Remove Roles JSON','Add Roles JSON','State','Error','Finished At UTC','Before Roles JSON'];
function runner({committed='Yes',state='Pending',fail=false}={}){
 const people=[member(20,[6,8]),member(21,[7,8])],plan=buildQuarterDiscordPlan_(snapshot(people),{}),io=api(people);
 const runs=[runHeaders,['run','Fall 2026','Winter 2027',guildId,state,'001234567','','',committed,2,0,0,'backup','']];
 const rows=[personHeaders,...plan.actions.map(a=>['run',a.discordId,'',a.name,'No','','',JSON.stringify(a.remove),JSON.stringify(a.add),'Pending','','',JSON.stringify(a.before)])];
 const tables={Quarter_Transition_Runs:runs,Quarter_Transition_Discord:rows};const writes=[];
 const read=async range=>structuredClone(tables[range.match(/'([^']+)'/)[1]]);
 const write=async(range,values)=>{writes.push(range);const [,name,letters,row]=range.match(/'([^']+)'!([A-Z]+)(\d+)/);const col=[...letters].reduce((n,l)=>n*26+l.charCodeAt(0)-64,0)-1;values[0].forEach((value,i)=>tables[name][Number(row)-1][col+i]=value);};
 let time=1000000,adminCalls=0;
 const discord=async(path,method)=>{if(fail&&method==='delete')throw new Error('Discord HTTP 403 / 50013');return io.discord(path,method);};
 const run=(options={})=>processQuarterTransitionRuns({read,write,guildId,discord,assertAdmin:async uid=>{adminCalls++;assert.equal(uid,'001234567');},now:()=>time,deadline:time+10000,pause:async ms=>{assert.equal(ms,2000);time+=ms;},...options});
 return {runs,rows,run,io,writes,adminCalls:()=>adminCalls};
}

test('durable queue runs only after portal commit and revalidates the requesting administrator',async()=>{
 const env=runner({committed:'No'});await env.run();assert.equal(env.io.calls.length,0);assert.equal(env.writes.length,0);
 const denied=runner();await denied.run({assertAdmin:async()=>{throw new Error('No longer President');}});
 assert.equal(denied.io.calls.length,0);assert.equal(denied.runs[1][4],'Failed');assert.match(denied.runs[1][13],/President/);
});

test('durable queue resumes at the next account without replaying completed people',async()=>{
 const env=runner();const first=await env.run({deadline:1000001});assert.equal(first.pending,true);assert.equal(env.runs[1][4],'Running');assert.equal(env.rows[1][9],'Completed');assert.equal(env.rows[2][9],'Pending');
 const before=env.io.calls.filter(c=>c[1]!=='get').length;
 await env.run();assert.equal(env.runs[1][4],'Completed');assert.equal(env.runs[1][10],2);assert.equal(env.rows[2][9],'Completed');
 assert.equal(env.io.calls.filter(c=>c[1]!=='get').length-before,2,'only second account roles are changed');
});

test('Discord failures and incomplete manifests remain incomplete with a reviewable error',async()=>{
 const failed=runner({fail:true});await failed.run();assert.equal(failed.runs[1][4],'Failed');assert.equal(failed.runs[1][11],2);assert.match(failed.rows[1][10],/50013/);
 const missing=runner();missing.rows.pop();await missing.run();assert.equal(missing.runs[1][4],'Failed');assert.match(missing.runs[1][13],/incomplete/);assert.equal(missing.io.calls.filter(c=>c[1]!=='get').length,0);
});

test('normal sync yields to unfinished quarterly cleanup in both lease checks',async()=>{
 const values=[['Portal Committed','State'],['Yes','Failed']];assert.equal(hasUnfinishedQuarterTransition({values}),true);
 assert.equal(hasUnfinishedQuarterTransition({values:[values[0],['No','Prepared']]}),false);
 const writes=[];const result=await acquireSyncLease({readAudit:async()=>null,readState:async()=>null,readQuarterRuns:async()=>({values}),writeState:async v=>writes.push(v),runId:'normal'});
 assert.equal(result,false);assert.equal(writes.length,0);
});

