const { buildQuarterDiscordPlan_, normalizeQuarterDiscordRoleName_, QUARTER_COMMITTEE_ROLE_NAMES_ } = require('./quarter-discord-policy');

const RUNS_SHEET = 'Quarter_Transition_Runs';
const MEMBERS_SHEET = 'Quarter_Transition_Discord';
const { google } = require('googleapis');
const { acquireSyncLease, SYNC_STATE_SHEET } = require('./sync-coordination');
const { randomUUID } = require('node:crypto');
const normalizeHeaders = row => Object.fromEntries((row || []).map((name, index) => [String(name).trim().toLowerCase(), index]));
const columnName = number => { let result='';for(let n=number;n>0;n=Math.floor((n-1)/26))result=String.fromCharCode(65+(n-1)%26)+result;return result; };

async function fetchQuarterDiscordSnapshot({ guildId, discord }) {
  const bot = await discord('/users/@me');
  const guild = await discord(`/guilds/${guildId}`);
  const roles = await discord(`/guilds/${guildId}/roles`);
  const botMember = await discord(`/guilds/${guildId}/members/${bot.id}`);
  const members = [];
  let after = '0';
  for (let page=0;;page++) {
    if(page>=20)throw new Error('The Discord server is too large for one quarter preview.');
    const batch = await discord(`/guilds/${guildId}/members?limit=1000&after=${after}`);
    if(!Array.isArray(batch))throw new Error('Discord returned an invalid member roster.');
    members.push(...batch.map(member => ({user:{id:String(member.user.id),username:member.user.username,global_name:member.user.global_name,bot:member.user.bot===true},nick:member.nick,roles:member.roles.map(String)})));
    if(batch.length<1000)break;
    const next=String(batch[batch.length-1].user.id);
    if(next===after)throw new Error('Discord roster pagination failed.');
    after=next;
  }
  return {bot:{id:String(bot.id),username:bot.username},guild:{id:String(guild.id),name:guild.name,owner_id:String(guild.owner_id)},
    botMember:{roles:botMember.roles.map(String)},roles:roles.map(role=>({id:String(role.id),name:role.name,position:role.position,managed:role.managed,permissions:role.permissions})),members};
}

function parseQuarterAction(row, map) {
  const get = name => String(row[map[name]] || '');
  const ids = name => {
    const values=JSON.parse(get(name)||'[]');
    if(!Array.isArray(values)||values.some(value=>typeof value!=='string'||!/^\d{17,20}$/.test(value)))throw new Error('The saved role plan is invalid.');
    return values;
  };
  const action={runId:get('run id'),discordId:get('discord user id'),uid:get('portal uid'),isBoard:get('board protected')==='Yes',
    desiredStatus:get('desired status'),remove:ids('remove roles json'),add:ids('add roles json'),before:ids('before roles json')};
  if(!/^\d{17,20}$/.test(action.discordId))throw new Error('The saved Discord account is invalid.');
  return action;
}

function assertQuarterActionStillMatches(action, roles) {
  const changing = new Set([...action.remove,...action.add]);
  const original=action.before.filter(id=>!changing.has(id)).sort();
  const current=roles.filter(id=>!changing.has(id)).sort();
  if(JSON.stringify(original)!==JSON.stringify(current))throw new Error('Roles changed after confirmation. Review the account, then retry Discord cleanup to refresh the plan.');
}

async function applyQuarterDiscordAction(action, { guildId, discord, roles, ownerId }) {
  if(action.discordId===ownerId)throw new Error('The server owner requires manual role review.');
  const path=`/guilds/${guildId}/members/${action.discordId}`;
  const before=await discord(path);
  if(before.user?.bot)throw new Error('Bot accounts are excluded from the quarter transition.');
  assertQuarterActionStillMatches(action,before.roles);
  const board = action.isBoard || roles.some(role=>before.roles.includes(role.id)&&normalizeQuarterDiscordRoleName_(role.name)==='board members');
  const committeeNames=new Set(QUARTER_COMMITTEE_ROLE_NAMES_.map(normalizeQuarterDiscordRoleName_));
  const remove=action.remove.filter(id=>!(board&&roles.some(role=>role.id===id&&committeeNames.has(normalizeQuarterDiscordRoleName_(role.name)))));
  const reason=`ACE quarter transition ${action.runId}`;
  for(const id of action.add)if(!before.roles.includes(id))await discord(`${path}/roles/${id}`,'put',reason);
  for(const id of remove)if(before.roles.includes(id))await discord(`${path}/roles/${id}`,'delete',reason);
  const after=await discord(path);
  if(remove.some(id=>after.roles.includes(id))||action.add.some(id=>!after.roles.includes(id)))throw new Error('Discord did not confirm all role changes. Retry this account after reviewing its roles.');
  return after;
}

async function processQuarterTransitionRuns({ read, write, guildId, discord, assertAdmin, now=Date.now, deadline=Date.now()+180000, heartbeat=async()=>{}, pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)) }) {
  let values;
  try { values=await read(`'${RUNS_SHEET}'!A:Z`); } catch(error) {
    if(/Unable to parse range|not found/i.test(String(error.message)))return {pending:false,processed:0};
    throw error;
  }
  if(values.length<2)return {pending:false,processed:0};
  const map=normalizeHeaders(values[0]);
  const active=values.slice(1).map((row,i)=>({row,rowNumber:i+2})).filter(item=>item.row[map['portal committed']]==='Yes'&&['Pending','Running'].includes(item.row[map.state]));
  if(!active.length)return {pending:false,processed:0};
  let processed=0;
  let lastProgress=0;
  const setRun=async(rowNumber,updates)=>{
    // Write one row to respect Sheets quotas.
    const row=values[rowNumber-1].slice();
    for(const[name,value]of Object.entries({...updates,'updated at utc':new Date(now()).toISOString()}))if(map[name]!==undefined)row[map[name]]=value;
    while(row.length<values[0].length)row.push('');
    await write(`'${RUNS_SHEET}'!A${rowNumber}:${columnName(values[0].length)}${rowNumber}`,[row]);
    values[rowNumber-1]=row;
  };
  for(const item of active){
    const runId=String(item.row[map['run id']]);
    try{
      if(String(item.row[map['guild id']])!==guildId)throw new Error('The quarter transition server does not match the bot server.');
      await assertAdmin(String(item.row[map['requested by uid']]));
      const guild=await discord(`/guilds/${guildId}`);
      const roles=await discord(`/guilds/${guildId}/roles`);
      const all=await read(`'${MEMBERS_SHEET}'!A:Z`);
      const memberMap=normalizeHeaders(all[0]);
      const rows=all.slice(1).map((row,i)=>({row,rowNumber:i+2})).filter(entry=>String(entry.row[memberMap['run id']])===runId);
      if(rows.length!==Number(item.row[map['expected members']]))throw new Error('The saved Discord action list is incomplete. Restore the manifest from the transition backup before continuing.');
      let completed=rows.filter(entry=>entry.row[memberMap.state]==='Completed').length;
      let failed=rows.filter(entry=>entry.row[memberMap.state]==='Failed').length;
      await setRun(item.rowNumber,{state:'Running'});
      for(const entry of rows){
        if(now()>=deadline)break;
        if(!['Pending','Processing'].includes(String(entry.row[memberMap.state])))continue;
        try{
          const action=parseQuarterAction(entry.row,memberMap);
          await applyQuarterDiscordAction(action,{guildId,discord,roles,ownerId:String(guild.owner_id)});
          await write(`'${MEMBERS_SHEET}'!${columnName(memberMap.state+1)}${entry.rowNumber}:${columnName(memberMap['finished at utc']+1)}${entry.rowNumber}`,[['Completed','',new Date(now()).toISOString()]]);
          completed++;processed++;
        }catch(error){
          await write(`'${MEMBERS_SHEET}'!${columnName(memberMap.state+1)}${entry.rowNumber}:${columnName(memberMap['finished at utc']+1)}${entry.rowNumber}`,[['Failed',String(error.message||'Discord cleanup failed.').slice(0,500),new Date(now()).toISOString()]]);
          failed++;
        }
        if(now()-lastProgress>=10000){
          await heartbeat('Running');
          await setRun(item.rowNumber,{'completed members':completed,'failed members':failed});
          lastProgress=now();
        }
        // Google Sheets per-user request quotas require spacing progress writes.
        await pause(2000);
      }
      const expected=Number(item.row[map['expected members']]||0);
      const state=failed?'Failed':completed===expected?'Completed':'Running';
      await setRun(item.rowNumber,{state,'completed members':completed,'failed members':failed,error:failed?'Review failed accounts and retry Discord cleanup.':''});
      if(state==='Running')return {pending:true,processed};
    }catch(error){
      await setRun(item.rowNumber,{state:'Failed',error:String(error.message||'Quarter cleanup failed.').slice(0,500)});
    }
  }
  return {pending:false,processed};
}

function createQuarterDiscordClient(token, fetchImpl=fetch) {
  return async(path,method='get',reason='')=>{
    for(let attempt=0;;attempt++){
      const headers={Authorization:`Bot ${token}`,'User-Agent':'DiscordBot (https://github.com/ACE-Free-Clinic/ace-discord-committee-sync, 1.0)'};
      if(reason)headers['X-Audit-Log-Reason']=encodeURIComponent(reason);
      const response=await fetchImpl(`https://discord.com/api/v10${path}`,{method:method.toUpperCase(),headers,signal:AbortSignal.timeout(15000)});
      const body=await response.text();let data;try{data=JSON.parse(body||'{}');}catch(_){data={};}
      if(response.status===429&&attempt<3&&Number(data.retry_after)>0&&Number(data.retry_after)<=10){await new Promise(resolve=>setTimeout(resolve,Number(data.retry_after)*1000+100));continue;}
      if(!response.ok)throw new Error(`Discord HTTP ${response.status}${data.code?' / '+data.code:''}: ${String(data.message||'Request failed').slice(0,200)}`);
      return data;
    }
  };
}

async function runQuarterTransitionsFromEnv(env=process.env,options={}) {
  const auth=new google.auth.JWT({email:env.GOOGLE_SERVICE_ACCOUNT_EMAIL,key:String(env.GOOGLE_PRIVATE_KEY||'').replace(/\\n/g,'\n'),scopes:['https://www.googleapis.com/auth/spreadsheets']});
  const sheets=google.sheets({version:'v4',auth}),spreadsheetId=env.GOOGLE_SPREADSHEET_ID;
  const read=async range=>(await sheets.spreadsheets.values.get({spreadsheetId,range})).data.values||[];
  const write=(range,values)=>sheets.spreadsheets.values.update({spreadsheetId,range,valueInputOption:'RAW',requestBody:{values}});
  let runs;try{runs=await read(`'${RUNS_SHEET}'!A:Z`);}catch(error){if(/Unable to parse range|not found/i.test(String(error.message)))return {pending:false,processed:0};throw error;}
  const map=normalizeHeaders(runs[0]);
  const unfinished=runs.slice(1).some(row=>row[map['portal committed']]==='Yes'&&['Pending','Running','Failed'].includes(row[map.state]));
  if(!unfinished)return {pending:false,processed:0};
  if(!runs.slice(1).some(row=>row[map['portal committed']]==='Yes'&&['Pending','Running'].includes(row[map.state])))return {pending:true,processed:0};
  const runId=randomUUID();
  const optional=async name=>{try{return {values:await read(`'${name}'!A:Z`)};}catch(error){if(/Unable to parse range|not found/i.test(String(error.message)))return null;throw error;}};
  const writeState=values=>write(`'${SYNC_STATE_SHEET}'!A2:D2`,[values]);
  const acquired=await acquireSyncLease({runId,readAudit:()=>optional('Discord_Control_Audit'),readState:()=>optional(SYNC_STATE_SHEET),writeState});
  if(!acquired)return {pending:true,processed:0};
  try{
    const result=await processQuarterTransitionRuns({read,write,guildId:env.DISCORD_GUILD_ID,discord:createQuarterDiscordClient(env.DISCORD_BOT_TOKEN),
      assertAdmin:async uid=>require('./control-transport').assertRequestorIsAdmin(await read("'Members'!A:ZZ"),uid),...options});
    // Failed runs still block normal committee sync until an administrator retries.
    const final=await read(`'${RUNS_SHEET}'!A:Z`);
    result.pending=final.slice(1).some(row=>row[map['portal committed']]==='Yes'&&['Pending','Running','Failed'].includes(row[map.state]));
    return result;
  }finally{
    const current=await optional(SYNC_STATE_SHEET);
    if(current?.values?.[1]?.[0]===runId)await writeState([runId,'Idle',current.values[1][2]||'','']);
  }
}

module.exports={fetchQuarterDiscordSnapshot,parseQuarterAction,assertQuarterActionStillMatches,applyQuarterDiscordAction,processQuarterTransitionRuns,createQuarterDiscordClient,runQuarterTransitionsFromEnv};
